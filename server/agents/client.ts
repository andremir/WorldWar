/**
 * Agent SDK — a headless WorldWar client for AI agents, load harnesses and
 * research environments. Speaks the exact protocol the browser client speaks
 * (auth → welcome → state/delta folding), and exposes:
 *
 *   const c = await AgentClient.connect(url, 'bot-uid', 'EmpireName');
 *   const obs = c.observe();                 // folded, current world view
 *   const res = await c.act({ type: 'upgrade', ... });  // { ok, rttMs, error? }
 *
 * RTT semantics: an accepted action triggers an immediate actor push, so
 * act() resolves on the FIRST server push (or error) after sending — a good
 * proxy for action-to-feedback latency. One action is in flight at a time per
 * client (extra acts queue), which mirrors how personas think anyway.
 */
import WebSocket from 'ws';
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
  };
  private pending: Pending | null = null;
  private queue: { msg: ClientMsg; resolve: (r: ActResult) => void }[] = [];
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
    if (msg.type === 'state') {
      this.lastNow = msg.now;
      this.me = msg.me;
      this.store.cities = new Map(msg.world.cities.map((c) => [c.id, c]));
      this.store.nodes = new Map(msg.world.nodes.map((n) => [n.id, n]));
      this.store.armies = new Map(msg.world.armies.map((a) => [a.id, a]));
      this.store.caravans = new Map(msg.world.caravans.map((v) => [v.id, v]));
      this.store.roads = msg.world.roads;
      this.store.playerCount = msg.world.playerCount;
      this.settle({ ok: true });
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
      this.settle({ ok: true });
    } else if (msg.type === 'error') {
      this.stats.errors++;
      this.settle({ ok: false, error: msg.message });
    }
  }

  private settle(outcome: { ok: boolean; error?: string }) {
    if (!this.pending) return;
    const p = this.pending;
    this.pending = null;
    p.resolve({ ...outcome, rttMs: Date.now() - p.sentAt });
    this.drain();
  }

  private drain() {
    if (this.pending || !this.queue.length) return;
    const next = this.queue.shift()!;
    this.dispatch(next.msg, next.resolve);
  }

  private dispatch(msg: ClientMsg, resolve: (r: ActResult) => void) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return resolve({ ok: false, rttMs: 0, error: 'not connected' });
    }
    this.pending = { sentAt: Date.now(), resolve };
    this.stats.actions++;
    this.ws.send(JSON.stringify(msg));
    // Safety valve: never hang an agent on a lost response.
    setTimeout(() => {
      if (this.pending?.resolve === resolve) this.settle({ ok: false, error: 'act timeout' });
    }, 20_000);
  }

  private flushPending(reason: string) {
    this.settle({ ok: false, error: reason });
    for (const q of this.queue.splice(0)) q.resolve({ ok: false, rttMs: 0, error: reason });
  }

  /** Send an action; resolves on the first push (or error) that follows. */
  act(msg: ClientMsg): Promise<ActResult> {
    return new Promise((resolve) => {
      if (this.pending) this.queue.push({ msg, resolve });
      else this.dispatch(msg, resolve);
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
        reports: [],
      },
      world: {
        cities: [...this.store.cities.values()],
        nodes: [...this.store.nodes.values()],
        armies: [...this.store.armies.values()],
        caravans: [...this.store.caravans.values()],
        roads: this.store.roads,
        playerCount: this.store.playerCount,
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
