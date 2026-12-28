# Solana 1H Bar Paper — slow trend rotation

Paper-trading bot for make.fun's `solana-bars-1h` template (bars-replay/v1,
hourly bars, long only). It buys the whole universe in equal slices on the
first bar, then rotates slowly: a position is sold when its 18-bar return is
below -0.7% with the 4-bar return below -0.2% and the close under EMA(10);
freed cash re-enters the strongest symbols scoring above +1% on
18-bar return plus a quarter of the 4-bar return, up to 24% of equity each,
after a 12-bar cooldown.

Run: `node main.ts` (Node 22.18+), speaking the bars-replay/v1 line protocol
on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim.
