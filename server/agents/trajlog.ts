/**
 * Trajectory logger — full (observation, action, outcome) capture so every
 * study doubles as an offline dataset (imitation learning, offline RL,
 * post-hoc behavior analysis).
 *
 * Enable with TRAJ_LOG=<path.jsonl>. Record kinds:
 *   meta     — one line per process: argv, sample rate, pid (git/rules/speed
 *              stamps live in the paired MLflow run via meta.ts runMeta)
 *   decision — policy chose an action: obs vector (32-dim), policy name, action
 *   act      — an action attempt hit the server: payload, ok/error, rtt
 *   step     — gym env transition: obs vector, reward, step index
 *
 * TRAJ_SAMPLE=<0..1> downsamples decision/step records (act records are always
 * kept — they are the ground-truth event log). Buffered appends; a lost tail
 * on hard crash beats stalling 2,000 agents on fsync.
 */
import { appendFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';

const path = () => process.env.TRAJ_LOG ?? '';
const SAMPLE = Number(process.env.TRAJ_SAMPLE ?? 1);

let buf: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let draining = false;
let metaWritten = false;

export const trajEnabled = () => path() !== '';

export function trajRecord(rec: Record<string, unknown>, sampleable = false) {
  if (!path()) return;
  if (sampleable && SAMPLE < 1 && Math.random() > SAMPLE) return;
  if (!metaWritten) {
    metaWritten = true;
    buf.push(
      JSON.stringify({
        k: 'meta',
        t: Date.now(),
        argv: process.argv.slice(2),
        sample: SAMPLE,
        pid: process.pid,
      }),
    );
  }
  buf.push(JSON.stringify(rec));
  if (buf.length >= 5000) void drain();
  else if (!timer) timer = setTimeout(() => void drain(), 1500);
}

async function drain() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (draining || !buf.length) return;
  draining = true;
  const lines = buf.join('\n') + '\n';
  buf = [];
  try {
    await appendFile(path(), lines);
  } catch {
    // Disk trouble must never take down a study; the WAL still has world truth.
  }
  draining = false;
  if (buf.length && !timer) timer = setTimeout(() => void drain(), 200);
}

process.on('beforeExit', () => void drain());
// process.exit() skips beforeExit — a synchronous last-chance drain makes
// sure arena/swarm/evolve (which exit explicitly) never lose the tail.
process.on('exit', () => {
  if (!buf.length) return;
  try {
    appendFileSync(path(), buf.join('\n') + '\n');
    buf = [];
  } catch {
    /* going down anyway */
  }
});

/** Round an obs vector for compact JSON (3 decimals keeps RL fidelity). */
export const r3 = (v: number[]) => v.map((x) => Math.round(x * 1000) / 1000);
