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
import { r3, trajEnabled, trajRecord } from './trajlog.ts';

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
    name: 'build_harbor',
    apply(obs) {
      for (const city of obs.me.cities) {
        const u = city.upgrades.harbor;
        if (city.coastal && u && !u.locked && u.affordable && !city.buildQueue) {
          return { type: 'upgrade', cityId: city.id, building: 'harbor' };
        }
      }
      return null;
    },
  },
  {
    name: 'build_ships',
    apply(obs) {
      for (const city of obs.me.cities) {
        if ((city.buildings.harbor ?? 0) >= 1 && !city.shipBuild) {
          return { type: 'buildShips', cityId: city.id, count: 2 };
        }
      }
      return null;
    },
  },
  {
    name: 'open_route',
    apply(obs) {
      if (obs.me.cities.length < 2) return null;
      const [a, b] = obs.me.cities;
      if (obs.me.supplyRoutes.some((r) => r.kind === 'transfer')) return null;
      return { type: 'routeCreate', fromCityId: a.id, toCityId: b.id, cargo: { food: 30, wood: 20 } };
    },
  },
  {
    name: 'raid_caravan',
    apply(obs, _rng, mem) {
      const c = capital(obs);
      if (!c || garrison(obs) < 4) return null;
      const target = obs.world.caravans.find((v) => v.ownerId !== obs.playerId);
      if (!target) return null;
      mem.everAttacked = true;
      return {
        type: 'attack',
        cityId: c.id,
        targetType: 'caravan',
        targetId: target.id,
        units: { militia: Math.min(6, garrison(obs)) },
      };
    },
  },
  {
    name: 'raze_road',
    apply(obs, _rng, mem) {
      const c = capital(obs);
      if (!c || garrison(obs) < 4) return null;
      const road = obs.world.roads.find((r) => r.ownerId && r.ownerId !== obs.playerId && r.id);
      if (!road?.id) return null;
      mem.everAttacked = true;
      return {
        type: 'attack',
        cityId: c.id,
        targetType: 'road',
        targetId: road.id,
        units: { militia: Math.min(6, garrison(obs)) },
      };
    },
  },
  {
    name: 'conquer_leader',
    apply(obs, _rng, mem) {
      const c = capital(obs);
      if (!c || (c.units.catapult ?? 0) < 2 || garrison(obs) < 12) return null;
      if (obs.me.newCity?.atCap) return null;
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
        intent: 'conquer',
      };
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
  // ---- social + market macros: learners can now play the network game ----
  {
    name: 'market_sell_surplus',
    apply(obs) {
      const c = capital(obs);
      if (!c || (obs.me.orders ?? []).length >= 4) return null;
      for (const res of ['food', 'wood', 'stone'] as const) {
        if ((obs.me.orders ?? []).some((o) => o.res === res)) continue;
        if (c.resources[res] > c.storageCap * 0.6) {
          const qty = Math.floor(c.resources[res] * 0.3);
          const anchor = c.market?.[res]?.last ?? { food: 0.5, wood: 0.8, stone: 1.2 }[res];
          if (qty >= 20) return { type: 'marketOrder', cityId: c.id, res, side: 'sell', qty, price: Math.round(anchor * 105) / 100 };
        }
      }
      return null;
    },
  },
  {
    name: 'market_buy_deficit',
    apply(obs) {
      const c = capital(obs);
      if (!c || (obs.me.orders ?? []).length >= 4 || c.resources.gold < 150) return null;
      for (const res of ['food', 'wood', 'stone'] as const) {
        if ((obs.me.orders ?? []).some((o) => o.res === res)) continue;
        if (c.resources[res] < c.storageCap * 0.15) {
          const anchor = c.market?.[res]?.last ?? { food: 0.5, wood: 0.8, stone: 1.2 }[res];
          const price = Math.round(anchor * 115) / 100;
          const qty = Math.floor(Math.min((c.resources.gold * 0.3) / price, c.storageCap * 0.2));
          if (qty >= 20) return { type: 'marketOrder', cityId: c.id, res, side: 'buy', qty, price };
        }
      }
      return null;
    },
  },
  {
    name: 'recruit_allies',
    apply(obs, rng, mem) {
      // Found an alliance, then broadcast its id in global chat — recruitment
      // travels through the communication network (measurable diffusion).
      if (!obs.me.cities.length) return null;
      if (!obs.me.alliance) {
        const tag = `A${Math.floor(rng() * 900 + 100)}`;
        return { type: 'allianceCreate', name: `${obs.me.name} Pact`, tag };
      }
      if (obs.me.alliance.leaderId === obs.playerId && obs.me.alliance.members.length < 20 && mem.lastRecruitAt !== obs.now) {
        mem.lastRecruitAt = obs.now;
        return { type: 'chat', text: `JOIN ${obs.me.alliance.id} [${obs.me.alliance.tag}] — allies wanted`, scope: 'global' };
      }
      return null;
    },
  },
  {
    name: 'join_hailed_alliance',
    apply(obs) {
      // Act on recruitment heard in chat: information exposure → adoption.
      if (obs.me.alliance || !obs.me.cities.length) return null;
      for (let i = (obs.me.chat ?? []).length - 1; i >= 0; i--) {
        const m = obs.me.chat[i];
        if (m.fromId === obs.playerId) continue;
        const hit = /JOIN (al\d+)/.exec(m.text);
        if (hit) return { type: 'allianceJoin', allianceId: hit[1] };
      }
      return null;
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
    // ---- v2 features: naval, logistics, queues, threats ----
    clamp((cap?.buildings.harbor ?? 0) / 5),
    clamp(obs.me.cities.reduce((s, c2) => s + c2.merchantShips, 0) / 10),
    clamp(units.g / 10 + (cap?.coastal ? 0.5 : 0)), // naval readiness incl. coastal access
    clamp(obs.world.caravans.filter((v) => v.ownerId === obs.playerId).length / 8),
    clamp(obs.world.caravans.filter((v) => v.ownerId !== obs.playerId).length / 20),
    obs.me.cities.some((c2) => c2.buildQueue) ? 1 : 0,
    obs.me.cities.some((c2) => c2.trainQueue.length > 0) ? 1 : 0,
    cap
      ? clamp(obs.world.armies.filter((a) => a.ownerId !== obs.playerId && km(cap.lat, cap.lng, a.path[a.path.length - 1]?.lat ?? 0, a.path[a.path.length - 1]?.lng ?? 0) < 400).length / 5)
      : 0, // incoming threat: enemy armies heading somewhere near my capital
    // ---- market + social features (obs v2, dims 32-36) ----
    Math.min(1, (cap?.market?.food?.last ?? 0) / 2), // local food price signal
    Math.min(1, (cap?.market?.wood?.last ?? 0) / 2), // local wood price signal
    Math.min(1, (cap?.market?.stone?.last ?? 0) / 2), // local stone price signal
    obs.me.alliance ? 1 : 0, // in an alliance
    Math.min(1, (obs.me.alliance?.members.length ?? 0) / 20), // alliance size
  ];
}

export const OBS_DIM = 37;

/**
 * Legal-action mask: mask[i] is true when MACROS[i] would produce an action
 * right now. Computed against COPIES of memory so probing has no side
 * effects. Learners must never be offered a move the game will refuse.
 */
export function legalMask(obs: Observation, mem: Memory): boolean[] {
  const probeRng: Rng = () => 0.5; // determinism: nullness must not depend on rng
  return MACROS.map((m) => {
    if (m.name === 'idle') return true;
    try {
      return m.apply(obs, probeRng, { ...mem }) !== null;
    } catch {
      return false;
    }
  });
}

// ---- adapters: everything becomes a Policy ----

/** Wrap a Policy so each decision logs (obs vector, action) when TRAJ_LOG is on. */
function withTrajectory(policy: Policy): Policy {
  if (!trajEnabled()) return policy;
  return {
    name: policy.name,
    async decide(obs) {
      const msg = await policy.decide(obs);
      trajRecord(
        {
          k: 'decision',
          t: Date.now(),
          gn: obs.now, // server clock — the ONE timeline all records share
          p: obs.playerId,
          pol: policy.name,
          o: r3(encodeObs(obs)),
          a: msg ? msg.type : null,
          ...(msg ? { am: msg } : {}),
        },
        true,
      );
      return msg;
    },
  };
}

export function personaPolicy(name: PersonaName, seed: number): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  return withTrajectory({ name: `persona:${name}`, decide: (obs) => PERSONAS[name](obs, rng, mem) });
}

export function goalPolicy(seed: number): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  let gs: GoalState = { goal: assignGoal(rng), assignedAt: 0, completedAt: null, opportunist: rng() < 0.5 };
  return withTrajectory({
    name: 'goals:ladder',
    decide(obs) {
      // Goal clocks run on SERVER time (obs.now) so holding periods behave
      // identically under wall-clock and logical-clock episodes.
      if (gs.assignedAt === 0) gs.assignedAt = obs.now;
      if (goalDone(obs, gs) || pacifistDone(obs, gs, mem)) {
        gs = { goal: nextGoal(gs.goal, rng), assignedAt: obs.now, completedAt: null, opportunist: gs.opportunist };
      }
      return goalDecide(obs, rng, mem, gs);
    },
  });
}

/** A policy from any "pick a macro index" brain (RL nets, genomes, random). */
export function macroPolicy(
  name: string,
  /** Pick a macro index. `mask` is the legal-action estimate for THIS obs —
   * trained brains must respect it or inference diverges from training. */
  choose: (vec: number[], obs: Observation, mask: boolean[]) => number,
  seed: number,
): Policy {
  const rng = mulberry(seed);
  const mem: Memory = {};
  return withTrajectory({
    name,
    decide(obs) {
      if (!obs.me.cities.length) {
        // Everyone needs a capital before the macro menu means anything.
        return PERSONAS.farmer(obs, rng, mem);
      }
      const mask = legalMask(obs, mem);
      const idx = Math.max(0, Math.min(N_MACROS - 1, Math.floor(choose(encodeObs(obs), obs, mask))));
      return MACROS[idx].apply(obs, rng, mem);
    },
  });
}

export const randomPolicy = (seed: number): Policy => {
  const rng = mulberry(seed * 7 + 1);
  return macroPolicy('macro:random', () => Math.floor(rng() * N_MACROS), seed);
};
