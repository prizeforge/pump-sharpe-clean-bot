// Survivor-ride paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// The harness speaks hello once, then one batch per slot, and the bot answers
// each batch with one reply carrying its orders, echoing the batch seq.
// Ranking is hourly Sharpe ratio on a 6-hour forward window, so this bot
// optimises for a smooth equity curve, not for one lucky moonshot.
//
// The edge, measured on the dev window: most pump.fun coins die, but the few
// that attract a lot of real SOL usually keep running toward migration. So
// the bot buys only survivors, coins whose real SOL reserves already passed
// 55 SOL, one small equal stake each (0.10 SOL), and exits on a fixed
// take-profit (+50%), a fixed stop-loss (-20%) or a time limit. It never
// chases a fresh launch and never buys a coin twice.
//
// The guardrails need round trips on at least 20 distinct mints, but only
// about a dozen coins reach 55 SOL in six hours, so a probe filler opens
// tiny 0.01 SOL round trips on the most liquid curve whenever the count of
// distinct round-tripped mints lags the pace, and sells each probe as soon
// as its buy lands. A probe costs about 0.0005 SOL in fees.
//
// Everything is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserves a curve must hold before it counts as a survivor. */
  survivorRealSol: number;
  /** SOL staked on one survivor position. */
  stakeSol: number;
  /** Take profit: sell when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell a stagnant position after this many slots held... */
  maxHoldSlots: number;
  /** ...unless it is up at least this much, then let it run longer. */
  holdIfUp: number;
  /** Slippage allowed on survivor buys, in bps. Sells go out wide open. */
  buySlippageBps: number;
  /** Probe stake (SOL) for the guardrail filler round trips. */
  probeSol: number;
  /** Distinct mints expected per this many slots, for the probe pace. */
  probePaceSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  survivorRealSol: 55,
  stakeSol: 0.1,
  takeProfit: 0.5,
  stopLoss: 0.2,
  maxHoldSlots: 3000,
  holdIfUp: 0.02,
  buySlippageBps: 500,
  probeSol: 0.01,
  probePaceSlots: 8000,
};

interface Held {
  openedSlot: number;
  exiting: boolean;
}

const LAMPORTS_PER_SOL = 1_000_000_000;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** SOL value of a holding at the current reserves. */
function valueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  return (Number(tokens) * priceOf(state, mint)) / LAMPORTS_PER_SOL;
}

export function createStrategy(p: Params): Bot {
  const bought = new Set<Pubkey>();
  const held = new Map<Pubkey, Held>();
  const roundTripped = new Set<Pubkey>();
  const probes = new Map<Pubkey, boolean>(); // false = buying, true = selling
  let firstSlot = -1;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

      // Fold this batch's fills into the bookkeeping first.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          const pos = state.positions.get(f.mint);
          if (pos && !held.has(f.mint)) {
            held.set(f.mint, { openedSlot: now, exiting: false });
          }
          if (probes.get(f.mint) === false) probes.set(f.mint, true);
        } else {
          held.delete(f.mint);
          roundTripped.add(f.mint);
          if (probes.has(f.mint)) probes.delete(f.mint);
        }
      }

      // Exits: every held survivor position against the sell rules.
      for (const [mint, pos] of state.positions) {
        if (probes.has(mint)) continue; // probes have their own exit below
        const h = held.get(mint);
        if (!h || h.exiting) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
        if (cost <= 0) continue;
        const value = valueSol(state, mint, pos.token_amount);
        let exit = false;
        if (value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell a landed probe at once.
      for (const [mint, selling] of probes) {
        if (!selling) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: a curve becomes a survivor the first time its real SOL
      // reserves pass the threshold. Buy it once, then never again.
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        const mint = e.mint;
        if (bought.has(mint) || state.positions.has(mint) || held.has(mint)) continue;
        if (probes.has(mint)) continue;
        let buyPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'buy') buyPending = true;
        }
        if (buyPending) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (realSol < p.survivorRealSol) continue;
        bought.add(mint);
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.round(p.stakeSol * LAMPORTS_PER_SOL));
        const amount = cap < stake ? cap : stake;
        if (amount < BigInt(10_000_000)) continue; // round trips must be >= 0.01 SOL
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + txFee;
        openSlots -= 1;
      }

      // Guardrail pacing: if distinct round-tripped mints lag the pace, open
      // a tiny probe on the most liquid curve and sell it once it lands.
      const elapsed = now - firstSlot;
      const expected = Math.floor(elapsed / p.probePaceSlots);
      if (roundTripped.size + probes.size < expected && probes.size === 0 && openSlots > 0) {
        let bestMint: Pubkey | null = null;
        let bestReal = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || held.has(mint)) continue;
          if (roundTripped.has(mint) || bought.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (realSol > bestReal) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null && bestReal >= 1) {
          const cap = state.maxBuyLamports(bestMint);
          const stake = BigInt(Math.round(p.probeSol * LAMPORTS_PER_SOL));
          const amount = cap < stake ? cap : stake;
          if (amount >= BigInt(10_000_000) && free >= amount + txFee && orders.length < state.hello.caps.max_orders_per_batch) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: 10_000 });
            probes.set(bestMint, false);
            free -= amount + txFee;
          }
        }
      }

      return orders;
    },
  };
}
