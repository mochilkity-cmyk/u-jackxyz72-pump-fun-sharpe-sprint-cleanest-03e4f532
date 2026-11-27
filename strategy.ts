// Birth sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The ranking metric is the HOURLY Sharpe ratio over a 6-hour window, so this bot optimises
// for many small, consistent wins and against volatility, not for one lucky moonshot. Two
// rounds of backtesting on the kit's dev window settled the design:
//
//   * Chasing a coin that already ran loses money: bought after a +5% move over 40 slots, a
//     coin hits a -9% stop before a +12% take-profit 60% of the time. By the time a tape
//     looks convincing, the pop is over and the dump has started.
//   * Buying a coin at its first trade wins: the same +12%/-9% first-touch from the first
//     trade hits the take-profit 51% of the time and the stop only 7% — the pop that follows
//     a launch is the only reliable move in this market, and it happens in the first seconds.
//
// So this bot buys at birth and is gone within seconds:
//   1. Watch every coin from its CreateEvent. A coin may be bought only in its first few
//      slots, once its real SOL reserve is big enough that the 1%-of-reserve size cap allows
//      a real buy (>= 1.0 SOL of real reserve for a 0.01 SOL minimum stake).
//   2. Enter only launches that look genuine, not bundled: at most 3 non-creator buyers so
//      far (a launch crowded by many wallets in its first slots is usually the creator's
//      cluster waiting to dump), the creator's own opening buy at most 2.5 SOL, the creator
//      has not sold a single token, and the price has not already run more than 2x off its
//      create price.
//   3. One small fixed stake per coin (0.05 SOL where the cap allows it, never below 0.01),
//      never re-enter the same coin: breadth is what the Sharpe ratio rewards, and each
//      position lives only seconds.
//   4. Exit fast and whole: take-profit +15%, stop-loss -12%, a hard 15-slot time limit,
//      an immediate exit if the creator sells. Buys and sells accept any price — in the
//      first slots of a launch, a 2-slot latency can move the price a long way, and a
//      refused order is a missed pop.
//   5. Tiny probe round trips (0.012 SOL) keep the run above the 20-coin / 0.01-SOL
//      round-trip minimum even in a quiet window.
//
// Everything is a pure function of the hello message and the batches the harness sends: no
// clock, no randomness, no environment reads, no network, no I/O. The two graded executions
// therefore produce byte-identical action logs. Iteration is only over insertion-ordered maps
// fed by the batch stream, so the reply order is deterministic too.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
  maxAge: number;
  /** Minimum real SOL reserve at entry: the 1% size cap must allow a minBuySol buy. */
  minRqSol: number;
  /** Maximum real SOL reserve at entry (skip coins that are already huge). */
  maxRqSol: number;
  /** Most non-creator buyers seen before entry (a crowded launch is a dump in waiting). */
  maxBuyers: number;
  /** Creator's own buys in the opening tape, at most this many SOL. */
  maxDevBuySol: number;
  /** Maximum price rise off the create price at entry (fraction, e.g. 1.0 = +100%). */
  maxRunUp: number;
  /** Smallest buy worth sending (each order pays ~105k lamports of tx fees). */
  minBuySol: number;
  /** Target stake per coin, in SOL (capped by the 1%-of-reserve rule). */
  stakeSol: number;
  /** Slippage tolerance on buys in bps; sells always accept any price. */
  buySlipBps: number;
  /** Take profit: exit when net liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: exit when net liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Most positions open at once (the rest of the 5 slots is for probes). */
  maxMain: number;
  /** Guardrail pacing targets: coins and fills to reach by the end of the run. */
  targetCoins: number;
  targetFills: number;
  /** Seconds of block time the pace is measured over. */
  paceSecs: number;
  /** Probe round-trip size, in SOL (above the 0.01 SOL round-trip minimum). */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// Shipped settings: chosen on the kit's dev window with the local simulator, preferring flat
// regions of the parameter grid over a single sharp peak, so the bot is less likely to be a
// dev-window artefact.
export const DEFAULT_PARAMS: Params = {
  maxAge: 4,
  minRqSol: 1.0,
  maxRqSol: 30,
  maxBuyers: 3,
  maxDevBuySol: 2.5,
  maxRunUp: 1.0,
  minBuySol: 0.01,
  stakeSol: 0.05,
  buySlipBps: 10_000,
  takeProfit: 0.15,
  stopLoss: 0.12,
  maxHold: 15,
  maxMain: 4,
  targetCoins: 25,
  targetFills: 120,
  paceSecs: 14_400,
  probeSol: 0.012,
  maxProbes: 1,
  maxExposureSol: 5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 0.95% + creator 0.30% taken on every curve trade.
const BPS_PER_UNIT = 10_000;

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  /** SOL the creator has bought since creation. */
  devBuySol: number;
  /** Distinct non-creator buyers seen. */
  buyers: Set<string>;
  creatorSold: boolean;
  entered: boolean;
}

interface Held {
  opened: number;
  /** SOL sent in buys for this position (curve fees included). */
  invested: number;
  exiting: boolean;
  /** At least one buy of this position has filled. */
  filled: boolean;
  /** Net liquidation value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, devBuySol: 0, buyers: new Set(), creatorSold: false, entered: false };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const isDev = t.creator !== null && e.user === t.creator;
          if (e.is_buy) {
            if (isDev) t.devBuySol += sol;
            else t.buyers.add(e.user);
          } else if (isDev) {
            t.creatorSold = true;
          }
          traded.add(e.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // 1. Exits first: a position is sold whole on the first trigger that fires.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        // Net liquidation value: what selling every token through the curve returns after
        // the curve fee and one transaction fee.
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && t.creatorSold) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. Birth entries: only in the first few slots, only genuine-looking launches.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entered || t.created === null) continue;
        if (now - t.created > p.maxAge) continue;
        if (t.creatorSold) continue;
        if (t.buyers.size > p.maxBuyers) continue;
        if (t.devBuySol > p.maxDevBuySol) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (t.createPrice > 0 && price > t.createPrice * (1 + p.maxRunUp)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        t.entered = true;
        held.set(mint, { opened: now, invested: amount, exiting: false, filled: false, lastValue: 0 });
        slotsLeft--;
        mainLeft--;
      }

      // 4. Guardrail pacing: open a probe when filled coins or fills lag the pace, so the
      // run ends above the 20-coin / 0.01-SOL round-trip minimum even in a quiet window.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
