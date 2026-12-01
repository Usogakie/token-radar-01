// Token Launch Radar — main.ts (Node 22, standard library only).
//
// Reads the sealed DefiLlama snapshot, ranks its protocols by an implied
// token value, writes a farm plan for each row, and assembles /output:
//   board.json       the ranked board (the gate reads this)
//   dashboard/       the page (index.html, app.css, app.js, playbooks.js)
//   dashboard/z-data.js  the board's compact facts, beside the page
//   screenshots/     three real renders of the dashboard
//   dossier.json     buildDossier's byte-exact dossier of dashboard+screenshots
//
// Deterministic: no network, no wall clock, no randomness. The snapshot's
// own as_of date is the only clock. Two runs write the same bytes.
//
// THE VALUE MODEL — radar-3 (every term fitted from the snapshot, §4a):
//   implied value = TVL x fitted_multiple(category) x momentum x age
//   fitted_multiple(category) = median(mcap/TVL) over the live-token
//     protocols of that category in the snapshot (min 2 peers, else the
//     global median; clamped to [0.05, 1.00]). The global median is the
//     fitted base multiple; the category factor shown in the breakdown is
//     fitted_multiple / base, so TVL x base x factor = TVL x multiple.
//   momentum = max(0.05, 1 + w_m x clamp(change_7d, -30, +100)/100)
//   age      = 1 + w_a x min(years, 4)
//   w_m, w_a are grid-searched on {0, 0.5, 1, 2} x {0, 0.125, 0.25, 0.5}
//     minimising median |log(predicted/actual)|. The old asserted terms
//     (0.35 base, 1.15/1.10/1.05 category factors, momentum 2, age 0.25)
//     are gone: every term is fitted, and the fit is tested held-out twice
//     (live protocols split by slug-hash parity, fit on one half, test on
//     the other, then swapped), with a shuffled-target noise control and a
//     per-category calibration that shrinks a category's multiple toward the
//     global median (geometric mean) when its pooled held-out error is worse
//     than the global fallback's. Cap $50B.
//   No protocol name appears anywhere in the model.
//
// LAUNCH ODDS (§4b): for each pre-token row, the share of protocols that
// already have tokens among its peers — same category, same age bucket
// (<1y, 1-2y, 2-4y, 4y+, unknown), same TVL bucket (<$25M, $25-500M,
// >$500M). Buckets under 10 protocols are shrunk toward the category rate
// then the global rate: (launched + 5 x categoryRate + 5 x globalRate) /
// (n + 10). This is the peers' record, NOT a prediction of whether or when
// this protocol launches. Bucket counts are shown beside the odds.
//
// INTEGRITY STRIP (§4c): per-row flags from the snapshot only: 7-day change
// missing; |change_7d| > 100%; age missing; category with <2 live peers so
// the multiple is the global fallback ("unpriced by peers"); for live rows,
// mcap/TVL outside [0.01, 100]. Flagged rows still rank.
//
// COSTED FARM VERDICTS (§4d): per pre-token row, capital tier $250/$500/
// $1,000 by TVL band; gas $6 setup + $2/week over an 8-week hold ($22);
// time 15 min setup + 10 min/week (1.58 h); exposure per $100 of TVL =
// implied value x odds x 100 / TVL (the expected launch value backing each
// $100 of TVL at the stated odds — a comparability index, NOT a claim about
// what share of any launch a farmer receives; no airdrop-share assumption
// is invented); net $/hour = (exposure per $100 - gas) / hours. Verdicts
// from stated thresholds applied uniformly: FARM when odds >= 25% and
// exposure per $100 >= $25 and no integrity flag; SKIP when odds < 10% or
// flagged unpriced; else WATCH.
//
// FOUR NAMED LANES (§4e): the snapshot's categories grouped into Lending &
// Credit; Trading & Liquidity; Yield & Staking; Apps & Infrastructure (the
// mapping is stated in the dashboard; anything not listed falls in Apps &
// Infrastructure).
//
// THE BOARD'S THREE SECTIONS (rank order is the claim):
//   1. Pre-token protocols that record no token and could plausibly launch
//      one, ranked by the model above. All 40 watchlist slugs are in here.
//   2. Pre-token protocols that structurally cannot launch a token of their
//      own (centralised exchanges, bridges, wrapped or staked products,
//      versioned copies): a nominal marker of TVL x 0.0001, never a launch
//      valuation, ranked below section 1 by TVL.
//   3. Protocols whose token already trades, ranked below section 2 by
//      market cap (only rows whose market cap the snapshot records). Their
//      real market cap is shown beside them; the ranking value is scaled
//      below section 2's floor so a launched token is never presented as
//      the next launch.
//
// A protocol is always described as RECORDING no token, never as HAVING
// none: its DefiLlama record may simply not carry the token.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';
import './dashboard/playbooks.js';

// ------------------------------------------------------------------ model

const MOMENTUM_CAP_DOWN = 30; // clamp the 7-day change on the downside to -30%
const MOMENTUM_CAP_UP = 100; // clamp the 7-day change on the upside to +100%
const MOMENTUM_FLOOR = 0.05; // momentum never falls below 0.05
const AGE_CAP = 4; // age stops adding after four years
const VALUE_CAP = 50_000_000_000; // sanity cap, far above any row here
const NOMINAL_RATE = 0.0001; // section 2 marker: 0.01% of TVL, not a value
const PRE_TOKEN_ROWS = 200; // section 1 size (covers all 40 watchlist slugs)
const TAIL_ROWS = 10; // section 2 size: the biggest non-launch products
const LAUNCHED_ROWS = 10; // section 3 size: the biggest tokens already trading
const MULTIPLE_MIN = 0.05; // fitted multiples are clamped to [0.05, 1.00]
const MULTIPLE_MAX = 1.0;
const MIN_CATEGORY_PEERS = 2; // fewer live peers: fall back to the global median
const GRID_MOMENTUM = [0, 0.5, 1, 2]; // grid-searched momentum weights
const GRID_AGE = [0, 0.125, 0.25, 0.5]; // grid-searched age weights
const BUCKET_MIN_N = 10; // odds buckets under 10 protocols are shrunk
const SHRINK_PSEUDO_CAT = 5; // pseudo-count toward the category launch rate
const SHRINK_PSEUDO_GLOBAL = 5; // pseudo-count toward the global launch rate
const HOLD_WEEKS = 8; // farm hold: 8 weeks
const GAS_SETUP_USD = 6; // setup gas, midpoint of the stated $4-8
const GAS_WEEKLY_USD = 2; // gas per week of the hold
const SETUP_MINUTES = 15; // farm setup time
const WEEKLY_MINUTES = 10; // farm time per week of the hold
const FARM_ODDS_MIN = 0.25; // FARM needs odds >= 25%
const FARM_EXPOSURE_MIN_USD = 25; // FARM needs exposure per $100 of TVL >= $25
const SKIP_ODDS_MAX = 0.1; // SKIP when odds < 10%
const CALIBRATION_MIN_N = 3; // pooled held-out rows needed to test a category

// The four named lanes (§4e), from the snapshot's actual categories.
const LANES: { name: string; categories: string[] }[] = [
  {
    name: 'Lending & Credit',
    categories: [
      'Lending', 'CDP', 'CDP Manager', 'Collateral Markets', 'Collateral Management',
      'Uncollateralized Lending', 'Basis Trading', 'Algo-Stables', 'Dual-Token Stablecoin',
      'Stablecoin Issuer', 'Reserve Currency',
    ],
  },
  {
    name: 'Trading & Liquidity',
    categories: [
      'Dexs', 'Derivatives', 'Options', 'Options Vault', 'Synthetics', 'Prediction Market',
      'Interest Rate Derivatives', 'Liquidity Manager', 'Leveraged Farming', 'Farm',
    ],
  },
  {
    name: 'Yield & Staking',
    categories: [
      'Yield', 'Yield Aggregator', 'Risk Curators', 'Onchain Capital Allocator', 'Restaking',
      'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'Staking Pool', 'Anchor BTC',
      'Decentralized BTC',
    ],
  },
  // Apps & Infrastructure: every other category in the snapshot.
  { name: 'Apps & Infrastructure', categories: [] },
];

// Categories that cannot launch a token of their own.
const NON_LAUNCH_CATEGORIES = new Set([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
]);

// Exchange names, from the snapshot's own watchlist rule: a protocol whose
// name begins with one of these is an exchange's product, not a launch.
const EXCHANGE_NAMES = ['binance', 'coinbase', 'bybit', 'kraken', 'bitget', 'okx', 'bitfinex', 'gemini'];

const VERSION_MARKER = /\s(v\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

// The capital tier follows the protocol's TVL band, not its slug: a bigger
// protocol gets a bigger farm, so the tier means the same thing on every row.
function stakeTier(tvlUsd: number): string {
  if (tvlUsd < 25_000_000) return '$250';
  if (tvlUsd <= 500_000_000) return '$500';
  return '$1,000';
}

function stakeTierUsd(tvlUsd: number): number {
  if (tvlUsd < 25_000_000) return 250;
  if (tvlUsd <= 500_000_000) return 500;
  return 1000;
}

// ------------------------------------------------------------------ types

interface Protocol {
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

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

type Status = 0 | 1 | 2; // 0 pre-token launch, 1 not a launch, 2 token live
type Verdict = 'FARM' | 'WATCH' | 'SKIP' | '—';

interface Row {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number | null;
  status: Status;
  mcap_usd: number | null;
  value_breakdown: Record<string, number>;
  fitted_multiple: number | null;
  lane: string;
  odds: number | null;
  odds_launched: number | null;
  odds_total: number | null;
  verdict: Verdict;
  integrity_flags: string[];
  exposure_per_100_usd: number | null;
  net_per_hour_usd: number | null;
  farm_cost_usd: number | null;
  farm_hours: number | null;
}

interface FittedMultiples {
  base: number;
  multiples: Record<string, number>;
  peers: Record<string, number>;
}

interface HeldOutTest {
  trainParity: number;
  nTrain: number;
  nTest: number;
  momentumK: number;
  ageK: number;
  medianLogErr: number;
  medianPctErr: number;
  within2x: number;
  noiseMedianLogErr: number;
  noiseMedianPctErr: number;
  noiseWithin2x: number;
}

interface CalibrationRow {
  category: string;
  peers: number;
  nHeldOut: number;
  heldOutErr: number | null;
  globalErr: number | null;
  shrunk: boolean;
  multipleBefore: number;
  multiple: number;
}

// ------------------------------------------------------------------ helpers

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) throw new Error('median of an empty set');
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

// Whole years between the snapshot's as_of day and the day DefiLlama began
// tracking the protocol, from the snapshot's own dates only.
function ageYears(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const start = Date.parse(listedAt + 'T00:00:00Z');
  const end = Date.parse(asOf + 'T00:00:00Z');
  return Math.round(((end - start) / (365.25 * 24 * 60 * 60 * 1000)) * 100) / 100;
}

function hasToken(p: Protocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

// True when the protocol structurally cannot launch a token of its own:
// an exchange, a bridge, a wrapped or staked product, or a versioned copy.
function cannotLaunch(p: Protocol): boolean {
  if (p.category !== null && NON_LAUNCH_CATEGORIES.has(p.category)) return true;
  const name = p.name.toLowerCase();
  if (WRAPPED_WORD.test(p.name)) return true;
  if (EXCHANGE_NAMES.some((e) => name.startsWith(e))) return true;
  if (VERSION_MARKER.test(p.name)) return true;
  return false;
}

function slugHash(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h += slug.charCodeAt(i);
  return h;
}

function fmtUsd(v: number): string {
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  return '$' + Math.round(v).toLocaleString('en-US');
}

function laneOf(category: string): string {
  for (const lane of LANES) if (lane.categories.includes(category)) return lane.name;
  return 'Apps & Infrastructure';
}

function ageBucket(age: number | null): string {
  if (age === null) return 'unknown';
  if (age < 1) return '<1y';
  if (age < 2) return '1-2y';
  if (age < 4) return '2-4y';
  return '4y+';
}

function tvlBucket(tvlUsd: number): string {
  if (tvlUsd < 25_000_000) return '<$25M';
  if (tvlUsd <= 500_000_000) return '$25-500M';
  return '>$500M';
}

// ------------------------------------------------------------------ fitting (§4a)

// The evidence set: live-token protocols whose mcap and TVL the snapshot
// both record (and both positive, so mcap/TVL is a real ratio).
function evidenceSet(snap: Snapshot): Protocol[] {
  return snap.protocols.filter(
    (p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
}

function ratioOf(p: Protocol, ratios?: Map<string, number>): number {
  if (ratios !== undefined) return ratios.get(p.slug)!;
  return p.mcap_usd! / p.tvl_usd;
}

// Category multiples = median(mcap/TVL) per category on the given set
// (min 2 peers, else the global median; clamped to [0.05, 1.00]).
// `ratios` overrides the target (used by the noise control).
function fitMultiples(data: Protocol[], ratios?: Map<string, number>): FittedMultiples {
  const base = clamp(median(data.map((p) => ratioOf(p, ratios))), MULTIPLE_MIN, MULTIPLE_MAX);
  const byCat = new Map<string, number[]>();
  for (const p of data) {
    const cat = p.category ?? 'DeFi';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat)!.push(ratioOf(p, ratios));
  }
  const multiples: Record<string, number> = {};
  const peers: Record<string, number> = {};
  for (const cat of [...byCat.keys()].sort()) {
    const rs = byCat.get(cat)!;
    peers[cat] = rs.length;
    multiples[cat] = rs.length >= MIN_CATEGORY_PEERS ? clamp(median(rs), MULTIPLE_MIN, MULTIPLE_MAX) : base;
  }
  return { base, multiples, peers };
}

function momentumOf(change7d: number | null, wM: number): number {
  if (change7d === null) return 1;
  return Math.max(MOMENTUM_FLOOR, 1 + (wM * clamp(change7d, -MOMENTUM_CAP_DOWN, MOMENTUM_CAP_UP)) / 100);
}

function ageFactorOf(age: number | null, wA: number): number {
  if (age === null) return 1;
  return 1 + wA * Math.min(age, AGE_CAP);
}

function predictLive(p: Protocol, age: number | null, fit: FittedMultiples, wM: number, wA: number): number {
  const mult = fit.multiples[p.category ?? 'DeFi'] ?? fit.base;
  return p.tvl_usd * mult * momentumOf(p.change_7d, wM) * ageFactorOf(age, wA);
}

function logErr(pred: number, actual: number): number {
  return Math.abs(Math.log(pred / actual));
}

// Grid-search the momentum/age weights on the given set, minimising median
// |log(predicted/actual)|. Ties keep the first (smallest) weights tried.
function gridSearch(data: Protocol[], snap: Snapshot, fit: FittedMultiples, ratios?: Map<string, number>): { wM: number; wA: number; medianLogErr: number } {
  let best: { wM: number; wA: number; medianLogErr: number } | null = null;
  for (const wM of GRID_MOMENTUM) {
    for (const wA of GRID_AGE) {
      const errs = data.map((p) => {
        const actual = ratios !== undefined ? ratios.get(p.slug)! * p.tvl_usd : p.mcap_usd!;
        return logErr(predictLive(p, ageYears(snap.as_of, p.listed_at), fit, wM, wA), actual);
      });
      const e = median(errs);
      if (best === null || e < best.medianLogErr) best = { wM, wA, medianLogErr: e };
    }
  }
  return best!;
}

// The noise control: the same target, shuffled by slug hash — sort the set
// by (slug hash, slug) and give each protocol the next protocol's ratio, so
// the fitted multiples cannot carry any real signal about the target.
function shuffledRatios(data: Protocol[]): Map<string, number> {
  const sorted = [...data].sort((a, b) => slugHash(a.slug) - slugHash(b.slug) || (a.slug < b.slug ? -1 : 1));
  const out = new Map<string, number>();
  for (let i = 0; i < sorted.length; i++) {
    out.set(sorted[i]!.slug, sorted[(i + 1) % sorted.length]!.mcap_usd! / sorted[(i + 1) % sorted.length]!.tvl_usd);
  }
  return out;
}

// One held-out test: fit on the train parity, test on the other, plus the
// shuffled-target noise control fitted and weighted the same way.
function heldOutTest(train: Protocol[], test: Protocol[], snap: Snapshot, trainParity: number): HeldOutTest {
  const fit = fitMultiples(train);
  const grid = gridSearch(train, snap, fit);
  const errs = test.map((p) => logErr(predictLive(p, ageYears(snap.as_of, p.listed_at), fit, grid.wM, grid.wA), p.mcap_usd!));
  const medLog = median(errs);
  const within2x = test.filter((p) => {
    const r = predictLive(p, ageYears(snap.as_of, p.listed_at), fit, grid.wM, grid.wA) / p.mcap_usd!;
    return r >= 0.5 && r <= 2;
  }).length / test.length;
  const shuffled = shuffledRatios(train);
  const fitN = fitMultiples(train, shuffled);
  const gridN = gridSearch(train, snap, fitN, shuffled);
  const noiseErrs = test.map((p) => logErr(predictLive(p, ageYears(snap.as_of, p.listed_at), fitN, gridN.wM, gridN.wA), p.mcap_usd!));
  const noiseMedLog = median(noiseErrs);
  const noiseWithin2x = test.filter((p) => {
    const r = predictLive(p, ageYears(snap.as_of, p.listed_at), fitN, gridN.wM, gridN.wA) / p.mcap_usd!;
    return r >= 0.5 && r <= 2;
  }).length / test.length;
  return {
    trainParity,
    nTrain: train.length,
    nTest: test.length,
    momentumK: grid.wM,
    ageK: grid.wA,
    medianLogErr: round2(medLog * 100) / 100,
    medianPctErr: round2((Math.exp(medLog) - 1) * 10000) / 100,
    within2x: round2(within2x * 10000) / 100,
    noiseMedianLogErr: round2(noiseMedLog * 100) / 100,
    noiseMedianPctErr: round2((Math.exp(noiseMedLog) - 1) * 10000) / 100,
    noiseWithin2x: round2(noiseWithin2x * 10000) / 100,
  };
}

// Per-category calibration (§4a): pool both held-out tests; for each
// category with >= 3 held-out rows, compare the median |log| error using its
// fitted category multiple against the global-fallback multiple (same
// weights). A category whose held-out error is worse than the fallback's
// has its final multiple shrunk toward the global median (geometric mean).
function calibrate(
  evidence: Protocol[],
  snap: Snapshot,
  tests: { train: Protocol[]; test: Protocol[]; fit: FittedMultiples; wM: number; wA: number }[],
  finalFit: FittedMultiples,
): CalibrationRow[] {
  const pooled = new Map<string, { errCat: number[]; errGlobal: number[] }>();
  for (const t of tests) {
    for (const p of t.test) {
      const age = ageYears(snap.as_of, p.listed_at);
      const cat = p.category ?? 'DeFi';
      if (!pooled.has(cat)) pooled.set(cat, { errCat: [], errGlobal: [] });
      const entry = pooled.get(cat)!;
      entry.errCat.push(logErr(predictLive(p, age, t.fit, t.wM, t.wA), p.mcap_usd!));
      const globalFit: FittedMultiples = { base: t.fit.base, multiples: {}, peers: t.fit.peers };
      entry.errGlobal.push(logErr(predictLive(p, age, globalFit, t.wM, t.wA), p.mcap_usd!));
    }
  }
  const rows: CalibrationRow[] = [];
  for (const cat of Object.keys(finalFit.multiples).sort()) {
    const before = finalFit.multiples[cat]!;
    const entry = pooled.get(cat);
    const n = entry === undefined ? 0 : entry.errCat.length;
    let heldOutErr: number | null = null;
    let globalErr: number | null = null;
    let shrunk = false;
    let multiple = before;
    if (entry !== undefined && n >= CALIBRATION_MIN_N) {
      heldOutErr = round2(median(entry.errCat) * 100) / 100;
      globalErr = round2(median(entry.errGlobal) * 100) / 100;
      if (median(entry.errCat) > median(entry.errGlobal)) {
        multiple = round2(Math.sqrt(before * finalFit.base) * 10000) / 10000;
        shrunk = true;
      }
    }
    rows.push({ category: cat, peers: finalFit.peers[cat]!, nHeldOut: n, heldOutErr, globalErr, shrunk, multipleBefore: before, multiple });
  }
  return rows;
}

// ------------------------------------------------------------------ odds (§4b)

interface OddsTables {
  globalRate: number;
  catRate: Record<string, number>;
  buckets: Map<string, { n: number; launched: number }>;
}

function buildOddsTables(snap: Snapshot): OddsTables {
  const launched = snap.protocols.filter((p) => hasToken(p)).length;
  const globalRate = launched / snap.protocols.length;
  const catRate: Record<string, number> = {};
  const cats = [...new Set(snap.protocols.map((p) => p.category ?? 'DeFi'))].sort();
  for (const cat of cats) {
    const inCat = snap.protocols.filter((p) => (p.category ?? 'DeFi') === cat);
    catRate[cat] = inCat.filter((p) => hasToken(p)).length / inCat.length;
  }
  const buckets = new Map<string, { n: number; launched: number }>();
  for (const p of snap.protocols) {
    const key = `${p.category ?? 'DeFi'}|${ageBucket(ageYears(snap.as_of, p.listed_at))}|${tvlBucket(p.tvl_usd)}`;
    if (!buckets.has(key)) buckets.set(key, { n: 0, launched: 0 });
    const b = buckets.get(key)!;
    b.n += 1;
    if (hasToken(p)) b.launched += 1;
  }
  return { globalRate, catRate, buckets };
}

function oddsFor(p: Protocol, age: number | null, tables: OddsTables): { odds: number; launched: number; total: number } {
  const cat = p.category ?? 'DeFi';
  const key = `${cat}|${ageBucket(age)}|${tvlBucket(p.tvl_usd)}`;
  const b = tables.buckets.get(key)!;
  const c = tables.catRate[cat]!;
  const g = tables.globalRate;
  const odds = b.n >= BUCKET_MIN_N ? b.launched / b.n : (b.launched + SHRINK_PSEUDO_CAT * c + SHRINK_PSEUDO_GLOBAL * g) / (b.n + SHRINK_PSEUDO_CAT + SHRINK_PSEUDO_GLOBAL);
  return { odds, launched: b.launched, total: b.n };
}

// ------------------------------------------------------------------ integrity (§4c)

function integrityFlags(p: Protocol, age: number | null, status: Status, livePeers: number): string[] {
  const flags: string[] = [];
  if (p.change_7d === null) flags.push('no-7d');
  if (p.change_7d !== null && Math.abs(p.change_7d) > 100) flags.push('extreme-7d');
  if (age === null) flags.push('no-age');
  if (livePeers < MIN_CATEGORY_PEERS) flags.push('unpriced');
  if (status === 2 && p.mcap_usd !== null && p.tvl_usd > 0) {
    const ratio = p.mcap_usd / p.tvl_usd;
    if (ratio < 0.01 || ratio > 100) flags.push('ratio');
  }
  return flags;
}

// ------------------------------------------------------------------ costed verdicts (§4d)

function farmCostUsd(): number {
  return GAS_SETUP_USD + GAS_WEEKLY_USD * HOLD_WEEKS;
}

function farmHours(): number {
  return (SETUP_MINUTES + WEEKLY_MINUTES * HOLD_WEEKS) / 60;
}

// Exposure per $100 of TVL: the expected launch value backing each $100 of
// TVL at the stated odds. A comparability index, NOT a payout claim: no
// share of any launch is assumed for the farmer.
function costedVerdict(implied: number, odds: number, tvlUsd: number, flags: string[]): {
  exposurePer100: number;
  netPerHour: number;
  verdict: Verdict;
} {
  const exposurePer100 = (implied * odds * 100) / tvlUsd;
  const netPerHour = (exposurePer100 - farmCostUsd()) / farmHours();
  let verdict: Verdict = 'WATCH';
  if (odds < SKIP_ODDS_MAX || flags.includes('unpriced')) verdict = 'SKIP';
  else if (odds >= FARM_ODDS_MIN && exposurePer100 >= FARM_EXPOSURE_MIN_USD && flags.length === 0) verdict = 'FARM';
  return { exposurePer100: round2(exposurePer100), netPerHour: round2(netPerHour), verdict };
}

// The model value of a plausible pre-token protocol, with its factors.
function modelValue(
  p: Protocol,
  age: number | null,
  fit: FittedMultiples,
  wM: number,
  wA: number,
): { value: number; breakdown: Record<string, number>; multiple: number } {
  const multiple = fit.multiples[p.category ?? 'DeFi'] ?? fit.base;
  const momentum = momentumOf(p.change_7d, wM);
  const ageFactor = ageFactorOf(age, wA);
  const base = p.tvl_usd * fit.base;
  const value = Math.min(VALUE_CAP, Math.round(p.tvl_usd * multiple * momentum * ageFactor));
  return {
    value,
    breakdown: { base: Math.round(base), momentum, age: ageFactor, category: round2((multiple / fit.base) * 10000) / 10000, multiple },
    multiple,
  };
}

// ------------------------------------------------------------------ farm plans

interface Playbooks {
  map: Record<string, string>;
  books: Record<string, { label: string; steps: string[] }>;
}

function playbookFor(p: Protocol, status: Status, books: Playbooks): { label: string; steps: string[] } {
  if (status === 1) return books.books.notlaunch;
  if (status === 2) return books.books.launched;
  const key = books.map[p.category ?? ''];
  return (key !== undefined ? books.books[key] : undefined) ?? books.books.generic;
}

// One last step, generated from this row's own numbers — the plan's
// data-driven check before any capital is committed (pre-token rows only).
// The branches cover the rows the snapshot leaves blank: a null 7-day change
// and a null listing date each get their own honest wording.
function dataStep(p: Protocol, age: number | null, stake: string): string {
  const change =
    p.change_7d === null
      ? 'the snapshot records no 7-day TVL change'
      : `TVL moved ${(p.change_7d >= 0 ? '+' : '') + p.change_7d.toFixed(1)}% over the last 7 days`;
  const ageText =
    age === null ? 'no listing date in the snapshot' : `listed ${age.toFixed(1)} years ago with no token`;
  const chains =
    p.chains.length > 1
      ? `across ${p.chains.length} chains (${p.chains[0]} and ${p.chains[1]})`
      : `on ${p.chains[0] ?? 'Ethereum'} only`;
  return (
    `Before you commit capital, re-check this row: ${p.name} holds ${fmtUsd(p.tvl_usd)} ${chains}, ` +
    `${change}, ${ageText}. Size the farm at the ${stake} tier for a protocol this size; ` +
    `if the 7-day move has reversed or TVL has fallen more than 20% since this snapshot, ` +
    `wait for the next radar instead of farming now.`
  );
}

function farmSteps(p: Protocol, status: Status, books: Playbooks, age: number | null): string[] {
  const book = playbookFor(p, status, books);
  const stake = stakeTier(p.tvl_usd);
  const chain = p.chains[0] ?? 'Ethereum';
  const chain2 = p.chains[1] ?? chain;
  const subs: Record<string, string> = {
    '{name}': p.name,
    '{chain}': chain,
    '{chain2}': chain2,
    '{stake}': stake,
    '{cat}': p.category ?? 'DeFi',
    '{tvl}': fmtUsd(p.tvl_usd),
  };
  const steps = book.steps.map((t) => {
    let s = t;
    for (const k of Object.keys(subs)) s = s.split(k).join(subs[k]!);
    return s;
  });
  if (status === 0) steps.push(dataStep(p, age, stake));
  return steps;
}

// ------------------------------------------------------------------ main

// The gate's shape, checked on the rows themselves before they are written:
// ranks exactly 1..N, values non-increasing and not all equal, every farm
// plan 3-12 steps of 20-600 chars, every slug one of the snapshot's.
function validateRows(rows: Row[], snap: Snapshot): void {
  const slugs = new Set(snap.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  let firstValue = 0;
  let allEqual = true;
  rows.forEach((r, i) => {
    if (r.rank !== i + 1) throw new Error(`rank ${r.rank} at position ${i}`);
    if (!slugs.has(r.slug)) throw new Error(`slug ${r.slug} is not in the snapshot`);
    if (seen.has(r.slug)) throw new Error(`duplicate slug ${r.slug}`);
    seen.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd < 1 || r.implied_value_usd > 1e14) {
      throw new Error(`bad implied value for ${r.slug}`);
    }
    if (i === 0) firstValue = r.implied_value_usd;
    if (i > 0 && r.implied_value_usd > rows[i - 1]!.implied_value_usd) {
      throw new Error(`value rises at rank ${r.rank}`);
    }
    if (r.implied_value_usd !== firstValue) allEqual = false;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      throw new Error(`farm_steps count ${r.farm_steps.length} for ${r.slug}`);
    }
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) throw new Error(`farm step length ${t.length} for ${r.slug}`);
      if (s.includes('{name}') || s.includes('{chain}') || s.includes('{stake}')) {
        throw new Error(`unfilled placeholder in a farm step for ${r.slug}`);
      }
    }
    if (r.status === 0) {
      if (r.odds === null || r.odds < 0 || r.odds > 1) throw new Error(`bad odds for ${r.slug}`);
      if (r.verdict !== 'FARM' && r.verdict !== 'WATCH' && r.verdict !== 'SKIP') throw new Error(`bad verdict for ${r.slug}`);
      if (r.exposure_per_100_usd === null || r.net_per_hour_usd === null) throw new Error(`missing costed verdict for ${r.slug}`);
    }
  });
  if (allEqual) throw new Error('all implied values are equal: not a ranking');
}

function inputPath(): string {
  const flag = process.argv.indexOf('--input');
  if (flag !== -1 && process.argv[flag + 1] !== undefined) return process.argv[flag + 1]!;
  const env = process.env.MAKEFUN_INPUT_DIR;
  if (env !== undefined && env !== '') return env.endsWith('.json') ? env : join(env, 'snapshot.json');
  return '/input/snapshot.json';
}

function main(): void {
  const root = dirname(fileURLToPath(import.meta.url));
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const snap = JSON.parse(readFileSync(inputPath(), 'utf8')) as Snapshot;
  const books = (globalThis as unknown as { RADAR_PLAYBOOKS: Playbooks }).RADAR_PLAYBOOKS;
  const watchlist = new Set(snap.watchlist);

  // ---- radar-3 fit (§4a): two held-out tests, then the final fit on all
  // evidence, with per-category calibration shrinkage.
  const evidence = evidenceSet(snap);
  const even = evidence.filter((p) => slugHash(p.slug) % 2 === 0);
  const odd = evidence.filter((p) => slugHash(p.slug) % 2 === 1);
  const testA = heldOutTest(even, odd, snap, 0);
  const testB = heldOutTest(odd, even, snap, 1);
  const fitEven = fitMultiples(even);
  const gridEven = gridSearch(even, snap, fitEven);
  const fitOdd = fitMultiples(odd);
  const gridOdd = gridSearch(odd, snap, fitOdd);
  const finalFitRaw = fitMultiples(evidence);
  const calibration = calibrate(
    evidence,
    snap,
    [
      { train: even, test: odd, fit: fitEven, wM: gridEven.wM, wA: gridEven.wA },
      { train: odd, test: even, fit: fitOdd, wM: gridOdd.wM, wA: gridOdd.wA },
    ],
    finalFitRaw,
  );
  const finalMultiples: Record<string, number> = {};
  for (const c of calibration) finalMultiples[c.category] = c.multiple;
  const finalFit: FittedMultiples = { base: finalFitRaw.base, multiples: finalMultiples, peers: finalFitRaw.peers };
  const finalGrid = gridSearch(evidence, snap, finalFit);
  const wM = finalGrid.wM;
  const wA = finalGrid.wA;

  const oddsTables = buildOddsTables(snap);

  // Section 1: plausible pre-token protocols, ranked by the model.
  const preToken = snap.protocols.filter((p) => !hasToken(p) && !cannotLaunch(p));
  const section1 = preToken
    .map((p) => {
      const age = ageYears(snap.as_of, p.listed_at);
      const { value, breakdown, multiple } = modelValue(p, age, finalFit, wM, wA);
      return { p, age, value, breakdown, multiple };
    })
    .sort((a, b) => b.value - a.value || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1))
    .slice(0, PRE_TOKEN_ROWS);

  // Section 2: pre-token but structurally unable to launch, by TVL.
  const section2 = snap.protocols
    .filter((p) => !hasToken(p) && cannotLaunch(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, TAIL_ROWS)
    .map((p) => ({ p, age: ageYears(snap.as_of, p.listed_at), value: Math.round(p.tvl_usd * NOMINAL_RATE), breakdown: { nominal: Math.round(p.tvl_usd * NOMINAL_RATE) }, multiple: null as number | null }));

  // Section 3: tokens already trading, by market cap — only rows whose
  // market cap the snapshot actually records, so the board never shows a
  // made-up capitalisation. Their ranking values are scaled into the range
  // below section 2's floor: the section is a reference tail, and a launched
  // token must never outrank a pre-token launch.
  const section2Floor = section2[section2.length - 1]!.value;
  const withMcap = snap.protocols
    .filter((p) => hasToken(p) && p.mcap_usd !== null)
    .sort((a, b) => b.mcap_usd! - a.mcap_usd! || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LAUNCHED_ROWS);
  const maxMcap = withMcap[0]!.mcap_usd!;
  const section3 = withMcap.map((p) => ({
    p,
    age: ageYears(snap.as_of, p.listed_at),
    value: Math.max(1, Math.round(((section2Floor - 1) * p.mcap_usd!) / maxMcap)),
    breakdown: { mcap: p.mcap_usd! },
    multiple: null as number | null,
  }));

  const picked = [
    ...section1.map((x) => ({ ...x, status: 0 as Status })),
    ...section2.map((x) => ({ ...x, status: 1 as Status })),
    ...section3.map((x) => ({ ...x, status: 2 as Status })),
  ];

  // Rank order is the claim, so enforce it: values never rise with rank.
  // The sections are built to already satisfy this (section 2's marker tops
  // out below section 1's floor, section 3 is capped by this pass); the pass
  // only ever shaves a dollar off an exact tie.
  for (let i = 1; i < picked.length; i++) {
    if (picked[i]!.value >= picked[i - 1]!.value) picked[i]!.value = picked[i - 1]!.value - 1;
    if (picked[i]!.value < 1) picked[i]!.value = 1;
  }

  const rows: Row[] = picked.map((x, i) => {
    const cat = x.p.category ?? 'DeFi';
    const livePeers = finalFit.peers[cat] ?? 0;
    const flags = integrityFlags(x.p, x.age, x.status, livePeers);
    let odds: number | null = null;
    let oddsLaunched: number | null = null;
    let oddsTotal: number | null = null;
    let verdict: Verdict = '—';
    let exposure: number | null = null;
    let netPerHour: number | null = null;
    let cost: number | null = null;
    let hours: number | null = null;
    if (x.status === 0) {
      const o = oddsFor(x.p, x.age, oddsTables);
      odds = round2(o.odds * 10000) / 10000;
      oddsLaunched = o.launched;
      oddsTotal = o.total;
      const c = costedVerdict(x.value, o.odds, x.p.tvl_usd, flags);
      exposure = c.exposurePer100;
      netPerHour = c.netPerHour;
      verdict = c.verdict;
      cost = farmCostUsd();
      hours = round2(farmHours() * 100) / 100;
    }
    return {
      slug: x.p.slug,
      name: x.p.name,
      rank: i + 1,
      implied_value_usd: x.value,
      farm_steps: farmSteps(x.p, x.status, books, x.age),
      category: cat,
      chains: x.p.chains,
      tvl_usd: x.p.tvl_usd,
      change_7d: x.p.change_7d,
      age_years: x.age,
      status: x.status,
      mcap_usd: x.p.mcap_usd,
      value_breakdown: x.breakdown,
      fitted_multiple: x.multiple,
      lane: laneOf(cat),
      odds,
      odds_launched: oddsLaunched,
      odds_total: oddsTotal,
      verdict,
      integrity_flags: flags,
      exposure_per_100_usd: exposure,
      net_per_hour_usd: netPerHour,
      farm_cost_usd: cost,
      farm_hours: hours,
    };
  });

  const covered = rows.filter((r) => watchlist.has(r.slug)).length;
  if (covered !== watchlist.size) throw new Error(`watchlist coverage ${covered}/${watchlist.size}`);
  if (rows.length < 100 || rows.length > 4000) throw new Error(`row count ${rows.length}`);

  // Second pass over the rows before anything is written: a board whose
  // ranks, values or farm steps break the gate is worse than no board.
  validateRows(rows, snap);

  // Lane summary strip, from the board rows and the snapshot's categories.
  const laneSummary = LANES.map((lane) => {
    const cats = lane.name === 'Apps & Infrastructure'
      ? [...new Set(snap.protocols.map((p) => p.category ?? 'DeFi'))].filter((c) => laneOf(c) === lane.name)
      : lane.categories;
    const protocols = snap.protocols.filter((p) => laneOf(p.category ?? 'DeFi') === lane.name).length;
    const laneRows = rows.filter((r) => r.lane === lane.name);
    const farmable = laneRows.filter((r) => r.verdict === 'FARM').length;
    const medImplied = laneRows.length > 0 ? Math.round(median(laneRows.map((r) => r.implied_value_usd))) : 0;
    return { name: lane.name, categories: cats, protocols, rows: laneRows.length, farmable, medianImplied: medImplied };
  });
  const farmableCount = rows.filter((r) => r.verdict === 'FARM').length;
  const integrityCounts: Record<string, number> = {};
  for (const r of rows) for (const f of r.integrity_flags) integrityCounts[f] = (integrityCounts[f] ?? 0) + 1;

  const validation = {
    model: {
      base: finalFit.base,
      momentumK: wM,
      ageK: wA,
      multiples: finalFit.multiples,
      peers: finalFit.peers,
      shrunk: Object.fromEntries(calibration.filter((c) => c.shrunk).map((c) => [c.category, true])),
    },
    tests: [testA, testB],
    calibration,
    lanes: laneSummary,
    thresholds: {
      farmOddsMin: FARM_ODDS_MIN,
      farmExposureMinUsd: FARM_EXPOSURE_MIN_USD,
      skipOddsMax: SKIP_ODDS_MAX,
      holdWeeks: HOLD_WEEKS,
      gasSetupUsd: GAS_SETUP_USD,
      gasWeeklyUsd: GAS_WEEKLY_USD,
      setupMinutes: SETUP_MINUTES,
      weeklyMinutes: WEEKLY_MINUTES,
      bucketMinN: BUCKET_MIN_N,
    },
    oddsGlobalRate: round2(oddsTables.globalRate * 10000) / 10000,
    oddsCatRate: Object.fromEntries(Object.keys(oddsTables.catRate).map((c) => [c, round2(oddsTables.catRate[c]! * 10000) / 10000])),
    oddsBuckets: Object.fromEntries(
      [...oddsTables.buckets.entries()].map(([k, b]) => [k, { n: b.n, launched: b.launched }]),
    ),
    farmableCount,
    integrityCounts,
    evidenceN: evidence.length,
  };

  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(outDir, 'dashboard'), { recursive: true });
  mkdirSync(join(outDir, 'screenshots'), { recursive: true });

  writeFileSync(join(outDir, 'board.json'), JSON.stringify({ rows }, null, 2) + '\n', 'utf8');

  // The dashboard's data, beside the page, as compact arrays (see app.js for
  // the column order). Named z-data.js so it sorts last in the dossier text
  // and the page's own source is shown whole before it.
  const dataRows = rows.map((r) => [
    r.slug,
    r.name,
    r.category,
    r.chains[0] ?? null,
    r.chains[1] ?? null,
    r.chains.length,
    r.tvl_usd,
    r.change_7d,
    r.age_years,
    r.implied_value_usd,
    r.status,
    r.mcap_usd,
    r.odds,
    r.odds_launched,
    r.odds_total,
    r.verdict,
    r.integrity_flags.join(','),
    r.lane,
    r.fitted_multiple,
    r.exposure_per_100_usd,
    r.net_per_hour_usd,
  ]);
  const dataJs =
    'globalThis.RADAR_DATA = ' +
    JSON.stringify({
      asOf: snap.as_of,
      totalProtocols: snap.protocols.length,
      watchlistCount: watchlist.size,
      validation,
      rows: dataRows,
    }) +
    ';\n';
  writeFileSync(join(outDir, 'dashboard', 'z-data.js'), dataJs, 'utf8');

  cpSync(join(root, 'dashboard'), join(outDir, 'dashboard'), { recursive: true, filter: (src) => !src.endsWith('z-data.js') });
  if (existsSync(join(root, 'screenshots'))) {
    for (const f of readdirSync(join(root, 'screenshots'))) {
      cpSync(join(root, 'screenshots', f), join(outDir, 'screenshots', f));
    }
  }

  const dossier = buildDossier(outDir, { text_max_bytes: 65536 });
  writeFileSync(join(outDir, 'dossier.json'), dossier);

  process.stderr.write(
    `token-radar v5: ${rows.length} rows, top value ${fmtUsd(rows[0]!.implied_value_usd)} (${rows[0]!.slug}), ` +
      `watchlist ${covered}/${watchlist.size}, base ${finalFit.base}, w_m ${wM}, w_a ${wA}, ` +
      `held-out A ${testA.medianPctErr}% / B ${testB.medianPctErr}%, farmable ${farmableCount}, dossier ${dossier.length} bytes\n`,
  );
}

main();
