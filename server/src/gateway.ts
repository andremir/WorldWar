/**
 * Gateway process (Option A+ 2c).
 *
 * Owns client WebSockets so the sim process doesn't have to: terminates
 * connections handed over by the primary (raw TCP sockets via fork IPC),
 * verifies Firebase ID tokens, and does ALL per-session work — viewport
 * filtering, owner masking, delta diffing, JSON serialization. The sim only
 * sees logins, actions, and one world publication every broadcast tick.
 *
 * Never imports game.ts/landgrid.ts — gateways must boot instantly and stay
 * ignorant of game rules.
 */
import http from 'node:http';
import type { Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ArmyView,
  CaravanView,
  CityView,
  ClientMsg,
  NodeView,
  RoadView,
  ServerMsg,
  StateMsg,
} from '../../shared/types.ts';
import type { GwToSim, MeBlock, Pub, SimToGw } from './protocol.ts';
import { maskArmy, maskCaravan } from './views.ts';
import { GeoIndex, inView, padView, parseViewport, pathInView, type Viewport } from './spatial.ts';
import { verifyIdToken, type VerifiedUser } from './firebase.ts';

const GW_ID = process.env.WW_GW_ID ?? '0';
const ALLOW_TEST_AUTH = process.env.ALLOW_TEST_AUTH === '1';
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

async function verify(idToken: string): Promise<VerifiedUser> {
  if (ALLOW_TEST_AUTH && idToken.startsWith('test:')) {
    const [, uid, email] = idToken.split(':');
    if (!uid) throw new Error('Bad test token.');
    return { uid, email: email ?? null, name: null };
  }
  return verifyIdToken(idToken);
}

const isAdminEmail = (email: string | null) => !!email && ADMIN_EMAILS.has(email.toLowerCase());

// ---- sim IPC ----

let reqSeq = 0;
const pending = new Map<number, (res: SimToGw) => void>();

function ask<T extends SimToGw>(msg: GwToSim & { reqId: number }): Promise<T> {
  return new Promise((resolve, reject) => {
    pending.set(msg.reqId, resolve as (res: SimToGw) => void);
    process.send!(msg);
    setTimeout(() => {
      // Ambiguous outcome: the sim may still complete this action after the
      // timeout. With aid-dedup on the sim, retrying the SAME action id is
      // safe (it returns the original result instead of re-applying).
      if (pending.delete(msg.reqId)) reject(new Error('No reply from the server — the action may still apply; retrying is safe.'));
    }, 15_000);
  });
}

const tell = (msg: GwToSim) => process.send!(msg);

// ---- world mirror (latest publication, merged with actor updates) ----

const mirror = {
  now: 0,
  playerCount: 0,
  cities: new Map<string, CityView>(),
  nodes: new Map<string, NodeView>(),
  armies: new Map<string, ArmyView>(),
  caravans: new Map<string, CaravanView>(),
  roads: [] as RoadView[],
  me: new Map<string, MeBlock>(),
  // Spatial + ownership indexes, rebuilt per publication so per-session
  // filtering is a bucket query, not a full-world scan.
  cityIdx: new GeoIndex(),
  nodeIdx: new GeoIndex(),
  citiesByOwner: new Map<string, string[]>(),
  outpostsByOwner: new Map<string, string[]>(),
  // Content fingerprints, computed ONCE per publication. Per-session diffing
  // compares these integers instead of re-stringifying every visible entity
  // for every session (the old per-session hashView was the gateway's main
  // CPU cost at high session counts). Masked army/caravan views are pure
  // functions of (raw entity, viewer), so the raw hash is a valid proxy.
  cityHash: new Map<string, number>(),
  nodeHash: new Map<string, number>(),
  armyHash: new Map<string, number>(),
  caravanHash: new Map<string, number>(),
  roadsHash: 0,
  // Path bounding boxes, computed once per pub: per-session filtering rejects
  // an off-view mover in 4 comparisons instead of walking its whole path.
  armyBbox: new Map<string, [number, number, number, number]>(),
  caravanBbox: new Map<string, [number, number, number, number]>(),
  // NOTE (scale review): a mover spatial index was considered and rejected —
  // long cross-continent marches give movers world-spanning bboxes, which
  // degrade center+radius bucket queries to a full scan. The per-pub bbox
  // precompute above already reduces the per-session mover test to 4 integer
  // compares; measure before adding structure here.
};

function pathBbox(points: { lat: number; lng: number }[]): [number, number, number, number] {
  let minLat = Infinity, minLng = Infinity, maxLat = -Infinity, maxLng = -Infinity;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  return [minLat, minLng, maxLat, maxLng];
}

const bboxHits = (b: [number, number, number, number] | undefined, v: Viewport): boolean =>
  !b || (b[2] >= v.minLat && b[0] <= v.maxLat && b[3] >= v.minLng && b[1] <= v.maxLng);

function applyPub(pub: Pub) {
  mirror.now = pub.now;
  mirror.playerCount = pub.playerCount;
  mirror.cities = new Map(pub.world.cities.map((c) => [c.id, c]));
  mirror.nodes = new Map(pub.world.nodes.map((n) => [n.id, n]));
  mirror.armies = new Map(pub.world.armies.map((a) => [a.id, a]));
  mirror.caravans = new Map(pub.world.caravans.map((v) => [v.id, v]));
  mirror.roads = pub.world.roads;
  // Per-gateway private state now only contains OUR sessions' players.
  mirror.me = new Map(Object.entries(pub.me));
  mirror.cityIdx = new GeoIndex();
  mirror.citiesByOwner = new Map();
  mirror.cityHash = new Map();
  for (const c of pub.world.cities) {
    mirror.cityIdx.insert(c.id, c.lat, c.lng);
    mirror.cityHash.set(c.id, hashView(c));
    const arr = mirror.citiesByOwner.get(c.ownerId);
    if (arr) arr.push(c.id);
    else mirror.citiesByOwner.set(c.ownerId, [c.id]);
  }
  mirror.nodeIdx = new GeoIndex();
  mirror.outpostsByOwner = new Map();
  mirror.nodeHash = new Map();
  for (const n of pub.world.nodes) {
    mirror.nodeIdx.insert(n.id, n.lat, n.lng);
    mirror.nodeHash.set(n.id, hashView(n));
    if (n.outpost) {
      const arr = mirror.outpostsByOwner.get(n.outpost.ownerId);
      if (arr) arr.push(n.id);
      else mirror.outpostsByOwner.set(n.outpost.ownerId, [n.id]);
    }
  }
  mirror.armyHash = new Map();
  mirror.armyBbox = new Map();
  for (const a of pub.world.armies) {
    mirror.armyHash.set(a.id, hashView(a));
    mirror.armyBbox.set(a.id, pathBbox(a.path));
  }
  mirror.caravanHash = new Map();
  mirror.caravanBbox = new Map();
  for (const v of pub.world.caravans) {
    mirror.caravanHash.set(v.id, hashView(v));
    mirror.caravanBbox.set(v.id, pathBbox(v.path));
  }
  mirror.roadsHash = hashView(pub.world.roads);
  for (const s of sessions) {
    if (!s.playerId) continue;
    const me = mirror.me.get(s.playerId);
    if (me) s.me = me;
    pushState(s, pub.now);
  }
}

// ---- sessions ----

interface DeltaCache {
  cities: Map<string, number>;
  nodes: Map<string, number>;
  armies: Map<string, number>;
  caravans: Map<string, number>;
  roadsHash: number;
}

interface Session {
  ws: WebSocket;
  sid: string;
  uid: string | null;
  playerId: string | null;
  email: string | null;
  playerName: string;
  view: Viewport | null;
  /** null = next push must be a full snapshot (new identity or view change). */
  cache: DeltaCache | null;
  me: MeBlock | null;
  /** FIFO execution chain: a session's messages apply strictly in the order
   * sent — a slow action (attack pathfinding) can never be overtaken by a
   * later one (market order, second attack). */
  queue: Promise<void>;
}

const sessions = new Set<Session>();
let sidSeq = 0;

function send(ws: WebSocket, msg: ServerMsg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** FNV-1a over an entity view's JSON — cheap content fingerprint for diffing. */
function hashView(view: unknown): number {
  const s = JSON.stringify(view);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function diffClass<T extends { id: string }>(
  views: T[],
  cached: Map<string, number>,
  hashes: Map<string, number>,
): { upsert: T[]; remove: string[]; fresh: string[] } {
  const upsert: T[] = [];
  const fresh: string[] = [];
  const seen = new Set<string>();
  for (const v of views) {
    seen.add(v.id);
    // Precomputed once per pub; fall back to hashing only for entities that
    // slipped in outside a pub (defensive — merge points keep hashes fresh).
    const h = hashes.get(v.id) ?? hashView(v);
    if (cached.get(v.id) !== h) {
      if (!cached.has(v.id)) fresh.push(v.id); // first delivery to this session
      upsert.push(v);
      cached.set(v.id, h);
    }
  }
  const remove: string[] = [];
  for (const id of cached.keys()) {
    if (!seen.has(id)) {
      remove.push(id);
      cached.delete(id);
    }
  }
  return { upsert, remove, fresh };
}

/**
 * Interest management, moved off the sim: with a viewport set, the world
 * payload contains only entities inside the (padded) view — plus everything
 * the player owns, so their empire stays fully visible/manageable.
 */
function buildState(session: Session, now: number, includeRoads = true): StateMsg {
  const pid = session.playerId!;
  const v = session.view ? padView(session.view) : null;

  let cities: CityView[];
  let nodes: NodeView[];
  if (!v) {
    cities = [...mirror.cities.values()];
    nodes = [...mirror.nodes.values()];
  } else {
    // Bucket query (superset) → precise re-check; own assets always included.
    cities = [];
    const cityIds = mirror.cityIdx.query(v);
    for (const id of cityIds) {
      const c = mirror.cities.get(id);
      if (c && inView(c.lat, c.lng, v)) cities.push(c);
    }
    for (const id of mirror.citiesByOwner.get(pid) ?? []) {
      if (!cityIds.has(id)) {
        const c = mirror.cities.get(id);
        if (c) cities.push(c);
      }
    }
    nodes = [];
    const nodeIds = mirror.nodeIdx.query(v);
    for (const id of nodeIds) {
      const n = mirror.nodes.get(id);
      if (n && inView(n.lat, n.lng, v)) nodes.push(n);
    }
    // Owned outposts always (the sidebar lists them), even off-view.
    for (const id of mirror.outpostsByOwner.get(pid) ?? []) {
      if (!nodeIds.has(id)) {
        const n = mirror.nodes.get(id);
        if (n) nodes.push(n);
      }
    }
  }
  const armies: ArmyView[] = [];
  for (const a of mirror.armies.values()) {
    if (!v || a.ownerId === pid || (bboxHits(mirror.armyBbox.get(a.id), v) && pathInView(a.path, v))) {
      armies.push(maskArmy(a, pid));
    }
  }
  const caravans: CaravanView[] = [];
  for (const c of mirror.caravans.values()) {
    if (!v || c.ownerId === pid || (bboxHits(mirror.caravanBbox.get(c.id), v) && pathInView(c.path, v))) {
      caravans.push(maskCaravan(c, pid));
    }
  }
  // Road filtering runs only when the global road set changed (or on full
  // snapshots) — the viewport is fixed for a cache's lifetime, so unchanged
  // global roads ⇒ unchanged filtered roads.
  const roads = !includeRoads
    ? []
    : !v
      ? mirror.roads
      : mirror.roads.filter(
          (r) =>
            r.ownerId === pid ||
            pathInView(
              r.path ?? [
                { lat: r.fromLat, lng: r.fromLng },
                { lat: r.toLat, lng: r.toLng },
              ],
              v,
            ),
        );

  const me: MeBlock = session.me ?? {
    playerId: pid,
    name: session.playerName,
    cities: [],
    capitalId: null,
    newCity: null,
    cityRoads: [],
    supplyRoutes: [],
    diplo: { relations: [], incoming: [], outgoing: [], oathbreakerUntil: 0 },
    alliance: null,
    chat: [],
    orders: [],
    reports: [],
  };

  return {
    type: 'state',
    now,
    me,
    world: { cities, nodes, armies, caravans, roads, playerCount: mirror.playerCount },
  };
}

/** Research-mode exposure edges: which entities reached this player, when.
 * First-seen per cache lifetime (a view change is a genuine re-exposure). */
const EXPOSURE = process.env.RESEARCH === '1';
function logExposure(session: Session, ids: string[]) {
  if (!EXPOSURE || !session.playerId || ids.length === 0) return;
  // Chunk so a whole-world snapshot never produces an oversized IPC message.
  for (let i = 0; i < ids.length; i += 500) {
    tell({ t: 'exposure', playerId: session.playerId, ids: ids.slice(i, i + 500) });
  }
}

function pushState(session: Session, now = Date.now()) {
  if (!session.playerId) return;
  // Backpressure: a client that can't drain its socket doesn't get more world
  // pushed at it. Skipping BEFORE diffing keeps the delta cache consistent —
  // the skipped changes ride along in the next push.
  if (session.ws.bufferedAmount > 2_000_000) return;
  const roadsChanged = !session.cache || session.cache.roadsHash !== mirror.roadsHash;
  const full = buildState(session, now, roadsChanged);

  if (!session.cache) {
    const cache: DeltaCache = {
      cities: new Map(),
      nodes: new Map(),
      armies: new Map(),
      caravans: new Map(),
      roadsHash: mirror.roadsHash,
    };
    for (const c of full.world.cities) cache.cities.set(c.id, mirror.cityHash.get(c.id) ?? hashView(c));
    for (const n of full.world.nodes) cache.nodes.set(n.id, mirror.nodeHash.get(n.id) ?? hashView(n));
    for (const a of full.world.armies) cache.armies.set(a.id, mirror.armyHash.get(a.id) ?? hashView(a));
    for (const v of full.world.caravans) cache.caravans.set(v.id, mirror.caravanHash.get(v.id) ?? hashView(v));
    session.cache = cache;
    send(session.ws, full);
    // A full snapshot exposes everything in it.
    logExposure(session, [
      ...full.world.cities.map((e) => e.id),
      ...full.world.armies.map((e) => e.id),
      ...full.world.caravans.map((e) => e.id),
    ]);
    return;
  }

  const c = session.cache;
  const cities = diffClass(full.world.cities, c.cities, mirror.cityHash);
  const nodes = diffClass(full.world.nodes, c.nodes, mirror.nodeHash);
  const armies = diffClass(full.world.armies, c.armies, mirror.armyHash);
  const caravans = diffClass(full.world.caravans, c.caravans, mirror.caravanHash);
  c.roadsHash = mirror.roadsHash;
  logExposure(session, [...cities.fresh, ...armies.fresh, ...caravans.fresh]);

  send(session.ws, {
    type: 'delta',
    now,
    me: full.me,
    playerCount: full.world.playerCount,
    upsert: {
      ...(cities.upsert.length ? { cities: cities.upsert } : {}),
      ...(nodes.upsert.length ? { nodes: nodes.upsert } : {}),
      ...(armies.upsert.length ? { armies: armies.upsert } : {}),
      ...(caravans.upsert.length ? { caravans: caravans.upsert } : {}),
    },
    remove: {
      ...(cities.remove.length ? { cities: cities.remove } : {}),
      ...(nodes.remove.length ? { nodes: nodes.remove } : {}),
      ...(armies.remove.length ? { armies: armies.remove } : {}),
      ...(caravans.remove.length ? { caravans: caravans.remove } : {}),
    },
    ...(roadsChanged ? { roads: full.world.roads } : {}),
  });
}

// ---- client message handling ----

async function handleAuth(session: Session, msg: { idToken?: unknown; name?: unknown }) {
  let user: VerifiedUser;
  try {
    user = await verify(String(msg.idToken ?? ''));
  } catch {
    throw new Error('Sign-in failed or expired. Please sign in again.');
  }

  // Token refreshes re-auth the same socket (~hourly) — no new login, just a
  // fresh welcome + snapshot, matching the pre-split behavior.
  if (session.uid === user.uid && session.playerId) {
    session.cache = null;
    send(session.ws, {
      type: 'welcome',
      playerId: session.playerId,
      name: session.playerName,
      email: session.email,
      isAdmin: isAdminEmail(session.email),
    });
    pushState(session);
    return;
  }

  if (session.playerId) tell({ t: 'sessionEnd', sid: session.sid }); // switched accounts mid-socket

  const rawName = String(msg.name ?? user.name ?? '').trim().slice(0, 20);
  const res = await ask<Extract<SimToGw, { t: 'loginRes' }>>({
    t: 'login',
    reqId: ++reqSeq,
    sid: session.sid,
    uid: user.uid,
    email: user.email,
    name: rawName || null,
  });
  if (!res.ok) {
    if (res.needName) return send(session.ws, { type: 'needName' });
    throw new Error(res.error ?? 'Sign-in failed.');
  }
  session.uid = user.uid;
  session.playerId = res.playerId!;
  session.email = res.email ?? user.email;
  session.playerName = res.name ?? '???';
  session.me = res.me ?? null;
  session.cache = null;
  send(session.ws, {
    type: 'welcome',
    playerId: session.playerId,
    name: session.playerName,
    email: session.email,
    isAdmin: isAdminEmail(session.email),
  });
  pushState(session);
}

async function handleMessage(session: Session, msg: ClientMsg) {
  if (msg.type === 'auth') return handleAuth(session, msg);
  if (!session.playerId) throw new Error('Sign in first.');

  if (msg.type === 'view') {
    session.view = parseViewport(msg);
    session.cache = null; // view changed → next push is a full snapshot
    tell({ t: 'viewLog', sid: session.sid, playerId: session.playerId, view: session.view });
    pushState(session);
    return;
  }
  if (msg.type === 'leaderboard') {
    const res = await ask<Extract<SimToGw, { t: 'leaderboardRes' }>>({
      t: 'leaderboard',
      reqId: ++reqSeq,
      playerId: session.playerId,
    });
    send(session.ws, { type: 'leaderboard', rows: res.rows, you: res.you, alliances: res.alliances });
    return;
  }
  if (msg.type === 'adminStats') {
    if (!isAdminEmail(session.email)) throw new Error('Not authorized.');
    const res = await ask<Extract<SimToGw, { t: 'adminStatsRes' }>>({
      t: 'adminStats',
      reqId: ++reqSeq,
      email: session.email,
    });
    if (!res.ok || !res.data) throw new Error(res.error ?? 'Stats unavailable.');
    send(session.ws, res.data);
    return;
  }

  const res = await ask<Extract<SimToGw, { t: 'actRes' }>>({
    t: 'act',
    reqId: ++reqSeq,
    sid: session.sid,
    playerId: session.playerId,
    msg,
  });
  // Correlated result when the client asked for one (the ack is only sent
  // after the sim reports the action applied AND durably journaled).
  if (msg.aid) send(session.ws, { type: 'ack', aid: msg.aid, ok: res.ok, ...(res.error ? { error: res.error } : {}) });
  if (!res.ok) {
    if (!msg.aid) throw new Error(res.error ?? 'Something went wrong.'); // legacy error path
    return;
  }
  // Fold the actor's fresh entities into the mirror and push immediately —
  // everyone else picks the change up on the next publication.
  if (res.own) {
    for (const a of res.own.armies) {
      mirror.armies.set(a.id, a);
      mirror.armyHash.set(a.id, hashView(a));
      mirror.armyBbox.set(a.id, pathBbox(a.path));
    }
    for (const v of res.own.caravans) {
      mirror.caravans.set(v.id, v);
      mirror.caravanHash.set(v.id, hashView(v));
      mirror.caravanBbox.set(v.id, pathBbox(v.path));
    }
  }
  if (res.roads) {
    mirror.roads = res.roads;
    mirror.roadsHash = hashView(res.roads);
  }
  if (res.me) session.me = res.me;
  pushState(session, res.now);
}

// ---- WebSocket plumbing ----

const httpServer = http.createServer();

// Optionally serve the built web client from the same origin/port (CLIENT_DIR),
// so a single-service deploy (e.g. Railway) needs one domain: plain HTTP GETs
// return static files with an SPA fallback, while WebSocket upgrades still go to
// the WebSocketServer below. In local dev CLIENT_DIR is unset and Vite serves
// the client separately.
const CLIENT_DIR = process.env.CLIENT_DIR;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json',
};
if (CLIENT_DIR) {
  httpServer.on('request', (req, res) => {
    void (async () => {
      const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
      const rel = normalize(path).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
      const wanted = rel === '' ? 'index.html' : rel;
      for (const candidate of [wanted, 'index.html']) {
        try {
          const body = await readFile(join(CLIENT_DIR, candidate));
          res.writeHead(200, { 'content-type': MIME[extname(candidate)] ?? 'application/octet-stream' });
          return res.end(body);
        } catch {
          /* try SPA fallback */
        }
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    })();
  });
}

// 64 KiB is far above any legitimate message (drawn road paths included) and
// far below anything that could hurt us.
const wss = new WebSocketServer({ server: httpServer, maxPayload: 64 * 1024 });

/** Token bucket: 50 msgs/s sustained, bursts to 250 (a mass attack order is
 * a legitimate burst; a flood is not). Overridable for tests/tools. */
const RATE_PER_SEC = Number(process.env.RATE_PER_SEC ?? 50);
const RATE_BURST = Number(process.env.RATE_BURST ?? 250);

wss.on('connection', (ws) => {
  const session: Session = {
    ws,
    sid: `${GW_ID}:${++sidSeq}`,
    uid: null,
    playerId: null,
    email: null,
    playerName: '???',
    view: null,
    cache: null,
    me: null,
    queue: Promise.resolve(),
  };
  sessions.add(session);
  let tokens = RATE_BURST;
  let lastRefill = Date.now();
  let alive = true;
  ws.on('pong', () => (alive = true));
  const heartbeat = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 30_000);

  ws.on('message', (raw) => {
    const now = Date.now();
    tokens = Math.min(RATE_BURST, tokens + ((now - lastRefill) / 1000) * RATE_PER_SEC);
    lastRefill = now;
    if (tokens < 1) {
      return send(ws, { type: 'error', message: 'Slow down — too many messages.' });
    }
    tokens -= 1;
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', message: 'Bad message.' });
    }
    // FIFO: strictly one in-flight message per session, in arrival order.
    session.queue = session.queue.then(() =>
      handleMessage(session, msg).catch((err) => {
        const text = err instanceof Error ? err.message : 'Something went wrong.';
        if (msg.aid) send(ws, { type: 'ack', aid: msg.aid, ok: false, error: text });
        else send(ws, { type: 'error', message: text });
      }),
    );
  });

  const bye = () => {
    clearInterval(heartbeat);
    if (sessions.delete(session) && session.playerId) tell({ t: 'sessionEnd', sid: session.sid });
  };
  ws.on('close', bye);
  ws.on('error', bye);
});

process.on('message', (m: SimToGw | { t: 'conn' }, handle) => {
  if (m.t === 'conn') {
    const socket = handle as Socket;
    httpServer.emit('connection', socket);
    socket.resume();
    return;
  }
  if (m.t === 'pub') return applyPub(m);
  const waiter = pending.get((m as { reqId: number }).reqId);
  if (waiter) {
    pending.delete((m as { reqId: number }).reqId);
    waiter(m);
  }
});

// Orphaned by the primary (crash or dev-mode restart) → exit with it.
process.on('disconnect', () => process.exit(0));

// Feed the primary's /stats endpoint.
setInterval(() => {
  if (process.connected) {
    process.send!({ t: 'gwStats', rssMb: Math.round(process.memoryUsage.rss() / 1048576) });
  }
}, 10_000);

process.send!({ t: 'gwReady' });
