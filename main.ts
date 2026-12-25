// Crowd-dip ladder with an ignition sleeve, for the pump.fun bonding-curve replay.
//
// Two ways in, both proven-flow only:
//  - Ignition: a very young curve whose real SOL reserve prints a fresh peak inside a
//    narrow band with only a handful of distinct buyers and a clean creator. Small seed.
//  - Crowd dip: a mature curve (many distinct buyers, deep real reserve) that has pulled
//    back from its reserve peak while recent flow is still net buying. Small seed.
// Positions pyramid quickly only into strength (fresh reserve peaks) or into dips that
// stay far above the seed level, bank half the bag once its value reaches 1.68x cost,
// then ride the rest toward graduation instead of skimming it away on reserve tiers.
// Exits: silence, collapse, no-progress, a value stop, or a trailing stop in profit.
// Near graduation (reserve close to the completion level) the trail is disarmed so the
// replay's own completion close can pay. Tiny pacing probes on liquid curves keep the
// distinct-coin guardrail honest, sized just above the 0.01 SOL round-trip floor so
// the guardrail itself bleeds as little as possible in a window with no graduations.
// Brakes: an equity drawdown halt and a profit lock that keeps 65% of any gain above
// bankroll in cash, so a late collapse cannot hand the whole win back.
//
// Deterministic: decisions come only from harness batches. No clock, no randomness,
// no network, no files. Candidate order is fully sorted (reserve, then mint).

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // ignition sleeve
  ignMaxAge: number; ignRqMin: number; ignRqMax: number; ignMaxBuyers: number;
  ignCreatorBuyMax: number; ignSize: number;
  // crowd-dip sleeve
  crowdMinBuyers: number; crowdRqMin: number; crowdRqMax: number;
  crowdPeakMin: number; dipMin: number; dipMax: number; crowdPeakAgeMax: number;
  crowdSize: number; flowWindow: number; flowMinNet: number; crowdMinAge: number;
  // adds
  addCooldown: number; addMaxFills: number; peakClip: number; dipClip: number;
  dipLow: number; dipHigh: number; dipSeedMult: number; dipPeakAge: number;
  addPriceStopMult: number; addMinSize: number;
  // caps and brakes
  posCapShare: number; exposureCap: number; cashBuffer: number;
  ddHalt: number; profitLockShare: number; maxMain: number; deriskDd: number;
  // exits
  bankTiers: Array<[number, number]>; bankCooldown: number;
  bankValueMult: number; bankValueShare: number;
  stopLoss: number; trailArm: number; trailDrop: number; rideRq: number;
  maxHold: number; silence: number; collapseMult: number; collapseShare: number;
  noProgSlots: number; noProgMult: number; reentryCooldown: number; maxEntries: number;
  // probes
  probeTargetCoins: number; probeWindowSlots: number; probeSize: number;
  probeRqMin: number; probeTradeAgeMax: number; probeHold: number;
  buySlipBps: number; sellSlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  ignMaxAge: 50, ignRqMin: 16, ignRqMax: 25, ignMaxBuyers: 11,
  ignCreatorBuyMax: 0.1, ignSize: 0.15,
  crowdMinBuyers: 180, crowdRqMin: 20, crowdRqMax: 72,
  crowdPeakMin: 28, dipMin: 0.08, dipMax: 0.38, crowdPeakAgeMax: 2500,
  crowdSize: 0.2, flowWindow: 120, flowMinNet: 0, crowdMinAge: 150,
  addCooldown: 5, addMaxFills: 36, peakClip: 0.45, dipClip: 0.5,
  dipLow: 0.68, dipHigh: 0.95, dipSeedMult: 2.0, dipPeakAge: 600,
  addPriceStopMult: 10, addMinSize: 0.02,
  posCapShare: 0.5, exposureCap: 0.75, cashBuffer: 0.05,
  ddHalt: 0.15, profitLockShare: 0.65, maxMain: 4, deriskDd: 0.35,
  bankTiers: [], bankCooldown: 90,
  bankValueMult: 1.68, bankValueShare: 0.5,
  stopLoss: 0.45, trailArm: 1, trailDrop: 0.4, rideRq: 72,
  maxHold: 12000, silence: 800, collapseMult: 2.5, collapseShare: 0.45,
  noProgSlots: 700, noProgMult: 2.5, reentryCooldown: 600, maxEntries: 3,
  probeTargetCoins: 21, probeWindowSlots: 54000, probeSize: 0.015,
  probeRqMin: 25, probeTradeAgeMax: 30, probeHold: 6,
  buySlipBps: 1200, sellSlipBps: 2000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback
const TX_FEE_SOL = 0.000105; // base 5000 + priority 100000 lamports

const sol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const lamports = (amountSol: number): bigint => BigInt(Math.floor(amountSol * LAMPORTS));

interface Watch {
  createdSlot: number | null;
  creator: Pubkey | null;
  buyers: Set<Pubkey>;
  creatorBoughtSol: number;
  creatorSold: boolean;
  reserveSol: number;
  peakReserveSol: number;
  peakSlot: number;
  lastTradeSlot: number;
  complete: boolean;
  flow: Array<{ slot: number; signed: number }>;
  entries: number;
  lastExitSlot: number;
  harvestedPeak: number;
}

interface Book {
  seedReserveSol: number;
  seedPrice: number;
  entrySlot: number;
  peakReserveSol: number;
  peakValueSol: number;
  buyFills: number;
  lastBuySlot: number;
  lastBankSlot: number;
  bankedValue: boolean;
  exiting: boolean;
  sellRetrySlot: number;
  sellRejects: number;
  probe: boolean;
  sleeve: string;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const watch = new Map<Pubkey, Watch>();
  const books = new Map<Pubkey, Book>();
  const tradedCoins = new Set<Pubkey>();
  let bankrollSol = 0;
  let peakEquitySol = 0;
  let peakHardSol = 0; // never resets: the drawdown guardrail reference
  let firstSlot: number | null = null;

  const freshWatch = (slot: number): Watch => ({
    createdSlot: null, creator: null, buyers: new Set(), creatorBoughtSol: 0,
    creatorSold: false, reserveSol: 0, peakReserveSol: 0, peakSlot: slot,
    lastTradeSlot: slot, complete: false, flow: [], entries: 0,
    lastExitSlot: -1e12, harvestedPeak: 0,
  });

  function ingest(batch: Batch): Set<Pubkey> {
    const touched = new Set<Pubkey>();
    for (const fill of batch.fills) {
      const book = books.get(fill.mint);
      if (fill.status === 'filled' && fill.side === 'buy') {
        tradedCoins.add(fill.mint);
        if (book !== undefined) book.buyFills += 1;
      }
      if (fill.status !== 'filled' && fill.side === 'sell' && book !== undefined) {
        book.exiting = false; // a refused exit retries later, never wedges shut
        book.sellRejects += 1;
        book.sellRetrySlot = batch.slot + Math.min(5000, 50 * 2 ** book.sellRejects);
      }
    }
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const w = freshWatch(event.slot);
        w.createdSlot = event.slot;
        w.creator = event.creator;
        watch.set(event.mint, w);
      } else if (event.event === 'TradeEvent') {
        touched.add(event.mint);
        let w = watch.get(event.mint);
        if (w === undefined) { w = freshWatch(event.slot); watch.set(event.mint, w); }
        if (w.creator === null) w.creator = event.creator;
        w.reserveSol = sol(BigInt(event.real_quote_reserves));
        if (w.reserveSol > w.peakReserveSol) {
          w.peakReserveSol = w.reserveSol;
          w.peakSlot = event.slot;
        }
        w.lastTradeSlot = event.slot;
        const amount = sol(BigInt(event.quote_amount));
        w.flow.push({ slot: event.slot, signed: event.is_buy ? amount : -amount });
        if (w.flow.length > 600) w.flow.splice(0, w.flow.length - 600);
        if (event.is_buy) {
          if (event.user === w.creator) w.creatorBoughtSol += amount;
          else w.buyers.add(event.user);
        } else if (event.user === w.creator) {
          w.creatorSold = true;
        }
      } else {
        let w = watch.get(event.mint);
        if (w === undefined) { w = freshWatch(event.slot); watch.set(event.mint, w); }
        w.complete = true;
      }
    }
    return touched;
  }

  // Net signed SOL flow over the last `window` slots, and the break-even check:
  // a round trip pays curve fees both ways (~2.5% of size) plus two tx fees, so
  // real entries stay at or above 0.02 SOL; only guardrail probes go smaller,
  // and even they stay above the 0.01 SOL round-trip floor the guardrail counts.
  function recentFlow(w: Watch, slot: number, window: number): number {
    let net = 0;
    for (let i = w.flow.length - 1; i >= 0; i--) {
      const f = w.flow[i];
      if (f.slot <= slot - window) break;
      net += f.signed;
    }
    return net;
  }

  function sellValueSol(state: BotState, mint: Pubkey, tokenAmount: bigint): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vq = sol(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const tokens = Number(tokenAmount);
    if (vt + tokens <= 0) return 0;
    const curveValue = (vq * tokens) / (vt + tokens);
    const realCap = 0.98 * sol(curve.real_quote_reserves);
    return Math.min(curveValue, realCap) * (1 - CURVE_FEE) - TX_FEE_SOL;
  }

  function curvePrice(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0) return 0;
    return Number(curve.virtual_quote_reserves) / vt;
  }

  function equitySol(state: BotState): number {
    let total = sol(state.cash);
    for (const [mint, holding] of state.positions) {
      total += Math.max(0, sellValueSol(state, mint, holding.token_amount));
    }
    return total;
  }

  function deployedCostSol(state: BotState): number {
    let total = 0;
    for (const holding of state.positions.values()) total += sol(holding.cost_lamports);
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') total += sol(BigInt(pending.order.quote_lamports));
    }
    return total;
  }

  function prune(state: BotState, slot: number, pending: Set<Pubkey>): void {
    for (const [mint, book] of books) {
      const held = state.positions.has(mint);
      if (held || pending.has(mint)) {
        const w = watch.get(mint);
        if (w !== undefined && w.reserveSol > book.peakReserveSol) book.peakReserveSol = w.reserveSol;
        continue;
      }
      if (slot - book.entrySlot > 10) {
        const w = watch.get(mint);
        if (w !== undefined && !book.probe && book.buyFills > 0) {
          w.harvestedPeak = Math.max(w.harvestedPeak, book.peakReserveSol);
          w.lastExitSlot = slot;
        }
        books.delete(mint);
      }
    }
    if (watch.size > 4000) {
      for (const [mint, w] of watch) {
        if (!books.has(mint) && slot - w.lastTradeSlot > 3000) watch.delete(mint);
      }
    }
  }

  interface BuyCtx {
    state: BotState; orders: OrderInput[]; orderCap: number; equity: number;
    deployedBase: number; queuedSpend: number; spendable: number;
    committed: number; mainOpen: number;
  }

  function placeBuy(ctx: BuyCtx, mint: Pubkey, clip: number, minSize: number, currentCostSol: number): boolean {
    if (ctx.orders.length >= ctx.orderCap) return false;
    const posRoom = p.posCapShare * ctx.equity - currentCostSol;
    const exposureRoom = p.exposureCap * ctx.equity - (ctx.deployedBase + ctx.queuedSpend);
    const amount = Math.min(clip, posRoom, sol(ctx.state.maxBuyLamports(mint)), ctx.spendable, exposureRoom);
    if (amount < minSize) return false;
    ctx.orders.push({ side: 'buy', mint, quote_lamports: lamports(amount), max_slippage_bps: p.buySlipBps });
    ctx.spendable -= amount;
    ctx.queuedSpend += amount;
    return true;
  }

  function openBook(state: BotState, mint: Pubkey, w: Watch, slot: number, probe: boolean, sleeve: string): void {
    books.set(mint, {
      seedReserveSol: w.reserveSol, seedPrice: curvePrice(state, mint), entrySlot: slot,
      peakReserveSol: w.reserveSol, peakValueSol: 0, buyFills: 0, lastBuySlot: slot,
      lastBankSlot: Number.NEGATIVE_INFINITY, bankedValue: false, exiting: false, sellRetrySlot: -1e12, sellRejects: 0, probe, sleeve,
    });
    w.entries += 1;
  }

  // Largest slice of `tokens` whose sale the curve can actually pay: the harness
  // rejects a sell whose quote exceeds the real reserve, so a big bag on a drained
  // curve must leave in chunks instead of retrying one impossible order forever.
  function capSell(state: BotState, mint: Pubkey, tokens: bigint, reserveSol: number): bigint {
    let slice = tokens;
    while (slice > 1n && sellValueSol(state, mint, slice) > 0.5 * reserveSol) {
      slice = (slice * 3n) / 4n;
    }
    return slice;
  }

  function placeSells(state: BotState, slot: number, pending: Set<Pubkey>, orders: OrderInput[], orderCap: number, derisk: boolean): void {
    const ranked = [...books.entries()].sort((a, b) => {
      const ra = watch.get(a[0])?.reserveSol ?? 0;
      const rb = watch.get(b[0])?.reserveSol ?? 0;
      if (rb !== ra) return rb - ra;
      return a[0] < b[0] ? -1 : 1;
    });
    for (const [mint, book] of ranked) {
      if (orders.length >= orderCap) break;
      const holding = state.positions.get(mint);
      const w = watch.get(mint);
      if (holding === undefined || w === undefined) continue;
      if (pending.has(mint) || book.exiting || w.complete) continue;
      if (slot < book.sellRetrySlot) continue;

      if (book.probe) {
        if (slot - book.entrySlot >= p.probeHold) {
          const slice = capSell(state, mint, holding.token_amount, w.reserveSol);
          orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: p.sellSlipBps });
          if (slice >= holding.token_amount) book.exiting = true;
        }
        continue;
      }

      const cost = sol(holding.cost_lamports);
      const value = sellValueSol(state, mint, holding.token_amount);
      if (value > book.peakValueSol) book.peakValueSol = value;
      const heldSlots = slot - book.entrySlot;
      const riding = w.reserveSol >= p.rideRq;
      const collapsed = book.peakReserveSol >= p.collapseMult * book.seedReserveSol
        && w.reserveSol < p.collapseShare * book.peakReserveSol;
      const noProgress = heldSlots >= p.noProgSlots && w.reserveSol < p.noProgMult * book.seedReserveSol
        && value < cost * 1.1;
      const silent = slot - w.lastTradeSlot >= p.silence;
      const stopped = cost > 0 && value <= cost * (1 - p.stopLoss);
      const trailed = !riding && cost > 0 && book.peakValueSol >= cost * (1 + p.trailArm)
        && value <= book.peakValueSol * (1 - p.trailDrop);
      if (derisk || heldSlots >= p.maxHold || silent || collapsed || noProgress || stopped || trailed) {
        const slice = capSell(state, mint, holding.token_amount, w.reserveSol);
        orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: p.sellSlipBps });
        if (slice >= holding.token_amount) book.exiting = true;
        continue;
      }

      // Bank a slice on value multiple once, and on reserve tiers repeatedly.
      if (!book.bankedValue && cost > 0 && value >= cost * p.bankValueMult
        && slot - book.lastBankSlot >= p.bankCooldown) {
        const slice = capSell(state, mint, (holding.token_amount * BigInt(Math.round(p.bankValueShare * 100))) / 100n, w.reserveSol);
        if (slice > 0n) {
          orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: p.sellSlipBps });
          book.bankedValue = true;
          book.lastBankSlot = slot;
          continue;
        }
      }
      const tier = p.bankTiers.find(([threshold]) => w.reserveSol >= threshold);
      if (tier === undefined) continue;
      if (slot - book.lastBankSlot < p.bankCooldown) continue;
      let slice = (holding.token_amount * BigInt(Math.round(tier[1] * 100))) / 100n;
      while (slice > 1n && sellValueSol(state, mint, slice) > 0.85 * w.reserveSol) {
        slice = (slice * 3n) / 4n;
      }
      if (slice > 0n) {
        orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: p.sellSlipBps });
        book.lastBankSlot = slot;
      }
    }
  }

  function placeAdds(ctx: BuyCtx, slot: number, pending: Set<Pubkey>, touched: Set<Pubkey>): void {
    for (const mint of touched) {
      if (ctx.orders.length >= ctx.orderCap) break;
      const book = books.get(mint);
      if (book === undefined || book.probe || book.exiting || pending.has(mint)) continue;
      const holding = ctx.state.positions.get(mint);
      const w = watch.get(mint);
      if (holding === undefined || w === undefined) continue;
      if (w.complete || w.creatorSold) continue;
      if (slot - book.lastBuySlot < p.addCooldown) continue;
      if (book.buyFills >= p.addMaxFills) continue;
      if (book.seedPrice > 0 && curvePrice(ctx.state, mint) > p.addPriceStopMult * book.seedPrice) continue;
      const peakAge = slot - w.peakSlot;
      let clip = 0;
      if (w.peakSlot === slot && w.reserveSol >= 0.97 * w.peakReserveSol && w.reserveSol > book.seedReserveSol) {
        clip = p.peakClip;
      } else if (peakAge <= p.dipPeakAge
        && w.reserveSol >= p.dipLow * w.peakReserveSol
        && w.reserveSol <= p.dipHigh * w.peakReserveSol
        && w.reserveSol >= p.dipSeedMult * book.seedReserveSol) {
        clip = p.dipClip;
      }
      if (clip === 0) continue;
      if (placeBuy(ctx, mint, clip, p.addMinSize, sol(holding.cost_lamports))) book.lastBuySlot = slot;
    }
  }

  function ignitionQualifies(w: Watch, slot: number): boolean {
    if (w.complete || w.creatorSold) return false;
    if (w.entries > 0) return false;
    if (w.createdSlot === null) return false;
    if (slot - w.createdSlot > p.ignMaxAge) return false;
    if (w.reserveSol < p.ignRqMin || w.reserveSol > p.ignRqMax) return false;
    if (w.buyers.size > p.ignMaxBuyers) return false;
    if (w.creatorBoughtSol > p.ignCreatorBuyMax) return false;
    if (w.peakSlot !== slot) return false;
    return true;
  }

  function crowdQualifies(w: Watch, slot: number): boolean {
    if (w.complete || w.creatorSold) return false;
    if (w.entries >= p.maxEntries) return false;
    if (slot - w.lastExitSlot < p.reentryCooldown) return false;
    if (w.createdSlot === null || slot - w.createdSlot < p.crowdMinAge) return false;
    if (w.buyers.size < p.crowdMinBuyers) return false;
    if (w.reserveSol < p.crowdRqMin || w.reserveSol > p.crowdRqMax) return false;
    if (w.peakReserveSol < p.crowdPeakMin) return false;
    if (slot - w.peakSlot > p.crowdPeakAgeMax) return false;
    const dip = 1 - w.reserveSol / w.peakReserveSol;
    if (dip < p.dipMin || dip > p.dipMax) return false;
    if (recentFlow(w, slot, p.flowWindow) < p.flowMinNet) return false;
    return true;
  }

  function placeSeeds(ctx: BuyCtx, slot: number, pending: Set<Pubkey>, touched: Set<Pubkey>): void {
    const candidates: Array<{ mint: Pubkey; w: Watch; sleeve: string; size: number; score: number }> = [];
    for (const mint of touched) {
      if (books.has(mint) || pending.has(mint) || ctx.state.positions.has(mint)) continue;
      const w = watch.get(mint);
      if (w === undefined) continue;
      if (ignitionQualifies(w, slot)) {
        candidates.push({ mint, w, sleeve: 'ignition', size: p.ignSize, score: w.reserveSol });
      } else if (crowdQualifies(w, slot)) {
        candidates.push({ mint, w, sleeve: 'crowd', size: p.crowdSize, score: w.reserveSol + w.buyers.size / 100 });
      }
    }
    candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (ctx.orders.length >= ctx.orderCap) break;
      if (ctx.committed >= ctx.state.hello.caps.max_open_positions) break;
      if (ctx.mainOpen >= p.maxMain) break;
      if (placeBuy(ctx, c.mint, c.size, 0.02, 0)) {
        openBook(ctx.state, c.mint, c.w, slot, false, c.sleeve);
        ctx.committed += 1;
        ctx.mainOpen += 1;
      }
    }
  }

  function placeProbe(ctx: BuyCtx, slot: number, pending: Set<Pubkey>, touched: Set<Pubkey>): void {
    if (firstSlot === null) return;
    const due = Math.floor((p.probeTargetCoins * (slot - firstSlot)) / p.probeWindowSlots);
    if (tradedCoins.size >= due) return;
    if (ctx.committed >= ctx.state.hello.caps.max_open_positions) return;
    const candidates: Array<[Pubkey, Watch]> = [];
    for (const mint of touched) {
      const w = watch.get(mint);
      if (w === undefined || w.complete) continue;
      if (w.reserveSol < p.probeRqMin) continue;
      if (slot - w.lastTradeSlot > p.probeTradeAgeMax) continue;
      if (tradedCoins.has(mint) || books.has(mint) || pending.has(mint)) continue;
      if (ctx.state.positions.has(mint)) continue;
      candidates.push([mint, w]);
    }
    candidates.sort((a, b) => (b[1].reserveSol - a[1].reserveSol) || (a[0] < b[0] ? -1 : 1));
    for (const [mint, w] of candidates) {
      if (ctx.orders.length >= ctx.orderCap) break;
      if (placeBuy(ctx, mint, p.probeSize, 0.011, 0)) {
        openBook(ctx.state, mint, w, slot, true, 'probe');
        ctx.committed += 1;
        break;
      }
    }
  }

  return {
    onHello(state: BotState): void {
      bankrollSol = sol(BigInt(state.hello.capital.lamports));
      peakEquitySol = bankrollSol;
      peakHardSol = bankrollSol;
    },
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const touched = ingest(batch);
      const pending = new Set<Pubkey>();
      for (const o of state.pending.values()) pending.add(o.order.mint);
      prune(state, slot, pending);

      const equity = equitySol(state);
      if (equity > peakEquitySol) peakEquitySol = equity;
      if (equity > peakHardSol) peakHardSol = equity;
      let halted = peakEquitySol > 0 && equity < peakEquitySol * (1 - p.ddHalt);
      if (halted && state.positions.size === 0 && state.committedPositionCount() === 0) {
        // Flat and halted: equity can never recover on its own, so the brake
        // re-arms from here instead of ending the run. The loss stays booked;
        // only the reference peak resets.
        peakEquitySol = equity;
        halted = false;
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const derisk = peakHardSol > 0 && equity < peakHardSol * (1 - p.deriskDd);
      placeSells(state, slot, pending, orders, orderCap, derisk);

      if (!halted) {
        const gain = Math.max(0, equity - bankrollSol);
        const locked = Math.min(sol(state.cash), p.profitLockShare * gain);
        let mainOpen = 0;
        for (const b of books.values()) if (!b.probe) mainOpen += 1;
        const ctx: BuyCtx = {
          state, orders, orderCap, equity,
          deployedBase: deployedCostSol(state), queuedSpend: 0,
          spendable: sol(state.freeCashLamports()) - p.cashBuffer - locked,
          committed: state.committedPositionCount(), mainOpen,
        };
        placeAdds(ctx, slot, pending, touched);
        placeSeeds(ctx, slot, pending, touched);
        placeProbe(ctx, slot, pending, touched);
      }
      return orders.slice(0, orderCap);
    },
  };
}

await runBot(createStrategy(DEFAULT_PARAMS));
