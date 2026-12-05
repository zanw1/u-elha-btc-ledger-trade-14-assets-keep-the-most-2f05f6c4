// BTC Ledger bot: deep-dip leg + confirmed multi-asset basket ride (v4).
//
// How it decides (see STRATEGY.md for the full write-up):
//   - DIP leg: an asset that has fallen 3% below its trailing 32-step high,
//     is not in a clear downtrend (48-step return >= -2%) and did not crash
//     in the last 4 steps (>= -1%) is bought at 50% of total holdings (75%
//     for RAY: the universe's dip asset — highest 15-minute volatility,
//     deepest chop swings, and the asset the practice-window oracle used
//     for 44 of its 48 switches). It is sold on +4% take-profit, -1.5%
//     stop-loss or a 3% trailing stop, and cannot be re-entered for 48
//     steps after an exit.
//   - BASKET ride: when an asset's 8-step return exceeds +1.8% it is armed;
//     once at least two assets are armed within 4 steps, each is bought and
//     held to the end on a 1.5% stop-loss / 5% trailing stop only (no
//     take-profit, no trend-flip exit). Sizing is a dynamic split: the
//     remaining balance headroom is shared evenly over the assets that can
//     still buy a basket leg, capped at 33% a leg — so with an empty book
//     the ride is 33/33/33 (99% invested), and with a dip leg held the
//     legs share what is left instead of one leg crowding the next out.
//     A leg whose even share would fall below the rules' 20% minimum buy
//     takes all the headroom instead.
//   - Risk: total exposure is capped at 100%; an 8% equity drawdown from the
//     running peak liquidates everything and pauses new entries for 24 steps;
//     no new buys in the last 4 steps of the 288-step window.
//
// Exactness: the bot keeps a shadow ledger in BigInt integer arithmetic that
// reproduces the replay engine exactly (same floors, same 0.3% fee, fills at
// the next candle's open). It starts exact (1 BTC, no positions) and every
// fill is computed from exact state, so the ledger never drifts; a buy is
// only issued when the ledger proves the BTC balance covers it, so the
// replay never rejects one. No randomness, no network, no clock: the same
// candles always give the same decisions.

const STEP_MS = 15 * 60_000;
const TOTAL_STEPS = 288; // RULES.txt: the window is 288 fifteen-minute steps
const PBTC = 10n ** 12n; // pBTC per BTC; also 10^-12 units per whole unit
const AFTER_FEE_NUM = 9970n;
const AFTER_FEE_DEN = 10000n;
const DUST_PBTC = 1_000_000n; // a position worth less than this is treated as flat

// ---- strategy parameters (tuned on the practice window; flat plateau) ----
const K = 32; // trailing-high window, steps
const DIP = 0.03; // dip below trailing high that opens a dip leg
const TAKE = 0.04; // dip-leg take-profit
const SL_DIP = 0.015; // dip-leg stop-loss
const SL_TREND = 0.015; // basket stop-loss (1.5%: a 1% stop is wicked out by
// 15-minute noise on a ride meant to be held to the end; 1.2-2.5% all score
// the same on the practice window, so this is not a knife-edge value)
const TS_DIP = 0.03; // dip-leg trailing stop
const TS_TREND = 0.05; // basket trailing stop
const W = 8; // trend lookback, steps
const T = 0.018; // trend trigger (8-step return)
const TREND_PCT_HI = 33; // basket buy cap, % of total holdings: the
// dynamic split (below) shares the balance headroom evenly over the legs
// that can still buy, so with an empty book the ride is 33/33/33 = 99%
// invested, and with a dip leg held the legs split what is left.
const TREND_MIN_PCT = 20; // smallest basket buy, % of holdings (rules: pct >= 20)
const DIP_PCT = 50; // dip-leg buy size, % of total holdings
const DIP_PCT_RAY = 75; // RAY dip-leg size: RAY is the universe's dip
// asset (highest 15-minute volatility, deepest chop swings, 44/48 of the
// practice oracle's switches). Practice-window evidence, all seven
// windows: sizing RAY dips at 75% lifts the full score 1.0780 -> 1.0930
// and improves every window (mirror 0.9931 -> 0.9964); the other assets
// stay at 50%, so a non-RAY dip never costs more than v3 did.
const LS = 48; // slow-trend lookback, steps
const DIP_ZMIN = -0.02; // dip slow-trend filter
const DIP_VEL = -0.01; // dip velocity filter (4-step return)
const CONFIRM_WIN = 4; // basket confirmation window, steps
const COOLDOWN = 2; // short post-exit cooldown, steps
const DIP_COOL = 48; // dip re-entry cooldown, steps
const CAP = 1.0; // total exposure cap (fraction of holdings)
const BRAKE = 0.08; // equity drawdown brake
const PAUSE = 24; // pause after a brake, steps
const NO_BUY_TAIL = 4; // no new buys in the last N steps
const WARMUP = Math.max(K, W, LS) + 1; // 49 steps of history before trading

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];
type Mode = 'dip' | 'trend' | null;

const afterFee = (x: bigint): bigint => (x * AFTER_FEE_NUM) / AFTER_FEE_DEN;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface AssetState {
  logCloses: number[]; // log close by step index (sparse if a candle is missing)
  qty: bigint; // position quantity, 10^-12 units
  latestClose: bigint; // latest close price, pBTC
  hasClose: boolean;
  entryLc: number; // log close at entry
  peakLc: number; // peak log close since entry
  mode: Mode;
  coolUntil: number; // step index
  dipCoolUntil: number; // step index
  armedStep: number; // basket trigger step (-1e9 = none)
  trendTrigStep: number; // last step the trend trigger fired
  pendingBuy: { spend: bigint; t: number } | null;
  pendingSell: { qty: bigint; t: number } | null;
}

function newAssetState(): AssetState {
  return {
    logCloses: [],
    qty: 0n,
    latestClose: 0n,
    hasClose: false,
    entryLc: 0,
    peakLc: 0,
    mode: null,
    coolUntil: -1,
    dipCoolUntil: -1,
    armedStep: -1e9,
    trendTrigStep: -1e9,
    pendingBuy: null,
    pendingSell: null,
  };
}

const states = new Map<Asset, AssetState>();
for (const a of ASSETS) states.set(a, newAssetState());

let btc = PBTC; // estimated BTC balance, pBTC (starts exact: 1 BTC, no positions)
let eqPeak = PBTC; // running peak of estimated total holdings
let pausedUntil = -1; // step index
let t0: number | null = null; // close time of the first line seen

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const s = states.get(a)!;
    if (s.qty > 0n && s.hasClose) e += value(s.qty, s.latestClose);
  }
  return e;
}

/** Fraction of total holdings currently in positions. */
function exposure(): number {
  const e = equity();
  if (e <= 0n) return 1;
  let pos = 0n;
  for (const a of ASSETS) {
    const s = states.get(a)!;
    if (s.qty > 0n && s.hasClose) pos += value(s.qty, s.latestClose);
  }
  return Number(pos) / Number(e);
}

/** Log close at the latest available step at or before `step`, or NaN. */
function closeAt(s: AssetState, step: number): number {
  for (let i = step; i >= 0; i--) {
    const v = s.logCloses[i];
    if (v !== undefined) return v;
  }
  return NaN;
}

/** Highest log close over the available steps in [step - K + 1, step]. */
function trailHigh(s: AssetState, step: number): number {
  let hi = -Infinity;
  for (let i = Math.max(0, step - K + 1); i <= step; i++) {
    const v = s.logCloses[i];
    if (v !== undefined && v > hi) hi = v;
  }
  return hi;
}

function countArmed(step: number): number {
  let n = 0;
  for (const a of ASSETS) if (step - states.get(a)!.armedStep <= CONFIRM_WIN) n++;
  return n;
}

function countTrend(step: number): number {
  let n = 0;
  for (const a of ASSETS) if (step - states.get(a)!.trendTrigStep <= CONFIRM_WIN) n++;
  return n;
}

function afterSell(s: AssetState, step: number): void {
  const wasDip = s.mode === 'dip';
  s.coolUntil = step + COOLDOWN;
  if (wasDip) s.dipCoolUntil = step + DIP_COOL;
  s.armedStep = -1e9;
  s.entryLc = 0;
  s.peakLc = 0;
  s.mode = null;
}

const HOLD = { action: 'hold' } as const;

/**
 * The decision for one candle line. Prices are BigInt pBTC; signals use log
 * closes (floats, deterministic: same candles give the same decisions).
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !(ASSETS as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as Asset;
  const s = states.get(a)!;
  const o = BigInt(open);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;
  if (t0 === null) t0 = t as number;
  const step = Math.floor(((t as number) - t0) / STEP_MS);
  if (step < 0) return HOLD;

  // --- settle this asset's pending orders: they filled at this line's open
  // when this is the very next step, and were rejected when the gap is larger.
  if (s.pendingBuy !== null) {
    const pb = s.pendingBuy;
    s.pendingBuy = null;
    if ((t as number) === pb.t + STEP_MS) {
      const q = (afterFee(pb.spend) * PBTC) / o;
      if (q > 0n) {
        btc -= pb.spend;
        s.qty += q;
      }
    }
  }
  if (s.pendingSell !== null) {
    const ps = s.pendingSell;
    s.pendingSell = null;
    if ((t as number) === ps.t + STEP_MS) {
      const gross = value(ps.qty, o);
      btc += afterFee(gross);
      s.qty -= ps.qty;
      if (s.hasClose && value(s.qty, s.latestClose) < DUST_PBTC) s.qty = 0n;
    }
  }

  // --- record the candle
  const lc = Math.log(Number(k));
  s.logCloses[step] = lc;
  s.latestClose = k;
  s.hasClose = true;

  const held = s.qty > 0n && value(s.qty, k) >= DUST_PBTC;
  if (held && lc > s.peakLc) s.peakLc = lc;

  // --- signals
  if (step < WARMUP) return HOLD;
  const lcW = closeAt(s, step - W);
  const lcSlow = closeAt(s, step - LS);
  const lc4 = closeAt(s, step - 4);
  if (!Number.isFinite(lcW) || !Number.isFinite(lcSlow) || !Number.isFinite(lc4)) return HOLD;
  const rTrend = lc - lcW;
  const rSlow = lc - lcSlow;
  const vel = lc - lc4;
  const hi = trailHigh(s, step);
  if (rTrend > T) s.trendTrigStep = step;

  // --- equity drawdown brake
  const eq = equity();
  if (eq > eqPeak) eqPeak = eq;
  if (eq < (eqPeak * BigInt(Math.round((1 - BRAKE) * 1e6))) / 1000000n) {
    if (held) {
      const q = sellQty(s, eq);
      if (q > 0n) {
        s.pendingSell = { qty: q, t: t as number };
        afterSell(s, step);
        return { action: 'sell', pct: 100 };
      }
      afterSell(s, step);
      return HOLD;
    }
    pausedUntil = step + PAUSE;
    return HOLD;
  }

  if (held) {
    // A confirmed multi-asset move upgrades a dip leg to a basket ride.
    if (s.mode === 'dip' && countTrend(step) >= 2) s.mode = 'trend';
    const sl = s.mode === 'trend' ? SL_TREND : SL_DIP;
    const ts = s.mode === 'trend' ? TS_TREND : TS_DIP;
    const stopHit = lc < s.entryLc + Math.log(1 - sl);
    const trailHit = ts < 1 && lc < s.peakLc + Math.log(1 - ts);
    const takeHit = s.mode === 'dip' && lc > s.entryLc + Math.log(1 + TAKE);
    if (stopHit || trailHit || takeHit) {
      const q = sellQty(s, eq);
      if (q > 0n) {
        s.pendingSell = { qty: q, t: t as number };
        afterSell(s, step);
        return { action: 'sell', pct: 100 };
      }
      afterSell(s, step);
    }
    return HOLD;
  }

  if (step < pausedUntil) return HOLD;
  if (step >= TOTAL_STEPS - NO_BUY_TAIL) return HOLD;

  // --- basket ride: arm on the trigger, buy once >=2 assets are armed.
  if (rTrend > T) s.armedStep = step;
  if (step - s.armedStep <= CONFIRM_WIN && countArmed(step) >= 2) {
    if (step < s.coolUntil) return HOLD;
    // Dynamic split: share the remaining balance headroom evenly over the
    // assets that can still buy a basket leg (no position and no buy
    // already waiting to fill — a pending buy's quantity is still zero
    // until the next open, so it must count as taken). A leg whose even
    // share would fall below the rules' 20% minimum buy takes all the
    // headroom instead, up to the 33% cap. The practice window is the
    // evidence: a fixed 25% third leaves 25% of the book in idle BTC on a
    // window that starts mid-trend, and a fixed 33% third crowds the next
    // leg out once a 75% dip leg is held; the split fits either book.
    const headroom = eq > 0n ? Number((btcAvailable() * 100n) / eq) : 0;
    let nFree = 0;
    for (const x of ASSETS) {
      const sx = states.get(x)!;
      if (sx.qty === 0n && sx.pendingBuy === null) nFree++;
    }
    if (nFree === 0) return HOLD;
    const split = Math.floor(headroom / nFree);
    const pct =
      split >= TREND_MIN_PCT
        ? Math.min(TREND_PCT_HI, split)
        : Math.min(TREND_PCT_HI, headroom);
    if (pct >= TREND_MIN_PCT && exposure() + pct / 100 <= CAP + 1e-9) {
      const spend = (eq * BigInt(pct)) / 100n;
      if (spend > 0n && spend <= btcAvailable()) {
        s.pendingBuy = { spend, t: t as number };
        s.entryLc = lc;
        s.peakLc = lc;
        s.mode = 'trend';
        return { action: 'buy', pct };
      }
    }
    return HOLD;
  }

  // --- dip leg: deep dip, no downtrend, no crash velocity, cooldowns clear.
  if (step < s.coolUntil || step < s.dipCoolUntil) return HOLD;
  if (lc <= hi + Math.log(1 - DIP) && rSlow >= DIP_ZMIN && vel >= DIP_VEL) {
    const pctDip = a === 'RAY' ? DIP_PCT_RAY : DIP_PCT;
    if (exposure() + pctDip / 100 <= CAP + 1e-9) {
      const spend = (eq * BigInt(pctDip)) / 100n;
      if (spend > 0n && spend <= btcAvailable()) {
        s.pendingBuy = { spend, t: t as number };
        s.entryLc = lc;
        s.peakLc = lc;
        s.mode = 'dip';
        return { action: 'buy', pct: pctDip };
      }
    }
  }
  return HOLD;
}

/** BTC the replay will let a new buy spend: balance less waiting buy spends. */
function btcAvailable(): bigint {
  let waiting = 0n;
  for (const a of ASSETS) {
    const pb = states.get(a)!.pendingBuy;
    if (pb !== null) waiting += pb.spend;
  }
  return btc - waiting;
}

/** Quantity a sell-100 would move: the whole position (engine caps at it). */
function sellQty(s: AssetState, eq: bigint): bigint {
  if (!s.hasClose) return 0n;
  const q = (eq * PBTC) / s.latestClose;
  return q >= s.qty ? s.qty : q;
}

/** Lines of stdin, split on "\n" alone; every line is answered in lockstep. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
