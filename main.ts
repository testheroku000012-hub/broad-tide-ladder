// Broad-Tide Ladder — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea in one line: only trust a wave that a crowd is already riding. A coin
// earns a small probe when at least thirty distinct buyers showed up inside a
// short slot window while its real reserve sat in the mid band; it earns real
// size only after the reserve proves the wave by climbing, in staged adds
// paced by slots; and it is harvested in slices near the graduation door
// instead of being held into completion. Losers are cut by a reserve trailing
// stop and by a flow-reversal exit, so one rug cannot eat the ladder.
//
// The wire is the vendor shim: onHello fires once, onBatch answers each batch
// with the orders decided on that slot, and every amount below is lamports.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry proof band (real reserve, SOL) and crowd breadth.
const ENTRY_MIN_REAL = 16;
const ENTRY_MAX_REAL = 36;
const ENTRY_WINDOW_SLOTS = 150;
const ENTRY_MIN_BUYERS = 30;
const ENTRY_MIN_NET_FRAC = 0.1;
const ENTRY_MAX_SELL_SHARE = 0.38;
const ENTRY_MAX_DIP_FROM_PEAK = 0.18;
const PROBE_SOL = 0.05;

// Staged scale-up for proven waves.
const SCALE_MIN_REAL = 28;
const SCALE_GROWTH = 1.22;
const ADD_MIN_REAL = 12;
const ADD_MAX_REAL = 68;
const ADD_EVERY_SLOTS = 38;
const ADD_WINDOW_SLOTS = 200;
const ADD_MIN_BUYERS = 16;
const ADD_MIN_NET_FRAC = 0.02;
const ADD_MAX_SOL = 0.8;
const POSITION_CAP_FRAC = 0.65;
const RESERVE_VALUE_FRAC = 0.3;
const DIP_READD_PEAK = 40;
const DIP_READD_DROP = 0.12;
const DIP_READD_FLOOR = 25;

// Exits: harvest slices near the door, trail the reserve, cut on flow flip.
const HARVEST_REAL = 71;
const HARVEST_FRAC = 0.25;
const HARVEST_EVERY_SLOTS = 40;
const DOOR_REAL = 80;
const DOOR_FRAC = 0.6;
const TRAIL_DROP = 0.2;
const TRAIL_MIN_REAL = 15;
const EXIT_WINDOW_SLOTS = 90;
const FLOW_EXIT_FRAC = 0.22;
const STOP_MULT = 0.55;
const PROBE_HOLD_SLOTS = 500;
const PROBE_GROWTH = 1.15;
const MAX_HOLD_SLOTS = 6000;
const MAX_HOLD_MULT = 1.3;
const COOLDOWN_SLOTS = 1500;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 3000;

interface FlowTick {
  slot: number;
  signedSol: number;
  grossSol: number;
  isBuy: boolean;
  user: string;
}

interface CoinWatch {
  createdSlot: number;
  peakReal: number;
  ticks: FlowTick[];
}

interface Ladder {
  entrySlot: number;
  entryReal: number;
  peakReal: number;
  lastAddSlot: number;
  lastHarvestSlot: number;
  scaled: boolean;
}

const watches = new Map<string, CoinWatch>();
const ladders = new Map<string, Ladder>();
const cooldownUntil = new Map<string, number>();

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
}

function spotValueSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (!curve || !holding || curve.virtual_token_reserves === 0n) return 0;
  const tokens = Number(holding.token_amount);
  const virtualSol = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const virtualTokens = Number(curve.virtual_token_reserves);
  return (tokens * virtualSol) / virtualTokens;
}

function windowFlow(watch: CoinWatch, slot: number, windowSlots: number) {
  let net = 0;
  let grossBuy = 0;
  let grossSell = 0;
  const buyers = new Set<string>();
  for (const tick of watch.ticks) {
    if (tick.slot < slot - windowSlots) continue;
    net += tick.signedSol;
    if (tick.isBuy) {
      grossBuy += tick.grossSol;
      buyers.add(tick.user);
    } else {
      grossSell += tick.grossSol;
    }
  }
  return { net, grossBuy, grossSell, buyers: buyers.size };
}

function observeBatch(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    touched.add(event.mint);
    let watch = watches.get(event.mint);
    if (!watch) {
      watch = { createdSlot: batch.slot, peakReal: 0, ticks: [] };
      watches.set(event.mint, watch);
    }
    if (event.event === 'TradeEvent') {
      const reserve = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
      const amount = Number(BigInt(event.sol_amount)) / LAMPORTS;
      watch.peakReal = Math.max(watch.peakReal, reserve);
      watch.ticks.push({
        slot: batch.slot,
        signedSol: event.is_buy ? amount : -amount,
        grossSol: amount,
        isBuy: event.is_buy,
        user: event.user,
      });
      while (watch.ticks.length > 0 && watch.ticks[0].slot < batch.slot - 900) {
        watch.ticks.shift();
      }
    }
  }
  return touched;
}

function decideOrders(state: BotState, batch: Batch, touched: Set<string>): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const cashSol = Number(state.freeCashLamports()) / LAMPORTS;
  let equitySol = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) equitySol += spotValueSol(state, mint);

  // Keep ladder bookkeeping in step with the account the harness reports.
  for (const mint of [...ladders.keys()]) {
    if (!state.positions.has(mint)) {
      ladders.delete(mint);
      cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
    }
  }
  for (const mint of state.positions.keys()) {
    const reserve = realSol(state, mint);
    const ladder = ladders.get(mint);
    if (ladder) {
      ladder.peakReal = Math.max(ladder.peakReal, reserve);
    } else {
      ladders.set(mint, {
        entrySlot: slot,
        entryReal: reserve,
        peakReal: reserve,
        lastAddSlot: slot,
        lastHarvestSlot: 0,
        scaled: false,
      });
    }
  }

  // Exits first: a coin leaving the ladder never receives an add this slot.
  const selling = new Set<string>();
  for (const [mint, holding] of state.positions) {
    const watch = watches.get(mint);
    const ladder = ladders.get(mint);
    if (!watch || !ladder) continue;
    const reserve = realSol(state, mint);
    const value = spotValueSol(state, mint);
    const cost = Number(holding.cost_lamports) / LAMPORTS;
    const multiple = cost > 0 ? value / cost : 1;
    const heldSlots = slot - ladder.entrySlot;
    const exitFlow = windowFlow(watch, slot, EXIT_WINDOW_SLOTS);
    let sellAll = false;
    let sellFrac = 0;
    if (reserve >= DOOR_REAL) {
      sellFrac = DOOR_FRAC;
    } else if (reserve >= HARVEST_REAL && slot - ladder.lastHarvestSlot >= HARVEST_EVERY_SLOTS) {
      sellFrac = HARVEST_FRAC;
      ladder.lastHarvestSlot = slot;
    }
    if (ladder.peakReal > TRAIL_MIN_REAL && reserve < ladder.peakReal * (1 - TRAIL_DROP)) sellAll = true;
    if (!ladder.scaled && heldSlots > PROBE_HOLD_SLOTS && reserve < ladder.entryReal * PROBE_GROWTH) sellAll = true;
    if (multiple < STOP_MULT && heldSlots > 60) sellAll = true;
    if (exitFlow.net < -FLOW_EXIT_FRAC * Math.max(reserve, 1) && heldSlots > 20 && reserve > TRAIL_MIN_REAL) sellAll = true;
    if (heldSlots > MAX_HOLD_SLOTS && multiple < MAX_HOLD_MULT) sellAll = true;
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      selling.add(mint);
    } else if (sellFrac > 0) {
      const tokens = (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
      if (tokens > 0n) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
        selling.add(mint);
      }
    }
  }

  // Staged adds: size is earned by a climbing reserve and a live crowd.
  for (const [mint, holding] of state.positions) {
    if (selling.has(mint)) continue;
    const watch = watches.get(mint);
    const ladder = ladders.get(mint);
    if (!watch || !ladder) continue;
    const reserve = realSol(state, mint);
    if (reserve < ADD_MIN_REAL || reserve > ADD_MAX_REAL) continue;
    if (slot - ladder.lastAddSlot < ADD_EVERY_SLOTS) continue;
    const proven = reserve >= SCALE_MIN_REAL || reserve >= ladder.entryReal * SCALE_GROWTH;
    const dipReadd =
      ladder.scaled && watch.peakReal > DIP_READD_PEAK &&
      reserve < watch.peakReal * (1 - DIP_READD_DROP) && reserve > DIP_READD_FLOOR;
    if (!proven && !dipReadd) continue;
    const flow = windowFlow(watch, slot, ADD_WINDOW_SLOTS);
    if (flow.net < ADD_MIN_NET_FRAC * Math.max(reserve, 1)) continue;
    if (flow.buyers < ADD_MIN_BUYERS) continue;
    const value = spotValueSol(state, mint);
    const cost = Number(holding.cost_lamports) / LAMPORTS;
    const capByReserve = RESERVE_VALUE_FRAC * reserve - value;
    const capByEquity = POSITION_CAP_FRAC * equitySol - cost;
    const capByBatch = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const size = Math.min(ADD_MAX_SOL, capByReserve, capByEquity, capByBatch, cashSol * 0.92);
    if (size >= 0.01) {
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      ladder.lastAddSlot = slot;
      ladder.scaled = true;
    }
  }

  // Fresh probes: mid-band reserve, thirty buyers, net inflow, few sellers.
  const room = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (room > 0 && cashSol > 0.05) {
    const candidates: Array<{ score: number; mint: string }> = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || selling.has(mint)) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const watch = watches.get(mint);
      const curve = state.curves.get(mint);
      if (!watch || !curve || curve.complete) continue;
      const reserve = realSol(state, mint);
      if (reserve < ENTRY_MIN_REAL || reserve > ENTRY_MAX_REAL) continue;
      if (watch.peakReal > 0 && reserve < watch.peakReal * (1 - ENTRY_MAX_DIP_FROM_PEAK)) continue;
      const flow = windowFlow(watch, slot, ENTRY_WINDOW_SLOTS);
      if (flow.buyers < ENTRY_MIN_BUYERS) continue;
      if (flow.net < ENTRY_MIN_NET_FRAC * reserve) continue;
      if (flow.grossSell > ENTRY_MAX_SELL_SHARE * Math.max(flow.grossBuy, 1e-9)) continue;
      candidates.push({ score: flow.net / Math.max(reserve, 1) + 0.02 * flow.buyers, mint });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of candidates.slice(0, room)) {
      const capByBatch = Number(state.maxBuyLamports(candidate.mint)) / LAMPORTS;
      const size = Math.min(PROBE_SOL, capByBatch, cashSol * 0.9);
      if (size >= 0.01) {
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({
  onHello(_state) {
    // hello received: capital, caps and fees are read from state per batch.
  },
  onBatch(state, batch) {
    const touched = observeBatch(batch);
    return decideOrders(state, batch, touched);
  },
});
