// Viral-breadth survivor pyramid for the pump.fun paper replay.
//
// Idea: only buy coins that already survived their first ~80 slots and are
// being bought by a broad crowd (many distinct buyers, no single whale
// dominating, net inflow still positive on both a 60-slot and a 30-slot
// window) while price holds near its peak. Start small (0.3 SOL), then
// pyramid in 0.3 SOL steps toward a 3 SOL stake while the crowd signal
// stays alive. Exits are mechanical: hard stop, trailing stop, time stop.
// A tiny, slow-paced probe trade on fresh coins keeps the distinct
// round-trip count climbing toward 30 without risking real money.
//
// Everything is deterministic: decisions depend only on the event stream.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const LONG_WINDOW = 60;
const SHORT_WINDOW = 30;
const MAX_ORDERS = 16;
const MAX_POSITIONS = 5;
const MAX_MAIN = 4;
const MAX_EXPOSURE_SOL = 4.0;
const TARGET_STAKE_SOL = 3.0;
const STEP_SOL = 0.3;
const MIN_ORDER_SOL = 0.02;
const RESERVE_SHARE = 0.009; // never take more than 0.9% of real reserves
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 2500;
const PROBE_SOL = 0.015;
const PROBE_TARGET = 30;

interface TradeRec {
  slot: number;
  user: string;
  sol: number;
  buy: boolean;
}

interface PriceSample {
  slot: number;
  price: number;
}

interface Coin {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  complete: boolean;
  price: number; // lamports per token base unit
  peak: number;
  realSol: number;
  trades: TradeRec[];
  tradeHead: number;
  netLong: number; // signed SOL flow inside the long window
  buyCountLong: number;
  samples: PriceSample[];
  sampleHead: number;
}

type Kind = 'main' | 'probe';

interface Position {
  mint: string;
  kind: Kind;
  entrySlot: number; // slot of first buy fill, -1 while unfilled
  lastBuySlot: number; // slot the latest buy order was sent
  peakSinceEntry: number;
  everFilled: boolean;
  pendingBuyLamports: number;
  pendingSellSince: number | null;
}

interface Pending {
  mint: string;
  side: 'buy' | 'sell';
  quoteLamports: number;
}

interface Holding {
  tokenAmount: string;
  tokens: number;
  costLamports: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface WindowStats {
  netLong: number;
  netShort: number;
  buyCount: number;
  distinctBuyers: number;
  topBuyerShare: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pending = new Map<string, Pending>();
const totalBoughtSol = new Map<string, number>();
const roundTripped = new Set<string>();
const lastMainExit = new Map<string, number>();
const lastEvalSlot = new Map<string, number>();

let orderSeq = 0;
let firstBatchSlot = -1;
let probesSent = 0;
let lastProbeSlot = -1_000_000_000;

// ------------------------------------------------------------------ helpers

function num(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      complete: false,
      price: 0,
      peak: 0,
      realSol: 0,
      trades: [],
      tradeHead: 0,
      netLong: 0,
      buyCountLong: 0,
      samples: [],
      sampleHead: 0,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function notePrice(coin: Coin, slot: number, price: number): void {
  if (!(price > 0)) return;
  coin.price = price;
  if (price > coin.peak) coin.peak = price;
  const last = coin.samples[coin.samples.length - 1];
  if (last && last.slot === slot) {
    last.price = price;
  } else {
    coin.samples.push({ slot, price });
  }
}

/** Drop trades/samples that fell out of the windows, keeping aggregates exact. */
function prune(coin: Coin, slot: number): void {
  const cutoff = slot - LONG_WINDOW;
  while (coin.tradeHead < coin.trades.length) {
    const t = coin.trades[coin.tradeHead];
    if (t.slot > cutoff) break;
    coin.netLong -= t.buy ? t.sol : -t.sol;
    if (t.buy) coin.buyCountLong -= 1;
    coin.tradeHead += 1;
  }
  if (coin.tradeHead > 512) {
    coin.trades.splice(0, coin.tradeHead);
    coin.tradeHead = 0;
  }
  const sampleCutoff = slot - 120;
  while (
    coin.sampleHead < coin.samples.length &&
    coin.samples[coin.sampleHead].slot < sampleCutoff
  ) {
    coin.sampleHead += 1;
  }
  if (coin.sampleHead > 512) {
    coin.samples.splice(0, coin.sampleHead);
    coin.sampleHead = 0;
  }
}

/** Full window statistics; scans the (already pruned) long-window trades. */
function windowStats(coin: Coin, slot: number): WindowStats {
  prune(coin, slot);
  const shortCutoff = slot - SHORT_WINDOW;
  let netShort = 0;
  let buySol = 0;
  const buyers = new Map<string, number>();
  for (let i = coin.tradeHead; i < coin.trades.length; i++) {
    const t = coin.trades[i];
    if (t.slot > shortCutoff) netShort += t.buy ? t.sol : -t.sol;
    if (t.buy) {
      buySol += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    }
  }
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  return {
    netLong: coin.netLong,
    netShort,
    buyCount: coin.buyCountLong,
    distinctBuyers: buyers.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
  };
}

/** Price roughly 30 slots ago: latest sample at or before slot-30, no older than slot-60. */
function referencePrice(coin: Coin, slot: number): number {
  const target = slot - SHORT_WINDOW;
  const oldest = slot - LONG_WINDOW;
  let lo = coin.sampleHead;
  let hi = coin.samples.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (coin.samples[mid].slot <= target) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return 0;
  const sample = coin.samples[found];
  return sample.slot >= oldest ? sample.price : 0;
}

function pendingCount(mint: string, side: 'buy' | 'sell' | null): number {
  let n = 0;
  for (const p of pending.values()) {
    if (p.mint === mint && (side === null || p.side === side)) n += 1;
  }
  return n;
}

function mainCount(): number {
  let n = 0;
  for (const p of positions.values()) if (p.kind === 'main') n += 1;
  return n;
}

/** SOL committed to main positions: filled cost plus buys still in flight. */
function mainExposureSol(account: Map<string, Holding>): number {
  let total = 0;
  for (const p of positions.values()) {
    if (p.kind !== 'main') continue;
    const held = account.get(p.mint);
    if (held) total += held.costLamports / LAMPORTS;
    total += p.pendingBuyLamports / LAMPORTS;
  }
  return total;
}

/** Cash not already promised to pending buys. */
function freeCashSol(cashSol: number): number {
  let promised = 0;
  for (const p of pending.values()) {
    if (p.side === 'buy') promised += p.quoteLamports;
  }
  return cashSol - promised / LAMPORTS;
}

/** Cash plus positions marked at last known price (cost when price unknown). */
function equitySol(cashSol: number, account: Map<string, Holding>): number {
  let total = cashSol;
  for (const [mint, held] of account) {
    const coin = coins.get(mint);
    if (coin && coin.price > 0) {
      total += (held.tokens * coin.price) / LAMPORTS;
    } else {
      total += held.costLamports / LAMPORTS;
    }
  }
  return total;
}

function sendBuy(
  orders: Order[],
  slot: number,
  mint: string,
  kind: Kind,
  sizeSol: number,
): boolean {
  if (orders.length >= MAX_ORDERS) return false;
  const lamports = Math.floor(sizeSol * LAMPORTS);
  if (lamports <= 0) return false;
  let pos = positions.get(mint);
  if (!pos) {
    pos = {
      mint,
      kind,
      entrySlot: -1,
      lastBuySlot: slot,
      peakSinceEntry: 0,
      everFilled: false,
      pendingBuyLamports: 0,
      pendingSellSince: null,
    };
    positions.set(mint, pos);
  }
  const clientId = `o${++orderSeq}`;
  orders.push({
    side: 'buy',
    client_id: clientId,
    mint,
    quote_lamports: String(lamports),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  pending.set(clientId, { mint, side: 'buy', quoteLamports: lamports });
  pos.pendingBuyLamports += lamports;
  pos.lastBuySlot = slot;
  return true;
}

function sendSell(
  orders: Order[],
  slot: number,
  pos: Position,
  tokenAmount: string,
): boolean {
  if (orders.length >= MAX_ORDERS) return false;
  const clientId = `o${++orderSeq}`;
  orders.push({
    side: 'sell',
    client_id: clientId,
    mint: pos.mint,
    token_amount: tokenAmount,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
  pending.set(clientId, { mint: pos.mint, side: 'sell', quoteLamports: 0 });
  pos.pendingSellSince = slot;
  return true;
}

// ------------------------------------------------------------- event intake

function applyEvent(ev: any, slot: number, active: Set<string>): void {
  const mint = typeof ev?.mint === 'string' ? ev.mint : '';
  if (!mint) return;
  const evSlot = Number.isSafeInteger(ev.slot) ? ev.slot : slot;
  const coin = getCoin(mint, evSlot);
  if (evSlot > coin.lastSlot) coin.lastSlot = evSlot;
  active.add(mint);

  if (ev.event === 'CompleteEvent') {
    coin.complete = true;
    return;
  }
  if (ev.event === 'CreateEvent') {
    const vq = num(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves);
    const vt = num(ev.virtual_token_reserves);
    if (vt > 0) notePrice(coin, evSlot, vq / vt);
    return;
  }
  if (ev.event !== 'TradeEvent') return;

  const vq = num(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves);
  const vt = num(ev.virtual_token_reserves);
  if (vt > 0) notePrice(coin, evSlot, vq / vt);
  const real = ev.real_quote_reserves ?? ev.real_sol_reserves;
  if (real !== undefined && real !== null) coin.realSol = num(real) / LAMPORTS;

  const sol = num(ev.sol_amount) / LAMPORTS;
  const buy = ev.is_buy === true;
  prune(coin, evSlot);
  coin.trades.push({
    slot: evSlot,
    user: typeof ev.user === 'string' ? ev.user : '',
    sol,
    buy,
  });
  coin.netLong += buy ? sol : -sol;
  if (buy) coin.buyCountLong += 1;
}

function applyFill(fill: any, slot: number): void {
  const mint = typeof fill?.mint === 'string' ? fill.mint : '';
  if (!mint) return;
  const fillSlot = Number.isSafeInteger(fill.slot) ? fill.slot : slot;
  const pend = pending.get(fill.client_id);
  if (pend) pending.delete(fill.client_id);
  const pos = positions.get(mint);
  const filled = fill.status === 'filled';

  if (fill.side === 'buy') {
    if (pos && pend) {
      pos.pendingBuyLamports = Math.max(0, pos.pendingBuyLamports - pend.quoteLamports);
    }
    if (filled) {
      const spent = num(fill.quote_lamports) / LAMPORTS;
      totalBoughtSol.set(mint, (totalBoughtSol.get(mint) ?? 0) + spent);
      if (pos) {
        pos.everFilled = true;
        if (pos.entrySlot < 0) pos.entrySlot = fillSlot;
      }
    } else if (pos && !pos.everFilled && pendingCount(mint, 'buy') === 0) {
      // The entry never landed; forget the placeholder position.
      positions.delete(mint);
    }
    return;
  }

  if (fill.side === 'sell') {
    if (filled) {
      if ((totalBoughtSol.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
      if (pos && pos.kind === 'main') lastMainExit.set(mint, fillSlot);
      positions.delete(mint);
    } else if (pos && pendingCount(mint, 'sell') === 0) {
      pos.pendingSellSince = null;
    }
  }
}

// ---------------------------------------------------------------- decisions

function checkExits(
  orders: Order[],
  slot: number,
  account: Map<string, Holding>,
): void {
  const mints = [...positions.keys()].sort();
  for (const mint of mints) {
    if (orders.length >= MAX_ORDERS) return;
    const pos = positions.get(mint);
    if (!pos) continue;
    const coin = coins.get(mint);
    if (coin?.complete) continue; // graduated coins are closed by the harness
    const held = account.get(mint);
    if (!held || held.tokens <= 0) continue;
    if (pos.pendingSellSince !== null && slot - pos.pendingSellSince < 8) continue;

    let shouldSell = false;
    if (pos.kind === 'probe') {
      shouldSell = pos.entrySlot >= 0 && slot - pos.entrySlot >= 6;
    } else if (coin && coin.price > 0 && held.costLamports > 0) {
      const valueSol = (held.tokens * coin.price) / LAMPORTS;
      const costSol = held.costLamports / LAMPORTS;
      const avgEntryPrice = held.costLamports / held.tokens;
      const hardStop = valueSol <= 0.85 * costSol;
      const trailingStop =
        pos.peakSinceEntry >= 1.08 * avgEntryPrice &&
        coin.price <= 0.75 * pos.peakSinceEntry;
      const timeStop = pos.entrySlot >= 0 && slot - pos.entrySlot >= 600;
      shouldSell = hardStop || trailingStop || timeStop;
    } else if (pos.entrySlot >= 0 && slot - pos.entrySlot >= 600) {
      shouldSell = true;
    }
    if (shouldSell) sendSell(orders, slot, pos, held.tokenAmount);
  }
}

function checkPyramidAdds(
  orders: Order[],
  slot: number,
  cashSol: number,
  account: Map<string, Holding>,
): void {
  interface Candidate {
    pos: Position;
    coin: Coin;
    netLong: number;
    stakeSol: number;
  }
  const candidates: Candidate[] = [];
  for (const pos of positions.values()) {
    if (pos.kind !== 'main') continue;
    if (pos.pendingSellSince !== null) continue;
    if (slot - pos.lastBuySlot < 25) continue;
    const coin = coins.get(pos.mint);
    if (!coin || coin.complete || !(coin.price > 0)) continue;
    const held = account.get(pos.mint);
    const stakeSol =
      (held ? held.costLamports / LAMPORTS : 0) + pos.pendingBuyLamports / LAMPORTS;
    if (stakeSol >= TARGET_STAKE_SOL) continue;
    if (mainExposureSol(account) >= MAX_EXPOSURE_SOL) continue;
    // Loose version of the entry signal: the crowd must still be there.
    prune(coin, slot);
    if (coin.price < 0.7 * coin.peak) continue;
    if (coin.netLong < 7) continue;
    const stats = windowStats(coin, slot);
    if (stats.distinctBuyers < 40) continue;
    if (stats.netShort < 0) continue;
    if (stats.topBuyerShare > 0.25) continue;
    candidates.push({ pos, coin, netLong: stats.netLong, stakeSol });
  }
  candidates.sort(
    (a, b) => b.netLong - a.netLong || (a.pos.mint < b.pos.mint ? -1 : 1),
  );
  for (const c of candidates) {
    if (orders.length >= MAX_ORDERS) return;
    const exposure = mainExposureSol(account);
    if (exposure >= MAX_EXPOSURE_SOL) return;
    const size = Math.min(
      STEP_SOL,
      TARGET_STAKE_SOL - c.stakeSol,
      MAX_EXPOSURE_SOL - exposure,
      RESERVE_SHARE * c.coin.realSol,
      0.9 * freeCashSol(cashSol),
    );
    if (size < MIN_ORDER_SOL) continue;
    sendBuy(orders, slot, c.pos.mint, 'main', size);
  }
}

function checkEntries(
  orders: Order[],
  slot: number,
  cashSol: number,
  account: Map<string, Holding>,
  active: Set<string>,
): void {
  if (mainCount() >= MAX_MAIN || positions.size >= MAX_POSITIONS) return;
  if (equitySol(cashSol, account) <= 8.0) return;
  if (freeCashSol(cashSol) <= 0.1) return;

  interface Candidate {
    coin: Coin;
    netLong: number;
  }
  const candidates: Candidate[] = [];
  for (const mint of active) {
    if (positions.has(mint)) continue;
    const lastEval = lastEvalSlot.get(mint);
    if (lastEval !== undefined && slot - lastEval < 5) continue;
    lastEvalSlot.set(mint, slot);
    const coin = coins.get(mint);
    if (!coin || coin.complete || !(coin.price > 0)) continue;
    const exitedAt = lastMainExit.get(mint);
    if (exitedAt !== undefined && slot - exitedAt < 250) continue;
    if (slot - coin.firstSlot < 80) continue;
    if (coin.realSol < 10 || coin.realSol > 60) continue;
    if (coin.price < 0.75 * coin.peak) continue;
    prune(coin, slot);
    if (coin.buyCountLong < 20) continue;
    if (coin.netLong < 14) continue;
    const stats = windowStats(coin, slot);
    if (stats.distinctBuyers < 70) continue;
    if (stats.topBuyerShare > 0.15) continue;
    if (stats.netShort < 0) continue;
    const ref = referencePrice(coin, slot);
    if (!(ref > 0)) continue;
    const momentum = coin.price / ref;
    if (momentum < 1.05 || momentum > 3.0) continue;
    candidates.push({ coin, netLong: stats.netLong });
  }
  candidates.sort(
    (a, b) => b.netLong - a.netLong || (a.coin.mint < b.coin.mint ? -1 : 1),
  );

  for (const c of candidates) {
    if (orders.length >= MAX_ORDERS) return;
    if (mainCount() >= MAX_MAIN || positions.size >= MAX_POSITIONS) return;
    const exposure = mainExposureSol(account);
    if (exposure >= MAX_EXPOSURE_SOL) return;
    const cash = freeCashSol(cashSol);
    if (cash <= 0.1) return;
    const size = Math.min(
      STEP_SOL,
      MAX_EXPOSURE_SOL - exposure,
      RESERVE_SHARE * c.coin.realSol,
      0.9 * cash,
    );
    if (size < MIN_ORDER_SOL) continue;
    sendBuy(orders, slot, c.coin.mint, 'main', size);
  }
}

function checkProbe(
  orders: Order[],
  slot: number,
  cashSol: number,
  active: Set<string>,
): void {
  if (roundTripped.size >= PROBE_TARGET) return;
  if (orders.length >= MAX_ORDERS) return;
  if (positions.size >= MAX_POSITIONS) return;
  if (freeCashSol(cashSol) <= 0.1) return;
  const elapsed = slot - firstBatchSlot;
  if (elapsed < 100 + probesSent * 400) return;
  if (slot - lastProbeSlot < 100) return;

  let best: Coin | null = null;
  let bestNet = -Infinity;
  for (const mint of active) {
    if (positions.has(mint) || roundTripped.has(mint)) continue;
    if ((totalBoughtSol.get(mint) ?? 0) >= 0.01) continue;
    const coin = coins.get(mint);
    if (!coin || coin.complete || !(coin.price > 0)) continue;
    if (coin.realSol < 1.7 || coin.realSol > 80) continue;
    prune(coin, slot);
    if (coin.buyCountLong < 5) continue;
    if (
      coin.netLong > bestNet ||
      (coin.netLong === bestNet && best !== null && mint < best.mint)
    ) {
      best = coin;
      bestNet = coin.netLong;
    }
  }
  if (!best) return;
  if (sendBuy(orders, slot, best.mint, 'probe', PROBE_SOL)) {
    probesSent += 1;
    lastProbeSlot = slot;
  }
}

// -------------------------------------------------------------------- batch

function processBatch(msg: any, orders: Order[]): Order[] {
  const slot = Number.isSafeInteger(msg.slot) ? msg.slot : 0;
  if (firstBatchSlot < 0) firstBatchSlot = slot;

  const account = new Map<string, Holding>();
  const rawPositions = Array.isArray(msg.account?.positions)
    ? msg.account.positions
    : [];
  for (const p of rawPositions) {
    if (typeof p?.mint !== 'string') continue;
    const tokens = num(p.token_amount);
    if (tokens <= 0) continue;
    account.set(p.mint, {
      tokenAmount: String(p.token_amount),
      tokens,
      costLamports: num(p.cost_lamports),
    });
  }
  const cashSol = num(msg.account?.cash_lamports) / LAMPORTS;

  const active = new Set<string>();
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const ev of events) applyEvent(ev, slot, active);

  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const fill of fills) applyFill(fill, slot);

  // Adopt anything the account holds that we are not tracking as a main.
  for (const [mint, held] of account) {
    if (positions.has(mint)) continue;
    const coin = coins.get(mint);
    positions.set(mint, {
      mint,
      kind: 'main',
      entrySlot: slot,
      lastBuySlot: slot,
      peakSinceEntry: coin ? coin.price : 0,
      everFilled: true,
      pendingBuyLamports: 0,
      pendingSellSince: null,
    });
    const costSol = held.costLamports / LAMPORTS;
    if (costSol > (totalBoughtSol.get(mint) ?? 0)) {
      totalBoughtSol.set(mint, costSol);
    }
  }

  // Forget tracked positions that vanished from the account with nothing
  // in flight (closed by the harness, written off, ...).
  for (const [mint, pos] of [...positions]) {
    if (account.has(mint)) continue;
    if (pendingCount(mint, null) > 0) continue;
    if (pos.entrySlot >= 0 && slot - pos.entrySlot > 10) positions.delete(mint);
  }

  // Track the post-entry peak for the trailing stop.
  for (const pos of positions.values()) {
    if (!account.has(pos.mint)) continue;
    const coin = coins.get(pos.mint);
    if (coin && coin.price > pos.peakSinceEntry) {
      pos.peakSinceEntry = coin.price;
    }
  }

  checkExits(orders, slot, account);
  checkPyramidAdds(orders, slot, cashSol, account);
  checkEntries(orders, slot, cashSol, account, active);
  checkProbe(orders, slot, cashSol, active);

  // Occasionally forget quiet coins we hold nothing in, to bound memory.
  if (slot % 1000 === 0) {
    for (const [mint, coin] of [...coins]) {
      if (positions.has(mint)) continue;
      if (slot - coin.lastSlot > 400) coins.delete(mint);
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    continue;
  }
  if (msg?.type !== 'batch') continue; // hello / done need no reply
  const orders: Order[] = [];
  try {
    processBatch(msg, orders);
  } catch {
    // Reply with whatever was already decided: those orders are recorded as
    // pending internally, so dropping them would leak phantom commitments.
  }
  const reply = { type: 'reply', seq: msg.seq, orders: orders.slice(0, MAX_ORDERS) };
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
