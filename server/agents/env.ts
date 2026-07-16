/**
 * WorldWarEnv — a Gym-style research environment (Tier 4).
 *
 * Each env owns a DEDICATED throwaway server process (fresh world, own WAL,
 * high game speed), so episodes are isolated and reproducible; the WAL of an
 * episode IS its action dataset (see export-episode.mjs).
 *
 *   const env = new WorldWarEnv({ players: 4 });
 *   let obs = await env.reset();
 *   ({ obs, rewards, done } = await env.step(actions));  // actions: (ClientMsg|null)[]
 *   await env.close();
 *
 * step() applies one action per player, lets the world run for epochMs of
 * real time (game time = epochMs × gameSpeed), then returns fresh
 * observations and DELTA rewards (change in score since the last step).
 */
import { type ChildProcess, fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientMsg } from '../../shared/types.ts';
import { buildingCost, SHIP_COST, UNITS } from '../src/defs.ts';
import { AgentClient, type Observation } from './client.ts';
import { encodeObs } from './policy.ts';
import { r3, trajEnabled, trajRecord } from './trajlog.ts';

const SERVER_ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts');

export interface RewardWeights {
  /** Per unit of stockpiled resources (all four kinds). */
  resources: number;
  cities: number;
  outposts: number;
  /** Per unit of army headcount (garrisons). */
  units: number;
  /** Per building LEVEL across the empire — investment must not read as loss. */
  buildings: number;
  /** Added to the reward EVERY step while ≥1 city survives (not part of the
   * score — a constant score term would cancel in delta rewards). */
  survival: number;
}

const DEFAULT_WEIGHTS: RewardWeights = {
  resources: 0.001,
  cities: 25,
  outposts: 5,
  units: 0.5,
  buildings: 3,
  survival: 1,
};

export interface EnvOptions {
  players?: number;
  gameSpeed?: number;
  /** Deterministic episodes: sim advances only via explicit /advance calls. */
  logical?: boolean;
  /** Step length in GAME-HOURS (logical time) — preferred over epochMs. */
  epochGameHours?: number;
  epochMs?: number;
  maxSteps?: number;
  port?: number;
  rewardWeights?: Partial<RewardWeights>;
  /** Auto-found spread-out capitals on reset so episodes start comparable. */
  autoFound?: boolean;
  /** Keep the episode directory (world snapshot + WAL) after close() so the
   * episode can be exported as a dataset (export-episode.mjs). */
  preserveArtifacts?: boolean;
}

/** Deterministic, far-apart capital sites (all land). */
const SPAWNS: [number, number][] = [
  [40.4, -3.7], // Madrid
  [48.8, 2.3], // Paris
  [52.4, 16.9], // Poznań
  [39.9, 32.8], // Ankara
  [45.4, 10.9], // Verona
  [50.4, 30.5], // Kyiv
  [36.7, 3.0], // Algiers
  [30.0, 31.2], // Cairo
];

export class WorldWarEnv {
  readonly n: number;
  readonly gameSpeed: number;
  readonly epochMs: number;
  readonly maxSteps: number;
  readonly weights: RewardWeights;
  /** Current episode's server port. OS-assigned per reset() unless pinned via
   * opts.port — a fixed random range collides when several envs run at once
   * (arena + gym bridge), silently cross-connecting their worlds. */
  port: number;
  private readonly portPinned: number | null;
  readonly autoFound: boolean;
  /** Paths of the current episode's artifacts (world snapshot + WAL). */
  worldFile = '';
  walFile = '';

  private server: ChildProcess | null = null;
  private episodeDir: string | null = null;
  /** Logical-clock mode: the server only advances via explicit /advance —
   * observations no longer depend on OS timers or publication phase. */
  readonly logical: boolean;
  readonly preserveArtifacts: boolean;
  private clients: AgentClient[] = [];
  private lastScores: number[] = [];
  private steps = 0;

  constructor(opts: EnvOptions = {}) {
    this.n = opts.players ?? 4;
    this.gameSpeed = opts.gameSpeed ?? 5000;
    this.epochMs = opts.epochGameHours
      ? Math.max(100, Math.round((opts.epochGameHours * 3_600_000) / this.gameSpeed))
      : (opts.epochMs ?? 1500);
    this.maxSteps = opts.maxSteps ?? 100;
    this.weights = { ...DEFAULT_WEIGHTS, ...opts.rewardWeights };
    this.portPinned = opts.port ?? null;
    this.port = this.portPinned ?? 0; // real port leased in reset()
    this.autoFound = opts.autoFound ?? true;
    this.logical = opts.logical ?? false;
    this.preserveArtifacts = opts.preserveArtifacts ?? false;
  }

  /** ASSET-AWARE net worth: assets keep their value while in motion or in
   * queues. Counts city stock, garrisons, buildings, ships (home, transit,
   * under construction), outposts + their stock, armies in flight (+loot),
   * caravan cargo/escorts, market escrow, and resources paid into build/
   * training queues. Known residual: road capital is not priced. Without
   * these terms, dispatch/investment reads as destruction — which rewards
   * turtling and fabricates "war doesn't pay" (review findings, 2026-07-16). */
  score(obs: Observation): number {
    const w = this.weights;
    let s = 0;
    for (const c of obs.me.cities) {
      s += w.cities;
      s += (c.resources.food + c.resources.wood + c.resources.stone + c.resources.gold) * w.resources;
      s += (c.units.militia + c.units.knight + c.units.catapult + c.units.galley) * w.units;
      // Net worth, not just liquidity: built levels are invested wealth.
      s += Object.values(c.buildings).reduce((x, lv) => x + lv, 0) * w.buildings;
      s += c.merchantShips * w.units;
    }
    for (const n of obs.world.nodes) {
      if (n.outpost?.ownerId !== obs.playerId) continue;
      s += w.outposts;
      // Harvested goods sitting at the outpost are owned wealth in transit.
      s += n.outpost.stock * w.resources;
    }
    // Queued investments: resources already PAID into upgrades, training and
    // shipbuilding still exist as value — finishing a queue must not read as
    // wealth appearing from nowhere, nor starting one as destruction.
    for (const c of obs.me.cities) {
      if (c.buildQueue) {
        const cost = buildingCost(c.buildQueue.building, c.buildQueue.toLevel);
        s += (cost.food + cost.wood + cost.stone + cost.gold) * w.resources;
      }
      for (const job of c.trainQueue) {
        const u = UNITS[job.unit].cost;
        s += (u.food + u.wood + u.stone + u.gold) * job.count * w.resources;
      }
      if (c.shipBuild) {
        s += (SHIP_COST.food + SHIP_COST.wood + SHIP_COST.stone + SHIP_COST.gold) * c.shipBuild.count * w.resources;
      }
    }
    // Armies in flight: the units still exist, and so does their loot.
    for (const a of obs.world.armies) {
      if (a.ownerId !== obs.playerId || !a.units) continue;
      s += (a.units.militia + a.units.knight + a.units.catapult + a.units.galley) * w.units;
      s += (a.lootTotal ?? 0) * w.resources;
    }
    // Caravans in flight: cargo, escorts, and the ships carrying them.
    for (const c of obs.world.caravans) {
      if (c.ownerId !== obs.playerId) continue;
      s += c.cargoTotal * w.resources;
      s += c.escortTotal * w.units;
      s += (c.ships ?? 0) * w.units;
    }
    // Market escrow is wealth committed, not destroyed: sells hold goods,
    // buys hold gold at the limit price.
    for (const o of obs.me.orders ?? []) {
      s += (o.side === 'sell' ? o.qty : o.qty * o.price) * w.resources;
    }
    return s;
  }

  /** Lease an OS-assigned free port (bind :0, read it back, release). */
  private static freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        if (addr === null || typeof addr === 'string') return reject(new Error('no port from probe'));
        probe.close(() => resolve(addr.port));
      });
    });
  }

  async reset(): Promise<Observation[]> {
    // The leased-port pattern has a TOCTOU window: two concurrent envs can
    // occasionally collide (EADDRINUSE → child exits 1). One retry with a
    // fresh lease absorbs it — observed once per ~1,200 episodes.
    try {
      return await this.resetInner();
    } catch (err) {
      if (this.portPinned !== null) throw err;
      console.error(`env reset failed (${err instanceof Error ? err.message : err}) — retrying with a fresh port`);
      return await this.resetInner();
    }
  }

  private async resetInner(): Promise<Observation[]> {
    await this.close();
    this.port = this.portPinned ?? (await WorldWarEnv.freePort());
    const dir = mkdtempSync(join(tmpdir(), 'worldwar-env-'));
    this.episodeDir = dir;
    this.worldFile = join(dir, 'world.json');
    this.walFile = join(dir, 'wal.log');
    let serverDied: string | null = null;
    this.server = fork(SERVER_ENTRY, {
      env: {
        ...process.env,
        PORT: String(this.port),
        GAME_SPEED: String(this.gameSpeed),
        ALLOW_TEST_AUTH: '1',
        WORLD_FILE: this.worldFile,
        WAL_FILE: this.walFile,
        GATEWAYS: '1',
        PATH_WORKERS: '0',
        METRICS: '',
        ...(this.logical ? { LOGICAL_TIME: '1' } : {}),
      },
      stdio: 'ignore',
    });

    this.server.once('exit', (code, signal) => {
      serverDied = `env server exited early (code=${code} signal=${signal})`;
    });

    // Wait for the server to accept connections.
    const url = `ws://localhost:${this.port}`;
    const deadline = Date.now() + 30_000;
    for (let i = 0; i < this.n; i++) {
      for (;;) {
        if (serverDied) throw new Error(serverDied);
        try {
          this.clients[i] = await AgentClient.connect(url, `env${i}`, `Env${i}`, 4000);
          break;
        } catch (err) {
          if (Date.now() > deadline) throw new Error(`env server did not come up: ${err}`);
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }

    if (this.autoFound) {
      await Promise.all(
        this.clients.map((c, i) =>
          c.act({ type: 'found', lat: SPAWNS[i % SPAWNS.length][0], lng: SPAWNS[i % SPAWNS.length][1], cityName: `Env${i} City` }),
        ),
      );
      // Realistic information sets: each agent sees a REGION around its
      // capital, not the whole world (a null viewport = omniscience, which
      // makes exposure graphs trivially complete — review finding).
      this.clients.forEach((c, i) => {
        const [lat, lng] = SPAWNS[i % SPAWNS.length];
        c.setView(lat - 6, lng - 8, lat + 6, lng + 8);
      });
      if (this.logical) {
        // Publish the founded world so first observations are complete.
        await this.advance(0);
      } else {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    this.steps = 0;
    const obs = this.clients.map((c) => c.observe());
    this.lastScores = obs.map((o) => this.score(o));
    return obs;
  }

  async step(
    actions: (ClientMsg | null)[],
    /** Macro indices behind each action, when the caller chose via the macro
     * menu — offline RL needs the index, not just the action type. */
    actionIdx?: (number | null)[],
  ): Promise<{ obs: Observation[]; rewards: number[]; done: boolean; rejected: boolean[] }> {
    // Keep the ack results: a learner must be able to tell a rejected action
    // from a legitimate no-op, or the server's "no" is invisible to it.
    const results = await Promise.all(actions.map((a, i) => (a ? this.clients[i].act(a) : Promise.resolve(null))));
    const rejected = results.map((r) => (r ? !r.ok : false));
    if (this.logical) {
      // Deterministic epoch: the sim advances exactly epochMs; advance() is a
      // barrier that returns only after every client holds the new state.
      await this.advance(this.epochMs);
    } else {
      await new Promise((r) => setTimeout(r, this.epochMs));
    }
    this.steps++;
    const obs = this.clients.map((c) => c.observe());
    const scores = obs.map((o) => this.score(o));
    // Delta reward + a per-step survival bonus (added here, NOT in score():
    // a constant score term would difference away to zero).
    const rewards = scores.map(
      (s, i) => s - (this.lastScores[i] ?? 0) + (obs[i].me.cities.length > 0 ? this.weights.survival : 0),
    );
    this.lastScores = scores;
    const done = this.steps >= this.maxSteps;
    if (trajEnabled()) {
      for (let i = 0; i < obs.length; i++) {
        trajRecord(
          {
            k: 'step',
            t: Date.now(),
            gn: obs[i].now, // server clock — shared timeline with WAL/ledger/acts
            i,
            p: obs[i].playerId,
            n: this.steps,
            o: r3(encodeObs(obs[i])),
            a: actions[i] ? actions[i]!.type : null,
            ...(actionIdx?.[i] != null ? { ai: actionIdx[i] } : {}),
            r: Math.round(rewards[i] * 1000) / 1000,
            d: done,
            ...(rejected[i] ? { rej: true } : {}),
          },
          true,
        );
      }
    }
    return { obs, rewards, done, rejected };
  }

  /** Final absolute scores (not deltas) — for leaderboards. */
  finalScores(): number[] {
    return this.clients.map((c) => this.score(c.observe()));
  }

  /** Logical mode: step the child sim exactly `ms`, publish once, and BLOCK
   * until every client has received a state stamped with the new logical now
   * — a real barrier, not a sleep, so observations are phase-independent. */
  private async advance(ms: number) {
    const res = await fetch(`http://127.0.0.1:${this.port + 1}/advance`, {
      method: 'POST',
      body: JSON.stringify({ ms }),
      signal: AbortSignal.timeout(30_000),
    });
    const { now } = (await res.json()) as { now: number };
    const deadline = Date.now() + 10_000;
    while (this.clients.some((c) => c.lastNow < now)) {
      if (Date.now() > deadline) throw new Error('publication barrier timed out');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async close() {
    for (const c of this.clients) c.close();
    this.clients = [];
    if (this.server) {
      const srv = this.server;
      this.server = null;
      srv.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (!srv.killed) srv.kill('SIGKILL');
    }
    // Throwaway worlds are throwaway: reap the episode directory (a long
    // study leaks thousands of them otherwise) — unless the caller wants the
    // world/WAL kept as an exportable dataset.
    if (this.episodeDir && !this.preserveArtifacts) {
      try {
        rmSync(this.episodeDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      this.episodeDir = null;
    }
  }
}
