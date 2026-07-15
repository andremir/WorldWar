/**
 * The ARENA's common language (step 1 of the arena build).
 *
 * Every kind of AI — rule persona, goal ladder, evolved genome, neural net,
 * LLM — implements one interface: see the world, answer with a move. Learning
 * agents additionally get:
 *   - MACROS: a small discrete action menu (~16 moves) so a policy can be
 *     "pick a number", which is what RL and evolution need;
 *   - encodeObs(): the observation as a fixed-length numeric vector.
 * Both are deterministic given (obs, seed), so results replay.
 */
import type { ClientMsg } from '../../shared/types.ts';
import type { Observation } from './client.ts';
import { PERSONAS, type Memory, type PersonaName, type Rng } from './personas.ts';
import { assignGoal, goalDecide, goalDone, nextGoal, pacifistDone, type GoalState } from './goals.ts';

export interface Policy {
  name: string;
  decide(obs: Observation): ClientMsg | null | Promise<ClientMsg | null>;
}

export const mulberry = (seed: number): Rng => {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const km = (aLat: number, aLng: number, bLat: number, bLng: number) => {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};

const capital = (obs: Observation) => obs.me.cities[0];
const garrison = (obs: Observation) =>
  obs.me.cities.reduce((s, c) => s + c.units.militia + c.units.knight, 0);
const nearestRivalCity = (obs: Observation, maxKm = 3000) => {
  const cap = capital(obs);
  if (!cap) return null;
  let best: { city: Observation['world']['cities'][number]; d: number } | null = null;
  for (const c of obs.world.cities) {
    if (c.ownerId === obs.playerId) continue;
    const d = km(cap.lat, cap.lng, c.lat, c.lng);
    if (d <= maxKm && (!best || d < best.d)) best = { city: c, d };
  }
  return best?.city ?? null;
};

/** One entry in the discrete action menu. Returns null when inapplicable. */
export interface Macro {
  name: string;
  apply(obs: Observation, rng: Rng, mem: Memory): ClientMsg | null;
}

export const MACROS: Macro[] = [
  { name: 'idle', apply: () => null },
  {
    name: 'upgrade_economy',
    apply(obs) {
      for (const city of obs.me.cities) {
        for (const b of ['farm', 'lumbermill', 'quarry', 'goldmine'] as const) {
          const u = city.upgrades[b];
          if (u && !u.locked && u.affordable && !city.buildQueue) return { type: 'upgrade', cityId: city.id, building: b };
        }
      }
      return null;
    },
  },
  {
    name: 'upgrade_townhall',
    apply(obs) {
      for (const city of obs.me.cities) {
        const u = city.upgrades.townhall;
        if (u && !u.locked && u.affordable && !city.buildQueue) return { type: 'upgrade', cityId: city.id, building: 'townhall' };
      }
      return null;
    },
  },
  {
    name: 'upgrade_goldmine',
    apply(obs) {
      for (const city of obs.me.cities) {
        const u = city.upgrades.goldmine;
        if (u && !u.locked && u.affordable && !city.buildQueue) return { type: 'upgrade', cityId: city.id, building: 'goldmine' };
      }
      return null;
    },
  },
  {
    name: 'upgrade_defense',
    apply(obs) {
      for (const city of obs.me.cities) {
        for (const b of ['wall', 'barracks'] as const) {
          const u = city.upgrades[b];
          if (u && !u.locked && u.affordable && !city.buildQueue) return { type: 'upgrade', cityId: city.id, building: b };
        }
      }
      return null;
    },
  },
  {
    name: 'train_militia',
    apply(obs) {
      const c = capital(obs);
      if (c && (c.buildings.barracks ?? 0) >= 1 && c.unitCosts.militia.available) {
        return { type: 'train', cityId: c.id, unit: 'militia', count: 4 };
      }
      return null;
    },
  },
  {
    name: 'train_catapult',
    apply(obs) {
      const c = capital(obs);
      if (c && (c.buildings.barracks ?? 0) >= 2 && c.unitCosts.catapult.available) {
        return { type: 'train', cityId: c.id, unit: 'catapult', count: 1 };
      }
      return null;
    },
  },
  {
    name: 'claim_node',
    apply(obs) {
      for (const city of obs.me.cities) {
        const free = obs.world.nodes
          .filter((n) => !n.outpost && km(city.lat, city.lng, n.lat, n.lng) < 550)
          .sort((a, b) => km(city.lat, city.lng, a.lat, a.lng) - km(city.lat, city.lng, b.lat, b.lng));
        if (free.length) return { type: 'outpost', cityId: city.id, nodeId: free[0].id };
      }
      return null;
    },
  },
  {
    name: 'build_road',
    apply(obs) {
      const owned = obs.world.nodes.find(
        (n) => n.outpost && n.outpost.ownerId === obs.playerId && n.outpost.roadLevel === 0 && !n.outpost.roadBuild,
      );
      return owned ? { type: 'road', nodeId: owned.id } : null;
    },
  },
  {
    name: 'settle_colony',
    apply(obs, rng) {
      const c = capital(obs);
      if (c && obs.me.newCity?.affordable && !obs.me.newCity.atCap) {
        return {
          type: 'found',
          lat: c.lat + (rng() - 0.5) * 5,
          lng: c.lng + (rng() - 0.5) * 7,
          cityName: `${obs.me.name} C${obs.me.cities.length}`,
        };
      }
      return null;
    },
  },
  {
    name: 'raid_nearest',
    apply(obs, _rng, mem) {
      const c = capital(obs);
      const target = nearestRivalCity(obs);
      if (c && target && garrison(obs) >= 6) {
        mem.everAttacked = true;
        return {
          type: 'attack',
          cityId: c.id,
          targetType: 'city',
          targetId: target.id,
          units: { militia: Math.floor(garrison(obs) / 2) },
          intent: 'raid',
        };
      }
      return null;
    },
  },
  {
    name: 'sack_leader',
    apply(obs, _rng, mem) {
      const c = capital(obs);
      if (!c || garrison(obs) < 10) return null;
      // Biggest nearby empire's nearest city, sacked if we have catapults.
      const counts = new Map<string, number>();
      for (const x of obs.world.cities) if (x.ownerId !== obs.playerId) counts.set(x.ownerId, (counts.get(x.ownerId) ?? 0) + 1);
      const leader = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const target = leader ? obs.world.cities.find((x) => x.ownerId === leader && km(c.lat, c.lng, x.lat, x.lng) < 3000) : null;
      if (!target) return null;
      mem.everAttacked = true;
      return {
        type: 'attack',
        cityId: c.id,
        targetType: 'city',
        targetId: target.id,
        units: { militia: Math.floor(garrison(obs) / 2), catapult: c.units.catapult },
        intent: c.units.catapult >= 1 ? 'sack' : 'raid',
      };
    },
  },
  {
    name: 'demand_tribute',
    apply(obs, _rng, mem) {
      const target = nearestRivalCity(obs, 2500);
      if (target && mem[`demanded:${target.ownerId}`] !== true) {
        mem[`demanded:${target.ownerId}`] = true;
        return { type: 'diplo', toPlayerId: target.ownerId, kind: 'tribute', cargo: { gold: 60 }, durationHrs: 96 };
      }
      return null;
    },
  },
  {
    name: 'offer_truce',
    apply(obs, _rng, mem) {
      const target = nearestRivalCity(obs, 2000);
      if (
        target &&
        mem[`truced:${target.ownerId}`] !== true &&
        !obs.me.diplo.relations.some((r) => r.playerId === target.ownerId && r.truceUntil > obs.now)
      ) {
        mem[`truced:${target.ownerId}`] = true;
        return { type: 'diplo', toPlayerId: target.ownerId, kind: 'truce', durationHrs: 168 };
      }
      return null;
    },
  },
  {
    name: 'accept_proposal',
    apply(obs) {
      const p = obs.me.diplo.incoming[0];
      return p ? { type: 'diploRespond', proposalId: p.id, accept: true } : null;
    },
  },
  {
    name: 'reject_proposal',
    apply(obs) {
      const p = obs.me.diplo.incoming[0];
      return p ? { type: 'diploRespond', proposalId: p.id, accept: false } : null;
    },
  },
];

export const N_MACROS = MACROS.length;

/** Fixed-length numeric observation for learners (all values roughly 0..1). */
export function encodeObs(obs: Observation): number[] {
  const cap = capital(obs);
  const res = obs.me.cities.reduce(
    (s, c) => ({ food: s.food + c.resources.food, wood: s.wood + c.resources.wood, stone: s.stone + c.resources.stone, gold: s.gold + c.resources.gold }),
    { food: 0, wood: 0, stone: 0, gold: 0 },
  );
  const units = obs.me.cities.reduce(
    (s, c) => ({ m: s.m + c.units.militia, k: s.k + c.units.knight, c: s.c + c.units.catapult, g: s.g + c.units.galley }),
    { m: 0, k: 0, c: 0, g: 0 },
  );
  const myOutposts = obs.world.nodes.filter((n) => n.outpost?.ownerId === obs.playerId).length;
  const freeNodes = cap
    ? obs.world.nodes.filter((n) => !n.outpost && km(cap.lat, cap.lng, n.lat, n.lng) < 550).length
    : 0;
  const rival = nearestRivalCity(obs);
  const rivalD = cap && rival ? km(cap.lat, cap.lng, rival.lat, rival.lng) : 5000;
  const rivalCities = obs.world.cities.filter((c) => c.ownerId !== obs.playerId).length;
  const truces = obs.me.diplo.relations.filter((r) => r.truceUntil > obs.now).length;
  const payingMe = obs.me.diplo.relations.filter((r) => r.tribute && r.tribute.payerId !== obs.playerId).length;
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  return [
    clamp(obs.me.cities.length / 21),
    clamp((obs.me.newCity?.allowed ?? 1) / 21),
    obs.me.newCity?.affordable ? 1 : 0,
    clamp(res.food / 20000),
    clamp(res.wood / 20000),
    clamp(res.stone / 20000),
    clamp(res.gold / 20000),
    clamp(units.m / 60),
    clamp(units.k / 30),
    clamp(units.c / 10),
    clamp(units.g / 10),
    clamp((cap?.buildings.barracks ?? 0) / 10),
    clamp((cap?.buildings.wall ?? 0) / 10),
    clamp((cap?.buildings.townhall ?? 0) / 20),
    clamp(myOutposts / 8),
    clamp(freeNodes / 8),
    clamp(rivalD / 5000),
    clamp(rivalCities / 50),
    clamp(obs.me.diplo.incoming.length / 4),
    clamp(truces / 6),
    clamp(payingMe / 4),
    obs.me.diplo.oathbreakerUntil > obs.now ? 1 : 0,
    clamp(obs.world.armies.length / 30),
    clamp(obs.world.caravans.length / 60),
  ];
}

export const OBS_DIM = 24;

// ---- adapters: everything becomes a Policy ----

export function personaPolicy(name: PersonaName, seed: number): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  return { name: `persona:${name}`, decide: (obs) => PERSONAS[name](obs, rng, mem) };
}

export function goalPolicy(seed: number): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  let gs: GoalState = { goal: assignGoal(rng), assignedAt: Date.now(), completedAt: null, opportunist: rng() < 0.5 };
  return {
    name: 'goals:ladder',
    decide(obs) {
      if (goalDone(obs, gs) || pacifistDone(obs, gs, mem)) {
        gs = { goal: nextGoal(gs.goal, rng), assignedAt: Date.now(), completedAt: null, opportunist: gs.opportunist };
      }
      return goalDecide(obs, rng, mem, gs);
    },
  };
}

/** A policy from any "pick a macro index" brain (RL nets, genomes, random). */
export function macroPolicy(
  name: string,
  choose: (vec: number[], obs: Observation) => number,
  seed: number,
): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  return {
    name,
    decide(obs) {
      if (!obs.me.cities.length) {
        // Everyone needs a capital before the macro menu means anything.
        return PERSONAS.farmer(obs, rng, mem);
      }
      const idx = Math.max(0, Math.min(N_MACROS - 1, Math.floor(choose(encodeObs(obs), obs))));
      return MACROS[idx].apply(obs, rng, mem);
    },
  };
}

export const randomPolicy = (seed: number): Policy => {
  const rng = mulberry(seed * 7 + 1);
  return macroPolicy('macro:random', () => Math.floor(rng() * N_MACROS), seed);
};
