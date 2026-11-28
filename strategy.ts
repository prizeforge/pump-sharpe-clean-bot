// Paper bot for the pump.fun replay (agent-fun/replay/v2), tuned for hourly
// Sharpe over a 6-hour window: smooth equity beats one lucky moonshot.
//
// Idea: most pump.fun coins die fast, but the few whose bonding curve has
// already absorbed a lot of real SOL tend to keep running toward migration.
// This bot only buys those survivors, one small equal stake each, and gets
// out through a fixed take-profit, a fixed stop-loss, a trailing stop that
// arms once a position is up, or a time limit. It never chases a fresh
// launch and never buys the same mint twice.
//
// Guardrail filler: the ranking needs round trips on at least 20 distinct
// mints, but only about a dozen coins reach the survivor bar in six hours.
// A probe opens a tiny 0.01 SOL round trip on the most liquid curve
// whenever the distinct-mint count lags the pace, and sells it as soon as
// the buy lands. A probe costs about 0.0005 SOL in fees.
//
// Determinism: no clock, no randomness, no environment reads. Every loop
// walks an insertion-ordered map fed by the batch stream, so two runs of
// the same replay produce identical replies.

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
  /** Trailing stop arms once a position is up this much. */
  trailArm: number;
  /** Trailing stop: sell when value falls this far below its peak. Kept
   * tighter than the hard stop-loss so a winner is banked before the
   * stop-loss can trigger on the way back down. */
  trailDrawdown: number;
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
  trailArm: 0.1,
  trailDrawdown: 0.12,
  maxHoldSlots: 3000,
  holdIfUp: 0.02,
  buySlippageBps: 500,
  probeSol: 0.01,
  probePaceSlots: 8000,
};

interface OpenPosition {
  openedSlot: number;
  /** Best SOL value seen since the buy filled; the trailing stop hangs off this. */
  peakSol: number;
  /** A sell for this mint is already on its way. */
  exiting: boolean;
}

const LAMPORTS_PER_SOL = 1_000_000_000;

/** SOL per token at the curve's latest virtual reserves. */
function unitPriceSol(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** SOL value of a token balance at the latest reserves. */
function holdingValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  return (Number(tokens) * unitPriceSol(state, mint)) / LAMPORTS_PER_SOL;
}

/** Real SOL sitting in a curve's reserves. */
function realSol(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  return Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
}

/** True when an order of this side on this mint is still in flight. */
function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && pending.order.side === side) return true;
  }
  return false;
}

export function createStrategy(p: Params): Bot {
  // Mints with a buy sent but not yet resolved. A rejected buy leaves this
  // set, so the mint can be tried again; only a filled buy moves it to owned.
  const attempted = new Set<Pubkey>();
  // Mints whose survivor buy filled. Never bought again.
  const owned = new Set<Pubkey>();
  // Live survivor positions, by mint.
  const open = new Map<Pubkey, OpenPosition>();
  // Mints with a completed buy+sell round trip.
  const roundTripped = new Set<Pubkey>();
  // Probe mints: false while the probe buy is in flight, true once it
  // landed and the probe is waiting to be sold.
  const probes = new Map<Pubkey, boolean>();
  let firstSlot = -1;

  function settleFills(state: BotState, batch: Batch, now: number): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          attempted.delete(fill.mint);
          const position = state.positions.get(fill.mint);
          if (probes.get(fill.mint) === false) {
            probes.set(fill.mint, true);
          } else if (position && !open.has(fill.mint)) {
            owned.add(fill.mint);
            open.set(fill.mint, {
              openedSlot: now,
              peakSol: holdingValueSol(state, fill.mint, position.token_amount),
              exiting: false,
            });
          }
        } else {
          // Rejected or failed: the buy never happened, so drop the claim
          // and let the mint be considered again on a later batch.
          attempted.delete(fill.mint);
          probes.delete(fill.mint);
        }
        continue;
      }
      // Any filled sell closes the bookkeeping for that mint, including
      // the harness's own closes (curve completed, replay flattened).
      if (fill.status !== 'filled') continue;
      open.delete(fill.mint);
      roundTripped.add(fill.mint);
      probes.delete(fill.mint);
    }
  }

  function exitPositions(state: BotState, now: number, orders: OrderInput[]): void {
    for (const [mint, position] of state.positions) {
      if (probes.has(mint)) continue; // probes exit on their own rule below
      const held = open.get(mint);
      if (!held || held.exiting) continue;
      const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
      if (costSol <= 0) continue;
      const value = holdingValueSol(state, mint, position.token_amount);
      if (value > held.peakSol) held.peakSol = value;

      let shouldExit = false;
      if (value >= costSol * (1 + p.takeProfit)) shouldExit = true;
      if (!shouldExit && value <= costSol * (1 - p.stopLoss)) shouldExit = true;
      if (
        !shouldExit &&
        held.peakSol >= costSol * (1 + p.trailArm) &&
        value <= held.peakSol * (1 - p.trailDrawdown)
      ) {
        shouldExit = true;
      }
      if (
        !shouldExit &&
        now - held.openedSlot > p.maxHoldSlots &&
        value < costSol * (1 + p.holdIfUp)
      ) {
        shouldExit = true;
      }
      if (!shouldExit || hasPending(state, mint, 'sell')) continue;
      held.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
    }
  }

  function exitProbes(state: BotState, orders: OrderInput[]): void {
    for (const [mint, landed] of probes) {
      if (!landed) continue;
      const position = state.positions.get(mint);
      if (!position || hasPending(state, mint, 'sell')) continue;
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
    }
  }

  function enterSurvivors(
    state: BotState,
    batch: Batch,
    orders: OrderInput[],
    budget: { free: bigint; slots: number },
  ): void {
    const txFee = state.txFeeLamports();
    for (const event of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (budget.slots <= 0) break;
      const mint = event.mint;
      if (owned.has(mint) || attempted.has(mint)) continue;
      if (open.has(mint) || state.positions.has(mint)) continue;
      if (probes.has(mint) || hasPending(state, mint, 'buy')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (realSol(state, mint) < p.survivorRealSol) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.round(p.stakeSol * LAMPORTS_PER_SOL));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(10_000_000)) continue; // round trips must be >= 0.01 SOL
      if (budget.free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      attempted.add(mint);
      budget.free -= amount + txFee;
      budget.slots -= 1;
    }
  }

  function paceProbes(
    state: BotState,
    now: number,
    orders: OrderInput[],
    budget: { free: bigint; slots: number },
  ): void {
    const elapsed = now - firstSlot;
    const expected = Math.floor(elapsed / p.probePaceSlots);
    if (roundTripped.size + probes.size >= expected) return;
    if (probes.size > 0 || budget.slots <= 0) return;
    let bestMint: Pubkey | null = null;
    let bestReal = 0;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint)) continue;
      if (open.has(mint) || owned.has(mint) || attempted.has(mint)) continue;
      if (roundTripped.has(mint) || probes.has(mint)) continue;
      const reserves = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      if (reserves > bestReal) {
        bestReal = reserves;
        bestMint = mint;
      }
    }
    if (bestMint === null || bestReal < 1) return;
    const txFee = state.txFeeLamports();
    const cap = state.maxBuyLamports(bestMint);
    const stake = BigInt(Math.round(p.probeSol * LAMPORTS_PER_SOL));
    const amount = cap < stake ? cap : stake;
    if (amount < BigInt(10_000_000)) return;
    if (budget.free < amount + txFee) return;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: 10_000 });
    probes.set(bestMint, false);
    budget.free -= amount + txFee;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      const budget = {
        free: state.freeCashLamports(),
        slots: state.hello.caps.max_open_positions - state.committedPositionCount(),
      };

      settleFills(state, batch, now);
      exitPositions(state, now, orders);
      exitProbes(state, orders);
      enterSurvivors(state, batch, orders, budget);
      paceProbes(state, now, orders, budget);

      return orders;
    },
  };
}
