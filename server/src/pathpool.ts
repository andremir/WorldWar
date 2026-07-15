/**
 * Worker pool for land-grid pathfinding (Option A+ 2d). Queries round-robin
 * across N workers; if the pool isn't available (boot failure), find()
 * resolves to undefined and callers fall back to inline A*.
 */
import { Worker } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PathResult } from './landgrid.ts';

const WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'pathworker.ts');

interface Query {
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  mode: 'land' | 'any';
}

export class PathPool {
  private workers: Worker[] = [];
  private next = 0;
  private seq = 0;
  private pending = new Map<number, (route: PathResult | null) => void>();

  constructor(size: number) {
    for (let i = 0; i < size; i++) {
      try {
        const w = new Worker(WORKER_FILE, { execArgv: ['--import', 'tsx'] });
        w.on('message', (m: { id: number; route: PathResult | null }) => {
          const waiter = this.pending.get(m.id);
          if (waiter) {
            this.pending.delete(m.id);
            waiter(m.route);
          }
        });
        w.on('error', (err) => {
          console.error('Path worker died:', err.message);
          this.workers = this.workers.filter((x) => x !== w);
        });
        this.workers.push(w);
      } catch (err) {
        console.error('Path worker failed to start:', err);
      }
    }
  }

  get size(): number {
    return this.workers.length;
  }

  /** Resolves undefined when no worker is available — caller computes inline. */
  find(q: Query): Promise<PathResult | null | undefined> {
    if (!this.workers.length) return Promise.resolve(undefined);
    const w = this.workers[this.next++ % this.workers.length];
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      w.postMessage({ id, ...q });
      setTimeout(() => {
        if (this.pending.delete(id)) resolve(undefined); // stuck worker → inline fallback
      }, 5000);
    });
  }

  async terminate() {
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}
