/**
 * Primary process: the simulation, plus the TCP front door (Option A+ 2c).
 *
 * Topology: this process runs the Game, WAL, tick loop and persistence — and
 * accepts raw TCP connections only to hand them straight to one of N forked
 * gateway processes (round-robin). Gateways terminate WebSockets, verify
 * Firebase tokens, and do all per-session filtering/diffing; the sim sees
 * logins, actions and session ends, and publishes one world blob every
 * broadcast tick (see protocol.ts). Everything shares one port, no broker.
 *
 * Off-thread work (Option A+ 2d): world snapshots are serialized+written in a
 * worker thread, and attack pathfinding runs in a small A* worker pool (with
 * inline fallback — findPath is deterministic, so WAL replay just recomputes).
 */
import { type ChildProcess, fork } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { ClientMsg } from '../../shared/types.ts';
import { BROADCAST_MS, GAME_SPEED, RULES_VERSION, SAVE_MS, TICK_MS } from './defs.ts';
import { attackRouteQuery, emptyStats, emptyWorld, Game, type ResearchEvent, type RouteHint, type World } from './game.ts';
import { PathPool } from './pathpool.ts';
import type { GwToSim, MeBlock, Pub, SimToGw } from './protocol.ts';
import { Wal } from './wal.ts';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

// Deploy-specific settings (admin emails, …) live in server/.env — a KEY=VALUE
// file that is gitignored, so nothing personal is committed. Real environment
// variables take precedence over the file. Loaded before forking gateways so
// children inherit the merged environment.
try {
  const envFile = readFileSync(join(SRC_DIR, '..', '.env'), 'utf8');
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

const PORT = Number(process.env.PORT ?? 3001);
const GATEWAYS = Math.max(1, Number(process.env.GATEWAYS ?? 2));
const PATH_WORKERS = Math.max(0, Number(process.env.PATH_WORKERS ?? 2));
const DATA_DIR = join(SRC_DIR, '..', 'data');
const SAVE_FILE = process.env.WORLD_FILE ?? join(DATA_DIR, 'world.json');
// Ephemeral/research servers (NO_SAVE=1) load the snapshot read-only and never
// persist. Without this, many concurrent servers sharing the default
// data/world.json race on the save/rotate and corrupt it, so later servers
// refuse to boot ("corrupted saves") — the multi-world batch-startup failure.
const NO_SAVE = process.env.NO_SAVE === '1';

/** Newest world schema this build reads/writes. */
const WORLD_SCHEMA_V = 1;

function loadWorld(): World {
  // Fail CLOSED: a corrupted snapshot must never silently become a fresh
  // world for a persistent game. Try the snapshot, then its .bak; if both
  // exist but neither parses, refuse to boot (ALLOW_FRESH_WORLD=1 overrides).
  const candidates = [SAVE_FILE, SAVE_FILE + '.bak'];
  let lastError: unknown = null;
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      return migrateWorld(JSON.parse(readFileSync(file, 'utf8')) as World, file);
    } catch (err) {
      lastError = err;
      console.error(`World load failed for ${file}:`, err);
    }
  }
  if (lastError && process.env.ALLOW_FRESH_WORLD !== '1') {
    console.error('Refusing to start with a fresh world over corrupted saves. Set ALLOW_FRESH_WORLD=1 to override.');
    process.exit(1);
  }
  return emptyWorld();
}

function migrateWorld(world: World, file: string): World {
  const v = (world as { v?: number }).v ?? 1;
  if (v > WORLD_SCHEMA_V) {
    throw new Error(`world schema v${v} is newer than this build (v${WORLD_SCHEMA_V})`);
  }
  (world as { v?: number }).v = WORLD_SCHEMA_V;
  world.nodes ??= {};
      world.caravans ??= {};
      world.cityRoads ??= {};
      world.supplyRoutes ??= {};
      world.rngState ??= 0x9e3779b9;
      world.walSeq ??= 0;
      world.diplo ??= {};
      world.proposals ??= {};
      world.alliances ??= {};
      world.chat ??= [];
      world.orders ??= {};
      // Pre-diplomacy supply routes are plain transfers.
      for (const r of Object.values(world.supplyRoutes)) {
        (r as { kind?: string }).kind ??= 'transfer';
        (r as { until?: number }).until ??= 0;
      }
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
        (p as { oathbreakerUntil?: number }).oathbreakerUntil ??= 0;
        (p as { allianceId?: string | null }).allianceId ??= null;
      }
  console.log(
    `Loaded world (${file}): ${Object.keys(world.players).length} players, ${Object.keys(world.cities).length} cities`,
  );
  return world;
}

// ---- persistence (snapshot serialization runs in a worker — 2d) ----

mkdirSync(DATA_DIR, { recursive: true });
let saveInFlight = false;
let saveWorker: Worker | null = null;
if (!NO_SAVE) try {
  saveWorker = new Worker(join(SRC_DIR, 'saveworker.ts'), { execArgv: ['--import', 'tsx'] });
  saveWorker.on('message', (m: { ok: boolean; error?: string }) => {
    saveInFlight = false;
    if (m.ok) wal.rotate(); // entries up to the snapshot's walSeq are folded in
    else console.error('World save failed:', m.error);
  });
  saveWorker.on('error', (err) => {
    console.error('Save worker died, falling back to sync saves:', err.message);
    saveWorker = null;
    saveInFlight = false;
  });
} catch (err) {
  console.error('Save worker failed to start, using sync saves:', err);
}

/** Fold the live receipt table into the world before any snapshot, so
 * idempotency survives snapshot rotation and restarts (WAL replay only
 * covers entries newer than the snapshot). Pending entries are excluded —
 * an unfinished action must re-execute, not replay a phantom outcome. */
function syncReceipts(world: World) {
  const out: Record<string, { ok: boolean; e?: string }> = {};
  for (const [k, v] of actDedup) {
    if (v.pending) continue;
    out[k] = { ok: v.ok, ...(v.error ? { e: v.error } : {}) };
  }
  world.receipts = out;
}

function saveWorld(world: World) {
  if (NO_SAVE) return;
  syncReceipts(world);
  if (saveInFlight) return;
  if (!saveWorker) return saveWorldSync(world);
  saveInFlight = true;
  saveWorker.postMessage({ world, file: SAVE_FILE });
}

function saveWorldSync(world: World) {
  if (NO_SAVE) return;
  syncReceipts(world);
  const tmp = SAVE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(world));
  if (existsSync(SAVE_FILE)) renameSync(SAVE_FILE, SAVE_FILE + '.bak');
  renameSync(tmp, SAVE_FILE);
  wal.rotate();
}

// ---- logical-clock research mode (LOGICAL_TIME=1) ----
// The sim advances ONLY via explicit /advance calls: no tick or broadcast
// timers, and every action applies at the logical instant. This removes OS
// scheduling, publication phase, and IPC arrival timing from experimental
// outcomes — seeded RNG alone cannot do that.
const LOGICAL = process.env.LOGICAL_TIME === '1';
let simNow = Number(process.env.LOGICAL_EPOCH ?? 1_800_000_000_000);
const simTime = () => (LOGICAL ? simNow : Date.now());

const game = new Game(loadWorld(), simTime);
const pathPool = new PathPool(PATH_WORKERS);

// Bounded (playerId|aid) → outcome table so retried action ids are idempotent;
// insertion-order eviction. Declared before WAL recovery, which seeds it.
const actDedup = new Map<string, { ok: boolean; error?: string; pending?: boolean }>();
// Seed from the snapshot: receipts folded into world.json survive restarts
// (WAL replay below re-adds anything newer than the snapshot).
for (const [k, v] of Object.entries(game.world.receipts ?? {})) {
  actDedup.set(k, { ok: v.ok, ...(v.e ? { error: v.e } : {}) });
}
function rememberAct(key: string, result: { ok: boolean; error?: string }) {
  actDedup.set(key, result);
  if (actDedup.size > 20_000) {
    for (const k of actDedup.keys()) {
      actDedup.delete(k);
      if (actDedup.size <= 15_000) break;
    }
  }
}

// ---- research ledger (RESEARCH=1): append-only event JSONL, separate from
// the recovery WAL. Records interactions + exposure for network analysis.
const RESEARCH = process.env.RESEARCH === '1';
const RESEARCH_LOG = process.env.RESEARCH_LOG ?? join(DATA_DIR, 'research.jsonl');
// Every event ships in an envelope: run id, monotonically increasing sequence,
// code/rules stamp and game speed — so events dedupe across restarts and runs
// can never be pooled across incompatible regimes.
const RUN_ID = `${Date.now().toString(36)}-${process.pid}`;
let ledgerSeq = 0;
let ledgerQueue: string[] = [];
let ledgerFlushing = false;
/** True while WAL recovery replays history — replayed actions must NOT
 * re-emit research events (they already happened; re-logging them would
 * duplicate history with fresh envelopes). */
let replayingWal = false;
function ledger(e: Record<string, unknown>) {
  if (!RESEARCH || replayingWal) return;
  ledgerQueue.push(
    JSON.stringify({ run: RUN_ID, seq: ++ledgerSeq, rules: RULES_VERSION, speed: GAME_SPEED, ...e }) + '\n',
  );
  if (ledgerFlushing) return;
  ledgerFlushing = true;
  setTimeout(() => void flushLedger(), 500);
}
async function flushLedger() {
  const batch = ledgerQueue.join('');
  ledgerQueue = [];
  ledgerFlushing = false;
  if (!batch) return;
  try {
    await (await import('node:fs/promises')).appendFile(RESEARCH_LOG, batch);
  } catch (err) {
    console.error('research ledger write failed:', err);
  }
}
/** Synchronous last-chance drain so a normal shutdown never loses the tail. */
function drainLedgerSync() {
  if (!ledgerQueue.length) return;
  try {
    appendFileSync(RESEARCH_LOG, ledgerQueue.join(''));
    ledgerQueue = [];
  } catch {
    /* nothing more we can do on the way down */
  }
}
if (RESEARCH) {
  game.onEvent = (e: ResearchEvent) => ledger(e as unknown as Record<string, unknown>);
  // The existing SIGINT/SIGTERM handler saves the world then process.exit()s,
  // which fires 'exit' — this sync drain is the last thing that runs.
  process.on('exit', drainLedgerSync);
  console.log(`research ledger → ${RESEARCH_LOG} (run ${RUN_ID})`);
}

/**
 * Apply a validated client action to the game. Shared by the live message
 * handler and WAL replay, so recovery re-runs exactly the same code path.
 * `routeHint` carries a route precomputed off-thread; replay omits it and
 * recomputes inline (findPath is deterministic — identical result).
 */
function applyAction(playerId: string, msg: ClientMsg, now: number, routeHint?: RouteHint) {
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
  } else if (msg.type === 'marketOrder') {
    game.placeOrder(player.id, String(msg.cityId), msg.res, msg.side, Number(msg.qty), Number(msg.price), now);
  } else if (msg.type === 'marketCancel') {
    game.cancelOrder(player.id, String(msg.orderId), now);
  } else if (msg.type === 'diplo') {
    game.diploPropose(player, String(msg.toPlayerId), msg.kind, msg.cargo, msg.durationHrs, now);
  } else if (msg.type === 'diploRespond') {
    game.diploRespond(player, String(msg.proposalId), !!msg.accept, now);
  } else if (msg.type === 'chat') {
    game.postChat(player, msg.text, msg.scope, now);
  } else if (msg.type === 'allianceCreate') {
    game.createAlliance(player, msg.name, msg.tag, now);
  } else if (msg.type === 'allianceJoin') {
    game.joinAlliance(player, String(msg.allianceId), now);
  } else if (msg.type === 'allianceLeave') {
    game.leaveAlliance(player, now);
  } else if (msg.type === 'attack') {
    game.attack(
      player,
      String(msg.cityId),
      msg.targetType,
      String(msg.targetId),
      msg.units ?? {},
      now,
      msg.intent ?? 'raid',
      routeHint,
    );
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
  replayingWal = true;
  // Rules mismatch = a different game: replaying v3 actions under v4 code
  // produces a world that never existed. Refuse unless the operator accepts.
  const foreign = entries.find((e) => e.r !== undefined && e.r !== RULES_VERSION);
  if (foreign && process.env.WAL_ALLOW_RULES_MISMATCH !== '1') {
    console.error(
      `[FATAL] WAL entry seq ${foreign.q} was executed under rules v${foreign.r}, this build is v${RULES_VERSION} — ` +
        `replay would rewrite history. Set WAL_ALLOW_RULES_MISMATCH=1 to accept the divergence.`,
    );
    process.exit(1);
  }
  for (const e of entries) {
    try {
      game.tick(e.t); // advance due events to the entry's original moment
      if (e.k === 'newp' && e.u) {
        if (!game.findByUid(e.u.uid)) game.createPlayer(e.u.uid, e.u.email, e.u.name, e.t);
      } else if (e.k === 'act' && e.p && e.m) {
        applyAction(e.p, e.m as ClientMsg, e.t);
        // Seed the dedup table so a client retrying a pre-crash action id
        // after recovery does NOT apply it a second time.
        const aid = (e.m as { aid?: string }).aid;
        if (aid) rememberAct(`${e.p}|${aid}`, { ok: true });
      }
      replayed++;
    } catch (err) {
      // A replay exception means recovered history diverges from what was
      // acknowledged — running on would silently fork the world.
      const msg = `WAL replay: entry ${e.q} failed (${err instanceof Error ? err.message : err})`;
      if (process.env.WAL_ALLOW_CORRUPT !== '1') {
        console.error(`[FATAL] ${msg} — refusing to continue (WAL_ALLOW_CORRUPT=1 overrides).`);
        process.exit(1);
      }
      console.warn(`${msg} (skipped under WAL_ALLOW_CORRUPT=1)`);
    }
    game.world.walSeq = Math.max(game.world.walSeq, e.q);
  }
  replayingWal = false;
  if (entries.length) console.log(`WAL: replayed ${replayed}/${entries.length} entries after snapshot`);
}

// ---- session accounting (gateways own sockets; the sim owns the stats) ----

const liveSessions = new Map<string, { playerId: string; loginAt: number }>();

function bankSession(sid: string, now: number) {
  const s = liveSessions.get(sid);
  if (!s) return;
  liveSessions.delete(sid);
  const player = game.world.players[s.playerId];
  if (!player) return;
  const durMs = Math.max(0, now - s.loginAt);
  player.stats.totalOnlineMs += durMs;
  ledger({ t: now, kind: 'logout', a: player.id, d: { durMs } });
  player.stats.sessions.push({ at: s.loginAt, durMs });
  if (player.stats.sessions.length > 50) {
    player.stats.sessions.splice(0, player.stats.sessions.length - 50);
  }
  player.stats.lastSeenAt = now;
}

/** Build the admin usage report (totals + one row per player). */
function adminStats(now: number): SimToGw & { t: 'adminStatsRes' } {
  const w = game.world;
  const liveByPlayer = new Map<string, number>(); // playerId → earliest session start
  for (const s of liveSessions.values()) {
    const prev = liveByPlayer.get(s.playerId);
    liveByPlayer.set(s.playerId, prev === undefined ? s.loginAt : Math.min(prev, s.loginAt));
  }
  const players = Object.values(w.players).map((p) => {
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
  players.sort((a, b) =>
    a.online !== b.online ? (a.online ? -1 : 1) : (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
  );
  return {
    t: 'adminStatsRes',
    reqId: 0,
    ok: true,
    data: {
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
    },
  };
}

// ---- world publication (one blob per broadcast; gateways fan out) ----

function buildMe(playerId: string, now: number): MeBlock {
  return game.meBlocksFor([playerId], now).get(playerId)!;
}

/** Publication timing breakdown (rolling windows, exposed via /stats). */
const pubViewsMs: number[] = [];
const pubMeMs: number[] = [];
const pubSendMs: number[] = [];

function buildWorldViews(now: number): Pub['world'] {
  const w = game.world;
  return {
    cities: Object.values(w.cities).map((c) => game.cityView(c)),
    nodes: Object.values(w.nodes).map((n) => game.nodeView(n, now)),
    // Owner-complete views — gateways mask private fields per viewer.
    armies: Object.values(w.armies).map((a) => game.armyView(a, a.ownerId)),
    caravans: Object.values(w.caravans).map((c) => game.caravanView(c, c.ownerId)),
    roads: game.roadViews(),
    playerCount: Object.keys(w.players).length,
  };
}

/**
 * One broadcast: build shared world views ONCE, private me-blocks in one
 * grouped pass, then send each gateway ONLY its own sessions' private state
 * (no gateway sees another gateway's players' books).
 */
function publish(now: number) {
  const t0 = performance.now();
  const world = buildWorldViews(now);
  const t1 = performance.now();

  const pidsByGw = new Map<number, Set<string>>();
  for (const [sid, s] of liveSessions) {
    const gwIdx = Number(sid.split(':')[0]);
    (pidsByGw.get(gwIdx) ?? pidsByGw.set(gwIdx, new Set()).get(gwIdx)!).add(s.playerId);
  }
  const allPids = [...new Set([...pidsByGw.values()].flatMap((s) => [...s]))];
  const meAll = game.meBlocksFor(allPids, now);
  const t2 = performance.now();

  const playerCount = Object.keys(game.world.players).length;
  for (let i = 0; i < gateways.length; i++) {
    const gw = gateways[i];
    if (!gw?.connected) continue;
    const me: Record<string, MeBlock> = {};
    for (const pid of pidsByGw.get(i) ?? []) {
      const block = meAll.get(pid);
      if (block) me[pid] = block;
    }
    gw.send({ t: 'pub', now, playerCount, world, me } satisfies Pub);
  }
  const t3 = performance.now();
  record(pubViewsMs, t1 - t0);
  record(pubMeMs, t2 - t1);
  record(pubSendMs, t3 - t2);
  record(pubDurations, t3 - t0);
}

/** The actor's own moving entities, for the instant post-action push. */
function ownEntities(playerId: string, now: number) {
  return {
    armies: Object.values(game.world.armies)
      .filter((a) => a.ownerId === playerId)
      .map((a) => game.armyView(a, playerId)),
    caravans: Object.values(game.world.caravans)
      .filter((c) => c.ownerId === playerId)
      .map((c) => game.caravanView(c, playerId)),
  };
}

const ROAD_ACTIONS = new Set(['road', 'cityRoad', 'roadConnect', 'roadUpgrade']);

// ---- gateway processes ----

const GATEWAY_FILE = join(SRC_DIR, 'gateway.ts');
const gateways: (ChildProcess | null)[] = new Array(GATEWAYS).fill(null);
let readyCount = 0;
let listening = false;
let shuttingDown = false;

async function handleGwMessage(gw: ChildProcess, gwIndex: number, m: GwToSim) {
  const now = simTime();
  if (m.t === 'gwReady') {
    readyCount++;
    if (readyCount >= GATEWAYS && !listening) startListening();
    return;
  }
  if (m.t === 'gwStats') {
    gwRss.set(gwIndex, m.rssMb);
    return;
  }
  if (m.t === 'sessionEnd') {
    bankSession(m.sid, now);
    return;
  }
  if (m.t === 'viewLog') {
    // Exposure record: what this player could SEE from now on (research).
    ledger({ t: now, kind: 'exposure', a: m.playerId, d: m.view });
    return;
  }
  if (m.t === 'exposure') {
    // Exact delivery edges: these entity ids reached this player's client.
    ledger({ t: now, kind: 'delivered', a: m.playerId, d: { ids: m.ids } });
    return;
  }
  if (m.t === 'login') {
    try {
      let player = game.findByUid(m.uid);
      if (!player) {
        if (!m.name || m.name.length < 2) {
          gw.send({ t: 'loginRes', reqId: m.reqId, ok: false, needName: true } satisfies SimToGw);
          return;
        }
        player = game.createPlayer(m.uid, m.email, m.name, now);
        try {
          await wal.append({
            k: 'newp',
            q: ++game.world.walSeq,
            t: now,
            u: { uid: m.uid, email: m.email, name: m.name },
            r: RULES_VERSION,
          });
        } catch (walErr) {
          console.error('[FATAL] WAL append failed after player creation — stopping:', walErr);
          process.exit(1);
        }
      } else if (m.email && player.email !== m.email) {
        player.email = m.email;
      }
      bankSession(m.sid, now); // safety: a stale entry for this sid
      player.stats.logins++;
      player.stats.lastLoginAt = now;
      liveSessions.set(m.sid, { playerId: player.id, loginAt: now });
      ledger({ t: now, kind: 'login', a: player.id });
      gw.send({
        t: 'loginRes',
        reqId: m.reqId,
        ok: true,
        playerId: player.id,
        name: player.name,
        email: player.email,
        me: buildMe(player.id, now),
      } satisfies SimToGw);
    } catch (err) {
      gw.send({
        t: 'loginRes',
        reqId: m.reqId,
        ok: false,
        error: err instanceof Error ? err.message : 'Sign-in failed.',
      } satisfies SimToGw);
    }
    return;
  }
  if (m.t === 'adminStats') {
    if (!m.email || !ADMIN_EMAILS.has(m.email.toLowerCase())) {
      gw.send({ t: 'adminStatsRes', reqId: m.reqId, ok: false, error: 'Not authorized.' } satisfies SimToGw);
      return;
    }
    gw.send({ ...adminStats(now), reqId: m.reqId } satisfies SimToGw);
    return;
  }
  if (m.t === 'leaderboard') {
    gw.send({ t: 'leaderboardRes', reqId: m.reqId, ...game.leaderboard(m.playerId, now) } satisfies SimToGw);
    return;
  }
  if (m.t === 'act') {
    // Idempotency: a retried action id returns the ORIGINAL outcome instead
    // of applying twice (client timeouts make retries inevitable).
    const aidRaw = (m.msg as { aid?: unknown }).aid;
    // Length-bound the id: unbounded ids would let one client balloon the
    // 20k-entry receipt table into a memory-denial vector.
    if (aidRaw !== undefined && (typeof aidRaw !== 'string' || aidRaw.length === 0 || aidRaw.length > 64)) {
      gw.send({ t: 'actRes', reqId: m.reqId, ok: false, error: 'Bad action id.' } satisfies SimToGw);
      return;
    }
    const aid = aidRaw as string | undefined;
    const dedupKey = aid ? `${m.playerId}|${aid}` : null;
    if (dedupKey) {
      const prior = actDedup.get(dedupKey);
      if (prior && prior.pending) {
        // A concurrent duplicate must NOT double-apply and must not lie about
        // the outcome — the first submission is still executing. IN_FLIGHT is
        // a protocol token: clients treat it as "keep waiting", never final.
        gw.send({ t: 'actRes', reqId: m.reqId, ok: false, error: 'IN_FLIGHT' } satisfies SimToGw);
        return;
      }
      if (prior) {
        gw.send({
          t: 'actRes',
          reqId: m.reqId,
          ok: prior.ok,
          ...(prior.ok
            ? { now: Date.now(), me: buildMe(m.playerId, Date.now()), own: ownEntities(m.playerId, Date.now()) }
            : { error: prior.error ?? 'Failed.' }),
        } satisfies SimToGw);
        return;
      }
      // Reserve BEFORE executing: the async gaps below (pathfinding hint,
      // WAL fsync) must not let a concurrent duplicate slip past the lookup.
      actDedup.set(dedupKey, { ok: false, pending: true });
    }
    try {
      // 2d: run attack pathfinding in the worker pool before applying, so the
      // sim thread never blocks on a long A*. march() falls back to inline
      // A* whenever the hint doesn't exactly match (or the pool is down).
      let hint: RouteHint | undefined;
      if (m.msg.type === 'attack' && pathPool.size > 0) {
        const q = attackRouteQuery(game.world, m.msg);
        if (q) {
          const route = await pathPool.find(q);
          if (route !== undefined) hint = { ...q, route };
        }
      }
      const applyNow = simTime();
      const player = game.world.players[m.playerId];
      if (!player) throw new Error('Unknown player.');
      player.stats.lastSeenAt = applyNow;
      applyAction(m.playerId, m.msg, applyNow, hint);
      // The action succeeded — journal it and WAIT for the disk before the
      // client is told: an acknowledged action is a durable action. If the
      // journal itself fails AFTER the mutation, memory and disk have
      // diverged — fail-stop rather than run in an inconsistent state
      // (recovery replays the intact WAL; the unjournaled action is simply
      // never acked, which keeps the contract honest).
      try {
        await wal.append({ k: 'act', q: ++game.world.walSeq, t: applyNow, p: m.playerId, m: m.msg, r: RULES_VERSION });
      } catch (walErr) {
        console.error('[FATAL] WAL append failed after mutation — stopping to protect consistency:', walErr);
        process.exit(1);
      }
      if (dedupKey) rememberAct(dedupKey, { ok: true });
      gw.send({
        t: 'actRes',
        reqId: m.reqId,
        ok: true,
        now: applyNow,
        me: buildMe(m.playerId, applyNow),
        own: ownEntities(m.playerId, applyNow),
        ...(ROAD_ACTIONS.has(m.msg.type) ? { roads: game.roadViews() } : {}),
      } satisfies SimToGw);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Something went wrong.';
      if (dedupKey) rememberAct(dedupKey, { ok: false, error });
      gw.send({ t: 'actRes', reqId: m.reqId, ok: false, error } satisfies SimToGw);
    }
    return;
  }
}


function spawnGateway(i: number) {
  const gw = fork(GATEWAY_FILE, {
    serialization: 'advanced',
    env: { ...process.env, WW_GW_ID: String(i) },
  });
  gateways[i] = gw;
  gw.on('message', (m) => void handleGwMessage(gw, i, m as GwToSim));
  gw.on('exit', (code) => {
    if (gateways[i] === gw) gateways[i] = null;
    if (shuttingDown) return;
    // A dead gateway takes its sessions with it — bank them and respawn.
    const now = Date.now();
    for (const sid of [...liveSessions.keys()]) {
      if (sid.startsWith(`${i}:`)) bankSession(sid, now);
    }
    console.error(`Gateway ${i} exited (code ${code}) — respawning.`);
    spawnGateway(i);
  });
}
for (let i = 0; i < GATEWAYS; i++) spawnGateway(i);

// ---- TCP front door: accept and hand off, nothing else ----

let rr = 0;
const server = net.createServer({ pauseOnConnect: true }, (socket) => {
  for (let tries = 0; tries < GATEWAYS; tries++) {
    const gw = gateways[rr++ % GATEWAYS];
    if (gw?.connected) {
      gw.send({ t: 'conn' }, socket);
      return;
    }
  }
  socket.destroy(); // no gateway alive (transient during a respawn)
});

function startListening() {
  listening = true;
  server.listen(PORT, () => {
    console.log(
      `WorldWar server on ws://localhost:${PORT} (game speed ${GAME_SPEED}x, ${GATEWAYS} gateways, ${pathPool.size} path workers)`,
    );
  });
}

// ---- loops ----

const METRICS = process.env.METRICS === '1';
const tickDurations: number[] = [];
const pubDurations: number[] = [];
const pct = (a: number[], p: number) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length * p)] : 0);
const p95 = (a: number[]) => pct(a, 0.95);

// ---- stats endpoint: the server's own vitals for harnesses/dashboards ----
// Rolling windows are kept regardless of METRICS (the cost is two array pushes
// per second); METRICS only controls console printing. Localhost-only.
const gwRss = new Map<number, number>();
const STATS_PORT = Number(process.env.STATS_PORT ?? PORT + 1);
http
  .createServer((req, res) => {
    // Logical-clock control: POST /advance {"ms": N} steps the sim exactly N
    // logical milliseconds (in TICK_MS slices so due events fire in order),
    // then publishes once. The response carries the new logical now.
    if (LOGICAL && req.method === 'POST' && req.url === '/advance') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const ms = Math.max(0, Number(JSON.parse(body || '{}').ms ?? 0));
          const end = simNow + ms;
          while (simNow < end) {
            simNow = Math.min(simNow + TICK_MS, end);
            game.tick(simNow);
          }
          publish(simNow);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ now: simNow }));
        } catch (err) {
          res.writeHead(400);
          res.end(String(err));
        }
      });
      return;
    }
    if (req.url !== '/stats') {
      res.writeHead(404);
      return res.end();
    }
    const w = game.world;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        gameSpeed: GAME_SPEED,
        rulesVersion: RULES_VERSION,
        sessions: liveSessions.size,
        tickP50: pct(tickDurations, 0.5),
        tickP95: p95(tickDurations),
        pubP50: pct(pubDurations, 0.5),
        pubP95: p95(pubDurations),
        // Publication cost breakdown (p95 ms): world views vs private me
        // blocks vs IPC sends — so "what dominates pub time" is a number.
        pubViewsP95: p95(pubViewsMs),
        pubMeP95: p95(pubMeMs),
        pubSendP95: p95(pubSendMs),
        simRssMb: Math.round(process.memoryUsage.rss() / 1048576),
        gwRssMb: [...gwRss.values()],
        world: {
          players: Object.keys(w.players).length,
          cities: Object.keys(w.cities).length,
          nodes: Object.keys(w.nodes).length,
          armies: Object.keys(w.armies).length,
          caravans: Object.keys(w.caravans).length,
          roads: Object.keys(w.cityRoads).length,
        },
        uptimeS: Math.round(process.uptime()),
      }),
    );
  })
  .listen(STATS_PORT, process.env.STATS_BIND ?? '127.0.0.1'); // 0.0.0.0 for LAN load tests

const record = (arr: number[], v: number) => {
  arr.push(v);
  if (arr.length > 1200) arr.splice(0, arr.length - 1200);
};

if (!LOGICAL) {
  setInterval(() => {
    const t0 = performance.now();
    game.tick(Date.now());
    record(tickDurations, performance.now() - t0);
  }, TICK_MS);

  setInterval(() => publish(Date.now()), BROADCAST_MS);

  setInterval(() => saveWorld(game.world), SAVE_MS);
}

if (METRICS) {
  // Print over the recent window only (the arrays are shared with /stats,
  // which wants a rolling window — don't clear them).
  setInterval(() => {
    console.log(
      `[metrics] sessions=${liveSessions.size} tick p95=${p95(tickDurations.slice(-10)).toFixed(1)}ms pub p95=${p95(pubDurations.slice(-5)).toFixed(1)}ms`,
    );
  }, 10_000);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    shuttingDown = true;
    const now = Date.now();
    for (const sid of [...liveSessions.keys()]) bankSession(sid, now); // bank live play time
    saveWorldSync(game.world);
    for (const gw of gateways) gw?.kill();
    console.log('World saved. Bye.');
    process.exit(0);
  });
}
