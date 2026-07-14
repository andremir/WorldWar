// Bot-swarm load harness (Option A+ baseline / 2b bandwidth gate):
//   node test/bots.mjs [numBots] [durationSec]
// Each bot signs in, founds a city somewhere in Europe, subscribes a viewport
// around it, then periodically upgrades buildings. Reports per-bot bandwidth.
import WebSocket from 'ws';

const URL = process.env.BOTS_URL ?? 'ws://localhost:3999';
const N = Number(process.argv[2] ?? 50);
const DURATION_S = Number(process.argv[3] ?? 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BUILDINGS = ['townhall', 'farm', 'lumbermill', 'quarry', 'goldmine', 'barracks', 'wall'];

const stats = {
  connected: 0,
  founded: 0,
  bytes: 0,
  msgs: 0,
  actionsSent: 0,
  errors: 0,
};

function rnd(min, max) {
  return min + Math.random() * (max - min);
}

async function runBot(i) {
  const uid = `bot${i}`;
  const ws = new WebSocket(URL);
  const bot = { ws, state: null, founded: false, cityId: null };

  ws.on('message', (raw) => {
    stats.bytes += raw.length;
    stats.msgs++;
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'state' || msg.type === 'delta') {
      const me = msg.me;
      if (me.cities.length > 0) {
        bot.founded = true;
        bot.cityId = me.cities[0].id;
        bot.city = me.cities[0];
      }
    } else if (msg.type === 'error') {
      stats.errors++;
    }
  });

  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  stats.connected++;
  ws.send(JSON.stringify({ type: 'auth', idToken: `test:${uid}:${uid}@bots.com`, name: `Bot${i}` }));

  // Found a city: try random European spots until one is land + not too close.
  for (let attempt = 0; attempt < 12 && !bot.founded; attempt++) {
    const lat = rnd(36, 55);
    const lng = rnd(-8, 38);
    ws.send(JSON.stringify({ type: 'found', lat, lng, cityName: `Bot${i}ville` }));
    await sleep(1200);
  }
  if (!bot.founded) return; // stays connected as an idle spectator

  stats.founded++;
  const c = bot.city;
  // Subscribe a realistic viewport around the city (what a player would see).
  ws.send(
    JSON.stringify({ type: 'view', minLat: c.lat - 4, minLng: c.lng - 6, maxLat: c.lat + 4, maxLng: c.lng + 6 }),
  );

  // Play: attempt an upgrade every 2–4 s (server rejects what it must — that's realistic load).
  while (ws.readyState === WebSocket.OPEN) {
    await sleep(rnd(2000, 4000));
    if (ws.readyState !== WebSocket.OPEN) break;
    const building = BUILDINGS[Math.floor(Math.random() * BUILDINGS.length)];
    ws.send(JSON.stringify({ type: 'upgrade', cityId: bot.cityId, building }));
    stats.actionsSent++;
  }
}

console.log(`bots: ${N}, duration: ${DURATION_S}s (+ warmup), url: ${URL}`);
const bots = [];
for (let i = 0; i < N; i++) {
  bots.push(runBot(i).catch(() => stats.errors++));
  if (i % 20 === 19) await sleep(200); // stagger connections
}

// Warmup: let everyone join and found before measuring steady state.
const warmupS = Math.max(10, Math.min(30, N / 5));
await sleep(warmupS * 1000);
const joinBytes = stats.bytes;
stats.bytes = 0;
stats.msgs = 0;
console.log(`warmup done (${warmupS.toFixed(0)}s, ${(joinBytes / 1024 / 1024).toFixed(2)} MB join traffic) — measuring…`);

const t0 = Date.now();
await sleep(DURATION_S * 1000);
const elapsed = (Date.now() - t0) / 1000;

const perBotKBs = stats.bytes / 1024 / elapsed / Math.max(1, stats.connected);
console.log('—'.repeat(40));
console.log(`connected:        ${stats.connected}/${N}`);
console.log(`cities founded:   ${stats.founded}`);
console.log(`actions sent:     ${stats.actionsSent} (${stats.errors} rejected/errored)`);
console.log(`steady state:     ${(stats.bytes / 1024 / 1024).toFixed(2)} MB in ${elapsed.toFixed(0)}s`);
console.log(`per-bot download: ${perBotKBs.toFixed(2)} KB/s  (gate: <10 KB/s active, <2 KB/s idle)`);
console.log(`avg msg size:     ${(stats.bytes / Math.max(1, stats.msgs) / 1024).toFixed(2)} KB`);
process.exit(0);
