/**
 * EVOLUTION (step 4): breed macro-policies with a genetic algorithm.
 *
 * A genome is one preference weight per macro action. Each turn the policy
 * tries macros in (weight + jitter) order and plays the first applicable one —
 * so a genome IS a personality: high raid weight = warmonger, high truce
 * weight = diplomat. Nobody designs the winner; tournaments select it.
 *
 *   npx tsx agents/evolve.ts --pop 12 --generations 5 --steps 30
 *
 * Fitness = WorldWarEnv final score. Top half survives, children are
 * crossover + gaussian mutation, the champion is preserved (elitism).
 * Curves → MLflow 'worldwar-evolve'; champion → agents/results/best-genome.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientMsg } from '../../shared/types.ts';
import { WorldWarEnv } from './env.ts';
import { Mlflow } from './mlflow.ts';
import { metaParams, runMeta } from './meta.ts';
import { PERSONAS, type Memory } from './personas.ts';
import { MACROS, N_MACROS, mulberry, type Policy } from './policy.ts';

/** One preference weight per macro (0..1). */
export type Genome = number[];

export function genomePolicy(genome: Genome, seed: number, name = 'genome'): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  return {
    name,
    decide(obs): ClientMsg | null {
      if (!obs.me.cities.length) return PERSONAS.farmer(obs, rng, mem);
      // Try macros in preference order (weights + exploration noise). The
      // jitter is drawn ONCE per decision, then sorted — RNG inside a sort
      // comparator makes the ordering inconsistent.
      const keys = genome.map((w) => w + rng() * 0.15);
      const order = MACROS.map((_, i) => i).sort((a, b) => keys[b] - keys[a]);
      for (const i of order) {
        if (MACROS[i].name === 'idle') continue;
        const action = MACROS[i].apply(obs, rng, mem);
        if (action) return action;
      }
      return null;
    },
  };
}

const randGenome = (rng: () => number): Genome => Array.from({ length: N_MACROS }, () => rng());
const crossover = (a: Genome, b: Genome, rng: () => number): Genome => a.map((x, i) => (rng() < 0.5 ? x : b[i]));
const mutate = (g: Genome, rng: () => number, sigma = 0.15): Genome =>
  g.map((x) => Math.max(0, Math.min(1, x + (rng() * 2 - 1) * sigma)));

async function main() {
  const arg = (name: string, def: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : def;
  };
  const POP = Number(arg('pop', '12'));
  const GENS = Number(arg('generations', '5'));
  const STEPS = Number(arg('steps', '30'));
  const SEATS = 4;

  const rng = mulberry(0xe701);
  let population: { genome: Genome; fitness: number }[] = Array.from({ length: POP }, () => ({
    genome: randGenome(rng),
    fitness: 0,
  }));

  const mlflow = new Mlflow();
  const META = runMeta();
  const runId = await mlflow.startRun('worldwar-evolve', `ga-pop${POP}`, {
    pop: POP,
    generations: GENS,
    steps: STEPS,
    nMacros: N_MACROS,
    ...metaParams(META),
  });

  console.log(`evolve: pop=${POP}, ${GENS} generations, ${STEPS} steps/episode`);
  for (let gen = 0; gen < GENS; gen++) {
    // Evaluate in groups of SEATS sharing one world (co-evolution: fitness is
    // relative to other genomes, not to scripted bots).
    for (let g = 0; g < population.length; g += SEATS) {
      const group = population.slice(g, g + SEATS);
      const env = new WorldWarEnv({ players: group.length, maxSteps: STEPS, epochMs: 900, logical: true });
      const policies = group.map((m, i) => genomePolicy(m.genome, 0x9e0 + gen * 971 + g + i));
      let obs = await env.reset();
      for (;;) {
        const actions = await Promise.all(policies.map((p, i) => p.decide(obs[i])));
        const r = await env.step(actions);
        obs = r.obs;
        if (r.done) break;
      }
      const finals = env.finalScores();
      group.forEach((m, i) => (m.fitness = finals[i]));
      await env.close();
    }

    population.sort((a, b) => b.fitness - a.fitness);
    const best = population[0].fitness;
    const mean = population.reduce((s, m) => s + m.fitness, 0) / population.length;
    console.log(`  gen ${gen}: best=${best.toFixed(1)} mean=${mean.toFixed(1)} champion=[${population[0].genome.map((x) => x.toFixed(2)).join(',')}]`);
    await mlflow.logMetrics(runId, { best, mean }, gen);

    if (gen < GENS - 1) {
      const parents = population.slice(0, Math.max(2, Math.floor(POP / 2)));
      const next = [{ genome: population[0].genome, fitness: 0 }]; // elitism
      while (next.length < POP) {
        const a = parents[Math.floor(rng() * parents.length)].genome;
        const b = parents[Math.floor(rng() * parents.length)].genome;
        next.push({ genome: mutate(crossover(a, b, rng), rng), fitness: 0 });
      }
      population = next;
    }
  }

  const outDir = join(dirname(fileURLToPath(import.meta.url)), 'results');
  mkdirSync(outDir, { recursive: true });
  const champion = population[0].genome;
  const labeled = Object.fromEntries(MACROS.map((m, i) => [m.name, Math.round(champion[i] * 100) / 100]));
  writeFileSync(join(outDir, 'best-genome.json'), JSON.stringify(champion));
  writeFileSync(join(outDir, 'best-genome-labeled.json'), JSON.stringify(labeled, null, 2));
  console.log(`champion personality: ${JSON.stringify(labeled)}`);
  console.log(`saved → ${join(outDir, 'best-genome.json')} (feed to arena with --genome)`);
  await mlflow.endRun(runId);
  process.exit(0);
}

if (process.argv[1]?.endsWith('evolve.ts')) await main();
