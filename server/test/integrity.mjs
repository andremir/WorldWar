// Adversarial integrity suite:
//  1. Action receipts survive snapshot + restart (no double-apply on retry).
//  2. Recovery REFUSES corrupted WALs: malformed interior record, duplicate
//     sequence, and a gap after the snapshot all fail closed.
// Run: node test/integrity.mjs   (spawns its own throwaway servers)
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { WebSocket } from 'ws';

const PORT = 3881;
const DIR = 'data';
const WORLD = `${DIR}/integ-world.json`;
const WAL = `${DIR}/integ-wal.log`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (cond, desc) => {
  console.log(`${cond ? '✅' : '❌'} ${desc}`);
  if (!cond) failures++;
};

function clean() {
  for (const f of [WORLD, `${WORLD}.bak`, `${WORLD}.tmp`, WAL, `${WAL}.prev`]) {
    rmSync(f, { force: true });
  }
}

function startServer(extraEnv = {}) {
  const child = spawn('npx', ['tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      GAME_SPEED: '1000',
      GATEWAYS: '1',
      PATH_WORKERS: '0',
      ALLOW_TEST_AUTH: '1',
      ALLOW_FRESH_WORLD: '1',
      WORLD_FILE: WORLD,
      WAL_FILE: WAL,
      METRICS: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  return { child, log: () => log };
}

async function waitWs(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://localhost:${PORT}`);
      ws.on('open', () => {
        ws.close();
        resolve(true);
      });
      ws.on('error', () => resolve(false));
    });
    if (ok) return true;
    await sleep(400);
  }
  return false;
}

/** Connect + auth, returning helpers bound to one session. */
function session(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}`);
    const s = { ws, state: null, acks: new Map() };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', idToken: `test:integ:${name}@test.com`, name })));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'welcome') resolve(s);
      else if (m.type === 'state') s.state = m;
      else if (m.type === 'delta' && s.state) {
        // fold enough for city counting
        for (const c of m.upsert?.cities ?? []) {
          const i = s.state.world.cities.findIndex((x) => x.id === c.id);
          if (i === -1) s.state.world.cities.push(c);
          else s.state.world.cities[i] = c;
        }
        if (m.me) s.state.me = m.me;
      } else if (m.type === 'ack') s.acks.set(m.aid, m);
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 8000);
  });
}

const waitAck = async (s, aid, timeout = 10000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (s.acks.has(aid)) return s.acks.get(aid);
    await sleep(100);
  }
  throw new Error(`no ack for ${aid}`);
};

mkdirSync(DIR, { recursive: true });

// ---- 1. receipts survive snapshot + restart ----
clean();
{
  const srv = startServer();
  check(await waitWs(), 'server 1 up');
  const s = await session('Integrity');
  const found = { type: 'found', lat: 40.4, lng: -3.7, cityName: 'ReceiptCity', aid: 'integ-1' };
  s.ws.send(JSON.stringify(found));
  const ack1 = await waitAck(s, 'integ-1');
  check(ack1.ok === true, 'action applied and acked (first submission)');
  s.ws.close();
  srv.child.kill('SIGTERM'); // graceful: snapshot (with receipts) is written
  await sleep(1500);

  const srv2 = startServer({ ALLOW_FRESH_WORLD: '' });
  check(await waitWs(), 'server 2 recovered from snapshot');
  const s2 = await session('Integrity');
  for (let i = 0; i < 50 && !(s2.state?.me.cities ?? []).length; i++) await sleep(100);
  const citiesBefore = (s2.state?.me.cities ?? []).length;
  s2.ws.send(JSON.stringify(found)); // SAME aid after restart
  const ack2 = await waitAck(s2, 'integ-1');
  await sleep(800);
  const citiesAfter = (s2.state?.me.cities ?? []).length;
  check(ack2.ok === true, 'retried id returns original ok outcome');
  check(citiesBefore === 1 && citiesAfter === 1, `no double-apply across restart (cities: ${citiesBefore} → ${citiesAfter})`);
  s2.ws.close();
  srv2.child.kill('SIGKILL');
  await sleep(500);
}

// ---- 2. corrupted WALs fail closed ----
async function expectRefusal(desc, walContent) {
  clean();
  writeFileSync(WAL, walContent);
  const srv = startServer({ ALLOW_FRESH_WORLD: '1' });
  const exited = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), 15000);
    srv.child.on('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
  if (exited === null) srv.child.kill('SIGKILL');
  check(exited === 1, `${desc} → recovery refused (exit ${exited})`);
}

const entry = (q) => JSON.stringify({ q, t: 1, k: 'newp', u: { uid: `u${q}`, email: null, name: `P${q}` } });
await expectRefusal('malformed interior record', `${entry(1)}\nTHIS IS NOT JSON\n${entry(3)}\n`);
await expectRefusal('duplicate sequence number', `${entry(1)}\n${entry(1)}\n`);
await expectRefusal('gap after snapshot (starts at 5)', `${entry(5)}\n`);

clean();
if (failures) {
  console.log(`\n${failures} INTEGRITY CHECK(S) FAILED`);
  process.exit(1);
}
console.log('\nINTEGRITY TESTS PASSED');
process.exit(0);
