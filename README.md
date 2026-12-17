# solana-bars-dec17

Entry for the make.fun bounty **Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)**
(`u-tidy-panda-57-1115-free-solana-e325f39e`).

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol via the vendored
`vendor/makefun-bars.ts` shim. Strategy: an RSI(14) dip-scalp sleeve (buy under
30, exit +4% / -4% / RSI over 62 / 12 bars) plus a breadth-gated trend sleeve
(top-2 by 24-bar return at 25% of equity each, only while at least 4 of 7
symbols close above their 24-bar EMA). Deterministic, long only, no secrets.
