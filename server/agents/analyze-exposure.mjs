#!/usr/bin/env node
/**
 * Exposure-experiment analysis: join treatment assignments (swarm run.json)
 * against per-player outcomes in the server research ledger (RESEARCH=1
 * research.jsonl), then report effect sizes with confidence intervals.
 *
 *   node agents/analyze-exposure.mjs <run.json> <ledger.jsonl> [out.json] \
 *        [--run <ledgerRunId>] [--warmup-sec <N>]
 *
 * Outcomes are per-player booleans read ONLY from real game-event kinds:
 *   diplo_propose  a proposed any diplomacy (tribute/truce/peace)
 *   alliance       a created or joined an alliance
 *   trades         a participated in a market_trade (as buyer OR seller)
 *   battle         a was in a battle (as attacker OR defender)
 * Deliberately NOT measured here (no such research-ledger event kind exists):
 *   outposts, attacks_tried — those require the swarm-side counts file, not the
 *   ledger. Earlier versions mislabelled caravan `delivery`/`delivered` (a
 *   client-sync event) as "trades"; that produced a spurious 100% and is gone.
 *
 * IMPORTANT — statistical caveat: all agents share ONE world and interfere
 * (proposals, wars, prices, congestion). The two-proportion z below assumes
 * independent observations and no interference (SUTVA), so its p-value is a
 * within-world descriptive contrast, NOT a valid networked-system test. Treat
 * a non-significant result as "no effect detected at this power," never as
 * proven equivalence. The reported CI bounds the difference under that same
 * naive model. For a real network claim, run many independent worlds and use
 * cluster / randomization-inference analysis (see analyze-multiworld.mjs).
 */
import { readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const flag = (name, def = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const positionals = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
const [runPath, ledgerPath, outPath] = positionals;
const RUN_FILTER = flag('--run');
const WARMUP_SEC = Number(flag('--warmup-sec', '0'));
if (!runPath || !ledgerPath) {
  console.error('usage: node agents/analyze-exposure.mjs <run.json> <ledger.jsonl> [out.json] [--run <id>] [--warmup-sec <N>]');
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

const OUTCOMES = ['diplo_propose', 'alliance', 'trades', 'battle'];
const rows = new Map();
for (const pid of assign.keys()) rows.set(pid, Object.fromEntries(OUTCOMES.map((k) => [k, 0])));
const mark = (pid, key) => { const r = rows.get(pid); if (r) r[key] = 1; };

// ---- ingest ledger, guarding run-id and warm-up window ----
const lines = readFileSync(ledgerPath, 'utf8').split('\n');
const runIds = new Set();
let firstT = Infinity;
const events = [];
for (const line of lines) {
  if (!line) continue;
  let e;
  try { e = JSON.parse(line); } catch { continue; }
  if (RUN_FILTER && e.run !== RUN_FILTER) continue;
  if (e.run) runIds.add(e.run);
  if (typeof e.t === 'number') firstT = Math.min(firstT, e.t);
  events.push(e);
}
if (!RUN_FILTER && runIds.size > 1) {
  console.error(`WARNING: ledger mixes ${runIds.size} server runs (${[...runIds].join(', ')}). Pass --run <id> to isolate one; results below pool them.`);
}
const cutoff = firstT === Infinity ? -Infinity : firstT + WARMUP_SEC * 1000;

let dropped = 0;
for (const e of events) {
  if (typeof e.t === 'number' && e.t < cutoff) { dropped++; continue; }
  const a = e.a, b = e.b;
  switch (e.kind) {
    case 'diplo_propose': mark(a, 'diplo_propose'); break;
    case 'alliance': if (e.d?.op === 'create' || e.d?.op === 'join') mark(a, 'alliance'); break;
    case 'market_trade': mark(a, 'trades'); mark(b, 'trades'); break; // buyer AND seller
    case 'battle': mark(a, 'battle'); mark(b, 'battle'); break;        // attacker AND defender
    default: break;
  }
}

// ---- statistics ----
const erf = (x) => {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
};
const normalCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));

/** Two-proportion pooled z (naive: assumes independence — see header caveat). */
function twoPropZ(x1, n1, x0, n0) {
  if (!n1 || !n0) return 0;
  const p = (x1 + x0) / (n1 + n0);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  return se === 0 ? 0 : (x1 / n1 - x0 / n0) / se;
}
/** 95% Wald CI on the risk difference p1 - p0 (unpooled SE). */
function riskDiffCI(x1, n1, x0, n0) {
  if (!n1 || !n0) return [0, 0];
  const p1 = x1 / n1, p0 = x0 / n0, d = p1 - p0;
  const se = Math.sqrt((p1 * (1 - p1)) / n1 + (p0 * (1 - p0)) / n0);
  return [d - 1.96 * se, d + 1.96 * se];
}
function trendZ(points) {
  const xs = [], ys = [];
  for (const p of points) for (let i = 0; i < p.n; i++) { xs.push(p.dose); ys.push(i < p.k ? 1 : 0); }
  if (xs.length < 3) return 0;
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  if (sxx === 0) return 0;
  const beta = sxy / sxx, a = my - beta * mx;
  let sse = 0;
  for (let i = 0; i < xs.length; i++) { const r = ys[i] - (a + beta * xs[i]); sse += r * r; }
  const seBeta = Math.sqrt((sse / (xs.length - 2)) / sxx);
  return seBeta === 0 ? 0 : beta / seBeta;
}

const isDose = treatments.some((t) => t.dose !== undefined);
const provenance = {
  ledger_runs: [...runIds],
  run_filter: RUN_FILTER ?? null,
  warmup_sec: WARMUP_SEC,
  events_dropped_by_warmup: dropped,
  caveat: 'One shared world → agents interfere (SUTVA violated). p-values are within-world descriptive contrasts, not networked-system tests. Non-significant ≠ equivalent.',
};

let summary;
if (isDose) {
  const doses = [...new Set(treatments.map((t) => t.dose))].sort((x, y) => x - y);
  const byDose = (d) => [...assign.entries()].filter(([, t]) => t.dose === d).map(([p]) => p);
  const rates = {}, counts = {};
  for (const d of doses) {
    const pids = byDose(d), n = pids.length;
    rates[d] = {}; counts[d] = { n };
    for (const key of OUTCOMES) {
      const k = pids.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0);
      rates[d][key] = n ? k / n : 0; counts[d][key] = k;
    }
  }
  const trend_z = {};
  for (const key of OUTCOMES) {
    trend_z[key] = trendZ(doses.map((d) => {
      const pids = byDose(d);
      return { dose: d, k: pids.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0), n: pids.length };
    }));
  }
  summary = { design: 'dose', provenance, counts, rates, trend_z };
} else {
  const treated = [...assign.entries()].filter(([, t]) => t.treated).map(([p]) => p);
  const control = [...assign.entries()].filter(([, t]) => !t.treated).map(([p]) => p);
  const outcomes = {};
  for (const key of OUTCOMES) {
    const kt = treated.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0);
    const kc = control.reduce((s, p) => s + (rows.get(p)?.[key] ?? 0), 0);
    const z = twoPropZ(kt, treated.length, kc, control.length);
    const [lo, hi] = riskDiffCI(kt, treated.length, kc, control.length);
    outcomes[key] = {
      treated: { k: kt, n: treated.length, rate: treated.length ? kt / treated.length : 0 },
      control: { k: kc, n: control.length, rate: control.length ? kc / control.length : 0 },
      risk_diff: (treated.length ? kt / treated.length : 0) - (control.length ? kc / control.length : 0),
      risk_diff_ci95: [lo, hi],
      z,
      p: 2 * (1 - normalCdf(Math.abs(z))),
    };
  }
  summary = { design: 'binary', provenance, n_treated: treated.length, n_control: control.length, outcomes };
}

const json = JSON.stringify(summary, null, 2);
if (outPath) { writeFileSync(outPath, json); console.error(`wrote ${outPath}`); }
console.log(json);
