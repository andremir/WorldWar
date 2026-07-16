// Shared protocol types between server and client.

export interface Resources {
  food: number;
  wood: number;
  stone: number;
  gold: number;
}

export type ResourceId = keyof Resources;

export type BuildingId =
  | 'townhall'
  | 'farm'
  | 'lumbermill'
  | 'quarry'
  | 'goldmine'
  | 'barracks'
  | 'harbor'
  | 'wall';

export type UnitId = 'militia' | 'knight' | 'catapult' | 'galley';

export type NodeType = 'forest' | 'stone' | 'gold' | 'fertile' | 'fish';

export interface BuildingDef {
  name: string;
  desc: string;
  baseCost: Resources;
  /** Real-time seconds at level 1 (before game speed). */
  baseTimeSec: number;
  maxLevel: number;
}

export interface UnitDef {
  name: string;
  attack: number;
  defense: number;
  /** km/h on land, before game speed. */
  speedKmh: number;
  /** km/h at sea, before game speed (only meaningful for ships). */
  waterSpeedKmh: number;
  /** Loot carry capacity. */
  carry: number;
  cost: Resources;
  baseTimeSec: number;
}

/** A point along a movement path; t is ms offset from departAt. */
export interface PathPoint {
  lat: number;
  lng: number;
  t: number;
}

// ---- Views sent to clients ----

/** Tradeable resources — gold is the currency, so it has no book. */
export type MarketRes = 'food' | 'wood' | 'stone';
export const MARKET_RES: MarketRes[] = ['food', 'wood', 'stone'];

/** A city book's public price signal: best bid/ask on its book + last trade. */
export interface MarketQuote {
  bid: number | null;
  ask: number | null;
  last: number | null;
}

export interface OrderView {
  id: string;
  cityId: string;
  cityName: string;
  res: MarketRes;
  side: 'buy' | 'sell';
  /** Remaining (unfilled) quantity. */
  qty: number;
  price: number;
  placedAt: number;
  expiresAt: number;
}

export interface CityView {
  id: string;
  name: string;
  ownerId: string;
  ownerName: string;
  lat: number;
  lng: number;
  /** Town hall level, shown as city size. */
  size: number;
  /** Owner recently broke a truce — publicly visible mark. */
  oathbreaker?: boolean;
  /** Owner's alliance tag. */
  tag?: string;
  /** Local market quotes, present when this city's book has orders or trades. */
  market?: Partial<Record<MarketRes, MarketQuote>>;
}

export interface UpgradeInfo {
  /** Level this building would become on the next upgrade. */
  toLevel: number;
  cost: Resources;
  /** Real-time seconds the upgrade takes (after game speed). */
  timeSec: number;
  /** True if the city currently has the resources. */
  affordable: boolean;
  /** Reason it can't be started right now (max level, town-hall req, no sea…), or null. */
  locked: string | null;
}

export interface UnitCostInfo {
  cost: Resources;
  /** Facility ('barracks' | 'harbor') that must exist to train it. */
  facility: BuildingId;
  available: boolean;
}

export interface MyCityView extends CityView {
  buildings: Record<BuildingId, number>;
  resources: Resources;
  /** Per-hour production after game speed, for client-side interpolation. */
  productionPerHour: Resources;
  storageCap: number;
  units: Record<UnitId, number>;
  buildQueue: { building: BuildingId; toLevel: number; finishAt: number } | null;
  trainQueue: { unit: UnitId; count: number; finishAt: number }[];
  coastal: boolean;
  /** Merchant Ships available to carry cargo across sea roads. */
  merchantShips: number;
  shipBuild: { count: number; finishAt: number } | null;
  /** Goods one ship carries; cost to build one. */
  shipCapacity: number;
  shipCost: Resources;
  /** Next-upgrade cost/time/eligibility per building, computed server-side. */
  upgrades: Record<BuildingId, UpgradeInfo>;
  /** Per-unit training cost (multiply by count client-side). */
  unitCosts: Record<UnitId, UnitCostInfo>;
}

export interface NodeView {
  id: string;
  type: NodeType;
  lat: number;
  lng: number;
  /** Production per hour once claimed (after game speed). */
  perHour: number;
  outpost: {
    ownerId: string;
    ownerName: string;
    cityId: string;
    cityName: string;
    /** Still under construction if > now. */
    readyAt: number;
    stock: number;
    roadLevel: number;
    roadBuild: { level: number; finishAt: number } | null;
  } | null;
}

export interface ArmyView {
  id: string;
  ownerId: string;
  ownerName: string;
  mission: 'attack' | 'return';
  targetType: 'city' | 'outpost' | 'caravan' | 'road';
  targetId: string;
  path: PathPoint[];
  departAt: number;
  arriveAt: number;
  /** Only present on your own armies. */
  units?: Record<UnitId, number>;
  /** Loot the army carries home — owner only (net-worth accounting). */
  lootTotal?: number;
}

export interface CaravanView {
  id: string;
  ownerId: string;
  ownerName: string;
  kind: 'harvest' | 'transfer' | 'tribute' | 'trade';
  nodeId?: string;
  path: PathPoint[];
  departAt: number;
  arriveAt: number;
  /** Total goods carried — visible to everyone (worth raiding!). */
  cargoTotal: number;
  /** Total escorting troops — visible to everyone (a guarded caravan is risky to raid). */
  escortTotal: number;
  /** Exact cargo, owner only. */
  cargo?: Resources;
  /** Exact escort composition, owner only. */
  escort?: Record<UnitId, number>;
  /** Merchant ships carrying this cargo — owner only (net-worth accounting). */
  ships?: number;
}

/** A standing supply route that auto-ships resources between two of your cities. */
export interface SupplyRouteView {
  id: string;
  fromCityId: string;
  fromName: string;
  toCityId: string;
  toName: string;
  cargo: Resources;
  /** True while a shipment from this route is currently in transit. */
  inFlight: boolean;
  /** 'tribute' when this route pays another empire (from an accepted demand). */
  kind: 'transfer' | 'tribute';
  /** When a tribute obligation ends (0 = open-ended). */
  until: number;
}

// ---- social layer ----

export interface ChatMsgView {
  at: number;
  fromId: string;
  fromName: string;
  scope: 'global' | 'alliance';
  text: string;
}

export interface AllianceView {
  id: string;
  name: string;
  tag: string;
  leaderId: string;
  members: { id: string; name: string; cities: number }[];
}

export interface LeaderboardRow {
  rank: number;
  playerId: string;
  name: string;
  tag: string | null;
  cities: number;
  outposts: number;
  score: number;
}

export interface LeaderboardMsg {
  type: 'leaderboard';
  rows: LeaderboardRow[];
  you: LeaderboardRow | null;
  alliances: { id: string; name: string; tag: string; members: number }[];
}

// ---- diplomacy ----

export type DiploKind = 'truce' | 'peace' | 'tribute';

export interface ProposalView {
  id: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  kind: DiploKind;
  /** Tribute demand: goods per shipment. */
  cargo: Resources | null;
  /** Truce/tribute length in game-hours (peace is permanent). */
  durationHrs: number;
  expiresAt: number;
}

export interface RelationView {
  playerId: string;
  playerName: string;
  /** Truce active until this server time (a very large value = permanent peace). */
  truceUntil: number;
  tribute: { payerId: string; cargoTotal: number; until: number } | null;
}

export interface DiploView {
  relations: RelationView[];
  incoming: ProposalView[];
  outgoing: ProposalView[];
  /** Set while YOU are publicly marked an oathbreaker. */
  oathbreakerUntil: number;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export interface RoadView {
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  level: number;
  /** true for a player-built city↔city road (vs. an outpost supply road). */
  city?: boolean;
  /** Present for city roads — lets others target them to raze. */
  id?: string;
  ownerId?: string;
  ownerName?: string;
  /** The road's actual route (player-drawn waypoints incl. both endpoints); draw this instead of a straight line. */
  path?: LatLng[];
  /** Per-segment water flag (length = path.length - 1); true legs are sea lanes. */
  water?: boolean[];
}

/** A player-built road between two of your cities, for the management UI. */
export interface CityRoadView {
  id: string;
  aCityId: string;
  aName: string;
  /** null for a connector road that ends at a junction on the network. */
  bCityId: string | null;
  bName: string;
  level: number;
  building: { level: number; finishAt: number } | null;
  distanceKm: number;
}

export interface Report {
  at: number;
  text: string;
}

export interface NewCityInfo {
  cost: Resources;
  /** True when the capital holds the cost AND wealth allows another city. */
  affordable: boolean;
  /** True once you've hit the hard city limit. */
  atCap: boolean;
  maxCities: number;
  /** Cities your current treasury supports (min 1, capped at maxCities). */
  allowed: number;
  /** Gold currently held across the whole empire. */
  goldHeld: number;
  /** Gold the empire must hold to unlock the NEXT city slot (0 = unlocked). */
  goldNeeded: number;
}

export interface StateMsg {
  type: 'state';
  now: number;
  me: {
    playerId: string;
    name: string;
    /** All cities you own; the capital is first. Empty until you found one. */
    cities: MyCityView[];
    capitalId: string | null;
    /** Cost/eligibility to settle another city, or null before you have a capital. */
    newCity: NewCityInfo | null;
    /** Roads you've built between your cities (interconnections). */
    cityRoads: CityRoadView[];
    /** Standing supply routes that auto-ship between your cities. */
    supplyRoutes: SupplyRouteView[];
    /** Truces, tribute obligations, and pending proposals. */
    diplo: DiploView;
    /** Your alliance, or null. */
    alliance: AllianceView | null;
    /** Recent chat visible to you (global + your alliance). */
    chat: ChatMsgView[];
    /** Your open market orders across all your cities. */
    orders: OrderView[];
    reports: Report[];
  };
  world: {
    cities: CityView[];
    nodes: NodeView[];
    armies: ArmyView[];
    caravans: CaravanView[];
    roads: RoadView[];
    playerCount: number;
  };
}

/**
 * Incremental world update (Option A+ 2b): only entities whose content changed
 * since this session's last push, plus ids that left the view/world. `me` is
 * always included (bounded by the player's own assets). Roads change rarely and
 * are sent whole (`roads` present) or omitted (unchanged).
 */
export interface DeltaMsg {
  type: 'delta';
  now: number;
  me: StateMsg['me'];
  playerCount: number;
  upsert: {
    cities?: CityView[];
    nodes?: NodeView[];
    armies?: ArmyView[];
    caravans?: CaravanView[];
  };
  remove: {
    cities?: string[];
    nodes?: string[];
    armies?: string[];
    caravans?: string[];
  };
  roads?: RoadView[];
}

/** One player's row in the admin usage report. */
export interface AdminPlayerRow {
  id: string;
  name: string;
  email: string | null;
  createdAt: number;
  cities: number;
  logins: number;
  lastLoginAt: number | null;
  lastSeenAt: number | null;
  /** Total time connected across ended sessions, ms (excludes the live session). */
  totalOnlineMs: number;
  online: boolean;
  /** Duration of the current session if online, else 0. */
  currentSessionMs: number;
  /** Most recent ended sessions, newest last. */
  sessions: { at: number; durMs: number }[];
}

/** Usage stats for admins (accounts listed in the server's ADMIN_EMAILS). */
export interface AdminStatsMsg {
  type: 'adminStats';
  now: number;
  totals: {
    players: number;
    online: number;
    cities: number;
    outposts: number;
    armies: number;
    caravans: number;
    roads: number;
  };
  players: AdminPlayerRow[];
}

export type ServerMsg =
  | { type: 'welcome'; playerId: string; name: string; email: string | null; isAdmin?: boolean }
  // Correlated result for an action that carried an `aid`: exactly one ack per
  // action, sent only after the action is APPLIED AND DURABLE (WAL-committed).
  | { type: 'ack'; aid: string; ok: boolean; error?: string }
  | LeaderboardMsg
  | AdminStatsMsg
  // Firebase token verified, but this account has no empire yet — client should
  // prompt for a name and re-send `auth` with it.
  | { type: 'needName' }
  | { type: 'error'; message: string }
  | StateMsg
  | DeltaMsg;

export type ClientMsg = ClientMsgBody & {
  /** Optional action id: when present, the server answers with exactly one
   * correlated `ack` after the action is applied and durably journaled. */
  aid?: string;
};

type ClientMsgBody =
  // A Firebase ID token identifies the player. `name` is only used the first
  // time an account is seen, to christen its empire.
  | { type: 'auth'; idToken: string; name?: string }
  // Viewport subscription: the server only sends world entities inside this box
  // (plus everything you own). Send whenever the map view changes.
  | { type: 'view'; minLat: number; minLng: number; maxLat: number; maxLng: number }
  // Request the usage report; the server answers admins with `adminStats`.
  | { type: 'adminStats' }
  | { type: 'found'; lat: number; lng: number; cityName: string }
  // Actions target a specific city you own (cityId).
  | { type: 'upgrade'; cityId: string; building: BuildingId }
  | { type: 'train'; cityId: string; unit: UnitId; count: number }
  // Build Merchant Ships at a Harbor to carry cargo across sea roads.
  | { type: 'buildShips'; cityId: string; count: number }
  | { type: 'outpost'; cityId: string; nodeId: string }
  // Build/upgrade an outpost's supply road. Optional `path` routes it via chosen waypoints.
  | { type: 'road'; nodeId: string; path?: LatLng[] }
  // Ship resources from one of your cities to any city (own → transfer, other → tribute).
  // Optional escort troops travel with the shipment and fight off raiders.
  | {
      type: 'ship';
      fromCityId: string;
      toCityId: string;
      cargo: Partial<Resources>;
      escort?: Partial<Record<UnitId, number>>;
    }
  // Build/upgrade a road between two of your cities to speed shipments.
  // Optional `path` (waypoints incl. both city endpoints) routes the road; only used on first build.
  | { type: 'cityRoad'; aCityId: string; bCityId: string; path?: LatLng[] }
  // Cheap on-ramp: a short road from your city ending at a junction on an existing road.
  | { type: 'roadConnect'; fromCityId: string; path: LatLng[] }
  // Upgrade any of your city roads (incl. connectors) by id.
  | { type: 'roadUpgrade'; roadId: string }
  // Standing supply route: auto-ships `cargo` between your cities whenever the source has it.
  | { type: 'routeCreate'; fromCityId: string; toCityId: string; cargo: Partial<Resources> }
  | { type: 'routeCancel'; routeId: string }
  // Market: post a limit order on your city's local book. Selling escrows the
  // goods; buying escrows the gold. Matches settle gold instantly and ship
  // goods by real (raidable) caravan from seller city to buyer city.
  | { type: 'marketOrder'; cityId: string; res: MarketRes; side: 'buy' | 'sell'; qty: number; price: number }
  | { type: 'marketCancel'; orderId: string }
  // Diplomacy: demand tribute (cargo per shipment, for durationHrs), offer a
  // truce (durationHrs), or offer permanent peace. The target gets a proposal.
  | { type: 'diplo'; toPlayerId: string; kind: DiploKind; cargo?: Partial<Resources>; durationHrs?: number }
  | { type: 'diploRespond'; proposalId: string; accept: boolean }
  // Social layer: chat (global or alliance scope), alliances, leaderboard.
  | { type: 'chat'; text: string; scope?: 'global' | 'alliance' }
  | { type: 'allianceCreate'; name: string; tag: string }
  | { type: 'allianceJoin'; allianceId: string }
  | { type: 'allianceLeave' }
  | { type: 'leaderboard' }
  | {
      type: 'attack';
      cityId: string;
      targetType: 'city' | 'outpost' | 'caravan' | 'road';
      targetId: string;
      units: Partial<Record<UnitId, number>>;
      /** For city attacks: raid (loot), sack (demolish), or conquer (take it). Default raid. */
      intent?: 'raid' | 'sack' | 'conquer';
    };
