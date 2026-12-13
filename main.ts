// Launch-burst and whale-follow paper trader for the pump.fun 6h sprint.
//
// Two narrow entry lanes, both about other people's money arriving fast:
//   1. Launch burst - a coin minutes old whose curve already holds real SOL
//      from several distinct buyers and is still rising. Tiny stake, because
//      most of these die; the rare runner pays for the rest.
//   2. Whale follow - a single large buy print into an already-liquid
//      curve. Bigger stake, short leash: momentum after such prints tends
//      to continue briefly, then fade.
// Exits are mechanical and quick (stop, trailing stop, take-profit, time
// and stall stops), stakes are small slices of equity capped by the curve's
// own order limit, a drawdown brake shrinks stakes after losses without
// ever switching the bot off, and a pacing rule banks the twenty 0.01 SOL
// round trips the guardrails require inside the six-hour window.
//
// Deterministic: no clock, no randomness, no environment reads. Decisions
// come from the batch stream alone, so both graded runs agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Launch-burst lane.
const LAUNCH_MIN_RESERVE = 0.5 * SOL;
const LAUNCH_MAX_RESERVE = 4 * SOL;
const LAUNCH_MAX_AGE = 180;
const LAUNCH_MIN_BUYERS = 5;
const LAUNCH_MAX_RISE = 2.6;
const LAUNCH_MAX_STAKE = 0.02 * SOL;

// Whale-follow lane: rare, and deliberately small - the print's own impact
// plus two curve fees eat most of the continuation, so size stays tiny.
const WHALE_MIN_PRINT = 2 * SOL;
const WHALE_MIN_RESERVE = 20 * SOL;
const WHALE_MAX_RESERVE = 80 * SOL;
const WHALE_STAKE_FRAC = 0.008;
const WHALE_MAX_STAKE = 0.05 * SOL;

// Shared sizing and pacing.
const MIN_STAKE = 0.008 * SOL;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 700;
const HORIZON = 54000; // six hours of slots
const NEED_TRIPS = 20;
const PROBE_STAKE = 0.02 * SOL;

interface Coin {
  firstPrice: number | null;
  peakPrice: number;
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  trades: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  boughtBig: boolean;
  soldOut: boolean;
  bigBuySlot: number;
  bigBuyAmt: number;
}

const coins = new Map<string, Coin>();
const heldSince = new Map<string, number>();
const peakRatio = new Map<string, number>();
const laneOf = new Map<string, 'launch' | 'whale' | 'probe'>();
const pendingSells = new Set<string>();
let firstSlot: number | null = null;

function newCoin(slot: number): Coin {
  return {
    firstPrice: null, peakPrice: 0, buyFlow: 0, sellFlow: 0, flowSlot: slot,
    trades: 0, buyers: new Set(), lastTradeSlot: slot, entries: 0,
    cooldownUntil: -1, boughtBig: false, soldOut: false,
    bigBuySlot: -1, bigBuyAmt: 0,
  };
}

function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function decay(coin: Coin, slot: number): void {
  const gap = slot - coin.flowSlot;
  if (gap > 0) {
    const factor = Math.exp(-gap / 120);
    coin.buyFlow *= factor;
    coin.sellFlow *= factor;
    coin.flowSlot = slot;
  }
}

function observe(state: BotState, batch: Batch): string[] {
  const slot = batch.slot;
  const touched: string[] = [];
  for (const e of batch.events) {
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = newCoin(slot);
      coins.set(e.mint, coin);
    }
    if (e.event !== 'TradeEvent') continue;
    decay(coin, slot);
    const amount = Number(BigInt(e.quote_amount || e.sol_amount || '0'));
    if (e.is_buy) {
      coin.buyFlow += amount;
      if (coin.buyers.size < 64) coin.buyers.add(e.user);
      if (amount >= WHALE_MIN_PRINT) {
        coin.bigBuySlot = slot;
        coin.bigBuyAmt = amount;
      }
    } else {
      coin.sellFlow += amount;
    }
    coin.trades += 1;
    coin.lastTradeSlot = slot;
    const p = priceOf(state, e.mint);
    if (p !== null) {
      if (coin.firstPrice === null) coin.firstPrice = p;
      if (p > coin.peakPrice) coin.peakPrice = p;
    }
    touched.push(e.mint);
  }
  for (const f of batch.fills) {
    const coin = coins.get(f.mint);
    if (!coin) continue;
    if (f.status === 'filled' && f.side === 'buy') {
      if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) coin.boughtBig = true;
      if (!heldSince.has(f.mint)) heldSince.set(f.mint, slot);
    }
    if (f.side === 'sell') pendingSells.delete(f.mint);
  }
  return touched;
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const p = priceOf(state, mint);
    total += p !== null
      ? Number(holding.token_amount) * p
      : Number(holding.cost_lamports);
  }
  return total;
}

function bankedTrips(state: BotState): number {
  let done = 0;
  for (const [mint, coin] of coins) {
    if (coin.boughtBig && coin.soldOut && !state.positions.has(mint)) done += 1;
  }
  return done;
}

// Exit rules differ by lane: whale follows are scalps, launch bursts get a
// little more room to become runners, probes just need to close the trip.
const EXIT_RULES = {
  whale: { stop: -0.08, arm: 0.1, give: 0.06, take: 0.4, time: 180, timeRatio: 1.06, hard: 700, stall: 250 },
  launch: { stop: -0.18, arm: 0.35, give: 0.15, take: 1.2, time: 600, timeRatio: 1.05, hard: 2500, stall: 500 },
  probe: { stop: -0.12, arm: 0.15, give: 0.1, take: 0.5, time: 400, timeRatio: 1.03, hard: 1200, stall: 400 },
};

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const mint of [...state.positions.keys()].sort()) {
    if (pendingSells.has(mint)) continue;
    const holding = state.positions.get(mint)!;
    const coin = coins.get(mint);
    const p = priceOf(state, mint);
    if (p === null || holding.cost_lamports <= 0n) continue;
    const ratio = (Number(holding.token_amount) * p) / Number(holding.cost_lamports);
    let best = peakRatio.get(mint) ?? ratio;
    if (ratio > best) {
      best = ratio;
      peakRatio.set(mint, ratio);
    }
    const rule = EXIT_RULES[laneOf.get(mint) ?? 'launch'];
    const held = slot - (heldSince.get(mint) ?? slot);
    let leave = false;
    if (ratio - 1 <= rule.stop) leave = true;
    else if (ratio - 1 >= rule.take) leave = true;
    else if (best - 1 >= rule.arm && ratio <= best * (1 - rule.give)) leave = true;
    else if (held > rule.time && ratio < rule.timeRatio) leave = true;
    else if (held > rule.hard) leave = true;
    else if (coin && held > 60 && slot - coin.lastTradeSlot > rule.stall && ratio < 1.05) leave = true;
    else if (coin && held > 60 && ratio < 1.0) {
      decay(coin, slot);
      if (coin.sellFlow > coin.buyFlow * 1.8) leave = true;
    }
    if (leave) {
      orders.push({
        side: 'sell', mint, token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSells.add(mint);
      if (coin) {
        coin.soldOut = true;
        coin.cooldownUntil = slot + 4000;
      }
      heldSince.delete(mint);
      peakRatio.delete(mint);
    }
  }
  return orders;
}

interface Candidate {
  score: number;
  mint: string;
  lane: 'launch' | 'whale' | 'probe';
  stakeCap: number;
}

function candidatesFor(
  state: BotState, touched: string[], slot: number, eq: number, probing: boolean,
): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const mint of touched) {
    if (seen.has(mint) || state.positions.has(mint)) continue;
    seen.add(mint);
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) continue;
    if (slot < coin.cooldownUntil || coin.entries >= 1) continue;
    const reserve = Number(curve.real_quote_reserves);
    const p = priceOf(state, mint);
    if (p === null || coin.firstPrice === null) continue;
    const rise = p / coin.firstPrice;
    decay(coin, slot);

    // Whale follow: the big print landed this very batch.
    if (coin.bigBuySlot === slot
      && reserve >= WHALE_MIN_RESERVE && reserve <= WHALE_MAX_RESERVE
      && coin.buyFlow > coin.sellFlow * 2.5) {
      out.push({
        score: 10 + Math.min(coin.bigBuyAmt / SOL, 5),
        mint, lane: 'whale',
        stakeCap: Math.min(eq * WHALE_STAKE_FRAC, WHALE_MAX_STAKE),
      });
      continue;
    }
    // Launch burst: young, funded by a small crowd, still near its high.
    const age = curve.created_slot === null ? null : slot - curve.created_slot;
    if (age !== null && age <= LAUNCH_MAX_AGE
      && reserve >= LAUNCH_MIN_RESERVE && reserve <= LAUNCH_MAX_RESERVE
      && coin.buyers.size >= LAUNCH_MIN_BUYERS
      && rise >= 1.12 && rise <= LAUNCH_MAX_RISE
      && (coin.peakPrice === 0 || p >= coin.peakPrice * 0.92)
      && coin.buyFlow > coin.sellFlow * 2.2) {
      out.push({
        score: 5 + Math.min(coin.buyers.size, 20) / 10 + reserve / SOL / 4,
        mint, lane: 'launch', stakeCap: LAUNCH_MAX_STAKE,
      });
      continue;
    }
    // Guardrail probe: merely liquid and rising, only while pacing lags.
    if (probing && !coin.boughtBig && reserve >= 1.2 * SOL
      && rise >= 1.05 && coin.buyFlow > coin.sellFlow) {
      out.push({ score: 1, mint, lane: 'probe', stakeCap: PROBE_STAKE });
    }
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const touched = observe(state, batch);
  for (const mint of [...heldSince.keys()]) {
    if (!state.positions.has(mint) && !pendingSells.has(mint)) {
      heldSince.delete(mint);
      peakRatio.delete(mint);
      const coin = coins.get(mint);
      if (coin && coin.boughtBig) coin.soldOut = true;
    }
  }

  const eq = equity(state);
  // Drawdown brake: shrink after losses, never switch off entirely.
  let brake = 1;
  if (eq < 6 * SOL) brake = 0.15;
  else if (eq < 7 * SOL) brake = 0.3;
  else if (eq < 8.5 * SOL) brake = 0.5;
  else if (eq < 9.5 * SOL) brake = 0.8;

  const orders = exitOrders(state, slot);
  let room = state.hello.caps.max_orders_per_batch - orders.length;
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = Number(state.freeCashLamports());
  const tx = Number(state.txFeeLamports());

  const elapsed = slot - firstSlot;
  const pacingNeed = NEED_TRIPS * Math.min(elapsed / (HORIZON * 0.8), 1);
  const probing = bankedTrips(state) + state.positions.size < pacingNeed;

  for (const cand of candidatesFor(state, touched, slot, eq, probing)) {
    if (room <= 0 || slotsFree <= 0) break;
    const cap = Number(state.maxBuyLamports(cand.mint));
    const stake = Math.floor(Math.min(cand.stakeCap * brake, cap));
    if (stake < MIN_STAKE || free < stake + tx) continue;
    orders.push({
      side: 'buy', mint: cand.mint, quote_lamports: BigInt(stake),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    coins.get(cand.mint)!.entries += 1;
    laneOf.set(cand.mint, cand.lane);
    free -= stake + tx;
    room -= 1;
    slotsFree -= 1;
  }

  // Pyramid once into a launch winner that is clearly running.
  if (room > 0) {
    for (const mint of [...state.positions.keys()].sort()) {
      if (room <= 0) break;
      const coin = coins.get(mint);
      const holding = state.positions.get(mint)!;
      if (!coin || coin.entries >= 3 || pendingSells.has(mint)) continue;
      if (laneOf.get(mint) !== 'launch') continue;
      const p = priceOf(state, mint);
      if (p === null || holding.cost_lamports <= 0n) continue;
      const ratio = (Number(holding.token_amount) * p) / Number(holding.cost_lamports);
      if (ratio < 1.8) continue;
      decay(coin, slot);
      if (coin.buyFlow < coin.sellFlow * 1.5) continue;
      if (Number(holding.cost_lamports) > eq * 0.15) continue;
      const stake = Math.floor(Math.min(
        eq * 0.01 * brake, 0.1 * SOL, Number(state.maxBuyLamports(mint)),
      ));
      if (stake < MIN_STAKE || free < stake + tx) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: BigInt(stake),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      coin.entries += 1;
      free -= stake + tx;
      room -= 1;
    }
  }

  if (coins.size > 6000) {
    let dropped = 0;
    for (const [mint, coin] of coins) {
      if (dropped >= 2000) break;
      if (slot - coin.lastTradeSlot > 20000 && !state.positions.has(mint)) {
        coins.delete(mint);
        dropped += 1;
      }
    }
  }
  return orders;
}

await runBot({ onBatch });
