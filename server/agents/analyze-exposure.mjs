#!/usr/bin/env node
/**
 * Exposure-experiment analysis: join treatment assignments (swarm run.json)
 * against per-player outcomes in the server research ledger (RESEARCH=1
 * research.jsonl), then compute two-proportion z-stats (binary treatment) or a
 * linear-trend z (dose-response).
 *
 *   node agents/analyze-exposure.mjs <run.json> <ledger.jsonl> [outSummary.json]
 *
 * Outcomes per player (each binary "did it ever happen"):
 *   diplo_propose | alliance | trades (any delivery credited to the player) |
 *   battle (any attack/battle) | outposts (any outpost claim)
 * Matches the schema of results/exposure{2,3,4}-summary.json.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const [runPath, ledgerPath, outPath] = process.argv.slice(2);
if (!runPath || !ledgerPath) {
  console.error('usage: node agents/analyze-exposure.mjs <run.json> <ledger.jsonl> [out.json]');
  process.exit(1);
}

const run = JSON.parse(readFileSync(runPath, 'utf8'));
const treatments = run.treatments ?? [];
if (!treatments.length) {
  console.error('run.json has no treatments[] — was --treat passed to the swarm?');
  process.exit(1);
}

// playerId -> assignment. Binary arm carries {treated}; dose arm carries {dose}.
const assign = new Map();
for (const t of treatments) if (t.playerId) assign.set(t.playerId, t);

// Per-player outcome booleans, seeded so every assigned player has a row even
// if they never acted (silence is a zero, not a missing sample).
const OUTCOMES = ['battle', 'attacks_tried', 'outposts', 'diplo_propose', 'trades', 'alliance'];
const rows = new Map();
for (const pid of assign.keys()) {
  rows.set(pid, Object.fromEntries(OUTCOMES.map((k) => [k, 0])));
}

const mark = (pid, key) => {
  const r = rows.get(pid);
  if (r) r[key] = 1;
};

const ledger = readFileSync(ledgerPath, 'utf8').split('\n');
for (const line of ledger) {
  if (!line) continue;
  let e;
  try { e = JSON.parse(line); } catch { continue; }
  const a = e.a; // acting player
  switch (e.kind) {
    case 'diplo_propose': mark(a, 'diplo_propose'); break;
    case 'alliance': if (e.d?.op === 'create' || e.d?.op === 'join') mark(a, 'alliance'); break;
    case 'delivery': case 'delivered': mark(a, 'trades'); break;
    case 'attack': mark(a, 'attacks_tried'); if (e.d?.outcome || e.d?.battle) mark(a, 'battle'); break;
    case 'battle': mark(a, 'battle'); mark(a, 'attacks_tried'); break;
    case 'outpost': mark(a, 'outposts'); break;
    default: break;
  }
}

// ---- statistics ----
const normalCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

/** Two-proportion z (treated vs control), pooled variance. */
function twoPropZ(x1, n1, x0, n0) {
  if (!n1 || !n0) return 0;
  const p1 = x1 / n1, p0 = x0 / n0;
  const p = (x1 + x0) / (n1 + n0);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  return se === 0 ? 0 : (p1 - p0) / se;
}

/** Linear-trend z: slope of outcome ~ dose, standardized (Wald). */
function trendZ(points) {
  // points: [{dose, k, n}]
  const N = points.reduce((s, p) => s + p.n, 0);
  if (!N) return 0;
  const xs = [], ys = [];
  for (const p of points) for (let i = 0; i < p.n; i++) { xs.push(p.dose); ys.push(i < p.k ? 1 : 0); }
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  if (sxx === 0) return 0;
  const beta = sxy / sxx;
  let sse = 0;
  const a = my - beta * mx;
  for (let i = 0; i < xs.length; i++) { const r = ys[i] - (a + beta * xs[i]); sse += r * r; }
  const sigma2 = sse / (xs.length - 2);
  const seBeta = Math.sqrt(sigma2 / sxx);
  return seBeta === 0 ? 0 : beta / seBeta;
}

const isDose = treatments.some((t) => t.dose !== undefined);
let summary;

if (isDose) {
  const doses = [...new Set(treatments.map((t) => t.dose))].sort((x, y) => x - y);
  const rates = {};
  for (const d of doses) {
    const pids = [...assign.entries()].filter(([, t]) => t.dose === d).map(([p]) => p);
    const n = pids.length;
    const rate = (k) => pids.reduce((s, p) => s + (rows.get(p)?.[k] ?? 0), 0) / (n || 1);
    rates[d] = { n, diplo: rate('diplo_propose'), alliance: rate('alliance'), trades: rate('trades') };
  }
  const trend_z = {};
  for (const key of ['diplo_propose', 'alliance', 'trades']) {
    const pts = doses.map((d) => {
      const pids = [...assign.entries()].filter(([, t]) => t.dose === d).map(([p]) => p);
      return { dose: d, k: pids.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0), n: pids.length };
    });
    trend_z[key === 'diplo_propose' ? 'diplo' : key] = trendZ(pts);
  }
  summary = { rates, trend_z };
} else {
  const treated = [...assign.entries()].filter(([, t]) => t.treated).map(([p]) => p);
  const control = [...assign.entries()].filter(([, t]) => !t.treated).map(([p]) => p);
  const outcomes = {};
  for (const key of OUTCOMES) {
    const xt = treated.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0);
    const xc = control.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0);
    const z = twoPropZ(xt, treated.length, xc, control.length);
    outcomes[key] = {
      treated_rate: treated.length ? xt / treated.length : 0,
      control_rate: control.length ? xc / control.length : 0,
      z,
      p: 2 * (1 - normalCdf(Math.abs(z))),
    };
  }
  summary = { n_treated: treated.length, n_control: control.length, outcomes };
}

const json = JSON.stringify(summary, null, 2);
if (outPath) { writeFileSync(outPath, json); console.error(`wrote ${outPath}`); }
console.log(json);
