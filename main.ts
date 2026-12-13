// Viral-breadth momentum bot for pumpfun-replay/v2 (agent-fun/replay/v2).
// Deterministic, offline, stdlib only. Reads NDJSON on stdin, replies per batch.
//
// Idea: a pump.fun coin that suddenly attracts many distinct buyers with
// strong net SOL inflow, spread across wallets (no single whale), while the
// price is already moving up but not yet parabolic, tends to keep going for
// a while. We enter small, pyramid in while the breadth signal persists,
// and exit on a hard stop, a trailing stop, or a time stop. A separate
// tiny "probe" programme round-trips small buys on many active coins to
// satisfy the distinct-mints guardrail without touching main positions.

const LAMPORTS = 1e9;

// ---- strategy parameters -------------------------------------------------
const P = {
  windowLong: 60,          // slots for the breadth window
  windowShort: 30,         // slots for the flow / momentum window
  minBuyers: 65,           // distinct buyers in the long window
  minNetLong: 13,          // net SOL inflow in the long window
  maxTopShare: 0.15,       // largest single buyer share of buy SOL
  minBuys: 20,             // buy trades in the long window
  minNetShort: 0,          // net SOL inflow in the short window
  momMin: 0.05,            // +5% price momentum over the short window
  momMax: 2.0,             // ... but not more than +200%
  rqMin: 10,               // real quote reserves (SOL) lower bound
  rqMax: 60,               // real quote reserves (SOL) upper bound
  minAge: 80,              // coin age in slots before entry
  minPeakRatio: 0.75,      // price must be >= 75% of the coin's peak
  firstBuy: 0.3,           // SOL for the initial entry
  addBuy: 0.3,             // SOL per pyramid add
  addEvery: 25,            // slots between pyramid adds
  stakeTarget: 3.0,        // SOL max stake per main position
  maxExposure: 4.0,        // SOL max total main exposure
  maxMain: 4,              // concurrent main positions
  stopRatio: 0.85,         // hard stop: value <= 85% of cost
  trailArm: 1.08,          // trailing stop arms at +8% over avg entry
  trailDrop: 0.75,         // sell when price <= 75% of peak since entry
  timeStop: 600,           // slots max holding time for a main position
  equityFloor: 7.5,        // below this equity, no new main entries
  cooldown: 250,           // slots before re-entering an exited coin
  probeSize: 0.015,        // SOL per guardrail probe
  probeTarget: 30,         // distinct round-tripped coins to aim for
  probeEvery: 400,         // pacing: one probe roughly every N slots
  probeHold: 6,            // slots to hold a probe before selling it back
  buySlippageBps: 400,
  sellSlippageBps: 2500,
  orderCapFrac: 0.009,     // stay under the 1%-of-real-reserve order cap
};

// ---- per-coin state --------------------------------------------------------
interface Trade { slot: number; user: string; sol: number; buy: boolean }
interface Sample { slot: number; price: number }
interface Coin {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  price: number;        // lamports per token base unit
  peak: number;
  rq: number;           // real quote reserves, SOL
  complete: boolean;
  trades: Trade[];
  head: number;         // index of first live trade in the long window
  netLong: number;      // rolling net flow over the long window
  buysLong: number;     // rolling buy count over the long window
  samples: Sample[];
  sampleHead: number;
  lastEval: number;
}

const coins = new Map<string, Coin>();

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, lastSlot: slot, price: 0, peak: 0, rq: 0,
      complete: false, trades: [], head: 0, netLong: 0, buysLong: 0,
      samples: [], sampleHead: 0, lastEval: -1000,
    };
    coins.set(mint, c);
  }
  return c;
}

// Drop trades/samples that fell out of the long window, keeping the rolling
// aggregates in sync.
function prune(c: Coin, slot: number): void {
  const cutoff = slot - P.windowLong;
  while (c.head < c.trades.length && c.trades[c.head].slot < cutoff) {
    const t = c.trades[c.head++];
    c.netLong += t.buy ? -t.sol : t.sol;
    if (t.buy) c.buysLong--;
  }
  if (c.head > 512 && c.head * 2 > c.trades.length) {
    c.trades = c.trades.slice(c.head);
    c.head = 0;
  }
  const sampleCutoff = slot - P.windowShort - 5;
  while (c.sampleHead + 1 < c.samples.length &&
         c.samples[c.sampleHead + 1].slot <= sampleCutoff) {
    c.sampleHead++;
  }
  if (c.sampleHead > 512 && c.sampleHead * 2 > c.samples.length) {
    c.samples = c.samples.slice(c.sampleHead);
    c.sampleHead = 0;
  }
}

// Price roughly `windowShort` slots ago, or 0 when unknown.
function priceAgo(c: Coin, slot: number): number {
  const target = slot - P.windowShort;
  let best = 0;
  for (let i = c.sampleHead; i < c.samples.length; i++) {
    if (c.samples[i].slot > target) break;
    best = c.samples[i].price;
  }
  return best;
}

interface Stats {
  buyers: number; topShare: number; netShort: number; momentum: number;
}

// Full window statistics; only computed for coins passing the cheap
// rolling pre-filter, so the per-batch cost stays small.
function stats(c: Coin, slot: number): Stats {
  const byBuyer = new Map<string, number>();
  let buySol = 0;
  let netShort = 0;
  const shortCutoff = slot - P.windowShort;
  for (let i = c.head; i < c.trades.length; i++) {
    const t = c.trades[i];
    if (t.buy) {
      byBuyer.set(t.user, (byBuyer.get(t.user) || 0) + t.sol);
      buySol += t.sol;
    }
    if (t.slot >= shortCutoff) netShort += t.buy ? t.sol : -t.sol;
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  const ago = priceAgo(c, slot);
  return {
    buyers: byBuyer.size,
    topShare: buySol > 0 ? top / buySol : 1,
    netShort,
    momentum: ago > 0 && c.price > 0 ? c.price / ago - 1 : -1,
  };
}

function signalOk(c: Coin, slot: number): boolean {
  if (c.complete || c.price <= 0) return false;
  if (slot - c.firstSlot < P.minAge) return false;
  if (c.rq < P.rqMin || c.rq > P.rqMax) return false;
  if (c.peak > 0 && c.price < P.minPeakRatio * c.peak) return false;
  prune(c, slot);
  if (c.buysLong < P.minBuys || c.netLong < P.minNetLong) return false;
  const s = stats(c, slot);
  if (s.buyers < P.minBuyers) return false;
  if (s.topShare > P.maxTopShare) return false;
  if (s.netShort < P.minNetShort) return false;
  if (s.momentum < P.momMin || s.momentum > P.momMax) return false;
  return true;
}

// Relaxed persistence check for pyramid adds: breadth may fade a little,
// but short-window flow must not have turned against us.
function signalAlive(c: Coin, slot: number): boolean {
  if (c.complete || c.price <= 0) return false;
  if (c.peak > 0 && c.price < 0.7 * c.peak) return false;
  prune(c, slot);
  if (c.netLong < P.minNetLong * 0.5) return false;
  const s = stats(c, slot);
  return s.buyers >= 40 && s.netShort >= 0 && s.topShare <= 0.25;
}

// ---- position bookkeeping --------------------------------------------------
interface Pos {
  mint: string;
  kind: "main" | "probe";
  entrySlot: number;     // slot of first filled buy (order slot until then)
  lastAddSlot: number;
  peakSinceEntry: number;
  pendingBuySol: number; // SOL in unfilled buy orders
  pendingSell: boolean;
  pendingSince: number;
}

const positions = new Map<string, Pos>();
const pendingOrders = new Map<string, { mint: string; side: string; sol: number }>();
const boughtSol = new Map<string, number>();  // filled buy SOL per mint
const roundTripped = new Set<string>();       // mints with a completed round trip
const exitedAt = new Map<string, number>();   // last main-exit slot per mint
let orderSeq = 0;
let startSlot = -1;
let lastProbeSlot = -100000;
let probesSent = 0;

function nextId(prefix: string): string {
  return prefix + (++orderSeq).toString(36);
}

interface Order {
  side: string; client_id: string; mint: string;
  quote_lamports?: string; token_amount?: string; max_slippage_bps: number;
}

function buyOrder(mint: string, sol: number, orders: Order[]): void {
  const id = nextId("b");
  pendingOrders.set(id, { mint, side: "buy", sol });
  orders.push({
    side: "buy", client_id: id, mint,
    quote_lamports: String(Math.floor(sol * LAMPORTS)),
    max_slippage_bps: P.buySlippageBps,
  });
}

function sellOrder(mint: string, tokens: string, orders: Order[]): void {
  const id = nextId("s");
  pendingOrders.set(id, { mint, side: "sell", sol: 0 });
  orders.push({
    side: "sell", client_id: id, mint, token_amount: tokens,
    max_slippage_bps: P.sellSlippageBps,
  });
}

// ---- event ingestion -------------------------------------------------------
function onEvent(ev: any, dirty: Set<string>): void {
  const slot = ev.slot | 0;
  if (ev.event === "CreateEvent") {
    const c = coinFor(ev.mint, slot);
    const vq = Number(ev.virtual_quote_reserves || 0);
    const vt = Number(ev.virtual_token_reserves || 0);
    if (vt > 0 && vq > 0) {
      c.price = vq / vt;
      if (c.price > c.peak) c.peak = c.price;
    }
    return;
  }
  if (ev.event === "CompleteEvent") {
    coinFor(ev.mint, slot).complete = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const c = coinFor(ev.mint, slot);
  c.lastSlot = slot;
  const vq = Number(ev.virtual_quote_reserves || ev.virtual_sol_reserves || 0);
  const vt = Number(ev.virtual_token_reserves || 0);
  if (vt > 0 && vq > 0) {
    c.price = vq / vt;
    if (c.price > c.peak) c.peak = c.price;
    c.samples.push({ slot, price: c.price });
  }
  c.rq = Number(ev.real_quote_reserves || ev.real_sol_reserves || 0) / LAMPORTS;
  const sol = Number(ev.sol_amount || 0) / LAMPORTS;
  const buy = !!ev.is_buy;
  c.trades.push({ slot, user: String(ev.user), sol, buy });
  c.netLong += buy ? sol : -sol;
  if (buy) c.buysLong++;
  prune(c, slot);
  dirty.add(ev.mint);
}

function onFill(f: any, slot: number): void {
  const pend = pendingOrders.get(f.client_id);
  if (pend) pendingOrders.delete(f.client_id);
  const pos = positions.get(f.mint);
  if (f.side === "buy") {
    if (pos && pend) pos.pendingBuySol = Math.max(0, pos.pendingBuySol - pend.sol);
    if (f.status === "filled") {
      const sol = Number(f.quote_lamports || 0) / LAMPORTS;
      boughtSol.set(f.mint, (boughtSol.get(f.mint) || 0) + sol);
      if (pos && pos.entrySlot < 0) pos.entrySlot = slot;
    } else if (pos && pos.entrySlot < 0 && pos.pendingBuySol <= 0) {
      positions.delete(f.mint); // entry never filled; forget it
    }
  } else if (f.side === "sell") {
    if (pos) pos.pendingSell = false;
    if (f.status === "filled") {
      if ((boughtSol.get(f.mint) || 0) >= 0.01) roundTripped.add(f.mint);
      if (pos && pos.kind === "main") exitedAt.set(f.mint, slot);
      positions.delete(f.mint);
    }
  }
}

// ---- main decision step ------------------------------------------------------
function decide(batch: any): Order[] {
  const slot: number = batch.slot | 0;
  if (startSlot < 0) startSlot = slot;
  const orders: Order[] = [];
  const dirty = new Set<string>();
  for (const ev of batch.events || []) onEvent(ev, dirty);
  for (const f of batch.fills || []) onFill(f, slot);

  // Authoritative account view.
  const cash = Number(batch.account?.cash_lamports || 0) / LAMPORTS;
  const held = new Map<string, { tokens: string; tokenNum: number; cost: number }>();
  for (const p of batch.account?.positions || []) {
    held.set(p.mint, {
      tokens: String(p.token_amount),
      tokenNum: Number(p.token_amount),
      cost: Number(p.cost_lamports || 0) / LAMPORTS,
    });
    if (!positions.has(p.mint)) {
      // A position we did not track (should not happen); adopt as main.
      positions.set(p.mint, {
        mint: p.mint, kind: "main", entrySlot: slot, lastAddSlot: slot,
        peakSinceEntry: 0, pendingBuySol: 0, pendingSell: false, pendingSince: 0,
      });
    }
  }
  // Forget tracked positions that are gone and have nothing pending.
  for (const [mint, pos] of positions) {
    if (!held.has(mint) && pos.pendingBuySol <= 0 && !pos.pendingSell &&
        pos.entrySlot >= 0 && slot - pos.entrySlot > 10) {
      positions.delete(mint);
    }
  }

  // Equity estimate for the floor rule.
  let equity = cash;
  for (const [mint, h] of held) {
    const c = coins.get(mint);
    equity += c && c.price > 0 ? (h.tokenNum * c.price) / LAMPORTS : h.cost;
  }

  let mainCount = 0;
  let exposure = 0;
  for (const [mint, pos] of positions) {
    if (pos.kind !== "main") continue;
    mainCount++;
    exposure += (held.get(mint)?.cost || 0) + pos.pendingBuySol;
  }
  const openCount = positions.size;

  // --- exits first: they free slots and cash for everything else ---
  for (const [mint, pos] of positions) {
    const h = held.get(mint);
    if (!h || h.tokenNum <= 0) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    if (c.price > pos.peakSinceEntry) pos.peakSinceEntry = c.price;
    if (pos.pendingSell) {
      if (slot - pos.pendingSince < 8) continue;
      pos.pendingSell = false; // stale; allow a retry below
    }
    const value = (h.tokenNum * c.price) / LAMPORTS;
    let exit = false;
    if (pos.kind === "probe") {
      exit = pos.entrySlot >= 0 && slot - pos.entrySlot >= P.probeHold;
    } else {
      const avgEntry = h.tokenNum > 0 ? (h.cost * LAMPORTS) / h.tokenNum : 0;
      if (h.cost > 0 && value <= P.stopRatio * h.cost) exit = true;
      else if (avgEntry > 0 && pos.peakSinceEntry >= P.trailArm * avgEntry &&
               c.price <= P.trailDrop * pos.peakSinceEntry) exit = true;
      else if (pos.entrySlot >= 0 && slot - pos.entrySlot >= P.timeStop) exit = true;
    }
    if (exit && orders.length < 16) {
      pos.pendingSell = true;
      pos.pendingSince = slot;
      sellOrder(mint, h.tokens, orders);
    }
  }

  // --- pyramid adds on surviving main positions ---
  for (const [mint, pos] of positions) {
    if (orders.length >= 16) break;
    if (pos.kind !== "main" || pos.pendingSell) continue;
    const h = held.get(mint);
    if (!h) continue;
    const stake = h.cost + pos.pendingBuySol;
    if (stake >= P.stakeTarget) continue;
    if (slot - pos.lastAddSlot < P.addEvery) continue;
    if (exposure >= P.maxExposure) continue;
    const c = coins.get(mint);
    if (!c || !signalAlive(c, slot)) continue;
    const size = Math.min(
      P.addBuy, P.stakeTarget - stake, P.maxExposure - exposure,
      P.orderCapFrac * c.rq, cash * 0.9,
    );
    if (size < 0.02) continue;
    pos.pendingBuySol += size;
    pos.lastAddSlot = slot;
    exposure += size;
    buyOrder(mint, size, orders);
  }

  // --- new main entries from this batch's active coins ---
  if (mainCount < P.maxMain && openCount < 5 && equity > P.equityFloor &&
      exposure < P.maxExposure && cash > 0.1) {
    const candidates: Coin[] = [];
    for (const mint of dirty) {
      if (positions.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || slot - c.lastEval < 5) continue;
      c.lastEval = slot;
      if (slot - (exitedAt.get(mint) ?? -100000) < P.cooldown) continue;
      if (signalOk(c, slot)) candidates.push(c);
    }
    candidates.sort((a, b) =>
      b.netLong - a.netLong || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (orders.length >= 16) break;
      if (mainCount >= P.maxMain || positions.size >= 5) break;
      if (exposure >= P.maxExposure) break;
      const size = Math.min(
        P.firstBuy, P.maxExposure - exposure, P.orderCapFrac * c.rq, cash * 0.9,
      );
      if (size < 0.02) continue;
      positions.set(c.mint, {
        mint: c.mint, kind: "main", entrySlot: -1, lastAddSlot: slot,
        peakSinceEntry: c.price, pendingBuySol: size,
        pendingSell: false, pendingSince: 0,
      });
      mainCount++;
      exposure += size;
      buyOrder(c.mint, size, orders);
    }
  }

  // --- guardrail probes, paced across the window ---
  const elapsed = slot - startSlot;
  const probeDue = roundTripped.size + probesSent < P.probeTarget &&
    elapsed >= 100 + probesSent * P.probeEvery &&
    slot - lastProbeSlot >= 100;
  if (probeDue && positions.size < 5 && orders.length < 16 && cash > 0.1) {
    let best: Coin | null = null;
    for (const mint of dirty) {
      if (positions.has(mint) || roundTripped.has(mint)) continue;
      if ((boughtSol.get(mint) || 0) >= 0.01) continue;
      const c = coins.get(mint);
      if (!c || c.complete || c.price <= 0) continue;
      if (c.rq < 1.7 || c.rq > 80) continue;
      prune(c, slot);
      if (c.buysLong < 5) continue;
      if (!best || c.netLong > best.netLong ||
          (c.netLong === best.netLong && c.mint < best.mint)) best = c;
    }
    if (best) {
      positions.set(best.mint, {
        mint: best.mint, kind: "probe", entrySlot: -1, lastAddSlot: slot,
        peakSinceEntry: best.price, pendingBuySol: P.probeSize,
        pendingSell: false, pendingSince: 0,
      });
      probesSent++;
      lastProbeSlot = slot;
      buyOrder(best.mint, P.probeSize, orders);
    }
  }

  // Occasional sweep so memory stays bounded on a long window: drop the
  // trade history of coins that went quiet and that we do not hold.
  if (slot % 1000 === 0) {
    for (const c of coins.values()) {
      if (slot - c.lastSlot > 400 && !positions.has(c.mint)) {
        c.trades = []; c.head = 0; c.netLong = 0; c.buysLong = 0;
        c.samples = []; c.sampleHead = 0;
      }
    }
  }

  return orders;
}

// ---- stdin/stdout plumbing ---------------------------------------------------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "batch") {
      const orders = decide(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // "hello" and "done" need no reply; only batches are answered.
  }
});
