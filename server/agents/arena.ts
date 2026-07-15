/**
 * The ARENA (step 2): mixed tournaments where every AI paradigm competes in
 * the same worlds — personas, goal-ladder agents, random-macro baselines, and
 * (via --genome / --brain) evolved genomes or trained nets.
 *
 *   npx tsx agents/arena.ts --episodes 5 --steps 40
 *   npx tsx agents/arena.ts --lineup persona:warlord,goals:ladder,macro:random,persona:trader
 *   npx tsx agents/arena.ts --genome agents/results/best-genome.json   # adds genome:evolved
 *   npx tsx agents/arena.ts --brain agents/results/dqn.json            # adds dqn:trained
 *
 * Scores = WorldWarEnv reward (resources/cities/outposts/units/survival).
 * Leaderboard = average final score + episode wins across seat rotations
 * (seats rotate every episode so spawn position doesn't bias anyone).
 * Results → console + agents/results/arena-*.json + MLflow 'worldwar-arena'.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorldWarEnv } from './env.ts';
import { genomePolicy, type Genome } from './evolve.ts';
import { Mlflow } from './mlflow.ts';
import { metaParams, runMeta } from './meta.ts';
import { goalPolicy, personaPolicy, randomPolicy, macroPolicy, type Policy, OBS_DIM, N_MACROS } from './policy.ts';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const EPISODES = Number(arg('episodes', '5'));
const STEPS = Number(arg('steps', '40'));
const GENOME_FILE = arg('genome', '');
const BRAIN_FILE = arg('brain', '');

/** Instantiate a policy by name (seed varies per episode). */
function makePolicy(spec: string, seed: number): Policy {
  if (spec.startsWith('persona:')) return personaPolicy(spec.slice(8) as never, seed);
  if (spec === 'goals:ladder') return goalPolicy(seed);
  if (spec === 'macro:random') return randomPolicy(seed);
  if (spec === 'genome:evolved') {
    const g = JSON.parse(readFileSync(GENOME_FILE, 'utf8')) as Genome;
    return genomePolicy(g, seed, 'genome:evolved');
  }
  if (spec === 'dqn:trained') return dqnPolicy(seed);
  throw new Error(`unknown policy spec: ${spec}`);
}

/** Load a trained DQN exported by train_dqn.py (plain MLP weights as JSON). */
function dqnPolicy(seed: number): Policy {
  const net = JSON.parse(readFileSync(BRAIN_FILE, 'utf8')) as {
    w1: number[][]; b1: number[]; w2: number[][]; b2: number[];
  };
  if (net.w1[0].length !== OBS_DIM) {
    throw new Error(`brain expects obs_dim ${net.w1[0].length}, this build uses ${OBS_DIM} — retrain (agents/py/train_dqn.py)`);
  }
  const forward = (x: number[]): number => {
    const h = net.b1.map((b, j) => Math.max(0, b + net.w1[j].reduce((s, w, i) => s + w * x[i], 0)));
    const q = net.b2.map((b, a) => b + net.w2[a].reduce((s, w, j) => s + w * h[j], 0));
    let best = 0;
    for (let a = 1; a < q.length; a++) if (q[a] > q[best]) best = a;
    return best;
  };
  return macroPolicy('dqn:trained', (vec) => forward(vec), seed);
}

const lineup = arg('lineup', 'persona:farmer,persona:warlord,goals:ladder,macro:random').split(',');
if (GENOME_FILE && existsSync(GENOME_FILE) && !lineup.includes('genome:evolved')) lineup.push('genome:evolved');
if (BRAIN_FILE && existsSync(BRAIN_FILE) && !lineup.includes('dqn:trained')) lineup.push('dqn:trained');

const mlflow = new Mlflow();
const META = runMeta();
const runId = await mlflow.startRun('worldwar-arena', `arena-${lineup.length}way`, {
  lineup: lineup.join(','),
  episodes: EPISODES,
  steps: STEPS,
  obsDim: OBS_DIM,
  nMacros: N_MACROS,
  ...metaParams(META),
});

const totals = new Map<string, { scores: number[]; wins: number }>();
for (const spec of lineup) totals.set(spec, { scores: [], wins: 0 });
const elo = new Map<string, number>();
for (const spec of lineup) elo.set(spec, 1000);
const ELO_K = 24;

console.log(`arena: ${lineup.join(' vs ')} — ${EPISODES} episodes × ${STEPS} steps`);
for (let ep = 0; ep < EPISODES; ep++) {
  // Rotate seats so no paradigm owns a lucky spawn.
  const seats = lineup.map((_, i) => lineup[(i + ep) % lineup.length]);
  const policies = seats.map((spec, i) => makePolicy(spec, 0xa11ce + ep * 131 + i));
  const env = new WorldWarEnv({ players: seats.length, maxSteps: STEPS });
  let obs = await env.reset();
  for (;;) {
    const actions = await Promise.all(policies.map((p, i) => p.decide(obs[i])));
    const r = await env.step(actions);
    obs = r.obs;
    if (r.done) break;
  }
  const finals = env.finalScores();
  const winner = finals.indexOf(Math.max(...finals));
  seats.forEach((spec, i) => {
    const t = totals.get(spec)!;
    t.scores.push(finals[i]);
    if (i === winner) t.wins++;
  });
  // Elo: every seat pair is a head-to-head decided by final score.
  for (let i = 0; i < seats.length; i++) {
    for (let j = i + 1; j < seats.length; j++) {
      if (seats[i] === seats[j]) continue;
      const ra = elo.get(seats[i])!;
      const rb = elo.get(seats[j])!;
      const expA = 1 / (1 + 10 ** ((rb - ra) / 400));
      const scoreA = finals[i] === finals[j] ? 0.5 : finals[i] > finals[j] ? 1 : 0;
      elo.set(seats[i], ra + ELO_K * (scoreA - expA));
      elo.set(seats[j], rb + ELO_K * (expA - scoreA));
    }
  }
  console.log(`  ep${ep}: ${seats.map((s, i) => `${s}=${finals[i].toFixed(0)}${i === winner ? ' 🏆' : ''}`).join(' · ')}`);
  await mlflow.logMetrics(
    runId,
    Object.fromEntries(seats.map((s, i) => [`score_${s.replace(/[^a-zA-Z0-9_]/g, '_')}`, finals[i]])),
    ep,
  );
  await env.close();
}

const board = [...totals.entries()]
  .map(([spec, t]) => {
    const n = t.scores.length;
    const mean = n ? t.scores.reduce((a, b) => a + b, 0) / n : 0;
    const sd = n > 1 ? Math.sqrt(t.scores.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
    const ci95 = n > 1 ? (1.96 * sd) / Math.sqrt(n) : Infinity;
    return { spec, mean, ci95, elo: Math.round(elo.get(spec)!), wins: t.wins, episodes: n };
  })
  .sort((a, b) => b.elo - a.elo);
const PRELIM = EPISODES < 30;
console.log(`\nLEADERBOARD (Elo · mean ±95% CI · wins)${PRELIM ? '  [PRELIMINARY: <30 episodes — treat as directional]' : ''}`);
board.forEach((r, i) =>
  console.log(
    `  ${i + 1}. ${r.spec}  Elo ${r.elo} · ${r.mean.toFixed(1)} ±${Number.isFinite(r.ci95) ? r.ci95.toFixed(1) : '∞'} · ${r.wins}/${r.episodes} wins`,
  ),
);
// Honest overlap warning: adjacent ranks whose CIs overlap are NOT separable.
for (let i = 0; i + 1 < board.length; i++) {
  const a = board[i];
  const b = board[i + 1];
  if (Number.isFinite(a.ci95) && Number.isFinite(b.ci95) && Math.abs(a.mean - b.mean) < a.ci95 + b.ci95) {
    console.log(`  ⚠ ranks ${i + 1}–${i + 2} (${a.spec} vs ${b.spec}) are statistically inseparable at these sample sizes`);
  }
}
await mlflow.logMetrics(
  runId,
  Object.fromEntries(board.flatMap((r) => [
    [`final_mean_${r.spec.replace(/[^a-zA-Z0-9_]/g, '_')}`, r.mean],
    [`final_elo_${r.spec.replace(/[^a-zA-Z0-9_]/g, '_')}`, r.elo],
  ])),
);
await mlflow.endRun(runId);

const outDir = join(dirname(fileURLToPath(import.meta.url)), 'results');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `arena-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(outFile, JSON.stringify({ meta: META, preliminary: PRELIM, lineup, episodes: EPISODES, steps: STEPS, board }, null, 2));
console.log(`results → ${outFile}`);
process.exit(0);
