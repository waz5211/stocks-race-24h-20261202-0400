// Patient Tide — a slow, patient session bot for the stocks race.
//
// The idea: on a one-minute clock the pools barely move, and every round trip
// pays ~42 bps in fees, slippage and impact, so fast scalps bleed out (the
// kit's own momentum / EMA / RSI baselines all lose money on the dev window).
// What the dev window does reward is being long, in size, while the session
// is alive and flat once it ends: the four xStocks drifted up through the
// pre-market and the US session and gave part of it back overnight.
//
// So this bot does one thing, patiently:
//   * Buy the four assets in nine equal tranches over the first six hours of
//     the window (one tranche every 40 minutes), splitting each tranche
//     equally across the four symbols. Scaling in spreads the entry instead
//     of betting the open on a single minute.
//   * From the sixth tranche on, a tranche only buys a symbol whose close is
//     at or above its 144-bar EMA: if a symbol is in a clear downtrend late
//     in the morning, the bot stops adding to it.
//   * Risk control: any position that falls 150 bps under its cost is sold
//     whole, and the symbol is not re-bought for 120 bars (no catching a
//     falling knife). If equity ever falls 400 bps from its peak, everything
//     is liquidated and the bot stops trading for the rest of the window.
//   * Sell the positions back in tranches across 20:30-21:00 UTC, and sell
//     anything left in full from 21:00 UTC on, so the bot is flat overnight
//     and never relies on the end-of-window flatten. The exit is kept in the
//     last half hour of the session: on the dev window the drift ran into the
//     close, while selling earlier left money on the table and holding past
//     21:00 caught the overnight give-back.
//
// Everything is a deterministic function of the bars: no clock, no network,
// no randomness, no files. Scheduling uses bar times only (the buy tranches
// count minutes from the window's first bar; the sell tranches count UTC
// minutes of that day), so a warm-up or a 15-minute shift in the window's
// start moves the plan with it.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Minutes after the window's first bar at which the nine buy tranches fall due. */
const BUY_OFFSETS_MIN = [40, 80, 120, 160, 200, 240, 280, 320, 360];
/** UTC minutes after midnight of the window's first day at which sells start. */
const SELL_CLOCK_MIN = [1230, 1235, 1240, 1245, 1250, 1255, 1258, 1260]; // 20:30-21:00 UTC
/** First buy tranche index at which the trend gate applies (0-based). */
const GATE_FROM = 5;
/** EMA span for the trend gate. */
const GATE_EMA_SPAN = 144;
/** Sell a whole position when it is this far under its cost (bps). */
const STOP_BPS = 150;
/** Bars to wait after a stop-out before buying that symbol again. */
const COOLDOWN_BARS = 120;
/** Liquidate everything when equity is this far under its peak (bps). */
const CIRCUIT_BPS = 400;
/** Slippage cap on orders (bps from the latest close). */
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** One EMA, seeded with the mean of its first span of closes. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

interface PerSymbol {
  ema: Ema;
  /** Next buy tranche index (0..8). */
  nextBuy: number;
  /** Next sell tranche index (0..8). */
  nextSell: number;
  /** First seq at which this symbol may be bought again after a stop-out. */
  coolUntilSeq: number;
}

const per = new Map<string, PerSymbol>();

function stateFor(symbol: string): PerSymbol {
  let s = per.get(symbol);
  if (s === undefined) {
    s = { ema: { span: GATE_EMA_SPAN, warm: [], value: null }, nextBuy: 0, nextSell: 0, coolUntilSeq: -1 };
    per.set(symbol, s);
  }
  return s;
}

/** Close time (ms) of the window's first scored bar; null until the first batch. */
let anchorT: number | null = null;
/** Peak equity (quote units) seen so far. */
let peakEquity: bigint | null = null;
/** True once the circuit breaker has fired. */
let tripped = false;

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];

    if (anchorT === null) anchorT = batch.t;
    const anchor = anchorT;
    const dayStart = Math.floor(anchor / DAY_MS) * DAY_MS;
    const buyTimes = BUY_OFFSETS_MIN.map((m) => anchor + m * MINUTE_MS);
    const sellTimes = SELL_CLOCK_MIN.map((m) => dayStart + m * MINUTE_MS);
    const lastSellT = sellTimes[sellTimes.length - 1];

    // Feed every fresh bar into its symbol's EMA.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      stepEma(stateFor(bar.symbol).ema, Number(bar.c));
    }

    if (tripped) return [];

    const equity = state.equity;
    if (peakEquity === null || equity > peakEquity) peakEquity = equity;

    const orders: (SellInput | BuyInput)[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Circuit breaker: equity too far under its peak -> liquidate all, stop.
    if (peakEquity > 0n && ((peakEquity - equity) * BPS) / peakEquity > BigInt(CIRCUIT_BPS)) {
      tripped = true;
      for (const { symbol } of state.hello.symbols) {
        const held = state.positions.get(symbol);
        if (held !== undefined) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    // Per-position stop-loss (150 bps under cost), with a cooldown on re-buying.
    const stopped = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const value = state.value(symbol, held.qty);
      if (held.cost === 0n) continue;
      const retBps = ((value - held.cost) * BPS) / held.cost;
      if (retBps <= -BigInt(STOP_BPS)) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        stateFor(symbol).coolUntilSeq = state.seq + COOLDOWN_BARS;
        stopped.add(symbol);
      }
    }

    // Sell tranches: a fraction of each position across 20:00-21:00 UTC, then
    // anything left in full from 21:00 UTC on.
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || stopped.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = stateFor(symbol);
      if (batch.t >= lastSellT) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.nextSell = SELL_CLOCK_MIN.length;
      } else if (s.nextSell < SELL_CLOCK_MIN.length && batch.t >= sellTimes[s.nextSell]) {
        const remaining = SELL_CLOCK_MIN.length - s.nextSell;
        const qty = held.qty / BigInt(remaining);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
        s.nextSell += 1;
      }
    }

    // Buy tranches: one per symbol per batch at most, sized as the cash left
    // divided by the tranches still to come, split four ways. Late tranches
    // need the trend gate (close at or above the 144-bar EMA).
    let cashLeft = state.cash;
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || stopped.has(symbol)) continue;
      const s = stateFor(symbol);
      if (s.nextBuy >= BUY_OFFSETS_MIN.length) continue;
      if (batch.t < buyTimes[s.nextBuy]) continue;
      const idx = s.nextBuy;
      s.nextBuy += 1;
      if (state.seq < s.coolUntilSeq) continue;
      if (idx >= GATE_FROM) {
        const ema = s.ema.value;
        const close = state.close(symbol);
        if (ema === null || close === null || Number(close) < ema) continue;
      }
      const remaining = BUY_OFFSETS_MIN.length - idx;
      let notional = cashLeft / BigInt(remaining) / 4n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= notional;
    }

    return orders;
  },
});
