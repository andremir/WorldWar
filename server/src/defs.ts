import type {
  BuildingDef,
  BuildingId,
  NodeType,
  PathPoint,
  ResourceId,
  Resources,
  UnitDef,
  UnitId,
} from '../../shared/types.ts';

/**
 * Global speed multiplier: durations are divided by it, production multiplied.
 * 60 means one real minute = one game hour, tuned so a prototype session
 * feels alive within minutes.
 */
export const GAME_SPEED = Number(process.env.GAME_SPEED ?? 60);

export const TICK_MS = 1000;
export const BROADCAST_MS = 2000;
export const SAVE_MS = 30_000;

/** Minimum distance between two cities, in km. */
export const MIN_CITY_DISTANCE_KM = 15;

/**
 * Bump on ANY change to game rules/balance so research runs are comparable:
 * two results with different RULES_VERSION must never be pooled.
 */
export const RULES_VERSION = 4;

// ---- city markets (rules v4) ----
/** Orders match only between cities within this straight-line range — local
 * scarcity means local prices; arbitrage requires physically moving goods. */
export const MARKET_RANGE_KM = 800;
/** Unfilled orders expire after this many game-hours (escrow refunded). */
export const MARKET_ORDER_TTL_H = 24;
/** Per-player cap on open orders (spam guard). */
export const MARKET_MAX_OPEN_ORDERS = 12;
/** Price bounds per unit of any resource, in gold. */
export const MARKET_MIN_PRICE = 0.01;
export const MARKET_MAX_PRICE = 100;

/** Max cities one player may hold: a capital plus up to 20 colonies. */
export const MAX_CITIES = 21;

/** Every this much gold HELD across the empire unlocks one more city slot. */
export const GOLD_PER_CITY = 400;

/** Wealth-gated city allowance: more money → more cities (hard cap applies). */
export function citiesAllowed(goldHeld: number): number {
  return Math.min(MAX_CITIES, 1 + Math.floor(goldHeld / GOLD_PER_CITY));
}

/** Max standing supply routes a player may run at once. */
export const MAX_SUPPLY_ROUTES = 6;

/** Cost to settle another city, paid from your capital. `existing` = cities you already own. */
export function newCityCost(existing: number): Resources {
  // 2nd city (existing=1) → base; ×1.35 per additional city keeps colony #20
  // reachable from a high-level Town Hall's storage instead of impossible.
  const m = Math.pow(1.35, existing - 1);
  return {
    food: Math.round(600 * m),
    wood: Math.round(800 * m),
    stone: Math.round(600 * m),
    gold: Math.round(300 * m),
  };
}

export const COST_GROWTH = 1.55;
export const TIME_GROWTH = 1.5;

// ---- merchant shipping ----

/** Goods one Merchant Ship carries across a sea road. */
export const SHIP_CAPACITY = 300;
export const SHIP_COST: Resources = { food: 40, wood: 220, stone: 0, gold: 70 };

/** Ships you need to carry `goods` across water. */
export function shipsNeeded(goods: number): number {
  return Math.max(1, Math.ceil(goods / SHIP_CAPACITY));
}

export function shipTimeMs(count: number, harborLevel: number): number {
  const speedup = 1 + 0.1 * Math.max(0, harborLevel - 1);
  const sec = (700 * count) / speedup / GAME_SPEED;
  return Math.max(1000, Math.round(sec * 1000));
}

export const BUILDINGS: Record<BuildingId, BuildingDef> = {
  townhall: {
    name: 'Town Hall',
    desc: 'Heart of your city. Raises storage and unlocks higher building levels.',
    baseCost: { food: 150, wood: 250, stone: 300, gold: 120 },
    baseTimeSec: 1800,
    maxLevel: 20,
  },
  farm: {
    name: 'Farm',
    desc: 'Produces food.',
    baseCost: { food: 40, wood: 120, stone: 60, gold: 10 },
    baseTimeSec: 900,
    maxLevel: 20,
  },
  lumbermill: {
    name: 'Lumber Mill',
    desc: 'Produces wood.',
    baseCost: { food: 80, wood: 60, stone: 80, gold: 10 },
    baseTimeSec: 900,
    maxLevel: 20,
  },
  quarry: {
    name: 'Quarry',
    desc: 'Produces stone.',
    baseCost: { food: 90, wood: 120, stone: 40, gold: 15 },
    baseTimeSec: 900,
    maxLevel: 20,
  },
  goldmine: {
    name: 'Gold Mine',
    desc: 'Produces gold.',
    baseCost: { food: 100, wood: 140, stone: 120, gold: 0 },
    baseTimeSec: 1100,
    maxLevel: 20,
  },
  barracks: {
    name: 'Barracks',
    desc: 'Trains land units. Each level speeds up training by 10%.',
    baseCost: { food: 120, wood: 200, stone: 160, gold: 80 },
    baseTimeSec: 1500,
    maxLevel: 20,
  },
  harbor: {
    name: 'Harbor',
    desc: 'Builds War Galleys to carry your armies across the sea. Coastal cities only.',
    baseCost: { food: 200, wood: 500, stone: 300, gold: 150 },
    baseTimeSec: 2400,
    maxLevel: 10,
  },
  wall: {
    name: 'Wall',
    desc: 'Each level adds 10% to your city defense.',
    baseCost: { food: 30, wood: 120, stone: 300, gold: 40 },
    baseTimeSec: 1600,
    maxLevel: 20,
  },
};

export const UNITS: Record<UnitId, UnitDef> = {
  militia: {
    name: 'Militia',
    attack: 10,
    defense: 12,
    speedKmh: 60,
    waterSpeedKmh: 0,
    carry: 90,
    cost: { food: 45, wood: 20, stone: 0, gold: 5 },
    baseTimeSec: 300,
  },
  knight: {
    name: 'Knight',
    attack: 45,
    defense: 25,
    speedKmh: 120,
    waterSpeedKmh: 0,
    carry: 150,
    cost: { food: 110, wood: 35, stone: 0, gold: 60 },
    baseTimeSec: 720,
  },
  catapult: {
    name: 'Catapult',
    attack: 90,
    defense: 8,
    speedKmh: 30,
    waterSpeedKmh: 0,
    carry: 0,
    cost: { food: 80, wood: 320, stone: 150, gold: 60 },
    baseTimeSec: 1500,
  },
  galley: {
    name: 'War Galley',
    attack: 55,
    defense: 40,
    speedKmh: 20, // hauled overland — painful, stick to the sea
    waterSpeedKmh: 100,
    carry: 250,
    cost: { food: 120, wood: 450, stone: 0, gold: 150 },
    baseTimeSec: 1800,
  },
};

/** Land units one galley can ferry across water. */
export const GALLEY_CAPACITY = 10;

// ---- resource nodes / outposts / caravans / roads ----

export const NODE_DEFS: Record<NodeType, { name: string; resource: ResourceId; basePerHour: number }> = {
  forest: { name: 'Old Forest', resource: 'wood', basePerHour: 260 },
  stone: { name: 'Stone Ridge', resource: 'stone', basePerHour: 210 },
  gold: { name: 'Gold Vein', resource: 'gold', basePerHour: 150 },
  fertile: { name: 'Fertile Plains', resource: 'food', basePerHour: 280 },
  fish: { name: 'Fishing Grounds', resource: 'food', basePerHour: 370 },
};

export const OUTPOST_COST: Resources = { food: 100, wood: 250, stone: 150, gold: 50 };
export const OUTPOST_BUILD_SEC = 900;
/** Max distance from your city at which you can claim a node. */
export const MAX_OUTPOST_RANGE_KM = 600;
export const OUTPOST_STOCK_CAP = 800;
/** A caravan departs when outpost stock reaches this. */
export const CARAVAN_DISPATCH_AT = 300;
export const CARAVAN_LAND_KMH = 45;
export const CARAVAN_WATER_KMH = 65;

/** Nodes spawned around each newly founded city. */
export const NODES_PER_CITY = 8;
export const NODE_MIN_KM = 60;
export const NODE_MAX_KM = 380;
export const MIN_NODE_SPACING_KM = 25;

export const ROAD_MAX_LEVEL = 2;
/** Caravan/army speed multiplier on a road of the given level. */
export function roadSpeedFactor(level: number): number {
  return 1 + 0.4 * level;
}

export function roadCost(distKm: number, toLevel: number): Resources {
  const m = toLevel; // level 2 costs double per km
  return {
    food: 0,
    wood: Math.round(distKm * 2 * m),
    stone: Math.round(distKm * 3 * m),
    gold: Math.round(distKm * 0.5 * m),
  };
}

export function roadTimeMs(distKm: number, toLevel: number): number {
  const sec = (distKm * 30 * toLevel) / GAME_SPEED;
  return Math.max(3000, Math.round(sec * 1000));
}

// ---- formulas ----

/** Per-hour production before game speed, by building level. */
export function baseProductionPerHour(buildings: Record<BuildingId, number>): Resources {
  return {
    food: 30 + 90 * buildings.farm,
    wood: 30 + 90 * buildings.lumbermill,
    stone: 20 + 70 * buildings.quarry,
    gold: 10 + 50 * buildings.goldmine,
  };
}

export function storageCap(townhallLevel: number): number {
  return Math.round(2000 * Math.pow(1.35, townhallLevel - 1));
}

export function buildingCost(id: BuildingId, toLevel: number): Resources {
  const base = BUILDINGS[id].baseCost;
  const mult = Math.pow(COST_GROWTH, toLevel - 1);
  return {
    food: Math.round(base.food * mult),
    wood: Math.round(base.wood * mult),
    stone: Math.round(base.stone * mult),
    gold: Math.round(base.gold * mult),
  };
}

export function buildingTimeMs(id: BuildingId, toLevel: number): number {
  const sec = (BUILDINGS[id].baseTimeSec * Math.pow(TIME_GROWTH, toLevel - 1)) / GAME_SPEED;
  return Math.max(1000, Math.round(sec * 1000));
}

export function trainTimeMs(id: UnitId, count: number, facilityLevel: number): number {
  const speedup = 1 + 0.1 * Math.max(0, facilityLevel - 1);
  const sec = (UNITS[id].baseTimeSec * count) / speedup / GAME_SPEED;
  return Math.max(1000, Math.round(sec * 1000));
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Turn raw path waypoints into timed PathPoints given land/water speeds
 * (km/h before game speed). Returns the timed path and total duration.
 */
export function timePath(
  waypoints: { lat: number; lng: number; water: boolean }[],
  landKmh: number,
  waterKmh: number,
  speedFactor = 1,
): { path: PathPoint[]; totalMs: number; distKm: number } {
  const path: PathPoint[] = [{ lat: waypoints[0].lat, lng: waypoints[0].lng, t: 0 }];
  let tMs = 0;
  let distKm = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const a = waypoints[i - 1];
    const b = waypoints[i];
    const km = haversineKm(a.lat, a.lng, b.lat, b.lng);
    distKm += km;
    const kmh = (b.water || a.water ? waterKmh : landKmh) * speedFactor * GAME_SPEED;
    tMs += (km / Math.max(1, kmh)) * 3_600_000;
    path.push({ lat: b.lat, lng: b.lng, t: Math.round(tMs) });
  }
  const totalMs = Math.max(3000, Math.round(tMs));
  // Rescale point times if the minimum floor kicked in.
  if (totalMs !== Math.round(tMs) && tMs > 0) {
    for (const p of path) p.t = Math.round((p.t / tMs) * totalMs);
  }
  return { path, totalMs, distKm };
}
