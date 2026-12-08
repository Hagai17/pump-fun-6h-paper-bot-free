// Pump.fun 6H paper bot: steady-climb momentum, bought like a limit order.
//
// Most new bonding curves die quietly, and chasing a vertical candle pays the
// curve fees (~1.25% each way) and then the dump. This bot only buys a coin
// that strangers have already put real SOL behind and that is climbing
// steadily: 5-18 SOL of real reserve, at least 25 distinct buyers, price up
// 20-100% over the last 50 trades but not vertical over the last 10, still
// near its peak, and recent buy flow dominating sell flow.
//
// The buy's max slippage is tight (200 bps), so it behaves like a limit
// price: if the price runs away during the 2-slot latency the order is
// rejected for free instead of filling at the top, and the coin may qualify
// again on a later batch. Size is the harness cap (1% of real reserve) up to
// a flat ceiling. Exits are mechanical and quick: -10% stop, trailing stop
// armed at +15%, take profit at +60%, and a time stop for sideways coins.
// One filled entry per coin, ever. An equity drawdown brake shrinks size,
// then stops new entries; if the window is well advanced and the 20-coin
// round-trip guardrail is still short, filters loosen and size drops so the
// bar is met with small trades.
//
// Deterministic: no clock, no randomness; decisions depend only on the event
// stream, and ties break on the mint string.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters (normal mode).
const MIN_RESERVE_SOL = 5;
const MAX_RESERVE_SOL = 18;
const MIN_TRADES = 51;
const MIN_BUYERS = 25;
const MIN_MOMENTUM_50 = 1.2; // price vs ~50 trades ago (see below)
const MAX_MOMENTUM_50 = 2.0; // above this it is a vertical chase, skip
const MIN_MOMENTUM_10 = 1.0;
const MAX_MOMENTUM_10 = 1.35;
const MAX_DRAWDOWN_FROM_PEAK = 0.1;
const RECENT_WINDOW = 20; // trades in the flow window
const MIN_RECENT_BUY_SOL = 0.8;
const MIN_FLOW_RATIO = 1.5; // recent buy SOL / recent sell SOL
const MAX_AGE_SLOTS = 30_000;

// Sizing.
const MAX_STAKE_LAMPORTS = 200_000_000n; // 0.20 SOL
const MIN_STAKE_LAMPORTS = 40_000_000n; // 0.04 SOL, safely over the 0.01 round-trip bar

// Exits (value / cost ratios, fees already inside cost).
const STOP_LOSS = 0.9;
const TRAIL_ARM = 1.15;
const TRAIL_KEEP = 0.9; // sell when value falls to 90% of its peak ratio
const TAKE_PROFIT = 1.6;
const TIME_STOP_SLOTS = 800;
const TIME_STOP_MIN_RATIO = 1.03;
const MAX_HOLD_SLOTS = 4_000;

// Quota fallback: the guardrail needs round trips on >= 20 coins. If the
// window is well advanced and we are short, loosen the filters and trade
// small rather than miss the bar.
const QUOTA_TARGET = 24;
const QUOTA_AFTER_SLOTS = 25_000;

interface Coin {
  createdSlot: number | null;
  firstSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  prices: number[]; // last prices, lamports per token, oldest first
  flows: { buy: number; sell: number }[]; // last trades' SOL volumes
  peakPrice: number;
  lastPrice: number;
  entered: boolean;
  entrySlot: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const soldMints = new Set<string>();
let firstBatchSlot = -1;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createdSlot: null,
      firstSlot: slot,
      trades: 0,
      buys: 0,
      sells: 0,
      buyers: new Set(),
      prices: [],
      flows: [],
      peakPrice: 0,
      lastPrice: 0,
      entered: false,
      entrySlot: -1,
      peakRatio: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(virtualToken);
  if (!(vt > 0)) return 0;
  return Number(virtualQuote) / vt;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const orders: OrderInput[] = [];
    const touched: string[] = [];
    const touchedSet = new Set<string>();

    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled' && !f.client_id.startsWith('_')) {
        soldMints.add(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // Tight buy slippage acts as a limit price: a rejected buy means the
        // price ran away during latency. Let the coin qualify again later
        // instead of burning its one entry on a fill that never happened.
        const c = coins.get(f.mint);
        if (c !== undefined && !state.positions.has(f.mint)) c.entered = false;
      }
    }

    for (const e of batch.events) {
      const c = coinFor(e.mint, e.slot);
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.lastPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (c.peakPrice === 0) c.peakPrice = c.lastPrice;
      } else if (e.event === 'TradeEvent') {
        c.trades += 1;
        const sol = Number(e.quote_amount) / SOL;
        if (e.is_buy) {
          c.buys += 1;
          c.buyers.add(e.user);
          c.flows.push({ buy: sol, sell: 0 });
        } else {
          c.sells += 1;
          c.flows.push({ buy: 0, sell: sol });
        }
        if (c.flows.length > RECENT_WINDOW) c.flows.shift();
        const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (p > 0) {
          c.lastPrice = p;
          if (p > c.peakPrice) c.peakPrice = p;
          c.prices.push(p);
          if (c.prices.length > 80) c.prices.shift();
        }
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits first: free slots and cash before considering entries ---
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      const price =
        curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
          : c.lastPrice;
      const value = (Number(holding.token_amount) * price) / SOL;
      equity += value;
      const cost = Number(holding.cost_lamports) / SOL;
      if (!(cost > 0)) continue;
      const ratio = value / cost;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      if (pendingMints.has(mint)) continue;
      const heldSlots = c.entrySlot >= 0 ? batch.slot - c.entrySlot : 0;
      const shouldSell =
        ratio <= STOP_LOSS ||
        ratio >= TAKE_PROFIT ||
        (c.peakRatio >= TRAIL_ARM && ratio <= c.peakRatio * TRAIL_KEEP) ||
        (heldSlots >= TIME_STOP_SLOTS && ratio < TIME_STOP_MIN_RATIO) ||
        heldSlots >= MAX_HOLD_SLOTS;
      if (shouldSell && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 2_000,
        });
        pendingMints.add(mint);
      }
    }

    // --- entries ---
    const elapsed = batch.slot - firstBatchSlot;
    const committed = state.committedPositionCount();
    const quotaMode =
      elapsed >= QUOTA_AFTER_SLOTS && soldMints.size + committed < QUOTA_TARGET;
    // Drawdown brake: shrink, then stop, as equity falls from the 10 SOL start.
    const startSol = Number(state.hello.capital.lamports) / SOL;
    let sizeScale = 1;
    if (equity < startSol * 0.88) sizeScale = 0.5;
    if (equity < startSol * 0.8 && !quotaMode) return orders;

    let slotsFree = state.hello.caps.max_open_positions - committed;
    // A sell sent this batch does not free its slot until it fills.
    let freeCash = state.freeCashLamports();
    const tx = state.txFeeLamports();

    interface Candidate {
      mint: string;
      score: number;
      stake: bigint;
    }
    const candidates: Candidate[] = [];

    for (const mint of touched) {
      if (slotsFree <= 0) break;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.entered || state.positions.has(mint) || pendingMints.has(mint)) continue;

      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const minReserve = quotaMode ? 1.5 : MIN_RESERVE_SOL;
      if (reserveSol < minReserve || reserveSol > MAX_RESERVE_SOL) continue;
      if (c.trades < (quotaMode ? 15 : MIN_TRADES)) continue;
      if (c.buyers.size < (quotaMode ? 10 : MIN_BUYERS)) continue;
      if (c.createdSlot !== null && batch.slot - c.createdSlot > MAX_AGE_SLOTS) continue;
      if (c.prices.length < 51 || c.lastPrice <= 0) continue;

      const mom50 = c.lastPrice / c.prices[c.prices.length - 51];
      const mom10 = c.lastPrice / c.prices[c.prices.length - 11];
      if (mom50 < (quotaMode ? 1.0 : MIN_MOMENTUM_50) || mom50 > MAX_MOMENTUM_50) continue;
      if (mom10 < (quotaMode ? 0.98 : MIN_MOMENTUM_10) || mom10 > MAX_MOMENTUM_10) continue;
      if (c.peakPrice > 0 && c.lastPrice < c.peakPrice * (1 - MAX_DRAWDOWN_FROM_PEAK)) continue;

      let recentBuy = 0;
      let recentSell = 0;
      for (const f of c.flows) {
        recentBuy += f.buy;
        recentSell += f.sell;
      }
      if (recentBuy < (quotaMode ? 0.3 : MIN_RECENT_BUY_SOL)) continue;
      if (recentBuy < recentSell * (quotaMode ? 1.1 : MIN_FLOW_RATIO)) continue;

      const cap = state.maxBuyLamports(mint);
      const ceiling = quotaMode ? 80_000_000n : MAX_STAKE_LAMPORTS;
      let stake = cap < ceiling ? cap : ceiling;
      if (sizeScale < 1) stake = stake / 2n;
      const minStake = quotaMode ? 15_000_000n : MIN_STAKE_LAMPORTS;
      if (stake < minStake) continue;

      // Prefer broad, steady climbs with strong flow; deterministic tie-break.
      const score =
        Math.min(mom50, 1.8) + Math.min(c.buyers.size, 80) / 200 + Math.min(recentBuy, 3) / 10;
      candidates.push({ mint, score, stake });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const cand of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < cand.stake + tx) continue;
      const c = coins.get(cand.mint);
      if (c === undefined) continue;
      c.entered = true;
      c.entrySlot = batch.slot;
      c.peakRatio = 0;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.stake,
        max_slippage_bps: 200,
      });
      freeCash -= cand.stake + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
