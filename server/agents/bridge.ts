/**
 * RL bridge (step 3): exposes WorldWar as a line-based JSON environment on
 * stdin/stdout so Python (Gymnasium/PyTorch) can train against it without
 * knowing anything about the game protocol.
 *
 * Seat 0 is the learner (actions arrive as MACRO indices); the other seats are
 * scripted opponents stepped internally. All diagnostics go to stderr —
 * stdout carries ONLY protocol lines.
 *
 *   → {"cmd":"reset"}                ← {"obs":[...24 floats], "n_actions":16}
 *   → {"cmd":"step","action":7}      ← {"obs":[...], "reward":1.3, "done":false}
 *   → {"cmd":"close"}                ← (exit)
 *
 * Spawned by agents/py/worldwar_env.py; runnable manually for debugging.
 */
import { createInterface } from 'node:readline';
import { WorldWarEnv } from './env.ts';
import type { Memory } from './personas.ts';
import { PERSONAS } from './personas.ts';
import { encodeObs, goalPolicy, legalMask, MACROS, mulberry, N_MACROS, OBS_DIM, personaPolicy, type Policy } from './policy.ts';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const OPPONENTS = arg('opponents', 'persona:farmer,persona:trader,goals:ladder').split(',').filter(Boolean);
const STEPS = Number(arg('steps', '60'));
const EPOCH_MS = Number(arg('epoch', '350'));
const SPEED = Number(arg('speed', '20000'));

function makeOpponent(spec: string, seed: number): Policy {
  if (spec.startsWith('persona:')) return personaPolicy(spec.slice(8) as never, seed);
  if (spec === 'goals:ladder') return goalPolicy(seed);
  throw new Error(`unknown opponent: ${spec}`);
}

let env: WorldWarEnv | null = null;
let opponents: Policy[] = [];
let learnerRng = mulberry(0x1ea51);
let learnerMem: Memory = {};
let lastObs: ReturnType<WorldWarEnv['finalScores']> extends never ? never : Awaited<ReturnType<WorldWarEnv['reset']>> = [];
let episode = 0;

const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

async function reset() {
  if (env) await env.close();
  episode++;
  env = new WorldWarEnv({ players: 1 + OPPONENTS.length, maxSteps: STEPS, epochMs: EPOCH_MS, gameSpeed: SPEED, logical: true });
  opponents = OPPONENTS.map((s, i) => makeOpponent(s, 0xbeef + episode * 97 + i));
  learnerRng = mulberry(0x1ea51 + episode);
  learnerMem = {};
  lastObs = await env.reset();
  out({ obs: encodeObs(lastObs[0]), mask: legalMask(lastObs[0], learnerMem), n_actions: N_MACROS, obs_dim: OBS_DIM, seats: 1 + OPPONENTS.length });
}

async function step(actionIdx: number) {
  if (!env) throw new Error('reset first');
  const idx = Math.max(0, Math.min(N_MACROS - 1, Math.floor(actionIdx)));
  const learnerAction = lastObs[0].me.cities.length
    ? MACROS[idx].apply(lastObs[0], learnerRng, learnerMem)
    : PERSONAS.farmer(lastObs[0], learnerRng, learnerMem); // must found before macros mean anything
  const oppActions = await Promise.all(opponents.map((p, i) => p.decide(lastObs[i + 1])));
  const r = await env.step([learnerAction, ...oppActions], [idx]);
  lastObs = r.obs;
  out({ obs: encodeObs(lastObs[0]), mask: legalMask(lastObs[0], learnerMem), reward: r.rewards[0], done: r.done, rejected: r.rejected[0] });
}

const rl = createInterface({ input: process.stdin });
console.error(`[bridge] ready — opponents: ${OPPONENTS.join(', ')}, ${STEPS} steps @ ${EPOCH_MS}ms, speed ${SPEED}x`);
rl.on('line', (line) => {
  let msg: { cmd: string; action?: number };
  try {
    msg = JSON.parse(line);
  } catch {
    return out({ error: 'bad json' });
  }
  const run = async () => {
    if (msg.cmd === 'reset') await reset();
    else if (msg.cmd === 'step') await step(msg.action ?? 0);
    else if (msg.cmd === 'close') {
      if (env) await env.close();
      process.exit(0);
    } else out({ error: `unknown cmd ${msg.cmd}` });
  };
  run().catch((err) => {
    console.error('[bridge] error:', err);
    out({ error: String(err) });
  });
});
