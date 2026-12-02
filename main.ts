// QuadSleeve — tokenized-stocks trend rider for stocks-race-24h-20261202-0400.
//
// Strategy (three sleeves, one position per symbol, long only):
//   CORE (trend ride): when an asset's 240-bar return is >= +80 bps and its
//     24-bar average close sits above its 120-bar average, buy a first
//     tranche of 35% of equity, then a second tranche of 15% once the first
//     is +60 bps and momentum persists. Bank 20% at each of +200 / +300 /
//     +400 / +550 / +700 bps above the averaged entry, exit the rest on a
//     180 bps trail from the peak, a -250 bps stop, or a trend break
//     (24-bar average under the 120-bar average while the 60-bar return
//     is negative). The window grinds slowly (a strong quarter moves only
//     ~200-300 bps), so entries use the slow 240-bar horizon and exits
//     use wide trails — 1-minute noise must not shake the core out.
//   DIP (mean reversion): per-asset dip thresholds scaled to each asset's
//     own volatility (NVDAX moves, SPYX barely does). Buy a small slice
//     (8-12% of equity) after a sharp short-window drop while the 240-bar
//     trend is not negative, sell on a small bounce (+55..+90 bps),
//     a tight trail, or a small stop. This sleeve also keeps the bot
//     trading in choppy stretches.
//   PACE (guardrail insurance): the race needs >= 20 filled trades and
//     the core sleeves can go quiet for hours in a flat window. If filled
//     trades fall behind one per 48 scored bars, buy a $40 slice of the
//     quieter asset (QQQX or SPYX — never the core's NVDAX/TSLAX, so a
//     pace position can never delay a core entry) with the weakest 30-bar
//     return, and exit it at +70 / -60 bps or after 90 bars. Cheap
//     insurance: a pace round trip costs about $0.35, and meeting the
//     guardrail is worth far more than that.
//
// Sizing respects the pool: buys are capped at 50% of equity per asset
// (the harness cap) and at the cash on hand; fills cost ~42 bps a round
// trip (10 fee + 5 slippage + impact), so every sleeve's take-profit
// sits well above that. No wall clock, no randomness, no network:
// every decision is a pure function of the bars seen so far, so two
// runs on the same data produce byte-identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

const FAST = 24; // short average length (bars)
const SLOW = 120; // long average length (bars)
const MOM240_BPS = 80; // 240-bar return that arms a core entry
const CORE_SIZE_FRAC = 0.5; // core target weight of equity (split 60/40)
const TRANCHE2_FRAC = 0.3; // share of CORE_SIZE_FRAC bought as tranche 2
const TRANCHE_GAIN_BPS = 60; // tranche 1 must be this far up to add tranche 2
const TP_RUNGS_BPS = [200, 300, 400, 550, 700]; // bank 20% at each rung
const RUNG_FRAC_NUM = 20; // percent of the position banked per rung
const TRAIL_BPS = 180; // exit the rest this far below the peak
const STOP_BPS = 250; // exit the rest this far below the averaged entry
const COOL_BARS = 60; // bars after a trade on an asset before a core re-entry
const MAX_SLIPPAGE_BPS = 200; // fill must land within this of the latest close

// Dip sleeve, one row per asset: window (bars), drop that triggers a buy,
// take-profit / trail / stop (bps), and size (fraction of equity).
interface DipCfg { w: number; thBps: number; tpBps: number; trailBps: number; stopBps: number; sizeFrac: number }
const DIP: Record<string, DipCfg> = {
  NVDAX: { w: 15, thBps: 45, tpBps: 90, trailBps: 50, stopBps: 70, sizeFrac: 0.12 },
  TSLAX: { w: 30, thBps: 35, tpBps: 80, trailBps: 50, stopBps: 70, sizeFrac: 0.12 },
  QQQX: { w: 60, thBps: 32, tpBps: 65, trailBps: 40, stopBps: 50, sizeFrac: 0.08 },
  SPYX: { w: 60, thBps: 25, tpBps: 55, trailBps: 35, stopBps: 45, sizeFrac: 0.08 },
};
const DIP_COOL_BARS = 20;

// Pace sleeve: one $40 trade per 48 scored bars when filled trades lag.
const PACE_RATE_BARS = 48;
const PACE_SIZE_USD = 40;
const PACE_TP_BPS = 70;
const PACE_STOP_BPS = 60;
const PACE_MAX_HOLD_BARS = 90;
const PACE_SYMBOLS = ['QQQX', 'SPYX'];
const PACE_START_BAR = 240;

// ------------------------------------------------------------------ state

type Sleeve = 'core' | 'dip' | 'pace';

interface Meta {
  sleeve: Sleeve;
  entryUsd: number; // volume-weighted average fill price, USDC per token
  peakUsd: number; // highest close since entry, USDC per token
  banked: number; // TP rungs already taken
  tranche: number; // buys so far into this position
  born: number; // scored-bar index of the first buy
}

const closes = new Map<string, number[]>(); // symbol -> closes in USD
const meta = new Map<string, Meta>(); // symbol -> live-position metadata
const lastTrade = new Map<string, number>(); // symbol -> scored bar of last order
let trades = 0; // filled orders so far (buys and sells)
let scoredBars = 0; // scored batches answered so far
let orderSeq = 0;

function usd(priceRaw: string): number {
  return Number(priceRaw) / 10 ** 7; // price_scale is 7
}

function avgOf(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

// Return over the last `w` bars ending at the latest close, in bps.
// Returns 0 when fewer than w bars have been seen.
function retBps(sym: string, w: number): number {
  const cs = closes.get(sym);
  if (cs === undefined || cs.length <= w) return 0;
  const now = cs[cs.length - 1];
  const then = cs[cs.length - 1 - w];
  return ((now / then) - 1) * 10_000;
}

function buy(sym: string, notionalUsd: number, sleeve: Sleeve): OrderInput {
  orderSeq += 1;
  const tag = sleeve === 'core' ? 'c' : sleeve === 'dip' ? 'd' : 'p';
  return {
    side: 'buy',
    symbol: sym,
    notional_quote_units: BigInt(Math.floor(notionalUsd * 1_000_000)).toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: `${tag}${orderSeq}`,
  };
}

function sell(sym: string, qtyRaw: bigint, sleeve: Sleeve): OrderInput {
  orderSeq += 1;
  const tag = sleeve === 'core' ? 'c' : sleeve === 'dip' ? 'd' : 'p';
  return {
    side: 'sell',
    symbol: sym,
    qty: qtyRaw.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: `${tag}${orderSeq}`,
  };
}

// Fold this batch's fills into the position metadata. A buy either opens
// a position (recording its sleeve, fill price and birth bar) or averages
// into one; a sell that empties the position clears the metadata.
function applyFills(state: BarsState, fills: Fill[]): void {
  for (const f of fills) {
    if (f.status !== 'filled') continue;
    trades += 1;
    const sleeve: Sleeve = f.client_id.startsWith('d') ? 'dip' : f.client_id.startsWith('p') ? 'pace' : 'core';
    const m = meta.get(f.symbol);
    if (f.side === 'buy') {
      const px = usd(f.price);
      if (m === undefined) {
        meta.set(f.symbol, { sleeve, entryUsd: px, peakUsd: px, banked: 0, tranche: 1, born: scoredBars });
      } else {
        const held = state.positions.get(f.symbol);
        // The batch account already includes this fill, so the pre-fill
        // quantity is the held quantity minus the filled quantity.
        const totalQty = held === undefined ? 0n : held.qty;
        const newQty = BigInt(f.qty);
        const oldQty = totalQty - newQty;
        if (totalQty > 0n) {
          const oldWeight = Number(oldQty);
          const newWeight = Number(newQty);
          m.entryUsd = (m.entryUsd * oldWeight + px * newWeight) / (oldWeight + newWeight);
        }
        m.peakUsd = Math.max(m.peakUsd, px);
        m.tranche += 1;
      }
    }
  }
  // Any metadata whose position is gone (sold out) is dropped.
  for (const sym of [...meta.keys()]) {
    const p = state.positions.get(sym);
    if (p === undefined || p.qty === 0n) meta.delete(sym);
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Record closes first so every signal below sees this bar.
  for (const b of batch.bars) {
    const arr = closes.get(b.symbol) ?? [];
    arr.push(usd(b.c));
    closes.set(b.symbol, arr);
  }
  applyFills(state, batch.fills);

  if (state.warmingUp) return [];
  scoredBars += 1;

  const equityUsd = Number(state.equity) / 1_000_000;
  const cashUsd = Number(state.cash) / 1_000_000;
  const orders: OrderInput[] = [];

  for (const sym of state.symbols.keys()) {
    const cs = closes.get(sym);
    if (cs === undefined || cs.length < SLOW) continue;
    const close = cs[cs.length - 1];
    const fastAvg = avgOf(cs.slice(-FAST));
    const slowAvg = avgOf(cs.slice(-SLOW));
    const r60 = retBps(sym, 60);
    const r240 = retBps(sym, 240);
    const last = lastTrade.get(sym) ?? -1_000_000;
    const m = meta.get(sym);
    const held = state.positions.get(sym);

    if (m !== undefined && held !== undefined && held.qty > 0n) {
      m.peakUsd = Math.max(m.peakUsd, close);
      const gainBps = ((close / m.entryUsd) - 1) * 10_000;
      const trailBps = ((m.peakUsd - close) / m.peakUsd) * 10_000;

      if (m.sleeve === 'core') {
        if (m.banked < TP_RUNGS_BPS.length && gainBps >= TP_RUNGS_BPS[m.banked]) {
          const qty = (held.qty * BigInt(RUNG_FRAC_NUM)) / 100n;
          if (qty > 0n) {
            orders.push(sell(sym, qty, 'core'));
            m.banked += 1;
            lastTrade.set(sym, scoredBars);
            continue;
          }
        }
        if (trailBps >= TRAIL_BPS || (fastAvg < slowAvg && r60 < 0) || gainBps <= -STOP_BPS) {
          orders.push(sell(sym, held.qty, 'core'));
          lastTrade.set(sym, scoredBars);
          continue;
        }
        if (m.tranche === 1 && gainBps >= TRANCHE_GAIN_BPS && r240 >= MOM240_BPS && scoredBars - last >= 30) {
          orders.push(buy(sym, equityUsd * CORE_SIZE_FRAC * TRANCHE2_FRAC, 'core'));
          lastTrade.set(sym, scoredBars);
          continue;
        }
      } else if (m.sleeve === 'dip') {
        const d = DIP[sym];
        if (gainBps >= d.tpBps || trailBps >= d.trailBps || gainBps <= -d.stopBps) {
          orders.push(sell(sym, held.qty, 'dip'));
          lastTrade.set(sym, scoredBars);
          continue;
        }
      } else {
        // pace sleeve: bank the small win, cut the small loss, or time out.
        if (gainBps >= PACE_TP_BPS || gainBps <= -PACE_STOP_BPS || scoredBars - m.born >= PACE_MAX_HOLD_BARS) {
          orders.push(sell(sym, held.qty, 'pace'));
          lastTrade.set(sym, scoredBars);
          continue;
        }
      }
    } else {
      // No position: core entry first, dip entry second.
      const momentum = r240 >= MOM240_BPS && fastAvg > slowAvg;
      if (momentum && scoredBars - last >= COOL_BARS) {
        orders.push(buy(sym, equityUsd * CORE_SIZE_FRAC * (1 - TRANCHE2_FRAC), 'core'));
        lastTrade.set(sym, scoredBars);
        continue;
      }
      const d = DIP[sym];
      if (d !== undefined && retBps(sym, d.w) <= -d.thBps && r240 >= 0 && scoredBars - last >= DIP_COOL_BARS) {
        orders.push(buy(sym, equityUsd * d.sizeFrac, 'dip'));
        lastTrade.set(sym, scoredBars);
        continue;
      }
    }
  }

  // Pace sleeve: keep the filled-trade count on pace for the >= 20 trade
  // guardrail. Only the quiet assets, only when no pace position is open,
  // only the asset with the weakest 30-bar return.
  const paceOpen = [...meta.values()].some((m) => m.sleeve === 'pace');
  if (!paceOpen && scoredBars >= PACE_START_BAR && trades < scoredBars / PACE_RATE_BARS) {
    let pick: string | null = null;
    let worst = Infinity;
    for (const sym of PACE_SYMBOLS) {
      if (meta.has(sym)) continue;
      const r30 = retBps(sym, 30);
      if (r30 < worst) {
        worst = r30;
        pick = sym;
      }
    }
    if (pick !== null) {
      orders.push(buy(pick, PACE_SIZE_USD, 'pace'));
      lastTrade.set(pick, scoredBars);
    }
  }

  // Enforce the caps: all buys together may not exceed the cash on hand,
  // and no buy may take its asset past 50% of equity.
  const buys = orders.filter((o) => o.side === 'buy');
  const totalBuyUsd = buys.reduce((s, o) => s + Number((o as { notional_quote_units: string }).notional_quote_units) / 1_000_000, 0);
  let scale = 1;
  if (totalBuyUsd > cashUsd * 0.999 && totalBuyUsd > 0) scale = (cashUsd * 0.999) / totalBuyUsd;

  const final: OrderInput[] = [];
  for (const o of orders) {
    if (o.side === 'buy') {
      let usdAmount = (Number(o.notional_quote_units) / 1_000_000) * scale;
      const room = state.weightRoom(o.symbol);
      const roomUsd = Number(room) / 1_000_000;
      usdAmount = Math.min(usdAmount, roomUsd);
      if (usdAmount < 1) continue;
      final.push({
        side: 'buy',
        symbol: o.symbol,
        notional_quote_units: BigInt(Math.floor(usdAmount * 1_000_000)).toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: o.client_id,
      });
    } else {
      final.push(o);
    }
  }
  return final;
}

await runBars({ onBatch });
