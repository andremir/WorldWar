// 2d gate: 200 simultaneous marches — long-range A* runs in the path worker
// pool, so the sim tick must stay smooth while a burst of attacks lands.
// Run against a FRESH server (needs empty Madrid/Beijing spots; see README).
import WebSocket from 'ws';

const URL = process.env.WW_URL ?? 'ws://localhost:3999';
const N = Number(process.argv[2] ?? 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const c = { ws, state: null, errors: [], acks: 0 };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', idToken: `test:${name}:${name}@test.com`, name })));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'welcome') resolve(c);
      else if (m.type === 'state' || m.type === 'delta') c.state = m;
      else if (m.type === 'error') c.errors.push(m.message);
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 5000);
  });
}

const send = (c, msg) => c.ws.send(JSON.stringify(msg));
const me = (s) => s.me;

async function waitFor(c, pred, desc, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (c.state && pred(c.state)) return;
    await sleep(150);
  }
  throw new Error(`timeout: ${desc}`);
}

let failures = 0;
const check = (ok, desc) => {
  console.log(`${ok ? '✅' : '❌'} ${desc}`);
  if (!ok) failures++;
};

// Two capitals far apart on one landmass → every attack is a LONG land A*.
const alice = await connect('MarchAlice');
send(alice, { type: 'found', lat: 40.4, lng: -3.7, cityName: 'Madrid' }); // Spain
const bob = await connect('MarchBob');
send(bob, { type: 'found', lat: 39.9, lng: 116.4, cityName: 'Beijing' }); // China
await waitFor(alice, (s) => s.me.cities.length === 1, 'alice founded');
await waitFor(bob, (s) => s.me.cities.length === 1, 'bob founded');
const aliceCity = alice.state.me.cities[0].id;
const bobCity = bob.state.me.cities[0].id;

// Both sides need troops: Alice to march, Bob a garrison big enough that
// every 1-militia attacker dies (otherwise survivors return home at
// hyperspeed and the count never settles).
async function trainUp(c, cityId, n) {
  send(c, { type: 'upgrade', cityId, building: 'barracks' });
  await waitFor(c, (s) => s.me.cities[0].buildings.barracks >= 1, 'barracks built');
  let have = 0;
  for (let i = 0; i < 60 && have < n; i++) {
    send(c, { type: 'train', cityId, unit: 'militia', count: 25 });
    await sleep(400);
    have = c.state.me.cities[0].units.militia;
  }
  // Let every queued batch finish so the count below is the FINAL baseline —
  // otherwise late completions race the attack deductions.
  await waitFor(c, (s) => s.me.cities[0].trainQueue.length === 0, 'train queue drained');
  await sleep(2500); // one more broadcast so `me` reflects the drained queue
  return c.state.me.cities[0].units.militia;
}
const trained = await trainUp(alice, aliceCity, N);
const garrison = await trainUp(bob, bobCity, N);
check(trained >= N, `trained ${trained} militia (need ${N}), garrison ${garrison}`);

// Fire N one-militia attacks back-to-back — N independent Spain→China paths.
const t0 = Date.now();
alice.errors.length = 0;
for (let i = 0; i < N; i++) {
  send(alice, { type: 'attack', cityId: aliceCity, targetType: 'city', targetId: bobCity, units: { militia: 1 }, intent: 'raid' });
}
// Attackers all die at Beijing's garrison, so Alice's militia count drops
// monotonically — zero means every one of the N attacks was applied.
const probe = setInterval(() => {
  console.log(`   … militia=${alice.state.me.cities[0].units.militia} errors=${alice.errors.length} lastErr="${alice.errors[alice.errors.length - 1] ?? ''}"`);
}, 5000);
await waitFor(
  alice,
  (s) => s.me.cities[0].units.militia <= Math.max(0, trained - N) + alice.errors.length,
  'all attacks resolved',
  120000,
);
clearInterval(probe);
const wallMs = Date.now() - t0;
const marched = trained - alice.state.me.cities[0].units.militia;
check(alice.errors.length === 0, `no attack rejected (${alice.errors.length} errors)`);
check(marched >= N - alice.errors.length, `${marched}/${N} militia marched on Beijing`);
console.log(`   ${N} long-range marches accepted in ${(wallMs / 1000).toFixed(1)}s wall`);
console.log('   (check server [metrics] lines: tick p95 must stay low during the burst)');

console.log(failures === 0 ? '\nMARCH TESTS PASSED' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
