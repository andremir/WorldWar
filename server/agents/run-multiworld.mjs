#!/usr/bin/env node
/**
 * Multi-world exposure orchestrator (the corrected experiment #6 design).
 *
 * Runs many INDEPENDENT worlds (separate server processes, no cross-world
 * interference), each at a randomized viewport-treatment saturation, so we can
 * separate three estimands the single-world run #5 could not:
 *   - direct effect:   wide vs narrow agents WITHIN a world
 *   - spillover:       narrow agents in high- vs low-saturation worlds
 *   - world/total:     world-level diplomacy density vs saturation
 * Agents are paired across worlds by construction: agent i uses the same spawn
 * seed and persona in every world (swarm's mulberry(0xabc0+i)), so the only
 * thing that differs across a saturation sweep is exposure.
 *
 *   ANTHROPIC_API_KEY=... node agents/run-multiworld.mjs \
 *     [--exp mw1] [--sats 0,0.25,0.5,0.75,1] [--reps 2] [--agents 30] \
 *     [--stage 600] [--speed 600] [--batch 5] [--basePort 3801]
 *
 * Writes per-world: results/<exp>-w<i>-run.json, <exp>-w<i>-ledger.jsonl,
 * <exp>-w<i>-decisions.jsonl, plus results/<exp>-manifest.json. Analyze with
 * analyze-multiworld.mjs.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS = join(dirname(fileURLToPath(import.meta.url)), 'results');
mkdirSync(RESULTS, { recursive: true });

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const EXP = arg('exp', 'mw1');
const SATS = arg('sats', '0,0.25,0.5,0.75,1').split(',').map(Number);
const REPS = Number(arg('reps', '2'));
const AGENTS = Number(arg('agents', '30'));
const STAGE = Number(arg('stage', '600'));
const SPEED = Number(arg('speed', '600'));
const BATCH = Number(arg('batch', '5'));
const BASE_PORT = Number(arg('basePort', '3801'));
const DECIDE = Number(arg('decide', '900'));
const WARMUP = Number(arg('warmup', '20'));
const MODE = arg('mode', 'llm'); // 'goals'/'brain' etc. run free (no API) — for infra testing
const KEEP_LOGS = process.argv.includes('--keepLogs');

if (MODE === 'llm' && !process.env.ANTHROPIC_API_KEY && !process.env.META_API_KEY) {
  console.error('Set ANTHROPIC_API_KEY or META_API_KEY (source server/.env).');
  process.exit(1);
}

// Build the world list: reps worlds per saturation level.
const worlds = [];
let idx = 0;
for (const sat of SATS) for (let r = 0; r < REPS; r++) worlds.push({ idx: idx++, sat, rep: r });
console.log(`multiworld ${EXP}: ${worlds.length} worlds (${SATS.length} sats × ${REPS} reps), ${AGENTS} agents each, stage ${STAGE}s @ ${SPEED}x, batches of ${BATCH}`);

const rel = (p) => join('agents', 'results', p); // paths relative to SERVER_DIR for the swarm --declog/--out
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitExit(child) {
  return new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 0)));
}

async function waitServerReady(statsPort, timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`http://localhost:${statsPort}/stats`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  return false;
}

const running = new Set();
async function runWorld(w) {
  // Space ports by 2: each server binds PORT (ws) AND PORT+1 (stats http), so
  // consecutive worlds must be ≥2 apart or world N's stats port collides with
  // world N+1's game port (the bug that left every world but the last dead).
  const port = BASE_PORT + w.idx * 2;
  const statsPort = port + 1;
  const ledger = rel(`${EXP}-w${w.idx}-ledger.jsonl`);
  const runOut = rel(`${EXP}-w${w.idx}-run.json`);
  const declog = rel(`${EXP}-w${w.idx}-decisions.jsonl`);
  const tag = `w${w.idx}(sat=${w.sat})`;

  // detached: give the server its own process GROUP so teardown can SIGKILL the
  // whole tree (worker threads + gateway children). Killing just the parent
  // orphaned those workers, and they piled up across batches until batch 3's
  // servers couldn't start — the deterministic 3rd-batch failure.
  const srvLog = openSync(join(SERVER_DIR, rel(`${EXP}-w${w.idx}-server.log`)), 'w');
  const server = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    // NO_SAVE + a per-world WAL: each server loads the shared snapshot read-only
    // and never writes world.json/wal.log, so concurrent worlds can't corrupt
    // each other's saves (the real cause of the batch-startup failures).
    env: { ...process.env, RESEARCH: '1', RESEARCH_LOG: ledger, ALLOW_TEST_AUTH: '1', NO_SAVE: '1', WAL_FILE: join(SERVER_DIR, rel(`${EXP}-w${w.idx}-wal.log`)), GAME_SPEED: String(SPEED), PORT: String(port), STATS_PORT: String(statsPort) },
    stdio: ['ignore', srvLog, srvLog],
    detached: true,
  });
  running.add(server);
  const killTree = (sig) => { try { process.kill(-server.pid, sig); } catch { try { server.kill(sig); } catch { /* gone */ } } };
  if (!(await waitServerReady(statsPort))) {
    console.error(`  ${tag}: server never became ready on :${statsPort} — skipping`);
    killTree('SIGKILL'); running.delete(server);
    return { ...w, ok: false };
  }

  const swarm = spawn('npx', ['tsx', 'agents/swarm.ts',
    '--url', `ws://localhost:${port}`, '--mode', MODE,
    '--ramp', String(AGENTS), '--stage', String(STAGE),
    '--treat', `viewport:${w.sat}`, '--decide', String(DECIDE), '--warmup', String(WARMUP),
    '--uidPrefix', `${EXP}w${w.idx}_`, '--declog', declog, '--out', runOut,
  ], { cwd: SERVER_DIR, env: { ...process.env, GAME_SPEED: String(SPEED) }, stdio: 'ignore' });
  running.add(swarm);
  console.log(`  ${tag}: started (port ${port})`);
  await waitExit(swarm);
  running.delete(swarm);
  // Fully tear the server down (it spawns worker threads) and WAIT for it to
  // exit — a lingering server starves the next batch's startup (the bug that
  // killed batch 3: new servers couldn't bind within the readiness window).
  const serverGone = waitExit(server);
  killTree('SIGKILL'); // kill the whole group so no worker thread lingers
  await Promise.race([serverGone.then(() => true), sleep(6000).then(() => false)]);
  running.delete(server);
  try { closeSync(srvLog); } catch { /* already gone */ }
  await sleep(1500); // let the ledger flush before the next batch reuses resources
  const ok = existsSync(join(SERVER_DIR, runOut));
  // Under NO_SAVE the WAL never rotates, so the per-world wal.log is a COMPLETE
  // raw client-action stream — worth keeping for action-level ML studies. Keep
  // it (and the server log) when --keepLogs is set; otherwise clean up.
  if (ok && !KEEP_LOGS) {
    for (const f of [`${EXP}-w${w.idx}-server.log`, `${EXP}-w${w.idx}-wal.log`, `${EXP}-w${w.idx}-wal.log.bak`, `${EXP}-w${w.idx}-wal.log.prev`]) {
      try { rmSync(join(SERVER_DIR, rel(f))); } catch { /* not there */ }
    }
  }
  console.log(`  ${tag}: done${ok ? '' : ' (NO run file!)'}`);
  return { ...w, ok, port, ledger, runOut, declog };
}

process.on('SIGINT', () => {
  for (const c of running) { try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* gone */ } } }
  process.exit(1);
});

const results = [];
for (let i = 0; i < worlds.length; i += BATCH) {
  const batch = worlds.slice(i, i + BATCH);
  console.log(`batch ${i / BATCH + 1}/${Math.ceil(worlds.length / BATCH)}: worlds ${batch.map((w) => w.idx).join(',')}`);
  const done = await Promise.all(batch.map(runWorld));
  results.push(...done);
  if (i + BATCH < worlds.length) await sleep(5000); // settle between batches so servers fully release resources
}

const manifest = {
  exp: EXP, sats: SATS, reps: REPS, agents: AGENTS, stageSec: STAGE, gameSpeed: SPEED,
  decideGameMin: DECIDE, warmupGameMin: WARMUP, basePort: BASE_PORT,
  worlds: results.map((w) => ({ idx: w.idx, sat: w.sat, rep: w.rep, ok: w.ok, runOut: w.runOut, ledger: w.ledger, declog: w.declog })),
};
const manifestPath = join(RESULTS, `${EXP}-manifest.json`);
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
console.log(`\nmanifest → ${manifestPath}  (${results.filter((w) => w.ok).length}/${results.length} worlds ok)`);
console.log(`analyze: node agents/analyze-multiworld.mjs ${manifestPath}`);
