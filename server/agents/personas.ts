/**
 * Rule-based player personas (Tier 2). Each is a policy function: given the
 * current observation, return the next action (or null to idle). No LLM —
 * cheap enough to run thousands, realistic enough to exercise every system:
 * outposts, roads, trade, war, and diplomacy.
 */
import type { BuildingId, ClientMsg } from '../../shared/types.ts';
import type { Observation } from './client.ts';

export type Rng = () => number;
export type Memory = Record<string, unknown>;
export type Persona = (obs: Observation, rng: Rng, mem: Memory) => ClientMsg | null;

/** Land-heavy boxes to found cities in (server rejects water — agents retry). */
const REGIONS: [number, number, number, number][] = [
  [40, -5, 43, 2], // Iberia
  [46, 0, 49, 5], // France
  [48, 8, 52, 14], // Germany
  [50, 16, 53, 23], // Poland
  [44, 24, 47, 28], // Romania
  [39, 28, 41, 35], // Anatolia
  [48, 30, 52, 36], // Ukraine
  [42, 12, 44, 15], // Italy
  [35, -5, 34, -6], // Morocco (small)
  [30, 31, 30.5, 31.5], // Nile
];

const km = (aLat: number, aLng: number, bLat: number, bLng: number) => {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};

const pick = <T>(rng: Rng, a: T[]): T => a[Math.floor(rng() * a.length)];

/** Found a capital somewhere plausible (retried until the server accepts). */
function foundSomewhere(obs: Observation, rng: Rng, name: string): ClientMsg {
  const [minLat, minLng, maxLat, maxLng] = pick(rng, REGIONS);
  return {
    type: 'found',
    lat: minLat + rng() * (maxLat - minLat),
    lng: minLng + rng() * (maxLng - minLng),
    cityName: name,
  };
}

/** Cheapest affordable, unlocked upgrade among the given buildings. */
function bestUpgrade(obs: Observation, buildings: BuildingId[]): ClientMsg | null {
  for (const city of obs.me.cities) {
    for (const b of buildings) {
      const u = city.upgrades[b];
      if (u && !u.locked && u.affordable && !city.buildQueue) {
        return { type: 'upgrade', cityId: city.id, building: b };
      }
    }
  }
  return null;
}

/** Claim the nearest free node within outpost range of any of my cities. */
function claimNode(obs: Observation): ClientMsg | null {
  for (const city of obs.me.cities) {
    const free = obs.world.nodes
      .filter((n) => !n.outpost && km(city.lat, city.lng, n.lat, n.lng) < 550)
      .sort((a, b) => km(city.lat, city.lng, a.lat, a.lng) - km(city.lat, city.lng, b.lat, b.lng));
    if (free.length) return { type: 'outpost', cityId: city.id, nodeId: free[0].id };
  }
  return null;
}

/** Respond to diplomatic proposals per personality. */
function respondProposals(
  obs: Observation,
  accepts: (p: Observation['me']['diplo']['incoming'][number]) => boolean,
): ClientMsg | null {
  const p = obs.me.diplo.incoming[0];
  if (!p) return null;
  return { type: 'diploRespond', proposalId: p.id, accept: accepts(p) };
}

const cargoTotal = (c: { food: number; wood: number; stone: number; gold: number } | null) =>
  c ? c.food + c.wood + c.stone + c.gold : 0;

/** 🌾 Farmer: economy first — upgrades, outposts, roads. Accepts any peace. */
/** 📈 Market instincts shared by economic personas: sell what overflows the
 * warehouse, bid for what's running out — priced off the local last-trade
 * signal when one exists, else a rough build-cost anchor. One open order per
 * resource keeps the books tidy. */
const PRICE_ANCHOR: Record<'food' | 'wood' | 'stone', number> = { food: 0.5, wood: 0.8, stone: 1.2 };
const round2 = (x: number) => Math.round(x * 100) / 100;
function marketMove(obs: Observation, rng: Rng): ClientMsg | null {
  const c = obs.me.cities[0];
  if (!c) return null;
  const myOrders = obs.me.orders ?? [];
  if (myOrders.length >= 4) return null;
  for (const res of ['food', 'wood', 'stone'] as const) {
    if (myOrders.some((o) => o.res === res)) continue;
    const stock = c.resources[res];
    const cap = c.storageCap;
    const anchor = c.market?.[res]?.last ?? PRICE_ANCHOR[res];
    if (stock > cap * 0.7) {
      const qty = Math.floor(stock * 0.3);
      if (qty >= 20) {
        return { type: 'marketOrder', cityId: c.id, res, side: 'sell', qty, price: round2(anchor * (1 + 0.1 * rng())) };
      }
    } else if (stock < cap * 0.15 && c.resources.gold > 150) {
      const price = round2(anchor * (1 + 0.15 * rng()));
      const qty = Math.floor(Math.min((c.resources.gold * 0.3) / price, cap * 0.2));
      if (qty >= 20) {
        return { type: 'marketOrder', cityId: c.id, res, side: 'buy', qty, price };
      }
    }
  }
  return null;
}

export const farmer: Persona = (obs, rng, mem) => {
  if (!obs.me.cities.length) return foundSomewhere(obs, rng, `${obs.me.name}burg`);
  const diplo = respondProposals(obs, (p) => p.kind !== 'tribute' || cargoTotal(p.cargo) <= 60);
  if (diplo) return diplo;
  if (rng() < 0.55) {
    const up = bestUpgrade(obs, ['farm', 'lumbermill', 'quarry', 'goldmine', 'townhall']);
    if (up) return up;
  }
  if (rng() < 0.5) {
    const claim = claimNode(obs);
    if (claim) return claim;
  }
  // Pave a road to an unroaded outpost now and then.
  const owned = obs.world.nodes.find(
    (n) => n.outpost && n.outpost.ownerId === obs.playerId && n.outpost.roadLevel === 0 && !n.outpost.roadBuild,
  );
  if (owned && rng() < 0.3 && !(mem.roadTried === owned.id)) {
    mem.roadTried = owned.id;
    return { type: 'road', nodeId: owned.id };
  }
  // Farmers sell what the warehouse can't hold.
  if (rng() < 0.4) {
    const mkt = marketMove(obs, rng);
    if (mkt) return mkt;
  }
  return null;
};

/** 🚚 Trader: farmer core + a second city, supply routes and transfers. */
export const trader: Persona = (obs, rng, mem) => {
  if (!obs.me.cities.length) return foundSomewhere(obs, rng, `${obs.me.name} Prime`);
  const diplo = respondProposals(obs, (p) => p.kind !== 'tribute' || cargoTotal(p.cargo) <= 100);
  if (diplo) return diplo;
  const capital = obs.me.cities[0];
  if (obs.me.newCity?.affordable && !obs.me.newCity.atCap && rng() < 0.4) {
    return {
      type: 'found',
      lat: capital.lat + (rng() - 0.5) * 4,
      lng: capital.lng + (rng() - 0.5) * 6,
      cityName: `${obs.me.name} Colony ${obs.me.cities.length}`,
    };
  }
  if (obs.me.cities.length >= 2 && !obs.me.supplyRoutes.some((r) => r.kind === 'transfer') && rng() < 0.5) {
    return {
      type: 'routeCreate',
      fromCityId: obs.me.cities[0].id,
      toCityId: obs.me.cities[1].id,
      cargo: { food: 40, wood: 20 },
    };
  }
  // Traders live on the books: post both sides eagerly.
  if (rng() < 0.65) {
    const mkt = marketMove(obs, rng);
    if (mkt) return mkt;
  }
  return farmer(obs, rng, mem);
};

/** ⚔️ Warlord: barracks + militia, raids neighbors, demands tribute. */
export const warlord: Persona = (obs, rng, mem) => {
  if (!obs.me.cities.length) return foundSomewhere(obs, rng, `Fort ${obs.me.name}`);
  // Warlords accept nothing but their own terms.
  const diplo = respondProposals(obs, (p) => p.kind === 'peace' && rng() < 0.2);
  if (diplo) return diplo;
  const city = obs.me.cities[0];
  if ((city.buildings.barracks ?? 0) < 1) {
    const up = bestUpgrade(obs, ['barracks', 'farm', 'townhall']);
    if (up) return up;
    return null;
  }
  const garrison = city.units.militia + city.units.knight;
  if (garrison < 12 && city.unitCosts.militia.available && rng() < 0.6) {
    return { type: 'train', cityId: city.id, unit: 'militia', count: 4 };
  }
  const rivals = obs.world.cities
    .filter((c) => c.ownerId !== obs.playerId && km(city.lat, city.lng, c.lat, c.lng) < 2500)
    .sort((a, b) => km(city.lat, city.lng, a.lat, a.lng) - km(city.lat, city.lng, b.lat, b.lng));
  const truced = new Set(
    obs.me.diplo.relations.filter((r) => r.truceUntil > obs.now).map((r) => r.playerId),
  );
  const target = rivals.find((c) => !truced.has(c.ownerId));
  if (!target) return farmer(obs, rng, mem);
  // Extort first, raid later.
  if (rng() < 0.25 && mem.demanded !== target.ownerId) {
    mem.demanded = target.ownerId;
    return { type: 'diplo', toPlayerId: target.ownerId, kind: 'tribute', cargo: { gold: 60 }, durationHrs: 96 };
  }
  if (garrison >= 8 && rng() < 0.5) {
    return {
      type: 'attack',
      cityId: city.id,
      targetType: 'city',
      targetId: target.id,
      units: { militia: Math.floor(garrison / 2) },
      intent: 'raid',
    };
  }
  return farmer(obs, rng, mem);
};

/** 🛡 Turtle: walls and truces; pays modest tribute to be left alone. */
export const turtle: Persona = (obs, rng, mem) => {
  if (!obs.me.cities.length) return foundSomewhere(obs, rng, `${obs.me.name}hold`);
  const diplo = respondProposals(obs, (p) => p.kind !== 'tribute' || cargoTotal(p.cargo) <= 150);
  if (diplo) return diplo;
  const city = obs.me.cities[0];
  if (rng() < 0.4) {
    const up = bestUpgrade(obs, ['wall', 'farm', 'townhall', 'barracks']);
    if (up) return up;
  }
  if ((city.buildings.barracks ?? 0) >= 1 && city.units.militia < 15 && rng() < 0.4) {
    return { type: 'train', cityId: city.id, unit: 'militia', count: 3 };
  }
  // Sue for peace with the nearest armed neighbor.
  const near = obs.world.cities.find(
    (c) => c.ownerId !== obs.playerId && km(city.lat, city.lng, c.lat, c.lng) < 1500,
  );
  const already = new Set([
    ...obs.me.diplo.relations.map((r) => r.playerId),
    ...obs.me.diplo.outgoing.map((p) => p.toId),
  ]);
  if (near && !already.has(near.ownerId) && rng() < 0.3) {
    return { type: 'diplo', toPlayerId: near.ownerId, kind: 'truce', durationHrs: 168 };
  }
  return farmer(obs, rng, mem);
};

export const PERSONAS = { farmer, trader, warlord, turtle } as const;
export type PersonaName = keyof typeof PERSONAS;

/** Default population mix for load tests. */
export const DEFAULT_MIX: [PersonaName, number][] = [
  ['farmer', 0.6],
  ['trader', 0.2],
  ['warlord', 0.15],
  ['turtle', 0.05],
];

export function personaFor(i: number, mix: [PersonaName, number][] = DEFAULT_MIX): PersonaName {
  const r = (i * 0.6180339887) % 1; // low-discrepancy assignment, deterministic per index
  let acc = 0;
  for (const [name, share] of mix) {
    acc += share;
    if (r < acc) return name;
  }
  return mix[mix.length - 1][0];
}
