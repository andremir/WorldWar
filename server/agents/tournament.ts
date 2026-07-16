/**
 * Self-play tournament: the four personas fight over fresh worlds; scores go
 * to the console, a JSON file, and MLflow (experiment "worldwar-tournament").
 *
 *   npx tsx agents/tournament.ts --episodes 3 --steps 40
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorldWarEnv } from './env.ts';
import { PERSONAS, type Memory, type PersonaName } from './personas.ts';
import { Mlflow } from './mlflow.ts';
import { metaParams, runMeta } from './meta.ts';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const EPISODES = Number(arg('episodes', '3'));
const STEPS = Number(arg('steps', '40'));
const LINEUP: PersonaName[] = ['farmer', 'trader', 'warlord', 'turtle'];

const mulberry = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const mlflow = new Mlflow();
const wins: Record<PersonaName, number> = { farmer: 0, trader: 0, warlord: 0, turtle: 0 };
const allEpisodes: Record<string, unknown>[] = [];

console.log(`tournament: ${EPISODES} episodes × ${STEPS} steps — lineup: ${LINEUP.join(', ')}`);
for (let ep = 0; ep < EPISODES; ep++) {
  const env = new WorldWarEnv({ players: LINEUP.length, maxSteps: STEPS, logical: true, preserveArtifacts: true });
  const runId = await mlflow.startRun('worldwar-tournament', `episode-${ep}`, {
    lineup: LINEUP.join(','),
    steps: STEPS,
    gameSpeed: env.gameSpeed,
    epochMs: env.epochMs,
    ...metaParams(runMeta({ gameSpeed: env.gameSpeed })),
  });
  const rngs = LINEUP.map((_, i) => mulberry(0x7007 + ep * 97 + i));
  const mems: Memory[] = LINEUP.map(() => ({}));
  let obs = await env.reset();
  const totals = LINEUP.map(() => 0);
  for (let step = 0; ; step++) {
    const actions = LINEUP.map((name, i) => PERSONAS[name](obs[i], rngs[i], mems[i]));
    const r = await env.step(actions);
    obs = r.obs;
    r.rewards.forEach((x, i) => (totals[i] += x));
    if (step % 10 === 9) {
      await mlflow.logMetrics(
        runId,
        Object.fromEntries(LINEUP.map((name, i) => [`reward_${name}`, totals[i]])),
        step + 1,
      );
    }
    if (r.done) break;
  }
  const finals = env.finalScores();
  const ranked = LINEUP.map((name, i) => ({ name, score: finals[i] })).sort((a, b) => b.score - a.score);
  wins[ranked[0].name]++;
  console.log(
    `  ep${ep}: ${ranked.map((r, i) => `${i + 1}. ${r.name} ${r.score.toFixed(0)}`).join(' · ')} (episode WAL: ${env.walFile})`,
  );
  allEpisodes.push({ episode: ep, ranked, walFile: env.walFile, worldFile: env.worldFile });
  await mlflow.logMetrics(runId, Object.fromEntries(LINEUP.map((name, i) => [`final_${name}`, finals[i]])));
  await mlflow.endRun(runId);
  await env.close();
}

console.log(`\nleaderboard (episode wins): ${(Object.entries(wins) as [PersonaName, number][]).sort((a, b) => b[1] - a[1]).map(([n, w]) => `${n}=${w}`).join(' ')}`);
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'results');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `tournament-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(outFile, JSON.stringify({ lineup: LINEUP, episodes: allEpisodes, wins }, null, 2));
console.log(`results → ${outFile}`);
process.exit(0);
