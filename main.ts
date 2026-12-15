// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2), single file, zero dependencies.
// Strategy idea, in plain terms: most fresh pump.fun curves die within minutes.
// The dev data says organic demand (many distinct buyers, buy flow dwarfing sell
// flow, creator not self-buying) while the real SOL reserve is still well below
// the ~85 SOL completion point is the least-bad entry pattern, and that exits
// must be fast: take-profit, stop-loss, a tight trailing stop, flow reversal,
// staleness, or a hard time stop. Fees are ~1.25% per side plus a tx fee per
// order, so entries clear a high bar; small filler entries only appear if the
// pace toward the 20-coin round-trip guardrail falls behind.
// Deterministic: no clock, no randomness, no environment input to decisions.

import * as fs from 'node:fs';
import * as path from 'node:path';

// ---- tunable parameters (variant selection lives here) ----
// Variant B, chosen after backtesting variant A (loose flow chase, long holds:
// -5.79 SOL over the four 6h dev windows) and studying the dev set: coins whose
// creator self-bought >=0.5 SOL dumped far more often than organic ones, most
// curves peak within minutes then collapse (median price 10 min after first
// reaching 10 SOL real reserve was ~0.56x), and any real sell flow at entry was
// a bad sign. So: strict organic-flow entry, one shot per coin, fast exits.
const P = {
  minRealSol: 6.0, // real reserve floor: below this the 1%-of-reserve cap is too small
  maxRealSol: 45.0, // stay away from near-completion curves
  maxAgeSec: 900, // only young curves
  minBuyers: 14, // distinct buyers in the recent window
  minBuyFlowSol: 2.5, // buy SOL in the recent window
  flowRatio: 5.0, // buy flow must be at least this multiple of sell flow
  maxSellFlowSol: 0.25, // almost no selling yet
  maxTopShare: 0.35, // one wallet dominating flow is a dump risk
  maxCreatorBuySol: 0.15, // creator self-buy is a dump signal in the dev data
  sizeSol: 0.3, // target order size, still capped by 1% of real reserve
  takeProfit: 0.18, // exit at +18% vs cost
  stopLoss: -0.1, // exit at -10% vs cost
  trailArm: 0.08, // trailing stop arms at +8%
  trailGiveBack: 0.05, // ...and exits after giving back 5 points from the peak ratio
  maxHoldSec: 480, // hard time stop: these curves live for minutes
  staleSec: 90, // no trades for this long while held: leave
  buySlippageBps: 700,
  sellSlippageBps: 2500,
  relaxTargetCoins: 27, // guardrail is 20 round trips; pace entries to clear it with margin
};

const LAMPORTS = 1_000_000_000;
const FEE_RATE = 0.0125; // protocol 95bps + creator 30bps, per side

interface CurveInfo {
  mint: string;
  createdAt: number | null; // block_time seconds
  creator: string | null;
  creatorSold: boolean;
  creatorBuySol: number;
  vq: number; // virtual quote reserves, lamports (float is fine at these magnitudes)
  vt: number; // virtual token reserves
  realSol: number;
  complete: boolean;
  lastTradeAt: number;
  trades: { t: number; buy: number; sell: number; user: string }[]; // recent, SOL units
  firstPrice: number;
}

interface HeldInfo {
  entryAt: number;
  peakRatio: number;
  adds: number;
}

const curves = new Map<string, CurveInfo>();
const held = new Map<string, HeldInfo>();
const pending = new Map<string, { mint: string; side: string }>();
const boughtMints = new Set<string>();
let cashLamports = 10 * LAMPORTS;
let positions = new Map<string, { tokens: number; cost: number }>();
let caps = { maxOpen: 5, maxOrderBps: 100, maxOrders: 16 };
let txFeeLamports = 105_000;
let firstBatchAt: number | null = null;
let orderSeq = 0;
let summaryWritten = false;

function price(c: CurveInfo): number {
  return c.vt > 0 ? c.vq / c.vt : 0; // lamports per token unit
}

function getCurve(mint: string): CurveInfo {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdAt: null, creator: null, creatorSold: false, creatorBuySol: 0,
      vq: 0, vt: 0, realSol: 0, complete: false, lastTradeAt: 0,
      trades: [], firstPrice: 0,
    };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: any): void {
  const t = typeof e.block_time === 'number' ? e.block_time : 0;
  if (e.event === 'CreateEvent') {
    const c = getCurve(e.mint);
    c.createdAt = t;
    c.creator = e.creator ?? e.user ?? null;
    c.vq = Number(e.virtual_quote_reserves);
    c.vt = Number(e.virtual_token_reserves);
    c.realSol = 0;
    c.lastTradeAt = t;
    c.firstPrice = price(c);
  } else if (e.event === 'TradeEvent') {
    const c = getCurve(e.mint);
    c.vq = Number(e.virtual_quote_reserves);
    c.vt = Number(e.virtual_token_reserves);
    c.realSol = Number(e.real_quote_reserves) / LAMPORTS;
    c.lastTradeAt = t;
    if (c.firstPrice === 0) c.firstPrice = price(c);
    const sol = Number(e.quote_amount ?? e.sol_amount) / LAMPORTS;
    if (e.is_buy) {
      c.trades.push({ t, buy: sol, sell: 0, user: e.user });
      if (c.creator && e.user === c.creator) c.creatorBuySol += sol;
    }
    else {
      c.trades.push({ t, buy: 0, sell: sol, user: e.user });
      if (c.creator && e.user === c.creator) c.creatorSold = true;
    }
    // keep only the last 5 minutes of flow
    while (c.trades.length > 0 && c.trades[0].t < t - 300) c.trades.shift();
    if (c.trades.length > 4000) c.trades.splice(0, c.trades.length - 4000);
  } else if (e.event === 'CompleteEvent') {
    getCurve(e.mint).complete = true;
  }
}

function flowStats(c: CurveInfo, now: number, windowSec: number) {
  let buy = 0, sell = 0, buys = 0, sells = 0;
  const buyers = new Set<string>();
  const perUser = new Map<string, number>();
  for (const tr of c.trades) {
    if (tr.t < now - windowSec) continue;
    buy += tr.buy; sell += tr.sell;
    if (tr.buy > 0) {
      buys++;
      buyers.add(tr.user);
      perUser.set(tr.user, (perUser.get(tr.user) ?? 0) + tr.buy);
    } else sells++;
  }
  let topShare = 0;
  if (buy > 0) for (const v of perUser.values()) topShare = Math.max(topShare, v / buy);
  return { buy, sell, buys, sells, buyers: buyers.size, topShare };
}

function estSellValueSol(c: CurveInfo, tokens: number): number {
  if (tokens <= 0 || c.vt <= 0) return 0;
  const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens); // constant-product proceeds
  return (gross * (1 - FEE_RATE)) / LAMPORTS;
}

function decide(batch: any): any[] {
  const orders: any[] = [];
  const events: any[] = Array.isArray(batch.events) ? batch.events : [];
  let now = 0;
  for (const e of events) if (typeof e.block_time === 'number' && e.block_time > now) now = e.block_time;
  if (now === 0) now = firstBatchAt ?? 0;
  if (firstBatchAt === null && now > 0) firstBatchAt = now;

  for (const f of batch.fills ?? []) pending.delete(f.client_id);
  if (batch.account) {
    cashLamports = Number(batch.account.cash_lamports);
    positions = new Map();
    for (const p of batch.account.positions ?? []) {
      if (Number(p.token_amount) > 0) {
        positions.set(p.mint, { tokens: Number(p.token_amount), cost: Number(p.cost_lamports) / LAMPORTS });
      }
    }
  }
  for (const m of batch.marks ?? []) {
    const c = getCurve(m.mint);
    c.vq = Number(m.virtual_quote_reserves);
    c.vt = Number(m.virtual_token_reserves);
    c.realSol = Number(m.real_quote_reserves) / LAMPORTS;
  }
  const touched = new Set<string>();
  for (const e of events) { applyEvent(e); touched.add(e.mint); }

  const pendingMints = new Set<string>();
  for (const p of pending.values()) pendingMints.add(p.mint);
  const committed = new Set<string>([...positions.keys()]);
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (!c || c.complete || pendingMints.has(mint)) continue;
    let h = held.get(mint);
    if (!h) { h = { entryAt: now, peakRatio: 1, adds: 0 }; held.set(mint, h); }
    const value = estSellValueSol(c, pos.tokens);
    const ratio = pos.cost > 0 ? value / pos.cost : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const f60 = flowStats(c, now, 60);
    const flowReversal = f60.sell > 0.35 && f60.sell > 2.2 * Math.max(f60.buy, 0.01) && ratio < 1.12;
    const exit =
      ratio - 1 >= P.takeProfit ||
      ratio - 1 <= P.stopLoss ||
      (h.peakRatio - 1 >= P.trailArm && h.peakRatio - ratio >= P.trailGiveBack) ||
      now - h.entryAt >= P.maxHoldSec ||
      (now - c.lastTradeAt >= P.staleSec && ratio < 1.05) ||
      flowReversal;
    if (exit && orders.length < caps.maxOrders) {
      const id = 'o' + ++orderSeq;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: String(Math.floor(pos.tokens)), max_slippage_bps: P.sellSlippageBps });
      pending.set(id, { mint, side: 'sell' });
      pendingMints.add(mint);
    }
  }
  for (const mint of [...held.keys()]) if (!positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);

  // ---- entries ----
  // Pace against the 20-coin round-trip guardrail: strict while on pace, then
  // progressively looser (and smaller) filler entries only if behind pace.
  const elapsed = firstBatchAt !== null ? now - firstBatchAt : 0;
  const paceCoins = Math.min(P.relaxTargetCoins, (elapsed / (4.0 * 3600)) * P.relaxTargetCoins);
  const behind = paceCoins - boughtMints.size;
  const tier = behind > 4 ? 2 : behind > 1.5 ? 1 : 0; // 0 strict, 1 loose, 2 filler
  const relax = tier === 2 ? 0.18 : tier === 1 ? 0.6 : 1;
  const creatorCap = tier === 2 ? 1.0 : tier === 1 ? 0.4 : P.maxCreatorBuySol;
  const ageCap = tier === 2 ? 3600 : P.maxAgeSec;
  const tierSize = tier === 2 ? 0.03 : tier === 1 ? 0.12 : P.sizeSol;
  interface Cand { mint: string; score: number; sizeSol: number }
  const cands: Cand[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c || c.complete || pendingMints.has(mint)) continue;
    if (positions.has(mint) || boughtMints.has(mint)) continue; // one shot per coin
    if (committed.size >= caps.maxOpen) continue;
    if (c.creatorSold || c.creatorBuySol > creatorCap) continue;
    if (c.realSol < P.minRealSol * relax || c.realSol > P.maxRealSol) continue;
    if (c.createdAt !== null && now - c.createdAt > ageCap) continue;
    const f = flowStats(c, now, 150);
    if (f.buyers < Math.max(4, Math.floor(P.minBuyers * relax))) continue;
    if (f.buy < P.minBuyFlowSol * relax) continue;
    if (f.sell > P.maxSellFlowSol / relax) continue;
    if (f.buy < P.flowRatio * relax * Math.max(f.sell, 0.02)) continue;
    if (f.topShare > P.maxTopShare) continue;
    const capSol = (c.realSol * caps.maxOrderBps) / 10000;
    const size = Math.min(tierSize, capSol * 0.98);
    if (size < 0.012) continue; // must stay above the 0.01 SOL round-trip bar
    const ageMin = c.createdAt !== null ? (now - c.createdAt) / 60 : 30;
    const score = (f.buy / Math.max(f.sell, 0.05)) * Math.sqrt(f.buyers) * (f.buy / (c.realSol + 4)) / (1 + ageMin / 25);
    cands.push({ mint, score, sizeSol: size });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCash = cashLamports / LAMPORTS;
  for (const p of pending.values()) freeCash -= txFeeLamports / LAMPORTS;
  for (const cand of cands) {
    if (orders.length >= caps.maxOrders) break;
    if (committed.size >= caps.maxOpen) break;
    if (cand.sizeSol + txFeeLamports / LAMPORTS > freeCash) continue;
    const id = 'o' + ++orderSeq;
    orders.push({
      side: 'buy', client_id: id, mint: cand.mint,
      quote_lamports: String(Math.floor(cand.sizeSol * LAMPORTS)),
      max_slippage_bps: P.buySlippageBps,
    });
    pending.set(id, { mint: cand.mint, side: 'buy' });
    pendingMints.add(cand.mint);
    committed.add(cand.mint);
    freeCash -= cand.sizeSol + txFeeLamports / LAMPORTS;
    boughtMints.add(cand.mint);
    if (!held.has(cand.mint)) held.set(cand.mint, { entryAt: now, peakRatio: 1, adds: 0 });
  }
  return orders;
}

function writeSummary(): void {
  if (summaryWritten) return;
  summaryWritten = true;
  try {
    const outDir = process.env.MAKEFUN_OUTPUT_DIR || path.join(process.cwd(), 'output');
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, 'summary.json');
    fs.writeFileSync(file, JSON.stringify({ coinsBought: boughtMints.size, cashLamports }) + '\n');
    fs.chmodSync(file, 0o644);
  } catch { /* summary is best-effort; never crash the bot for it */ }
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.type === 'hello') {
    if (msg.capital) cashLamports = Number(msg.capital.lamports);
    if (msg.caps) {
      caps = {
        maxOpen: msg.caps.max_open_positions ?? 5,
        maxOrderBps: msg.caps.max_order_bps_of_real_reserve ?? 100,
        maxOrders: msg.caps.max_orders_per_batch ?? 16,
      };
    }
    if (msg.fees) txFeeLamports = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
  } else if (msg.type === 'batch') {
    let orders: any[] = [];
    try { orders = decide(msg); } catch (err) { console.error('decide error', err); orders = []; }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    if (msg.account) cashLamports = Number(msg.account.cash_lamports);
    writeSummary();
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    handleLine(buffer.slice(0, idx));
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buffer.trim()) handleLine(buffer);
  writeSummary();
});
