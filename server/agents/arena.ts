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
const runId = await mlflow.startRun('worldwar-arena', `arena-${lineup.length}way`, {
  lineup: lineup.join(','),
  episodes: EPISODES,
  steps: STEPS,
  obsDim: OBS_DIM,
  nMacros: N_MACROS,
});

const totals = new Map<string, { score: number; wins: number; episodes: number }>();
for (const spec of lineup) totals.set(spec, { score: 0, wins: 0, episodes: 0 });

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
    t.score += finals[i];
    t.episodes++;
    if (i === winner) t.wins++;
  });
  console.log(`  ep${ep}: ${seats.map((s, i) => `${s}=${finals[i].toFixed(0)}${i === winner ? ' 🏆' : ''}`).join(' · ')}`);
  await mlflow.logMetrics(
    runId,
    Object.fromEntries(seats.map((s, i) => [`score_${s.replace(/[^a-zA-Z0-9_]/g, '_')}`, finals[i]])),
    ep,
  );
  await env.close();
}

const board = [...totals.entries()]
  .map(([spec, t]) => ({ spec, avg: t.episodes ? t.score / t.episodes : 0, wins: t.wins, episodes: t.episodes }))
  .sort((a, b) => b.avg - a.avg);
console.log('\nLEADERBOARD (avg score · wins):');
board.forEach((r, i) => console.log(`  ${i + 1}. ${r.spec}  ${r.avg.toFixed(1)} avg · ${r.wins}/${r.episodes} wins`));
await mlflow.logMetrics(
  runId,
  Object.fromEntries(board.map((r) => [`final_avg_${r.spec.replace(/[^a-zA-Z0-9_]/g, '_')}`, r.avg])),
);
await mlflow.endRun(runId);

const outDir = join(dirname(fileURLToPath(import.meta.url)), 'results');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `arena-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(outFile, JSON.stringify({ lineup, episodes: EPISODES, steps: STEPS, board }, null, 2));
console.log(`results → ${outFile}`);
process.exit(0);
