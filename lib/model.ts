// Token Radar's model: one sealed snapshot in, one ranked board out.
//
// The board ranks protocols that record no token yet. Its implied values are not a guessed
// multiple of TVL: they are read off a curve fitted to the snapshot's own traded protocols.
//
//   log10(mcap) = b0 + b1 * log10(tvl) + b2 * growth + b3 * log10(age_days + 30) + category offset
//
// fitted by least squares on the traded comps that report every input (growth is the 7-day TVL
// change clamped to [-50, +100] and divided by 100). The fit is trimmed once: a comp whose market
// value sits more than 10x from the first-pass curve — an exchange token or a supply artefact
// that no TVL curve can price — is set aside and counted, and the curve is refitted without it.
// A category offset is the category's mean residual on the comps, shrunk toward zero by n / (n + 6)
// and used only when a category has at least 3 comps. Predictions are returned to dollars with a
// smearing factor, the mean of 10^residual over the fitted comps, so the board prices the typical
// protocol rather than the median log.
// leave-one-out on the base curve (exact, from the hat matrix), a blind size split (the whole
// pipeline refitted on the smaller half of the comps and tested on the larger half, and back),
// and the Spearman rank correlation of fitted against actual values on the comps.
//
// Token odds are a second, separate fit: a logistic regression over all 758 protocols of
// "records a token" on log TVL and log age, so each ranked row carries the share of look-alike
// protocols in this snapshot that already trade. Expected value is odds x implied value.
//
// No protocol name is ever special-cased: the same functions score every row, and the farm plan
// of a row is generated from its own record (category, chains, TVL, age), never from a list.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whole words that mark a wrapped or staked product of a token that already trades. */
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;

/** Names that begin with an exchange's name are that exchange's product, not a launch candidate. */
const EXCHANGE_HEAD = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/** Categories that are representations of another asset, not protocols waiting on a launch. */
const PRODUCT_CATEGORIES = new Set(['Canonical Bridge', 'Restaked BTC', 'Stablecoin Wrapper', 'Anchor BTC', 'Decentralized BTC', 'CEX']);

/** Whether a pre-token protocol is one the board may rank (the watchlist is always ranked). */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return false;
  // A bridge that exists only on Bitcoin is a representation of bitcoin, which already trades.
  if (p.chains.length === 1 && p.chains[0] === 'Bitcoin' && (p.category === 'Bridge' || p.category === 'Canonical Bridge')) return false;
  if (VERSIONED.test(p.name) || PRODUCT_WORD.test(p.name) || EXCHANGE_HEAD.test(p.name)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Small deterministic linear algebra: normal equations, inverse, logistic IRLS.
// ---------------------------------------------------------------------------

/** Solve A x = b for a small square system by Gaussian elimination with partial pivoting. */
function solveLinear(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r;
    const tmp = m[col]!; m[col] = m[piv]!; m[piv] = tmp;
    const d = m[col]![col]!;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]! / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) m[r]![c] = m[r]![c]! - f * m[col]![c]!;
    }
  }
  return m.map((row, i) => row[n]! / row[i]!);
}

/** Invert a small square matrix by Gauss-Jordan with partial pivoting. */
function invertMatrix(a: number[][]): number[][] {
  const n = a.length;
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r;
    const tmp = m[col]!; m[col] = m[piv]!; m[piv] = tmp;
    const d = m[col]![col]!;
    for (let c = 0; c < 2 * n; c++) m[col]![c] = m[col]![c]! / d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]!;
      if (f === 0) continue;
      for (let c = 0; c < 2 * n; c++) m[r]![c] = m[r]![c]! - f * m[col]![c]!;
    }
  }
  return m.map((row) => row.slice(n));
}

/** An ordinary least squares fit: coefficients, residuals and hat-matrix diagonals. */
interface OlsFit {
  beta: number[];
  residuals: number[];
  hat: number[];
  xtxInv: number[][];
}

function ols(x: number[][], y: number[]): OlsFit {
  const k = x[0]!.length;
  const xtx: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const xty: number[] = new Array<number>(k).fill(0);
  for (let i = 0; i < x.length; i++) {
    for (let a = 0; a < k; a++) {
      xty[a] = xty[a]! + x[i]![a]! * y[i]!;
      for (let b = 0; b < k; b++) xtx[a]![b] = xtx[a]![b]! + x[i]![a]! * x[i]![b]!;
    }
  }
  const xtxInv = invertMatrix(xtx);
  const beta = xtxInv.map((row) => row.reduce((s, v, j) => s + v * xty[j]!, 0));
  const residuals = x.map((row, i) => y[i]! - row.reduce((s, v, j) => s + v * beta[j]!, 0));
  const hat = x.map((row) => {
    let h = 0;
    for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) h += row[a]! * xtxInv[a]![b]! * row[b]!;
    return h;
  });
  return { beta, residuals, hat, xtxInv };
}

/** The median of a non-empty list. */
function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Spearman's rank correlation between two equal-length series. */
function spearman(a: number[], b: number[]): number {
  const ranks = (v: number[]): number[] => {
    const order = v.map((val, i) => [val, i] as const).sort((x, y) => x[0] - y[0]);
    const r = new Array<number>(v.length);
    let i = 0;
    while (i < order.length) {
      let j = i;
      while (j + 1 < order.length && order[j + 1]![0] === order[i]![0]) j++;
      const avg = (i + j) / 2 + 1;
      for (let t = i; t <= j; t++) r[order[t]![1]] = avg;
      i = j + 1;
    }
    return r;
  };
  const ra = ranks(a);
  const rb = ranks(b);
  const ma = ra.reduce((s, v) => s + v, 0) / ra.length;
  const mb = rb.reduce((s, v) => s + v, 0) / rb.length;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < ra.length; i++) {
    cov += (ra[i]! - ma) * (rb[i]! - mb);
    va += (ra[i]! - ma) ** 2;
    vb += (rb[i]! - mb) ** 2;
  }
  return va === 0 || vb === 0 ? 0 : cov / Math.sqrt(va * vb);
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round2 = (n: number): number => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// The fitted valuation pipeline.
// ---------------------------------------------------------------------------

export const MODEL_VERSION = 'radar-fitted-2';

/** The growth clamp the model states: 7-day TVL change, in per cent, before it is scaled. */
export const GROWTH_FLOOR = -50;
export const GROWTH_CAP = 100;

/** The features one protocol feeds the value curve. */
interface Features {
  ltvl: number;
  growth: number;
  lage: number;
  category: string | null;
}

function featuresOf(p: SnapshotProtocol, asOf: string, medianAge: number): Features {
  const age = ageDays(asOf, p.listed_at) ?? medianAge;
  return {
    ltvl: Math.log10(Math.max(1, p.tvl_usd)),
    growth: clamp(p.change_7d ?? 0, GROWTH_FLOOR, GROWTH_CAP) / 100,
    lage: Math.log10(age + 30),
    category: p.category,
  };
}

const designRow = (f: Features): number[] => [1, f.ltvl, f.growth, f.lage];

/** A fitted pipeline: everything needed to price one more protocol, and its out-of-sample grades. */
export interface Pipeline {
  beta: number[];
  offsets: Map<string, { n: number; offset: number }>;
  smear: number;
  medianAge: number;
  comps: number;
  trimmedOut: number;
  looMedianAbsLog10: number;
  looR2: number;
  spearmanFit: number;
  inSampleMedianAbsLog10: number;
}

/** The trim: a comp whose market value sits more than this many log10 from the first-pass curve
    is a supply artefact no TVL curve can price, and is set aside from the fit. */
export const TRIM_LOG10 = 1.0;

/** Fit the whole pipeline (trim, base curve, shrunken category offsets, smearing) on comps. */
function fitPipeline(allComps: SnapshotProtocol[], asOf: string, medianAge: number): Pipeline {
  const firstX = allComps.map((p) => designRow(featuresOf(p, asOf, medianAge)));
  const firstY = allComps.map((p) => Math.log10(p.mcap_usd!));
  const first = ols(firstX, firstY);
  const comps = allComps.filter((_, i) => Math.abs(first.residuals[i]!) <= TRIM_LOG10);
  const feats = comps.map((p) => featuresOf(p, asOf, medianAge));
  const x = feats.map(designRow);
  const y = comps.map((p) => Math.log10(p.mcap_usd!));
  const fit = ols(x, y);

  // Category offsets: mean residual per category, shrunk toward zero, only where the category
  // has at least 3 comps of its own.
  const byCat = new Map<string, number[]>();
  comps.forEach((p, i) => {
    const key = p.category ?? '(none)';
    const list = byCat.get(key) ?? [];
    list.push(fit.residuals[i]!);
    byCat.set(key, list);
  });
  const offsets = new Map<string, { n: number; offset: number }>();
  for (const [cat, res] of byCat) {
    if (res.length >= 3) {
      const mean = res.reduce((s, v) => s + v, 0) / res.length;
      offsets.set(cat, { n: res.length, offset: clamp(mean * (res.length / (res.length + 6)), -0.8, 0.8) });
    }
  }
  const offsetOf = (cat: string | null): number => offsets.get(cat ?? '(none)')?.offset ?? 0;

  // Full residuals (base + offset) drive the smearing factor back to dollars.
  const fullResid = comps.map((p, i) => y[i]! - (x[i]!.reduce((s, v, j) => s + v * fit.beta[j]!, 0) + offsetOf(p.category)));
  const smear = fullResid.reduce((s, e) => s + Math.pow(10, e), 0) / fullResid.length;

  // Leave-one-out on the base curve, exact from the hat matrix.
  const looErr = fit.residuals.map((e, i) => e / (1 - fit.hat[i]!));
  const yMean = y.reduce((s, v) => s + v, 0) / y.length;
  const ssTot = y.reduce((s, v) => s + (v - yMean) ** 2, 0);
  const ssLoo = looErr.reduce((s, e) => s + e * e, 0);

  const fitted = comps.map((p, i) => x[i]!.reduce((s, v, j) => s + v * fit.beta[j]!, 0) + offsetOf(p.category));
  return {
    beta: fit.beta,
    offsets,
    smear,
    medianAge,
    comps: comps.length,
    trimmedOut: allComps.length - comps.length,
    looMedianAbsLog10: median(looErr.map((e) => Math.abs(e))),
    looR2: 1 - ssLoo / ssTot,
    spearmanFit: spearman(fitted, y),
    inSampleMedianAbsLog10: median(fullResid.map((e) => Math.abs(e))),
  };
}

/** Price one protocol under a fitted pipeline: the log10 prediction and its parts. */
function priceWith(pipe: Pipeline, p: SnapshotProtocol, asOf: string): { log10pred: number; baseLog10: number; catOffset: number; implied: number } {
  const f = featuresOf(p, asOf, pipe.medianAge);
  const base = designRow(f).reduce((s, v, j) => s + v * pipe.beta[j]!, 0);
  const catOffset = pipe.offsets.get(f.category ?? '(none)')?.offset ?? 0;
  const log10pred = base + catOffset;
  const implied = clamp(Math.round(Math.pow(10, log10pred) * pipe.smear), 1, 100_000_000_000_000);
  return { log10pred, baseLog10: base, catOffset, implied };
}

/** A blind size split: refit the whole pipeline on one TVL half of the comps, test on the other. */
function sizeSplitGrade(comps: SnapshotProtocol[], asOf: string, medianAge: number): { medianAbsLog10: number; tested: number } {
  const sorted = [...comps].sort((a, b) => a.tvl_usd - b.tvl_usd || (a.slug < b.slug ? -1 : 1));
  const half = Math.floor(sorted.length / 2);
  const small = sorted.slice(0, half);
  const large = sorted.slice(half);
  const errs: number[] = [];
  for (const [train, test] of [[small, large], [large, small]] as const) {
    const pipe = fitPipeline(train, asOf, medianAge);
    for (const p of test) {
      const { log10pred } = priceWith(pipe, p, asOf);
      errs.push(Math.abs(log10pred + Math.log10(pipe.smear) - Math.log10(p.mcap_usd!)));
    }
  }
  return { medianAbsLog10: median(errs), tested: errs.length };
}

// ---------------------------------------------------------------------------
// Token odds: a logistic fit over the whole snapshot.
// ---------------------------------------------------------------------------

export interface OddsModel {
  intercept: number;
  logTvl: number;
  logAge: number;
  baseRate: number;
  protocols: number;
}

/** Fit "records a token" on log TVL and log age over every protocol in the snapshot. */
function fitOdds(snapshot: Snapshot, medianAge: number): { model: OddsModel; oddsOf: (p: SnapshotProtocol) => number } {
  const rows = snapshot.protocols.map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at) ?? medianAge;
    return {
      p,
      y: isPreToken(p) ? 0 : 1,
      ltvl: Math.log10(Math.max(1, p.tvl_usd)),
      lage: Math.log10(age + 30),
    };
  });
  const mean = (v: number[]): number => v.reduce((s, x) => s + x, 0) / v.length;
  const sd = (v: number[], m: number): number => Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length) || 1;
  const mT = mean(rows.map((r) => r.ltvl));
  const sT = sd(rows.map((r) => r.ltvl), mT);
  const mA = mean(rows.map((r) => r.lage));
  const sA = sd(rows.map((r) => r.lage), mA);
  const x = rows.map((r) => [1, (r.ltvl - mT) / sT, (r.lage - mA) / sA]);
  const y = rows.map((r) => r.y);
  // IRLS with a fixed iteration count and a whisper of ridge, so the fit is a pure function of
  // the snapshot and two runs write the same bytes.
  let beta = [0, 0, 0];
  for (let iter = 0; iter < 60; iter++) {
    const grad = [0, 0, 0];
    const hess: number[][] = [[1e-6, 0, 0], [0, 1e-3, 0], [0, 0, 1e-3]];
    for (let i = 0; i < x.length; i++) {
      const z = x[i]!.reduce((s, v, j) => s + v * beta[j]!, 0);
      const pr = 1 / (1 + Math.exp(-clamp(z, -30, 30)));
      const w = Math.max(1e-9, pr * (1 - pr));
      for (let a = 0; a < 3; a++) {
        grad[a] = grad[a]! + x[i]![a]! * (y[i]! - pr);
        for (let b = 0; b < 3; b++) hess[a]![b] = hess[a]![b]! + x[i]![a]! * w * x[i]![b]!;
      }
    }
    const step = solveLinear(hess, grad);
    beta = beta.map((v, j) => v + step[j]!);
  }
  const oddsOf = (p: SnapshotProtocol): number => {
    const age = ageDays(snapshot.as_of, p.listed_at) ?? medianAge;
    const z = beta[0]! + beta[1]! * ((Math.log10(Math.max(1, p.tvl_usd)) - mT) / sT) + beta[2]! * ((Math.log10(age + 30) - mA) / sA);
    return clamp(1 / (1 + Math.exp(-clamp(z, -30, 30))), 0.01, 0.99);
  };
  return {
    model: {
      intercept: round4(beta[0]!),
      logTvl: round4(beta[1]!),
      logAge: round4(beta[2]!),
      baseRate: round4(rows.reduce((s, r) => s + r.y, 0) / rows.length),
      protocols: rows.length,
    },
    oddsOf,
  };
}

// ---------------------------------------------------------------------------
// Farm plans: generated from each protocol's own record, costed in dollars and time.
// ---------------------------------------------------------------------------

/** One farm step before it is rendered: the action, its cash cost, the capital it parks, its time. */
interface PlanStep {
  text: string;
  cashUsd: number;
  heldUsd: number;
  minutes: number;
  timeLabel: string;
}

/** Roughly what one on-chain action costs in gas, by chain, in dollars. */
const CHAIN_GAS: Record<string, number> = {
  Ethereum: 14, 'BNB Chain': 0.6, Solana: 0.3, Arbitrum: 0.4, Base: 0.35, Optimism: 0.4,
  Polygon: 0.1, Avalanche: 0.5, 'zkSync Era': 0.3, Linea: 0.3, Scroll: 0.35, Mantle: 0.2,
  Blast: 0.3, Mode: 0.3, Fantom: 0.2, Gnosis: 0.1, Celo: 0.1, Tron: 1.2, Bitcoin: 2.5,
  Cosmos: 0.15, Near: 0.1, Sui: 0.15, Aptos: 0.15, Sei: 0.1, Injective: 0.1, Starknet: 0.4,
  'Hyperliquid L1': 0.1, Monad: 0.2, Katana: 0.3, Unichain: 0.35, Hemi: 0.3, Flare: 0.2,
  'CORE': 0.3, 'Babylon Genesis': 0.3, Bittensor: 0.5, Berachain: 0.3, Sonic: 0.2, 'X Layer': 0.3,
};

function gasOf(chain: string): number {
  return CHAIN_GAS[chain] ?? 1;
}

/** The core position a plan parks, from the protocol's own TVL: bigger protocols, bigger tickets. */
function positionFor(tvl: number): number {
  if (tvl >= 1_000_000_000) return 2500;
  if (tvl >= 250_000_000) return 1000;
  if (tvl >= 50_000_000) return 500;
  if (tvl >= 10_000_000) return 250;
  return 100;
}

/** Weeks of weekly activity and days of holding, from the protocol's age. */
function rhythmFor(age: number | null): { weeks: number; holdDays: number } {
  if (age === null) return { weeks: 8, holdDays: 45 };
  if (age < 180) return { weeks: 10, holdDays: 60 };
  if (age < 365) return { weeks: 8, holdDays: 45 };
  if (age < 730) return { weeks: 6, holdDays: 30 };
  return { weeks: 5, holdDays: 30 };
}

/** The two qualifying actions of a category's playbook, written for one protocol. */
function playbook(p: SnapshotProtocol, chain: string, position: number): { first: string; second: string } {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  const $ = (v: number): string => `$${v.toLocaleString('en-US')}`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('curator') || c.includes('allocator'))
    return {
      first: `Supply ${$(position)} of USDC as collateral in ${n}'s main market on ${chain}`,
      second: `Borrow about ${$(Math.round(position * 0.4))} of USDC against the position, re-supply it once, and set a health-factor alert at 1.6 so the loop never nears liquidation`,
    };
  if (c.includes('dex') || c.includes('liquidity manager'))
    return {
      first: `Add ${$(position)} of liquidity to ${n}'s busiest stablecoin or majors pool on ${chain}`,
      second: `Make two swaps a week through ${n}'s own interface, $50 to $100 a side, so the wallet shows as a trader and not only a depositor`,
    };
  if (c.includes('bridge') || c.includes('canonical'))
    return {
      first: `Bridge ${$(position)} of USDC from Ethereum through ${n} to ${chain === 'Ethereum' ? 'its busiest destination chain' : chain}`,
      second: `Use the bridged funds in one app on the far side for a week, then bridge $100 back so both directions are on the record`,
    };
  if (c.includes('staking') || c.includes('restak'))
    return {
      first: `Mint ${$(position)} of ${n}'s staking receipt token on ${chain} and keep the receipt in this same wallet`,
      second: `Deposit half of the receipt into one partner vault or lending market that ${n} itself lists, so the position earns in two places`,
    };
  if (c.includes('derivative') || c.includes('option') || c.includes('basis') || c.includes('synthetic'))
    return {
      first: `Deposit ${$(position)} of USDC as margin on ${n} and open one small hedged pair: long the spot asset, short the same size on the perp`,
      second: `Trade two more short sessions a week, $25 to $50 of volume each, and end every day flat rather than carrying a directional bet`,
    };
  if (c.includes('yield') || c.includes('farm'))
    return {
      first: `Deposit ${$(position)} into ${n}'s flagship vault on ${chain}`,
      second: `Harvest whatever the vault pays once a week and compound it back into the same vault instead of letting it sit idle`,
    };
  if (c.includes('rwa'))
    return {
      first: `Complete ${n}'s onboarding or KYC step and subscribe ${$(position)} to its yield product on ${chain}`,
      second: `Hold through one full distribution cycle and record the payout date and amount in the farm diary`,
    };
  if (c === 'chain')
    return {
      first: `Bridge ${$(position)} of ETH or USDC to ${n} and make your first transactions in two of its native apps`,
      second: `Put one transaction a week on ${n} itself: a swap, a name registration or a small mint, so the wallet ages on the chain`,
    };
  if (c.includes('stable') || c.includes('reserve currency'))
    return {
      first: `Mint ${$(position)} of the stable asset through ${n} on ${chain} at par rather than buying it on a market`,
      second: `Provide the minted half as liquidity to the asset's main pool so the wallet both mints and supplies`,
    };
  if (c.includes('prediction'))
    return {
      first: `Fund ${$(position)} and take positions in three liquid markets on ${n}, none of them expiring the same day`,
      second: `Settle or sell one position a week, so the account shows completed markets and not only open bets`,
    };
  if (c.includes('insurance'))
    return {
      first: `Buy ${$(position)} of cover from ${n} on a position you already hold, on ${chain}`,
      second: `If cover is closed to new buyers, underwrite the same amount in ${n}'s capital pool instead and note the lock-up`,
    };
  if (c.includes('launchpad'))
    return {
      first: `Complete ${n}'s participation steps and commit ${$(position)} to one launch on its calendar`,
      second: `Claim the allocation when it lands and hold it for 30 days rather than selling on the first day`,
    };
  if (c.includes('payment') || c.includes('card'))
    return {
      first: `Activate the account and route ${$(position)} of ordinary spending through ${n} over the first month`,
      second: `Make one payment a week for six weeks so the account reads as a customer and not a one-off`,
    };
  if (c.includes('privacy'))
    return {
      first: `Deposit ${$(position)} into ${n}'s shielded pool on ${chain}, in two tranches a few days apart`,
      second: `Make one shielded transfer between two of your own wallets a week later, keeping both deposit notes`,
    };
  if (c.includes('index'))
    return {
      first: `Mint ${$(position)} of one index basket on ${n} on ${chain}`,
      second: `Top the basket up by $50 once a month so the position grows instead of sitting still`,
    };
  if (c.includes('ai'))
    return {
      first: `Buy ${$(position)} of services on ${n} and run one real job end to end: a render, an inference or an agent task`,
      second: `Repeat one smaller job a week for a month so the usage is a habit and not a single probe`,
    };
  if (c.includes('governance'))
    return {
      first: `Take the governance position ${n} rewards on ${chain}: stake or hold ${$(position)} inside its programme`,
      second: `Vote in two consecutive proposals and keep the vote receipts with the farm diary`,
    };
  if (c.includes('nft'))
    return {
      first: `Buy one low-value item through ${n} and list one for sale, about ${$(position)} of volume in all`,
      second: `Repeat with a second collection a week later so the account is not a single trade`,
    };
  if (c.includes('locker'))
    return {
      first: `Lock ${$(position)} of a long-tail token you already hold through ${n} for 90 days`,
      second: `Add a second, smaller lock a month later so the wallet shows a pattern and not an accident`,
    };
  if (c.includes('otc'))
    return {
      first: `Complete ${n}'s verification and post one quote of about ${$(position)}`,
      second: `Settle one trade end to end, however small, so the account has a completed record`,
    };
  return {
    first: `Deposit ${$(position)} of USDC into ${n} on ${chain} and keep the position open`,
    second: `Make one more interaction of $50 in the second week: a second deposit, a claim or a vote inside ${n}'s app`,
  };
}

/** A protocol's whole plan: seven steps, each with a cash cost, parked capital and a time. */
function buildPlan(p: SnapshotProtocol, age: number | null): { steps: PlanStep[]; cashUsd: number; heldUsd: number; activeMinutes: number; holdDays: number } {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const gas = gasOf(chain);
  const position = positionFor(p.tvl_usd);
  const { weeks, holdDays } = rhythmFor(age);
  const book = playbook(p, chain, position);
  const seed = Math.max(5, Math.round(gas * 3));
  const bridgeBack = chain === 'Ethereum' ? 0 : 6;
  const second = p.chains.length > 1
    ? `${book.second}. Repeat the core action once on ${p.chains[1]} with $100, so the wallet is active on two of ${p.name}'s ${p.chains.length} chains`
    : book.second;
  const steps: PlanStep[] = [
    {
      text: `Open a fresh wallet for ${p.name} alone and seed it with about $${seed} of gas money on ${chain}; write the seed phrase on paper and keep it offline`,
      cashUsd: seed, heldUsd: 0, minutes: 10, timeLabel: '10 minutes',
    },
    {
      text: book.first,
      cashUsd: Math.round(gas * 2), heldUsd: position, minutes: 20, timeLabel: '20 minutes to set up',
    },
    {
      text: second,
      cashUsd: Math.round(gas * 2), heldUsd: 0, minutes: 15, timeLabel: '15 minutes',
    },
    {
      text: `Repeat one qualifying action a week for ${weeks} weeks: a deposit, a swap, a vote or a claim inside ${p.name}, never two on the same day`,
      cashUsd: Math.round(gas * weeks), heldUsd: 0, minutes: 10 * weeks, timeLabel: `10 minutes a week for ${weeks} weeks`,
    },
    {
      text: `Hold the position untouched for at least ${holdDays} days, so it stands in at least two weekly snapshots; do not chase a better yield in the middle of the window`,
      cashUsd: 0, heldUsd: 0, minutes: 0, timeLabel: `${holdDays} days, passive`,
    },
    {
      text: `Open ${p.name}'s own points or rewards page from inside its app and confirm this wallet's activity is recorded; never pay a third party to check or to claim`,
      cashUsd: 0, heldUsd: 0, minutes: 10, timeLabel: '10 minutes',
    },
    {
      text: `Write every transaction hash and date in a farm diary, then unwind in reverse order: withdraw, bridge back${bridgeBack > 0 ? ` (about $${bridgeBack})` : ''}, and keep the diary for the next round`,
      cashUsd: bridgeBack + Math.round(gas), heldUsd: 0, minutes: 20, timeLabel: '20 minutes',
    },
  ];
  return {
    steps,
    cashUsd: steps.reduce((s, st) => s + st.cashUsd, 0),
    heldUsd: position,
    activeMinutes: steps.reduce((s, st) => s + st.minutes, 0),
    holdDays,
  };
}

/** A step as one board string: the action, then what it costs, then how long it takes. */
function stepText(step: PlanStep): string {
  const cost = step.heldUsd > 0
    ? `about $${step.cashUsd} in fees, with $${step.heldUsd.toLocaleString('en-US')} parked in the position`
    : step.cashUsd > 0
      ? `about $${step.cashUsd}`
      : 'nothing out of pocket';
  let s = `${step.text}. Cost: ${cost}. Time: ${step.timeLabel}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  return s;
}

// ---------------------------------------------------------------------------
// The board, the dashboard's data, and the model's published report.
// ---------------------------------------------------------------------------

export type Verdict = 'FARM' | 'THIN' | 'SKIP';

/** The verdict rule, stated on the dashboard exactly as it is applied here. */
export const VERDICT_RULE = {
  farm: 'token odds at least 40% and implied value at least $25M: size and likelihood together',
  thin: 'expected value (odds x implied value) at least $8M without meeting the FARM bar: worth a thin position or a watch',
  skip: 'everything else: watch it, do not fund it',
};

function verdictFor(odds: number, implied: number, expected: number): Verdict {
  if (odds >= 0.4 && implied >= 25_000_000) return 'FARM';
  if (expected >= 8_000_000) return 'THIN';
  return 'SKIP';
}

/** One row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  token_status: 'pre-token';
  watchlist: boolean;
  implied_value_usd: number;
  token_odds_pct: number;
  expected_value_usd: number;
  verdict: Verdict;
  model: {
    curve_log10: number;
    category_offset: number;
    smearing: number;
    growth_clamped_pct: number;
  };
  plan: { cash_usd: number; held_usd: number; active_minutes: number; hold_days: number };
  farm_steps: string[];
}

/** The dashboard's view of one board row (the same figures, plus the plan's steps). */
export interface RadarRow extends Omit<BoardRow, 'model' | 'plan'> {
  model: BoardRow['model'];
  plan: BoardRow['plan'];
}

/** A live-token protocol: it already trades, so the page shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  fitted_log10: number;
  fit_ratio: number;
}

/** One line of the ledger that accounts for the whole snapshot. */
export interface LedgerLine {
  label: string;
  count: number;
  note: string;
}

/** The model's published report: the dashboard prints every figure in it. */
export interface ModelReport {
  version: string;
  equation: string;
  growth_clamp: string;
  comps_full: number;
  comps_fitted: number;
  comps_complete: number;
  comps_trimmed: number;
  median_age_days: number;
  coefficients: { intercept: number; log_tvl: number; growth: number; log_age: number };
  smearing: number;
  loo_median_miss_x: number;
  loo_r2: number;
  split_median_miss_x: number;
  split_tested: number;
  spearman: number;
  in_sample_median_miss_x: number;
  category_offsets: { category: string; comps: number; offset: number; factor: number }[];
  odds: OddsModel;
  verdict_rule: typeof VERDICT_RULE;
  counts: {
    protocols: number;
    pre_token: number;
    ranked: number;
    watchlist: number;
    watchlist_covered: number;
    live_shown: number;
    token_recording: number;
  };
  ledger: LedgerLine[];
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  report: ModelReport;
  rows: RadarRow[];
  live: LiveRow[];
}

/** The traded comps the curve is fitted on: a token, a market cap, and every input present. */
function compSet(snapshot: Snapshot, needAge: boolean): SnapshotProtocol[] {
  return snapshot.protocols.filter(
    (p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.change_7d !== null && (!needAge || p.listed_at !== null),
  );
}

/** Build the board, the dashboard data and the model report from one snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const ages = snapshot.protocols.map((p) => ageDays(snapshot.as_of, p.listed_at)).filter((a): a is number => a !== null);
  const medianAge = median(ages);

  const compsFull = compSet(snapshot, false);
  const comps = compSet(snapshot, true);
  const pipe = fitPipeline(comps, snapshot.as_of, medianAge);
  const split = sizeSplitGrade(comps, snapshot.as_of, medianAge);
  const { model: oddsModel, oddsOf } = fitOdds(snapshot, medianAge);

  const watch = new Set(snapshot.watchlist);
  const chosen = new Map<string, SnapshotProtocol>();
  for (const p of snapshot.protocols) if (watch.has(p.slug)) chosen.set(p.slug, p);
  for (const p of snapshot.protocols) if (!chosen.has(p.slug) && isRankable(p)) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const priced = priceWith(pipe, p, snapshot.as_of);
    const odds = oddsOf(p);
    const expected = Math.round(odds * priced.implied);
    const plan = buildPlan(p, age);
    return { p, age, priced, odds, expected, plan, verdict: verdictFor(odds, priced.implied, expected) };
  });
  scored.sort((a, b) => b.priced.implied - a.priced.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    listed_at: s.p.listed_at,
    age_days: s.age,
    token_status: 'pre-token',
    watchlist: watch.has(s.p.slug),
    implied_value_usd: s.priced.implied,
    token_odds_pct: Math.round(s.odds * 100),
    expected_value_usd: s.expected,
    verdict: s.verdict,
    model: {
      curve_log10: round4(s.priced.baseLog10),
      category_offset: round4(s.priced.catOffset),
      smearing: round4(pipe.smear),
      growth_clamped_pct: round2(clamp(s.p.change_7d ?? 0, GROWTH_FLOOR, GROWTH_CAP)),
    },
    plan: { cash_usd: s.plan.cashUsd, held_usd: s.plan.heldUsd, active_minutes: s.plan.activeMinutes, hold_days: s.plan.holdDays },
    farm_steps: s.plan.steps.map(stepText),
  }));

  // The live set: the traded protocols the curve learned from, shown at the market's own value,
  // with the curve's fitted value beside them so a reader can see the fit working.
  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, 30)
    .map((p) => {
      const f = featuresOf(p, snapshot.as_of, medianAge);
      const fittedLog10 = designRow(f).reduce((sum, v, j) => sum + v * pipe.beta[j]!, 0) + (pipe.offsets.get(f.category ?? '(none)')?.offset ?? 0) + Math.log10(pipe.smear);
      return {
        slug: p.slug,
        name: p.name,
        category: p.category,
        chains: p.chains,
        tvl_usd: p.tvl_usd,
        mcap_usd: p.mcap_usd,
        change_7d: p.change_7d,
        fitted_log10: round4(fittedLog10),
        fit_ratio: round2(Math.pow(10, fittedLog10) / Math.max(1, p.mcap_usd ?? 1)),
      };
    });

  const preToken = snapshot.protocols.filter(isPreToken);
  const tokenRecording = snapshot.protocols.length - preToken.length;
  const setAside = preToken.length - board.length;
  const report: ModelReport = {
    version: MODEL_VERSION,
    equation: 'log10(mcap) = b0 + b1 * log10(TVL) + b2 * growth + b3 * log10(age in days + 30) + category offset',
    growth_clamp: `7-day TVL change clamped to [${GROWTH_FLOOR}, +${GROWTH_CAP}] per cent and divided by 100`,
    comps_full: compsFull.length,
    comps_fitted: comps.length - pipe.trimmedOut,
    comps_complete: comps.length,
    comps_trimmed: pipe.trimmedOut,
    median_age_days: Math.round(medianAge),
    coefficients: { intercept: round4(pipe.beta[0]!), log_tvl: round4(pipe.beta[1]!), growth: round4(pipe.beta[2]!), log_age: round4(pipe.beta[3]!) },
    smearing: round4(pipe.smear),
    loo_median_miss_x: round2(Math.pow(10, pipe.looMedianAbsLog10)),
    loo_r2: round4(pipe.looR2),
    split_median_miss_x: round2(Math.pow(10, split.medianAbsLog10)),
    split_tested: split.tested,
    spearman: round4(pipe.spearmanFit),
    in_sample_median_miss_x: round2(Math.pow(10, pipe.inSampleMedianAbsLog10)),
    category_offsets: [...pipe.offsets.entries()]
      .map(([category, v]) => ({ category, comps: v.n, offset: round4(v.offset), factor: round2(Math.pow(10, v.offset)) }))
      .sort((a, b) => b.factor - a.factor),
    odds: oddsModel,
    verdict_rule: VERDICT_RULE,
    counts: {
      protocols: snapshot.protocols.length,
      pre_token: preToken.length,
      ranked: board.length,
      watchlist: snapshot.watchlist.length,
      watchlist_covered: board.filter((r) => r.watchlist).length,
      live_shown: live.length,
      token_recording: tokenRecording,
    },
    ledger: [
      { label: 'Ranked on the board', count: board.length, note: 'pre-token protocols the radar prices and plans for, watchlist first-class among them' },
      { label: 'Shown in the live set', count: live.length, note: 'the largest traded protocols, at the market\u2019s own value; the curve was fitted on their kind' },
      { label: 'Traded, not shown', count: tokenRecording - live.length, note: 'protocols that already record a token: the fit\u2019s evidence, not its subjects' },
      { label: 'Set aside', count: setAside, note: 'pre-token records that are an exchange, a versioned pool, or a wrapped, staked or bridged product of a token that trades' },
    ],
  };

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    report,
    rows: board,
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null. Mirrors the gate's seven rows for our files. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'every row shares one implied value';
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
