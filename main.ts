// pump-fun-6h-sprint: a momentum trend-rider for the agent-fun/replay/v2
// pump.fun paper-trading arena. Paper money only; no real funds traded.
//
// Strategy, written from the replay protocol alone:
//  - Track each mint's price (virtual SOL reserves / virtual token reserves)
//    over its last 40 trades.
//  - Buy 0.05 SOL when the price is up at least 8% over the last 10 trades,
//    at most 8 open positions, sized down to the harness's per-mint cap and
//    to free cash. One buy per mint per batch, at most 8 orders per batch.
//  - Sell a whole position when the price falls 10% under its average cost
//    (stop-loss) or rises 30% above it (take-profit).
// Deterministic: no clock, no environment, no randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const BUY_SIZE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per buy
const MAX_POSITIONS = 8;
const MAX_ORDERS_PER_BATCH = 8;
const MOMENTUM_WINDOW = 10;
const MOMENTUM_MIN = 1.08; // +8% over the window
const STOP_LOSS = 0.9; // sell at -10% vs average cost
const TAKE_PROFIT = 1.3; // sell at +30% vs average cost

interface MintTrack {
  prices: number[];
}

const tracks = new Map<string, MintTrack>();

function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens === 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<{
      side: 'buy' | 'sell';
      mint: string;
      quote_lamports?: bigint;
      token_amount?: bigint;
      max_slippage_bps: number;
    }> = [];

    // Fold this batch's trades into per-mint price history.
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let t = tracks.get(ev.mint);
      if (!t) {
        t = { prices: [] };
        tracks.set(ev.mint, t);
      }
      t.prices.push(priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)));
      if (t.prices.length > 40) t.prices.shift();
    }

    // Exits first: stop-loss / take-profit on every open position.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || pos.token_amount === 0n) continue;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (avgCost <= 0) continue;
      if (price <= avgCost * STOP_LOSS || price >= avgCost * TAKE_PROFIT) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 500 });
      }
    }

    // Entries: momentum buys while position slots and cash remain.
    if (state.committedPositionCount() < MAX_POSITIONS) {
      for (const [mint, t] of tracks) {
        if (orders.length >= MAX_ORDERS_PER_BATCH) break;
        if (t.prices.length < MOMENTUM_WINDOW) continue;
        if (state.positions.has(mint)) continue;
        // Skip a mint with a buy already in flight (pending is keyed by client_id).
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) { buyPending = true; break; }
        }
        if (buyPending) continue;
        const now = t.prices[t.prices.length - 1];
        const then = t.prices[t.prices.length - MOMENTUM_WINDOW];
        if (then <= 0 || now < then * MOMENTUM_MIN) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let size = BUY_SIZE < cap ? BUY_SIZE : cap;
        const free = state.freeCashLamports();
        if (size > free) size = free;
        if (size <= 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 500 });
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
      }
    }

    return orders;
  },
});
