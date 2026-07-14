import { WebSocketServer, WebSocket } from 'ws';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdminPlayerRow, ClientMsg, ServerMsg, StateMsg } from '../../shared/types.ts';
import { BROADCAST_MS, GAME_SPEED, SAVE_MS, TICK_MS } from './defs.ts';
import { Game, emptyStats, emptyWorld, type World } from './game.ts';
import { verifyIdToken, type VerifiedUser } from './firebase.ts';
import { inView, padView, parseViewport, pathInView, type Viewport } from './spatial.ts';
import { Wal } from './wal.ts';

// Deploy-specific settings (admin emails, …) live in server/.env — a KEY=VALUE
// file that is gitignored, so nothing personal is committed. Real environment
// variables take precedence over the file.
try {
  const envFile = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.env'), 'utf8');
  for (const line of envFile.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {
  /* no .env file — fine, plain environment variables still work */
}

/** Accounts (by verified sign-in email) allowed to query admin usage stats. */
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

// Test-only escape hatch: when ALLOW_TEST_AUTH=1, a token of the form
// "test:<uid>:<email>" is accepted without contacting Firebase, so the e2e
// suite can run offline. Never enabled in production.
const ALLOW_TEST_AUTH = process.env.ALLOW_TEST_AUTH === '1';

async function verify(idToken: string): Promise<VerifiedUser> {
  if (ALLOW_TEST_AUTH && idToken.startsWith('test:')) {
    const [, uid, email] = idToken.split(':');
    if (!uid) throw new Error('Bad test token.');
    return { uid, email: email ?? null, name: null };
  }
  return verifyIdToken(idToken);
}

const PORT = Number(process.env.PORT ?? 3001);
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const SAVE_FILE = process.env.WORLD_FILE ?? join(DATA_DIR, 'world.json');

function loadWorld(): World {
  if (existsSync(SAVE_FILE)) {
    try {
      const world = JSON.parse(readFileSync(SAVE_FILE, 'utf8')) as World;
      world.nodes ??= {};
      world.caravans ??= {};
      world.cityRoads ??= {};
      world.supplyRoutes ??= {};
      world.rngState ??= 0x9e3779b9;
      world.walSeq ??= 0;
      // Cities from before merchant shipping lack the ship fields.
      for (const c of Object.values(world.cities)) {
        const legacy = c as { merchantShips?: number; shipBuild?: unknown };
        legacy.merchantShips ??= 0;
        if (legacy.shipBuild === undefined) legacy.shipBuild = null;
      }
      // Pre-drawn-path city roads had no `path`; give them the straight A→B line.
      for (const r of Object.values(world.cityRoads)) {
        if (!Array.isArray((r as { path?: unknown }).path)) {
          const a = world.cities[r.aCityId];
          const b = r.bCityId ? world.cities[r.bCityId] : undefined;
          r.path =
            a && b
              ? [
                  { lat: a.lat, lng: a.lng },
                  { lat: b.lat, lng: b.lng },
                ]
              : [];
        }
      }
      // Migrate pre-logistics caravans (had homeCityId, no kind).
      for (const v of Object.values(world.caravans)) {
        const legacy = v as { kind?: string; homeCityId?: string; destCityId?: string };
        if (!legacy.kind) {
          legacy.kind = 'harvest';
          legacy.destCityId ??= legacy.homeCityId;
          delete legacy.homeCityId;
        }
      }
      for (const [id, p] of Object.entries(world.players)) {
        const legacy = p as { uid?: string; cityId?: string | null; cityIds?: string[] };
        // Pre-Firebase saves keyed players by a random token; those accounts can
        // no longer be signed into, so retire them (and their cities) on load.
        if (!legacy.uid) {
          if (legacy.cityId) delete world.cities[legacy.cityId];
          delete world.players[id];
          continue;
        }
        // Migrate single-city saves (cityId) to the multi-city model (cityIds).
        if (!legacy.cityIds) {
          legacy.cityIds = legacy.cityId ? [legacy.cityId] : [];
          delete legacy.cityId;
        }
        // Pre-admin-panel saves lack usage stats.
        (p as { stats?: unknown }).stats ??= emptyStats();
      }
      console.log(
        `Loaded world: ${Object.keys(world.players).length} players, ${Object.keys(world.cities).length} cities`,
      );
      return world;
    } catch (err) {
      console.error('Failed to load world save, starting fresh:', err);
    }
  }
  return emptyWorld();
}

// Persistence is async (atomic tmp+rename) so a growing world doesn't block
// the game loop on disk I/O. The sync variant is only used on shutdown.
let saveInFlight = false;
async function saveWorld(world: World) {
  if (saveInFlight) return;
  saveInFlight = true;
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = SAVE_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(world));
    await fsp.rename(tmp, SAVE_FILE);
    // Entries up to world.walSeq are folded into this snapshot — rotate the log.
    wal.rotate();
  } catch (err) {
    console.error('World save failed:', err);
  } finally {
    saveInFlight = false;
  }
}

function saveWorldSync(world: World) {
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = SAVE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(world));
  renameSync(tmp, SAVE_FILE);
  wal.rotate();
}

const game = new Game(loadWorld());

/**
 * Apply a validated client action to the game. Shared by the live message
 * handler and WAL replay, so recovery re-runs exactly the same code path.
 */
function applyAction(playerId: string, msg: ClientMsg, now: number) {
  const player = game.world.players[playerId];
  if (!player) throw new Error('Unknown player.');
  if (msg.type === 'found') {
    game.foundCity(player, Number(msg.lat), Number(msg.lng), String(msg.cityName ?? ''), now);
  } else if (msg.type === 'upgrade') {
    game.upgrade(player, String(msg.cityId), msg.building, now);
  } else if (msg.type === 'train') {
    game.train(player, String(msg.cityId), msg.unit, Number(msg.count), now);
  } else if (msg.type === 'buildShips') {
    game.buildShips(player, String(msg.cityId), Number(msg.count), now);
  } else if (msg.type === 'outpost') {
    game.buildOutpost(player, String(msg.cityId), String(msg.nodeId), now);
  } else if (msg.type === 'road') {
    game.buildRoad(player, String(msg.nodeId), msg.path, now);
  } else if (msg.type === 'ship') {
    game.shipResources(player, String(msg.fromCityId), String(msg.toCityId), msg.cargo ?? {}, msg.escort, now);
  } else if (msg.type === 'cityRoad') {
    game.buildCityRoad(player, String(msg.aCityId), String(msg.bCityId), msg.path, now);
  } else if (msg.type === 'roadConnect') {
    game.buildRoadConnect(player, String(msg.fromCityId), msg.path, now);
  } else if (msg.type === 'roadUpgrade') {
    game.upgradeCityRoad(player, String(msg.roadId), now);
  } else if (msg.type === 'routeCreate') {
    game.createSupplyRoute(player, String(msg.fromCityId), String(msg.toCityId), msg.cargo ?? {}, now);
  } else if (msg.type === 'routeCancel') {
    game.cancelSupplyRoute(player, String(msg.routeId));
  } else if (msg.type === 'attack') {
    game.attack(player, String(msg.cityId), msg.targetType, String(msg.targetId), msg.units ?? {}, now, msg.intent ?? 'raid');
  } else {
    throw new Error('Unknown message type.');
  }
}

// ---- WAL recovery (Option A+ 2a) ----
// Replay any mutations journaled after the snapshot this world was loaded from.
const wal = new Wal(process.env.WAL_FILE ?? join(DATA_DIR, 'wal.log'));
{
  const entries = wal.recover(game.world.walSeq);
  let replayed = 0;
  for (const e of entries) {
    try {
      game.tick(e.t); // advance due events to the entry's original moment
      if (e.k === 'newp' && e.u) {
        if (!game.findByUid(e.u.uid)) game.createPlayer(e.u.uid, e.u.email, e.u.name);
      } else if (e.k === 'act' && e.p && e.m) {
        applyAction(e.p, e.m as ClientMsg, e.t);
      }
      replayed++;
    } catch (err) {
      console.warn(`WAL replay: entry ${e.q} skipped (${err instanceof Error ? err.message : err})`);
    }
    game.world.walSeq = Math.max(game.world.walSeq, e.q);
  }
  if (entries.length) console.log(`WAL: replayed ${replayed}/${entries.length} entries after snapshot`);
}

/** Per-session content hashes for delta sync (Option A+ 2b). */
interface DeltaCache {
  cities: Map<string, number>;
  nodes: Map<string, number>;
  armies: Map<string, number>;
  caravans: Map<string, number>;
  roadsHash: number;
}

interface Session {
  ws: WebSocket;
  playerId: string | null;
  /** Verified sign-in email (from the ID token), used for the admin gate. */
  email: string | null;
  /** When this socket authenticated as its player — start of the session. */
  loginAt: number | null;
  /** Map viewport this client is watching; null = whole world (legacy clients). */
  view: Viewport | null;
  /** null = next push must be a full snapshot (new session or view change). */
  cache: DeltaCache | null;
}

const sessions = new Set<Session>();

/** Sessions kept per player for the admin report (most recent last). */
const MAX_SESSION_HISTORY = 50;

/** Close out a session's play-time bookkeeping (disconnect or identity switch). */
function endSession(session: Session, now: number) {
  const player = session.playerId ? game.world.players[session.playerId] : null;
  if (player && session.loginAt !== null) {
    const durMs = Math.max(0, now - session.loginAt);
    player.stats.totalOnlineMs += durMs;
    player.stats.sessions.push({ at: session.loginAt, durMs });
    if (player.stats.sessions.length > MAX_SESSION_HISTORY) {
      player.stats.sessions.splice(0, player.stats.sessions.length - MAX_SESSION_HISTORY);
    }
    player.stats.lastSeenAt = now;
  }
  session.loginAt = null;
}

/** Build the admin usage report (totals + one row per player). */
function adminStats(now: number): ServerMsg {
  const w = game.world;
  const liveByPlayer = new Map<string, number>(); // playerId → session start
  for (const s of sessions) {
    if (s.playerId && s.loginAt !== null) {
      const prev = liveByPlayer.get(s.playerId);
      liveByPlayer.set(s.playerId, prev === undefined ? s.loginAt : Math.min(prev, s.loginAt));
    }
  }
  const players: AdminPlayerRow[] = Object.values(w.players).map((p) => {
    const liveSince = liveByPlayer.get(p.id);
    return {
      id: p.id,
      name: p.name,
      email: p.email,
      createdAt: p.createdAt,
      cities: p.cityIds.length,
      logins: p.stats.logins,
      lastLoginAt: p.stats.lastLoginAt,
      lastSeenAt: liveSince !== undefined ? now : p.stats.lastSeenAt,
      totalOnlineMs: p.stats.totalOnlineMs,
      online: liveSince !== undefined,
      currentSessionMs: liveSince !== undefined ? now - liveSince : 0,
      sessions: p.stats.sessions.slice(-10),
    };
  });
  // Online empires first, then most recently seen.
  players.sort((a, b) =>
    a.online !== b.online ? (a.online ? -1 : 1) : (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
  );
  return {
    type: 'adminStats',
    now,
    totals: {
      players: players.length,
      online: liveByPlayer.size,
      cities: Object.keys(w.cities).length,
      outposts: Object.values(w.nodes).filter((n) => n.outpost).length,
      armies: Object.keys(w.armies).length,
      caravans: Object.keys(w.caravans).length,
      roads: Object.keys(w.cityRoads).length,
    },
    players,
  };
}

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

/** Diff one entity class against the session cache; returns changed views + removed ids. */
function diffClass<T extends { id: string }>(
  views: T[],
  cached: Map<string, number>,
): { upsert: T[]; remove: string[] } {
  const upsert: T[] = [];
  const seen = new Set<string>();
  for (const v of views) {
    seen.add(v.id);
    const h = hashView(v);
    if (cached.get(v.id) !== h) {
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
  return { upsert, remove };
}

/**
 * Interest management: with a viewport set, the world payload contains only
 * entities inside the (padded) view — plus everything the player owns, so their
 * own empire is always fully visible/manageable regardless of where they look.
 */
function stateFor(playerId: string, now: number, view: Viewport | null): StateMsg {
  const player = game.world.players[playerId];
  const cityIds = player?.cityIds ?? [];
  const cities = cityIds
    .map((id) => game.world.cities[id])
    .filter((c) => c)
    .map((c) => game.myCityView(c, now));

  const v = view ? padView(view) : null;
  const w = game.world;

  let worldCities;
  let worldNodes;
  let worldArmies;
  let worldCaravans;
  let worldRoads;
  if (!v) {
    worldCities = Object.values(w.cities).map((c) => game.cityView(c));
    worldNodes = Object.values(w.nodes).map((n) => game.nodeView(n, now));
    worldArmies = Object.values(w.armies).map((a) => game.armyView(a, playerId));
    worldCaravans = Object.values(w.caravans).map((c2) => game.caravanView(c2, playerId));
    worldRoads = game.roadViews();
  } else {
    // Static entities via the bucket index (superset), re-checked precisely.
    worldCities = [];
    const cityIds2 = game.cityIndex.query(v);
    for (const id of cityIds2) {
      const c = w.cities[id];
      if (c && inView(c.lat, c.lng, v)) worldCities.push(game.cityView(c));
    }
    for (const id of cityIds) {
      const c = w.cities[id];
      if (c && !cityIds2.has(id)) worldCities.push(game.cityView(c)); // own cities always
    }
    worldNodes = [];
    const nodeIds = game.nodeIndex.query(v);
    for (const id of nodeIds) {
      const n = w.nodes[id];
      if (n && inView(n.lat, n.lng, v)) worldNodes.push(game.nodeView(n, now));
    }
    for (const n of Object.values(w.nodes)) {
      // Owned outposts always (the sidebar lists them), even off-view.
      if (n.outpost && !nodeIds.has(n.id)) {
        const oc = w.cities[n.outpost.cityId];
        if (oc?.ownerId === playerId) worldNodes.push(game.nodeView(n, now));
      }
    }
    worldArmies = [];
    for (const a of Object.values(w.armies)) {
      if (a.ownerId === playerId || pathInView(a.path, v)) worldArmies.push(game.armyView(a, playerId));
    }
    worldCaravans = [];
    for (const c2 of Object.values(w.caravans)) {
      if (c2.ownerId === playerId || pathInView(c2.path, v)) {
        worldCaravans.push(game.caravanView(c2, playerId));
      }
    }
    worldRoads = game
      .roadViews()
      .filter(
        (r) =>
          r.ownerId === playerId ||
          pathInView(
            r.path ?? [
              { lat: r.fromLat, lng: r.fromLng },
              { lat: r.toLat, lng: r.toLng },
            ],
            v,
          ),
      );
  }

  return {
    type: 'state',
    now,
    me: {
      playerId,
      name: player?.name ?? '???',
      cities,
      capitalId: cityIds[0] ?? null,
      newCity: player ? game.newCityInfo(player, now) : null,
      cityRoads: player ? game.cityRoadViews(player) : [],
      supplyRoutes: player ? game.supplyRouteViews(player) : [],
      reports: player ? [...player.reports].reverse() : [],
    },
    world: {
      cities: worldCities,
      nodes: worldNodes,
      armies: worldArmies,
      caravans: worldCaravans,
      roads: worldRoads,
      playerCount: Object.keys(w.players).length,
    },
  };
}

function pushState(session: Session, now = Date.now()) {
  if (!session.playerId) return;
  const full = stateFor(session.playerId, now, session.view);

  if (!session.cache) {
    // First push (or view change): send the full snapshot and prime the cache.
    const cache: DeltaCache = {
      cities: new Map(),
      nodes: new Map(),
      armies: new Map(),
      caravans: new Map(),
      roadsHash: hashView(full.world.roads),
    };
    for (const c of full.world.cities) cache.cities.set(c.id, hashView(c));
    for (const n of full.world.nodes) cache.nodes.set(n.id, hashView(n));
    for (const a of full.world.armies) cache.armies.set(a.id, hashView(a));
    for (const v of full.world.caravans) cache.caravans.set(v.id, hashView(v));
    session.cache = cache;
    send(session.ws, full);
    return;
  }

  // Delta push: only entities whose content changed since this session's last push.
  const c = session.cache;
  const cities = diffClass(full.world.cities, c.cities);
  const nodes = diffClass(full.world.nodes, c.nodes);
  const armies = diffClass(full.world.armies, c.armies);
  const caravans = diffClass(full.world.caravans, c.caravans);
  const roadsHash = hashView(full.world.roads);
  const roadsChanged = roadsHash !== c.roadsHash;
  c.roadsHash = roadsHash;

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

function broadcast() {
  const now = Date.now();
  for (const s of sessions) pushState(s, now);
}

const wss = new WebSocketServer({ port: PORT });

wss.on('connection', (ws) => {
  const session: Session = { ws, playerId: null, email: null, loginAt: null, view: null, cache: null };
  sessions.add(session);

  ws.on('message', async (raw) => {
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', message: 'Bad message.' });
    }
    const now = Date.now();
    try {
      switch (msg.type) {
        case 'auth': {
          let user: VerifiedUser;
          try {
            user = await verify(String(msg.idToken ?? ''));
          } catch {
            throw new Error('Sign-in failed or expired. Please sign in again.');
          }
          let player = game.findByUid(user.uid);
          if (!player) {
            const rawName = String(msg.name ?? user.name ?? '').trim().slice(0, 20);
            if (rawName.length < 2) {
              // Known account, but we still need an empire name from the client.
              return send(ws, { type: 'needName' });
            }
            player = game.createPlayer(user.uid, user.email, rawName);
            wal.append({
              k: 'newp',
              q: ++game.world.walSeq,
              t: now,
              u: { uid: user.uid, email: user.email, name: rawName },
            });
          } else if (user.email && player.email !== user.email) {
            player.email = user.email;
          }
          session.email = user.email;
          // Token refreshes re-auth the same socket (~hourly) — only a genuinely
          // new identity on this socket counts as a login.
          if (session.playerId !== player.id) {
            if (session.playerId) endSession(session, now); // switched accounts mid-socket
            player.stats.logins++;
            player.stats.lastLoginAt = now;
            session.loginAt = now;
          }
          session.playerId = player.id;
          session.cache = null; // fresh identity → full snapshot next
          const isAdmin = !!user.email && ADMIN_EMAILS.has(user.email.toLowerCase());
          send(ws, { type: 'welcome', playerId: player.id, name: player.name, email: player.email, isAdmin });
          pushState(session, now);
          break;
        }
        case 'view': {
          // Viewport subscription — no auth-sensitive data, but require a session.
          if (!session.playerId) break;
          session.view = parseViewport(msg);
          session.cache = null; // view changed → next push is a full snapshot
          pushState(session, now); // reveal the new area immediately
          break;
        }
        case 'adminStats': {
          if (!session.playerId) throw new Error('Sign in first.');
          if (!session.email || !ADMIN_EMAILS.has(session.email.toLowerCase())) {
            throw new Error('Not authorized.');
          }
          send(ws, adminStats(now));
          break;
        }
        default: {
          if (!session.playerId) throw new Error('Sign in first.');
          const player = game.world.players[session.playerId];
          if (!player) throw new Error('Unknown player.');
          player.stats.lastSeenAt = now;
          applyAction(player.id, msg, now);
          // The action succeeded — journal it so a crash can replay it.
          wal.append({ k: 'act', q: ++game.world.walSeq, t: now, p: player.id, m: msg });
          // Instant feedback for the actor only; everyone else learns via the
          // 2 s interval broadcast. Fanning out to all sessions per action is
          // O(actions × sessions) and was the top bandwidth cost at load.
          pushState(session, now);
        }
      }
    } catch (err) {
      send(ws, { type: 'error', message: err instanceof Error ? err.message : 'Something went wrong.' });
    }
  });

  ws.on('close', () => {
    endSession(session, Date.now());
    sessions.delete(session);
  });
  ws.on('error', () => {
    endSession(session, Date.now());
    sessions.delete(session);
  });
});

// Perf instrumentation (METRICS=1): tick/broadcast p95 printed every 10 s.
const METRICS = process.env.METRICS === '1';
const tickDurations: number[] = [];
const bcastDurations: number[] = [];
const p95 = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)] : 0);

setInterval(() => {
  const t0 = performance.now();
  game.tick(Date.now());
  if (METRICS) tickDurations.push(performance.now() - t0);
}, TICK_MS);
setInterval(() => {
  const t0 = performance.now();
  broadcast();
  if (METRICS) bcastDurations.push(performance.now() - t0);
}, BROADCAST_MS);
setInterval(() => saveWorld(game.world), SAVE_MS);
if (METRICS) {
  setInterval(() => {
    console.log(
      `[metrics] sessions=${sessions.size} tick p95=${p95(tickDurations).toFixed(1)}ms broadcast p95=${p95(bcastDurations).toFixed(1)}ms`,
    );
    tickDurations.length = 0;
    bcastDurations.length = 0;
  }, 10_000);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    const now = Date.now();
    for (const s of sessions) endSession(s, now); // bank live play time
    saveWorldSync(game.world);
    console.log('World saved. Bye.');
    process.exit(0);
  });
}

console.log(`WorldWar server on ws://localhost:${PORT} (game speed ${GAME_SPEED}x)`);
