// Two-sleeve paper bot for pumpfun-replay/v2.
//
// Dev-window analysis (the kit's frozen sample) showed the shape of this
// market: most new coins bleed slowly, a few run to curve completion, and
// round-trip curve fees (~1.25% each way) punish churn. The median forward
// return after a coin first holds 2 SOL of real reserve is negative, but
// the mean is positive: the tail pays for everything. So the bot holds
// winners with a wide trailing stop and no fixed take-profit, cuts losers
// fast, and sizes by stage:
//
//  - Late sleeve (the money): coins already holding >=25 SOL real reserve,
//    up 2.5-12x from launch, still near their peak, broadly bought. The
//    harness size cap (1% of real reserve) finally allows a meaningful
//    stake here (0.25-0.35 SOL), and these are the coins that complete.
//  - Early sleeve (diversification): young coins that just gathered >=2
//    SOL real reserve with several distinct buyers, tiny 0.05 SOL stakes,
//    at most 2 at a time so they never block the late sleeve. These also
//    satisfy the >=20-coin round-trip guardrail in a 6h window.
//
// Exits are mechanical for both: hard stop-loss, trailing stop once in
// profit, stale-position time stop, and a 4x bank-it level. One round
// trip per coin. Deterministic, no network, paper money only.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- late sleeve ---------------------------------------------------------
const LATE_MIN_REAL_SOL = 25;
const LATE_MAX_REAL_SOL = 78;
const LATE_MIN_MULTIPLE = 2.5;
const LATE_MAX_MULTIPLE = 12;
const LATE_MIN_TRADES = 30;
const LATE_MIN_BUYERS = 15;
const LATE_MAX_STAKE_LAMPORTS = 350_000_000n; // 0.35 SOL ceiling

// ---- early sleeve --------------------------------------------------------
const EARLY_MAX_AGE_SLOTS = 1400; // ~5 minutes
const EARLY_MIN_REAL_SOL = 2;
const EARLY_MAX_REAL_SOL = 30;
const EARLY_MIN_MULTIPLE = 1.05;
const EARLY_MAX_MULTIPLE = 1.8;
const EARLY_MIN_BUYERS = 3;
const EARLY_MAX_CONCURRENT = 2;
const EARLY_MAX_STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL ceiling

// ---- shared entry filters ------------------------------------------------
const MIN_BUY_SHARE = 0.5;
const MAX_TOP_BUYER_SHARE = 0.75;
const MAX_CREATOR_SHARE = 0.65;
const FLOW_WINDOW_SLOTS = 1400; // ~5 minutes of recent flow
const MIN_FLOW_NET_SOL = 0.1;
const LATE_MIN_FLOW_NET_SOL = 0.1;
const MIN_FLOW_BUY_SHARE = 0.52;
const MAX_PEAK_DRAWDOWN = 0.12;
const MIN_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL, above the 0.01 guardrail
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 900; // exits matter more than price perfection

// ---- exits ---------------------------------------------------------------
const BANK_IT = 4.0; // value/cost at which to bank the whole position
const TRAIL_ARM = 1.35; // trailing stop arms once up 35%
const TRAIL_DROP = 0.25; // sell if value falls 25% from its peak
const STOP_LOSS = 0.9; // hard stop; entry ratio starts near 0.975 on fees
const EARLY_STALE_SLOTS = 1400; // young coin not working after ~5min: leave
const LATE_STALE_SLOTS = 14000; // ~50min sideways for a late coin: leave

interface FlowTick {
  slot: number;
  net: number;
  buy: number;
  sell: number;
}

interface Coin {
  createdSlot: number;
  creator: string | null;
  creatorBuy: number;
  launchPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Map<string, number>;
  flow: FlowTick[];
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  late: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const attempted = new Set<string>(); // one round trip per coin, ever
const exiting = new Set<string>();
const pendingLate = new Map<string, boolean>(); // mint -> is late sleeve
// Entry pacing: churn is what fees eat. At most one new entry per sleeve
// per PACE_SLOTS (~21 minutes), however many coins qualify.
const PACE_SLOTS = 6000;
let lastLateEntrySlot = -PACE_SLOTS;
let lastEarlyEntrySlot = -PACE_SLOTS;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function freshCoin(slot: number, price: number, creator: string | null): Coin {
  return {
    createdSlot: slot,
    creator,
    creatorBuy: 0,
    launchPrice: price,
    peakPrice: price,
    lastPrice: price,
    trades: 0,
    buyVol: 0,
    sellVol: 0,
    buyers: new Map(),
    flow: [],
  };
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      coins.set(e.mint, freshCoin(e.slot, p, e.creator));
    } else if (e.event === 'TradeEvent') {
      let c = coins.get(e.mint);
      if (!c) {
        // First seen mid-life: age/multiple measured from here, so the
        // early sleeve will rarely take it and the late sleeve judges it
        // on reserve and flow more than on multiple.
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c = freshCoin(e.slot, p, e.creator);
        coins.set(e.mint, c);
      }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        c.lastPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
      }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.trades += 1;
      if (e.is_buy) {
        c.buyVol += sol;
        c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + sol);
        if (e.user === c.creator) c.creatorBuy += sol;
        c.flow.push({ slot: e.slot, net: sol, buy: sol, sell: 0 });
      } else {
        c.sellVol += sol;
        c.flow.push({ slot: e.slot, net: -sol, buy: 0, sell: sol });
      }
      while (c.flow.length > 0 && c.flow[0].slot < e.slot - FLOW_WINDOW_SLOTS) c.flow.shift();
    }
  }
}

// Returns 'late', 'early', or null when the coin is not an entry now.
function sleeveFor(c: Coin, slot: number, realSol: number): 'late' | 'early' | null {
  const total = c.buyVol + c.sellVol;
  if (total <= 0 || c.buyVol / total < MIN_BUY_SHARE) return null;
  if (c.buyVol <= 0) return null;
  let top = 0;
  for (const v of c.buyers.values()) if (v > top) top = v;
  if (top / c.buyVol > MAX_TOP_BUYER_SHARE) return null;
  if (c.creatorBuy / c.buyVol > MAX_CREATOR_SHARE) return null;
  let net = 0;
  let buy = 0;
  let sell = 0;
  for (const t of c.flow) {
    net += t.net;
    buy += t.buy;
    sell += t.sell;
  }
  if (buy + sell <= 0 || buy / (buy + sell) < MIN_FLOW_BUY_SHARE) return null;
  if (c.launchPrice <= 0 || c.lastPrice <= 0) return null;
  const peakDd = c.peakPrice > 0 ? 1 - c.lastPrice / c.peakPrice : 0;
  const multiple = c.lastPrice / c.launchPrice;

  if (
    realSol >= LATE_MIN_REAL_SOL &&
    realSol <= LATE_MAX_REAL_SOL &&
    multiple >= LATE_MIN_MULTIPLE &&
    multiple <= LATE_MAX_MULTIPLE &&
    c.trades >= LATE_MIN_TRADES &&
    c.buyers.size >= LATE_MIN_BUYERS &&
    net >= LATE_MIN_FLOW_NET_SOL
  ) {
    return 'late';
  }
  if (
    slot - c.createdSlot <= EARLY_MAX_AGE_SLOTS &&
    realSol >= EARLY_MIN_REAL_SOL &&
    realSol <= EARLY_MAX_REAL_SOL &&
    multiple >= EARLY_MIN_MULTIPLE &&
    multiple <= EARLY_MAX_MULTIPLE &&
    c.buyers.size >= EARLY_MIN_BUYERS &&
    peakDd <= MAX_PEAK_DRAWDOWN &&
    net >= MIN_FLOW_NET_SOL
  ) {
    return 'early';
  }
  return null;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  observe(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();

  for (const f of batch.fills) {
    if (f.side === 'buy') {
      const late = pendingLate.get(f.mint) ?? false;
      pendingLate.delete(f.mint);
      if (f.status === 'filled' && !held.has(f.mint)) {
        held.set(f.mint, { entrySlot: f.slot, peakRatio: 1, late });
      }
    }
    if (f.side === 'sell') {
      exiting.delete(f.mint);
      if (f.status === 'filled') held.delete(f.mint);
    }
  }

  // ---- exits first ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (exiting.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: batch.slot, peakRatio: 1, late: false };
      held.set(mint, h);
    }
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const ratio =
      pos.cost_lamports > 0n ? (p * Number(pos.token_amount)) / Number(pos.cost_lamports) : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = batch.slot - h.entrySlot;
    const stale = h.late
      ? age >= LATE_STALE_SLOTS && ratio > 0.95 && ratio < 1.1
      : age >= EARLY_STALE_SLOTS && ratio < 1.1;
    const shouldSell =
      ratio >= BANK_IT ||
      ratio <= STOP_LOSS ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * (1 - TRAIL_DROP)) ||
      stale;
    if (shouldSell && pos.token_amount > 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      exiting.add(mint);
    }
  }

  // ---- entries: late sleeve gets first claim on slots ----
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports();
  let earlyOpen = 0;
  for (const h of held.values()) if (!h.late) earlyOpen += 1;
  for (const late of pendingLate.values()) if (!late) earlyOpen += 1;

  const candidates: { mint: string; sleeve: 'late' | 'early' }[] = [];
  const seenThisBatch = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || seenThisBatch.has(e.mint)) continue;
    seenThisBatch.add(e.mint);
    if (attempted.has(e.mint) || state.positions.has(e.mint)) continue;
    const c = coins.get(e.mint);
    const curve = state.curves.get(e.mint);
    if (!c || !curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const sleeve = sleeveFor(c, batch.slot, realSol);
    if (sleeve) candidates.push({ mint: e.mint, sleeve });
  }
  candidates.sort((a, b) => (a.sleeve === b.sleeve ? 0 : a.sleeve === 'late' ? -1 : 1));

  for (const { mint, sleeve } of candidates) {
    if (orders.length >= cap || slots <= 0) break;
    if (sleeve === 'early' && earlyOpen >= EARLY_MAX_CONCURRENT) continue;
    if (sleeve === 'late' && batch.slot - lastLateEntrySlot < PACE_SLOTS) continue;
    if (sleeve === 'early' && batch.slot - lastEarlyEntrySlot < PACE_SLOTS) continue;
    const ceiling = sleeve === 'late' ? LATE_MAX_STAKE_LAMPORTS : EARLY_MAX_STAKE_LAMPORTS;
    const sizeCap = state.maxBuyLamports(mint);
    const stake = sizeCap < ceiling ? sizeCap : ceiling;
    if (stake < MIN_STAKE_LAMPORTS) continue;
    if (free < stake + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    attempted.add(mint);
    if (sleeve === 'late') lastLateEntrySlot = batch.slot;
    else lastEarlyEntrySlot = batch.slot;
    pendingLate.set(mint, sleeve === 'late');
    if (sleeve === 'early') earlyOpen += 1;
    free -= stake + tx;
    slots -= 1;
  }

  // Bound memory: forget coins too old to enter and not held. Late coins
  // can qualify at any age, so only forget ones whose curve is complete
  // or that never gathered reserve and are long past the early window.
  if (batch.seq % 500 === 0) {
    for (const [mint, c] of coins) {
      const curve = state.curves.get(mint);
      const dead =
        curve?.complete ||
        (batch.slot - c.createdSlot > EARLY_MAX_AGE_SLOTS * 4 &&
          (curve === undefined || curve.real_quote_reserves < 2_000_000_000n));
      if (dead && !state.positions.has(mint)) coins.delete(mint);
    }
  }

  return orders;
}

await runBot({ onBatch });
