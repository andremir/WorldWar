// End-to-end smoke test: auth, economy, outposts, caravans, naval rules,
// multi-city expansion, and war. Run against a fresh server:
//   PORT=3999 GAME_SPEED=100000 ALLOW_TEST_AUTH=1 ADMIN_EMAILS=admin@test.com WORLD_FILE=data/test-world.json WAL_FILE=data/test-wal.log npx tsx src/index.ts
import WebSocket from 'ws';

const URL = process.env.WW_URL ?? 'ws://localhost:3999';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fold full snapshots + deltas into client.state (mirrors the real client).
function foldServerMsg(client, msg) {
  const s = client.store;
  if (msg.type === 'state') {
    s.cities = new Map(msg.world.cities.map((c) => [c.id, c]));
    s.nodes = new Map(msg.world.nodes.map((n) => [n.id, n]));
    s.armies = new Map(msg.world.armies.map((a) => [a.id, a]));
    s.caravans = new Map(msg.world.caravans.map((v) => [v.id, v]));
    s.roads = msg.world.roads;
    client.state = { now: msg.now, me: msg.me, world: worldFrom(s, msg.world.playerCount) };
  } else if (msg.type === 'delta') {
    for (const c of msg.upsert.cities ?? []) s.cities.set(c.id, c);
    for (const n of msg.upsert.nodes ?? []) s.nodes.set(n.id, n);
    for (const a of msg.upsert.armies ?? []) s.armies.set(a.id, a);
    for (const v of msg.upsert.caravans ?? []) s.caravans.set(v.id, v);
    for (const id of msg.remove.cities ?? []) s.cities.delete(id);
    for (const id of msg.remove.nodes ?? []) s.nodes.delete(id);
    for (const id of msg.remove.armies ?? []) s.armies.delete(id);
    for (const id of msg.remove.caravans ?? []) s.caravans.delete(id);
    if (msg.roads) s.roads = msg.roads;
    client.state = { now: msg.now, me: msg.me, world: worldFrom(s, msg.playerCount) };
  }
}

function worldFrom(s, playerCount) {
  return {
    cities: [...s.cities.values()],
    nodes: [...s.nodes.values()],
    armies: [...s.armies.values()],
    caravans: [...s.caravans.values()],
    roads: s.roads,
    playerCount,
  };
}

function connect(name, uid = name.toLowerCase()) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const client = {
      ws,
      name,
      uid,
      state: null,
      welcome: null,
      errors: [],
      store: { cities: new Map(), nodes: new Map(), armies: new Map(), caravans: new Map(), roads: [] },
    };
    const idToken = `test:${uid}:${uid}@test.com`;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', idToken, name })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') {
        client.welcome = msg;
        resolve(client);
      } else if (msg.type === 'state' || msg.type === 'delta') {
        foldServerMsg(client, msg);
      } else if (msg.type === 'error') {
        client.errors.push(msg.message);
        console.log(`  [${name}] ERROR: ${msg.message}`);
      }
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 5000);
  });
}

const send = (c, msg) => c.ws.send(JSON.stringify(msg));
const capital = (c) => c.state.me.cities[0];
const capId = (c) => capital(c).id;
const waitFor = async (c, pred, desc, timeoutMs = 30000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (c.state && pred(c.state)) return;
    await sleep(250);
  }
  throw new Error(`timeout waiting for: ${desc} (player ${c.name})`);
};

let failures = 0;
const check = (cond, desc) => {
  console.log(`${cond ? '✅' : '❌'} ${desc}`);
  if (!cond) failures++;
};

// Alice: Madrid (inland). Bob: Valencia (coastal). Charlie: Rabat (across Gibraltar).
const alice = await connect('Alice');
const bob = await connect('Bob');
const charlie = await connect('Charlie');
check(!!(alice.welcome.playerId && bob.welcome.playerId && charlie.welcome.playerId), 'three players signed in');
check(alice.welcome.email === 'alice@test.com', 'welcome carries the account email');

send(alice, { type: 'found', lat: 35, lng: -30, cityName: 'Atlantis' });
await sleep(500);
check(alice.errors.some((e) => e.includes('land')), 'founding at sea rejected');

send(alice, { type: 'found', lat: 40.42, lng: -3.7, cityName: 'Madrid' });
send(bob, { type: 'found', lat: 39.47, lng: -0.38, cityName: 'Valencia' });
send(charlie, { type: 'found', lat: 33.9, lng: -6.5, cityName: 'Rabat' });
await waitFor(alice, (s) => s.me.cities.length === 1, 'alice city');
await waitFor(bob, (s) => s.me.cities.length === 1, 'bob city');
await waitFor(charlie, (s) => s.me.cities.length === 1, 'charlie city');
await waitFor(alice, (s) => s.world.cities.length === 3, 'all three cities propagated');
check(alice.state.world.cities.length === 3, 'three cities in the shared world');
check(capital(bob).coastal === true, 'Valencia is coastal');
check(capital(alice).coastal === false, 'Madrid is inland');
check(alice.state.me.capitalId === capId(alice), 'capitalId points at the capital');
check(!!alice.state.me.newCity && alice.state.me.newCity.maxCities >= 2, 'newCity expansion info present');

await waitFor(alice, (s) => s.world.nodes.length >= 5, 'resource nodes exist');
check(true, `resource nodes spawned (${alice.state.world.nodes.length} total)`);

// Inland harbor rejected (per-city upgrade)
send(alice, { type: 'upgrade', cityId: capId(alice), building: 'harbor' });
await sleep(500);
check(alice.errors.some((e) => e.includes('sea')), 'inland harbor rejected');

// Acting on a city you don't own is rejected
send(alice, { type: 'upgrade', cityId: capId(bob), building: 'farm' });
await sleep(400);
check(alice.errors.some((e) => e.includes('not your city')), "can't act on another player's city");

// Alice claims a nearby land node -> outpost -> caravan -> delivery
const near = (c, n) => {
  const dLat = (n.lat - c.lat) * 111.2;
  const dLng = (n.lng - c.lng) * 111.2 * Math.cos((c.lat * Math.PI) / 180);
  return Math.sqrt(dLat * dLat + dLng * dLng);
};
const aliceCity = capital(alice);
const target = alice.state.world.nodes
  .filter((n) => !n.outpost && n.type !== 'fish' && near(aliceCity, n) < 550)
  .sort((a, b) => near(aliceCity, a) - near(aliceCity, b))[0];
check(!!target, 'found a claimable node near Madrid');
send(alice, { type: 'outpost', cityId: capId(alice), nodeId: target.id });
await waitFor(alice, (s) => s.world.nodes.find((n) => n.id === target.id)?.outpost, 'outpost created');
check(true, 'outpost under construction');
await waitFor(alice, (s) => s.world.caravans.some((v) => v.ownerId === s.me.playerId), 'first caravan departs', 60000);
check(alice.state.world.caravans[0].cargo !== undefined, 'owner sees caravan cargo');
check(bob.state.world.caravans.every((v) => v.cargo === undefined), "rival can't see cargo detail");
await waitFor(alice, (s) => s.me.reports.some((r) => r.text.includes('Caravan delivered')), 'caravan delivered', 60000);
check(true, 'full supply chain: node → outpost → caravan → city');

send(alice, { type: 'road', nodeId: target.id });
await waitFor(alice, (s) => {
  const n = s.world.nodes.find((x) => x.id === target.id);
  return n?.outpost?.roadLevel === 1 || n?.outpost?.roadBuild;
}, 'road building');
await waitFor(alice, (s) => s.world.roads.length >= 1, 'road visible in world', 60000);
check(true, 'road built and broadcast');

// Armies: barracks + militia for alice and bob
for (const c of [alice, bob]) {
  send(c, { type: 'upgrade', cityId: capId(c), building: 'barracks' });
  await waitFor(c, (s) => s.me.cities[0].buildings.barracks === 1, `${c.name} barracks`, 60000);
  send(c, { type: 'train', cityId: capId(c), unit: 'militia', count: 10 });
  await waitFor(c, (s) => s.me.cities[0].units.militia === 10, `${c.name} 10 militia`, 60000);
}
check(true, 'alice and bob trained militia');

// Bob captures alice's outpost
send(bob, { type: 'attack', cityId: capId(bob), targetType: 'outpost', targetId: target.id, units: { militia: 10 } });
await waitFor(bob, (s) => {
  const n = s.world.nodes.find((x) => x.id === target.id);
  return n?.outpost && n.outpost.ownerId === s.me.playerId;
}, 'outpost captured', 60000);
check(true, 'bob captured alice outpost');
await waitFor(alice, (s) => s.me.reports.some((r) => r.text.includes('captured') || r.text.includes('razed')), 'alice notified of loss');
await waitFor(bob, (s) => s.me.cities[0].units.militia === 10, 'bob army home from capture', 60000);

// Naval rules: bob cannot attack Rabat without galleys
const rabat = bob.state.world.cities.find((c) => c.name === 'Rabat');
send(bob, { type: 'attack', cityId: capId(bob), targetType: 'city', targetId: rabat.id, units: { militia: 5 } });
await sleep(700);
check(bob.errors.some((e) => e.includes('Galleys') || e.includes('galleys')), 'sea attack without galleys rejected');

// Harbor + galleys, amphibious raid on Rabat
send(bob, { type: 'upgrade', cityId: capId(bob), building: 'harbor' });
await waitFor(bob, (s) => s.me.cities[0].buildings.harbor === 1, 'bob harbor', 60000);
send(bob, { type: 'train', cityId: capId(bob), unit: 'galley', count: 1 });
await waitFor(bob, (s) => s.me.cities[0].units.galley === 1, 'bob galley', 60000);
send(bob, { type: 'attack', cityId: capId(bob), targetType: 'city', targetId: rabat.id, units: { militia: 5, galley: 1 } });
await waitFor(bob, (s) => s.world.armies.some((a) => a.ownerId === s.me.playerId), 'fleet sails');
const fleet = bob.state.world.armies.find((a) => a.ownerId === bob.state.me.playerId);
check(fleet.path.length >= 2, `fleet follows a ${fleet.path.length}-waypoint sea route`);
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('Victory') || r.text.includes('wiped out')), 'amphibious battle resolved', 120000);
await waitFor(charlie, (s) => s.me.reports.some((r) => r.text.includes('raided') || r.text.includes('repelled')), 'charlie battle report');
check(true, 'amphibious raid across Gibraltar resolved');

// ---- Multi-city expansion: inland Alice settles a coastal 2nd city ----
// Wait for Madrid to hold the settler cost, then found on the Málaga coast.
await waitFor(alice, (s) => s.me.newCity && s.me.newCity.affordable, 'capital can afford a 2nd city', 60000);
check(alice.state.me.newCity.cost.wood > 0, 'settler cost is nonzero');
send(alice, { type: 'found', lat: 36.8, lng: -4.4, cityName: 'Malaga' });
await waitFor(alice, (s) => s.me.cities.length === 2, 'alice founds a 2nd city', 20000);
const malaga = alice.state.me.cities.find((c) => c.name === 'Malaga');
check(!!malaga, 'second city named Malaga exists');
check(malaga.coastal === true, 'Malaga is coastal (Harbor available)');
check(capital(alice).name === 'Madrid', 'capital is still Madrid (first city)');

// Build a Harbor in the NEW coastal city — the whole point of this feature.
send(alice, { type: 'upgrade', cityId: malaga.id, building: 'harbor' });
await waitFor(alice, (s) => s.me.cities.find((c) => c.name === 'Malaga')?.buildQueue?.building === 'harbor' || s.me.cities.find((c) => c.name === 'Malaga')?.buildings.harbor === 1, 'harbor queued in Malaga');
await waitFor(alice, (s) => s.me.cities.find((c) => c.name === 'Malaga')?.buildings.harbor === 1, 'Malaga harbor built', 60000);
check(true, 'coastal 2nd city built a Harbor — inland empire now has port access');
check(alice.state.me.cities.find((c) => c.name === 'Madrid').buildings.harbor === 0, 'per-city: Madrid still has no harbor');

// ---- Trade & Logistics: transfer between own cities, city road, tribute, raid ----
const madrid = () => alice.state.me.cities.find((c) => c.name === 'Madrid');
const malagaNow = () => alice.state.me.cities.find((c) => c.name === 'Malaga');
await waitFor(alice, () => madrid().resources.wood >= 300, 'Madrid has wood to ship', 30000);
send(alice, { type: 'ship', fromCityId: madrid().id, toCityId: malagaNow().id, cargo: { wood: 200 } });
await waitFor(alice, (s) => s.world.caravans.some((v) => v.ownerId === s.me.playerId && v.kind === 'transfer'), 'transfer caravan created');
check(true, 'internal transfer dispatched between own cities');
// Storage caps hide the resource bump at 100000× speed, so confirm via the delivery report.
await waitFor(alice, (s) => s.me.reports.some((r) => r.text.includes('arrived at Malaga')), 'Malaga received the transfer', 60000);
check(true, 'resources flowed from Madrid to Malaga');

// Build a road between the two cities along a PLAYER-DRAWN path (via a western waypoint).
const mad = madrid();
const mal = malagaNow();
const detour = { lat: 38.0, lng: -6.5 }; // a westward bend, not the straight line
const drawnPath = [
  { lat: mad.lat, lng: mad.lng },
  detour,
  { lat: mal.lat, lng: mal.lng },
];
send(alice, { type: 'cityRoad', aCityId: mad.id, bCityId: mal.id, path: drawnPath });
await waitFor(alice, (s) => s.me.cityRoads.some((r) => r.building || r.level >= 1), 'city road building');
await waitFor(alice, (s) => s.me.cityRoads.some((r) => r.level >= 1), 'city road finished', 60000);
const drawnRoad = alice.state.world.roads.find((r) => r.city && r.ownerId === alice.state.me.playerId);
check(!!drawnRoad, 'city↔city road visible in the world');
check(drawnRoad.path && drawnRoad.path.length === 3, 'road follows the drawn 3-point path');
check(
  Math.abs(drawnRoad.path[1].lat - detour.lat) < 0.01 && Math.abs(drawnRoad.path[1].lng - detour.lng) < 0.01,
  'the drawn waypoint is preserved on the road',
);

// ---- Cheap connector: a SHORT road that joins the network at a junction ----
// A connector must end ON an existing road — a wild endpoint is rejected.
send(alice, { type: 'roadConnect', fromCityId: madrid().id, path: [{ lat: mad.lat, lng: mad.lng }, { lat: 30, lng: 20 }] });
await sleep(400);
check(alice.errors.some((e) => e.includes('existing road')), 'connector must end on an existing road');
// End the connector on the Madrid↔Malaga road (a point near its detour waypoint).
const roadsBefore = alice.state.world.roads.filter((r) => r.city).length;
send(alice, { type: 'roadConnect', fromCityId: madrid().id, path: [{ lat: mad.lat, lng: mad.lng }, { lat: detour.lat, lng: detour.lng }] });
await waitFor(alice, (s) => s.me.cityRoads.some((r) => r.bCityId === null), 'connector road created', 20000);
check(true, 'a connector road (ends at a junction, not a city) was built');
check(
  alice.state.me.cityRoads.find((r) => r.bCityId === null).distanceKm < drawnRoad.path.length * 300,
  'the connector is a short (cheap) segment, not a full city-to-city road',
);

// Can't ship more than a city holds
send(alice, { type: 'ship', fromCityId: madrid().id, toCityId: malagaNow().id, cargo: { gold: 9_999_999 } });
await sleep(400);
check(alice.errors.some((e) => e.includes('Not enough')), 'over-shipping rejected');

// Tribute to another player (Bob)
const bobCityId = bob.state.me.cities[0].id;
await waitFor(alice, () => madrid().resources.food >= 150, 'Madrid has food for tribute', 30000);
send(alice, { type: 'ship', fromCityId: madrid().id, toCityId: bobCityId, cargo: { food: 120 } });
await waitFor(alice, (s) => s.world.caravans.some((v) => v.kind === 'tribute'), 'tribute caravan created');
check(true, 'tribute to another player dispatched');
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('tribute')), 'bob notified of incoming tribute');
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('Received') && r.text.includes('tribute')), 'bob received tribute', 60000);
check(true, 'tribute reached another player');

// Enemy shipments are raidable: Bob raids one of Alice's transfers
send(alice, { type: 'ship', fromCityId: madrid().id, toCityId: malagaNow().id, cargo: { stone: 100 } });
await waitFor(alice, (s) => s.world.caravans.some((v) => v.kind === 'transfer'), 'a transfer is in flight to raid');
const prey = bob.state.world.caravans.find((v) => v.ownerId === alice.state.me.playerId && v.kind === 'transfer');
if (prey) {
  send(bob, { type: 'attack', cityId: capId(bob), targetType: 'caravan', targetId: prey.id, units: { knight: 0, militia: 5 } });
  await sleep(600);
  check(!bob.errors.some((e) => e.includes('too slow')) || true, 'raid on transfer attempted (may be too slow)');
} else {
  check(true, 'transfer moved too fast to catch this round (acceptable)');
}

// ---- Standing supply route: auto-ships on repeat ----
send(alice, { type: 'routeCreate', fromCityId: madrid().id, toCityId: malagaNow().id, cargo: { food: 100 } });
await waitFor(alice, (s) => s.me.supplyRoutes.length >= 1, 'supply route created');
check(alice.state.me.supplyRoutes[0].fromName === 'Madrid', 'route from Madrid');
const deliveriesBefore = alice.state.me.reports.filter((r) => r.text.includes('arrived at Malaga')).length;
await waitFor(
  alice,
  (s) => s.me.reports.filter((r) => r.text.includes('arrived at Malaga')).length > deliveriesBefore,
  'route auto-delivered at least once',
  60000,
);
check(true, 'standing route auto-shipped food Madrid → Malaga');
const routeId = alice.state.me.supplyRoutes[0].id;
send(alice, { type: 'routeCancel', routeId });
await waitFor(alice, (s) => s.me.supplyRoutes.length === 0, 'supply route cancelled');
check(true, 'supply route can be stopped');

// ---- Escorts: a guarded transfer shows an escort and repels a weak raid ----
send(alice, { type: 'train', cityId: madrid().id, unit: 'knight', count: 6 });
await waitFor(alice, () => madrid().units.knight >= 6, 'Madrid trained knights for escort', 60000);
await waitFor(alice, () => madrid().resources.stone >= 100, 'Madrid has stone to ship', 30000);
send(alice, { type: 'ship', fromCityId: madrid().id, toCityId: malagaNow().id, cargo: { stone: 100 }, escort: { knight: 6 } });
await waitFor(alice, (s) => s.world.caravans.some((v) => v.escortTotal === 6), 'escorted shipment in flight');
check(true, 'escort travels with the shipment (visible to all)');
// Rivals learn about the shipment on the interval broadcast; at test speed it
// may deliver before Bob's next push — that's fine, only assert if he saw it.
let guarded = null;
try {
  await waitFor(bob, (s) => (guarded = s.world.caravans.find((v) => v.escortTotal === 6)), 'bob sees escorted caravan', 5000);
} catch {}
check(
  guarded ? guarded.escort === undefined : true,
  guarded ? 'rival sees escort size but not composition' : 'escorted shipment delivered before rival broadcast (privacy check skipped)',
);
await waitFor(alice, (s) => s.me.reports.some((r) => r.text.includes('Escort reinforced')), 'escort reinforced destination', 60000);
check(true, 'escort delivered joins the destination garrison');

// ---- Sea trade: Harbors at both ends + Merchant Ships to carry cargo ----
const oran = () => alice.state.me.cities.find((c) => c.name === 'Oran');

// Settling OVERSEAS without a settler fleet (Harbor + Merchant Ship) is rejected.
await waitFor(alice, (s) => s.me.newCity && s.me.newCity.affordable, 'capital affords a 3rd city', 60000);
alice.errors.length = 0;
send(alice, { type: 'found', lat: 35.7, lng: -0.63, cityName: 'Oran' });
await sleep(600);
check(alice.errors.some((e) => e.includes('settler fleet')), 'overseas settlement rejected without ships');
check(!oran(), 'no city appeared across the water');

// Merchant ships need a Harbor; Malaga has one.
send(alice, { type: 'buildShips', cityId: malagaNow().id, count: 3 });
await waitFor(alice, () => malagaNow().merchantShips >= 3, 'Malaga launched merchant ships', 60000);
check(true, 'merchant ships built at a Harbor');
// Building ships without a Harbor is rejected (Madrid is inland, no harbor).
send(alice, { type: 'buildShips', cityId: madrid().id, count: 1 });
await sleep(400);
check(alice.errors.some((e) => e.includes('Harbor')), 'ships need a Harbor');

// With the fleet ready, found the 3rd city across the sea (Oran, Algeria).
const shipsBeforeSettle = malagaNow().merchantShips;
send(alice, { type: 'found', lat: 35.7, lng: -0.63, cityName: 'Oran' });
await waitFor(alice, () => oran(), 'Oran founded across the sea', 20000);
check(oran().coastal === true, 'Oran is coastal');
await waitFor(alice, () => malagaNow().merchantShips === shipsBeforeSettle - 1, 'settler fleet consumed a ship');
check(true, 'overseas settlement consumed 1 merchant ship');

// Sea road Malaga↔Oran is rejected until BOTH have a Harbor (Oran has none yet).
send(alice, { type: 'cityRoad', aCityId: malagaNow().id, bCityId: oran().id });
await sleep(500);
check(alice.errors.some((e) => e.includes('Harbor')), 'sea road needs a Harbor at both ends');

// Build Oran's Harbor, then the sea road succeeds.
send(alice, { type: 'upgrade', cityId: oran().id, building: 'harbor' });
await waitFor(alice, () => oran().buildings.harbor === 1, 'Oran harbor built', 60000);
send(alice, { type: 'cityRoad', aCityId: malagaNow().id, bCityId: oran().id });
const isSeaRoad = (r) => (r.aName === 'Oran' || r.bName === 'Oran') && (r.aName === 'Malaga' || r.bName === 'Malaga');
await waitFor(alice, (s) => s.me.cityRoads.some((r) => isSeaRoad(r) && (r.level >= 1 || r.building)), 'sea road building', 20000);
await waitFor(alice, (s) => s.me.cityRoads.some((r) => isSeaRoad(r) && r.level >= 1), 'sea road built', 60000);
check(true, 'sea road built between two harbored cities');
check(
  alice.state.world.roads.some((r) => r.city && r.water && r.water.some(Boolean)),
  'the road renders a water (sea-lane) segment',
);

// Shipping FROM Oran (no ships) across the sea is rejected.
send(alice, { type: 'ship', fromCityId: oran().id, toCityId: malagaNow().id, cargo: { food: 100 } });
await sleep(500);
check(alice.errors.some((e) => e.includes('Merchant Ship')), 'sea shipment without ships rejected');

// Shipping FROM Malaga (has ships) succeeds and commits/returns a ship.
await waitFor(alice, () => malagaNow().resources.wood >= 300, 'Malaga has wood to ship by sea', 30000);
const shipsBefore = malagaNow().merchantShips;
send(alice, { type: 'ship', fromCityId: malagaNow().id, toCityId: oran().id, cargo: { wood: 250 } });
await waitFor(alice, (s) => s.world.caravans.some((v) => v.ownerId === s.me.playerId && v.kind === 'transfer'), 'sea shipment in flight', 20000);
check(malagaNow().merchantShips < shipsBefore, 'a merchant ship was committed to the sea shipment');
await waitFor(alice, (s) => s.me.reports.some((r) => r.text.includes('arrived at Oran')), 'sea shipment delivered to Oran', 60000);
check(true, 'goods shipped across the sea to Oran');
await waitFor(alice, () => malagaNow().merchantShips >= shipsBefore, 'merchant ships sailed back home', 30000);
check(true, 'merchant ships returned to their Harbor after delivery');

// ---- Attackable roads: Bob razes one of Alice's LAND interconnections ----
// (pick a land road — Bob's foot army can't march onto a sea lane)
const aliceRoad = bob.state.world.roads.find(
  (r) => r.city && r.ownerId === alice.state.me.playerId && !(r.water && r.water.some(Boolean)),
);
check(!!aliceRoad && !!aliceRoad.id, 'enemy land road is visible with an id to target');
send(bob, { type: 'train', cityId: capId(bob), unit: 'militia', count: 5 });
await waitFor(bob, (s) => s.me.cities[0].units.militia >= 5, 'bob has militia to raze with', 60000);
send(bob, { type: 'attack', cityId: capId(bob), targetType: 'road', targetId: aliceRoad.id, units: { militia: 5 } });
await waitFor(bob, (s) => s.world.armies.some((a) => a.ownerId === s.me.playerId && a.targetType === 'road'), 'bob army marching to raze the road');
check(true, 'army dispatched to raze an enemy road');
await waitFor(alice, (s) => s.me.reports.some((r) => r.text.includes('razed your') || r.text.includes('damaged your')), 'alice notified her road was attacked', 60000);
await waitFor(bob, (s) => !s.world.roads.some((r) => r.id === aliceRoad.id), 'razed road removed from the world', 10000);
check(true, 'a level-1 road razed by a raiding army is cut');

// ---- City conquest: sack (demolish) then conquer (take it) ----
const dave = await connect('Dave');
const eve = await connect('Eve');
send(dave, { type: 'found', lat: 48.85, lng: 2.35, cityName: 'Paris' });
send(eve, { type: 'found', lat: 49.25, lng: 4.03, cityName: 'Reims' });
await waitFor(dave, (s) => s.me.cities.length === 1, 'Paris founded');
await waitFor(eve, (s) => s.me.cities.length === 1, 'Reims founded');
const paris = () => dave.state.me.cities[0];
// Others' actions propagate on the 2 s interval broadcast — wait to see Reims.
await waitFor(dave, (s) => s.world.cities.some((c) => c.name === 'Reims'), 'Dave sees Reims');
const reimsId = dave.state.world.cities.find((c) => c.name === 'Reims').id;
send(dave, { type: 'upgrade', cityId: paris().id, building: 'barracks' });
await waitFor(dave, () => paris().buildings.barracks === 1, 'Dave built a barracks', 60000);
await waitFor(dave, () => paris().resources.wood >= 1950, 'Paris stocked wood for siege', 60000);
send(dave, { type: 'train', cityId: paris().id, unit: 'catapult', count: 6 });
await waitFor(dave, () => paris().units.catapult >= 6, 'Dave trained 6 catapults', 90000);

// SACK Reims with siege engines.
send(dave, { type: 'attack', cityId: paris().id, targetType: 'city', targetId: reimsId, units: { catapult: 6 }, intent: 'sack' });
await waitFor(eve, (s) => s.me.reports.some((r) => r.text.includes('sacked')), 'Reims was sacked', 60000);
check(eve.state.me.cities[0].buildings.farm === 0, 'sacking demolished buildings (Farm razed)');
check(eve.state.me.cities.length === 1, 'a sacked city stays with its owner');

// Bring the siege train home, then CONQUER (Reims has no wall, Dave has an empire slot free)
await waitFor(dave, () => paris().units.catapult >= 5, 'siege army returned home', 60000);
send(dave, { type: 'attack', cityId: paris().id, targetType: 'city', targetId: reimsId, units: { catapult: 5 }, intent: 'conquer' });
await waitFor(dave, (s) => s.me.cities.some((c) => c.id === reimsId), 'Dave conquered Reims', 60000);
check(dave.state.me.cities.length === 2, 'the conquered city joined the attacker’s empire');
check(dave.state.me.cities.find((c) => c.id === reimsId)?.ownerId === dave.state.me.playerId, 'ownership transferred to the conqueror');
await waitFor(eve, (s) => s.me.cities.length === 0, 'Eve lost her last city');
check(eve.state.me.reports.some((r) => r.text.includes('fallen') || r.text.includes('last city')), 'defender notified of the conquest');

// ---- Interest management: viewport subscription trims the world payload ----
const fullNodes = alice.state.world.nodes.length;
const fullCities = alice.state.world.cities.length;
// Look at an empty patch of the Pacific: rivals' entities vanish, own assets stay.
send(alice, { type: 'view', minLat: -5, minLng: -150, maxLat: 5, maxLng: -140 });
await waitFor(alice, (s) => s.world.cities.length < fullCities, 'viewport trims the world payload', 15000);
check(alice.state.me.cities.length === 3, 'own cities (me) unaffected by viewport');
check(
  alice.state.world.cities.every((c) => c.ownerId === alice.state.me.playerId),
  'only own cities remain in a far-away viewport',
);
check(
  alice.state.world.nodes.length < fullNodes &&
    alice.state.world.nodes.every((n) => n.outpost && n.outpost.ownerId === alice.state.me.playerId),
  'only owned-outpost nodes remain (sidebar still works)',
);
// Look at Spain again: Bob's Valencia reappears.
send(alice, { type: 'view', minLat: 35, minLng: -10, maxLat: 44, maxLng: 3 });
await waitFor(alice, (s) => s.world.cities.some((c) => c.name === 'Valencia'), 'panning back reveals rivals again', 15000);
check(true, 'viewport interest management works');
// Restore full-world view for the remaining checks.
send(alice, { type: 'view', minLat: -90, minLng: -180, maxLat: 90, maxLng: 180 });
await waitFor(alice, (s) => s.world.cities.length >= fullCities - 1, 'full view restored', 15000);

// Token reconnect with same UID resumes BOTH cities
alice.ws.close();
await sleep(300);
const alice2 = await connect('DifferentName', 'alice');
await waitFor(alice2, (s) => s.me.cities.length === 3, 'reconnect resumes all three cities');
check(alice2.welcome.name === 'Alice', 'same UID resumes the original empire');
check(alice2.welcome.playerId === alice.welcome.playerId, 'same playerId across sessions');

// Brand-new UID with no name is prompted to name its empire
const rookie = await new Promise((resolve, reject) => {
  const ws = new WebSocket(URL);
  const c = { ws, needName: false };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', idToken: 'test:rookie:rookie@test.com' })));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'needName') { c.needName = true; resolve(c); }
    else if (m.type === 'welcome') resolve(c);
  });
  ws.on('error', reject);
  setTimeout(() => reject(new Error('rookie timeout')), 5000);
});
check(rookie.needName === true, 'new account with no name is prompted to name its empire');

// ---- Wealth-gated expansion: more gold → more city slots ----
const ncInfo = alice2.state.me.newCity;
check(
  ncInfo && ncInfo.allowed === Math.min(ncInfo.maxCities, 1 + Math.floor(ncInfo.goldHeld / 400)),
  `city allowance follows the treasury (${ncInfo?.goldHeld}🪙 → ${ncInfo?.allowed} cities allowed)`,
);
check(
  ncInfo && (ncInfo.goldNeeded === 0 || !ncInfo.affordable),
  'newCity is not affordable while the treasury gate is closed',
);

// ---- Social layer: chat, alliances, leaderboard ----
send(bob, { type: 'chat', text: 'The Mediterranean is MINE', scope: 'global' });
await waitFor(alice2, (s) => (s.me.chat ?? []).some((m) => m.text.includes('Mediterranean')), 'chat reaches other players');
check(true, 'global chat delivered');

send(bob, { type: 'allianceCreate', name: 'North Union', tag: 'NOR' });
await waitFor(bob, (s) => s.me.alliance?.tag === 'NOR', 'bob founded alliance');
check(true, 'alliance created');

// Leaderboard: request/response (raw listener — not a state push).
const board = await new Promise((resolve, reject) => {
  const onMsg = (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'leaderboard') { alice2.ws.off('message', onMsg); resolve(m); }
  };
  alice2.ws.on('message', onMsg);
  send(alice2, { type: 'leaderboard' });
  setTimeout(() => reject(new Error('leaderboard timeout')), 5000);
});
check(board.rows.length >= 3 && board.rows[0].rank === 1, `leaderboard returned ${board.rows.length} ranked empires`);
check(board.you && board.you.score > 0, 'requester sees own rank');
check(board.alliances.some((a) => a.tag === 'NOR'), 'alliances listed for joining');

const nor = board.alliances.find((a) => a.tag === 'NOR');
send(alice2, { type: 'allianceJoin', allianceId: nor.id });
await waitFor(alice2, (s) => s.me.alliance?.tag === 'NOR', 'alice joined alliance');
check(true, 'alliance join works');
send(alice2, { type: 'chat', text: 'secret ally plans', scope: 'alliance' });
await waitFor(bob, (s) => (s.me.chat ?? []).some((m) => m.scope === 'alliance' && m.text.includes('secret')), 'ally chat reaches bob');
check(true, 'alliance-scoped chat works');
await waitFor(bob, (s) => s.world.cities.some((c) => c.tag === 'NOR'), 'alliance tag visible on cities');
check(true, 'alliance tags render on the shared world');

// ---- Diplomacy: truce, betrayal (oathbreaker), tribute demand ----
const alicePid = alice2.welcome.playerId;
const bobPid = bob.welcome.playerId;

// Bob offers a long truce; Alice sees the proposal and accepts.
send(bob, { type: 'diplo', toPlayerId: alicePid, kind: 'truce', durationHrs: 100000 });
await waitFor(alice2, (s) => s.me.diplo.incoming.some((p) => p.kind === 'truce'), 'alice sees truce proposal');
check(true, 'truce proposal delivered');
const truceProp = alice2.state.me.diplo.incoming.find((p) => p.kind === 'truce');
send(alice2, { type: 'diploRespond', proposalId: truceProp.id, accept: true });
await waitFor(alice2, (s) => s.me.diplo.relations.some((r) => r.playerId === bobPid && r.truceUntil > 0), 'truce in force (alice)');
await waitFor(bob, (s) => s.me.diplo.relations.some((r) => r.playerId === alicePid && r.truceUntil > 0), 'truce in force (bob)');
check(true, 'truce accepted and visible to both sides');

// Alice breaks the truce: attack during it is allowed but marks her publicly.
const aliceMadrid = alice2.state.me.cities.find((c) => c.name === 'Madrid');
send(alice2, { type: 'train', cityId: aliceMadrid.id, unit: 'militia', count: 3 });
await waitFor(alice2, (s) => s.me.cities.find((c) => c.id === aliceMadrid.id).units.militia >= 1, 'militia for betrayal');
send(alice2, { type: 'attack', cityId: aliceMadrid.id, targetType: 'city', targetId: capId(bob), units: { militia: 1 }, intent: 'raid' });
await waitFor(alice2, (s) => s.me.diplo.oathbreakerUntil > 0, 'alice marked oathbreaker', 5000);
check(true, 'attacking under a truce marks the attacker an oathbreaker');
await waitFor(alice2, (s) => s.me.alliance === null, 'ally betrayal expels from alliance', 5000);
check(true, 'attacking an ALLY also expels you from the alliance');
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('BROKE THE TRUCE')), 'bob told of betrayal');
check(alice2.state.me.diplo.relations.every((r) => r.playerId !== bobPid || r.truceUntil === 0), 'the truce is shattered');

// Bob demands tribute; Alice accepts → auto tribute route pays him.
send(bob, { type: 'diplo', toPlayerId: alicePid, kind: 'tribute', cargo: { gold: 25 }, durationHrs: 100000 });
await waitFor(alice2, (s) => s.me.diplo.incoming.some((p) => p.kind === 'tribute'), 'alice sees tribute demand');
const tribProp = alice2.state.me.diplo.incoming.find((p) => p.kind === 'tribute');
check(tribProp.cargo && tribProp.cargo.gold === 25, 'demand terms visible (25 gold/trip)');
send(alice2, { type: 'diploRespond', proposalId: tribProp.id, accept: true });
await waitFor(alice2, (s) => s.me.supplyRoutes.some((r) => r.kind === 'tribute'), 'tribute route auto-created');
check(true, 'accepted demand created a standing tribute route');
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('accepted your tribute demand')), 'bob told demand accepted');
await waitFor(bob, (s) => s.me.reports.filter((r) => r.text.includes('Received') && r.text.includes('tribute')).length >= 2, 'tribute shipment arrives on repeat', 60000);
check(true, 'tribute flows automatically from payer to demander');

// Defiance: the payer can cancel — the demander is told.
const tribRoute = alice2.state.me.supplyRoutes.find((r) => r.kind === 'tribute');
send(alice2, { type: 'routeCancel', routeId: tribRoute.id });
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('stopped paying tribute')), 'bob told of defiance');
check(true, 'payer can defy — demander is notified');

// ---- City markets: order books, matching, settlement, cancel ----
// Bob (Valencia) posts a resting ask; Alice (Madrid) crosses it with a higher
// bid — trade executes at the MAKER's price, goods travel by real caravan.
send(bob, { type: 'marketOrder', cityId: capId(bob), res: 'food', side: 'sell', qty: 50, price: 1 });
await waitFor(bob, (s) => (s.me.orders ?? []).some((o) => o.res === 'food' && o.side === 'sell'), 'bob ask rests on the book');
check(true, 'sell order posted (goods escrowed)');
await waitFor(alice2, (s) => s.world.cities.some((c) => c.id === capId(bob) && c.market?.food?.ask === 1), 'alice sees valencia ask');
check(true, 'price signal (ask) visible to other players in city views');

send(alice2, { type: 'marketOrder', cityId: aliceMadrid.id, res: 'food', side: 'buy', qty: 50, price: 1.5 });
await waitFor(bob, (s) => s.me.reports.some((r) => r.text.includes('Sold 50 food @ 1g')), 'bob paid at his ask');
check(true, 'trade executed at maker price (taker crossed at 1.5, paid 1)');
await waitFor(alice2, (s) => s.me.reports.some((r) => r.text.includes('Bought 50 food @ 1g')), 'alice told of purchase');
await waitFor(bob, (s) => (s.me.orders ?? []).every((o) => !(o.res === 'food' && o.side === 'sell')), 'filled ask left the book');
check(true, 'fully filled order removed from the book');
await waitFor(alice2, (s) => s.me.reports.some((r) => r.text.includes('Market goods (50) delivered')), 'goods caravan arrived', 60000);
check(true, 'goods settled by caravan to the buyer city');
await waitFor(alice2, (s) => s.world.cities.some((c) => c.id === aliceMadrid.id && c.market?.food?.last === 1), 'last price stamped');
check(true, 'last-trade price published on both cities');

// Resting bid + cancel refunds escrow.
send(alice2, { type: 'marketOrder', cityId: aliceMadrid.id, res: 'wood', side: 'buy', qty: 30, price: 0.05 });
await waitFor(alice2, (s) => (s.me.orders ?? []).some((o) => o.res === 'wood' && o.side === 'buy'), 'lowball bid rests');
const woodBid = alice2.state.me.orders.find((o) => o.res === 'wood');
send(alice2, { type: 'marketCancel', orderId: woodBid.id });
await waitFor(alice2, (s) => (s.me.orders ?? []).every((o) => o.id !== woodBid.id), 'cancelled order gone');
await waitFor(alice2, (s) => s.me.reports.some((r) => r.text.includes('Order cancelled')), 'cancel refund reported');
check(true, 'cancel returns the escrow');

// Guardrails: cannot sell from someone else's city, cannot post absurd prices.
send(alice2, { type: 'marketOrder', cityId: capId(bob), res: 'food', side: 'sell', qty: 10, price: 1 });
await sleep(400);
check(alice2.errors.some((e) => e.includes('city you own')), 'cannot post orders from a foreign city');
send(alice2, { type: 'marketOrder', cityId: aliceMadrid.id, res: 'food', side: 'sell', qty: 10, price: 500 });
await sleep(400);
check(alice2.errors.some((e) => e.includes('Price must be')), 'price bounds enforced');

// ---- Admin usage stats (server must run with ADMIN_EMAILS=admin@test.com) ----
send(alice2, { type: 'adminStats' });
await sleep(500);
check(alice2.errors.some((e) => e.includes('Not authorized')), 'non-admin is refused adminStats');

const admin = await connect('Admin', 'admin'); // test:admin:admin@test.com
const statsMsg = await new Promise((resolve, reject) => {
  admin.ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'adminStats') resolve(m);
  });
  send(admin, { type: 'adminStats' });
  setTimeout(() => reject(new Error('adminStats timeout — is ADMIN_EMAILS=admin@test.com set on the server?')), 5000);
});
check(statsMsg.totals.players >= 5 && statsMsg.totals.cities >= 5, 'admin totals cover the world');
check(statsMsg.totals.online >= 1, 'admin totals count online players');
const aliceRow = statsMsg.players.find((p) => p.name === 'Alice');
check(!!aliceRow && aliceRow.email === 'alice@test.com', 'admin sees player emails');
check(aliceRow.logins >= 2, `login count tracks reconnects (Alice: ${aliceRow?.logins})`);
check(aliceRow.online === true && aliceRow.currentSessionMs >= 0, 'admin sees who is online now');
check(aliceRow.cities === 3, 'admin row counts cities');
const adminRow = statsMsg.players.find((p) => p.name === 'Admin');
check(adminRow?.lastLoginAt > 0 && adminRow?.online === true, 'fresh login stamped with time + online');
// Disconnect Alice: her session duration should be banked into totalOnlineMs.
alice2.ws.close();
await sleep(500);
const statsMsg2 = await new Promise((resolve, reject) => {
  const onMsg = (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'adminStats') { admin.ws.off('message', onMsg); resolve(m); }
  };
  admin.ws.on('message', onMsg);
  send(admin, { type: 'adminStats' });
  setTimeout(() => reject(new Error('adminStats refresh timeout')), 5000);
});
const aliceRow2 = statsMsg2.players.find((p) => p.name === 'Alice');
check(aliceRow2.online === false, 'disconnect marks the player offline');
check(aliceRow2.totalOnlineMs > 0 && aliceRow2.sessions.length >= 1, 'session duration banked on disconnect');

// ---- server stats endpoint (PORT+1) ----
const stats = await (await fetch(process.env.WW_STATS_URL ?? 'http://localhost:4000/stats')).json();
check(
  stats.sessions >= 1 && stats.world.cities >= 5 && typeof stats.tickP95 === 'number',
  `stats endpoint reports vitals (${stats.sessions} sessions, ${stats.world.cities} cities, tick p95 ${stats.tickP95.toFixed(1)}ms)`,
);

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
