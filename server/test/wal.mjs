// Crash-recovery test for the WAL (Option A+ 2a gate):
// start a server, play actions, SIGKILL it before any snapshot, restart,
// and assert the empire survived via WAL replay alone.
//   node test/wal.mjs
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import WebSocket from 'ws';

const PORT = 4111;
const URL = `ws://localhost:${PORT}`;
const WORLD = 'data/wal-test-world.json';
const WAL = 'data/wal-test.log';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (cond, desc) => {
  console.log(`${cond ? '✅' : '❌'} ${desc}`);
  if (!cond) failures++;
};

function startServer() {
  // detached → own process group, so we can SIGKILL the whole tree (npx→tsx→node).
  const proc = spawn('npx', ['tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      GAME_SPEED: '100000',
      ALLOW_TEST_AUTH: '1',
      WORLD_FILE: WORLD,
      WAL_FILE: WAL,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: true,
  });
  let out = '';
  proc.stdout.on('data', (d) => {
    out += d.toString();
  });
  const ready = new Promise((resolve, reject) => {
    const iv = setInterval(() => {
      if (out.includes('WorldWar server on')) {
        clearInterval(iv);
        resolve();
      }
    }, 100);
    setTimeout(() => {
      clearInterval(iv);
      reject(new Error('server did not start: ' + out.slice(-500)));
    }, 30000);
  });
  const killTree = (sig) => {
    try {
      process.kill(-proc.pid, sig);
    } catch {}
  };
  return { proc, ready, getOut: () => out, killTree };
}

function connect(uid, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const store = { cities: new Map(), nodes: new Map() };
    const client = { ws, state: null, welcome: null, errors: [] };
    const rebuild = (now, me) => {
      client.state = {
        now,
        me,
        world: { cities: [...store.cities.values()], nodes: [...store.nodes.values()] },
      };
    };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', idToken: `test:${uid}:${uid}@t.com`, name })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') {
        client.welcome = msg;
        resolve(client);
      } else if (msg.type === 'state') {
        store.cities = new Map(msg.world.cities.map((c) => [c.id, c]));
        store.nodes = new Map(msg.world.nodes.map((n) => [n.id, n]));
        rebuild(msg.now, msg.me);
      } else if (msg.type === 'delta') {
        for (const c of msg.upsert.cities ?? []) store.cities.set(c.id, c);
        for (const n of msg.upsert.nodes ?? []) store.nodes.set(n.id, n);
        for (const id of msg.remove.cities ?? []) store.cities.delete(id);
        for (const id of msg.remove.nodes ?? []) store.nodes.delete(id);
        rebuild(msg.now, msg.me);
      } else if (msg.type === 'error') {
        client.errors.push(msg.message);
      }
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 5000);
  });
}

const waitFor = async (c, pred, desc, ms = 20000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (c.state && pred(c.state)) return;
    await sleep(200);
  }
  throw new Error(`timeout: ${desc}`);
};

// Fresh start.
for (const f of [WORLD, WAL, WAL + '.prev']) {
  try {
    rmSync(f);
  } catch {}
}

console.log('— phase 1: play, then crash —');
let server = startServer();
await server.ready;

const a = await connect('crash', 'Crash');
a.ws.send(JSON.stringify({ type: 'found', lat: 40.42, lng: -3.7, cityName: 'CrashCity' }));
await waitFor(a, (s) => s.me.cities.length === 1, 'city founded');
const cityId = a.state.me.cities[0].id;
a.ws.send(JSON.stringify({ type: 'upgrade', cityId, building: 'barracks' }));
await waitFor(a, (s) => s.me.cities[0].buildQueue || s.me.cities[0].buildings.barracks >= 1, 'barracks queued');
await waitFor(a, (s) => s.world.nodes.length > 0, 'nodes visible');
const nodesBefore = a.state.world.nodes.length;
check(nodesBefore > 0, `resource nodes spawned (${nodesBefore})`);
await sleep(1500); // let WAL appends flush (they flush per-drain; this is generous)

// The snapshot interval is 30 s — we crash long before it. Recovery must come from the WAL.
server.killTree('SIGKILL');
a.ws.close();
await sleep(1500); // let the port free up
console.log('server SIGKILLed before any snapshot');

console.log('— phase 2: restart and verify recovery —');
server = startServer();
await server.ready;

const b = await connect('crash', 'ShouldNotBeUsed');
check(b.welcome.name === 'Crash', 'player identity recovered from WAL');
await waitFor(b, (s) => s.me.cities.length === 1, 'city recovered');
check(b.state.me.cities[0].name === 'CrashCity', 'city name recovered');
check(b.state.me.cities[0].id === cityId, 'deterministic ids: same city id after replay');
await waitFor(b, (s) => s.me.cities[0].buildings.barracks >= 1, 'queued upgrade completed after recovery', 30000);
check(b.state.world.nodes.length === nodesBefore, `deterministic node spawns (${b.state.world.nodes.length} = ${nodesBefore})`);

b.ws.close();
server.killTree('SIGKILL');
await sleep(1500);

console.log('— phase 3: kill the INSTANT an action is acknowledged —');
// The brutal version of the durability claim: an ack means the action is on
// disk, so SIGKILL issued synchronously upon receiving the ack must never
// lose it. No sleeps, no grace period.
server = startServer();
await server.ready;
const c = await connect('crash2', 'AckCrash');
const ackOk = await new Promise((resolve) => {
  c.ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'ack' && m.aid === 'kill-1') {
      server.killTree('SIGKILL'); // die before this handler even returns
      resolve(m.ok);
    }
  });
  c.ws.send(JSON.stringify({ type: 'found', lat: 51.5, lng: -0.12, cityName: 'AckCity', aid: 'kill-1' }));
  setTimeout(() => resolve(null), 10000);
});
check(ackOk === true, 'action acknowledged (durable) right before SIGKILL');
c.ws.close();
await sleep(1500);

server = startServer();
await server.ready;
const d = await connect('crash2', 'X');
check(d.welcome.name === 'AckCrash', 'player from ack-instant crash recovered');
await waitFor(d, (s) => s.me.cities.length === 1, 'acknowledged city survived the crash');
check(d.state.me.cities[0]?.name === 'AckCity', 'zero acknowledged-action loss: AckCity exists after replay');
d.ws.close();
server.killTree('SIGTERM');
await sleep(500);

console.log(failures === 0 ? '\nWAL RECOVERY TESTS PASSED' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
