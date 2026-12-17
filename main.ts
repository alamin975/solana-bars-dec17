// Free Solana Hourly Bars Sprint (72h forward window, long only, ranked by net PnL,
// paid only for beating equal-weight buy-and-hold).
//
// Two sleeves, because one regime bet loses the other regime:
//   1. Dip scalp (always on): hourly crypto mean-reverts hard after washouts.
//      Buy a symbol whose RSI(14) drops under 30 (most oversold first), stake
//      equity/8, at most 2 dip positions. Exit on +4% take-profit, -4% stop,
//      RSI back over 62, or 12 bars held — whichever comes first. In a falling
//      tape this stays mostly in cash and only rents the bounces; buy-and-hold
//      rides the whole fall.
//   2. Trend sleeve (breadth-gated): every 24 bars, if at least 4 of 7 symbols
//      close above their 24-bar EMA, hold the top-2 by 24-bar return at 25% of
//      equity each. If breadth fades under 3 of 7 at a rebalance, the trend
//      sleeve is sold back to cash. A -5% stop guards it between rebalances.
//      This is the sleeve that keeps up when the window trends up instead.
// A symbol sits in one sleeve at a time. Deterministic: no clock, no
// environment, no randomness. Slippage bound 300 bps.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 300;
const RSI_PERIOD = 14;
const RSI_ENTRY = 30;
const RSI_EXIT = 62;
const DIP_TAKE_PROFIT = 1.04;
const DIP_STOP = 0.96;
const DIP_MAX_BARS = 12;
const DIP_MAX_POSITIONS = 2;
const TREND_REBALANCE_BARS = 24;
const TREND_TOP_N = 2;
const TREND_WEIGHT = 0.25; // of equity, per trend name
const TREND_STOP = 0.95;

type Sleeve = 'dip' | 'trend';
const closes = new Map<string, number[]>();
const sleeveOf = new Map<string, Sleeve>();
const entrySeq = new Map<string, number>();
let trendWanted = new Set<string>();
let trendPendingBuys = false;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function rsi(values: number[], period: number): number | null {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i]! / values[i - 1]! - 1;
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function ret(values: number[], lookback: number): number | null {
  if (values.length <= lookback) return null;
  return values[values.length - 1]! / values[values.length - 1 - lookback]! - 1;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const c = state.close(symbol);
      if (c === null) continue;
      const hist = closes.get(symbol) ?? [];
      hist.push(Number(c));
      closes.set(symbol, hist);
    }
    // Forget sleeves for positions that are gone (filled sells, flattening).
    for (const symbol of [...sleeveOf.keys()]) {
      if (!state.positions.has(symbol)) {
        sleeveOf.delete(symbol);
        entrySeq.delete(symbol);
      }
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const tradableSeq = batch.seq - state.warmupBars;

    // --- exits -------------------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      if (cost <= 0) continue;
      const hist = closes.get(symbol) ?? [];
      const r = rsi(hist, RSI_PERIOD);
      const age = tradableSeq - (entrySeq.get(symbol) ?? tradableSeq);
      const sleeve = sleeveOf.get(symbol) ?? 'dip';
      let exit = false;
      if (sleeve === 'dip') {
        exit =
          value >= cost * DIP_TAKE_PROFIT ||
          value <= cost * DIP_STOP ||
          (r !== null && r > RSI_EXIT) ||
          age >= DIP_MAX_BARS;
      } else {
        exit = value <= cost * TREND_STOP || !trendWanted.has(symbol);
      }
      if (exit) orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    const selling = new Set(orders.map((o) => o.symbol));

    // --- trend sleeve rebalance -------------------------------------------
    if (tradableSeq % TREND_REBALANCE_BARS === 0) {
      let above = 0;
      let counted = 0;
      const scored: { symbol: string; score: number }[] = [];
      for (const symbol of symbols) {
        const hist = closes.get(symbol) ?? [];
        if (hist.length >= 12) {
          counted++;
          if (hist[hist.length - 1]! > ema(hist, 24)) above++;
        }
        const r24 = ret(hist, 24);
        if (r24 !== null) scored.push({ symbol, score: r24 });
      }
      const breadth = counted === 0 ? 0 : above / counted;
      if (breadth >= 4 / 7 && scored.length > 0) {
        scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
        trendWanted = new Set(scored.slice(0, TREND_TOP_N).map((x) => x.symbol));
        trendPendingBuys = true;
      } else if (breadth < 3 / 7) {
        trendWanted = new Set();
        trendPendingBuys = false;
      }
      // Between 3/7 and 4/7: keep whatever the trend sleeve already wants.
    }

    // --- entries ------------------------------------------------------------
    let cashLeft = state.cash;
    const heldCount = state.positions.size - selling.size;
    let slots = caps.max_open_positions - heldCount;

    const tryBuy = (symbol: string, spend: bigint, sleeve: Sleeve): boolean => {
      if (slots <= 0 || orders.length >= caps.max_orders_per_bar) return false;
      if (state.positions.has(symbol) || selling.has(symbol)) return false;
      if (state.close(symbol) === null) return false;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < minNotional) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
      slots--;
      sleeveOf.set(symbol, sleeve);
      entrySeq.set(symbol, tradableSeq);
      return true;
    };

    // Trend buys first (they are the regime bet), sized to target weight.
    if (trendPendingBuys) {
      let allIn = true;
      for (const symbol of trendWanted) {
        if (state.positions.has(symbol) && !selling.has(symbol)) continue;
        const want = (state.equity * BigInt(Math.round(TREND_WEIGHT * 10000))) / BPS;
        if (!tryBuy(symbol, want, 'trend')) allIn = false;
      }
      if (allIn) trendPendingBuys = false;
    }

    // Dip entries: most oversold first.
    const dipHeld = [...state.positions.keys()].filter(
      (s) => !selling.has(s) && (sleeveOf.get(s) ?? 'dip') === 'dip',
    ).length;
    let dipSlots = DIP_MAX_POSITIONS - dipHeld;
    if (dipSlots > 0) {
      const candidates: { symbol: string; r: number }[] = [];
      for (const symbol of symbols) {
        if (state.positions.has(symbol)) continue;
        const r = rsi(closes.get(symbol) ?? [], RSI_PERIOD);
        if (r !== null && r < RSI_ENTRY) candidates.push({ symbol, r });
      }
      candidates.sort((a, b) => a.r - b.r || (a.symbol < b.symbol ? -1 : 1));
      const stake = state.equity / 8n;
      for (const { symbol } of candidates) {
        if (dipSlots <= 0) break;
        if (tryBuy(symbol, stake, 'dip')) dipSlots--;
      }
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
