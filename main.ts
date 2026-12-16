// Solana 1H Bars Sprint entry: tilted buy-and-hold with momentum rotation.
//
// Idea, in one paragraph: the prize requires beating an equal-weight
// buy-and-hold of all seven symbols over a 72-hour forward window, long
// only, at most 25% of equity per symbol, with ~15 bps of fee+slippage
// per side. Waiting in cash for a signal forfeits the window's drift, so
// this bot starts exactly like buy-and-hold (equal slices of everything
// on the first tradable bar) and then earns its edge by tilting: every
// 12 hours from hour 6 it ranks the universe by volatility-adjusted
// multi-horizon momentum, keeps the strongest four at the 25% weight cap
// (selling the rest, buying the next bar once sell proceeds land), and
// cuts individual losers between rebalances with a stop-loss and a
// trailing stop. When the whole universe is trending down hard it holds
// fewer names (or none), because in a broad selloff cash beats every
// long-only basket; when the trend is up it is fully invested in the
// leaders, which is how it can outrun the equal-weight baseline.
//
// Deterministic: no clock, no environment, no randomness. Orders decided
// on bar k fill at bar k+1's open (harness latency), and a sell's
// proceeds never fund a buy in the same reply, hence the pending-target
// mechanism below.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Slippage cap per order: 1.5% past the decision close. Wide enough that
 *  normal hourly moves fill, tight enough to refuse a liquidity gap. */
const MAX_SLIPPAGE_BPS = 150;

/** First rotation after this many tradable bars, then every REBALANCE_EVERY. */
const FIRST_REBALANCE_AGE = 12;
const REBALANCE_EVERY = 8;

/** How many leaders to hold at full weight (4 x 25% cap = fully invested). */
const TOP_N = 4;

/** A leader must score above this (volatility-adjusted momentum z) to be held. */
const MIN_SCORE = 0.2;
/** If the median symbol scores below this, the regime is risk-off: hold at
 *  most the two names still scoring above zero, else stay in cash. */
const RISK_OFF_MEDIAN = -0.25;

/** Stop-loss: exit when a position is worth 4% less than its cost. */
const STOP_NUM = 96n;
const STOP_DEN = 100n;
/** Trailing stop: once a position has been worth 3% over cost, exit if it
 *  falls 3% below that peak value. */
const TRAIL_ARM_NUM = 103n;
const TRAIL_DROP_NUM = 97n;
const TRAIL_DEN = 100n;

/** Crash guard: median 6h log return below this sells everything until the
 *  next scheduled rebalance re-evaluates. */
const CRASH_MEDIAN_6H = -0.035;

/** Momentum horizons (bars) and their weights. */
const HORIZONS: readonly (readonly [number, number])[] = [
  [6, 1],
  [12, 2],
  [24, 2],
  [48, 1],
];

/** Close history per symbol, oldest first, one entry per batch it priced in. */
const closes = new Map<string, number[]>();
/** Peak value/cost ratio seen per held symbol, for the trailing stop. */
const peakRatio = new Map<string, number>();
/** Symbols stopped out since the last rebalance: not re-bought until then. */
const stopped = new Set<string>();

let started = false;
/** Target chosen on a rebalance bar whose sells must fill before buys. */
let pendingTarget: string[] | null = null;
/** Exposure scale (bps of full weight) set by the last rebalance's regime. */
let exposureBps = 10000n;
/** Sells the market refused (or that are still desired), retried next bar. */
let pendingSells = new Set<string>();

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

/** Hourly log-return volatility over the last up-to-24 bars, floored. */
function volatility(h: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    rets.push(Math.log(h[i] / h[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const varSum = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0);
  return Math.max(0.002, Math.sqrt(varSum / rets.length));
}

/**
 * Volatility-adjusted multi-horizon momentum: each horizon's log return
 * divided by vol*sqrt(horizon) (a Sharpe-like z), weighted, plus a small
 * trend term for trading above/below the 12-bar mean. Null without at
 * least 4 closes.
 */
function score(symbol: string): number | null {
  const h = history(symbol);
  if (h.length < 4) return null;
  const vol = volatility(h);
  let weighted = 0;
  let weights = 0;
  for (const [bars, w] of HORIZONS) {
    if (h.length <= bars) continue;
    const z = Math.log(h[h.length - 1] / h[h.length - 1 - bars]) / (vol * Math.sqrt(bars));
    weighted += w * Math.max(-3, Math.min(3, z));
    weights += w;
  }
  if (weights === 0) return null;
  let s = weighted / weights;
  const look = Math.min(24, h.length);
  const mean = h.slice(h.length - look).reduce((a, x) => a + x, 0) / look;
  s += h[h.length - 1] > mean ? 0.15 : -0.15;
  return s;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Median 6h log return across symbols with enough history, or null. */
function medianReturn6h(state: BarsState): number | null {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = history(symbol);
    if (h.length > 6) rets.push(Math.log(h[h.length - 1] / h[h.length - 7]));
  }
  return rets.length >= 3 ? median(rets) : null;
}

/**
 * Choose the target portfolio for a rebalance: the TOP_N strongest symbols
 * scoring above MIN_SCORE, with hysteresis (a held symbol ranked just
 * outside the top, still scoring positively, is kept instead of churning),
 * shrunk in a risk-off regime.
 */
function chooseTarget(state: BarsState): string[] {
  const scored: { symbol: string; s: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol);
    if (s !== null && state.close(symbol) !== null) scored.push({ symbol, s });
  }
  scored.sort((a, b) => b.s - a.s);
  if (scored.length === 0) return [];

  const med = median(scored.map((x) => x.s));
  exposureBps = med > 0.3 ? 10000n : med > 0 ? 8000n : med > RISK_OFF_MEDIAN ? 5000n : 4000n;
  if (med < RISK_OFF_MEDIAN) {
    return scored.filter((x) => x.s > 0).slice(0, 2).map((x) => x.symbol);
  }

  const target = scored.filter((x) => x.s > MIN_SCORE).slice(0, TOP_N).map((x) => x.symbol);
  // Hysteresis: keep a held, positively-scored symbol ranked TOP_N+1 rather
  // than selling it to buy a near-identical score (saves two fees).
  const next = scored[TOP_N];
  if (
    next !== undefined &&
    target.length === TOP_N &&
    state.positions.has(next.symbol) &&
    next.s > 0 &&
    !target.includes(next.symbol)
  ) {
    const weakest = scored[TOP_N - 1];
    if (weakest !== undefined && !state.positions.has(weakest.symbol) && weakest.s - next.s < 0.2) {
      target[TOP_N - 1] = next.symbol;
    }
  }
  return target;
}

/** Buy/top-up orders bringing each target symbol toward its target weight. */
function buysToward(state: BarsState, target: string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  // 4 names -> 25% each (the cap); fewer names stay at the cap and leave
  // the rest in cash; 5 names (hysteresis) -> 20% each.
  const evenShare = state.equity / BigInt(Math.max(TOP_N, target.length));
  const fullWant = evenShare < byWeight ? evenShare : byWeight;
  const want = (fullWant * exposureBps) / BPS;
  const orders: BuyInput[] = [];
  let cash = state.cash;
  for (const symbol of target) {
    if (orders.length >= caps.max_orders_per_bar) break;
    if (stopped.has(symbol) || state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0n : state.value(symbol, held.qty);
    // Only top up when materially underweight; small drifts are not worth
    // the fee. A fresh position (current = 0) always qualifies.
    if (current * 4n >= want * 3n) continue;
    let slice = want - current;
    if (slice > cash) slice = cash;
    if (slice < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
  }
  return orders;
}

function sellOrder(symbol: string, qty: bigint): SellInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) history(bar.symbol).push(Number(bar.c));
    if (state.warmingUp) return [];

    const age = batch.seq - state.warmupBars;
    const { caps, fees } = state.hello;

    // Opening book: equal slices of every priced symbol, like buy-and-hold,
    // so the portfolio participates from the first fill instead of waiting
    // for a signal while the window's drift passes by.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const even = state.cash / BigInt(n);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = ((even < byWeight ? even : byWeight) * 5n) / 10n;
      if (slice < BigInt(fees.min_notional_quote_units)) return [];
      return priced
        .slice(0, n)
        .map((symbol): BuyInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }

    // Track peak value/cost per position for the trailing stop.
    for (const [symbol, held] of state.positions) {
      if (held.cost === 0n) continue;
      const ratio = Number(state.value(symbol, held.qty)) / Number(held.cost);
      peakRatio.set(symbol, Math.max(peakRatio.get(symbol) ?? ratio, ratio));
    }
    for (const symbol of [...peakRatio.keys()]) {
      if (!state.positions.has(symbol)) peakRatio.delete(symbol);
    }

    const isRebalance = age >= FIRST_REBALANCE_AGE && (age - FIRST_REBALANCE_AGE) % REBALANCE_EVERY === 0;
    const crash = (() => {
      const m = medianReturn6h(state);
      return m !== null && m < CRASH_MEDIAN_6H;
    })();

    const sells = new Map<string, SellInput>();

    // Retry sells still desired from earlier bars (refused fills).
    for (const symbol of pendingSells) {
      const held = state.positions.get(symbol);
      if (held !== undefined) sells.set(symbol, sellOrder(symbol, held.qty));
    }
    pendingSells = new Set();

    // Crash guard: a broad, fast selloff exits everything; the next
    // rebalance decides whether the trend has repaired enough to re-enter.
    if (crash && !isRebalance) {
      for (const [symbol, held] of state.positions) {
        sells.set(symbol, sellOrder(symbol, held.qty));
        stopped.add(symbol);
      }
      pendingTarget = null;
    }

    // Per-position stops between rebalances.
    for (const [symbol, held] of state.positions) {
      if (sells.has(symbol) || held.cost === 0n) continue;
      const value = state.value(symbol, held.qty);
      const stopHit = value * STOP_DEN <= held.cost * STOP_NUM;
      const peak = peakRatio.get(symbol) ?? 1;
      const trailHit =
        peak * Number(TRAIL_DEN) >= Number(TRAIL_ARM_NUM) &&
        Number(value) * Number(TRAIL_DEN) <= peak * Number(held.cost) * Number(TRAIL_DROP_NUM);
      if (stopHit || trailHit) {
        sells.set(symbol, sellOrder(symbol, held.qty));
        stopped.add(symbol);
      }
    }

    let buys: BuyInput[] = [];

    if (isRebalance) {
      stopped.clear();
      const target = crash ? [] : chooseTarget(state);
      for (const [symbol, held] of state.positions) {
        if (!target.includes(symbol)) sells.set(symbol, sellOrder(symbol, held.qty));
      }
      if (sells.size === 0) {
        buys = buysToward(state, target);
        pendingTarget = null;
      } else {
        // Sell proceeds land at the next open and cannot fund buys in this
        // reply: buy the target on the next bar.
        pendingTarget = target;
      }
    } else if (pendingTarget !== null && sells.size === 0) {
      buys = buysToward(state, pendingTarget);
      pendingTarget = null;
    } else if (pendingTarget !== null) {
      // Stops/crash sells this bar take priority; keep the target for the
      // next bar unless the crash guard cancelled it above.
      if (crash) pendingTarget = null;
    }

    const orders: OrderInput[] = [...sells.values(), ...buys].slice(0, caps.max_orders_per_bar);
    // Remember desired sells that did not fit or may be refused, to retry.
    for (const symbol of sells.keys()) pendingSells.add(symbol);
    return orders;
  },
});
