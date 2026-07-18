/**
 * Agent SDK — a headless WorldWar client for AI agents, load harnesses and
 * research environments. Speaks the exact protocol the browser client speaks
 * (auth → welcome → state/delta folding), and exposes:
 *
 *   const c = await AgentClient.connect(url, 'bot-uid', 'EmpireName');
 *   const obs = c.observe();                 // folded, current world view
 *   const res = await c.act({ type: 'upgrade', ... });  // { ok, rttMs, error? }
 *
 * RTT semantics: every action carries a client-generated `aid`, and the
 * server answers each with exactly one correlated `ack` — sent only after the
 * action is applied AND durably journaled. rttMs is therefore the true
 * action-to-durable-result latency, immune to broadcast noise, and errors can
 * never be attributed to the wrong action. Multiple actions may be in flight.
 */
import WebSocket from 'ws';
import { trajEnabled, trajRecord } from './trajlog.ts';
import type {
  ArmyView,
  CaravanView,
  CityView,
  ClientMsg,
  NodeView,
  RoadView,
  ServerMsg,
  StateMsg,
} from '../../shared/types.ts';

export interface Observation {
  now: number;
  playerId: string;
  me: StateMsg['me'];
  world: {
    cities: CityView[];
    nodes: NodeView[];
    armies: ArmyView[];
    caravans: CaravanView[];
    roads: RoadView[];
    playerCount: number;
    /** Joinable alliances (from the last leaderboard fetch). */
    alliances: { id: string; name: string; tag: string; members: number }[];
  };
}

export interface ActResult {
  ok: boolean;
  rttMs: number;
  error?: string;
}

interface Pending {
  sentAt: number;
  resolve: (r: ActResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class AgentClient {
  ws: WebSocket;
  playerId = '';
  name: string;
  uid: string;
  /** Rolling counters for harness metrics. */
  stats = { actions: 0, errors: 0, bytes: 0, msgs: 0 };
  /** Server timestamp of the last push — staleness = Date.now() - lastNow. */
  lastNow = 0;

  private me: StateMsg['me'] | null = null;
  private store = {
    cities: new Map<string, CityView>(),
    nodes: new Map<string, NodeView>(),
    armies: new Map<string, ArmyView>(),
    caravans: new Map<string, CaravanView>(),
    roads: [] as RoadView[],
    playerCount: 0,
    alliances: [] as { id: string; name: string; tag: string; members: number }[],
  };
  private pending = new Map<string, Pending>();
  private aidSeq = 0;
  /** Random per-instance scope so reconnecting clients never collide with a
   * previous instance's action ids in the server's dedup table. */
  private aidScope = Math.random().toString(36).slice(2, 10);
  private closed = false;

  private constructor(ws: WebSocket, uid: string, name: string) {
    this.ws = ws;
    this.uid = uid;
    this.name = name;
  }

  /** Connect + authenticate with a test token (server needs ALLOW_TEST_AUTH=1). */
  static connect(url: string, uid: string, name: string, timeoutMs = 15000): Promise<AgentClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const client = new AgentClient(ws, uid, name);
      const timer = setTimeout(() => reject(new Error(`connect timeout (${uid})`)), timeoutMs);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', idToken: `test:${uid}:${uid}@agents.local`, name }));
      });
      ws.on('message', (raw) => {
        client.stats.bytes += (raw as Buffer).length;
        client.stats.msgs++;
        let msg: ServerMsg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg.type === 'welcome' && !client.playerId) {
          client.playerId = msg.playerId;
          clearTimeout(timer);
          resolve(client);
        }
        client.handle(msg);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on('close', () => {
        client.closed = true;
        client.flushPending('connection closed');
      });
    });
  }

  private handle(msg: ServerMsg) {
    if (msg.type === 'ack') {
      // IN_FLIGHT is not a final outcome — the original submission is still
      // executing; keep the pending entry and wait for the real ack.
      if (!msg.ok && msg.error === 'IN_FLIGHT') return;
      const p = this.pending.get(msg.aid);
      if (p) {
        this.pending.delete(msg.aid);
        clearTimeout(p.timer);
        if (!msg.ok) this.stats.errors++;
        p.resolve({ ok: msg.ok, rttMs: Date.now() - p.sentAt, ...(msg.error ? { error: msg.error } : {}) });
      }
      return;
    }
    if (msg.type === 'state') {
      this.lastNow = msg.now;
      this.me = msg.me;
      this.store.cities = new Map(msg.world.cities.map((c) => [c.id, c]));
      this.store.nodes = new Map(msg.world.nodes.map((n) => [n.id, n]));
      this.store.armies = new Map(msg.world.armies.map((a) => [a.id, a]));
      this.store.caravans = new Map(msg.world.caravans.map((v) => [v.id, v]));
      this.store.roads = msg.world.roads;
      this.store.playerCount = msg.world.playerCount;
    } else if (msg.type === 'delta') {
      this.lastNow = msg.now;
      this.me = msg.me;
      for (const c of msg.upsert.cities ?? []) this.store.cities.set(c.id, c);
      for (const n of msg.upsert.nodes ?? []) this.store.nodes.set(n.id, n);
      for (const a of msg.upsert.armies ?? []) this.store.armies.set(a.id, a);
      for (const v of msg.upsert.caravans ?? []) this.store.caravans.set(v.id, v);
      for (const id of msg.remove.cities ?? []) this.store.cities.delete(id);
      for (const id of msg.remove.nodes ?? []) this.store.nodes.delete(id);
      for (const id of msg.remove.armies ?? []) this.store.armies.delete(id);
      for (const id of msg.remove.caravans ?? []) this.store.caravans.delete(id);
      if (msg.roads) this.store.roads = msg.roads;
      this.store.playerCount = msg.playerCount;
    } else if (msg.type === 'leaderboard') {
      this.store.alliances = msg.alliances;
    } else if (msg.type === 'error') {
      // Uncorrelated error (auth/view or legacy path) — count it, but never
      // attribute it to a pending action; acks own that correlation.
      this.stats.errors++;
    }
  }

  /** Ask the server for the leaderboard (populates observe().world.alliances). */
  requestLeaderboard() {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify({ type: 'leaderboard' }));
  }

  private flushPending(reason: string) {
    for (const [aid, p] of this.pending) {
      this.pending.delete(aid);
      clearTimeout(p.timer);
      p.resolve({ ok: false, rttMs: Date.now() - p.sentAt, error: reason });
    }
  }

  /** Send an action; resolves on its OWN correlated ack (durable-applied). */
  act(msg: ClientMsg): Promise<ActResult> {
    const p = this.actInner(msg);
    if (trajEnabled()) {
      void p.then((r) =>
        trajRecord({
          k: 'act',
          t: Date.now(),
          u: this.uid,
          p: this.playerId,
          a: msg,
          ok: r.ok,
          ...(r.error ? { err: r.error } : {}),
          rtt: r.rttMs,
          gn: this.lastNow,
        }),
      );
    }
    return p;
  }

  private actInner(msg: ClientMsg): Promise<ActResult> {
    return new Promise((resolve) => {
      if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
        return resolve({ ok: false, rttMs: 0, error: 'not connected' });
      }
      const aid = `a${this.aidScope}-${++this.aidSeq}`;
      const sentAt = Date.now();
      // Timeouts are AMBIGUOUS (the sim may still complete the action), so
      // retry the SAME id once — server-side dedup makes that safe: we either
      // get the original outcome or trigger a genuinely fresh attempt.
      let retried = false;
      const arm = () =>
        setTimeout(() => {
          if (!this.pending.has(aid)) return;
          if (!retried && !this.closed && this.ws.readyState === WebSocket.OPEN) {
            retried = true;
            this.pending.get(aid)!.timer = arm();
            this.ws.send(JSON.stringify({ ...msg, aid }));
            return;
          }
          if (this.pending.delete(aid)) {
            this.stats.errors++;
            resolve({ ok: false, rttMs: Date.now() - sentAt, error: 'act timeout (outcome ambiguous)' });
          }
        }, 20_000);
      this.pending.set(aid, { sentAt, resolve, timer: arm() });
      this.stats.actions++;
      this.ws.send(JSON.stringify({ ...msg, aid }));
    });
  }

  /** Subscribe the server to a viewport (fire-and-forget, like the real client). */
  setView(minLat: number, minLng: number, maxLat: number, maxLng: number) {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'view', minLat, minLng, maxLat, maxLng }));
    }
  }

  observe(): Observation {
    return {
      now: this.lastNow,
      playerId: this.playerId,
      me: this.me ?? {
        playerId: this.playerId,
        name: this.name,
        cities: [],
        capitalId: null,
        newCity: null,
        cityRoads: [],
        supplyRoutes: [],
        diplo: { relations: [], incoming: [], outgoing: [], oathbreakerUntil: 0 },
        alliance: null,
        chat: [],
        orders: [],
        reports: [],
      },
      world: {
        cities: [...this.store.cities.values()],
        nodes: [...this.store.nodes.values()],
        armies: [...this.store.armies.values()],
        caravans: [...this.store.caravans.values()],
        roads: this.store.roads,
        playerCount: this.store.playerCount,
        alliances: this.store.alliances,
      },
    };
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closing */
    }
  }
}
