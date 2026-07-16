/**
 * Explicit goals for rule-based agents (no LLM involved).
 *
 * A goal is a checkable objective ("hold 5 cities", "2 empires pay me
 * tribute"); a small planner picks whichever existing persona building-block
 * closes the gap. Completion is tracked by the swarm, so runs produce
 * goal-completion rates and time-to-completion instead of just load numbers.
 *
 * The `opportunist` trait makes vassal/hegemon agents accept truces while
 * weak and BREAK them once clearly stronger — exercising the oathbreaker
 * system so betrayal economics show up in the data.
 */
import type { ClientMsg } from '../../shared/types.ts';
import type { Observation } from './client.ts';
import { farmer, turtle, type Memory, type Rng } from './personas.ts';

export type Goal =
  | { kind: 'colonies'; n: number }
  | { kind: 'treasury'; gold: number }
  | { kind: 'outposts'; n: number }
  | { kind: 'vassals'; n: number }
  | { kind: 'hegemon'; radiusKm: number }
  | { kind: 'pacifist'; holdMs: number }
  // Geographical hegemony over a NAMED region: hold ≥`share` of its cities AND
  // more than any single rival there. The planner settles inside the region
  // and, once it has catapults, sacks the regional leader — dominance can be
  // taken, not just outbuilt.
  | { kind: 'region'; share: number; region?: string };

/** Named regions of the real map (latMin, lngMin, latMax, lngMax). */
export const REGIONS_NAMED: Record<string, [number, number, number, number]> = {
  Iberia: [36, -10, 44, 3],
  France: [43, -5, 51, 8],
  'Central Europe': [46, 8, 54, 24],
  Balkans: [39, 19, 46, 29],
  Anatolia: [36, 26, 42, 45],
  Ukraine: [45, 22, 53, 40],
  Italy: [37, 7, 46, 19],
  Maghreb: [28, -12, 37, 12],
  Nile: [22, 25, 32, 36],
};

const inRegion = (box: [number, number, number, number], lat: number, lng: number) =>
  lat >= box[0] && lat <= box[2] && lng >= box[1] && lng <= box[3];

/** The named region containing (or nearest to) a point. */
export function regionFor(lat: number, lng: number): string {
  for (const [name, box] of Object.entries(REGIONS_NAMED)) {
    if (inRegion(box, lat, lng)) return name;
  }
  let best = 'Central Europe';
  let bestD = Infinity;
  for (const [name, box] of Object.entries(REGIONS_NAMED)) {
    const d = km(lat, lng, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2);
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}

/** City counts per owner inside a region, from this agent's view of the world. */
function regionCensus(obs: Observation, region: string) {
  const box = REGIONS_NAMED[region];
  const counts = new Map<string, number>();
  let total = 0;
  for (const c of obs.world.cities) {
    if (!inRegion(box, c.lat, c.lng)) continue;
    total++;
    counts.set(c.ownerId, (counts.get(c.ownerId) ?? 0) + 1);
  }
  const mine = counts.get(obs.playerId) ?? 0;
  let topRival = 0;
  let topRivalId: string | null = null;
  for (const [ownerId, n] of counts) {
    if (ownerId !== obs.playerId && n > topRival) {
      topRival = n;
      topRivalId = ownerId;
    }
  }
  return { total, mine, topRival, topRivalId };
}

export interface GoalState {
  goal: Goal;
  assignedAt: number;
  completedAt: number | null;
  opportunist: boolean;
}

const km = (aLat: number, aLng: number, bLat: number, bLng: number) => {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};

const totalGold = (obs: Observation) => obs.me.cities.reduce((s, c) => s + c.resources.gold, 0);
const myOutposts = (obs: Observation) =>
  obs.world.nodes.filter((n) => n.outpost?.ownerId === obs.playerId).length;
const myVassals = (obs: Observation) =>
  obs.me.diplo.relations.filter((r) => r.tribute && r.tribute.payerId !== obs.playerId).length;
const garrison = (obs: Observation) =>
  obs.me.cities.reduce((s, c) => s + c.units.militia + c.units.knight, 0);

/** Has this agent reached its goal (checked every think cycle)? */
export function goalDone(obs: Observation, gs: GoalState): boolean {
  const g = gs.goal;
  switch (g.kind) {
    case 'colonies':
      return obs.me.cities.length >= g.n;
    case 'treasury':
      return totalGold(obs) >= g.gold;
    case 'outposts':
      return myOutposts(obs) >= g.n;
    case 'vassals':
      return myVassals(obs) >= g.n;
    case 'hegemon': {
      const mine = obs.me.cities[0];
      if (!mine) return false;
      const counts = new Map<string, number>();
      for (const c of obs.world.cities) {
        if (c.ownerId === obs.playerId) continue;
        if (km(mine.lat, mine.lng, c.lat, c.lng) > g.radiusKm) continue;
        counts.set(c.ownerId, (counts.get(c.ownerId) ?? 0) + 1);
      }
      const biggestRival = Math.max(0, ...counts.values());
      return counts.size > 0 && obs.me.cities.length > biggestRival;
    }
    case 'pacifist':
      return false; // needs the agent's memory — checked via pacifistDone()
    case 'region': {
      if (!g.region) return false;
      const { total, mine, topRival } = regionCensus(obs, g.region);
      return total >= 3 && mine / total >= g.share && mine > topRival;
    }
  }
}

/** Progress in [0,1] for reporting. */
export function goalProgress(obs: Observation, gs: GoalState): number {
  const g = gs.goal;
  switch (g.kind) {
    case 'colonies':
      return Math.min(1, obs.me.cities.length / g.n);
    case 'treasury':
      return Math.min(1, totalGold(obs) / g.gold);
    case 'outposts':
      return Math.min(1, myOutposts(obs) / g.n);
    case 'vassals':
      return Math.min(1, myVassals(obs) / g.n);
    case 'hegemon':
      return goalDone(obs, gs) ? 1 : Math.min(0.9, obs.me.cities.length / 5);
    case 'pacifist':
      return Math.min(1, (obs.now - gs.assignedAt) / g.holdMs);
    case 'region': {
      if (!g.region) return 0;
      const { total, mine } = regionCensus(obs, g.region);
      return total ? Math.min(1, mine / total / g.share) : 0;
    }
  }
}

/** Pacifist completion needs its memory (never attacked + truces held). */
export function pacifistDone(obs: Observation, gs: GoalState, mem: Memory): boolean {
  if (gs.goal.kind !== 'pacifist') return false;
  if (mem.everAttacked) return false;
  if (obs.now - gs.assignedAt < gs.goal.holdMs) return false;
  const truces = obs.me.diplo.relations.filter((r) => r.truceUntil > obs.now).length;
  return truces >= 1;
}

const pickWeakestRival = (obs: Observation, maxKm: number) => {
  const mine = obs.me.cities[0];
  if (!mine) return null;
  const byOwner = new Map<string, { count: number; nearest: { id: string; d: number } }>();
  for (const c of obs.world.cities) {
    if (c.ownerId === obs.playerId) continue;
    const d = km(mine.lat, mine.lng, c.lat, c.lng);
    if (d > maxKm) continue;
    const e = byOwner.get(c.ownerId);
    if (!e) byOwner.set(c.ownerId, { count: 1, nearest: { id: c.id, d } });
    else {
      e.count++;
      if (d < e.nearest.d) e.nearest = { id: c.id, d };
    }
  }
  let best: { ownerId: string; cityId: string; count: number } | null = null;
  for (const [ownerId, e] of byOwner) {
    if (!best || e.count < best.count) best = { ownerId, cityId: e.nearest.id, count: e.count };
  }
  return best;
};

function ensureArmy(obs: Observation, min: number): ClientMsg | null {
  const city = obs.me.cities[0];
  if (!city) return null;
  if ((city.buildings.barracks ?? 0) < 1) {
    const u = city.upgrades.barracks;
    if (u && !u.locked && u.affordable && !city.buildQueue) {
      return { type: 'upgrade', cityId: city.id, building: 'barracks' };
    }
    return null;
  }
  if (garrison(obs) < min && city.unitCosts.militia.available) {
    return { type: 'train', cityId: city.id, unit: 'militia', count: 4 };
  }
  return null;
}

/** One decision serving the goal; falls back to farmer instincts when idle. */
export function goalDecide(obs: Observation, rng: Rng, mem: Memory, gs: GoalState): ClientMsg | null {
  if (!obs.me.cities.length) return farmer(obs, rng, mem);
  const g = gs.goal;
  const capital = obs.me.cities[0];

  // Opportunist betrayal: truce with someone while we grew strong → break it.
  if (gs.opportunist && garrison(obs) >= 16 && rng() < 0.3) {
    const truced = obs.me.diplo.relations.find(
      (r) => r.truceUntil > obs.now && r.truceUntil < 3e15 && mem[`betrayed:${r.playerId}`] !== true,
    );
    if (truced) {
      const targetCity = obs.world.cities.find((c) => c.ownerId === truced.playerId);
      if (targetCity) {
        mem[`betrayed:${truced.playerId}`] = true;
        mem.everAttacked = true;
        return {
          type: 'attack',
          cityId: capital.id,
          targetType: 'city',
          targetId: targetCity.id,
          units: { militia: Math.floor(garrison(obs) / 2) },
          intent: 'raid',
        };
      }
    }
  }

  switch (g.kind) {
    case 'colonies': {
      // Answer diplomacy agreeably; settle whenever affordable; else grow economy.
      const dip = obs.me.diplo.incoming[0];
      if (dip) return { type: 'diploRespond', proposalId: dip.id, accept: true };
      if (obs.me.newCity?.affordable && !obs.me.newCity.atCap) {
        return {
          type: 'found',
          lat: capital.lat + (rng() - 0.5) * 5,
          lng: capital.lng + (rng() - 0.5) * 7,
          cityName: `${obs.me.name} C${obs.me.cities.length}`,
        };
      }
      // Wealth-gated? Cities come from coffers now — chase gold first.
      if ((obs.me.newCity?.goldNeeded ?? 0) > 0) {
        for (const city of obs.me.cities) {
          for (const b of ['goldmine', 'townhall'] as const) {
            const u = city.upgrades[b];
            if (u && !u.locked && u.affordable && !city.buildQueue) {
              return { type: 'upgrade', cityId: city.id, building: b };
            }
          }
        }
      }
      return farmer(obs, rng, mem);
    }
    case 'treasury': {
      const dip = obs.me.diplo.incoming[0];
      if (dip) return { type: 'diploRespond', proposalId: dip.id, accept: dip.kind !== 'tribute' };
      for (const city of obs.me.cities) {
        for (const b of ['goldmine', 'townhall'] as const) {
          const u = city.upgrades[b];
          if (u && !u.locked && u.affordable && !city.buildQueue) {
            return { type: 'upgrade', cityId: city.id, building: b };
          }
        }
      }
      // A vassal is passive income: extort a weak neighbor now and then.
      const mark = pickWeakestRival(obs, 2000);
      if (mark && rng() < 0.15 && mem[`demanded:${mark.ownerId}`] !== true) {
        mem[`demanded:${mark.ownerId}`] = true;
        return { type: 'diplo', toPlayerId: mark.ownerId, kind: 'tribute', cargo: { gold: 50 }, durationHrs: 96 };
      }
      return farmer(obs, rng, mem);
    }
    case 'outposts': {
      const free = obs.world.nodes
        .filter((n) => !n.outpost && km(capital.lat, capital.lng, n.lat, n.lng) < 550)
        .sort(
          (a, b) => km(capital.lat, capital.lng, a.lat, a.lng) - km(capital.lat, capital.lng, b.lat, b.lng),
        );
      if (free.length) return { type: 'outpost', cityId: capital.id, nodeId: free[0].id };
      // No wilderness left: take someone else's.
      const army = ensureArmy(obs, 10);
      if (army) return army;
      const enemyNode = obs.world.nodes.find(
        (n) =>
          n.outpost &&
          n.outpost.ownerId !== obs.playerId &&
          km(capital.lat, capital.lng, n.lat, n.lng) < 550,
      );
      if (enemyNode && garrison(obs) >= 8) {
        mem.everAttacked = true;
        return {
          type: 'attack',
          cityId: capital.id,
          targetType: 'outpost',
          targetId: enemyNode.id,
          units: { militia: Math.floor(garrison(obs) / 2) },
        };
      }
      return farmer(obs, rng, mem);
    }
    case 'vassals': {
      const army = ensureArmy(obs, 12);
      if (army && rng() < 0.7) return army;
      const mark = pickWeakestRival(obs, 2500);
      if (!mark) return farmer(obs, rng, mem);
      const demandedAt = mem[`demandedAt:${mark.ownerId}`] as number | undefined;
      if (demandedAt === undefined) {
        mem[`demandedAt:${mark.ownerId}`] = obs.now;
        return { type: 'diplo', toPlayerId: mark.ownerId, kind: 'tribute', cargo: { gold: 60 }, durationHrs: 120 };
      }
      // Demand ignored/rejected for 60s of SERVER time (works under the logical clock too) → punitive raid, then re-demand.
      const paying = obs.me.diplo.relations.some(
        (r) => r.playerId === mark.ownerId && r.tribute && r.tribute.payerId === mark.ownerId,
      );
      if (!paying && obs.now - demandedAt > 60_000 && garrison(obs) >= 8) {
        delete mem[`demandedAt:${mark.ownerId}`];
        mem.everAttacked = true;
        return {
          type: 'attack',
          cityId: capital.id,
          targetType: 'city',
          targetId: mark.cityId,
          units: { militia: Math.floor(garrison(obs) / 2) },
          intent: 'raid',
        };
      }
      return farmer(obs, rng, mem);
    }
    case 'hegemon': {
      const dip = obs.me.diplo.incoming[0];
      if (dip) return { type: 'diploRespond', proposalId: dip.id, accept: dip.kind !== 'tribute' };
      if (obs.me.newCity?.affordable && !obs.me.newCity.atCap && rng() < 0.5) {
        return {
          type: 'found',
          lat: capital.lat + (rng() - 0.5) * 4,
          lng: capital.lng + (rng() - 0.5) * 6,
          cityName: `${obs.me.name} C${obs.me.cities.length}`,
        };
      }
      const army = ensureArmy(obs, 10);
      if (army && rng() < 0.4) return army;
      return farmer(obs, rng, mem);
    }
    case 'region': {
      // Resolve the region lazily to wherever this empire actually lives.
      if (!g.region) g.region = regionFor(capital.lat, capital.lng);
      const box = REGIONS_NAMED[g.region];
      const dip = obs.me.diplo.incoming[0];
      if (dip) return { type: 'diploRespond', proposalId: dip.id, accept: dip.kind !== 'tribute' };
      // Expand INSIDE the region while slots allow.
      if (obs.me.newCity?.affordable && !obs.me.newCity.atCap && rng() < 0.5) {
        return {
          type: 'found',
          lat: box[0] + rng() * (box[2] - box[0]),
          lng: box[1] + rng() * (box[3] - box[1]),
          cityName: `${obs.me.name} ${g.region} ${obs.me.cities.length}`,
        };
      }
      const { mine, topRival, topRivalId } = regionCensus(obs, g.region);
      // Outnumbered or tied → dominance must be TAKEN: arm, then sack the leader.
      if (topRivalId && topRival >= mine) {
        const army = ensureArmy(obs, 12);
        if (army && rng() < 0.6) return army;
        const city = obs.me.cities[0];
        if ((city.buildings.barracks ?? 0) >= 2 && city.units.catapult < 2 && city.unitCosts.catapult.available && rng() < 0.4) {
          return { type: 'train', cityId: city.id, unit: 'catapult', count: 1 };
        }
        if (city.upgrades.barracks && !city.upgrades.barracks.locked && city.upgrades.barracks.affordable && !city.buildQueue && (city.buildings.barracks ?? 0) < 2) {
          return { type: 'upgrade', cityId: city.id, building: 'barracks' };
        }
        if (garrison(obs) >= 10) {
          const targetCity = obs.world.cities.find(
            (c) => c.ownerId === topRivalId && inRegion(box, c.lat, c.lng),
          );
          if (targetCity && rng() < 0.5) {
            mem.everAttacked = true;
            return {
              type: 'attack',
              cityId: city.id,
              targetType: 'city',
              targetId: targetCity.id,
              units: { militia: Math.floor(garrison(obs) / 2), catapult: city.units.catapult },
              intent: city.units.catapult >= 1 ? 'sack' : 'raid',
            };
          }
        }
      }
      return farmer(obs, rng, mem);
    }
    case 'pacifist': {
      // Accept everything, offer truces widely, never attack.
      const dip = obs.me.diplo.incoming[0];
      if (dip) return { type: 'diploRespond', proposalId: dip.id, accept: true };
      const mine = capital;
      const neighbor = obs.world.cities.find(
        (c) =>
          c.ownerId !== obs.playerId &&
          km(mine.lat, mine.lng, c.lat, c.lng) < 1500 &&
          !obs.me.diplo.relations.some((r) => r.playerId === c.ownerId && r.truceUntil > obs.now) &&
          !obs.me.diplo.outgoing.some((p) => p.toId === c.ownerId),
      );
      if (neighbor && rng() < 0.5) {
        return { type: 'diplo', toPlayerId: neighbor.ownerId, kind: 'truce', durationHrs: 240 };
      }
      return turtle(obs, rng, mem);
    }
  }
}

/** Random goal from the study distribution. */
export function assignGoal(rng: Rng): Goal {
  const r = rng();
  if (r < 0.25) return { kind: 'colonies', n: 3 + Math.floor(rng() * 4) };
  if (r < 0.45) return { kind: 'treasury', gold: 3000 + Math.floor(rng() * 5000) };
  if (r < 0.6) return { kind: 'outposts', n: 2 + Math.floor(rng() * 3) };
  if (r < 0.75) return { kind: 'vassals', n: 1 + Math.floor(rng() * 2) };
  if (r < 0.9) return { kind: 'region', share: 0.3 };
  if (r < 0.95) return { kind: 'hegemon', radiusKm: 1200 };
  return { kind: 'pacifist', holdMs: 8 * 60_000 };
}

/** The next rung after a completed goal: same ladder, fresh (usually harder) target. */
export function nextGoal(done: Goal, rng: Rng): Goal {
  switch (done.kind) {
    case 'colonies':
      return { kind: 'colonies', n: done.n + 2 + Math.floor(rng() * 3) };
    case 'treasury':
      return { kind: 'treasury', gold: Math.round(done.gold * 2) };
    case 'outposts':
      return rng() < 0.5 ? { kind: 'outposts', n: done.n + 2 } : assignGoal(rng);
    case 'vassals':
      return { kind: 'vassals', n: done.n + 1 };
    case 'region': {
      // Escalate the share until 60%, then CHANGE REGION — re-completing an
      // already-dominated region forever is a treadmill, not a goal.
      if (done.share + 0.15 <= 0.6) {
        return { kind: 'region', share: done.share + 0.15, region: done.region };
      }
      const others = Object.keys(REGIONS_NAMED).filter((r) => r !== done.region);
      return { kind: 'region', share: 0.3, region: others[Math.floor(rng() * others.length)] };
    }
    default:
      return assignGoal(rng);
  }
}

export const goalLabel = (g: Goal): string => {
  switch (g.kind) {
    case 'colonies':
      return `colonies(${g.n})`;
    case 'treasury':
      return `treasury(${g.gold})`;
    case 'outposts':
      return `outposts(${g.n})`;
    case 'vassals':
      return `vassals(${g.n})`;
    case 'hegemon':
      return `hegemon(${g.radiusKm}km)`;
    case 'pacifist':
      return `pacifist(${Math.round(g.holdMs / 60000)}m)`;
    case 'region':
      return `region(${g.region ?? '?'}, ${Math.round(g.share * 100)}%)`;
  }
};
