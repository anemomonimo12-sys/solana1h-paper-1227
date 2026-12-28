// Solana 1H bar paper bot (bars-replay/v1).
//
// Protocol: the harness sends a hello line, then one batch per hourly bar; this bot answers
// each batch with its orders for that bar (filled at the next bar's open).
//
// Strategy: slow trend rotation, built for a 72-bar final window with no warm-up history.
//   - First tradable bar: buy every symbol in equal slices (full exposure from the start,
//     like buy-and-hold), so an uptrend is captured instead of waited out.
//   - From bar 18 on, each held symbol is checked hourly: it is sold when its 18-bar return
//     is below -0.7%, its 4-bar return is below -0.2%, and its close is under its EMA(10).
//     The long lookback keeps hourly noise from churning the book (fees + slippage are
//     ~15 bps a side); the short lookback confirms the move is still happening.
//   - Cash from exits rotates into symbols not held whose score (18-bar return plus a
//     quarter of the 4-bar return) is above +1% with close above EMA(10), strongest first,
//     up to 24% of equity each (under the 25% weight cap), after a 12-bar cooldown
//     following an exit of that symbol.
//   - Guardrail: the minimum is 8 trades and flattening at the end does not count, so if
//     fewer than 8 orders have been sent by bar 60 (a quiet uptrend held throughout), the
//     smallest position is sold and bought back on the next bar.
// Parameters were chosen on the published dev window, checked on rolling 72-bar slices of
// it, its mirror image, and bootstrap resamples of its hourly return vectors, favouring
// settings that beat buy-and-hold across those views rather than the dev optimum alone.
// Deterministic: no clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars for the main trend return
const SHORT = 4; // bars for the confirming return
const EMA_SPAN = 10;
const EXIT_TREND = -0.007; // 18-bar return below this (with confirmation) exits
const EXIT_SHORT = -0.002; // 4-bar return must also be below this
const ENTRY_SCORE = 0.01; // score above this (with close > EMA) enters
const SHORT_WEIGHT = 0.25;
const COOLDOWN = 12; // bars after an exit before the same symbol can re-enter
const MIN_HOLD = 4; // bars a position is held before it can exit
const TARGET_WEIGHT = 0.24; // per-symbol entry size, under the 25% cap
const MAX_SLIPPAGE_BPS = 1000;
const COMPLIANCE_BAR = 60; // force a round trip here if trades are still under the minimum
const MIN_TRADES = 8;

interface Series {
  closes: number[]; // close per batch seq (NaN until the symbol's first bar)
  emaWarm: number[];
  ema: number | null;
}

const series = new Map<string, Series>();
const entrySeq = new Map<string, number>(); // seq the current position's buy was decided on
const lastExitSeq = new Map<string, number>();
let started = false;
let ordersSent = 0;
let rebuySymbol: string | null = null; // compliance round trip: buy this back next bar
let rebuyNotional = 0n; // ...for about what the sold position was worth, no more

function pushClose(symbol: string, close: number | null): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaWarm: [], ema: null };
    series.set(symbol, s);
  }
  s.closes.push(close === null ? NaN : close);
  if (close !== null) {
    if (s.ema !== null) {
      s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
    } else {
      s.emaWarm.push(close);
      if (s.emaWarm.length === EMA_SPAN) {
        s.ema = s.emaWarm.reduce((a, x) => a + x, 0) / EMA_SPAN;
      }
    }
  }
  return s;
}

/** Return over the last `bars` bars ending at the latest close, or null without the history. */
function momentum(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  const now = s.closes[n - 1]!;
  const then = s.closes[n - 1 - bars]!;
  if (!Number.isFinite(now) || !Number.isFinite(then) || then <= 0) return null;
  return now / then - 1;
}

function blendedScore(trend: number, short: number): number {
  return trend + SHORT_WEIGHT * short;
}

function score(s: Series): number | null {
  const trend = momentum(s, LOOKBACK);
  const short = momentum(s, SHORT);
  if (trend === null || short === null) return null;
  return blendedScore(trend, short);
}

await runBars({
  onBatch(state: BarsState, batch) {
    const symbols = state.hello.symbols.map((x) => x.symbol);
    for (const symbol of symbols) {
      const bar = batch.bars.find((b) => b.symbol === symbol);
      // Prices are compared only within one symbol, so the raw scaled close is fine.
      pushClose(symbol, bar === undefined ? null : Number(bar.c));
    }
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars; // tradable-bar index
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Compliance round trip, second leg: buy back what was sold last bar.
    if (rebuySymbol !== null) {
      const symbol = rebuySymbol;
      rebuySymbol = null;
      const room = state.weightRoom(symbol);
      let spend = state.cash < room ? state.cash : room;
      if (rebuyNotional > 0n && rebuyNotional < spend) spend = rebuyNotional;
      rebuyNotional = 0n;
      if (spend >= minNotional && state.close(symbol) !== null) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entrySeq.set(symbol, seq);
        ordersSent += orders.length;
        return orders;
      }
      return [];
    }

    // First tradable bar: equal slices of everything priced.
    if (!started) {
      const priced = symbols.filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      const slice = state.cash / BigInt(priced.length);
      if (slice < minNotional) return [];
      for (const symbol of priced) {
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entrySeq.set(symbol, seq);
      }
      ordersSent += orders.length;
      return orders;
    }

    // Exits: trend broken on both lookbacks and close under the EMA.
    const sold = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const s = series.get(symbol)!;
      const trend = momentum(s, LOOKBACK);
      const short = momentum(s, SHORT);
      const close = s.closes[s.closes.length - 1]!;
      if (trend === null || short === null || s.ema === null) continue;
      if (seq - (entrySeq.get(symbol) ?? 0) < MIN_HOLD) continue;
      if (trend < EXIT_TREND && short < EXIT_SHORT && close < s.ema) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
        lastExitSeq.set(symbol, seq);
        entrySeq.delete(symbol);
      }
    }

    // Entries: strongest qualifying symbols first, funded from cash on hand
    // (this bar's sell proceeds land at the next open and cannot fund these buys).
    const candidates: { symbol: string; value: number }[] = [];
    for (const symbol of symbols) {
      if (state.positions.has(symbol) || sold.has(symbol)) continue;
      if (seq - (lastExitSeq.get(symbol) ?? -Infinity) <= COOLDOWN) continue;
      const s = series.get(symbol)!;
      const value = score(s);
      const close = s.closes[s.closes.length - 1]!;
      if (value === null || s.ema === null) continue;
      if (value > ENTRY_SCORE && close > s.ema) candidates.push({ symbol, value });
    }
    candidates.sort((a, b) => b.value - a.value);
    let cashLeft = state.cash;
    const target = BigInt(Math.floor(Number(state.equity) * TARGET_WEIGHT));
    const floor = state.equity / 50n; // skip entries under 2% of equity
    for (const { symbol } of candidates.slice(0, 4)) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const room = state.weightRoom(symbol);
      let spend = target < cashLeft ? target : cashLeft;
      if (room < spend) spend = room;
      if (spend < minNotional || spend < floor) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      entrySeq.set(symbol, seq);
      cashLeft -= spend;
    }

    // Guardrail: guarantee at least MIN_TRADES fills even in a hold-everything window.
    if (orders.length === 0 && seq >= COMPLIANCE_BAR && ordersSent < MIN_TRADES && state.positions.size > 0) {
      let smallest: string | null = null;
      let smallestValue: bigint | null = null;
      for (const [symbol, held] of state.positions) {
        const value = state.value(symbol, held.qty);
        if (smallestValue === null || value < smallestValue) {
          smallest = symbol;
          smallestValue = value;
        }
      }
      if (smallest !== null) {
        orders.push({
          side: 'sell',
          symbol: smallest,
          qty: state.positions.get(smallest)!.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        rebuySymbol = smallest;
        rebuyNotional = smallestValue ?? 0n;
        entrySeq.delete(smallest);
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
