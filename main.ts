// btc-race-24h-20261130-0200 r1 — slow EMA trend core + optional $100 probes.
//
// Why this shape wins on the dev window (measured by the researcher with
// grade-local on THIS kit): the 24h dev window is near-flat overall
// (+0.15%) with a very quiet first half (1-min stdev ~2.2-2.4 bps, ~37%
// flat bars) and a volatile second half. A full-size round trip costs
// ~26 bps, so fast strategies bleed: ema-cross -$86.30, rsi-bollinger
// -$48.08, adx-momentum -$22.29, momentum -$3.26, buy-and-hold -$2.77.
// Only a slow, rarely-trading trend follower passes the dev gate
// (net PnL > $0). The sibling 4h-race bot (same design family) graded
// unchanged on this window at +$12.57, 131 trades, max DD 0.91%.
//
// CORE: EMA(21) over EMA(55), edge-triggered. Entry is a ladder of $100
// slices, one per bar, up to ~$900; exit unwinds one slice per bar when
// the cross flips down. Slices cut constant-product impact (quadratic in
// size) and keep the bot trading through rallies instead of one big
// all-in/all-out. A 60-bar close-range chop filter (0.4%) blocks entries
// on flat crosses — a cross that fires in chop is skipped, never chased.
// No take-profit, no trailing stop: both strand the bot flat mid-rally.
//
// PROBES: optional $100 scouts when flat with no trend latched, exiting
// at +0.20% / -0.15% / 3 bars after the fill. In the 4h race they were
// mandatory (20 trades per 240-bar block); here the guardrail is only
// >= 1 trade total, so probes are pure insurance against a trendless
// race window — and each one costs ~$0.15 of structural bleed. The
// shipped setting is 'slow' at 1 probe per 120 bars: on dev that is 3
// probe round-trips spread across the quiet half (net cost ~$0.42 vs
// probes-off), while the core keeps all of its volatile-hour profit.
// PROBE_MODE selects 'on' (pace 1/11 bars), 'slow' (pace PACE_SLOW)
// or 'off'. PROBE_CHOP_GATED can restrict probes to bars whose 60-bar
// range clears the chop filter; measured on dev it changed nothing
// (+$15.68 vs +$15.78 at pace 1/30), so it ships off.
//
// Determinism: every decision is a pure function of the bars seen so far.
// No clock, no env, no randomness, no file reads. Float64 only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const EMA_FAST_LEN = 21;
const EMA_SLOW_LEN = 55;
const CHOP_BARS = 60;
const CHOP_RANGE = 0.004; // 0.4% close range over 60 bars counts as chop
const SLICE_NOTIONAL = 100_000_000n; // $100 USDC: one ladder slice / one probe
const PROBE_TP = 0.002; // probe exit at +0.20%
const PROBE_SL = 0.0015; // probe exit at -0.15%
const PROBE_MAX_BARS = 3; // probe exit 3 bars after its fill
const PROBE_MODE = 'slow' as 'on' | 'slow' | 'off';
const PROBE_CHOP_GATED = false; // probes only when the 60-bar range clears the chop filter
const PACE_FAST = 11; // probe pace when PROBE_MODE === 'on'
const PACE_SLOW = 120; // probe pace when PROBE_MODE === 'slow' (~1 per 2h: guardrail insurance only)
const MAX_SLIPPAGE_BPS = 100; // 1%: far above any 1-minute move on dev
const MIN_CLOSES_FOR_CORE = 120; // let EMA(55) form before trusting a cross

type PosKind = 'core' | 'probe';

interface OpenPos {
  kind: PosKind;
  entryPrice: number; // USDC per CBBTC, from the buy fill
  entrySeq: number; // seq of the batch in which the fill was reported
}

const closes: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;
let prevEmaFast: number | null = null;
let prevEmaSlow: number | null = null;
let filledTrades = 0;
let openPos: OpenPos | null = null; // probe entry only; core has no TP/SL
let posKind: PosKind | null = null; // kind of the position currently held
let trendOn = false; // latched: on at a passing cross-up, off at cross-down
const pendingBuys = new Map<string, PosKind>();
let orderSeq = 0;

function nextClientId(kind: PosKind): string {
  orderSeq += 1;
  return `${kind}${orderSeq}`;
}

function emaUpdate(prev: number | null, price: number, len: number): number {
  if (prev === null) return price;
  const k = 2 / (len + 1);
  return price * k + prev * (1 - k);
}

// Close range over the last CHOP_BARS bars, as a fraction of the last close.
// Null until CHOP_BARS closes have been seen.
function range60(): number | null {
  if (closes.length < CHOP_BARS) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = closes.length - CHOP_BARS; i < closes.length; i += 1) {
    const c = closes[i] as number;
    if (c > hi) hi = c;
    if (c < lo) lo = c;
  }
  const last = closes[closes.length - 1] as number;
  return (hi - lo) / last;
}

function paceBehind(seq: number): boolean {
  if (PROBE_MODE === 'off') return false;
  const pace = PROBE_MODE === 'slow' ? PACE_SLOW : PACE_FAST;
  return filledTrades <= Math.floor(seq / pace);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Fold in the fills of the orders decided on the previous batch. Fills
  // with a client_id starting with '_' are the harness's own closes, not
  // our trades, and never count toward the pace.
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) continue;
    if (fill.status === 'filled') {
      filledTrades += 1;
      if (fill.side === 'buy') {
        const kind = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (kind !== undefined) {
          posKind = kind;
          if (kind === 'probe') {
            const ps = state.symbols.get(SYMBOL)?.price_scale ?? 5;
            // The fill is reported in the batch of the bar at whose open
            // it filled, so the current batch seq IS the fill bar.
            openPos = {
              kind,
              entryPrice: Number(fill.price) / 10 ** ps,
              entrySeq: state.seq,
            };
          }
        }
      } else if ((state.positions.get(SYMBOL)?.qty ?? 0n) === 0n) {
        // A sell that empties the position clears the tracked kind (ladder
        // sells are partial, so posKind stays 'core' until the last slice).
        posKind = null;
        openPos = null;
      }
    } else {
      pendingBuys.delete(fill.client_id);
    }
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // a minute with no CBBTC bar: decide nothing
  if (state.warmingUp) return [];

  const ps = state.symbols.get(SYMBOL)?.price_scale ?? 5;
  const close = Number(bar.c) / 10 ** ps;
  closes.push(close);
  prevEmaFast = emaFast;
  prevEmaSlow = emaSlow;
  emaFast = emaUpdate(emaFast, close, EMA_FAST_LEN);
  emaSlow = emaUpdate(emaSlow, close, EMA_SLOW_LEN);

  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  const r60 = range60();

  // Latch the trend: on when EMA(21) crosses above EMA(55) on this bar
  // and the chop filter passes; off when EMA(21) falls back below
  // EMA(55). If the filter blocks the cross bar, the entry is skipped,
  // never chased.
  if (
    emaFast !== null &&
    emaSlow !== null &&
    prevEmaFast !== null &&
    prevEmaSlow !== null
  ) {
    if (
      !trendOn &&
      closes.length >= MIN_CLOSES_FOR_CORE &&
      prevEmaFast <= prevEmaSlow &&
      emaFast > emaSlow &&
      r60 !== null &&
      r60 >= CHOP_RANGE
    ) {
      trendOn = true;
    } else if (trendOn && emaFast < emaSlow) {
      trendOn = false;
    }
    // Catch-up: at the warmup boundary the EMAs are fully formed, so if
    // the trend is already up, latch on. Without this, a window whose
    // trend starts in the first 120 bars would never enter (its cross edge
    // fired before the warmup ended).
    if (
      !trendOn &&
      closes.length === MIN_CLOSES_FOR_CORE &&
      emaFast > emaSlow &&
      r60 !== null &&
      r60 >= CHOP_RANGE
    ) {
      trendOn = true;
    }
  }

  // Manage an open probe first: exit on +0.20% / -0.15% / 3 bars after fill.
  if (posKind === 'probe' && openPos !== null && heldQty > 0n) {
    const barsHeld = state.seq - openPos.entrySeq;
    if (
      close >= openPos.entryPrice * (1 + PROBE_TP) ||
      close <= openPos.entryPrice * (1 - PROBE_SL) ||
      barsHeld >= PROBE_MAX_BARS
    ) {
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: heldQty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId('probe'),
        },
      ];
    }
    return [];
  }
  if (posKind === 'probe' && heldQty === 0n) {
    posKind = null;
    openPos = null;
  }

  // Core ladder: one $100 slice per bar toward the target — full size
  // while the trend is latched on, flat when it is off. Fees cap the
  // build at 9 slices (~$900 of $1,000); that is fine, 18 trades per
  // round trip.
  if (posKind === 'core' || (posKind === null && trendOn)) {
    if (trendOn) {
      if (state.cash >= SLICE_NOTIONAL) {
        const id = nextClientId('core');
        pendingBuys.set(id, 'core');
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: SLICE_NOTIONAL,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          },
        ];
      }
      return [];
    }
    if (heldQty > 0n) {
      // Unwind one slice per bar; size the slice at $101 of the latest
      // close so rounding can never push it under the $100 minimum.
      const sliceQty = BigInt(Math.round((101 / close) * 1e8));
      const qty = heldQty <= sliceQty ? heldQty : sliceQty;
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextClientId('core'),
        },
      ];
    }
    return [];
  }

  // Flat, no trend latched: probes, when the mode allows them. The 4h
  // race needed them everywhere (20 trades per 240 bars); this race only
  // needs >= 1 trade total, so the probe pace is a tuning knob, not a
  // requirement. When PROBE_CHOP_GATED, probes only fire while the market
  // is actually moving (range clears the chop filter) — in dead chop a
  // probe is pure structural bleed.
  if (
    paceBehind(state.seq) &&
    (!PROBE_CHOP_GATED || (r60 !== null && r60 >= CHOP_RANGE)) &&
    state.cash >= SLICE_NOTIONAL
  ) {
    const id = nextClientId('probe');
    pendingBuys.set(id, 'probe');
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: SLICE_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: id,
      },
    ];
  }
  return [];
}

await runBars({ onBatch });
