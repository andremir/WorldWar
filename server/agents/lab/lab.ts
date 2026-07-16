/**
 * The LAB — a web control room for the WorldWar research stack.
 *
 *   npm run lab        (→ http://127.0.0.1:4600)
 *
 * Launch any experiment method from a form instead of CLI flags; runs queue
 * under a concurrency cap or can be scheduled for later; a managed TEST GAME
 * SERVER can be started/stopped from the UI; live charts stream from MLflow
 * through a small proxy (no CORS pain, no manual refresh); history persists
 * across Lab restarts and past runs can be overlaid for comparison.
 *
 * Binds to 127.0.0.1 — when this ships to a cloud box it must sit behind the
 * same admin gate as the game's admin panel.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LAB_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(LAB_DIR, '..', '..');

/** Kill a spawned experiment/server's whole process GROUP — signalling the
 * npx wrapper alone leaves tsx/node/forked sims alive, contaminating later
 * studies. Spawns are detached so each owns a group. */
function killTree(child: ChildProcess | null | undefined, sig: NodeJS.Signals = 'SIGTERM') {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
  }
}

// Secrets (ANTHROPIC_API_KEY, …) live in server/.env — gitignored, same file
// the game server uses. Real environment variables take precedence.
try {
  for (const line of readFileSync(join(SERVER_DIR, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {
  /* no .env — fine */
}
const RESULTS_DIR = join(LAB_DIR, '..', 'results');
const STATE_FILE = join(RESULTS_DIR, 'lab-state.json');
const PORT = Number(process.env.LAB_PORT ?? 4600);
const MLFLOW = (process.env.MLFLOW_TRACKING_URI ?? 'http://127.0.0.1:5005').replace(/\/$/, '');
const MAX_CONCURRENT = Number(process.env.LAB_MAX_CONCURRENT ?? 2);

// ---- method registry: adding a paradigm = adding an entry ----

interface ParamSpec {
  key: string;
  label: string;
  type: 'number' | 'select' | 'text' | 'checkbox';
  default: unknown;
  options?: string[];
  help?: string;
}

interface MethodSpec {
  id: string;
  title: string;
  icon: string;
  desc: string;
  mlflowExperiment: string;
  /** Metric keys the live charts should draw (in order). */
  charts: string[];
  params: ParamSpec[];
  needsTestServer?: boolean;
  enabled?: () => { ok: boolean; reason?: string };
  command: (p: Record<string, unknown>) => { cmd: string; args: string[]; cwd?: string };
}

const genomeFile = join(RESULTS_DIR, 'best-genome.json');
const brainFile = join(RESULTS_DIR, 'dqn.json');

const METHODS: MethodSpec[] = [
  {
    id: 'swarm',
    title: 'Persona swarm',
    icon: '🐝',
    desc: 'Load & behavior study: rule/goal agents play a real server. Finds user limits and world dynamics (Gini, war intensity, land scarcity).',
    mlflowExperiment: 'worldwar-swarm',
    charts: ['rtt_p95', 'srv_tick_p95', 'srv_pub_p95', 'stale_p95', 'goals_completed', 'gini', 'armies', 'srv_rss_mb', 'land_fails', 'betrayals'],
    needsTestServer: true,
    params: [
      { key: 'agents', label: 'Agents', type: 'number', default: 300 },
      { key: 'stage', label: 'Duration (s)', type: 'number', default: 600 },
      { key: 'mode', label: 'Mode', type: 'select', default: 'mixed', options: ['mixed', 'goals', 'instinct'] },
    ],
    command: (p) => ({
      cmd: 'npx',
      args: ['tsx', 'agents/swarm.ts', '--url', `ws://localhost:${testServer.port}`, '--ramp', String(p.agents), '--stage', String(p.stage), '--mode', String(p.mode)],
    }),
  },
  {
    id: 'arena',
    title: 'Arena tournament',
    icon: '🏟',
    desc: 'Cross-paradigm league: personas, goal ladder, random, evolved genome and trained DQN fight in shared worlds. Seat-rotated leaderboard.',
    mlflowExperiment: 'worldwar-arena',
    charts: [],
    params: [
      { key: 'episodes', label: 'Episodes', type: 'number', default: 6 },
      { key: 'steps', label: 'Steps/episode', type: 'number', default: 40 },
      { key: 'genome', label: 'Include evolved genome', type: 'checkbox', default: true, help: 'needs a completed Evolution run' },
      { key: 'brain', label: 'Include trained DQN', type: 'checkbox', default: true, help: 'needs a completed DQN training' },
    ],
    command: (p) => ({
      cmd: 'npx',
      args: [
        'tsx', 'agents/arena.ts', '--episodes', String(p.episodes), '--steps', String(p.steps),
        ...(p.genome && existsSync(genomeFile) ? ['--genome', genomeFile] : []),
        ...(p.brain && existsSync(brainFile) ? ['--brain', brainFile] : []),
      ],
    }),
  },
  {
    id: 'evolve',
    title: 'Evolution',
    icon: '🧬',
    desc: 'Genetic algorithm breeds macro-policy personalities by tournament survival. Champion genome feeds the Arena.',
    mlflowExperiment: 'worldwar-evolve',
    charts: ['best', 'mean'],
    params: [
      { key: 'pop', label: 'Population', type: 'number', default: 12 },
      { key: 'generations', label: 'Generations', type: 'number', default: 5 },
      { key: 'steps', label: 'Steps/episode', type: 'number', default: 30 },
    ],
    command: (p) => ({
      cmd: 'npx',
      args: ['tsx', 'agents/evolve.ts', '--pop', String(p.pop), '--generations', String(p.generations), '--steps', String(p.steps)],
    }),
  },
  {
    id: 'dqn',
    title: 'DQN training',
    icon: '🧠',
    desc: 'PyTorch reinforcement learning: a Q-network learns the macro menu against scripted opponents. Exports a brain the Arena can field.',
    mlflowExperiment: 'worldwar-dqn',
    charts: ['ep_reward', 'loss', 'epsilon'],
    params: [
      { key: 'episodes', label: 'Episodes', type: 'number', default: 50 },
      { key: 'steps', label: 'Steps/episode', type: 'number', default: 60 },
      { key: 'eval', label: 'Eval episodes', type: 'number', default: 3 },
    ],
    command: (p) => ({
      cmd: 'python3',
      args: ['train_dqn.py', '--episodes', String(p.episodes), '--steps', String(p.steps), '--eval', String(p.eval)],
      cwd: join(LAB_DIR, '..', 'py'),
    }),
  },
  {
    id: 'llm',
    title: 'LLM strategist war',
    icon: '🤖',
    desc: 'Claude-driven rulers set strategy at a slow cadence; personas execute. Needs ANTHROPIC_API_KEY (or dry mode with random goals).',
    mlflowExperiment: 'worldwar-swarm',
    charts: [],
    needsTestServer: true,
    enabled: () => ({ ok: true }),
    params: [
      { key: 'n', label: 'Strategists', type: 'number', default: 4 },
      { key: 'decide', label: 'Decide every (s)', type: 'number', default: 120 },
      { key: 'dry', label: 'Dry run (no API key needed)', type: 'checkbox', default: !process.env.ANTHROPIC_API_KEY },
    ],
    command: (p) => ({
      cmd: 'npx',
      args: ['tsx', 'agents/strategists.ts', '--n', String(p.n), '--decide', String(p.decide), '--url', `ws://localhost:${testServer.port}`, ...(p.dry ? ['--dry'] : [])],
    }),
  },
];

// ---- experiment lifecycle: scheduled → queued → running → done/failed/stopped ----

interface Experiment {
  id: string;
  method: string;
  params: Record<string, unknown>;
  status: 'scheduled' | 'queued' | 'running' | 'done' | 'failed' | 'stopped';
  createdAt: number;
  startAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  logTail: string[];
  exitCode: number | null;
}

let seq = 0;
const experiments: Experiment[] = [];
const children = new Map<string, ChildProcess>();

function persist() {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify({ seq, experiments: experiments.slice(-100) }));
}

try {
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { seq: number; experiments: Experiment[] };
  seq = s.seq ?? 0;
  for (const e of s.experiments ?? []) {
    if (e.status === 'running' || e.status === 'queued') e.status = 'stopped'; // orphans from a previous Lab
    if (e.status === 'scheduled') e.status = 'scheduled'; // scheduled items survive restarts
    experiments.push(e);
  }
} catch {
  /* fresh lab */
}

function runningCount() {
  return experiments.filter((e) => e.status === 'running').length;
}

function launch(exp: Experiment) {
  const method = METHODS.find((m) => m.id === exp.method)!;
  const { cmd, args, cwd } = method.command(exp.params);
  const child = spawn(cmd, args, {
    cwd: cwd ?? SERVER_DIR,
    env: { ...process.env, MLFLOW_TRACKING_URI: MLFLOW },
    detached: true, // own process group — kill(-pid) reaps npx wrapper + tsx + node + forked servers
  });
  children.set(exp.id, child);
  exp.status = 'running';
  exp.startedAt = Date.now();
  const onData = (buf: Buffer) => {
    for (const line of buf.toString().split('\n')) {
      if (!line.trim()) continue;
      exp.logTail.push(line.slice(0, 300));
      if (exp.logTail.length > 60) exp.logTail.splice(0, exp.logTail.length - 60);
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.on('exit', (code) => {
    children.delete(exp.id);
    if (exp.status === 'running') exp.status = code === 0 ? 'done' : 'failed';
    exp.exitCode = code;
    exp.endedAt = Date.now();
    persist();
    pump();
  });
  persist();
}

/** Start whatever is due and fits under the cap (queue is FIFO; schedules fire on time). */
function pump() {
  const now = Date.now();
  for (const e of experiments) {
    if (e.status === 'scheduled' && e.startAt && e.startAt <= now) e.status = 'queued';
  }
  for (const e of experiments) {
    if (runningCount() >= MAX_CONCURRENT) break;
    if (e.status === 'queued') launch(e);
  }
}
setInterval(pump, 2000);

// ---- managed test game server ----

const testServer = {
  child: null as ChildProcess | null,
  port: 3999,
  params: { speed: 1000, gateways: 4 },
  startedAt: 0,
  logTail: [] as string[],
};

function startTestServer(speed: number, gateways: number, fresh: boolean) {
  if (testServer.child) throw new Error('test server already running');
  if (fresh) {
    for (const f of ['test-world.json', 'test-wal.log', 'test-wal.log.prev']) {
      rmSync(join(SERVER_DIR, 'data', f), { force: true });
    }
  }
  const child = spawn('npx', ['tsx', 'src/index.ts'], {
    detached: true, // own process group (see above)
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(testServer.port),
      GAME_SPEED: String(speed),
      GATEWAYS: String(gateways),
      ALLOW_TEST_AUTH: '1',
      METRICS: '1',
      WORLD_FILE: 'data/test-world.json',
      WAL_FILE: 'data/test-wal.log',
    },
  });
  testServer.child = child;
  testServer.params = { speed, gateways };
  testServer.startedAt = Date.now();
  testServer.logTail = [];
  const onData = (buf: Buffer) => {
    for (const line of buf.toString().split('\n')) {
      if (!line.trim()) continue;
      testServer.logTail.push(line.slice(0, 240));
      if (testServer.logTail.length > 40) testServer.logTail.splice(0, testServer.logTail.length - 40);
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.on('exit', () => {
    testServer.child = null;
  });
}

// ---- HTTP ----

const UI = readFileSync(join(LAB_DIR, 'ui.html'), 'utf8');

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data ? JSON.parse(data) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(UI);
    }
    if (url.pathname === '/api/state') {
      return json(res, 200, {
        methods: METHODS.map((m) => ({
          id: m.id,
          title: m.title,
          icon: m.icon,
          desc: m.desc,
          params: m.params,
          charts: m.charts,
          mlflowExperiment: m.mlflowExperiment,
          needsTestServer: !!m.needsTestServer,
        })),
        experiments: [...experiments].reverse().slice(0, 60),
        maxConcurrent: MAX_CONCURRENT,
        mlflow: MLFLOW,
        apiKey: !!process.env.ANTHROPIC_API_KEY,
        artifacts: { genome: existsSync(genomeFile), brain: existsSync(brainFile) },
        testServer: {
          running: !!testServer.child,
          port: testServer.port,
          params: testServer.params,
          startedAt: testServer.startedAt,
          logTail: testServer.logTail.slice(-12),
        },
      });
    }
    if (url.pathname === '/api/launch' && req.method === 'POST') {
      const body = await readBody(req);
      const method = METHODS.find((m) => m.id === body.method);
      if (!method) return json(res, 400, { error: 'unknown method' });
      if (method.needsTestServer && !testServer.child) {
        return json(res, 400, { error: 'This method needs the managed test server — start it in the Server tab first.' });
      }
      const startAt = body.startAt ? Number(new Date(String(body.startAt))) : null;
      const exp: Experiment = {
        id: `e${++seq}`,
        method: method.id,
        params: (body.params as Record<string, unknown>) ?? {},
        status: startAt && startAt > Date.now() ? 'scheduled' : 'queued',
        createdAt: Date.now(),
        startAt,
        startedAt: null,
        endedAt: null,
        logTail: [],
        exitCode: null,
      };
      experiments.push(exp);
      persist();
      pump();
      return json(res, 200, { id: exp.id, status: exp.status });
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const body = await readBody(req);
      const exp = experiments.find((e) => e.id === body.id);
      if (!exp) return json(res, 404, { error: 'not found' });
      const child = children.get(exp.id);
      if (child) killTree(child);
      if (exp.status === 'running' || exp.status === 'queued' || exp.status === 'scheduled') exp.status = 'stopped';
      exp.endedAt = Date.now();
      persist();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/server/start' && req.method === 'POST') {
      const body = await readBody(req);
      startTestServer(Number(body.speed ?? 1000), Number(body.gateways ?? 4), !!body.fresh);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/server/stop' && req.method === 'POST') {
      killTree(testServer.child);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/mlflow' && req.method === 'POST') {
      // Proxy to MLflow REST so the UI needs no CORS and no direct access.
      const body = await readBody(req);
      const r = await fetch(`${MLFLOW}/api/2.0/mlflow/${body.path}`, {
        method: (body.method as string) ?? 'GET',
        headers: { 'content-type': 'application/json' },
        body: body.payload ? JSON.stringify(body.payload) : undefined,
        signal: AbortSignal.timeout(6000),
      });
      const text = await r.text();
      res.writeHead(r.status, { 'content-type': 'application/json' });
      return res.end(text || '{}');
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`WorldWar Lab → http://127.0.0.1:${PORT}  (MLflow: ${MLFLOW}, max ${MAX_CONCURRENT} concurrent)`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    for (const child of children.values()) killTree(child);
    killTree(testServer.child);
    persist();
    process.exit(0);
  });
}
