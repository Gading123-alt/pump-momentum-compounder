// Pump.fun 6H paper sprint bot: aggressive momentum compounding.
// Idea: most new curves die, a few run 5-50x. We only buy curves already
// proving demand (many distinct buyers, buy-dominated flow, price breaking
// up), then keep adding into strength in small capped clips while momentum
// holds, recycle capital with a trailing stop, and churn enough distinct
// coins to clear the 20-coin round-trip guardrail. Cash is a position only
// when nothing is proving demand.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Tick { slot: number; price: number; buy: number; sell: number; user: string; isBuy: boolean }
interface Coin {
  firstSlot: number;
  createdSlot: number | null;
  ticks: Tick[];
  peak: number;
  lastTradeSlot: number;
  reserveSol: number;
  price: number;
}
interface PosMeta {
  entrySlot: number;
  peakRatio: number;
  lastHighSlot: number;
  lastAddSlot: number;
  tookProfit: boolean;
  spentSol: number;
}

const coins = new Map<string, Coin>();
const posMeta = new Map<string, PosMeta>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
const boughtBig = new Set<string>();
let startSlot = -1;
let ordersSent = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function observe(state: BotState, batch: Batch): void {
  if (startSlot < 0) startSlot = batch.slot;
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          firstSlot: e.slot, createdSlot: e.slot, ticks: [],
          peak: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          lastTradeSlot: e.slot, reserveSol: 0,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
      }
    } else if (e.event === 'TradeEvent') {
      let c = coins.get(e.mint);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!c) {
        c = { firstSlot: e.slot, createdSlot: null, ticks: [], peak: p, lastTradeSlot: e.slot, reserveSol: 0, price: p };
        coins.set(e.mint, c);
      }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.ticks.push({ slot: e.slot, price: p, buy: e.is_buy ? sol : 0, sell: e.is_buy ? 0 : sol, user: e.user, isBuy: e.is_buy });
      if (c.ticks.length > 600) c.ticks.splice(0, c.ticks.length - 600);
      c.price = p;
      c.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.lastTradeSlot = e.slot;
      if (p > c.peak) c.peak = p;
    }
  }
  // Refresh held curves from state (marks may move price without an event we kept).
  for (const [mint, curve] of state.curves) {
    const c = coins.get(mint);
    if (!c) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (p > 0) { c.price = p; if (p > c.peak) c.peak = p; }
    c.reserveSol = Number(curve.real_quote_reserves) / SOL;
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) / SOL >= 0.01) boughtBig.add(f.mint);
    if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
  }
}

interface Flow { buys: number; sells: number; buySol: number; sellSol: number; uniq: number; mom: number; topShare: number }

function flow(c: Coin, slot: number, window: number): Flow {
  let buys = 0, sells = 0, buySol = 0, sellSol = 0;
  const users = new Map<string, number>();
  let firstPrice = 0;
  for (const t of c.ticks) {
    if (t.slot < slot - window) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.isBuy) { buys++; buySol += t.buy; users.set(t.user, (users.get(t.user) ?? 0) + t.buy); }
    else { sells++; sellSol += t.sell; }
  }
  let top = 0;
  for (const v of users.values()) if (v > top) top = v;
  return {
    buys, sells, buySol, sellSol, uniq: users.size,
    mom: firstPrice > 0 ? c.price / firstPrice - 1 : 0,
    topShare: buySol > 0 ? top / buySol : 1,
  };
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    const c = coins.get(mint);
    if (c) eq += (Number(h.token_amount) * c.price) / SOL;
  }
  return eq;
}

function pendingSide(state: BotState, mint: string, side: string): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(state, batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const eq = Math.max(equitySol(state), 0.1);
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // ---- exits first: recycle capital fast ----
    for (const [mint, h] of state.positions) {
      const c = coins.get(mint);
      if (!c || c.price <= 0 || pendingSide(state, mint, 'sell')) continue;
      let meta = posMeta.get(mint);
      if (!meta) {
        meta = { entrySlot: slot, peakRatio: 1, lastHighSlot: slot, lastAddSlot: slot, tookProfit: false, spentSol: Number(h.cost_lamports) / SOL };
        posMeta.set(mint, meta);
      }
      const avgCost = Number(h.cost_lamports) / Math.max(Number(h.token_amount), 1);
      const ratio = avgCost > 0 ? c.price / avgCost : 1;
      if (ratio > meta.peakRatio) { meta.peakRatio = ratio; meta.lastHighSlot = slot; }
      const f = flow(c, slot, 200);
      const sellShare = f.buySol + f.sellSol > 0 ? f.sellSol / (f.buySol + f.sellSol) : 0;
      let sellAll = false;
      if (ratio <= 0.66) sellAll = true;                                   // hard stop
      else if (meta.peakRatio >= 3 && ratio <= meta.peakRatio * 0.78) sellAll = true;
      else if (meta.peakRatio >= 1.6 && ratio <= meta.peakRatio * 0.72) sellAll = true;
      else if (meta.peakRatio >= 1.25 && ratio <= meta.peakRatio * 0.66) sellAll = true;
      else if (slot - meta.lastHighSlot > 2600 && ratio < 1.3) sellAll = true; // stale
      else if (slot - meta.entrySlot > 14000 && ratio < 1.6) sellAll = true;   // time stop
      else if (sellShare > 0.68 && f.mom < -0.14 && ratio < 1.5 && slot - meta.entrySlot > 300) sellAll = true;
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 4500 });
        cooldownUntil.set(mint, slot + 700);
        posMeta.delete(mint);
        continue;
      }
      // Bank part of a big winner, keep a runner.
      if (!meta.tookProfit && ratio >= 3.2) {
        meta.tookProfit = true;
        orders.push({ side: 'sell', mint, token_amount: (h.token_amount * 35n) / 100n, max_slippage_bps: 3500 });
      }
    }

    if (orders.length >= 12) return orders;

    // ---- add into winners (compounding clips under the 1%-of-reserve cap) ----
    for (const [mint, h] of state.positions) {
      if (orders.length >= 12 || freeSol < 0.05) break;
      const c = coins.get(mint);
      const meta = posMeta.get(mint);
      if (!c || !meta || pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
      if (slot - meta.lastAddSlot < 30) continue;
      const avgCost = Number(h.cost_lamports) / Math.max(Number(h.token_amount), 1);
      const ratio = avgCost > 0 ? c.price / avgCost : 1;
      const valueSol = (Number(h.token_amount) * c.price) / SOL;
      const f = flow(c, slot, 250);
      const buyShare = f.buySol + f.sellSol > 0 ? f.buySol / (f.buySol + f.sellSol) : 0;
      const nearPeak = c.peak > 0 && c.price >= c.peak * 0.9;
      if (ratio < 0.92 || !nearPeak || buyShare < 0.55 || f.buys < 5) continue;
      if (valueSol >= eq * 0.42) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const want = Math.min(capSol * 0.98, eq * 0.11, freeSol * 0.4, eq * 0.42 - valueSol);
      if (want < 0.012) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want * SOL)), max_slippage_bps: 1800 });
      meta.lastAddSlot = slot;
      meta.spentSol += want;
      freeSol -= want;
      ordersSent++;
    }

    // ---- new entries ----
    const committed = state.committedPositionCount();
    const slotsElapsed = slot - startSlot;
    // Guardrail pressure: if distinct round trips lag, loosen and shrink.
    const churnNeed = roundTripped.size < 20 && slotsElapsed > 12000;
    if (committed < state.hello.caps.max_open_positions && freeSol > 0.04 && orders.length < 12) {
      interface Cand { mint: string; score: number; c: Coin }
      const cands: Cand[] = [];
      for (const [mint, c] of coins) {
        if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        if (slot - c.lastTradeSlot > 40) continue;
        if (c.reserveSol < 2.2 || c.reserveSol > 82) continue;
        const age = slot - (c.createdSlot ?? c.firstSlot);
        const f = flow(c, slot, 250);
        const f60 = flow(c, slot, 70);
        const buyShare = f.buySol + f.sellSol > 0 ? f.buySol / (f.buySol + f.sellSol) : 0;
        if (f.topShare > 0.55) continue;
        const fresh = age <= 5000 && f.buys >= 10 && f.uniq >= 6 && buyShare >= 0.66 && f.mom >= 0.2;
        const established = c.reserveSol >= 11 && f.buys >= 14 && f.uniq >= 8 && buyShare >= 0.63 && f.mom >= 0.32;
        const churn = churnNeed && f.buys >= 7 && f.uniq >= 5 && buyShare >= 0.6 && f.mom >= 0.08;
        if (!fresh && !established && !churn) continue;
        if (f60.mom < -0.09) continue; // already rolling over
        const score = Math.min(f.mom, 2) * 2 + Math.min(f.uniq, 30) / 12 + buyShare + Math.log10(c.reserveSol + 1) - Math.max(0, age - 5000) / 20000;
        cands.push({ mint, score, c });
      }
      cands.sort((a, b) => b.score - a.score);
      let opened = 0;
      for (const cand of cands) {
        if (opened >= 2 || orders.length >= 12 || freeSol < 0.04) break;
        if (committed + opened >= state.hello.caps.max_open_positions) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
        if (capSol < 0.012) continue;
        const targetFrac = churnNeed && roundTripped.size < 14 ? 0.05 : 0.17 + Math.min(0.13, cand.score * 0.03);
        const want = Math.min(capSol * 0.98, eq * targetFrac, freeSol * 0.45);
        if (want < 0.012) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(want * SOL)), max_slippage_bps: 1800 });
        posMeta.set(cand.mint, { entrySlot: slot, peakRatio: 1, lastHighSlot: slot, lastAddSlot: slot, tookProfit: false, spentSol: want });
        freeSol -= want;
        opened++;
        ordersSent++;
      }
    }
    return orders.slice(0, 14);
  },
});
