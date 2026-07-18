#!/usr/bin/env node
/**
 * Multi-world exposure analysis (experiment #6). Reads a run-multiworld
 * manifest and, treating each independent world as the unit of randomization,
 * estimates three things the single-world #5 could not separate:
 *
 *   direct    within-world wide−narrow diplomacy diff, averaged over worlds
 *             with both arms, with a CLUSTER SE (between-world spread) — valid
 *             because worlds don't interfere with each other.
 *   world     OLS of world-level diplomacy density on saturation, with a
 *             RANDOMIZATION-INFERENCE p-value (permute saturation across
 *             worlds) — makes no independence assumption about agents.
 *   spillover same regression restricted to NARROW agents: do untreated agents
 *             propose more when more of their world is treated?
 *
 * Also aggregates the decision logs for the mechanism record #5 lacked: stance
 * distribution by arm, mean prompt rival-count by arm, tokens, errors, cost.
 *
 *   node agents/analyze-multiworld.mjs <exp-manifest.json> [out.json]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const [manifestPath, outPath] = process.argv.slice(2);
if (!manifestPath) { console.error('usage: node agents/analyze-multiworld.mjs <manifest.json> [out.json]'); process.exit(1); }
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const abs = (p) => (p.startsWith('/') ? p : join(SERVER_DIR, p));

const OUTCOMES = ['diplo_propose', 'alliance', 'trades', 'battle'];

/** Per-player outcome booleans for one world's ledger (single server run → no
 * run-id mixing; warm-up already enforced agent-side before decisions began). */
function worldOutcomes(runPath, ledgerPath) {
  const run = JSON.parse(readFileSync(runPath, 'utf8'));
  const assign = new Map();
  for (const t of run.treatments ?? []) if (t.playerId) assign.set(t.playerId, t);
  const rows = new Map();
  for (const [pid, t] of assign) rows.set(pid, { treated: !!t.treated, persona: t.persona, ...Object.fromEntries(OUTCOMES.map((k) => [k, 0])) });
  const mark = (pid, key) => { const r = rows.get(pid); if (r) r[key] = 1; };
  for (const line of readFileSync(ledgerPath, 'utf8').split('\n')) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    switch (e.kind) {
      case 'diplo_propose': mark(e.a, 'diplo_propose'); break;
      case 'alliance': if (e.d?.op === 'create' || e.d?.op === 'join') mark(e.a, 'alliance'); break;
      case 'market_trade': mark(e.a, 'trades'); mark(e.b, 'trades'); break;
      case 'battle': mark(e.a, 'battle'); mark(e.b, 'battle'); break;
      default: break;
    }
  }
  return [...rows.values()];
}

// ---- ingest all worlds ----
const worlds = [];
for (const w of manifest.worlds) {
  if (!w.ok) continue;
  const runPath = abs(w.runOut), ledgerPath = abs(w.ledger);
  if (!existsSync(runPath) || !existsSync(ledgerPath)) continue;
  const agents = worldOutcomes(runPath, ledgerPath);
  const rate = (key, filt = () => true) => {
    const a = agents.filter(filt); return a.length ? a.filter((r) => r[key]).length / a.length : null;
  };
  worlds.push({
    idx: w.idx, sat: w.sat, n: agents.length,
    density: Object.fromEntries(OUTCOMES.map((k) => [k, rate(k)])),
    wide: Object.fromEntries(OUTCOMES.map((k) => [k, rate(k, (r) => r.treated)])),
    narrow: Object.fromEntries(OUTCOMES.map((k) => [k, rate(k, (r) => !r.treated)])),
    nWide: agents.filter((r) => r.treated).length, nNarrow: agents.filter((r) => !r.treated).length,
    declog: w.declog,
  });
}

// ---- statistics ----
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const erf = (x) => { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; };
const normalCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));

function ols(xs, ys) {
  const n = xs.length, mx = mean(xs), my = mean(ys);
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  if (sxx === 0) return { slope: 0, intercept: my, se: 0, t: 0, n };
  const slope = sxy / sxx, intercept = my - slope * mx;
  let sse = 0; for (let i = 0; i < n; i++) { const r = ys[i] - (intercept + slope * xs[i]); sse += r * r; }
  const se = n > 2 ? Math.sqrt((sse / (n - 2)) / sxx) : 0;
  return { slope, intercept, se, t: se ? slope / se : 0, n };
}

// Deterministic LCG so permutation p-values are reproducible without Math.random.
function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function permP(xs, ys, observedSlope, iters = 5000) {
  const rnd = lcg(0x9e3779b9);
  let ge = 0;
  const x = xs.slice();
  for (let it = 0; it < iters; it++) {
    for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; }
    if (Math.abs(ols(x, ys).slope) >= Math.abs(observedSlope) - 1e-12) ge++;
  }
  return (ge + 1) / (iters + 1); // add-one for a valid finite-sample p
}

const report = { exp: manifest.exp, worlds_used: worlds.length, by_outcome: {} };
for (const key of OUTCOMES) {
  // world-level (total) effect: density ~ saturation
  const wl = worlds.filter((w) => w.density[key] != null);
  const world = ols(wl.map((w) => w.sat), wl.map((w) => w.density[key]));
  world.perm_p = wl.length >= 3 ? permP(wl.map((w) => w.sat), wl.map((w) => w.density[key]), world.slope) : null;
  // spillover: narrow-agent density ~ saturation (worlds with narrow agents, sat<1)
  const sp = worlds.filter((w) => w.narrow[key] != null && w.sat < 1);
  const spill = sp.length >= 3 ? ols(sp.map((w) => w.sat), sp.map((w) => w.narrow[key])) : null;
  if (spill) spill.perm_p = permP(sp.map((w) => w.sat), sp.map((w) => w.narrow[key]), spill.slope);
  // direct effect: within-world wide−narrow, worlds with both arms
  const both = worlds.filter((w) => w.wide[key] != null && w.narrow[key] != null);
  const diffs = both.map((w) => w.wide[key] - w.narrow[key]);
  let direct = null;
  if (diffs.length) {
    const m = mean(diffs);
    const sd = diffs.length > 1 ? Math.sqrt(diffs.reduce((s, d) => s + (d - m) ** 2, 0) / (diffs.length - 1)) : 0;
    const se = diffs.length > 1 ? sd / Math.sqrt(diffs.length) : 0;
    const z = se ? m / se : 0;
    direct = { mean_diff: m, cluster_se: se, ci95: [m - 1.96 * se, m + 1.96 * se], z, p: 2 * (1 - normalCdf(Math.abs(z))), n_worlds: diffs.length };
  }
  report.by_outcome[key] = {
    world_effect: { slope: world.slope, se: world.se, t: world.t, perm_p: world.perm_p, n_worlds: world.n },
    spillover_narrow: spill ? { slope: spill.slope, se: spill.se, perm_p: spill.perm_p, n_worlds: spill.n } : null,
    direct_effect: direct,
  };
}

// ---- mechanism aggregation from decision logs ----
const mech = { calls: 0, ok: 0, err: 0, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0,
  stance_wide: {}, stance_narrow: {}, rivals_wide: [], rivals_narrow: [] };
for (const w of worlds) {
  const p = w.declog ? abs(w.declog) : null;
  if (!p || !existsSync(p)) continue;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    mech.calls++;
    if (d.ok === false) { mech.err++; continue; }
    mech.ok++;
    mech.inTok += d.inTokens || 0; mech.outTok += d.outTokens || 0;
    mech.cacheRead += d.cacheRead || 0; mech.cacheWrite += d.cacheWrite || 0;
    const bucket = d.treated ? 'stance_wide' : 'stance_narrow';
    if (d.stance) mech[bucket][d.stance] = (mech[bucket][d.stance] || 0) + 1;
    if (typeof d.rivals === 'number') (d.treated ? mech.rivals_wide : mech.rivals_narrow).push(d.rivals);
  }
}
mech.mean_rivals_wide = mech.rivals_wide.length ? mean(mech.rivals_wide) : null;
mech.mean_rivals_narrow = mech.rivals_narrow.length ? mean(mech.rivals_narrow) : null;
// Provider-aware pricing ($/Mtok). Read the provider from a world's run manifest.
const RATES = {
  anthropic: { in: 1, cacheRead: 0.1, cacheWrite: 1.25, out: 5 },
  meta: { in: 1.25, cacheRead: 0.15, cacheWrite: 0, out: 4.25 },
};
let provider = 'anthropic';
for (const w of manifest.worlds) {
  const rp = abs(w.runOut);
  if (existsSync(rp)) { try { provider = JSON.parse(readFileSync(rp, 'utf8')).manifest?.provider ?? provider; break; } catch { /* ignore */ } }
}
const r = RATES[provider] ?? RATES.anthropic;
mech.provider = provider;
mech.model = (() => { for (const w of manifest.worlds) { const rp = abs(w.runOut); if (existsSync(rp)) { try { return JSON.parse(readFileSync(rp, 'utf8')).manifest?.model ?? null; } catch { /* */ } } } return null; })();
mech.measured_cost_usd = (mech.inTok * r.in + mech.cacheRead * r.cacheRead + mech.cacheWrite * r.cacheWrite + mech.outTok * r.out) / 1e6;
delete mech.rivals_wide; delete mech.rivals_narrow;
report.mechanism = mech;
report.caveat = 'World is the unit of randomization; world-effect perm_p is assignment-based (no within-world independence assumed). direct_effect cluster_se uses between-world spread. Small #worlds → wide intervals; scale reps for power.';

const json = JSON.stringify(report, null, 2);
if (outPath) { writeFileSync(outPath, json); console.error(`wrote ${outPath}`); }
console.log(json);
