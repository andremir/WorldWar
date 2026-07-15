/**
 * Pathfinding worker (Option A+ 2d): runs land-grid A* off the sim thread.
 * Each worker builds its own copy of the (deterministic) land grid at boot.
 * findPath is a pure function of its arguments, so a worker result is
 * identical to an inline computation — WAL replay stays deterministic by
 * simply recomputing inline.
 */
import { parentPort } from 'node:worker_threads';
import { findPath } from './landgrid.ts';

export interface PathQuery {
  id: number;
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  mode: 'land' | 'any';
}

parentPort!.on('message', (q: PathQuery) => {
  const route = findPath(q.fromLat, q.fromLng, q.toLat, q.toLng, q.mode);
  parentPort!.postMessage({ id: q.id, route });
});

parentPort!.postMessage({ id: -1, route: null }); // grid built — ready
