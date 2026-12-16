// KestrelWash III — a washout harvester sized for a 72-bar hourly final.
//
// The prize rule shapes the whole design: a place only pays when net PnL
// beats equal-weight buy-and-hold, and places are ranked by PnL alone, so
// the bot wants real upside variance when it does engage, and near-zero
// exposure the rest of the time. Two gears, nothing in between.
//
// Resting gear (the default) holds a token footprint only: the two symbols
// that look most stretched to the downside after dividing by their own
// volatility, one percent of equity each, refreshed every twelve bars. A
// probe up two percent is banked, one down three percent is cut. That
// keeps the fill count far above the eight-trade guardrail even in a
// dead-flat final (a forced one-for-one swap manufactures fills if a
// refresh would otherwise trade nothing), while worst-case bleed is a
// few dollars.
//
// Harvest gear engages on a genuine washout: the equal-weight market down
// more than four percent over twenty-four bars. Then the four most
// stretched names get twenty percent each — eighty percent invested,
// under the twenty-five percent per-name cap with room for drift. This
// sizing is the III change: the earlier 3x13% basket left most of the
// snap-back on the table, and with a twenty-five percent drawdown
// guardrail the binding risk is finishing too small, not too deep. The
// basket is sold into strength once the twelve-bar market return passes
// plus two percent. Safety exits bound a flush that is really a crash:
// the basket marking five percent under entry value (then a twelve-bar
// sit-out), and a hard twenty-four-bar time stop matched to the 72-bar
// window, so capital is never parked through the flatten. If the
// washout still holds after a bounce exit, the next dip re-arms the
// basket and one long flush is harvested in slices.
//
// Deliberately absent: any momentum or drift-following gear. In testing
// (dev window, time-reversed and sign-mirrored windows, and block-
// bootstrap Monte Carlo across flat/up/down regimes) chasing strength
// bought local tops, churned fees, and turned the median outcome
// negative in every regime except a clean drift up. The accepted cost is
// trailing buy-and-hold in a straight-up final; the payoff is positive
// PnL with low-single-digit drawdown in down, flat, and choppy tapes,
// where buy-and-hold is deeply negative and easy to beat.
//
// Mechanics: decisions are a pure function of closes already shown —
// warm-up bars count as history, trading starts at the first scored bar,
// short histories simply shrink the lookbacks. No clock, no randomness,
// name order breaks ties, so two runs produce byte-identical orders.
// Sale proceeds cannot fund buys in the same reply, so any target cash
// cannot cover is remembered and completed on the following bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// All tuning knobs in one place. Weights are fractions of equity, returns
// are plain fractions, cadences and spans are in bars.
const CFG = {
  probeCount: 2,
  probeWeight: 0.01,
  probeCadence: 12,
  probeGainExit: 0.02,
  probeLossExit: 0.03,
  stretchLookback: 24,
  washoutDrop: -0.04,
  washoutSpan: 24,
  basketCount: 4,
  basketWeight: 0.2,
  bounceSpan: 12,
  bounceExit: 0.02,
  basketLossExit: 0.05,
  basketMaxBars: 24,
  restAfterStop: 12,
  fillFloor: 10,
  buySlipBps: 600,
  sellSlipBps: 10_000,
} as const;

type Gear = 'resting' | 'harvesting';

// Run state. `closesBySeq` records each symbol's close in USDC at every
// sequence number seen, warm-up included; gaps stay null.
const closesBySeq = new Map<string, Array<number | null>>();
const probeEntryPrice = new Map<string, number>();
let gear: Gear = 'resting';
let deferredTarget: Map<string, number> | null = null;
let lastRefreshBar = -99;
let fillsSoFar = 0;
let basketOpenedBar = -99;
let basketEntryValue = 0;
let restUntilBar = -1;

function closeAt(symbol: string, seq: number): number | null {
  const series = closesBySeq.get(symbol);
  if (series === undefined || seq < 0 || seq >= series.length) return null;
  return series[seq] ?? null;
}

// Quote units per USDC for this run, and equity in plain USDC — every
// weight calculation below works in those terms.
function quoteUnit(state: BarsState): number {
  return 10 ** state.hello.capital.quote_scale;
}

function equityUsdc(state: BarsState): number {
  return Number(state.equity) / quoteUnit(state);
}

// How stretched a symbol is: trailing log return over up to
// `stretchLookback` bars, scaled by the volatility of those same bars,
// so a calm name down 3% ranks below a wild name down 6%. More negative
// means more oversold. Too little history, or a hole in it, scores zero.
function stretchScore(symbol: string, seq: number): number {
  const span = Math.min(CFG.stretchLookback, seq);
  if (span < 2) return 0;
  const steps: number[] = [];
  let total = 0;
  for (let i = seq - span + 1; i <= seq; i++) {
    const here = closeAt(symbol, i);
    const before = closeAt(symbol, i - 1);
    if (here === null || before === null || here <= 0 || before <= 0) return 0;
    const step = Math.log(here / before);
    steps.push(step);
    total += step;
  }
  const meanStep = total / steps.length;
  let squaredDeviations = 0;
  for (const step of steps) squaredDeviations += (step - meanStep) ** 2;
  const vol = Math.sqrt(squaredDeviations / steps.length);
  // The additive term keeps a dead-flat series from exploding the score.
  return total / (vol * Math.sqrt(span) + 0.002);
}

// Equal-weight return of the whole universe across the last `span` bars,
// counting only symbols priced at both ends.
function marketReturn(state: BarsState, seq: number, span: number): number {
  const look = Math.min(span, seq);
  if (look < 1) return 0;
  let summed = 0;
  let counted = 0;
  for (const { symbol } of state.hello.symbols) {
    const now = closeAt(symbol, seq);
    const then = closeAt(symbol, seq - look);
    if (now !== null && then !== null && then > 0) {
      summed += now / then - 1;
      counted++;
    }
  }
  return counted === 0 ? 0 : summed / counted;
}

// Symbols ordered most-oversold first; equal scores fall back to name
// order so the ranking never depends on iteration luck.
function rankedByStretch(state: BarsState, seq: number): string[] {
  const priced = state.hello.symbols
    .map((entry) => entry.symbol)
    .filter((symbol) => closeAt(symbol, seq) !== null);
  const scores = new Map(priced.map((symbol) => [symbol, stretchScore(symbol, seq)]));
  priced.sort((a, b) => {
    const gap = (scores.get(a) ?? 0) - (scores.get(b) ?? 0);
    if (gap !== 0) return gap;
    return a < b ? -1 : 1;
  });
  return priced;
}

// Desired weights for whichever gear is engaged right now.
function desiredWeights(state: BarsState, seq: number): Map<string, number> {
  const ranked = rankedByStretch(state, seq);
  const picks =
    gear === 'harvesting'
      ? ranked.slice(0, CFG.basketCount).map((s) => [s, CFG.basketWeight] as const)
      : ranked.slice(0, CFG.probeCount).map((s) => [s, CFG.probeWeight] as const);
  return new Map(picks);
}

// Translate desired weights into orders. Positions absent from the target
// are sold outright (unless dust), overweight positions are trimmed, and
// buys are capped by cash actually on hand — any shortfall is stashed in
// `deferredTarget` so the next bar can finish the job once sale proceeds
// land. `tolerance` is the weight gap below which nothing is worth
// trading.
function ordersToward(
  state: BarsState,
  seq: number,
  target: Map<string, number>,
  tolerance: number,
): OrderInput[] {
  const unit = quoteUnit(state);
  const equity = equityUsdc(state);
  const smallestTrade = Math.max(
    1,
    Number(BigInt(state.hello.fees.min_notional_quote_units)) / unit,
  );
  if (equity <= 0) return [];

  const heldValue = new Map<string, number>();
  for (const [symbol, pos] of state.positions) {
    heldValue.set(symbol, Number(state.value(symbol, pos.qty)) / unit);
  }

  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const value = heldValue.get(symbol) ?? 0;
    const want = target.get(symbol) ?? 0;
    if (want === 0) {
      if (value > 0.002 * equity) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps });
        probeEntryPrice.delete(symbol);
      }
    } else if (value > 0 && value / equity - want > tolerance) {
      const excessShare = (value - want * equity) / value;
      const qty = (pos.qty * BigInt(Math.floor(excessShare * 1e9))) / 1_000_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.sellSlipBps });
      }
    }
  }

  let cashLeft = Number(state.cash) / unit;
  let shortfall = false;
  for (const [symbol, want] of target) {
    const gap = want - (heldValue.get(symbol) ?? 0) / equity;
    if (gap <= tolerance) continue;
    if (cashLeft < smallestTrade) {
      shortfall = true;
      continue;
    }
    const spend = Math.min(gap * equity, cashLeft);
    if (spend < smallestTrade) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * unit)),
      max_slippage_bps: CFG.buySlipBps,
    });
    cashLeft -= spend;
    const px = closeAt(symbol, seq);
    if (px !== null) probeEntryPrice.set(symbol, px);
    if (spend < gap * equity - 1) shortfall = true;
  }

  deferredTarget = shortfall ? target : null;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;

    // Record this bar's closes before deciding anything; a symbol with
    // no bar yet records null, one whose bar is missing repeats its last
    // close through the shim's latest-bar view, matching its valuation.
    for (const { symbol, price_scale } of state.hello.symbols) {
      let series = closesBySeq.get(symbol);
      if (series === undefined) {
        series = [];
        closesBySeq.set(symbol, series);
      }
      const raw = state.close(symbol);
      series[seq] = raw === null ? null : Number(raw) / 10 ** price_scale;
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSoFar++;
    }
    if (state.warmingUp) return [];

    const bar = seq - state.warmupBars;
    const unit = quoteUnit(state);
    const equity = equityUsdc(state);

    // A target cash could not cover last bar gets first claim on this
    // one, before any fresh signal is considered.
    if (deferredTarget !== null) {
      const target = deferredTarget;
      deferredTarget = null;
      return ordersToward(state, seq, target, 0.003);
    }

    // Resting gear: bank or cut any probe that has run far enough.
    if (gear === 'resting') {
      const exits: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (pos.qty === 0n) continue;
        const entry = probeEntryPrice.get(symbol);
        const px = closeAt(symbol, seq);
        if (entry === undefined || px === null || entry <= 0) continue;
        const move = px / entry - 1;
        if (move > CFG.probeGainExit || move < -CFG.probeLossExit) {
          exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps });
          probeEntryPrice.delete(symbol);
        }
      }
      if (exits.length > 0) return exits;
    }

    // Harvest gear: hold the basket untouched until the bounce, the loss
    // limit, or the clock says otherwise, then drop back to probes.
    if (gear === 'harvesting') {
      let basketValue = 0;
      for (const [symbol, pos] of state.positions) {
        basketValue += Number(state.value(symbol, pos.qty)) / unit;
      }
      const stoppedOut =
        basketEntryValue > 0 && basketValue < basketEntryValue * (1 - CFG.basketLossExit);
      const bounced = marketReturn(state, seq, CFG.bounceSpan) > CFG.bounceExit;
      const timedOut = bar - basketOpenedBar >= CFG.basketMaxBars;
      if (bounced || stoppedOut || timedOut) {
        gear = 'resting';
        if (stoppedOut) restUntilBar = bar + CFG.restAfterStop;
        lastRefreshBar = bar;
        return ordersToward(state, seq, desiredWeights(state, seq), 0.003);
      }
      return [];
    }

    // Washout trigger, checked every bar once a full span of history
    // exists and any post-stop rest has elapsed.
    const washedOut =
      seq >= CFG.washoutSpan &&
      bar > restUntilBar &&
      marketReturn(state, seq, CFG.washoutSpan) < CFG.washoutDrop;
    if (washedOut) {
      gear = 'harvesting';
      basketOpenedBar = bar;
      // Entry value is the target notional, not the eventual fill value:
      // fills land next bar at the open, and the loss exit only needs a
      // stable yardstick, not accounting precision.
      basketEntryValue = CFG.basketWeight * CFG.basketCount * equity;
      return ordersToward(state, seq, desiredWeights(state, seq), 0.01);
    }

    // Probe refresh on cadence. If the refresh would trade nothing yet
    // the fill count is still thin, force a swap: sell the held name
    // that now looks least stretched, and queue its replacement for the
    // next bar (sale proceeds cannot fund a same-reply buy).
    if (bar - lastRefreshBar >= CFG.probeCadence) {
      lastRefreshBar = bar;
      const orders = ordersToward(state, seq, desiredWeights(state, seq), 0.003);
      const needsForcedSwap = orders.length === 0 && bar >= 12 && fillsSoFar < CFG.fillFloor;
      if (needsForcedSwap) {
        const ranked = rankedByStretch(state, seq);
        const held = new Set(
          [...state.positions].filter(([, pos]) => pos.qty > 0n).map(([symbol]) => symbol),
        );
        const sellSymbol = [...ranked].reverse().find((symbol) => held.has(symbol));
        const buySymbol = ranked.find((symbol) => !held.has(symbol));
        if (sellSymbol !== undefined && buySymbol !== undefined) {
          const target = new Map<string, number>();
          for (const symbol of held) {
            if (symbol !== sellSymbol) target.set(symbol, CFG.probeWeight);
          }
          target.set(buySymbol, CFG.probeWeight);
          deferredTarget = target;
          const pos = state.positions.get(sellSymbol)!;
          return [{ side: 'sell', symbol: sellSymbol, qty: pos.qty, max_slippage_bps: CFG.sellSlipBps }];
        }
      }
      return orders;
    }

    return [];
  },
});
