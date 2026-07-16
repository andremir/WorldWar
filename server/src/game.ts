import type {
  ArmyView,
  BuildingId,
  AllianceView,
  CaravanView,
  ChatMsgView,
  CityRoadView,
  CityView,
  DiploView,
  LeaderboardRow,
  LatLng,
  MarketQuote,
  MarketRes,
  MyCityView,
  NewCityInfo,
  OrderView,
  NodeType,
  NodeView,
  PathPoint,
  ProposalView,
  Report,
  Resources,
  RoadView,
  SupplyRouteView,
  UnitCostInfo,
  UnitId,
  UpgradeInfo,
} from '../../shared/types.ts';
import {
  BUILDINGS,
  CARAVAN_DISPATCH_AT,
  CARAVAN_LAND_KMH,
  CARAVAN_WATER_KMH,
  GALLEY_CAPACITY,
  GAME_SPEED,
  GOLD_PER_CITY,
  citiesAllowed,
  MARKET_MAX_OPEN_ORDERS,
  MARKET_MAX_PRICE,
  MARKET_MIN_PRICE,
  MARKET_ORDER_TTL_H,
  MARKET_RANGE_KM,
  MAX_CITIES,
  MAX_OUTPOST_RANGE_KM,
  MAX_SUPPLY_ROUTES,
  MIN_CITY_DISTANCE_KM,
  MIN_NODE_SPACING_KM,
  NODES_PER_CITY,
  NODE_DEFS,
  NODE_MAX_KM,
  NODE_MIN_KM,
  OUTPOST_BUILD_SEC,
  OUTPOST_COST,
  OUTPOST_STOCK_CAP,
  ROAD_MAX_LEVEL,
  UNITS,
  baseProductionPerHour,
  SHIP_CAPACITY,
  SHIP_COST,
  buildingCost,
  buildingTimeMs,
  newCityCost,
  shipTimeMs,
  shipsNeeded,
  haversineKm,
  roadCost,
  roadSpeedFactor,
  roadTimeMs,
  storageCap,
  timePath,
  trainTimeMs,
} from './defs.ts';
import { findPath, isLand, isWater, nearWater, segmentCrossesWater, type PathResult } from './landgrid.ts';

/** Per-segment water flags (length path.length-1): does each leg cross the sea? */
function segmentWaterFlags(path: LatLng[]): boolean[] {
  const flags: boolean[] = [];
  for (let i = 1; i < path.length; i++) {
    flags.push(segmentCrossesWater(path[i - 1].lat, path[i - 1].lng, path[i].lat, path[i].lng));
  }
  return flags;
}

/** Does a drawn road path cross any water along its way? */
function pathCrossesWater(path: LatLng[]): boolean {
  return segmentWaterFlags(path).some(Boolean);
}
import { JUNCTION_SNAP_KM, routeCaravan, type RoadForRouting } from './roadnet.ts';
import { GeoIndex } from './spatial.ts';

/** Cap on player-drawn road waypoints (endpoints included). */
const MAX_ROAD_WAYPOINTS = 24;

export interface Player {
  id: string;
  /** Firebase Auth UID — the stable identity across devices and sessions. */
  uid: string;
  email: string | null;
  name: string;
  /** Cities owned, capital first. */
  cityIds: string[];
  reports: Report[];
  createdAt: number;
  /** Publicly marked a truce-breaker until this time (0 = clean record). */
  oathbreakerUntil: number;
  /** Alliance membership, or null. */
  allianceId: string | null;
  /** Usage stats for the admin panel (best-effort: not WAL-journaled). */
  stats: PlayerStats;
}

export interface PlayerStats {
  /** Completed sign-ins (a socket authenticating as this player). */
  logins: number;
  lastLoginAt: number | null;
  /** Last action or disconnect — "when were they last active". */
  lastSeenAt: number | null;
  /** Total connected time across ended sessions, ms. */
  totalOnlineMs: number;
  /** Most recent ended sessions, newest last (capped). */
  sessions: { at: number; durMs: number }[];
}

/**
 * Research ledger event: who did what to whom, where, with what outcome.
 * Emitted by the sim into an append-only JSONL separate from the recovery WAL
 * (see RESEARCH env in index.ts). Consumers reconstruct interaction graphs.
 */
export interface ResearchEvent {
  t: number;
  kind:
    | 'battle'
    | 'delivery'
    | 'diplo_propose'
    | 'diplo_respond'
    | 'truce_break'
    | 'ally_betray'
    | 'alliance'
    | 'conquest'
    | 'sack'
    | 'market_trade'
    | 'chat'
    | 'login'
    | 'logout';
  a: string;
  b?: string;
  loc?: [number, number];
  d?: Record<string, unknown>;
}

export function emptyStats(): PlayerStats {
  return { logins: 0, lastLoginAt: null, lastSeenAt: null, totalOnlineMs: 0, sessions: [] };
}

/**
 * A route precomputed off-thread (2d). march() only trusts it when the
 * from/to/mode match its own question exactly; `route: null` means the worker
 * found no path (same meaning as findPath returning null).
 */
export interface RouteHint {
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  mode: 'land' | 'any';
  route: PathResult | null;
}

/** The attack-march endpoints for `msg`, if they can be known before applying. */
export function attackRouteQuery(
  world: World,
  msg: { cityId?: unknown; targetType?: string; targetId?: unknown; units?: Partial<Record<UnitId, number>> },
): Omit<RouteHint, 'route'> | null {
  const city = world.cities[String(msg.cityId)];
  if (!city) return null;
  let to: LatLng | null = null;
  if (msg.targetType === 'city') {
    const t = world.cities[String(msg.targetId)];
    if (t) to = { lat: t.lat, lng: t.lng };
  } else if (msg.targetType === 'outpost') {
    const n = world.nodes[String(msg.targetId)];
    if (n) to = { lat: n.lat, lng: n.lng };
  } else if (msg.targetType === 'road') {
    const r = world.cityRoads[String(msg.targetId)];
    if (r && r.path.length) to = pathMidpoint(r.path);
  }
  // Caravan targets move — interception is computed at apply time only.
  if (!to) return null;
  const mode: 'land' | 'any' = (msg.units?.galley ?? 0) > 0 ? 'any' : 'land';
  return { fromLat: city.lat, fromLng: city.lng, toLat: to.lat, toLng: to.lng, mode };
}

export interface City {
  id: string;
  ownerId: string;
  name: string;
  lat: number;
  lng: number;
  buildings: Record<BuildingId, number>;
  resources: Resources;
  lastUpdate: number;
  buildQueue: { building: BuildingId; toLevel: number; finishAt: number } | null;
  trainQueue: { unit: UnitId; count: number; finishAt: number }[];
  units: Record<UnitId, number>;
  /** Merchant Ships available for sea-road cargo. */
  merchantShips: number;
  shipBuild: { count: number; finishAt: number } | null;
  /** Last trade price per resource on this city's book (the price signal). */
  lastPrice?: Partial<Record<MarketRes, number>>;
}

export interface Outpost {
  cityId: string;
  readyAt: number;
  stock: number;
  lastUpdate: number;
  roadLevel: number;
  roadBuild: { level: number; finishAt: number } | null;
  /** Player-drawn route the supply road follows (node → city); caravans travel it. */
  roadPath?: LatLng[];
  caravanOut: boolean;
}

export interface ResourceNode {
  id: string;
  type: NodeType;
  lat: number;
  lng: number;
  /** Richness multiplier on the node type's base production. */
  richness: number;
  outpost: Outpost | null;
}

export interface Army {
  id: string;
  ownerId: string;
  homeCityId: string;
  mission: 'attack' | 'return';
  targetType: 'city' | 'outpost' | 'caravan' | 'road';
  targetId: string;
  units: Record<UnitId, number>;
  /** City-attack intent: raid / sack / conquer (default raid). */
  intent?: 'raid' | 'sack' | 'conquer';
  path: PathPoint[];
  departAt: number;
  arriveAt: number;
  loot: Resources;
}

export interface Caravan {
  id: string;
  ownerId: string;
  /** harvest = outpost→city; transfer = your city→your city; tribute = your city→another player. */
  kind: 'harvest' | 'transfer' | 'tribute' | 'trade';
  /** Set only for harvest caravans (the outpost of origin). */
  nodeId?: string;
  /** Origin city for transfer/tribute (needed to return escorts). */
  originCityId?: string;
  /** City that receives the goods (may belong to another player for tribute). */
  destCityId: string;
  cargo: Resources;
  /** Troops guarding the shipment; fight raiders and travel with the cargo. */
  escort?: Record<UnitId, number>;
  /** Merchant Ships carrying this cargo across water; returned to origin on delivery. */
  ships?: number;
  /** Standing route that dispatched this caravan, if any. */
  routeId?: string;
  path: PathPoint[];
  departAt: number;
  arriveAt: number;
}

/** A standing supply route that auto-ships resources between two of a player's cities. */
export interface SupplyRoute {
  id: string;
  ownerId: string;
  fromCityId: string;
  toCityId: string;
  cargo: Resources;
  /** Id of the caravan currently in flight for this route, or null. */
  inFlight: string | null;
  /** 'tribute' = pays another empire (created by an accepted demand). */
  kind: 'transfer' | 'tribute';
  /** Obligation end time (0 = open-ended). Tribute routes expire here. */
  until: number;
}

// ---- diplomacy ----

/** Effectively "forever" for truce timestamps (permanent peace). */
export const PEACE_FOREVER = 4e15;
/** How long a truce-breaker wears the public mark (game-hours). */
export const OATHBREAKER_HRS = 168;
const PROPOSAL_TTL_HRS = 24;
const MAX_OPEN_PROPOSALS = 8;

/** Game-hours → real ms at the current game speed. */
const hrs = (h: number) => (h * 3_600_000) / GAME_SPEED;
/** The oathbreaker mark must bite in REAL time too: at extreme speeds a pure
 * game-time mark evaporates in minutes, biasing high-speed studies toward
 * consequence-free betrayal. Floor: 15 real minutes. */
const oathbreakerMs = () => Math.max(hrs(OATHBREAKER_HRS), 15 * 60_000);

/** Standing relation between two players (key = sorted "a|b"). */
export interface PairRelation {
  key: string;
  /** Truce active until this time (PEACE_FOREVER = permanent peace); 0 = none. */
  truceUntil: number;
  /** Standing tribute obligation between the pair, or null. */
  tribute: { payerId: string; cargo: Resources; until: number; routeId: string | null } | null;
}

export interface Alliance {
  id: string;
  name: string;
  tag: string;
  leaderId: string;
  memberIds: string[];
}

export interface ChatEntry {
  at: number;
  fromId: string;
  scope: 'global' | 'alliance';
  /** Alliance the message belongs to (scope 'alliance' only). */
  allianceId?: string;
  text: string;
}

const CHAT_RING = 200;
const ALLIANCE_MAX_MEMBERS = 20;

export interface DiploProposal {
  id: string;
  fromId: string;
  toId: string;
  kind: 'truce' | 'peace' | 'tribute';
  /** Tribute demand: goods per shipment. */
  cargo: Resources | null;
  /** Truce/tribute length in game-hours (ignored for peace). */
  durationHrs: number;
  expiresAt: number;
  createdAt: number;
}

/** A player-built road between two of their own cities; speeds shipments along that pair. */
export interface CityRoad {
  id: string;
  ownerId: string;
  aCityId: string;
  /** Destination city, or null when this is a connector ending at a junction on the network. */
  bCityId: string | null;
  level: number;
  roadBuild: { level: number; finishAt: number } | null;
  /** Player-drawn route from city A to city B / the junction (waypoints incl. both endpoints). */
  path: LatLng[];
}

/** A live limit order. Escrow is taken at placement (goods for sells, gold
 * for buys) and returned on cancel/expiry, so fills can never double-spend. */
export interface MarketOrder {
  id: string;
  cityId: string;
  ownerId: string;
  res: MarketRes;
  side: 'buy' | 'sell';
  /** Remaining unfilled quantity. */
  qty: number;
  /** Limit price, gold per unit. */
  price: number;
  placedAt: number;
  expiresAt: number;
}

export interface World {
  players: Record<string, Player>;
  cities: Record<string, City>;
  nodes: Record<string, ResourceNode>;
  armies: Record<string, Army>;
  caravans: Record<string, Caravan>;
  cityRoads: Record<string, CityRoad>;
  supplyRoutes: Record<string, SupplyRoute>;
  /** Open market orders by id (books are per posting city). */
  orders: Record<string, MarketOrder>;
  /** Recent action receipts `${playerId}|${aid}` → outcome, persisted so
   * idempotency survives snapshot folding + restart. Bounded (20k, insertion
   * order) — the documented retention window for safe retries. */
  receipts?: Record<string, { ok: boolean; e?: string }>;
  /** Pair relations (truces, tribute obligations), keyed by sorted "a|b". */
  diplo: Record<string, PairRelation>;
  /** Alliances by id. */
  alliances: Record<string, Alliance>;
  /** Chat ring buffer (last CHAT_RING messages, global + alliance scoped). */
  chat: ChatEntry[];
  /** Open diplomatic proposals awaiting a response. */
  proposals: Record<string, DiploProposal>;
  nextId: number;
  /** Seeded PRNG state — all game randomness flows through Game.rand() so that
   * WAL action replay after a crash is deterministic. */
  rngState: number;
  /** Write-ahead-log sequence of the last mutation folded into this state. */
  walSeq: number;
}

export function emptyWorld(): World {
  return {
    players: {},
    cities: {},
    nodes: {},
    armies: {},
    caravans: {},
    cityRoads: {},
    supplyRoutes: {},
    orders: {},
    diplo: {},
    alliances: {},
    chat: [],
    proposals: {},
    nextId: 1,
    rngState: 0x9e3779b9,
    walSeq: 0,
  };
}

const UNIT_IDS = Object.keys(UNITS) as UnitId[];
const BUILDING_IDS = Object.keys(BUILDINGS) as BuildingId[];
const RES_IDS = ['food', 'wood', 'stone', 'gold'] as const;

function zeroUnits(): Record<UnitId, number> {
  return { militia: 0, knight: 0, catapult: 0, galley: 0 };
}

function zeroRes(): Resources {
  return { food: 0, wood: 0, stone: 0, gold: 0 };
}

/** Nearest point on segment AB to P, in lat/lng space (planar approx — fine at these scales). */
function projectOnSegment(p: LatLng, a: LatLng, b: LatLng): LatLng {
  const ax = a.lng;
  const ay = a.lat;
  const bx = b.lng;
  const by = b.lat;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return { lat: a.lat, lng: a.lng };
  let t = ((p.lng - ax) * dx + (p.lat - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return { lat: ay + dy * t, lng: ax + dx * t };
}

function pathLengthKm(points: LatLng[]): number {
  let km = 0;
  for (let i = 1; i < points.length; i++) {
    km += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  return km;
}

/** Point at the halfway distance along a polyline (for placing a raid target). */
function pathMidpoint(points: LatLng[]): LatLng {
  if (points.length <= 1) return points[0];
  const half = pathLengthKm(points) / 2;
  let acc = 0;
  for (let i = 1; i < points.length; i++) {
    const seg = haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
    if (acc + seg >= half) {
      const f = seg > 0 ? (half - acc) / seg : 0;
      return {
        lat: points[i - 1].lat + (points[i].lat - points[i - 1].lat) * f,
        lng: points[i - 1].lng + (points[i].lng - points[i - 1].lng) * f,
      };
    }
    acc += seg;
  }
  return points[points.length - 1];
}

/**
 * Validate and clean a player-drawn road path between two fixed endpoints.
 * Returns [endpointA, ...intermediate, endpointB]; throws on abuse.
 */
function sanitizeRoadPath(raw: unknown, a: LatLng, b: LatLng): LatLng[] {
  if (!Array.isArray(raw) || raw.length < 2) return [a, b];
  const pts: LatLng[] = [];
  for (const p of raw) {
    const lat = Number((p as LatLng)?.lat);
    const lng = Number((p as LatLng)?.lng);
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) {
      throw new Error('Invalid road waypoint.');
    }
    pts.push({ lat, lng });
  }
  // Force the exact endpoints; keep interior waypoints.
  const interior = pts.slice(1, -1).slice(0, MAX_ROAD_WAYPOINTS - 2);
  const path = [a, ...interior, b];
  const straight = haversineKm(a.lat, a.lng, b.lat, b.lng);
  if (pathLengthKm(path) > Math.max(straight * 6, straight + 4000)) {
    throw new Error('That road route is too roundabout.');
  }
  return path;
}

function endOf(path: PathPoint[]): PathPoint {
  return path[path.length - 1];
}

/** Position along a timed path at `elapsed` ms after departure. */
export function pathPosAt(path: PathPoint[], elapsed: number): { lat: number; lng: number } {
  if (elapsed <= 0) return path[0];
  const last = endOf(path);
  if (elapsed >= last.t) return last;
  for (let i = 1; i < path.length; i++) {
    if (path[i].t >= elapsed) {
      const a = path[i - 1];
      const b = path[i];
      const f = (elapsed - a.t) / Math.max(1, b.t - a.t);
      return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
    }
  }
  return last;
}

export class Game {
  /** Spatial indexes so per-client viewport filtering doesn't scan the world. */
  readonly cityIndex = new GeoIndex();
  readonly nodeIndex = new GeoIndex();
  /** uid → playerId for O(1) sign-in. */
  private uidIndex = new Map<string, string>();
  /** Rotating cursor for the per-tick supply-route dispatch budget. */
  private routeCursor = 0;
  /** cityId → open order ids on that city's book (quotes without world scans). */
  private ordersByCity = new Map<string, Set<string>>();
  /** Research ledger hook (no-op unless the host wires it). */
  onEvent: ((e: ResearchEvent) => void) | null = null;
  private emit(e: ResearchEvent) {
    if (this.onEvent) this.onEvent(e);
  }

  constructor(
    public world: World,
    /** Injected clock — replay and research harnesses substitute logical time. */
    private clock: () => number = Date.now,
  ) {
    void 0;
    for (const c of Object.values(world.cities)) this.cityIndex.insert(c.id, c.lat, c.lng);
    for (const n of Object.values(world.nodes)) this.nodeIndex.insert(n.id, n.lat, n.lng);
    for (const p of Object.values(world.players)) this.uidIndex.set(p.uid, p.id);
    for (const o of Object.values(world.orders ?? {})) this.indexOrder(o);
  }

  private newId(prefix: string): string {
    return `${prefix}${this.world.nextId++}`;
  }

  /** Seeded PRNG (mulberry32) — deterministic given world.rngState, so WAL replay reproduces spawns. */
  private rand(): number {
    this.world.rngState = (this.world.rngState + 0x6d2b79f5) | 0;
    let t = this.world.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private report(playerId: string, text: string, at: number) {
    const p = this.world.players[playerId];
    if (!p) return;
    p.reports.push({ at, text });
    if (p.reports.length > 50) p.reports.splice(0, p.reports.length - 50);
  }

  // ---- players ----

  findByUid(uid: string): Player | undefined {
    const id = this.uidIndex.get(uid);
    return id ? this.world.players[id] : undefined;
  }

  createPlayer(uid: string, email: string | null, name: string, now = this.clock()): Player {
    const id = this.newId('p');
    const player: Player = {
      id,
      uid,
      email,
      name,
      cityIds: [],
      reports: [],
      createdAt: now,
      oathbreakerUntil: 0,
      allianceId: null,
      stats: emptyStats(),
    };
    this.world.players[id] = player;
    this.uidIndex.set(uid, id);
    this.report(id, `Welcome, ${name}! Click land on the map to found your capital.`, now);
    return player;
  }

  // ---- production ----

  productionPerHour(city: City): Resources {
    const base = baseProductionPerHour(city.buildings);
    return {
      food: base.food * GAME_SPEED,
      wood: base.wood * GAME_SPEED,
      stone: base.stone * GAME_SPEED,
      gold: base.gold * GAME_SPEED,
    };
  }

  applyProduction(city: City, now: number) {
    const hours = (now - city.lastUpdate) / 3_600_000;
    if (hours <= 0) return;
    const prod = this.productionPerHour(city);
    const cap = storageCap(city.buildings.townhall);
    for (const r of RES_IDS) {
      city.resources[r] = Math.min(cap, city.resources[r] + prod[r] * hours);
    }
    city.lastUpdate = now;
  }

  nodePerHour(node: ResourceNode): number {
    return Math.round(NODE_DEFS[node.type].basePerHour * node.richness * GAME_SPEED);
  }

  applyOutpost(node: ResourceNode, now: number) {
    const o = node.outpost;
    if (!o || o.readyAt > now) return;
    const from = Math.max(o.lastUpdate, o.readyAt);
    const hours = (now - from) / 3_600_000;
    if (hours <= 0) return;
    o.stock = Math.min(OUTPOST_STOCK_CAP, o.stock + this.nodePerHour(node) * hours);
    o.lastUpdate = now;
  }

  private canAfford(city: City, cost: Resources): boolean {
    return RES_IDS.every((r) => city.resources[r] >= cost[r]);
  }

  private pay(city: City, cost: Resources) {
    for (const r of RES_IDS) city.resources[r] -= cost[r];
  }

  private deposit(city: City, goods: Resources, now: number) {
    this.applyProduction(city, now);
    const cap = storageCap(city.buildings.townhall);
    for (const r of RES_IDS) city.resources[r] = Math.min(cap, city.resources[r] + goods[r]);
  }

  // ---- world generation ----

  private spawnNodesAround(city: City) {
    const nearby = Object.values(this.world.nodes).filter(
      (n) => haversineKm(n.lat, n.lng, city.lat, city.lng) < NODE_MAX_KM + 50,
    );
    let toSpawn = Math.max(0, NODES_PER_CITY - nearby.length);
    const landTypes: NodeType[] = ['forest', 'forest', 'stone', 'gold', 'fertile', 'fertile', 'stone', 'gold'];
    let attempts = 0;
    let fishSpawned = nearby.some((n) => n.type === 'fish');
    while (toSpawn > 0 && attempts < 80) {
      attempts++;
      const bearing = this.rand() * 2 * Math.PI;
      const dist = NODE_MIN_KM + this.rand() * (NODE_MAX_KM - NODE_MIN_KM);
      const lat = city.lat + (dist / 111.2) * Math.cos(bearing);
      const lng = city.lng + ((dist / 111.2) * Math.sin(bearing)) / Math.max(0.2, Math.cos((city.lat * Math.PI) / 180));
      if (Math.abs(lat) > 84) continue;
      const tooClose = [...Object.values(this.world.nodes), ...Object.values(this.world.cities)].some(
        (x) => haversineKm(x.lat, x.lng, lat, lng) < MIN_NODE_SPACING_KM,
      );
      if (tooClose) continue;

      let type: NodeType;
      let pos = { lat, lng };
      if (!fishSpawned && !isLand(lat, lng)) {
        type = 'fish';
        fishSpawned = true;
      } else if (isLand(lat, lng)) {
        type = landTypes[Math.floor(this.rand() * landTypes.length)];
      } else if (this.rand() < 0.3) {
        type = 'fish';
      } else {
        continue;
      }
      const node: ResourceNode = {
        id: this.newId('n'),
        type,
        lat: pos.lat,
        lng: pos.lng,
        richness: 0.8 + this.rand() * 0.7,
        outpost: null,
      };
      this.world.nodes[node.id] = node;
      this.nodeIndex.insert(node.id, node.lat, node.lng);
      toSpawn--;
    }
  }

  // ---- actions (throw Error with user-facing message on invalid input) ----

  foundCity(player: Player, lat: number, lng: number, cityName: string, now: number): City {
    const isFirst = player.cityIds.length === 0;

    // --- validate everything before mutating anything ---
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 84 || Math.abs(lng) > 180) {
      throw new Error('Invalid location.');
    }
    if (!isLand(lat, lng)) throw new Error('You can only found a city on land.');
    for (const c of Object.values(this.world.cities)) {
      if (haversineKm(lat, lng, c.lat, c.lng) < MIN_CITY_DISTANCE_KM) {
        throw new Error(`Too close to ${c.name}. Settle at least ${MIN_CITY_DISTANCE_KM} km away.`);
      }
    }

    let capital: City | undefined;
    let cost = zeroRes();
    let settlerPort: City | undefined;
    if (!isFirst) {
      if (player.cityIds.length >= MAX_CITIES) {
        throw new Error(`City limit reached (max ${MAX_CITIES}).`);
      }
      capital = this.world.cities[player.cityIds[0]];
      if (!capital) throw new Error('Your capital is missing.');
      this.applyProduction(capital, now);
      cost = newCityCost(player.cityIds.length);
      if (!this.canAfford(capital, cost)) {
        throw new Error(
          `Not enough in your capital to settle here — needs ${cost.food}🌾 ${cost.wood}🪵 ${cost.stone}🪨 ${cost.gold}🪙.`,
        );
      }
      // Wealth gates expansion: every GOLD_PER_CITY held unlocks a city slot.
      const goldHeld = this.empireGold(player, now);
      const allowed = citiesAllowed(goldHeld);
      if (player.cityIds.length >= allowed) {
        const need = player.cityIds.length * GOLD_PER_CITY;
        throw new Error(
          `Your treasury can't support another city — hold ${need}🪙 across your empire to unlock the next one (have ${Math.floor(goldHeld)}🪙).`,
        );
      }
      // No empire presence across water without a port: settling somewhere
      // your capital can't reach by land takes a SETTLER FLEET — a Harbor
      // plus one Merchant Ship (consumed) in any of your cities.
      if (!this.reachableByLand(capital.lat, capital.lng, lat, lng)) {
        settlerPort = player.cityIds
          .map((id) => this.world.cities[id])
          .find((c) => c && c.buildings.harbor >= 1 && c.merchantShips >= 1);
        if (!settlerPort) {
          throw new Error(
            'No land route there — settling overseas needs a settler fleet: a Harbor and 1 Merchant Ship in one of your cities.',
          );
        }
      }
    }

    // --- all checks passed: charge and build ---
    if (capital) this.pay(capital, cost);
    if (settlerPort) settlerPort.merchantShips -= 1; // the settler fleet sails one way
    const fallbackName = isFirst ? `${player.name}'s Capital` : `${player.name}'s Colony`;
    const name = cityName.trim().slice(0, 24) || fallbackName;
    const city: City = {
      id: this.newId('c'),
      ownerId: player.id,
      name,
      lat,
      lng,
      buildings: {
        townhall: 1,
        farm: 1,
        lumbermill: 1,
        quarry: 1,
        goldmine: 0,
        barracks: 0,
        harbor: 0,
        wall: 0,
      },
      resources: { food: 750, wood: 750, stone: 500, gold: 250 },
      lastUpdate: now,
      buildQueue: null,
      trainQueue: [],
      units: zeroUnits(),
      merchantShips: 0,
      shipBuild: null,
    };
    this.world.cities[city.id] = city;
    this.cityIndex.insert(city.id, city.lat, city.lng);
    player.cityIds.push(city.id);
    this.spawnNodesAround(city);
    this.report(
      player.id,
      isFirst
        ? `${name} founded. Resource nodes appeared nearby — claim them with outposts.`
        : `${name} settled${nearWater(lat, lng) ? ' on the coast — build a Harbor here for ships!' : '.'}`,
      now,
    );
    return city;
  }

  upgrade(player: Player, cityId: string, buildingId: BuildingId, now: number) {
    const city = this.ownedCity(player, cityId);
    if (!BUILDINGS[buildingId]) throw new Error('Unknown building.');
    this.applyProduction(city, now);
    if (city.buildQueue) throw new Error('Your builders are already busy.');
    const current = city.buildings[buildingId];
    const toLevel = current + 1;
    if (toLevel > BUILDINGS[buildingId].maxLevel) throw new Error('Already at max level.');
    if (buildingId !== 'townhall' && toLevel > city.buildings.townhall + 1) {
      throw new Error(`Requires Town Hall level ${toLevel - 1}.`);
    }
    if (buildingId === 'harbor' && !nearWater(city.lat, city.lng)) {
      throw new Error('Your city is too far from the sea for a Harbor.');
    }
    const cost = buildingCost(buildingId, toLevel);
    if (!this.canAfford(city, cost)) throw new Error('Not enough resources.');
    this.pay(city, cost);
    city.buildQueue = { building: buildingId, toLevel, finishAt: now + buildingTimeMs(buildingId, toLevel) };
  }

  train(player: Player, cityId: string, unitId: UnitId, count: number, now: number) {
    const city = this.ownedCity(player, cityId);
    if (!UNITS[unitId]) throw new Error('Unknown unit.');
    count = Math.floor(count);
    if (!(count >= 1 && count <= 500)) throw new Error('Train between 1 and 500 units.');
    const facility = unitId === 'galley' ? 'harbor' : 'barracks';
    if (city.buildings[facility] < 1) {
      throw new Error(`Build a ${BUILDINGS[facility].name} first.`);
    }
    if (city.trainQueue.length >= 5) throw new Error('Training queue is full.');
    this.applyProduction(city, now);
    const def = UNITS[unitId];
    const cost: Resources = {
      food: def.cost.food * count,
      wood: def.cost.wood * count,
      stone: def.cost.stone * count,
      gold: def.cost.gold * count,
    };
    if (!this.canAfford(city, cost)) throw new Error('Not enough resources.');
    this.pay(city, cost);
    const startAt = city.trainQueue.length
      ? city.trainQueue[city.trainQueue.length - 1].finishAt
      : now;
    city.trainQueue.push({
      unit: unitId,
      count,
      finishAt: startAt + trainTimeMs(unitId, count, city.buildings[facility]),
    });
  }

  /** Build Merchant Ships at a Harbor — they carry cargo across sea roads. */
  buildShips(player: Player, cityId: string, count: number, now: number) {
    const city = this.ownedCity(player, cityId);
    count = Math.floor(count);
    if (!(count >= 1 && count <= 100)) throw new Error('Build between 1 and 100 ships.');
    if (city.buildings.harbor < 1) throw new Error('Build a Harbor first.');
    if (city.shipBuild) throw new Error('The shipwrights are already busy.');
    this.applyProduction(city, now);
    const cost: Resources = {
      food: SHIP_COST.food * count,
      wood: SHIP_COST.wood * count,
      stone: SHIP_COST.stone * count,
      gold: SHIP_COST.gold * count,
    };
    if (!this.canAfford(city, cost)) throw new Error('Not enough resources.');
    this.pay(city, cost);
    city.shipBuild = { count, finishAt: now + shipTimeMs(count, city.buildings.harbor) };
  }

  buildOutpost(player: Player, cityId: string, nodeId: string, now: number) {
    const city = this.ownedCity(player, cityId);
    const node = this.world.nodes[nodeId];
    if (!node) throw new Error('That resource node no longer exists.');
    if (node.outpost) throw new Error('Already claimed — capture it with an army instead.');
    const dist = haversineKm(city.lat, city.lng, node.lat, node.lng);
    if (dist > MAX_OUTPOST_RANGE_KM) {
      throw new Error(`Too far: ${Math.round(dist)} km (max ${MAX_OUTPOST_RANGE_KM} km from your city).`);
    }
    // Claims across the water need a port to service the outpost.
    if (!this.reachableByLand(city.lat, city.lng, node.lat, node.lng) && city.buildings.harbor < 1) {
      throw new Error(`That node is across the water — ${city.name} needs a Harbor to supply an overseas outpost.`);
    }
    this.applyProduction(city, now);
    if (!this.canAfford(city, OUTPOST_COST)) throw new Error('Not enough resources.');
    this.pay(city, OUTPOST_COST);
    const readyAt = now + Math.max(2000, (OUTPOST_BUILD_SEC / GAME_SPEED) * 1000);
    node.outpost = {
      cityId: city.id,
      readyAt,
      stock: 0,
      lastUpdate: readyAt,
      roadLevel: 0,
      roadBuild: null,
      caravanOut: false,
    };
    this.report(player.id, `Outpost under construction at ${NODE_DEFS[node.type].name}.`, now);
  }

  buildRoad(player: Player, nodeId: string, pathIn: unknown, now: number) {
    const node = this.world.nodes[nodeId];
    if (!node?.outpost) throw new Error('Not your outpost.');
    const city = this.world.cities[node.outpost.cityId];
    if (!city || city.ownerId !== player.id) throw new Error('Not your outpost.');
    const o = node.outpost;
    if (o.readyAt > now) throw new Error('The outpost is still under construction.');
    if (o.roadBuild) throw new Error('Road crews are already working there.');
    if (o.roadLevel >= ROAD_MAX_LEVEL) throw new Error('Road is already at max level.');
    if (node.type === 'fish') throw new Error('Fishing grounds ship by boat — no road needed.');
    const toLevel = o.roadLevel + 1;

    // Path drawn on first build (node → city); upgrades reuse it.
    if (!o.roadPath) {
      const drawn = sanitizeRoadPath(pathIn, { lat: node.lat, lng: node.lng }, { lat: city.lat, lng: city.lng });
      this.weldJunctions(drawn, player.id); // connect to any roads it crosses
      o.roadPath = drawn;
    }
    const dist = pathLengthKm(o.roadPath);
    const cost = roadCost(dist, toLevel);
    this.applyProduction(city, now);
    if (!this.canAfford(city, cost)) throw new Error('Not enough resources.');
    this.pay(city, cost);
    o.roadBuild = { level: toLevel, finishAt: now + roadTimeMs(dist, toLevel) };
    this.report(player.id, `Road (level ${toLevel}) under construction to ${NODE_DEFS[node.type].name}.`, now);
  }

  // ---- trade & logistics ----

  private cityRoadBetween(aId: string, bId: string): CityRoad | undefined {
    return Object.values(this.world.cityRoads).find(
      (r) => (r.aCityId === aId && r.bCityId === bId) || (r.aCityId === bId && r.bCityId === aId),
    );
  }

  /** All of a player's built roads (city + outpost), as edges for network routing. */
  private ownerRoadsForRouting(ownerId: string): RoadForRouting[] {
    const out: RoadForRouting[] = [];
    for (const r of Object.values(this.world.cityRoads)) {
      if (r.ownerId === ownerId && r.level >= 1) out.push({ path: r.path, level: r.level });
    }
    for (const n of Object.values(this.world.nodes)) {
      const o = n.outpost;
      if (!o || o.roadLevel < 1) continue;
      const city = this.world.cities[o.cityId];
      if (!city || city.ownerId !== ownerId) continue;
      out.push({
        path: o.roadPath ?? [
          { lat: n.lat, lng: n.lng },
          { lat: city.lat, lng: city.lng },
        ],
        level: o.roadLevel,
      });
    }
    return out;
  }

  /** The mutable stored paths of a player's roads (for welding junctions into). */
  private ownerStoredPaths(ownerId: string): LatLng[][] {
    const paths: LatLng[][] = [];
    for (const r of Object.values(this.world.cityRoads)) {
      if (r.ownerId === ownerId) paths.push(r.path);
    }
    for (const n of Object.values(this.world.nodes)) {
      const o = n.outpost;
      if (!o?.roadPath) continue;
      const city = this.world.cities[o.cityId];
      if (city?.ownerId === ownerId) paths.push(o.roadPath);
    }
    return paths;
  }

  /**
   * If point V lands on one of the player's other roads, fuse it into that road
   * (insert a shared vertex) and return the exact junction coordinate; else null.
   */
  private weldPoint(V: LatLng, ownerId: string, excludePath?: LatLng[]): LatLng | null {
    for (const rp of this.ownerStoredPaths(ownerId)) {
      if (rp === excludePath) continue;
      // Reuse an existing nearby vertex if there is one.
      let nearIdx = -1;
      let nearD = Infinity;
      for (let i = 0; i < rp.length; i++) {
        const d = haversineKm(V.lat, V.lng, rp[i].lat, rp[i].lng);
        if (d < nearD) {
          nearD = d;
          nearIdx = i;
        }
      }
      if (nearIdx >= 0 && nearD < JUNCTION_SNAP_KM / 2) return { lat: rp[nearIdx].lat, lng: rp[nearIdx].lng };
      // Otherwise insert the projection onto the nearest segment.
      let bestI = -1;
      let bestD = Infinity;
      let bestP: LatLng | null = null;
      for (let i = 1; i < rp.length; i++) {
        const proj = projectOnSegment(V, rp[i - 1], rp[i]);
        const d = haversineKm(V.lat, V.lng, proj.lat, proj.lng);
        if (d < bestD) {
          bestD = d;
          bestI = i;
          bestP = proj;
        }
      }
      if (bestP && bestD < JUNCTION_SNAP_KM) {
        rp.splice(bestI, 0, { lat: bestP.lat, lng: bestP.lng });
        return { lat: bestP.lat, lng: bestP.lng };
      }
    }
    return null;
  }

  /** Weld a new road's interior waypoints onto any existing road they pass near. */
  private weldJunctions(path: LatLng[], ownerId: string) {
    for (let vi = 1; vi < path.length - 1; vi++) {
      const welded = this.weldPoint(path[vi], ownerId, path);
      if (welded) path[vi] = welded;
    }
  }

  /** Ship resources from one of your cities to any city (own = transfer, other = tribute). */
  shipResources(
    player: Player,
    fromCityId: string,
    toCityId: string,
    cargoIn: Partial<Resources>,
    escortIn: Partial<Record<UnitId, number>> | undefined,
    now: number,
  ) {
    const from = this.ownedCity(player, fromCityId);
    const to = this.world.cities[toCityId];
    if (!to) throw new Error('Destination city no longer exists.');
    if (to.id === from.id) throw new Error('Pick a different destination.');
    this.applyProduction(from, now);

    const cargo = zeroRes();
    let total = 0;
    for (const r of RES_IDS) {
      const n = Math.floor(cargoIn[r] ?? 0);
      if (n < 0) throw new Error('Invalid amount.');
      if (n > from.resources[r]) throw new Error(`Not enough ${r} in ${from.name}.`);
      cargo[r] = n;
      total += n;
    }
    if (total === 0) throw new Error('Choose at least some resources to send.');

    const escort = zeroUnits();
    let escortTotal = 0;
    for (const u of UNIT_IDS) {
      const n = Math.floor(escortIn?.[u] ?? 0);
      if (n < 0) throw new Error('Invalid escort count.');
      if (n > from.units[u]) throw new Error(`Not enough ${UNITS[u].name}s to escort.`);
      escort[u] = n;
      escortTotal += n;
    }

    // Deduct now; dispatchTransfer throws (before any deduction) if no route.
    const caravan = this.dispatchTransfer(player.id, from, to, cargo, escortTotal > 0 ? escort : undefined, undefined, now);
    for (const r of RES_IDS) from.resources[r] -= cargo[r];
    for (const u of UNIT_IDS) from.units[u] -= escort[u];

    const esc = escortTotal > 0 ? ` (escorted by ${escortTotal})` : '';
    if (caravan.kind === 'transfer') {
      this.report(player.id, `🚚 Sent ${total} from ${from.name} to ${to.name}${esc}.`, now);
    } else {
      this.report(player.id, `🎁 Tribute of ${total} on its way to ${to.name}${esc}.`, now);
      this.report(to.ownerId, `🎁 ${player.name} is sending you ${total} in tribute.`, now);
    }
  }

  /** Build a transfer/tribute caravan (validates the route; does NOT deduct resources). */
  private dispatchTransfer(
    ownerId: string,
    from: City,
    to: City,
    cargo: Resources,
    escort: Record<UnitId, number> | undefined,
    routeId: string | undefined,
    now: number,
    ownerRoads?: RoadForRouting[],
  ): Caravan {
    // Route through the shipper's whole road network (reuses connected roads).
    const { path, totalMs, crossesWater } = routeCaravan(
      ownerRoads ?? this.ownerRoadsForRouting(ownerId),
      { lat: from.lat, lng: from.lng },
      { lat: to.lat, lng: to.lng },
    );

    // Crossing the sea needs Merchant Ships from the origin's Harbor to carry the cargo.
    let ships: number | undefined;
    if (crossesWater) {
      const total = RES_IDS.reduce((s, r) => s + cargo[r], 0);
      const need = shipsNeeded(total);
      if (from.merchantShips < need) {
        throw new Error(
          `That route crosses the sea — need ${need} Merchant Ship${need > 1 ? 's' : ''} at ${from.name} (have ${from.merchantShips}). Build them at the Harbor.`,
        );
      }
      from.merchantShips -= need;
      ships = need;
    }

    const caravan: Caravan = {
      id: this.newId('v'),
      ownerId,
      kind: to.ownerId === ownerId ? 'transfer' : 'tribute',
      originCityId: from.id,
      destCityId: to.id,
      cargo: { ...cargo },
      escort: escort ? { ...escort } : undefined,
      ships,
      routeId,
      path,
      departAt: now,
      arriveAt: now + totalMs,
    };
    this.world.caravans[caravan.id] = caravan;
    return caravan;
  }

  /** Create a standing supply route that auto-ships between two of your cities. */
  createSupplyRoute(
    player: Player,
    fromCityId: string,
    toCityId: string,
    cargoIn: Partial<Resources>,
    now: number,
  ) {
    const from = this.ownedCity(player, fromCityId);
    const to = this.ownedCity(player, toCityId);
    if (from.id === to.id) throw new Error('Pick two different cities.');
    void now;
    const cargo = zeroRes();
    let total = 0;
    for (const r of RES_IDS) {
      const n = Math.floor(cargoIn[r] ?? 0);
      if (n < 0) throw new Error('Invalid amount.');
      cargo[r] = n;
      total += n;
    }
    if (total === 0) throw new Error('Set an amount to ship each trip.');
    const mine = Object.values(this.world.supplyRoutes).filter((r) => r.ownerId === player.id);
    if (mine.length >= MAX_SUPPLY_ROUTES) throw new Error(`Route limit reached (max ${MAX_SUPPLY_ROUTES}).`);
    if (mine.some((r) => r.fromCityId === from.id && r.toCityId === to.id)) {
      throw new Error('You already have a route between those cities.');
    }
    const id = this.newId('sr');
    this.world.supplyRoutes[id] = {
      id,
      ownerId: player.id,
      fromCityId: from.id,
      toCityId: to.id,
      cargo,
      inFlight: null,
      kind: 'transfer',
      until: 0,
    };
    this.report(player.id, `🔁 Supply route opened: ${from.name} → ${to.name} (${total} per trip).`, this.clock());
  }

  cancelSupplyRoute(player: Player, routeId: string) {
    const route = this.world.supplyRoutes[routeId];
    if (!route || route.ownerId !== player.id) throw new Error('Not your route.');
    delete this.world.supplyRoutes[routeId];
    if (route.kind === 'tribute') {
      // Stopping payments is allowed — but the other side hears about it.
      const to = this.world.cities[route.toCityId];
      const rel = to ? this.relation(player.id, to.ownerId) : null;
      if (rel?.tribute?.routeId === route.id) rel.tribute = null;
      if (to) {
        this.report(to.ownerId, `💸 ${player.name} has stopped paying tribute!`, this.clock());
        this.report(player.id, `💸 You stopped paying tribute to ${this.world.players[to.ownerId]?.name ?? '???'}.`, this.clock());
      }
      return;
    }
    this.report(player.id, '🔁 Supply route closed.', this.clock());
  }

  // ---- social layer ----

  postChat(player: Player, textIn: unknown, scopeIn: unknown, now: number) {
    const text = String(textIn ?? '').trim().slice(0, 200);
    if (!text) throw new Error('Say something.');
    const scope = scopeIn === 'alliance' ? 'alliance' : 'global';
    if (scope === 'alliance' && !player.allianceId) throw new Error('You are not in an alliance.');
    this.world.chat.push({
      at: now,
      fromId: player.id,
      scope,
      ...(scope === 'alliance' ? { allianceId: player.allianceId! } : {}),
      text,
    });
    if (this.world.chat.length > CHAT_RING) this.world.chat.splice(0, this.world.chat.length - CHAT_RING);
    // Recipient set matters for diffusion studies: alliance chat reaches the
    // member list; global chat reaches everyone online (recipients omitted).
    const al = scope === 'alliance' ? this.world.alliances[player.allianceId!] : null;
    this.emit({
      t: now,
      kind: 'chat',
      a: player.id,
      d: { scope, text, ...(al ? { recipients: al.memberIds.filter((m) => m !== player.id) } : {}) },
    });
  }

  createAlliance(player: Player, nameIn: unknown, tagIn: unknown, now: number) {
    if (player.allianceId) throw new Error('Leave your current alliance first.');
    const name = String(nameIn ?? '').trim().slice(0, 24);
    const tag = String(tagIn ?? '').trim().toUpperCase().slice(0, 4);
    if (name.length < 3) throw new Error('Alliance name needs at least 3 characters.');
    if (!/^[A-Z0-9]{2,4}$/.test(tag)) throw new Error('Tag must be 2-4 letters/numbers.');
    if (Object.values(this.world.alliances).some((a) => a.tag === tag)) throw new Error('That tag is taken.');
    const id = this.newId('al');
    this.world.alliances[id] = { id, name, tag, leaderId: player.id, memberIds: [player.id] };
    player.allianceId = id;
    this.emit({ t: now, kind: 'alliance', a: player.id, d: { op: 'create', tag } });
    this.report(player.id, `🤝 Alliance [${tag}] ${name} founded. Others can join from the leaderboard.`, now);
  }

  joinAlliance(player: Player, allianceId: string, now: number) {
    if (player.allianceId) throw new Error('Leave your current alliance first.');
    const al = this.world.alliances[String(allianceId)];
    if (!al) throw new Error('That alliance no longer exists.');
    if (al.memberIds.length >= ALLIANCE_MAX_MEMBERS) throw new Error('That alliance is full.');
    al.memberIds.push(player.id);
    player.allianceId = al.id;
    this.emit({ t: now, kind: 'alliance', a: player.id, d: { op: 'join', tag: al.tag } });
    this.report(player.id, `🤝 You joined [${al.tag}] ${al.name}.`, now);
    for (const mid of al.memberIds) {
      if (mid !== player.id) this.report(mid, `🤝 ${player.name} joined the alliance.`, now);
    }
  }

  leaveAlliance(player: Player, now: number) {
    const al = player.allianceId ? this.world.alliances[player.allianceId] : null;
    if (!al) throw new Error('You are not in an alliance.');
    this.removeFromAlliance(player, al, now, 'left');
  }

  private removeFromAlliance(player: Player, al: Alliance, now: number, verb: string) {
    al.memberIds = al.memberIds.filter((id) => id !== player.id);
    player.allianceId = null;
    this.emit({
      t: now,
      kind: 'alliance',
      a: player.id,
      d: { op: verb === 'left' ? 'leave' : 'expel', tag: al.tag, remaining: al.memberIds.length },
    });
    if (al.memberIds.length === 0) {
      delete this.world.alliances[al.id];
      this.emit({ t: now, kind: 'alliance', a: player.id, d: { op: 'dissolve', tag: al.tag } });
    } else {
      if (al.leaderId === player.id) al.leaderId = al.memberIds[0];
      for (const mid of al.memberIds) this.report(mid, `🤝 ${player.name} ${verb} the alliance.`, now);
    }
    this.report(player.id, `🤝 You ${verb} [${al.tag}] ${al.name}.`, now);
  }

  allianceView(player: Player): AllianceView | null {
    const al = player.allianceId ? this.world.alliances[player.allianceId] : null;
    if (!al) return null;
    return {
      id: al.id,
      name: al.name,
      tag: al.tag,
      leaderId: al.leaderId,
      members: al.memberIds
        .map((id) => this.world.players[id])
        .filter((p) => p)
        .map((p) => ({ id: p.id, name: p.name, cities: p.cityIds.length })),
    };
  }

  allianceTagOf(playerId: string): string | null {
    const p = this.world.players[playerId];
    const al = p?.allianceId ? this.world.alliances[p.allianceId] : null;
    return al?.tag ?? null;
  }

  /** Top empires by score; cheap enough to compute on request. */
  leaderboard(requesterId: string | null, now: number): {
    rows: LeaderboardRow[];
    you: LeaderboardRow | null;
    alliances: { id: string; name: string; tag: string; members: number }[];
  } {
    const outpostsBy = new Map<string, number>();
    for (const n of Object.values(this.world.nodes)) {
      if (n.outpost) {
        const c = this.world.cities[n.outpost.cityId];
        if (c) outpostsBy.set(c.ownerId, (outpostsBy.get(c.ownerId) ?? 0) + 1);
      }
    }
    const levelsBy = new Map<string, number>();
    for (const c of Object.values(this.world.cities)) {
      const lv = Object.values(c.buildings).reduce((s, x) => s + x, 0);
      levelsBy.set(c.ownerId, (levelsBy.get(c.ownerId) ?? 0) + lv);
    }
    const scored = Object.values(this.world.players)
      .filter((p) => p.cityIds.length > 0)
      .map((p) => ({
        playerId: p.id,
        name: p.name,
        tag: this.allianceTagOf(p.id),
        cities: p.cityIds.length,
        outposts: outpostsBy.get(p.id) ?? 0,
        score: p.cityIds.length * 25 + (outpostsBy.get(p.id) ?? 0) * 5 + (levelsBy.get(p.id) ?? 0) * 3,
      }))
      .sort((a, b) => b.score - a.score)
      .map((r, i) => ({ rank: i + 1, ...r }));
    void now;
    return {
      rows: scored.slice(0, 20),
      you: requesterId ? (scored.find((r) => r.playerId === requesterId) ?? null) : null,
      alliances: Object.values(this.world.alliances).map((a) => ({
        id: a.id,
        name: a.name,
        tag: a.tag,
        members: a.memberIds.length,
      })),
    };
  }

  /** Chat visible to a player: global + their alliance, newest last. */
  chatFor(player: Player | undefined, limit = 40): ChatMsgView[] {
    const out: ChatMsgView[] = [];
    for (const c of this.world.chat) {
      if (c.scope === 'alliance' && (!player || c.allianceId !== player.allianceId)) continue;
      out.push({
        at: c.at,
        fromId: c.fromId,
        fromName: this.world.players[c.fromId]?.name ?? '???',
        scope: c.scope,
        text: c.text,
      });
    }
    return out.slice(-limit);
  }

  // ---- diplomacy ----

  private pairKey(a: string, b: string): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  /** Get (or create) the standing relation between two players. */
  relation(a: string, b: string): PairRelation {
    const key = this.pairKey(a, b);
    let rel = this.world.diplo[key];
    if (!rel) {
      rel = { key, truceUntil: 0, tribute: null };
      this.world.diplo[key] = rel;
    }
    return rel;
  }

  truceActive(a: string, b: string, now: number): boolean {
    return this.relation(a, b).truceUntil > now;
  }

  /** Send a diplomatic proposal: demand tribute, offer a truce, or offer peace. */
  diploPropose(
    player: Player,
    toPlayerId: string,
    kind: 'truce' | 'peace' | 'tribute',
    cargoIn: Partial<Resources> | undefined,
    durationHrsIn: number | undefined,
    now: number,
  ) {
    const target = this.world.players[toPlayerId];
    if (!target) throw new Error('That empire no longer exists.');
    if (target.id === player.id) throw new Error('You cannot negotiate with yourself.');
    if (kind !== 'truce' && kind !== 'peace' && kind !== 'tribute') throw new Error('Unknown proposal.');

    const open = Object.values(this.world.proposals).filter((p) => p.fromId === player.id);
    if (open.length >= MAX_OPEN_PROPOSALS) throw new Error('Too many open proposals — wait for answers.');
    if (open.some((p) => p.toId === target.id && p.kind === kind)) {
      throw new Error('You already have that proposal pending with them.');
    }

    let cargo: Resources | null = null;
    let durationHrs = Math.max(1, Math.floor(durationHrsIn ?? 24));
    if (kind === 'tribute') {
      cargo = zeroRes();
      let total = 0;
      for (const r of RES_IDS) {
        const n = Math.floor(cargoIn?.[r] ?? 0);
        if (n < 0) throw new Error('Invalid amount.');
        cargo[r] = n;
        total += n;
      }
      if (total === 0) throw new Error('Demand at least some goods.');
    } else if (kind === 'peace') {
      durationHrs = 0;
    }

    const id = this.newId('dp');
    this.world.proposals[id] = {
      id,
      fromId: player.id,
      toId: target.id,
      kind,
      cargo,
      durationHrs,
      // Answering takes human time regardless of game speed — never let a
      // proposal lapse in under 5 real minutes.
      expiresAt: now + Math.max(hrs(PROPOSAL_TTL_HRS), 300_000),
      createdAt: now,
    };
    const what =
      kind === 'tribute'
        ? `demands tribute (${cargo ? RES_IDS.filter((r) => cargo![r] > 0).map((r) => `${cargo![r]} ${r}`).join(', ') : ''} per shipment, ${durationHrs}h)`
        : kind === 'peace'
          ? 'offers permanent peace'
          : `offers a ${durationHrs}h truce`;
    this.emit({ t: now, kind: 'diplo_propose', a: player.id, b: target.id, d: { kind, durationHrs, cargo } });
    this.report(target.id, `🕊 ${player.name} ${what}. Respond in Diplomacy.`, now);
    this.report(player.id, `🕊 Proposal sent to ${target.name}.`, now);
  }

  /** Accept or reject a proposal addressed to you. */
  diploRespond(player: Player, proposalId: string, accept: boolean, now: number) {
    const prop = this.world.proposals[proposalId];
    if (!prop || prop.toId !== player.id) throw new Error('That proposal is not on your table.');
    delete this.world.proposals[proposalId];
    const from = this.world.players[prop.fromId];
    if (!from) return;
    this.emit({ t: now, kind: 'diplo_respond', a: player.id, b: from.id, d: { kind: prop.kind, accept } });

    if (!accept) {
      this.report(from.id, `🕊 ${player.name} rejected your ${prop.kind} proposal.`, now);
      this.report(player.id, `🕊 You rejected ${from.name}'s ${prop.kind} proposal.`, now);
      return;
    }

    const rel = this.relation(from.id, player.id);
    if (prop.kind === 'truce' || prop.kind === 'peace') {
      rel.truceUntil = prop.kind === 'peace' ? PEACE_FOREVER : now + hrs(prop.durationHrs);
      const label = prop.kind === 'peace' ? 'Permanent peace' : `A ${prop.durationHrs}h truce`;
      this.report(from.id, `🕊 ${label} with ${player.name} is now in force.`, now);
      this.report(player.id, `🕊 ${label} with ${from.name} is now in force.`, now);
      return;
    }

    // Tribute accepted: the responder pays the demander via an auto supply route.
    const payerCapital = this.world.cities[player.cityIds[0] ?? ''];
    const demanderCapital = this.world.cities[from.cityIds[0] ?? ''];
    if (!payerCapital || !demanderCapital) throw new Error('Both sides need a capital for tribute.');
    const until = now + hrs(prop.durationHrs);
    const routeId = this.newId('sr');
    this.world.supplyRoutes[routeId] = {
      id: routeId,
      ownerId: player.id,
      fromCityId: payerCapital.id,
      toCityId: demanderCapital.id,
      cargo: { ...(prop.cargo ?? zeroRes()) },
      inFlight: null,
      kind: 'tribute',
      until,
    };
    rel.tribute = { payerId: player.id, cargo: { ...(prop.cargo ?? zeroRes()) }, until, routeId };
    this.report(from.id, `💰 ${player.name} accepted your tribute demand — shipments begin.`, now);
    this.report(player.id, `💰 You now pay tribute to ${from.name} (${prop.durationHrs}h).`, now);
  }

  /** Truce/tribute status + open proposals, for the owner's sidebar. */
  diploViews(player: Player, now: number): DiploView {
    const mine = Object.values(this.world.diplo).filter((rel) => rel.key.split('|').includes(player.id));
    const props = Object.values(this.world.proposals);
    return this.diploViewFrom(
      player,
      now,
      mine,
      props.filter((p) => p.toId === player.id),
      props.filter((p) => p.fromId === player.id),
    );
  }

  private diploViewFrom(
    player: Player,
    now: number,
    rels: PairRelation[],
    incoming: DiploProposal[],
    outgoing: DiploProposal[],
  ): DiploView {
    const relations: DiploView['relations'] = [];
    for (const rel of rels) {
      const [a, b] = rel.key.split('|');
      const otherId = a === player.id ? b : a;
      const other = this.world.players[otherId];
      if (!other) continue;
      const truce = rel.truceUntil > now ? rel.truceUntil : 0;
      const tribute =
        rel.tribute && rel.tribute.until > now
          ? {
              payerId: rel.tribute.payerId,
              cargoTotal: RES_IDS.reduce((s, r) => s + rel.tribute!.cargo[r], 0),
              until: rel.tribute.until,
            }
          : null;
      if (!truce && !tribute) continue;
      relations.push({ playerId: otherId, playerName: other.name, truceUntil: truce, tribute });
    }
    const toView = (p: DiploProposal): ProposalView => ({
      id: p.id,
      fromId: p.fromId,
      fromName: this.world.players[p.fromId]?.name ?? '???',
      toId: p.toId,
      toName: this.world.players[p.toId]?.name ?? '???',
      kind: p.kind,
      cargo: p.cargo ? { ...p.cargo } : null,
      durationHrs: p.durationHrs,
      expiresAt: p.expiresAt,
    });
    return {
      relations,
      incoming: incoming.map(toView),
      outgoing: outgoing.map(toView),
      oathbreakerUntil: player.oathbreakerUntil > now ? player.oathbreakerUntil : 0,
    };
  }

  /** Build or upgrade a road between two of your own cities to speed shipments. */
  buildCityRoad(player: Player, aCityId: string, bCityId: string, pathIn: unknown, now: number) {
    const a = this.ownedCity(player, aCityId);
    const b = this.ownedCity(player, bCityId);
    if (a.id === b.id) throw new Error('Pick two different cities.');
    let road = this.cityRoadBetween(a.id, b.id);
    if (road?.roadBuild) throw new Error('Road crews are already working on that route.');
    const level = road?.level ?? 0;
    if (level >= ROAD_MAX_LEVEL) throw new Error('That road is already at max level.');
    const toLevel = level + 1;

    // Path is set on first build; upgrades reuse the existing route.
    let path: LatLng[];
    if (road) {
      path = road.path;
    } else {
      path = sanitizeRoadPath(pathIn, { lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng });
      this.weldJunctions(path, player.id); // connect to any roads it crosses
      // A sea route (crosses water) needs a Harbor at BOTH cities.
      if (pathCrossesWater(path) && (a.buildings.harbor < 1 || b.buildings.harbor < 1)) {
        throw new Error(`This route crosses the sea — both ${a.name} and ${b.name} need a Harbor.`);
      }
    }
    const dist = pathLengthKm(path);
    const cost = roadCost(dist, toLevel);
    this.applyProduction(a, now);
    if (!this.canAfford(a, cost)) {
      throw new Error(`Not enough in ${a.name} — road needs ${cost.wood}🪵 ${cost.stone}🪨 ${cost.gold}🪙.`);
    }
    this.pay(a, cost);
    if (!road) {
      road = {
        id: this.newId('r'),
        ownerId: player.id,
        aCityId: a.id,
        bCityId: b.id,
        level: 0,
        roadBuild: null,
        path,
      };
      this.world.cityRoads[road.id] = road;
    }
    road.roadBuild = { level: toLevel, finishAt: now + roadTimeMs(dist, toLevel) };
    this.report(player.id, `🛤 Road (level ${toLevel}) under construction between ${a.name} and ${b.name}.`, now);
  }

  /**
   * Build a short connector road from one of your cities to a junction on an existing
   * road — you pay only for the drawn segment, so joining the network is cheap.
   */
  buildRoadConnect(player: Player, fromCityId: string, pathIn: unknown, now: number) {
    const from = this.ownedCity(player, fromCityId);
    // Force the start at the city; keep the drawn waypoints (the last is the junction).
    const raw = Array.isArray(pathIn) ? (pathIn as LatLng[]) : [];
    if (raw.length < 2) throw new Error('Draw a path to an existing road.');
    const path: LatLng[] = [{ lat: from.lat, lng: from.lng }];
    for (const p of raw.slice(1, MAX_ROAD_WAYPOINTS)) {
      const lat = Number(p?.lat);
      const lng = Number(p?.lng);
      if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) {
        throw new Error('Invalid waypoint.');
      }
      path.push({ lat, lng });
    }

    // The end must land on an existing road of yours — fuse it there (the junction).
    const end = path[path.length - 1];
    const junction = this.weldPoint(end, player.id, path);
    if (!junction) {
      throw new Error('A connector must end on one of your existing roads. Draw the last point onto a road.');
    }
    path[path.length - 1] = junction;
    if (pathCrossesWater(path) && from.buildings.harbor < 1) {
      throw new Error(`This connector crosses the sea — ${from.name} needs a Harbor.`);
    }
    this.weldJunctions(path, player.id); // fuse interior waypoints into the network too

    const dist = pathLengthKm(path);
    const cost = roadCost(dist, 1);
    this.applyProduction(from, now);
    if (!this.canAfford(from, cost)) {
      throw new Error(`Not enough in ${from.name} — connector needs ${cost.wood}🪵 ${cost.stone}🪨 ${cost.gold}🪙.`);
    }
    this.pay(from, cost);
    const road: CityRoad = {
      id: this.newId('r'),
      ownerId: player.id,
      aCityId: from.id,
      bCityId: null,
      level: 0,
      roadBuild: { level: 1, finishAt: now + roadTimeMs(dist, 1) },
      path,
    };
    this.world.cityRoads[road.id] = road;
    this.report(player.id, `🔗 Connector road (${Math.round(dist)} km) from ${from.name} joining your network.`, now);
  }

  /** Upgrade any of your city roads by id (works for connectors too). */
  upgradeCityRoad(player: Player, roadId: string, now: number) {
    const road = this.world.cityRoads[roadId];
    if (!road || road.ownerId !== player.id) throw new Error('Not your road.');
    if (road.roadBuild) throw new Error('Road crews are already working on that route.');
    if (road.level >= ROAD_MAX_LEVEL) throw new Error('That road is already at max level.');
    const from = this.world.cities[road.aCityId];
    if (!from) throw new Error('Road origin is missing.');
    const toLevel = road.level + 1;
    const dist = pathLengthKm(road.path);
    const cost = roadCost(dist, toLevel);
    this.applyProduction(from, now);
    if (!this.canAfford(from, cost)) {
      throw new Error(`Not enough in ${from.name} — upgrade needs ${cost.wood}🪵 ${cost.stone}🪨 ${cost.gold}🪙.`);
    }
    this.pay(from, cost);
    road.roadBuild = { level: toLevel, finishAt: now + roadTimeMs(dist, toLevel) };
    this.report(player.id, `🛤 Upgrading a road to level ${toLevel}.`, now);
  }

  /** Compute path + timing for a group of units; throws if impossible. */
  private march(
    fromLat: number,
    fromLng: number,
    toLat: number,
    toLng: number,
    units: Record<UnitId, number>,
    hint?: RouteHint,
  ): { path: PathPoint[]; totalMs: number } {
    const hasShips = units.galley > 0;
    const landUnits = units.militia + units.knight + units.catapult;
    const mode = hasShips ? 'any' : 'land';
    // A precomputed route (from the path worker pool) is only trusted when it
    // answers exactly this question; anything else falls back to inline A*.
    // findPath is deterministic, so both give byte-identical results.
    const route =
      hint &&
      hint.fromLat === fromLat &&
      hint.fromLng === fromLng &&
      hint.toLat === toLat &&
      hint.toLng === toLng &&
      hint.mode === mode
        ? hint.route
        : findPath(fromLat, fromLng, toLat, toLng, mode);
    if (!route) {
      throw new Error(
        hasShips
          ? 'No route found.'
          : 'No land route — your army needs War Galleys from a Harbor to cross the sea.',
      );
    }
    const crossesWater = route.waypoints.some((w) => w.water);
    if (crossesWater && landUnits > units.galley * GALLEY_CAPACITY) {
      throw new Error(
        `Not enough galleys: each carries ${GALLEY_CAPACITY} land units (${landUnits} to ferry, capacity ${units.galley * GALLEY_CAPACITY}).`,
      );
    }
    let landKmh = Infinity;
    for (const u of UNIT_IDS) {
      if (units[u] > 0) landKmh = Math.min(landKmh, UNITS[u].speedKmh);
    }
    if (!isFinite(landKmh)) landKmh = 60;
    const waterKmh = hasShips ? UNITS.galley.waterSpeedKmh : 30;
    const { path, totalMs } = timePath(route.waypoints, landKmh, waterKmh);
    return { path, totalMs };
  }

  attack(
    player: Player,
    cityId: string,
    targetType: 'city' | 'outpost' | 'caravan' | 'road',
    targetId: string,
    unitCounts: Partial<Record<UnitId, number>>,
    now: number,
    intent: 'raid' | 'sack' | 'conquer' = 'raid',
    routeHint?: RouteHint,
  ) {
    const city = this.ownedCity(player, cityId);

    const units = zeroUnits();
    let total = 0;
    for (const u of UNIT_IDS) {
      const n = Math.floor(unitCounts[u] ?? 0);
      if (n < 0) throw new Error('Invalid unit count.');
      if (n > city.units[u]) throw new Error(`Not enough ${UNITS[u].name}s.`);
      if (n > 0) {
        units[u] = n;
        total += n;
      }
    }
    if (total === 0) throw new Error('Select at least one unit.');

    let toLat: number;
    let toLng: number;
    let targetOwnerId: string | undefined;
    let targetDesc: string;

    if (targetType === 'city') {
      const target = this.world.cities[targetId];
      if (!target) throw new Error('Target city no longer exists.');
      if (target.ownerId === player.id) throw new Error('You cannot attack your own city.');
      toLat = target.lat;
      toLng = target.lng;
      targetOwnerId = target.ownerId;
      targetDesc = target.name;
    } else if (targetType === 'outpost') {
      const node = this.world.nodes[targetId];
      if (!node?.outpost) throw new Error('There is no outpost there.');
      const ownerCity = this.world.cities[node.outpost.cityId];
      if (ownerCity?.ownerId === player.id) throw new Error('That outpost is already yours.');
      toLat = node.lat;
      toLng = node.lng;
      targetOwnerId = ownerCity?.ownerId;
      targetDesc = `the ${NODE_DEFS[node.type].name} outpost`;
    } else if (targetType === 'caravan') {
      const caravan = this.world.caravans[targetId];
      if (!caravan) throw new Error('That caravan is gone.');
      if (caravan.ownerId === player.id) throw new Error('That caravan is yours.');
      // Find an interception point: iterate rendezvous estimates.
      let interceptAt = now;
      let pos = pathPosAt(caravan.path, now - caravan.departAt);
      for (let i = 0; i < 4; i++) {
        const est = this.march(city.lat, city.lng, pos.lat, pos.lng, units);
        interceptAt = now + est.totalMs;
        if (interceptAt >= caravan.arriveAt) {
          throw new Error('Your army is too slow to intercept that caravan before it arrives.');
        }
        pos = pathPosAt(caravan.path, interceptAt - caravan.departAt);
      }
      toLat = pos.lat;
      toLng = pos.lng;
      targetOwnerId = caravan.ownerId;
      targetDesc = 'a caravan';
    } else {
      // road: march to the midpoint and raze it.
      const road = this.world.cityRoads[targetId];
      if (!road) throw new Error('That road no longer exists.');
      if (road.ownerId === player.id) throw new Error('You cannot raze your own road.');
      const a = this.world.cities[road.aCityId];
      if (!a) throw new Error('That road no longer exists.');
      const b = road.bCityId ? this.world.cities[road.bCityId] : undefined;
      const mid = pathMidpoint(road.path);
      toLat = mid.lat;
      toLng = mid.lng;
      targetOwnerId = road.ownerId;
      targetDesc = b ? `the road between ${a.name} and ${b.name}` : `${a.name}'s connector road`;
    }

    const { path, totalMs } = this.march(city.lat, city.lng, toLat, toLng, units, routeHint);

    // Soft diplomacy enforcement — only once the attack is actually happening:
    // attacking under a truce is ALLOWED, but it shatters the truce, cancels
    // any tribute deal, and publicly marks the attacker an oathbreaker.
    // Betrayal is a choice, not an error.
    if (targetOwnerId && targetOwnerId !== player.id) {
      // Attacking an ALLY expels you from the alliance and brands you.
      const victim0 = this.world.players[targetOwnerId];
      if (player.allianceId && victim0?.allianceId === player.allianceId) {
        const al = this.world.alliances[player.allianceId];
        if (al) {
          this.emit({ t: now, kind: 'ally_betray', a: player.id, b: targetOwnerId, d: { alliance: al.tag } });
          this.removeFromAlliance(player, al, now, 'BETRAYED');
          player.oathbreakerUntil = now + oathbreakerMs();
          this.report(player.id, `🚩 You attacked your own ally — expelled and marked an oathbreaker.`, now);
        }
      }
      const rel = this.relation(player.id, targetOwnerId);
      if (rel.truceUntil > now) {
        rel.truceUntil = 0;
        player.oathbreakerUntil = now + oathbreakerMs();
        this.emit({ t: now, kind: 'truce_break', a: player.id, b: targetOwnerId });
        const victim = this.world.players[targetOwnerId];
        this.report(player.id, `🚩 You broke your truce with ${victim?.name ?? '???'} — you are marked an oathbreaker.`, now);
        if (victim) this.report(victim.id, `🚩 ${player.name} BROKE THE TRUCE! They are marked an oathbreaker.`, now);
      }
      if (rel.tribute) {
        if (rel.tribute.routeId) delete this.world.supplyRoutes[rel.tribute.routeId];
        rel.tribute = null;
      }
    }

    for (const u of UNIT_IDS) city.units[u] -= units[u];

    const army: Army = {
      id: this.newId('a'),
      ownerId: player.id,
      homeCityId: city.id,
      mission: 'attack',
      targetType,
      targetId,
      units,
      intent: targetType === 'city' ? intent : undefined,
      path,
      departAt: now,
      arriveAt: now + totalMs,
      loot: zeroRes(),
    };
    this.world.armies[army.id] = army;

    const verb =
      targetType === 'city' && intent === 'conquer'
        ? 'to conquer'
        : targetType === 'city' && intent === 'sack'
          ? 'to sack'
          : 'on';
    this.report(player.id, `Army marching ${verb} ${targetDesc}.`, now);
    if (targetOwnerId && targetType !== 'caravan') {
      this.report(targetOwnerId, `⚠️ ${player.name} is marching on ${targetDesc}!`, now);
    }
  }

  /**
   * Can you walk from A to B? Fast pass: a dry straight line proves yes.
   * Otherwise a BUDGETED land A* — if no route is found within the budget,
   * we call it overseas (a bounded false-negative beats a continent sweep
   * on the sim thread; a genuine detour that long is a sea trip anyway).
   */
  private reachableByLand(aLat: number, aLng: number, bLat: number, bLng: number): boolean {
    if (!segmentCrossesWater(aLat, aLng, bLat, bLng)) return true;
    return findPath(aLat, aLng, bLat, bLng, 'land', 60_000) !== null;
  }

  /** Resolve a specific city the player owns. */
  private ownedCity(player: Player, cityId: string): City {
    if (player.cityIds.length === 0) throw new Error('Found a city first by clicking the map.');
    const city = this.world.cities[cityId];
    if (!city || city.ownerId !== player.id) throw new Error('That is not your city.');
    return city;
  }

  // ---- tick ----

  tick(now: number) {
    this.expireOrders(now);
    for (const city of Object.values(this.world.cities)) {
      if (city.buildQueue && city.buildQueue.finishAt <= now) {
        city.buildings[city.buildQueue.building] = city.buildQueue.toLevel;
        this.report(
          city.ownerId,
          `${BUILDINGS[city.buildQueue.building].name} upgraded to level ${city.buildQueue.toLevel} in ${city.name}.`,
          now,
        );
        city.buildQueue = null;
      }
      while (city.trainQueue.length && city.trainQueue[0].finishAt <= now) {
        const job = city.trainQueue.shift()!;
        city.units[job.unit] += job.count;
        this.report(city.ownerId, `${job.count} ${UNITS[job.unit].name}(s) ready in ${city.name}.`, now);
      }
      if (city.shipBuild && city.shipBuild.finishAt <= now) {
        city.merchantShips += city.shipBuild.count;
        this.report(city.ownerId, `⛵ ${city.shipBuild.count} Merchant Ship(s) launched at ${city.name}.`, now);
        city.shipBuild = null;
      }
    }

    for (const node of Object.values(this.world.nodes)) {
      const o = node.outpost;
      if (!o) continue;
      if (o.roadBuild && o.roadBuild.finishAt <= now) {
        o.roadLevel = o.roadBuild.level;
        o.roadBuild = null;
        const city = this.world.cities[o.cityId];
        if (city) {
          this.report(city.ownerId, `Road to ${NODE_DEFS[node.type].name} finished (level ${o.roadLevel}).`, now);
        }
      }
      this.applyOutpost(node, now);
      if (!o.caravanOut && o.stock >= CARAVAN_DISPATCH_AT && o.readyAt <= now) {
        this.dispatchCaravan(node, now);
      }
    }

    for (const road of Object.values(this.world.cityRoads)) {
      if (road.roadBuild && road.roadBuild.finishAt <= now) {
        road.level = road.roadBuild.level;
        road.roadBuild = null;
        const a = this.world.cities[road.aCityId];
        const b = road.bCityId ? this.world.cities[road.bCityId] : undefined;
        this.report(
          road.ownerId,
          b
            ? `🛤 Road finished (level ${road.level}) between ${a?.name ?? '?'} and ${b.name}.`
            : `🔗 Connector road finished (level ${road.level}) from ${a?.name ?? '?'}.`,
          now,
        );
      }
    }

    // Diplomacy expiries: stale proposals lapse; finished tribute deals close.
    for (const prop of Object.values(this.world.proposals)) {
      if (prop.expiresAt <= now) {
        delete this.world.proposals[prop.id];
        this.report(prop.fromId, `🕊 Your ${prop.kind} proposal expired unanswered.`, now);
      }
    }
    for (const rel of Object.values(this.world.diplo)) {
      if (rel.tribute && rel.tribute.until <= now) {
        if (rel.tribute.routeId) delete this.world.supplyRoutes[rel.tribute.routeId];
        const [a, b] = rel.key.split('|');
        this.report(a, '💰 A tribute arrangement has run its course.', now);
        this.report(b, '💰 A tribute arrangement has run its course.', now);
        rel.tribute = null;
      }
    }

    // Standing supply routes: dispatch when idle and the source has the goods.
    // Owner road networks are computed once per tick (not once per route),
    // and at most ROUTE_DISPATCH_BUDGET dispatch attempts run per tick
    // (rotating cursor) so route processing can never stall the tick.
    const ROUTE_DISPATCH_BUDGET = 50;
    const tickRoadsCache = new Map<string, RoadForRouting[]>();
    const roadsFor = (ownerId: string) => {
      let r = tickRoadsCache.get(ownerId);
      if (!r) {
        r = this.ownerRoadsForRouting(ownerId);
        tickRoadsCache.set(ownerId, r);
      }
      return r;
    };
    const allRoutes = Object.values(this.world.supplyRoutes);
    let attempts = 0;
    for (let k = 0; k < allRoutes.length && attempts < ROUTE_DISPATCH_BUDGET; k++) {
      const route = allRoutes[(this.routeCursor + k) % allRoutes.length];
      if (route.inFlight && !this.world.caravans[route.inFlight]) route.inFlight = null;
      if (route.inFlight) continue;
      const from = this.world.cities[route.fromCityId];
      const to = this.world.cities[route.toCityId];
      const player = this.world.players[route.ownerId];
      // Tribute routes end elsewhere: destination just has to exist (it's the
      // demander's city); transfers require both cities still owned.
      const valid =
        from &&
        to &&
        player &&
        from.ownerId === route.ownerId &&
        (route.kind === 'tribute' ? to.ownerId !== route.ownerId : to.ownerId === route.ownerId);
      if (!valid || (route.until > 0 && route.until <= now)) {
        delete this.world.supplyRoutes[route.id];
        continue;
      }
      this.applyProduction(from, now);
      if (!RES_IDS.every((r) => from.resources[r] >= route.cargo[r])) continue;
      attempts++;
      try {
        const caravan = this.dispatchTransfer(route.ownerId, from, to, route.cargo, undefined, route.id, now, roadsFor(route.ownerId));
        for (const r of RES_IDS) from.resources[r] -= route.cargo[r];
        route.inFlight = caravan.id;
      } catch {
        /* no route right now; try again next tick */
      }
    }
    this.routeCursor = allRoutes.length ? (this.routeCursor + Math.min(ROUTE_DISPATCH_BUDGET, allRoutes.length)) % allRoutes.length : 0;

    for (const caravan of Object.values(this.world.caravans)) {
      if (caravan.arriveAt <= now) this.caravanArrived(caravan, now);
    }

    for (const army of Object.values(this.world.armies)) {
      if (army.arriveAt <= now) this.armyArrived(army, now);
    }
  }

  private emitDelivery(caravan: Caravan, now: number) {
    const to = this.world.cities[caravan.destCityId ?? ''];
    this.emit({
      t: now,
      kind: 'delivery',
      a: caravan.ownerId,
      b: to?.ownerId,
      loc: to ? [to.lat, to.lng] : undefined,
      d: {
        kind: caravan.kind,
        cargoTotal: Math.round(caravan.cargo.food + caravan.cargo.wood + caravan.cargo.stone + caravan.cargo.gold),
      },
    });
  }

  private dispatchCaravan(node: ResourceNode, now: number) {
    const o = node.outpost!;
    const city = this.world.cities[o.cityId];
    if (!city) return;
    let routed: { path: PathPoint[]; totalMs: number };
    try {
      // Route through the owner's road network (supply road + anything it joins).
      routed = routeCaravan(
        this.ownerRoadsForRouting(city.ownerId),
        { lat: node.lat, lng: node.lng },
        { lat: city.lat, lng: city.lng },
      );
    } catch {
      return;
    }
    const { path, totalMs } = routed;
    const amount = Math.floor(o.stock);
    o.stock -= amount;
    o.caravanOut = true;
    const cargo = zeroRes();
    cargo[NODE_DEFS[node.type].resource] = amount;
    const caravan: Caravan = {
      id: this.newId('v'),
      ownerId: city.ownerId,
      kind: 'harvest',
      nodeId: node.id,
      destCityId: city.id,
      cargo,
      path,
      departAt: now,
      arriveAt: now + totalMs,
    };
    this.world.caravans[caravan.id] = caravan;
  }

  private caravanArrived(caravan: Caravan, now: number) {
    this.emitDelivery(caravan, now);
    const dest = this.world.cities[caravan.destCityId];
    const total = Math.round(
      caravan.cargo.food + caravan.cargo.wood + caravan.cargo.stone + caravan.cargo.gold,
    );
    if (dest) {
      this.deposit(dest, caravan.cargo, now);
      if (caravan.kind === 'harvest') {
        this.report(dest.ownerId, `📦 Caravan delivered ${total} goods to ${dest.name}.`, now);
      } else if (caravan.kind === 'transfer') {
        this.report(dest.ownerId, `🚚 Transfer of ${total} arrived at ${dest.name}.`, now);
      } else if (caravan.kind === 'trade') {
        this.report(dest.ownerId, `📈 Market goods (${total}) delivered to ${dest.name}.`, now);
      } else {
        // tribute: sender and recipient are different players.
        const sender = this.world.players[caravan.ownerId];
        this.report(caravan.ownerId, `🎁 Your tribute of ${total} reached ${dest.name}.`, now);
        this.report(dest.ownerId, `🎁 Received ${total} tribute from ${sender?.name ?? '???'}.`, now);
      }
    }
    // Harvest caravans free their outpost to dispatch the next load.
    if (caravan.kind === 'harvest' && caravan.nodeId) {
      const node = this.world.nodes[caravan.nodeId];
      if (node?.outpost && node.outpost.cityId === caravan.destCityId) node.outpost.caravanOut = false;
    }
    // Deliver the escort: reinforce your own city, or march home from a tribute.
    if (caravan.escort && UNIT_IDS.some((u) => caravan.escort![u] > 0)) {
      if (caravan.kind === 'transfer' && dest && dest.ownerId === caravan.ownerId) {
        for (const u of UNIT_IDS) dest.units[u] += caravan.escort[u];
        this.report(caravan.ownerId, `🛡 Escort reinforced ${dest.name}.`, now);
      } else {
        this.returnEscortHome(caravan, now);
      }
    }
    // Merchant Ships sail back to the origin's Harbor.
    if (caravan.ships) {
      const origin = caravan.originCityId ? this.world.cities[caravan.originCityId] : undefined;
      if (origin && origin.ownerId === caravan.ownerId) origin.merchantShips += caravan.ships;
    }
    if (caravan.routeId) {
      const r = this.world.supplyRoutes[caravan.routeId];
      if (r && r.inFlight === caravan.id) r.inFlight = null;
    }
    delete this.world.caravans[caravan.id];
  }

  /** Send a caravan's escort back to its origin city as a returning army. */
  private returnEscortHome(caravan: Caravan, now: number) {
    const home = caravan.originCityId ? this.world.cities[caravan.originCityId] : undefined;
    const end = caravan.path[caravan.path.length - 1];
    if (!home || home.ownerId !== caravan.ownerId) return;
    const units = { ...caravan.escort! };
    try {
      const { path, totalMs } = this.march(end.lat, end.lng, home.lat, home.lng, units);
      const id = this.newId('a');
      this.world.armies[id] = {
        id,
        ownerId: caravan.ownerId,
        homeCityId: home.id,
        mission: 'return',
        targetType: 'city',
        targetId: home.id,
        units,
        path,
        departAt: now,
        arriveAt: now + totalMs,
        loot: zeroRes(),
      };
    } catch {
      /* stranded escort disbands */
    }
  }

  private armyArrived(army: Army, now: number) {
    if (army.mission === 'return') {
      const home = this.world.cities[army.homeCityId];
      if (home && home.ownerId === army.ownerId) {
        for (const u of UNIT_IDS) home.units[u] += army.units[u];
        this.deposit(home, army.loot, now);
        const lootTotal = Math.round(army.loot.food + army.loot.wood + army.loot.stone + army.loot.gold);
        this.report(
          army.ownerId,
          lootTotal > 0
            ? `Army returned to ${home.name} with ${lootTotal} loot.`
            : `Army returned to ${home.name}.`,
          now,
        );
      }
      delete this.world.armies[army.id];
      return;
    }

    const here = endOf(army.path);
    if (army.targetType === 'city') {
      const target = this.world.cities[army.targetId];
      if (!target || target.ownerId === army.ownerId) {
        this.sendHome(army, here.lat, here.lng, now);
        return;
      }
      this.resolveBattle(army, target, now);
    } else if (army.targetType === 'outpost') {
      this.resolveOutpostRaid(army, here.lat, here.lng, now);
    } else if (army.targetType === 'road') {
      this.resolveRoadRaid(army, here.lat, here.lng, now);
    } else {
      this.resolveCaravanRaid(army, here.lat, here.lng, now);
    }
  }

  private resolveRoadRaid(army: Army, lat: number, lng: number, now: number) {
    const road = this.world.cityRoads[army.targetId];
    const attacker = this.world.players[army.ownerId];
    if (road) {
      const owner = this.world.players[road.ownerId];
      const a = this.world.cities[road.aCityId];
      const b = road.bCityId ? this.world.cities[road.bCityId] : undefined;
      const where = b ? `${a?.name ?? '?'}–${b.name}` : `${a?.name ?? '?'} connector`;
      // Catapults are siege engines: they level the road entirely; others knock it down a grade.
      const full = army.units.catapult > 0;
      road.roadBuild = null;
      road.level = full ? 0 : Math.max(0, road.level - 1);
      if (road.level <= 0) {
        delete this.world.cityRoads[road.id];
        if (attacker) this.report(attacker.id, `🧨 Razed the ${where} road — the corridor is cut.`, now);
        if (owner) this.report(owner.id, `🧨 ${attacker?.name ?? '???'} razed your ${where} road! Shipments lose the speed bonus.`, now);
      } else {
        if (attacker) this.report(attacker.id, `🧨 Damaged the ${where} road (now level ${road.level}).`, now);
        if (owner) this.report(owner.id, `🧨 ${attacker?.name ?? '???'} damaged your ${where} road (now level ${road.level}).`, now);
      }
    } else if (attacker) {
      this.report(attacker.id, 'The road was already gone when your army arrived.', now);
    }
    this.sendHome(army, lat, lng, now);
  }

  private resolveOutpostRaid(army: Army, lat: number, lng: number, now: number) {
    const node = this.world.nodes[army.targetId];
    const attacker = this.world.players[army.ownerId];
    const myCity = this.world.cities[army.homeCityId];
    if (!node?.outpost || !myCity || myCity.ownerId !== army.ownerId) {
      this.sendHome(army, lat, lng, now);
      return;
    }
    const oldCity = this.world.cities[node.outpost.cityId];
    const dist = haversineKm(myCity.lat, myCity.lng, node.lat, node.lng);
    this.applyOutpost(node, now);
    const stock = Math.floor(node.outpost.stock);
    if (dist > MAX_OUTPOST_RANGE_KM) {
      // Too far to hold: torch it and take the stock.
      const res = NODE_DEFS[node.type].resource;
      army.loot[res] += stock;
      node.outpost = null;
      if (attacker) this.report(attacker.id, `🔥 Outpost at ${NODE_DEFS[node.type].name} razed, ${stock} ${res} seized.`, now);
      if (oldCity) this.report(oldCity.ownerId, `🔥 Your outpost at ${NODE_DEFS[node.type].name} was razed by ${attacker?.name ?? '???'}!`, now);
    } else {
      node.outpost = {
        cityId: myCity.id,
        readyAt: now,
        stock,
        lastUpdate: now,
        roadLevel: 0,
        roadBuild: null,
        caravanOut: false,
      };
      if (attacker) this.report(attacker.id, `🚩 Captured the ${NODE_DEFS[node.type].name} outpost (with ${stock} stock).`, now);
      if (oldCity) this.report(oldCity.ownerId, `🚩 ${attacker?.name ?? '???'} captured your ${NODE_DEFS[node.type].name} outpost!`, now);
    }
    this.sendHome(army, lat, lng, now);
  }

  private resolveCaravanRaid(army: Army, lat: number, lng: number, now: number) {
    const caravan = this.world.caravans[army.targetId];
    const attacker = this.world.players[army.ownerId];
    if (!caravan) {
      if (attacker) this.report(attacker.id, 'The caravan slipped away before your army arrived.', now);
      this.sendHome(army, lat, lng, now);
      return;
    }
    const victim = this.world.players[caravan.ownerId];
    const total = Math.round(caravan.cargo.food + caravan.cargo.wood + caravan.cargo.stone + caravan.cargo.gold);
    const escort = caravan.escort;
    const escorted = !!escort && UNIT_IDS.some((u) => escort[u] > 0);

    if (escorted) {
      let atk = 0;
      for (const u of UNIT_IDS) atk += army.units[u] * UNITS[u].attack;
      let def = 0;
      for (const u of UNIT_IDS) def += escort![u] * UNITS[u].defense;
      if (def >= atk) {
        // Escort repels the raid: the raiders are broken; the shipment continues.
        const escLoss = Math.min(0.9, Math.pow(atk / (def + 1), 1.2));
        for (const u of UNIT_IDS) caravan.escort![u] = Math.floor(escort![u] * (1 - escLoss));
        if (attacker) this.report(attacker.id, `🛡 The escort repelled your raid — your army was destroyed.`, now);
        if (victim) this.report(victim.id, `🛡 Your escort fought off ${attacker?.name ?? 'a'} raid on a ${total}-goods shipment.`, now);
        delete this.world.armies[army.id]; // raiders wiped out
        return;
      }
      // Raiders overwhelm the escort: they take losses, then plunder.
      const atkLoss = Math.min(0.9, Math.pow(def / (atk + 1), 1.1));
      for (const u of UNIT_IDS) army.units[u] = Math.floor(army.units[u] * (1 - atkLoss));
      if (victim) this.report(victim.id, `🏴 Your escort was overwhelmed by ${attacker?.name ?? '???'} and the ${total}-goods shipment was plundered.`, now);
    }

    for (const r of RES_IDS) army.loot[r] += caravan.cargo[r];
    if (caravan.kind === 'harvest' && caravan.nodeId) {
      const node = this.world.nodes[caravan.nodeId];
      if (node?.outpost && node.outpost.cityId === caravan.destCityId) node.outpost.caravanOut = false;
    }
    if (caravan.routeId) {
      const rt = this.world.supplyRoutes[caravan.routeId];
      if (rt && rt.inFlight === caravan.id) rt.inFlight = null;
    }
    delete this.world.caravans[caravan.id];
    const what = caravan.kind === 'tribute' ? 'tribute' : caravan.kind === 'transfer' ? 'transfer' : 'caravan';
    if (attacker) this.report(attacker.id, `🏴 ${caravan.kind === 'harvest' ? 'Caravan' : 'Shipment'} plundered — ${total} goods seized!`, now);
    if (!escorted && victim) this.report(victim.id, `🏴 Your ${what} was plundered by ${attacker?.name ?? '???'} (${total} goods lost).`, now);
    // Survivors (if any) march home with the loot.
    if (UNIT_IDS.some((u) => army.units[u] > 0)) this.sendHome(army, lat, lng, now);
    else delete this.world.armies[army.id];
  }

  private resolveBattle(army: Army, city: City, now: number) {
    this.applyProduction(city, now);
    const attacker = this.world.players[army.ownerId];
    const defender = this.world.players[city.ownerId];

    let atkPower = 0;
    for (const u of UNIT_IDS) atkPower += army.units[u] * UNITS[u].attack;
    let defPower = 0;
    for (const u of UNIT_IDS) defPower += city.units[u] * UNITS[u].defense;
    defPower *= 1 + 0.1 * city.buildings.wall;
    // A garrison-less city still has a token defense so battles never divide by zero.
    defPower += 10;

    const attackerWins = atkPower > defPower;
    this.emit({
      t: now,
      kind: 'battle',
      a: army.ownerId,
      b: city.ownerId,
      loc: [city.lat, city.lng],
      d: { intent: army.intent ?? 'raid', atkPower, defPower, win: attackerWins },
    });
    if (attackerWins) {
      // Rules v3: decisive victories are cheaper (exponent up) — war must pay.
      const lossRatio = Math.min(0.95, Math.pow(defPower / atkPower, 1.8));
      for (const u of UNIT_IDS) army.units[u] = Math.floor(army.units[u] * (1 - lossRatio));
      city.units = zeroUnits(); // garrison destroyed
      // Catapults breach the walls.
      if (city.buildings.wall > 0 && army.units.catapult > 0) {
        city.buildings.wall = Math.max(0, city.buildings.wall - Math.ceil(army.units.catapult / 5));
      }
      // Rules v3: loot up to 65% of the stockpile (was 50%), carry-capped.
      let capacity = 0;
      for (const u of UNIT_IDS) capacity += army.units[u] * UNITS[u].carry;
      for (const r of RES_IDS) {
        const take = Math.min(city.resources[r] * 0.65, capacity / 3);
        army.loot[r] = Math.round(take);
        city.resources[r] -= take;
      }
      const loot = Math.round(army.loot.food + army.loot.wood + army.loot.stone + army.loot.gold);

      const intent = army.intent ?? 'raid';
      const hasSiege = army.units.catapult > 0;
      const wallsDown = city.buildings.wall === 0;
      const hasRoom = !!attacker && attacker.cityIds.length < MAX_CITIES;

      // CONQUER: siege breached the walls, you have room → the city is yours.
      if (intent === 'conquer' && hasSiege && wallsDown && hasRoom) {
        this.emit({ t: now, kind: 'conquest', a: army.ownerId, b: city.ownerId, loc: [city.lat, city.lng], d: { city: city.name } });
        this.captureCity(army, city, attacker!, defender, now);
        return;
      }
      // SACK: siege engines demolish the city's buildings (it stays with its owner).
      if ((intent === 'sack' || intent === 'conquer') && hasSiege) {
        this.emit({ t: now, kind: 'sack', a: army.ownerId, b: city.ownerId, loc: [city.lat, city.lng], d: { city: city.name } });
        this.sackCity(city, army, now);
        if (attacker) this.report(attacker.id, `🔥 Sacked ${city.name} — its buildings lie in ruins${loot ? `, looted ${loot}` : ''}.`, now);
        if (defender) this.report(defender.id, `🔥 ${attacker?.name ?? 'An army'} sacked ${city.name} — buildings destroyed, ${loot} looted.`, now);
        if (intent === 'conquer' && attacker) {
          this.report(attacker.id, wallsDown ? '(No room for another city — sacked it instead.)' : '(Walls held — sacked it instead of taking it.)', now);
        }
      } else {
        if (attacker)
          this.report(attacker.id, `🗡 Victory at ${city.name}! Lost ${Math.round(lossRatio * 100)}% of the army, looted ${loot}.`, now);
        if (defender)
          this.report(defender.id, `💥 ${city.name} was raided by ${attacker?.name ?? 'unknown'} — garrison destroyed, ${loot} resources looted.`, now);
      }
      const anySurvivors = UNIT_IDS.some((u) => army.units[u] > 0);
      if (anySurvivors) this.sendHome(army, city.lat, city.lng, now);
      else delete this.world.armies[army.id];
    } else {
      const defLossRatio = Math.min(0.95, Math.pow(atkPower / defPower, 1.5));
      for (const u of UNIT_IDS) city.units[u] = Math.floor(city.units[u] * (1 - defLossRatio));
      if (attacker)
        this.report(attacker.id, `☠️ Your army was wiped out at the walls of ${city.name}.`, now);
      if (defender)
        this.report(defender.id, `🛡 ${city.name} repelled ${attacker?.name ?? 'an'} attack, losing ${Math.round(defLossRatio * 100)}% of the garrison.`, now);
      delete this.world.armies[army.id];
    }
  }

  /** Siege engines demolish a sacked city's buildings (it stays with its owner). */
  private sackCity(city: City, army: Army, _now: number) {
    const cats = army.units.catapult;
    const thDrop = Math.min(3, Math.ceil(cats / 4));
    city.buildings.townhall = Math.max(1, city.buildings.townhall - thDrop);
    const otherDrop = Math.min(2, Math.ceil(cats / 6));
    for (const b of BUILDING_IDS) {
      if (b === 'townhall') continue;
      city.buildings[b] = Math.max(0, city.buildings[b] - otherDrop);
    }
    // Buildings can't exceed the (now-lower) Town Hall level.
    for (const b of BUILDING_IDS) {
      if (b !== 'townhall') city.buildings[b] = Math.min(city.buildings[b], city.buildings.townhall);
    }
    city.buildQueue = null;
    city.trainQueue = [];
    city.shipBuild = null;
    // Storage cap dropped with the Town Hall — clamp the stockpile.
    const cap = storageCap(city.buildings.townhall);
    for (const r of RES_IDS) city.resources[r] = Math.min(city.resources[r], cap);
  }

  /** Transfer a conquered city to the attacker; their surviving army garrisons it. */
  private captureCity(army: Army, city: City, attacker: Player, defender: Player | undefined, now: number) {
    const oldName = city.name;
    // Market escrow is part of the spoils: the fallen city's open orders are
    // torn up and their escrow (goods or gold) lands back in the city — which
    // is about to belong to the conqueror. The old owner cannot cancel later
    // and siphon a refund out of an enemy town.
    for (const o of Object.values(this.world.orders)) {
      if (o.cityId !== city.id) continue;
      delete this.world.orders[o.id];
      this.unindexOrder(o);
      const goods = zeroRes();
      if (o.side === 'sell') goods[o.res] = o.qty;
      else goods.gold = o.qty * o.price;
      this.deposit(city, goods, now);
      this.report(o.ownerId, `📉 Your ${o.side} order (${o.qty} ${o.res}) at ${oldName} was seized in the conquest.`, now);
    }
    // Remove from the old owner.
    if (defender) defender.cityIds = defender.cityIds.filter((id) => id !== city.id);
    // Hand it over.
    city.ownerId = attacker.id;
    attacker.cityIds.push(city.id);
    city.buildQueue = null;
    city.trainQueue = [];
    city.shipBuild = null;
    city.units = { ...army.units }; // survivors occupy the city
    city.lastUpdate = now;
    delete this.world.armies[army.id];

    this.report(attacker.id, `🏰 Conquered ${oldName}! It flies your banner now.`, now);
    if (defender) {
      this.report(defender.id, `🏰 ${oldName} has fallen to ${attacker.name}!`, now);
      if (defender.cityIds.length === 0) {
        this.report(defender.id, `☠️ Your last city is lost — found a new capital on the map to return to the war.`, now);
      }
    }
  }

  private sendHome(army: Army, fromLat: number, fromLng: number, now: number) {
    const home = this.world.cities[army.homeCityId];
    if (!home) {
      delete this.world.armies[army.id];
      return;
    }
    try {
      const { path, totalMs } = this.march(fromLat, fromLng, home.lat, home.lng, army.units);
      army.mission = 'return';
      army.targetType = 'city';
      army.targetId = home.id;
      army.path = path;
      army.departAt = now;
      army.arriveAt = now + totalMs;
    } catch {
      // Survivors stranded without ships etc. — the army disbands.
      delete this.world.armies[army.id];
    }
  }

  // ---- views ----

  // ---- city markets (rules v4) ----
  // Limit orders with escrow, price-time priority, maker pricing. Matching is
  // range-limited (MARKET_RANGE_KM) so scarcity is LOCAL; goods settle by real
  // caravan (raidable, needs ships across water), so arbitrage takes time and
  // risk. Fully deterministic — no rand() — so WAL replay reproduces markets.

  private indexOrder(o: MarketOrder) {
    let set = this.ordersByCity.get(o.cityId);
    if (!set) this.ordersByCity.set(o.cityId, (set = new Set()));
    set.add(o.id);
  }

  private unindexOrder(o: MarketOrder) {
    this.ordersByCity.get(o.cityId)?.delete(o.id);
  }

  /** Return an order's remaining escrow to its posting city. */
  private refundOrder(o: MarketOrder, now: number) {
    const city = this.world.cities[o.cityId];
    if (!city) return; // city fell — escrow was part of the spoils of history
    const goods = zeroRes();
    if (o.side === 'sell') goods[o.res] = o.qty;
    else goods.gold = o.qty * o.price;
    this.deposit(city, goods, now);
  }

  placeOrder(
    playerId: string,
    cityId: string,
    res: MarketRes,
    side: 'buy' | 'sell',
    qtyIn: number,
    priceIn: number,
    now: number,
  ): { orderId: string | null; filled: number } {
    const city = this.world.cities[cityId];
    if (!city || city.ownerId !== playerId) throw new Error('Post orders from a city you own.');
    if (res !== 'food' && res !== 'wood' && res !== 'stone') {
      throw new Error('Tradeable goods: food, wood, stone (gold is the currency).');
    }
    if (side !== 'buy' && side !== 'sell') throw new Error('Order side must be buy or sell.');
    const qty = Math.floor(Number(qtyIn));
    const price = Math.round(Number(priceIn) * 100) / 100;
    if (!Number.isFinite(qty) || qty < 1 || qty > 1_000_000) throw new Error('Quantity must be at least 1.');
    if (!Number.isFinite(price) || price < MARKET_MIN_PRICE || price > MARKET_MAX_PRICE) {
      throw new Error(`Price must be ${MARKET_MIN_PRICE}–${MARKET_MAX_PRICE} gold per unit.`);
    }
    let open = 0;
    for (const o of Object.values(this.world.orders)) if (o.ownerId === playerId) open++;
    if (open >= MARKET_MAX_OPEN_ORDERS) throw new Error(`You already have ${MARKET_MAX_OPEN_ORDERS} open orders.`);

    this.applyProduction(city, now);
    if (side === 'sell') {
      if (city.resources[res] < qty) throw new Error(`Not enough ${res} in ${city.name} to sell.`);
      city.resources[res] -= qty;
    } else {
      const cost = qty * price;
      if (city.resources.gold < cost) {
        throw new Error(`Need ${Math.ceil(cost)} gold in ${city.name} to back that bid.`);
      }
      city.resources.gold -= cost;
    }

    const order: MarketOrder = {
      id: this.newId('o'),
      cityId,
      ownerId: playerId,
      res,
      side,
      qty,
      price,
      placedAt: now,
      // Clamp like proposals: at silly game speeds an order must still live
      // long enough for a human (or a test) to interact with it.
      expiresAt: now + Math.max(hrs(MARKET_ORDER_TTL_H), 300_000),
    };
    const filled = this.matchOrder(order, city, now);
    if (order.qty > 0) {
      this.world.orders[order.id] = order;
      this.indexOrder(order);
      return { orderId: order.id, filled };
    }
    return { orderId: null, filled };
  }

  /** Cross the taker against resting orders. Maker's price wins (price
   * improvement goes to the taker). Returns total quantity filled. */
  private matchOrder(taker: MarketOrder, takerCity: City, now: number): number {
    const cands: MarketOrder[] = [];
    for (const o of Object.values(this.world.orders)) {
      if (o.res !== taker.res || o.side === taker.side || o.ownerId === taker.ownerId) continue;
      const crosses = taker.side === 'buy' ? o.price <= taker.price : o.price >= taker.price;
      if (!crosses) continue;
      const oc = this.world.cities[o.cityId];
      if (!oc) continue;
      if (haversineKm(takerCity.lat, takerCity.lng, oc.lat, oc.lng) > MARKET_RANGE_KM) continue;
      cands.push(o);
    }
    // Best price first, then oldest, then id — fully deterministic for replay.
    cands.sort(
      (a, b) =>
        (taker.side === 'buy' ? a.price - b.price : b.price - a.price) ||
        a.placedAt - b.placedAt ||
        (a.id < b.id ? -1 : 1),
    );

    let filled = 0;
    for (const maker of cands) {
      if (taker.qty <= 0) break;
      const makerCity = this.world.cities[maker.cityId]!;
      const fill = Math.min(taker.qty, maker.qty);
      const tradePrice = maker.price;
      const seller = taker.side === 'sell' ? taker : maker;
      const buyer = taker.side === 'sell' ? maker : taker;
      const sellerCity = taker.side === 'sell' ? takerCity : makerCity;
      const buyerCity = taker.side === 'sell' ? makerCity : takerCity;

      // Goods must physically travel; an unreachable pairing (sea route, no
      // ships) is skipped and the maker stays on the book.
      const cargo = zeroRes();
      cargo[taker.res] = fill;
      let caravan: Caravan;
      try {
        caravan = this.dispatchTransfer(seller.ownerId, sellerCity, buyerCity, cargo, undefined, undefined, now);
      } catch {
        continue;
      }
      caravan.kind = 'trade';

      // Gold settles instantly: seller is paid the trade price; the buyer
      // escrowed at their limit, so any price improvement is refunded.
      this.deposit(sellerCity, { ...zeroRes(), gold: fill * tradePrice }, now);
      const refund = fill * (buyer.price - tradePrice);
      if (refund > 0) this.deposit(buyerCity, { ...zeroRes(), gold: refund }, now);

      taker.qty -= fill;
      maker.qty -= fill;
      filled += fill;
      if (maker.qty <= 0) {
        delete this.world.orders[maker.id];
        this.unindexOrder(maker);
      }
      takerCity.lastPrice = { ...(takerCity.lastPrice ?? {}), [taker.res]: tradePrice };
      makerCity.lastPrice = { ...(makerCity.lastPrice ?? {}), [taker.res]: tradePrice };

      const buyerName = this.world.players[buyer.ownerId]?.name ?? '???';
      const sellerName = this.world.players[seller.ownerId]?.name ?? '???';
      this.report(seller.ownerId, `💰 Sold ${fill} ${taker.res} @ ${tradePrice}g to ${buyerName} (${buyerCity.name}).`, now);
      this.report(buyer.ownerId, `🛒 Bought ${fill} ${taker.res} @ ${tradePrice}g from ${sellerName} — caravan en route to ${buyerCity.name}.`, now);
      this.emit({
        t: now,
        kind: 'market_trade',
        a: buyer.ownerId,
        b: seller.ownerId,
        loc: [buyerCity.lat, buyerCity.lng],
        d: { res: taker.res, qty: fill, price: tradePrice, from: sellerCity.id, to: buyerCity.id },
      });
    }
    return filled;
  }

  cancelOrder(playerId: string, orderId: string, now: number) {
    const o = this.world.orders[orderId];
    if (!o || o.ownerId !== playerId) throw new Error('No such order.');
    delete this.world.orders[orderId];
    this.unindexOrder(o);
    this.refundOrder(o, now);
    this.report(playerId, `↩️ Order cancelled: ${o.side} ${o.qty} ${o.res} @ ${o.price}g (escrow refunded).`, now);
  }

  private expireOrders(now: number) {
    for (const o of Object.values(this.world.orders)) {
      if (o.expiresAt > now) continue;
      delete this.world.orders[o.id];
      this.unindexOrder(o);
      this.refundOrder(o, now);
      this.report(o.ownerId, `⌛ Market order expired: ${o.side} ${o.qty} ${o.res} @ ${o.price}g (refunded).`, now);
    }
  }

  /** Public price signal for a city's book: best bid/ask + last trade. */
  private marketQuotes(city: City): Partial<Record<MarketRes, MarketQuote>> | undefined {
    const ids = this.ordersByCity.get(city.id);
    if ((!ids || ids.size === 0) && !city.lastPrice) return undefined;
    const out: Partial<Record<MarketRes, MarketQuote>> = {};
    for (const res of ['food', 'wood', 'stone'] as MarketRes[]) {
      let bid: number | null = null;
      let ask: number | null = null;
      if (ids) {
        for (const id of ids) {
          const o = this.world.orders[id];
          if (!o || o.res !== res) continue;
          if (o.side === 'buy') bid = bid === null ? o.price : Math.max(bid, o.price);
          else ask = ask === null ? o.price : Math.min(ask, o.price);
        }
      }
      const last = city.lastPrice?.[res] ?? null;
      if (bid !== null || ask !== null || last !== null) out[res] = { bid, ask, last };
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** All open orders for one player (for their me-block). */
  ordersFor(playerId: string): OrderView[] {
    const out: OrderView[] = [];
    for (const o of Object.values(this.world.orders)) {
      if (o.ownerId !== playerId) continue;
      out.push({
        id: o.id,
        cityId: o.cityId,
        cityName: this.world.cities[o.cityId]?.name ?? '???',
        res: o.res,
        side: o.side,
        qty: o.qty,
        price: o.price,
        placedAt: o.placedAt,
        expiresAt: o.expiresAt,
      });
    }
    return out;
  }

  cityView(city: City): CityView {
    const owner = this.world.players[city.ownerId];
    const market = this.marketQuotes(city);
    return {
      id: city.id,
      name: city.name,
      ownerId: city.ownerId,
      ownerName: owner?.name ?? '???',
      lat: city.lat,
      lng: city.lng,
      size: city.buildings.townhall,
      ...((owner?.oathbreakerUntil ?? 0) > this.clock() ? { oathbreaker: true } : {}),
      ...(owner?.allianceId && this.world.alliances[owner.allianceId]
        ? { tag: this.world.alliances[owner.allianceId].tag }
        : {}),
      ...(market ? { market } : {}),
    };
  }

  /** Cost/time/eligibility for the next upgrade of every building. */
  /** Upgrade/unit catalogs are pure functions of BUILDING LEVELS (+coast):
   * cache the expensive skeleton per level-signature and refresh only the
   * per-call affordability booleans. At 2k players × up to 21 cities × every
   * pub, recomputing cost curves dominated me-block construction. */
  private catalogCache = new Map<string, { up: Record<BuildingId, UpgradeInfo>; units: Record<UnitId, UnitCostInfo> }>();

  private catalogFor(city: City, coastal: boolean) {
    const key = BUILDING_IDS.map((b) => city.buildings[b]).join(',') + (coastal ? '|C' : '');
    let cat = this.catalogCache.get(key);
    if (!cat) {
      cat = { up: this.upgradeInfos(city, coastal), units: this.unitCostInfos(city) };
      if (this.catalogCache.size > 4000) this.catalogCache.clear(); // bounded
      this.catalogCache.set(key, cat);
    }
    // Affordability is the only resource-dependent field — refresh into a copy.
    const upgrades = {} as Record<BuildingId, UpgradeInfo>;
    for (const b of BUILDING_IDS) {
      const u = cat.up[b];
      upgrades[b] = { ...u, affordable: RES_IDS.every((r) => city.resources[r] >= u.cost[r]) };
    }
    return { upgrades, unitCosts: cat.units };
  }

  private upgradeInfos(city: City, coastal: boolean): Record<BuildingId, UpgradeInfo> {
    const out = {} as Record<BuildingId, UpgradeInfo>;
    for (const b of BUILDING_IDS) {
      const current = city.buildings[b];
      const toLevel = current + 1;
      const cost = buildingCost(b, toLevel);
      let locked: string | null = null;
      if (toLevel > BUILDINGS[b].maxLevel) locked = 'Max level reached';
      else if (b !== 'townhall' && toLevel > city.buildings.townhall + 1) {
        locked = `Needs Town Hall level ${toLevel - 1}`;
      } else if (b === 'harbor' && !coastal) locked = 'Not on the coast';
      out[b] = {
        toLevel,
        cost,
        timeSec: Math.round(buildingTimeMs(b, toLevel) / 1000),
        affordable: RES_IDS.every((r) => city.resources[r] >= cost[r]),
        locked,
      };
    }
    return out;
  }

  private unitCostInfos(city: City): Record<UnitId, UnitCostInfo> {
    const out = {} as Record<UnitId, UnitCostInfo>;
    for (const u of UNIT_IDS) {
      const facility: BuildingId = u === 'galley' ? 'harbor' : 'barracks';
      out[u] = {
        cost: { ...UNITS[u].cost },
        facility,
        available: city.buildings[facility] >= 1,
      };
    }
    return out;
  }

  /** Gold currently held across all of a player's cities. */
  private empireGold(player: Player, now: number): number {
    let gold = 0;
    for (const id of player.cityIds) {
      const c = this.world.cities[id];
      if (!c) continue;
      this.applyProduction(c, now);
      gold += c.resources.gold;
    }
    return gold;
  }

  /** Cost/eligibility to settle another city (null before the capital exists). */
  newCityInfo(player: Player, now: number): NewCityInfo | null {
    if (player.cityIds.length === 0) return null;
    const cost = newCityCost(player.cityIds.length);
    const capital = this.world.cities[player.cityIds[0]];
    const goldHeld = Math.floor(this.empireGold(player, now));
    const allowed = citiesAllowed(goldHeld);
    const wealthOk = player.cityIds.length < allowed;
    let costOk = false;
    if (capital) {
      this.applyProduction(capital, now);
      costOk = RES_IDS.every((r) => capital.resources[r] >= cost[r]);
    }
    return {
      cost,
      affordable: costOk && wealthOk,
      atCap: player.cityIds.length >= MAX_CITIES,
      maxCities: MAX_CITIES,
      allowed,
      goldHeld,
      goldNeeded: wealthOk ? 0 : player.cityIds.length * GOLD_PER_CITY,
    };
  }

  myCityView(city: City, now: number): MyCityView {
    this.applyProduction(city, now);
    const coastal = nearWater(city.lat, city.lng);
    return {
      ...this.cityView(city),
      buildings: { ...city.buildings },
      resources: {
        food: Math.floor(city.resources.food),
        wood: Math.floor(city.resources.wood),
        stone: Math.floor(city.resources.stone),
        gold: Math.floor(city.resources.gold),
      },
      productionPerHour: this.productionPerHour(city),
      storageCap: storageCap(city.buildings.townhall),
      units: { ...city.units },
      buildQueue: city.buildQueue ? { ...city.buildQueue } : null,
      trainQueue: city.trainQueue.map((t) => ({ ...t })),
      coastal,
      ...this.catalogFor(city, coastal),
      merchantShips: city.merchantShips,
      shipBuild: city.shipBuild ? { ...city.shipBuild } : null,
      shipCapacity: SHIP_CAPACITY,
      shipCost: { ...SHIP_COST },
    };
  }

  nodeView(node: ResourceNode, now: number): NodeView {
    let outpost: NodeView['outpost'] = null;
    if (node.outpost) {
      this.applyOutpost(node, now);
      const city = this.world.cities[node.outpost.cityId];
      outpost = {
        ownerId: city?.ownerId ?? '',
        ownerName: city ? (this.world.players[city.ownerId]?.name ?? '???') : '???',
        cityId: node.outpost.cityId,
        cityName: city?.name ?? '???',
        readyAt: node.outpost.readyAt,
        stock: Math.floor(node.outpost.stock),
        roadLevel: node.outpost.roadLevel,
        roadBuild: node.outpost.roadBuild ? { ...node.outpost.roadBuild } : null,
      };
    }
    return {
      id: node.id,
      type: node.type,
      lat: node.lat,
      lng: node.lng,
      perHour: this.nodePerHour(node),
      outpost,
    };
  }

  armyView(army: Army, forPlayerId: string): ArmyView {
    const view: ArmyView = {
      id: army.id,
      ownerId: army.ownerId,
      ownerName: this.world.players[army.ownerId]?.name ?? '???',
      mission: army.mission,
      targetType: army.targetType,
      targetId: army.targetId,
      path: army.path,
      departAt: army.departAt,
      arriveAt: army.arriveAt,
    };
    if (army.ownerId === forPlayerId) {
      view.units = { ...army.units };
      const l = army.loot;
      view.lootTotal = Math.round(l.food + l.wood + l.stone + l.gold);
    }
    return view;
  }

  caravanView(caravan: Caravan, forPlayerId: string): CaravanView {
    const escortTotal = caravan.escort ? UNIT_IDS.reduce((s, u) => s + caravan.escort![u], 0) : 0;
    const view: CaravanView = {
      id: caravan.id,
      ownerId: caravan.ownerId,
      ownerName: this.world.players[caravan.ownerId]?.name ?? '???',
      kind: caravan.kind,
      nodeId: caravan.nodeId,
      path: caravan.path,
      departAt: caravan.departAt,
      arriveAt: caravan.arriveAt,
      cargoTotal: Math.round(
        caravan.cargo.food + caravan.cargo.wood + caravan.cargo.stone + caravan.cargo.gold,
      ),
      escortTotal,
    };
    if (caravan.ownerId === forPlayerId) {
      view.cargo = { ...caravan.cargo };
      if (caravan.escort) view.escort = { ...caravan.escort };
      if (caravan.ships) view.ships = caravan.ships;
    }
    return view;
  }

  supplyRouteViews(player: Player): SupplyRouteView[] {
    return this.supplyRouteViewsFrom(Object.values(this.world.supplyRoutes).filter((r) => r.ownerId === player.id));
  }

  private supplyRouteViewsFrom(routes: SupplyRoute[]): SupplyRouteView[] {
    const out: SupplyRouteView[] = [];
    for (const r of routes) {
      const a = this.world.cities[r.fromCityId];
      const b = this.world.cities[r.toCityId];
      if (!a || !b) continue;
      out.push({
        id: r.id,
        fromCityId: a.id,
        fromName: a.name,
        toCityId: b.id,
        toName: b.name,
        cargo: { ...r.cargo },
        inFlight: !!r.inFlight,
        kind: r.kind,
        until: r.until,
      });
    }
    return out;
  }

  roadViews(): RoadView[] {
    const roads: RoadView[] = [];
    for (const node of Object.values(this.world.nodes)) {
      const o = node.outpost;
      if (!o || o.roadLevel < 1) continue;
      const city = this.world.cities[o.cityId];
      if (!city) continue;
      roads.push({
        fromLat: city.lat,
        fromLng: city.lng,
        toLat: node.lat,
        toLng: node.lng,
        level: o.roadLevel,
        path: o.roadPath ? o.roadPath.map((p) => ({ ...p })) : undefined,
        water: o.roadPath ? segmentWaterFlags(o.roadPath) : undefined,
      });
    }
    for (const r of Object.values(this.world.cityRoads)) {
      if (r.level < 1) continue;
      const a = this.world.cities[r.aCityId];
      if (!a) continue;
      const end = r.path[r.path.length - 1];
      roads.push({
        fromLat: a.lat,
        fromLng: a.lng,
        toLat: end.lat,
        toLng: end.lng,
        level: r.level,
        city: true,
        id: r.id,
        ownerId: r.ownerId,
        ownerName: this.world.players[r.ownerId]?.name ?? '???',
        path: r.path.map((p) => ({ ...p })),
        water: segmentWaterFlags(r.path),
      });
    }
    return roads;
  }

  /** The player's city roads (incl. connectors), for the logistics management panel. */
  cityRoadViews(player: Player): CityRoadView[] {
    return this.cityRoadViewsFrom(Object.values(this.world.cityRoads).filter((r) => r.ownerId === player.id));
  }

  private cityRoadViewsFrom(roads: CityRoad[]): CityRoadView[] {
    const out: CityRoadView[] = [];
    for (const r of roads) {
      const a = this.world.cities[r.aCityId];
      if (!a) continue;
      const b = r.bCityId ? this.world.cities[r.bCityId] : undefined;
      out.push({
        id: r.id,
        aCityId: a.id,
        aName: a.name,
        bCityId: b?.id ?? null,
        bName: b?.name ?? '🔗 network',
        level: r.level,
        building: r.roadBuild ? { ...r.roadBuild } : null,
        distanceKm: Math.round(pathLengthKm(r.path)),
      });
    }
    return out;
  }

  /**
   * Private state ("me") for MANY players in O(world entities), not
   * O(players x entities): supply routes, city roads, diplomacy pairs and
   * proposals are each grouped in a single pass, then per-player blocks are
   * assembled from the groups. This is the publication hot path.
   */
  meBlocksFor(playerIds: string[], now: number): Map<string, MeBlockShape> {
    const wanted = new Set(playerIds);
    const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
      const arr = m.get(k);
      if (arr) arr.push(v);
      else m.set(k, [v]);
    };
    const routesBy = new Map<string, SupplyRoute[]>();
    for (const r of Object.values(this.world.supplyRoutes)) {
      if (wanted.has(r.ownerId)) push(routesBy, r.ownerId, r);
    }
    const roadsBy = new Map<string, CityRoad[]>();
    for (const r of Object.values(this.world.cityRoads)) {
      if (wanted.has(r.ownerId)) push(roadsBy, r.ownerId, r);
    }
    const relsBy = new Map<string, PairRelation[]>();
    for (const rel of Object.values(this.world.diplo)) {
      const [a, b] = rel.key.split('|');
      if (wanted.has(a)) push(relsBy, a, rel);
      if (wanted.has(b)) push(relsBy, b, rel);
    }
    const inBy = new Map<string, DiploProposal[]>();
    const outBy = new Map<string, DiploProposal[]>();
    for (const p of Object.values(this.world.proposals)) {
      if (wanted.has(p.toId)) push(inBy, p.toId, p);
      if (wanted.has(p.fromId)) push(outBy, p.fromId, p);
    }
    const ordersBy = new Map<string, OrderView[]>();
    for (const o of Object.values(this.world.orders)) {
      if (!wanted.has(o.ownerId)) continue;
      push(ordersBy, o.ownerId, {
        id: o.id,
        cityId: o.cityId,
        cityName: this.world.cities[o.cityId]?.name ?? '???',
        res: o.res,
        side: o.side,
        qty: o.qty,
        price: o.price,
        placedAt: o.placedAt,
        expiresAt: o.expiresAt,
      });
    }

    const out = new Map<string, MeBlockShape>();
    for (const pid of wanted) {
      const player = this.world.players[pid];
      const cityIds = player?.cityIds ?? [];
      out.set(pid, {
        playerId: pid,
        name: player?.name ?? '???',
        cities: cityIds
          .map((id) => this.world.cities[id])
          .filter((c) => c)
          .map((c) => this.myCityView(c, now)),
        capitalId: cityIds[0] ?? null,
        newCity: player ? this.newCityInfo(player, now) : null,
        cityRoads: this.cityRoadViewsFrom(roadsBy.get(pid) ?? []),
        supplyRoutes: this.supplyRouteViewsFrom(routesBy.get(pid) ?? []),
        diplo: player
          ? this.diploViewFrom(player, now, relsBy.get(pid) ?? [], inBy.get(pid) ?? [], outBy.get(pid) ?? [])
          : { relations: [], incoming: [], outgoing: [], oathbreakerUntil: 0 },
        alliance: player ? this.allianceView(player) : null,
        chat: this.chatFor(player),
        orders: ordersBy.get(pid) ?? [],
        reports: player ? [...player.reports].reverse() : [],
      });
    }
    return out;
  }
}

/** Shape of a state push's `me` block (mirrors StateMsg['me']). */
export interface MeBlockShape {
  playerId: string;
  name: string;
  cities: MyCityView[];
  capitalId: string | null;
  newCity: NewCityInfo | null;
  cityRoads: CityRoadView[];
  supplyRoutes: SupplyRouteView[];
  diplo: DiploView;
  alliance: AllianceView | null;
  chat: ChatMsgView[];
  orders: OrderView[];
  reports: Report[];
}
