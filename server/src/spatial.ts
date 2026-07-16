// Viewport interest management: a coarse geographic bucket index so each
// client can be sent only the entities inside (or near) their map view,
// instead of the whole world. Longitude wraps at ±180.
import type { LatLng } from '../../shared/types.ts';

export interface Viewport {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export const VIEW_PAD_DEG = 3; // include a margin beyond the view for smooth panning

const BUCKET_DEG = 5;
const LNG_BUCKETS = 360 / BUCKET_DEG;

const wrapLng = (lng: number) => ((((lng + 180) % 360) + 360) % 360) - 180;

function latBucket(lat: number): number {
  return Math.max(0, Math.min(35, Math.floor((lat + 90) / BUCKET_DEG)));
}

function lngBucket(lng: number): number {
  return ((Math.floor((wrapLng(lng) + 180) / BUCKET_DEG) % LNG_BUCKETS) + LNG_BUCKETS) % LNG_BUCKETS;
}

export function padView(v: Viewport): Viewport {
  return {
    minLat: Math.max(-90, v.minLat - VIEW_PAD_DEG),
    maxLat: Math.min(90, v.maxLat + VIEW_PAD_DEG),
    minLng: v.maxLng - v.minLng >= 360 ? -180 : v.minLng - VIEW_PAD_DEG,
    maxLng: v.maxLng - v.minLng >= 360 ? 180 : v.maxLng + VIEW_PAD_DEG,
  };
}

/** Is a point inside the viewport? Handles views that cross the antimeridian. */
export function inView(lat: number, lng: number, v: Viewport): boolean {
  if (lat < v.minLat || lat > v.maxLat) return false;
  if (v.maxLng - v.minLng >= 360) return true;
  const x = wrapLng(lng);
  const lo = wrapLng(v.minLng);
  const hi = wrapLng(v.maxLng);
  return lo <= hi ? x >= lo && x <= hi : x >= lo || x <= hi;
}

/** Does any point of a path fall inside the viewport? (cheap per-point check) */
export function pathInView(points: { lat: number; lng: number }[], v: Viewport): boolean {
  // A segment can cross the viewport with BOTH endpoints outside it (long
  // marches, sea lanes) — test segment/rectangle intersection, not vertices.
  for (const p of points) if (inView(p.lat, p.lng, v)) return true;
  for (let i = 1; i < points.length; i++) {
    if (segmentIntersectsRect(points[i - 1], points[i], v)) return true;
  }
  return false;
}

/** Does segment AB intersect the viewport rectangle? (endpoints-outside case) */
function segmentIntersectsRect(a: { lat: number; lng: number }, b: { lat: number; lng: number }, v: Viewport): boolean {
  // Quick reject: segment bbox vs rect.
  if (Math.max(a.lat, b.lat) < v.minLat || Math.min(a.lat, b.lat) > v.maxLat) return false;
  if (Math.max(a.lng, b.lng) < v.minLng || Math.min(a.lng, b.lng) > v.maxLng) return false;
  // Either endpoint inside was handled by the caller; test the four edges.
  const edges: [number, number, number, number][] = [
    [v.minLat, v.minLng, v.minLat, v.maxLng],
    [v.maxLat, v.minLng, v.maxLat, v.maxLng],
    [v.minLat, v.minLng, v.maxLat, v.minLng],
    [v.minLat, v.maxLng, v.maxLat, v.maxLng],
  ];
  const cross = (ox: number, oy: number, ax: number, ay: number, bx: number, by: number) =>
    (ax - ox) * (by - oy) - (ay - oy) * (bx - ox);
  for (const [lat1, lng1, lat2, lng2] of edges) {
    const d1 = cross(a.lat, a.lng, b.lat, b.lng, lat1, lng1);
    const d2 = cross(a.lat, a.lng, b.lat, b.lng, lat2, lng2);
    const d3 = cross(lat1, lng1, lat2, lng2, a.lat, a.lng);
    const d4 = cross(lat1, lng1, lat2, lng2, b.lat, b.lng);
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  }
  // Degenerate: segment fully spans the rect through the interior is covered
  // by edge tests; collinear touches count as visible.
  return false;
}

/** Bucketed index over static points (cities, resource nodes). */
export class GeoIndex {
  private buckets = new Map<number, Set<string>>();
  private pos = new Map<string, number>();

  private key(lat: number, lng: number): number {
    return latBucket(lat) * LNG_BUCKETS + lngBucket(lng);
  }

  insert(id: string, lat: number, lng: number) {
    this.remove(id);
    const k = this.key(lat, lng);
    if (!this.buckets.has(k)) this.buckets.set(k, new Set());
    this.buckets.get(k)!.add(id);
    this.pos.set(id, k);
  }

  remove(id: string) {
    const k = this.pos.get(id);
    if (k === undefined) return;
    this.buckets.get(k)?.delete(id);
    this.pos.delete(id);
  }

  /** Ids in all buckets overlapping the viewport (a superset — callers re-check). */
  query(v: Viewport): Set<string> {
    const out = new Set<string>();
    const bLo = latBucket(v.minLat);
    const bHi = latBucket(v.maxLat);
    const full = v.maxLng - v.minLng >= 360;
    const jLo = lngBucket(v.minLng);
    const jHi = lngBucket(v.maxLng);
    for (let i = bLo; i <= bHi; i++) {
      const collect = (j: number) => {
        const ids = this.buckets.get(i * LNG_BUCKETS + j);
        if (ids) for (const id of ids) out.add(id);
      };
      if (full) {
        for (let j = 0; j < LNG_BUCKETS; j++) collect(j);
      } else if (jLo <= jHi) {
        for (let j = jLo; j <= jHi; j++) collect(j);
      } else {
        for (let j = jLo; j < LNG_BUCKETS; j++) collect(j);
        for (let j = 0; j <= jHi; j++) collect(j);
      }
    }
    return out;
  }
}

/** Sanitize a client-supplied viewport; returns null if malformed. */
export function parseViewport(msg: {
  minLat?: unknown;
  minLng?: unknown;
  maxLat?: unknown;
  maxLng?: unknown;
}): Viewport | null {
  const minLat = Number(msg.minLat);
  const minLng = Number(msg.minLng);
  const maxLat = Number(msg.maxLat);
  const maxLng = Number(msg.maxLng);
  if (![minLat, minLng, maxLat, maxLng].every(isFinite)) return null;
  if (minLat > maxLat) return null;
  return {
    minLat: Math.max(-90, minLat),
    maxLat: Math.min(90, maxLat),
    minLng: Math.max(-540, Math.min(540, minLng)),
    maxLng: Math.max(-540, Math.min(540, maxLng)),
  };
}

export function pathBbox(points: LatLng[]): Viewport {
  let minLat = 90;
  let maxLat = -90;
  let minLng = 180;
  let maxLng = -180;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  return { minLat, maxLat, minLng, maxLng };
}
