// Road NETWORK routing. Roads are edges in a graph whose nodes are their
// (quantized) waypoints; roads that share a point — a city, an outpost, or a
// welded junction — connect. A caravan routes from source to destination via
// Dijkstra, hopping onto roads (fast) and off again (slow), so it reuses the
// whole connected network instead of one point-to-point link.
import type { LatLng, PathPoint } from '../../shared/types.ts';
import {
  CARAVAN_LAND_KMH,
  CARAVAN_WATER_KMH,
  GAME_SPEED,
  haversineKm,
  roadSpeedFactor,
} from './defs.ts';
import { findPath, isWater, segmentCrossesWater } from './landgrid.ts';

export interface RoadForRouting {
  /** Waypoints including both endpoints. */
  path: LatLng[];
  level: number;
}

interface Seg {
  a: LatLng;
  b: LatLng;
  /** Speed multiplier on this segment (road bonus, or 1 for off-road). */
  factor: number;
}

interface Edge {
  to: string;
  weight: number;
  segs: Seg[];
}

/** Weld tolerance / junction snap radius, km. Points within this fuse into one node. */
export const JUNCTION_SNAP_KM = 30;

const nodeKey = (p: LatLng) => `${Math.round(p.lat * 50)}_${Math.round(((p.lng + 180) % 360) * 50)}`;

function segIsWater(seg: Seg): boolean {
  return segmentCrossesWater(seg.a.lat, seg.a.lng, seg.b.lat, seg.b.lng);
}

function segTimeMs(seg: Seg): number {
  const km = haversineKm(seg.a.lat, seg.a.lng, seg.b.lat, seg.b.lng);
  const kmh = (segIsWater(seg) ? CARAVAN_WATER_KMH : CARAVAN_LAND_KMH) * seg.factor * GAME_SPEED;
  return (km / Math.max(1, kmh)) * 3_600_000;
}

function segsTime(segs: Seg[]): number {
  return segs.reduce((s, g) => s + segTimeMs(g), 0);
}

function offRoadSegs(a: LatLng, b: LatLng): Seg[] | null {
  const r = findPath(a.lat, a.lng, b.lat, b.lng, 'any');
  if (!r) return null;
  const segs: Seg[] = [];
  for (let i = 1; i < r.waypoints.length; i++) {
    segs.push({ a: r.waypoints[i - 1], b: r.waypoints[i], factor: 1 });
  }
  return segs.length ? segs : [{ a, b, factor: 1 }];
}

function timeSegs(segs: Seg[]): { path: PathPoint[]; totalMs: number; crossesWater: boolean } {
  const path: PathPoint[] = [{ lat: segs[0].a.lat, lng: segs[0].a.lng, t: 0 }];
  let t = 0;
  let crossesWater = false;
  for (const s of segs) {
    if (segIsWater(s)) crossesWater = true;
    t += segTimeMs(s);
    path.push({ lat: s.b.lat, lng: s.b.lng, t: Math.round(t) });
  }
  const totalMs = Math.max(3000, Math.round(t));
  if (totalMs !== Math.round(t) && t > 0) for (const p of path) p.t = Math.round((p.t / t) * totalMs);
  return { path, totalMs, crossesWater };
}

/**
 * Route a caravan from `from` to `to`, reusing `roads` (the owner's network)
 * where it's faster. Returns a fully-timed path. Throws if nothing connects.
 */
export function routeCaravan(
  roads: RoadForRouting[],
  from: LatLng,
  to: LatLng,
): { path: PathPoint[]; totalMs: number; crossesWater: boolean } {
  const usable = roads.filter((r) => r.level >= 1 && r.path.length >= 2);
  if (usable.length === 0) {
    const segs = offRoadSegs(from, to);
    if (!segs) throw new Error('No route to that city.');
    return timeSegs(segs);
  }

  const nodes = new Map<string, LatLng>();
  const adj = new Map<string, Edge[]>();
  const addEdge = (ak: string, bk: string, segs: Seg[]) => {
    if (!adj.has(ak)) adj.set(ak, []);
    adj.get(ak)!.push({ to: bk, weight: segsTime(segs), segs });
  };
  const addNode = (p: LatLng) => {
    const k = nodeKey(p);
    if (!nodes.has(k)) nodes.set(k, p);
    return k;
  };

  for (const road of usable) {
    const factor = roadSpeedFactor(road.level);
    for (let i = 1; i < road.path.length; i++) {
      const ak = addNode(road.path[i - 1]);
      const bk = addNode(road.path[i]);
      if (ak === bk) continue;
      addEdge(ak, bk, [{ a: road.path[i - 1], b: road.path[i], factor }]);
      addEdge(bk, ak, [{ a: road.path[i], b: road.path[i - 1], factor }]);
    }
  }

  const S = 'S';
  const D = 'D';
  const nodeArr = [...nodes.entries()];
  const nearest = (p: LatLng, n: number) =>
    nodeArr
      .map(([k, v]) => ({ k, v, d: haversineKm(p.lat, p.lng, v.lat, v.lng) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, n);

  for (const { k, v } of nearest(from, 6)) {
    const segs = offRoadSegs(from, v);
    if (segs) addEdge(S, k, segs);
  }
  for (const { k, v } of nearest(to, 6)) {
    const segs = offRoadSegs(v, to);
    if (segs) addEdge(k, D, segs);
  }
  const direct = offRoadSegs(from, to);
  if (direct) addEdge(S, D, direct);

  // Dijkstra S → D.
  const dist = new Map<string, number>([[S, 0]]);
  const prev = new Map<string, { from: string; segs: Seg[] }>();
  const visited = new Set<string>();
  const pq: { k: string; d: number }[] = [{ k: S, d: 0 }];
  while (pq.length) {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) if (pq[i].d < pq[bi].d) bi = i;
    const { k: cur } = pq.splice(bi, 1)[0];
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (cur === D) break;
    for (const e of adj.get(cur) ?? []) {
      const nd = (dist.get(cur) ?? Infinity) + e.weight;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, { from: cur, segs: e.segs });
        pq.push({ k: e.to, d: nd });
      }
    }
  }

  if (!dist.has(D)) {
    if (!direct) throw new Error('No route to that city.');
    return timeSegs(direct);
  }
  // Reconstruct segments from S to D.
  const chain: Seg[][] = [];
  let cur = D;
  while (cur !== S) {
    const step = prev.get(cur);
    if (!step) break;
    chain.push(step.segs);
    cur = step.from;
  }
  chain.reverse();
  const segs = chain.flat();
  return timeSegs(segs.length ? segs : direct!);
}
