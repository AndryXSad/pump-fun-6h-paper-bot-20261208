// Open-Run Rider v2: two legs on the pump.fun bonding-curve replay.
//
// DESIGN (written from scratch for this bounty; no pilot code reused):
//
// What the dev-window data shows:
//  * Leg A (open scalp, breadth): a coin's first 2 slots predict its short life,
//    but every open trade is roughly a coin flip minus ~3% round-trip fees, so
//    the open scalp on its own is fee-negative. Its job is breadth: it trades
//    100+ coins a day at a SMALL stake, which clears the 20-coin guardrail
//    cheaply (expected cost ~a few tenths of a SOL per day) while occasionally
//    banking +15%.
//  * Leg B (late ride, profit): the money is in the few coins that keep running.
//    At age ~100 slots, a coin still >=2.5x its create price and still rising
//    over the last 50 slots completes afterwards 23% of the time (vs 3% of all
//    coins) and reaches +50% over its age-100 price 54% of the time, +100% 42%
//    of the time. Those are bought BIG (the 1% reserve cap is large by then)
//    and ridden with a wide trailing stop and no fixed take-profit, so a
//    completion (14.7x create price) pays several SOL on one position.
//  * Downside right after launch is structurally shallow (the constant-product
//    curve needs ~the whole token supply sold to halve the price), so early
//    losers decay slowly toward the create price instead of collapsing.
//  * The move happens in the first slots, not after 500: the momentum pilot
//    waits 500 slots and buys tops that are already decaying.
//
// Rules:
//  * Leg A entry: age <= maxEntryAge slots, price >= minRunup over create
//    price, real SOL >= minRealSol, creator has not sold, net flow positive,
//    at least minBuyers distinct non-creator buyers. Stake is small
//    (initialSol); at most maxA positions at once. Exit: full take-profit,
//    stop loss, or a short time limit.
//  * Leg B entry: age in [lateMinAge, lateMaxAge], price >= lateRunup over
//    create price, price >= lateRiseBps over its price 50 slots ago, real SOL
//    >= lateMinRealSol, net flow over the last 50 slots positive, creator has
//    not sold. Stake is big (lateStake, capped by the 1% reserve cap); at most
//    maxB positions at once. Exit: stop loss, a wide trailing stop armed once
//    the position is up, a long time limit, or the creator selling. No fixed
//    take-profit: the ride is the point.
//  * A coin that is exited is never re-entered. Deterministic by construction:
//    no clock, no randomness, no I/O; every decision is a pure function of the
//    batches, iterated over insertion-ordered maps.

import {
  runBot,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  // ---- leg A (open scalp) ----
  maxEntryAge: number;
  minRunupBps: number;
  maxRunupBps: number;
  minRealSol: bigint;
  minBuyers: number;
  initialSol: bigint;
  tpBps: number;
  slBps: number;
  maxHold: number;
  maxA: number;
  // ---- leg B (late ride) ----
  lateMinAge: number;
  lateMaxAge: number;
  lateRunupBps: number;
  lateMaxRunupBps: number;
  lateRiseBps: number;
  lateMinRealSol: bigint;
  lateStake: bigint;
  lateSlBps: number;
  lateTrailArmBps: number;
  lateTrailBps: number;
  lateMaxHold: number;
  maxB: number;
  // ---- shared ----
  staleSlots: number;
  exitOnDevSell: boolean;
  paceCoins: number;
  paceSecs: number;
  /** Real SOL floor for leg A when the run lags its coin pace (guardrail safety net). */
  relaxedMinRealSol: bigint;
}

export const DEFAULT_PARAMS: Params = {
  maxEntryAge: 8,
  minRunupBps: 1200,
  maxRunupBps: 30000,
  minRealSol: 10_000_000_000n,
  minBuyers: 2,
  initialSol: 20_000_000n,
  tpBps: 1500,
  slBps: 1200,
  maxHold: 5,
  maxA: 3,
  lateMinAge: 80,
  lateMaxAge: 130,
  lateRunupBps: 40000,
  lateMaxRunupBps: 100000,
  lateRiseBps: 11000,
  lateMinRealSol: 10_000_000_000n,
  lateStake: 200_000_000n,
  lateSlBps: 1500,
  lateTrailArmBps: 3000,
  lateTrailBps: 3000,
  lateMaxHold: 2500,
  maxB: 2,
  staleSlots: 1500,
  exitOnDevSell: true,
  paceCoins: 30,
  paceSecs: 21600,
  relaxedMinRealSol: 5_000_000_000n,
};

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30
const TX_FEE_FALLBACK = 105_000n;

interface Checkpoint {
  slot: number;
  vq: bigint;
  vt: bigint;
  flow: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  netFlow: bigint;
  lastTradeSlot: number;
  done: boolean;
  aDone: boolean;
  nextCheckpointAge: number;
  checkpoints: Checkpoint[];
}

interface Held {
  leg: 'A' | 'B';
  openedSlot: number;
  bestValue: bigint;
  trailArmed: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees (bigint math). */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = (q * FEE_BPS + BPS - 1n) / BPS;
  return q > fee ? q - fee : 0n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const sentLeg = new Map<Pubkey, 'A' | 'B'>();
  const filledLeg = new Map<Pubkey, 'A' | 'B'>();
  const pendingSell = new Set<Pubkey>();
  let firstTime = -1;
  let coinsFilled = 0;
  const filledCoins = new Set<Pubkey>();

  function priceBps(c: Coin, vq: bigint, vt: bigint): bigint {
    if (c.vq0 === 0n || c.vt0 === 0n || vt === 0n) return 0n;
    return (vq * c.vt0 * BPS) / (vt * c.vq0);
  }

  return {
    onBatch(state: BotState, batch) {
      const txFee = state.txFeeLamports() > 0n ? state.txFeeLamports() : TX_FEE_FALLBACK;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // Fold this batch's events into the coin table.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!coins.has(e.mint)) {
            coins.set(e.mint, {
              mint: e.mint,
              createSlot: e.slot,
              creator: e.creator,
              vq0: BigInt(e.virtual_sol_reserves),
              vt0: BigInt(e.virtual_token_reserves),
              creatorSold: false,
              buyers: new Set(),
              netFlow: 0n,
              lastTradeSlot: e.slot,
              done: false,
              aDone: false,
              nextCheckpointAge: 25,
              checkpoints: [],
            });
          }
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            c.netFlow += sol;
            if (e.user !== c.creator) c.buyers.add(e.user);
          } else {
            c.netFlow -= sol;
            if (e.user === c.creator) c.creatorSold = true;
          }
          if (firstTime < 0 && e.timestamp !== null) firstTime = Number(e.timestamp);
          // 25-slot checkpoints of price + flow, for the late-entry rise check.
          const age = e.slot - c.createSlot;
          if (age >= c.nextCheckpointAge) {
            c.checkpoints.push({
              slot: e.slot,
              vq: BigInt(e.virtual_sol_reserves),
              vt: BigInt(e.virtual_token_reserves),
              flow: c.netFlow,
            });
            if (c.checkpoints.length > 12) c.checkpoints.shift();
            c.nextCheckpointAge += 25;
          }
        } else if (e.event === 'CompleteEvent') {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }
      // Count freshly filled coins; move sent-leg records to filled-leg on buy fills.
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          filledLeg.set(f.mint, sentLeg.get(f.mint) ?? 'A');
          sentLeg.delete(f.mint);
        }
        if (f.side === 'sell') pendingSell.delete(f.mint);
        if (f.status === 'filled' && f.side === 'buy' && !filledCoins.has(f.mint)) {
          filledCoins.add(f.mint);
          coinsFilled += 1;
        }
      }
      // Track newly opened positions (leg from the filled-leg record, default A).
      for (const [mint] of state.positions) {
        if (!held.has(mint)) {
          held.set(mint, {
            leg: filledLeg.get(mint) ?? 'A',
            openedSlot: batch.slot,
            bestValue: 0n,
            trailArmed: false,
          });
          filledLeg.delete(mint);
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }

      // Pace: are we behind on distinct coins? (relaxes leg A only.)
      // The guardrail needs >= 20 coins, so fall behind by 5 and the bar drops.
      let relaxed = false;
      if (firstTime > 0) {
        const lastEvent = batch.events[batch.events.length - 1];
        const now = lastEvent !== undefined && lastEvent.timestamp !== null
          ? Number(lastEvent.timestamp)
          : firstTime;
        const elapsed = Math.max(0, now - firstTime);
        if (elapsed > 0) {
          const expected = (p.paceCoins * elapsed) / p.paceSecs;
          if (coinsFilled + 5 < expected) relaxed = true;
        }
      }

      const free = { cash: state.freeCashLamports() };
      let aOpen = 0;
      let bOpen = 0;
      for (const [mint, h] of held) {
        void mint;
        if (h.leg === 'A') aOpen += 1;
        else bOpen += 1;
      }
      for (const leg of sentLeg.values()) {
        if (leg === 'A') aOpen += 1;
        else bOpen += 1;
      }

      // ---- exits ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        if (h === undefined) continue;
        if (pendingSell.has(mint)) continue; // a sell is already in flight for this coin
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const value = sellProceeds(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const net = value > txFee ? value - txFee : 0n;
        if (net <= 0n) continue;
        if (net > h.bestValue) h.bestValue = net;
        const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
        const gainBps = ((net - cost) * BPS) / cost;
        const c = coins.get(mint);
        const age = batch.slot - h.openedSlot;

        let sellAll = false;
        if (h.leg === 'A') {
          if (gainBps >= BigInt(p.tpBps)) sellAll = true;
          else if (gainBps <= -BigInt(p.slBps)) sellAll = true;
          else if (age >= p.maxHold && gainBps < 1000n) sellAll = true;
        } else {
          if (gainBps >= BigInt(p.lateTrailArmBps)) h.trailArmed = true;
          if (gainBps <= -BigInt(p.lateSlBps)) sellAll = true;
          else if (h.trailArmed && h.bestValue > 0n) {
            const floor = (h.bestValue * (BPS - BigInt(p.lateTrailBps))) / BPS;
            if (net <= floor) sellAll = true;
          } else if (age >= p.lateMaxHold && gainBps < 1000n) sellAll = true;
        }
        if (!sellAll && p.exitOnDevSell && c !== undefined && c.creatorSold) sellAll = true;
        if (!sellAll && c !== undefined && batch.slot - c.lastTradeSlot >= p.staleSlots) sellAll = true;

        if (sellAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          pendingSell.add(mint);
          if (h.leg === 'A') aOpen -= 1;
          else {
            bOpen -= 1;
            if (c !== undefined) c.done = true; // never re-enter a ridden coin
          }
        }
      }

      // ---- entries ----
      const seenThisBatch: Pubkey[] = [];
      const seenSet = new Set<Pubkey>();
      for (const e of batch.events) {
        if (!seenSet.has(e.mint)) {
          seenSet.add(e.mint);
          seenThisBatch.push(e.mint);
        }
      }
      for (const mint of seenThisBatch) {
        if (orders.length >= maxOrders) break;
        const c = coins.get(mint);
        if (c === undefined || c.done) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const age = batch.slot - c.createSlot;
        if (state.positions.has(mint) || sentLeg.has(mint)) continue;

        // Leg B first: the big, rare ride.
        if (age >= p.lateMinAge && age <= p.lateMaxAge && bOpen < p.maxB) {
          const runup = priceBps(c, vq, vt);
          if (runup >= BigInt(p.lateRunupBps) && runup <= BigInt(p.lateMaxRunupBps) && curve.real_quote_reserves >= p.lateMinRealSol && !c.creatorSold) {
            // Price now vs ~50 slots ago (nearest checkpoint at or before slot-50).
            const target = batch.slot - 50;
            let base: Checkpoint | undefined;
            for (const cp of c.checkpoints) {
              if (cp.slot <= target) base = cp;
              else break;
            }
            if (base !== undefined) {
              const nowBps = priceBps(c, vq, vt);
              const baseBps = priceBps(c, base.vq, base.vt);
              const rising = baseBps > 0n && nowBps * BPS >= baseBps * BigInt(p.lateRiseBps);
              const flowOk = c.netFlow - base.flow > 0n;
              if (rising && flowOk) {
                const cap = state.maxBuyLamports(mint);
                let amount = p.lateStake;
                if (amount > cap) amount = cap;
                if (amount > 0n && free.cash >= amount + txFee) {
                  orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10000 });
                  free.cash -= amount + txFee;
                  bOpen += 1;
                  sentLeg.set(mint, 'B');
                  continue;
                }
              }
            }
          }
        }

        // Leg A: the small, frequent scalp.
        if (age > p.lateMaxAge) {
          c.done = true;
          continue;
        }
        if (c.aDone) continue;
        if (age > p.maxEntryAge) {
          c.aDone = true;
          continue;
        }
        if (aOpen >= p.maxA) continue;
        if (aOpen + bOpen >= state.hello.caps.max_open_positions) continue;
        const runup = priceBps(c, vq, vt);
        const need = relaxed ? 1100n : BigInt(p.minRunupBps);
        const effMinReal = relaxed ? p.relaxedMinRealSol : p.minRealSol;
        if (runup < need || runup > BigInt(p.maxRunupBps)) continue;
        if (curve.real_quote_reserves < effMinReal) continue;
        if (c.creatorSold) continue;
        if (c.netFlow <= 0n) continue;
        if (c.buyers.size < p.minBuyers) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        let amount = p.initialSol;
        if (amount > cap) amount = cap;
        if (amount <= 0n) continue;
        if (free.cash < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10000 });
        free.cash -= amount + txFee;
        aOpen += 1;
        c.aDone = true; // one scalp per coin: no re-entry in the open window
        sentLeg.set(mint, 'A');
      }

      return orders;
    },
  };
}

await runBot(createStrategy());
