// stocks-race-24h-20261202-0400 bot: selective breakout core plus pacing scalps.
// Protocol: agent-fun/bars-replay/v1, one JSON line per batch on stdin/stdout.
// Deterministic: no clock, no randomness, no files, no network.
import { createInterface } from 'node:readline';

interface SymState {
  hist: number[];
  ema12: number;
  ema20: number;
  ema30: number;
  ema60: number;
  entry: number;
  peak: number;
  paceEntry: number;
}

interface Pos {
  qty: bigint;
  cost: bigint;
}

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const PACE_SYMS = ['NVDAX', 'TSLAX', 'QQQX'];
const CORE_SIZE = 300_000_000n; // 300 USDC in quote units
const PACE_SIZE = 100_000_000n; // 100 USDC
const LOOK = 120;
const BUF = 0.001;
const TP = 0.02;
const SL = 0.012;
const TRAIL = 0.01;
const TSTOP = 360;
const SPIKE = 0.013;
const PACE_TARGET = 26;
const TOTAL_BARS = 1440;
const MAX_SLIP = 300;

const states = new Map<string, SymState>();
const priceScale = new Map<string, number>();
const positions = new Map<string, Pos>();
let cash = 0n;
let equity = 0n;
let fills = 0;
let nextId = 1;

function stateFor(sym: string): SymState {
  let s = states.get(sym);
  if (!s) {
    s = { hist: [], ema12: 0, ema20: 0, ema30: 0, ema60: 0, entry: -1, peak: 0, paceEntry: -1 };
    states.set(sym, s);
  }
  return s;
}

function ema(prev: number, v: number, n: number, first: boolean): number {
  if (first) return v;
  const k = 2 / (n + 1);
  return v * k + prev * (1 - k);
}

function usdc(units: bigint): number {
  return Number(units) / 1e6;
}

function posValue(sym: string): number {
  const p = positions.get(sym);
  const s = states.get(sym);
  if (!p || p.qty === 0n || !s || s.hist.length === 0) return 0;
  const tokens = Number(p.qty) / 1e8;
  return tokens * s.hist[s.hist.length - 1];
}

function avgCost(sym: string): number {
  const p = positions.get(sym);
  if (!p || p.qty === 0n) return 0;
  return usdc(p.cost) / (Number(p.qty) / 1e8);
}

function decide(seq: number): unknown[] {
  const orders: unknown[] = [];
  const cashUsdc = usdc(cash);
  const equityUsdc = usdc(equity);

  for (const sym of SYMS) {
    const s = stateFor(sym);
    if (s.hist.length === 0) continue;
    const px = s.hist[s.hist.length - 1];
    const p = positions.get(sym);
    const held = p !== undefined && p.qty > 0n;

    if (held && s.paceEntry < 0) {
      if (px > s.peak) s.peak = px;
      const avg = avgCost(sym);
      const ret = avg > 0 ? px / avg - 1 : 0;
      const exit =
        ret >= TP ||
        ret <= -SL ||
        (s.peak > 0 && px <= s.peak * (1 - TRAIL)) ||
        (s.entry >= 0 && seq - s.entry >= TSTOP);
      if (exit) {
        orders.push({
          side: 'sell',
          client_id: `o${nextId++}`,
          symbol: sym,
          qty: p.qty.toString(),
          max_slippage_bps: MAX_SLIP,
        });
        s.entry = -1;
        s.peak = 0;
        continue;
      }
    }

    if (!held && s.paceEntry < 0 && s.hist.length > LOOK) {
      let hi = 0;
      for (let j = s.hist.length - 1 - LOOK; j < s.hist.length - 1; j++) {
        if (s.hist[j] > hi) hi = s.hist[j];
      }
      const spike = s.hist.length > 5 && px / s.hist[s.hist.length - 6] - 1 > SPIKE;
      const room = equityUsdc * 0.5 - posValue(sym);
      if (
        px > hi * (1 + BUF) &&
        s.ema20 > s.ema60 &&
        s.ema12 > s.ema30 &&
        !spike &&
        cashUsdc >= 300 &&
        room >= 300
      ) {
        orders.push({
          side: 'buy',
          client_id: `o${nextId++}`,
          symbol: sym,
          notional_quote_units: CORE_SIZE.toString(),
          max_slippage_bps: MAX_SLIP,
        });
        s.entry = seq;
        s.peak = px;
      }
    }
  }

  // Pacing scalps: keep the filled-trade count on pace for the guardrail bar.
  for (const sym of PACE_SYMS) {
    const s = stateFor(sym);
    if (s.paceEntry < 0) continue;
    const p = positions.get(sym);
    if (!p || p.qty === 0n) {
      s.paceEntry = -1;
      continue;
    }
    const px = s.hist[s.hist.length - 1];
    const avg = avgCost(sym);
    const ret = avg > 0 ? px / avg - 1 : 0;
    if (ret >= 0.006 || ret <= -0.005 || seq - s.paceEntry >= 60) {
      orders.push({
        side: 'sell',
        client_id: `o${nextId++}`,
        symbol: sym,
        qty: p.qty.toString(),
        max_slippage_bps: MAX_SLIP,
      });
      s.paceEntry = -1;
    }
  }

  const target = Math.floor(((seq + 1) / TOTAL_BARS) * PACE_TARGET);
  const paceActive = PACE_SYMS.some((sym) => stateFor(sym).paceEntry >= 0);
  if (fills < target && !paceActive && seq >= 60 && cashUsdc >= 100) {
    let best = '';
    let bestRet = 0.002;
    for (const sym of PACE_SYMS) {
      const s = stateFor(sym);
      const p = positions.get(sym);
      if (p && p.qty > 0n) continue;
      if (s.hist.length <= 60) continue;
      const r = s.hist[s.hist.length - 1] / s.hist[s.hist.length - 61] - 1;
      if (r > bestRet) {
        bestRet = r;
        best = sym;
      }
    }
    if (best !== '') {
      orders.push({
        side: 'buy',
        client_id: `o${nextId++}`,
        symbol: best,
        notional_quote_units: PACE_SIZE.toString(),
        max_slippage_bps: MAX_SLIP,
      });
      stateFor(best).paceEntry = seq;
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    const syms = msg.symbols as Array<Record<string, unknown>>;
    for (const s of syms) {
      priceScale.set(String(s.symbol), Number(s.price_scale));
      stateFor(String(s.symbol));
    }
    const cap = msg.capital as Record<string, unknown>;
    cash = BigInt(String(cap.quote_units));
    equity = cash;
    return;
  }
  if (msg.type === 'done') {
    rl.close();
    return;
  }
  if (msg.type !== 'batch') return;

  const bars = msg.bars as Array<Record<string, unknown>>;
  for (const b of bars) {
    const sym = String(b.symbol);
    const s = stateFor(sym);
    const scale = priceScale.get(sym) ?? 7;
    const px = Number(BigInt(String(b.c))) / 10 ** scale;
    const first = s.hist.length === 0;
    s.hist.push(px);
    s.ema12 = ema(s.ema12, px, 12, first);
    s.ema20 = ema(s.ema20, px, 20, first);
    s.ema30 = ema(s.ema30, px, 30, first);
    s.ema60 = ema(s.ema60, px, 60, first);
  }

  const acct = msg.account as Record<string, unknown>;
  cash = BigInt(String(acct.cash_quote_units));
  equity = BigInt(String(acct.equity_quote_units));
  positions.clear();
  const poss = acct.positions as Array<Record<string, unknown>>;
  for (const p of poss) {
    positions.set(String(p.symbol), {
      qty: BigInt(String(p.qty)),
      cost: BigInt(String(p.cost_quote_units)),
    });
  }

  const fillList = msg.fills as Array<Record<string, unknown>>;
  for (const f of fillList) {
    if (f.status === 'filled') fills++;
  }

  const seq = Number(msg.seq);
  const orders = decide(seq);
  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
});
