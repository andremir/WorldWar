// Land/water model of the real Earth on a 0.25° grid, built from Natural Earth
// 50m land polygons (public domain, bundled in the world-atlas npm package),
// plus A* pathfinding over the grid for armies, ships, and caravans.
import { createRequire } from 'node:module';
import { feature } from 'topojson-client';
import type { MultiPolygon, Polygon } from 'geojson';
import { haversineKm } from './defs.ts';

const require = createRequire(import.meta.url);

export const CELL_DEG = 0.25;
export const COLS = Math.round(360 / CELL_DEG); // 1440
export const ROWS = Math.round(180 / CELL_DEG); // 720

// 1 = land, 0 = water
const grid = new Uint8Array(COLS * ROWS);

// Straits and canals that are narrower than the grid resolution but must stay
// navigable (and, for the canals, sever the land route — a real chokepoint map).
const CHANNELS: [number, number, number, number][] = [
  [36.05, -5.9, 35.8, -5.3], // Gibraltar
  [51.1, 1.2, 50.8, 1.9], // Dover
  [41.4, 28.8, 40.8, 29.4], // Bosphorus
  [40.5, 26.2, 40.0, 26.6], // Dardanelles
  [31.3, 32.3, 29.8, 32.6], // Suez Canal
  [9.4, -80.0, 8.8, -79.4], // Panama Canal
  [66.5, -170.5, 65.5, -168.0], // Bering Strait
  [1.6, 102.4, 1.1, 103.9], // Malacca (narrowest part)
  [26.8, 56.0, 26.2, 56.9], // Hormuz
  [13.0, 43.1, 12.4, 43.5], // Bab-el-Mandeb
  [56.2, 12.5, 55.7, 12.9], // Øresund
  [34.4, 132.0, 33.8, 130.8], // Kanmon/Shimonoseki area
];

function buildGrid() {
  const topo = require('world-atlas/land-50m.json');
  const land = feature(topo, topo.objects.land) as unknown as {
    type: string;
    geometry?: MultiPolygon | Polygon;
    features?: { geometry: MultiPolygon | Polygon }[];
  };
  const geometries = land.features ? land.features.map((f) => f.geometry) : [land.geometry!];
  const polys: number[][][][] = geometries.flatMap((g) =>
    g.type === 'MultiPolygon' ? (g.coordinates as number[][][][]) : [g.coordinates as number[][][]],
  );

  // Scanline fill with even-odd parity per row of cell centers. Edges are
  // binned per row in one pass so 50m detail stays fast.
  const rowCrossings: number[][] = Array.from({ length: ROWS }, () => []);
  const rowOfLat = (lat: number) => (90 - CELL_DEG / 2 - lat) / CELL_DEG;
  for (const poly of polys) {
    for (const ring of poly) {
      for (let i = 0; i < ring.length - 1; i++) {
        const [x1, y1] = ring[i];
        const [x2, y2] = ring[i + 1];
        if (y1 === y2) continue;
        const rLo = Math.max(0, Math.ceil(Math.min(rowOfLat(y1), rowOfLat(y2))));
        const rHi = Math.min(ROWS - 1, Math.floor(Math.max(rowOfLat(y1), rowOfLat(y2))));
        for (let r = rLo; r <= rHi; r++) {
          const lat = 90 - CELL_DEG / 2 - r * CELL_DEG;
          if (y1 > lat !== y2 > lat) {
            rowCrossings[r].push(x1 + ((lat - y1) / (y2 - y1)) * (x2 - x1));
          }
        }
      }
    }
  }
  for (let r = 0; r < ROWS; r++) {
    const crossings = rowCrossings[r].sort((a, b) => a - b);
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const from = Math.max(0, Math.ceil((crossings[k] + 180 - CELL_DEG / 2) / CELL_DEG));
      const to = Math.min(COLS - 1, Math.floor((crossings[k + 1] + 180 - CELL_DEG / 2) / CELL_DEG));
      for (let c = from; c <= to; c++) grid[r * COLS + c] = 1;
    }
  }

  // Carve channels: walk each line and clear a 1-cell-wide water lane.
  for (const [lat1, lng1, lat2, lng2] of CHANNELS) {
    const steps = Math.ceil(haversineKm(lat1, lng1, lat2, lng2) / 10);
    for (let i = 0; i <= steps; i++) {
      const lat = lat1 + ((lat2 - lat1) * i) / steps;
      const lng = lng1 + ((lng2 - lng1) * i) / steps;
      const { r, c } = cellOf(lat, lng);
      grid[r * COLS + c] = 0;
    }
  }
}

export function cellOf(lat: number, lng: number): { r: number; c: number } {
  const r = Math.min(ROWS - 1, Math.max(0, Math.floor((90 - lat) / CELL_DEG)));
  let c = Math.floor((lng + 180) / CELL_DEG);
  c = ((c % COLS) + COLS) % COLS;
  return { r, c };
}

export function centerOf(r: number, c: number): { lat: number; lng: number } {
  return {
    lat: 90 - CELL_DEG / 2 - r * CELL_DEG,
    lng: -180 + CELL_DEG / 2 + c * CELL_DEG,
  };
}

buildGrid();

export function isLand(lat: number, lng: number): boolean {
  const { r, c } = cellOf(lat, lng);
  return grid[r * COLS + c] === 1;
}

export function isWater(lat: number, lng: number): boolean {
  return !isLand(lat, lng);
}

/** Does the straight segment A→B pass over any water? (samples ~every 25 km). */
export function segmentCrossesWater(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): boolean {
  const steps = Math.max(1, Math.ceil(haversineKm(lat1, lng1, lat2, lng2) / 25));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (isWater(lat1 + (lat2 - lat1) * t, lng1 + (lng2 - lng1) * t)) return true;
  }
  return false;
}

/** Is there a water cell within `radius` cells? (harbor / coastal checks) */
export function nearWater(lat: number, lng: number, radius = 3): boolean {
  const { r, c } = cellOf(lat, lng);
  for (let dr = -radius; dr <= radius; dr++) {
    for (let dc = -radius; dc <= radius; dc++) {
      const rr = r + dr;
      if (rr < 0 || rr >= ROWS) continue;
      const cc = (((c + dc) % COLS) + COLS) % COLS;
      if (grid[rr * COLS + cc] === 0) return true;
    }
  }
  return false;
}

/** Nearest water coordinate within `radius` cells, for placing fishing grounds. */
export function nearestWaterPoint(
  lat: number,
  lng: number,
  radius = 8,
): { lat: number; lng: number } | null {
  const { r, c } = cellOf(lat, lng);
  const idx = snap(r, c, (i) => grid[i] === 0, radius);
  if (idx === null) return null;
  return centerOf(Math.floor(idx / COLS), idx % COLS);
}

/** Nearest cell matching the terrain predicate, spiraling out; null if none within maxRadius. */
function snap(r: number, c: number, allow: (idx: number) => boolean, maxRadius = 6): number | null {
  for (let radius = 0; radius <= maxRadius; radius++) {
    for (let dr = -radius; dr <= radius; dr++) {
      for (let dc = -radius; dc <= radius; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== radius) continue;
        const rr = r + dr;
        if (rr < 0 || rr >= ROWS) continue;
        const cc = (((c + dc) % COLS) + COLS) % COLS;
        const idx = rr * COLS + cc;
        if (allow(idx)) return idx;
      }
    }
  }
  return null;
}

export interface PathResult {
  /** Waypoints including exact start and end coordinates. */
  waypoints: { lat: number; lng: number; water: boolean }[];
}

/**
 * A* over the grid. `mode`:
 *  - 'land'  : land cells only (armies without ships)
 *  - 'any'   : land and water (armies with galleys, caravans)
 * Returns null if no route exists.
 */
export function findPath(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  mode: 'land' | 'any',
  /** Optional A* expansion budget: exceeded = treated as unreachable. Used by
   * cheap reachability checks so "no route exists" can't sweep a continent. */
  maxIterations = 2_000_000,
): PathResult | null {
  const allow = (idx: number) => (mode === 'any' ? true : grid[idx] === 1);
  const from = cellOf(fromLat, fromLng);
  const to = cellOf(toLat, toLng);
  let start = from.r * COLS + from.c;
  let goal = to.r * COLS + to.c;
  if (!allow(start)) start = snap(from.r, from.c, allow) ?? -1;
  if (!allow(goal)) goal = snap(to.r, to.c, allow) ?? -1;
  if (start < 0 || goal < 0) return null;

  if (start === goal) {
    return {
      waypoints: [
        { lat: fromLat, lng: fromLng, water: grid[start] === 0 },
        { lat: toLat, lng: toLng, water: grid[goal] === 0 },
      ],
    };
  }

  const goalPos = centerOf(Math.floor(goal / COLS), goal % COLS);
  const gScore = new Map<number, number>();
  const cameFrom = new Map<number, number>();
  // Binary min-heap of [f, node]
  const heap: [number, number][] = [[0, start]];
  gScore.set(start, 0);
  const pop = (): [number, number] | undefined => {
    if (!heap.length) return undefined;
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const rr = 2 * i + 2;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (rr < heap.length && heap[rr][0] < heap[m][0]) m = rr;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  };
  const push = (f: number, node: number) => {
    heap.push([f, node]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };

  const kmPerCellLat = 111.2 * CELL_DEG;
  let found = false;
  let iterations = 0;
  while (heap.length) {
    if (++iterations > maxIterations) break; // budget/safety valve
    const [, current] = pop()!;
    if (current === goal) {
      found = true;
      break;
    }
    const g = gScore.get(current)!;
    const r = Math.floor(current / COLS);
    const c = current % COLS;
    const lat = 90 - CELL_DEG / 2 - r * CELL_DEG;
    const kmPerCellLng = kmPerCellLat * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const rr = r + dr;
        if (rr < 0 || rr >= ROWS) continue;
        const cc = (((c + dc) % COLS) + COLS) % COLS;
        const idx = rr * COLS + cc;
        if (!allow(idx)) continue;
        // No corner-cutting: a diagonal move needs both orthogonal cells passable,
        // so armies can't hop across one-cell straits.
        if (dr !== 0 && dc !== 0) {
          const side1 = r * COLS + cc;
          const side2 = rr * COLS + c;
          if (!allow(side1) || !allow(side2)) continue;
        }
        const stepKm = Math.hypot(dr * kmPerCellLat, dc * kmPerCellLng);
        const tentative = g + stepKm;
        if (tentative < (gScore.get(idx) ?? Infinity)) {
          gScore.set(idx, tentative);
          cameFrom.set(idx, current);
          const pos = centerOf(rr, cc);
          push(tentative + haversineKm(pos.lat, pos.lng, goalPos.lat, goalPos.lng), idx);
        }
      }
    }
  }
  if (!found) return null;

  // Reconstruct, then keep only direction-change waypoints to slim the path.
  const cells: number[] = [goal];
  let cur = goal;
  while (cur !== start) {
    cur = cameFrom.get(cur)!;
    cells.push(cur);
  }
  cells.reverse();

  const pts = cells.map((idx) => {
    const pos = centerOf(Math.floor(idx / COLS), idx % COLS);
    return { lat: pos.lat, lng: pos.lng, water: grid[idx] === 0 };
  });
  const slim: typeof pts = [];
  for (let i = 0; i < pts.length; i++) {
    if (i === 0 || i === pts.length - 1) {
      slim.push(pts[i]);
      continue;
    }
    const prev = pts[i - 1];
    const next = pts[i + 1];
    const dir1 = Math.atan2(pts[i].lat - prev.lat, pts[i].lng - prev.lng);
    const dir2 = Math.atan2(next.lat - pts[i].lat, next.lng - pts[i].lng);
    if (Math.abs(dir1 - dir2) > 1e-6 || pts[i].water !== next.water) slim.push(pts[i]);
  }
  // Use the exact endpoints instead of cell centers.
  slim[0] = { lat: fromLat, lng: fromLng, water: slim[0].water };
  slim[slim.length - 1] = { lat: toLat, lng: toLng, water: slim[slim.length - 1].water };
  return { waypoints: slim };
}
