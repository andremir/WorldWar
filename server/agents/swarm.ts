/**
 * Persona swarm + ramp harness — finds the real user limit under REALISTIC
 * play (outposts, roads, trade, wars, diplomacy), not just idle connections.
 *
 *   npx tsx agents/swarm.ts --url ws://localhost:3999 --ramp 250,500,1000 --stage 45
 *
 * Ramps the population through each stage, measuring per stage:
 *   - action RTT p50/p95 (send → first server response)
 *   - publication staleness (how old the world you're seeing is)
 *   - error and action rates, founded cities
 * A stage FAILS the gate when rtt p95 > 2000 ms or errors > 10% of actions.
 * Results: printed table + JSON in agents/results/ + MLflow when reachable.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentClient } from './client.ts';
import { DEFAULT_MIX, PERSONAS, personaFor, type Memory } from './personas.ts';
import { assignGoal, goalDecide, goalDone, goalLabel, nextGoal, pacifistDone, REGIONS_NAMED, type GoalState } from './goals.ts';
import { Mlflow } from './mlflow.ts';
import { metaParams, runMeta } from './meta.ts';
import { encodeObs, macroPolicy } from './policy.ts';
import { EXECUTORS, llmGoalMeta, MODEL as STRATEGIST_MODEL_ID, PROVIDER, STRATEGIST_KEY_ENV, type Goal } from './strategist.ts';
import { r3, trajEnabled, trajRecord } from './trajlog.ts';
import type { ClientMsg } from '../../shared/types.ts';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const URL = arg('url', 'ws://localhost:3999');
const RAMP = arg('ramp', '100,250,500').split(',').map(Number);
const STAGE_S = Number(arg('stage', '45'));
/** goals | instinct | mixed (half goal-driven, half instinct — the comparison study). */
const MODE = arg('mode', 'mixed'); // goals | instinct | mixed | brain | llm
// --mode brain: every agent runs a trained DQN (masked forward over the macro
// menu) — the information-SENSITIVE population for exposure experiments.
const BRAIN_FILE = arg('brain', 'agents/results/dqn-seed33.json');
// --mode llm: a Haiku strategist sets each agent's stance on a slow cadence
// (--decide game-minutes); the persona executors run it fast. The other
// information-sensitive population — an LLM that can consume a wider viewport.
const DECIDE_GAME_MIN = Number(arg('decide', '30'));
const LLM_API_KEY = process.env[STRATEGIST_KEY_ENV] ?? null;
if (MODE === 'llm' && !LLM_API_KEY) {
  console.error(`--mode llm (provider=${PROVIDER}) needs ${STRATEGIST_KEY_ENV} (source server/.env).`);
  process.exit(1);
}
const LLM_PERSONAS = [
  'An expansionist who believes land is destiny; settles and claims nodes, fights only when crowded.',
  'A merchant prince: profit over pride. Loves trade routes and harbors; pays tribute if cheaper than war.',
  'A ruthless conqueror who respects only strength. Extorts the weak, honors truces only while rearming.',
  'A cautious defender: walls first, then diplomacy. Offers truces widely and never breaks an oath.',
];
const PROMPT_VERSION = 'strategist-v1'; // bump when the SYSTEM prompt / obs schema changes
/** Game-minutes of warm-up after an agent's viewport is applied before its LLM
 * decisions begin — so no decision ever runs on the pre-treatment full-world view. */
const WARMUP_GAME_MIN = Number(arg('warmup', '20'));
let WARMUP_MS = WARMUP_GAME_MIN * 60_000; // resolved with gameSpeed
// Per-decision telemetry (stance, target, prompt rival-count, tokens, latency,
// errors) — the mechanism record the earlier run lacked. One JSONL line/call.
const DECLOG = MODE === 'llm' ? arg('declog', '') : '';
const llmStats = { calls: 0, ok: 0, err: 0, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0 };
/** Distinct uid namespace per generator process, so several swarm processes
 * (e.g. sharded across cores/machines) never collide on player identities. */
const UID_PREFIX = arg('uidPrefix', 'swarm');
// Randomized information-exposure intervention: --treat viewport:0.5 assigns
// each agent (seeded, reproducible) to treatment with the given probability.
// Treated agents see a WIDE region (12°), controls a narrow one (4°) — the
// exposure ledger then lets analysis compare adoption/trade/alliance rates
// between arms. Assignment is stamped into the results JSON and MLflow.
const TREAT = arg('treat', ''); // "viewport:0.5" (saturation) | "viewport-dose:2,4,8,12,16"
/** Binary/saturation arm. viewport:<p> makes fraction p of agents WIDE (12°),
 * the rest NARROW (4°). p=0 (all narrow) and p=1 (all wide) are valid saturation
 * endpoints for the multi-world design — every agent is still assigned+recorded. */
const TREATED_MODE = TREAT.startsWith('viewport:');
const TREAT_P = TREATED_MODE ? Number(TREAT.split(':')[1]) : 0;
/** Dose-response mode: each agent draws one viewport radius uniformly. */
const DOSES = TREAT.startsWith('viewport-dose:') ? TREAT.split(':')[1].split(',').map(Number) : null;
const treatments: { uid: string; playerId: string | null; persona?: string; treated?: boolean; dose?: number }[] = [];
/** Blocked randomization: each persona keeps a fractional accumulator so exactly
 * ~round(count·p) of its agents are treated (fixes the pilot's 3-vs-13 imbalance),
 * with a random phase per persona so it isn't a fixed spawn-order pattern. */
const personaAcc = new Map<string, number>();
/** Agent decision cadence in GAME-MINUTES (logical time). Two runs at
 * different server speeds then expose agents to the SAME number of decisions
 * per game-day — the research-validity fix for wall-clock cadence. */
const THINK_GAME_MIN: [number, number] = [
  Number(arg('thinkMin', '60')),
  Number(arg('thinkMax', '120')),
];
let THINK_MS: [number, number] = [2500, 6000]; // resolved once gameSpeed is known
let DECIDE_MS = DECIDE_GAME_MIN * 60_000; // LLM stance cadence, resolved with gameSpeed
let SERVER_META: { gameSpeed?: number; rulesVersion?: number } = {};

const mulberry = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const treatRng = mulberry(0x7e47); // reproducible treatment assignment

/** Masked DQN forward (same policy class as training/arena). Loaded once. */
function brainPolicy(name: string, seed: number) {
  const net = JSON.parse(readFileSync(BRAIN_FILE, 'utf8')) as {
    w1: number[][]; b1: number[]; w2: number[][]; b2: number[];
  };
  const forward = (x: number[], mask: boolean[]): number => {
    const h = net.b1.map((b, j) => Math.max(0, b + net.w1[j].reduce((s, w, i) => s + w * x[i], 0)));
    const q = net.b2.map((b, a) => b + net.w2[a].reduce((s, w, j) => s + w * h[j], 0));
    let best = -1;
    for (let a = 0; a < q.length; a++) {
      if (!mask[a]) continue;
      if (best === -1 || q[a] > q[best]) best = a;
    }
    return best === -1 ? 0 : best;
  };
  return macroPolicy(name, (vec, _obs, mask) => forward(vec, mask), seed);
}

interface AgentHandle {
  client: AgentClient;
  stop: boolean;
  /** Present when this agent is goal-driven (MODE goals/mixed). */
  gs: GoalState | null;
  mem: Memory;
  /** Completed goals (the ladder assigns a new one after each). */
  history: { kind: string; label: string; assignedAt: number; completedAt: number }[];
  /** Exposure-intervention arm (wide viewport when true). */
  treated?: boolean;
  /** Assigned viewport radius in degrees (binary or dose arms). */
  viewR?: number;
  /** Trained-net policy when MODE === 'brain'. */
  brain?: import('./policy.ts').Policy;
  /** LLM-strategist state when MODE === 'llm'. */
  uid?: string;
  personaHint?: string;
  llmGoal?: Goal;
  lastDecideMs?: number;
  llmDeciding?: boolean;
  /** Real-clock time the viewport was applied — LLM decisions wait WARMUP_MS
   * past this so no prompt is built from the pre-treatment full-world view. */
  viewSetMs?: number;
}

const rtts: number[] = [];
let actionsOk = 0;
let actionsErr = 0;
let landFails = 0; // founding rejected: no room left ("Too close to …")
let wealthGated = 0; // founding rejected by the treasury gate
const agents: AgentHandle[] = [];

/** Distinct rival empires visible in this (viewport-limited) observation — the
 * information quantity the treatment manipulates, logged per decision. */
function rivalCount(obs: ReturnType<AgentClient['observe']>): number {
  const s = new Set<string>();
  for (const c of obs.world.cities) if (c.ownerId !== obs.playerId) s.add(c.ownerId);
  return s.size;
}

const cargoTotal = (c?: Partial<Record<string, number>> | null): number =>
  c ? Object.values(c).reduce((s: number, x) => s + (x ?? 0), 0) : 0;

/** A stable, near-unique alliance tag from the playerId, matching the server's
 * /^[A-Z0-9]{2,4}$/ rule — avoids the tag collisions that made most creates fail. */
function uniqTag(pid: string): string {
  let h = 0;
  for (const ch of pid) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  const s = h.toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (s.slice(0, 4) || `A${h % 900 + 100}`).slice(0, 4);
}

/** Faithfully execute the LLM's RICH goal — the story-generating choices the old
 * 4-stance adapter discarded. Priority: (1) answer incoming proposals per policy,
 * (2) a named diplomatic move (tribute/truce/peace/ally), (3) a named war intent
 * (build force → raid/sack/conquer that specific rival), (4) else the stance's
 * economy persona. Each pointed move is de-duped in memory so it fires once, not
 * every tick. Targets are the model's own playerId picks from its viewport. */
function routeLlmAction(obs: ReturnType<AgentClient['observe']>, goal: Goal | undefined, rng: () => number, mem: Memory): ClientMsg | null {
  const city = obs.me.cities[0];

  // (1) Incoming proposals.
  const inc = obs.me.diplo.incoming?.[0];
  if (inc) {
    const pol = goal?.proposals ?? 'shrewd';
    const accept =
      pol === 'accept' ? true
      : pol === 'reject' ? false
      : inc.kind === 'peace' || inc.kind === 'truce' || (inc.kind === 'tribute' && cargoTotal(inc.cargo as Record<string, number> | null) <= 80); // shrewd
    return { type: 'diploRespond', proposalId: inc.id, accept };
  }

  // (2) A pointed diplomatic move toward a named rival.
  const dip = goal?.diplomacy;
  if (city && dip && dip.action && dip.action !== 'none') {
    if (dip.action === 'ally') {
      if (!obs.me.alliance) {
        // Prefer JOINING an existing alliance (real banding-together) over
        // founding a solo one; only found if none has room.
        const joinable = obs.world.alliances.filter((a) => a.members < 20).sort((a, b) => b.members - a.members)[0];
        if (joinable) return { type: 'allianceJoin', allianceId: joinable.id };
        if (mem.allianceMade !== true) {
          mem.allianceMade = true;
          return { type: 'allianceCreate', name: `League of ${obs.me.name}`.slice(0, 24), tag: uniqTag(obs.playerId) };
        }
      }
    } else if (dip.targetPlayerId) {
      const key = `dip:${dip.action}:${dip.targetPlayerId}`;
      if (mem[key] !== true) {
        mem[key] = true;
        if (dip.action === 'tribute') return { type: 'diplo', toPlayerId: dip.targetPlayerId, kind: 'tribute', cargo: { gold: 80 }, durationHrs: 96 };
        if (dip.action === 'truce') return { type: 'diplo', toPlayerId: dip.targetPlayerId, kind: 'truce', durationHrs: 168 };
        if (dip.action === 'peace') return { type: 'diplo', toPlayerId: dip.targetPlayerId, kind: 'peace' };
      }
    }
  }

  // (3) A pointed war intent (war.target supersedes the legacy raid target).
  const warTarget = goal?.war?.targetPlayerId ?? (goal?.stance === 'raid' ? goal?.targetPlayerId : undefined);
  if (city && warTarget) {
    const theirs = obs.world.cities.filter((c) => c.ownerId === warTarget);
    if (theirs.length) {
      const intent = goal?.war?.intent ?? 'raid';
      const need = intent === 'conquer' ? 12 : intent === 'sack' ? 9 : 6;
      const garrison = city.units.militia + city.units.knight;
      if (garrison >= need) {
        const commit = Math.floor(garrison * (intent === 'conquer' ? 0.9 : 0.5));
        return { type: 'attack', cityId: city.id, targetType: 'city', targetId: theirs[0].id, units: { militia: commit }, intent };
      }
      // Not enough force yet — warlord builds barracks / trains toward it.
      return EXECUTORS.raid(obs, rng, mem);
    }
  }

  // (4) Economic baseline.
  return EXECUTORS[goal?.stance ?? 'expand'](obs, rng, mem);
}

function logDecision(rec: Record<string, unknown>): void {
  if (DECLOG) appendFileSync(DECLOG, JSON.stringify(rec) + '\n');
}

async function spawnAgent(i: number) {
  const personaName = personaFor(i, DEFAULT_MIX);
  const persona = PERSONAS[personaName];
  const rng = mulberry(0xabc0 + i);
  const mem: Memory = {};
  const goalDriven = MODE !== 'brain' && (MODE === 'goals' || (MODE === 'mixed' && i % 2 === 0));
  const gs: GoalState | null = goalDriven
    ? { goal: assignGoal(rng), assignedAt: Date.now(), completedAt: null, opportunist: rng() < 0.5 }
    : null;
  let treated = false;
  if (TREATED_MODE) {
    const acc = (personaAcc.get(personaName) ?? treatRng()) + TREAT_P;
    treated = acc >= 1;
    personaAcc.set(personaName, treated ? acc - 1 : acc);
  }
  const dose = DOSES ? DOSES[Math.floor(treatRng() * DOSES.length)] : undefined;
  const client = await AgentClient.connect(URL, `${UID_PREFIX}${i}`, `Bot${i}`);
  const handle: AgentHandle = { client, stop: false, gs, mem, history: [], uid: `${UID_PREFIX}${i}`, treated, viewR: dose ?? (TREATED_MODE ? (treated ? 12 : 4) : undefined) };
  if (MODE === 'brain') handle.brain = brainPolicy(`dqn:${i}`, 0xd0a1 + i * 17);
  if (MODE === 'llm') handle.personaHint = LLM_PERSONAS[i % LLM_PERSONAS.length];
  if (TREATED_MODE || DOSES) treatments.push({ uid: `${UID_PREFIX}${i}`, playerId: client.playerId, persona: personaName, ...(DOSES ? { dose } : { treated }) });
  agents.push(handle);
  void (async () => {
    let viewSet = false;
    while (!handle.stop) {
      await new Promise((r) => setTimeout(r, THINK_MS[0] + rng() * (THINK_MS[1] - THINK_MS[0])));
      if (handle.stop) break;
      const obs = client.observe();
      if (!viewSet && obs.me.cities.length) {
        const c = obs.me.cities[0];
        const r = handle.viewR ?? 4;
        client.setView(c.lat - r, c.lng - r * 1.5, c.lat + r, c.lng + r * 1.5);
        viewSet = true;
        handle.viewSetMs = Date.now();
      }
      let action = null;
      if (handle.gs) {
        const g = handle.gs;
        // Region agents must SEE their whole region or the census undercounts.
        if (g.goal.kind === 'region' && g.goal.region && mem.regionView !== g.goal.region) {
          const box = REGIONS_NAMED[g.goal.region];
          client.setView(box[0] - 1, box[1] - 1, box[2] + 1, box[3] + 1);
          mem.regionView = g.goal.region;
          viewSet = true;
        }
        if (goalDone(obs, g) || pacifistDone(obs, g, mem)) {
          // Rung climbed: record it and take the next goal on the ladder.
          handle.history.push({
            kind: g.goal.kind,
            label: goalLabel(g.goal),
            assignedAt: g.assignedAt,
            completedAt: Date.now(),
          });
          handle.gs = {
            goal: nextGoal(g.goal, rng),
            assignedAt: Date.now(),
            completedAt: null,
            opportunist: g.opportunist,
          };
        }
        action = goalDecide(obs, rng, mem, handle.gs);
      } else if (MODE === 'brain') {
        action = await handle.brain!.decide(obs);
      } else if (MODE === 'llm') {
        // Slow Haiku stance (non-blocking so API latency never stalls the fast
        // executor loop). Gated on viewport warm-up so no prompt is ever built
        // from the pre-treatment full-world view. Every call is logged.
        const nowMs = Date.now();
        const warmedUp = handle.viewSetMs !== undefined && nowMs - handle.viewSetMs >= WARMUP_MS;
        if (warmedUp && !handle.llmDeciding && (handle.lastDecideMs === undefined || nowMs - handle.lastDecideMs >= DECIDE_MS)) {
          handle.llmDeciding = true;
          handle.lastDecideMs = nowMs;
          client.requestLeaderboard(); // refresh joinable-alliance list for the executor
          const rc = rivalCount(obs);
          const gn = obs.now;
          llmStats.calls++;
          void llmGoalMeta(LLM_API_KEY!, handle.personaHint!, obs)
            .then(({ goal, meta }) => {
              handle.llmGoal = goal;
              llmStats.ok++;
              llmStats.inTok += meta.inTokens; llmStats.outTok += meta.outTokens;
              llmStats.cacheRead += meta.cacheRead; llmStats.cacheWrite += meta.cacheWrite;
              logDecision({ uid: handle.uid, pid: obs.playerId, treated: handle.treated, viewR: handle.viewR, t: Date.now(), gn, rivals: rc, stance: goal.stance, target: goal.targetPlayerId ?? null, diplo: goal.diplomacy?.action ?? null, diploTarget: goal.diplomacy?.targetPlayerId ?? null, warTarget: goal.war?.targetPlayerId ?? null, warIntent: goal.war?.intent ?? null, proposals: goal.proposals ?? null, ok: true, ...meta });
            })
            .catch((err) => {
              llmStats.err++;
              logDecision({ uid: handle.uid, pid: obs.playerId, treated: handle.treated, viewR: handle.viewR, t: Date.now(), gn, rivals: rc, ok: false, error: String(err?.message ?? err).slice(0, 160) });
            })
            .finally(() => { handle.llmDeciding = false; });
        }
        action = routeLlmAction(obs, handle.llmGoal, rng, mem);
      } else {
        action = persona(obs, rng, mem);
      }
      if (trajEnabled()) {
        trajRecord(
          {
            k: 'decision',
            t: Date.now(),
            gn: obs.now, // server clock — shared timeline with WAL/ledger/acts
            p: obs.playerId,
            pol: handle.gs ? `goals:${handle.gs.goal.kind}` : MODE === 'brain' ? 'dqn:swarm' : MODE === 'llm' ? `llm:${handle.llmGoal?.stance ?? 'expand'}` : `persona:${personaName}`,
            o: r3(encodeObs(obs)),
            a: action ? action.type : null,
            ...(action ? { am: action } : {}),
          },
          true,
        );
      }
      if (!action) continue;
      const res = await client.act(action);
      rtts.push(res.rttMs);
      if (res.ok) actionsOk++;
      else {
        actionsErr++;
        if (res.error?.includes('Too close')) landFails++;
        else if (res.error?.includes("treasury can't support")) wealthGated++;
      }
    }
  })();
}

// ---- global observer: one full-world viewer for world-level science ----

let observer: AgentClient | null = null;

/** Gini coefficient of cities-per-empire (0 = equal, →1 = oligopoly). */
function worldStats() {
  if (!observer) return null;
  const obs = observer.observe();
  const byOwner = new Map<string, number>();
  for (const c of obs.world.cities) byOwner.set(c.ownerId, (byOwner.get(c.ownerId) ?? 0) + 1);
  const xs = [...byOwner.values()].sort((a, b) => a - b);
  const n = xs.length;
  let gini = 0;
  if (n > 1) {
    const sum = xs.reduce((s, x) => s + x, 0);
    let cum = 0;
    for (let i = 0; i < n; i++) cum += (i + 1) * xs[i];
    gini = (2 * cum) / (n * sum) - (n + 1) / n;
  }
  // Market price indices: median last-trade price + mean bid/ask spread per
  // resource across every city whose book shows a signal. A drying market
  // (few books, wide spreads) is itself research data.
  const mkt: Record<string, number> = {};
  for (const res of ['food', 'wood', 'stone'] as const) {
    const lasts: number[] = [];
    const spreads: number[] = [];
    let books = 0;
    for (const c of obs.world.cities) {
      const q = c.market?.[res];
      if (!q) continue;
      books++;
      if (q.last != null) lasts.push(q.last);
      if (q.bid != null && q.ask != null) spreads.push(q.ask - q.bid);
    }
    if (lasts.length) {
      lasts.sort((a, b) => a - b);
      mkt[`mkt_${res}_price`] = lasts[Math.floor(lasts.length / 2)];
      mkt[`mkt_${res}_cities`] = lasts.length;
    }
    if (spreads.length) {
      mkt[`mkt_${res}_spread`] = Math.round((spreads.reduce((s, x) => s + x, 0) / spreads.length) * 100) / 100;
    }
    if (books) mkt[`mkt_${res}_books`] = books;
  }
  return {
    cities_total: obs.world.cities.length,
    empires: n,
    gini: Math.round(gini * 1000) / 1000,
    armies: obs.world.armies.length,
    caravans: obs.world.caravans.length,
    ...mkt,
  };
}

/** Wealth = all stockpiles across an agent's cities (the comparison metric). */
const wealth = (h: AgentHandle) =>
  h.client
    .observe()
    .me.cities.reduce((s, c) => s + c.resources.food + c.resources.wood + c.resources.stone + c.resources.gold, 0);

const pct = (a: number[], p: number) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length * p)] : 0);

try {
  observer = await AgentClient.connect(URL, `${UID_PREFIX}-observer`, 'Observer');
  observer.setView(-85, -180, 85, 180); // sees the whole world, acts never
} catch {
  console.log('  (no observer — world-level stats disabled)');
}

// Resolve logical cadence against the server's real speed.
{
  // Resolve gameSpeed to convert game-minute cadences to real ms. The stats
  // endpoint is authoritative, but under concurrent multi-world startup its
  // fetch can time out — so retry, then fall back to the GAME_SPEED env the
  // launcher sets. NEVER silently leave cadences at raw game-minutes: that once
  // set warm-up to ~1200s and produced worlds with zero LLM decisions.
  const statsUrl = URL.replace(/^ws/, 'http').replace(/:(\d+)$/, (_, p) => `:${Number(p) + 1}`) + '/stats';
  type Stats = { gameSpeed: number; rulesVersion: number };
  let st: Stats | null = null;
  for (let attempt = 0; attempt < 5 && !st; attempt++) {
    try {
      st = (await (await fetch(statsUrl, { signal: AbortSignal.timeout(4000) })).json()) as Stats;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const envSpeed = Number(process.env.GAME_SPEED);
  const gameSpeed = st?.gameSpeed ?? (envSpeed > 0 ? envSpeed : 0);
  if (!gameSpeed) {
    console.error('FATAL: could not resolve gameSpeed (stats endpoint unreachable and no GAME_SPEED env) — refusing to run with unscaled cadence.');
    process.exit(1);
  }
  SERVER_META = { gameSpeed, rulesVersion: st?.rulesVersion };
  THINK_MS = [(THINK_GAME_MIN[0] * 60_000) / gameSpeed, (THINK_GAME_MIN[1] * 60_000) / gameSpeed];
  DECIDE_MS = (DECIDE_GAME_MIN * 60_000) / gameSpeed;
  WARMUP_MS = (WARMUP_GAME_MIN * 60_000) / gameSpeed;
  console.log(
    `cadence: ${THINK_GAME_MIN[0]}-${THINK_GAME_MIN[1]} game-min = ${Math.round(THINK_MS[0])}-${Math.round(THINK_MS[1])}ms real at ${gameSpeed}x${st ? ` (rules v${st.rulesVersion})` : ' (env fallback — stats endpoint was unreachable)'}`,
  );
  if (MODE === 'llm') {
    console.log(`  llm: stance every ${DECIDE_GAME_MIN} game-min = ${Math.round(DECIDE_MS)}ms real, warm-up ${Math.round(WARMUP_MS)}ms`);
  }
}

const mlflow = new Mlflow();
const META = runMeta({ gameSpeed: SERVER_META.gameSpeed });
const runId = await mlflow.startRun('worldwar-swarm', `ramp-${RAMP.join('-')}`, {
  url: URL,
  ramp: RAMP.join(','),
  stageSec: STAGE_S,
  mode: MODE,
  thinkGameMin: THINK_GAME_MIN.join('-'),
  mix: DEFAULT_MIX.map(([n, s]) => `${n}:${s}`).join(' '),
  ...metaParams(META),
});

const results: Record<string, unknown>[] = [];
const scriptStart = Date.now();
console.log(`swarm: ramp ${RAMP.join(' → ')}, ${STAGE_S}s per stage, mode=${MODE}, ${URL}`);

for (const target of RAMP) {
  // Grow the population to the stage target (staggered connects).
  while (agents.length < target) {
    const batch: Promise<void>[] = [];
    for (let k = 0; k < 25 && agents.length + batch.length < target; k++) {
      batch.push(spawnAgent(agents.length + batch.length).catch(() => void 0));
    }
    await Promise.all(batch);
    await new Promise((r) => setTimeout(r, 150));
  }
  process.stdout.write(`  stage ${target}: stabilizing… `);
  await new Promise((r) => setTimeout(r, 8000));

  // Measure.
  rtts.length = 0;
  actionsOk = 0;
  actionsErr = 0;
  landFails = 0;
  wealthGated = 0;
  const staleSamples: number[] = [];
  const sampler = setInterval(() => {
    for (let k = 0; k < Math.min(50, agents.length); k++) {
      const a = agents[Math.floor(Math.random() * agents.length)];
      if (a.client.lastNow) staleSamples.push(Date.now() - a.client.lastNow);
    }
  }, 2000);
  // Heartbeat: stream the load curves to MLflow every 30 s (step = seconds
  // since the script started), so long runs draw graphs instead of one dot.
  // SERVER vitals ride along (from its /stats endpoint) so client latency and
  // sim/pub health sit on the same x-axis — bottlenecks become attributable.
  const statsUrl = URL.replace(/^ws/, 'http').replace(/:(\d+)$/, (_, p) => `:${Number(p) + 1}`) + '/stats';
  const heartbeat = setInterval(async () => {
    const elapsedS = Math.round((Date.now() - scriptStart) / 1000);
    let srv: Record<string, number> = {};
    try {
      const s = (await (await fetch(statsUrl, { signal: AbortSignal.timeout(3000) })).json()) as {
        sessions: number; tickP50: number; tickP95: number; pubP50: number; pubP95: number;
        pubViewsP95: number; pubMeP95: number; pubSendP95: number;
        simRssMb: number; gwRssMb: number[]; world: { cities: number };
      };
      srv = {
        srv_sessions: s.sessions,
        srv_tick_p95: s.tickP95,
        srv_pub_p95: s.pubP95,
        srv_pub_views_p95: s.pubViewsP95,
        srv_pub_me_p95: s.pubMeP95,
        srv_pub_send_p95: s.pubSendP95,
        srv_rss_mb: s.simRssMb,
        srv_gw_rss_mb: s.gwRssMb.length ? Math.max(...s.gwRssMb) : 0,
        srv_cities: s.world.cities,
      };
    } catch {
      /* stats endpoint unreachable (older server) — client metrics still log */
    }
    void mlflow.logMetrics(
      runId,
      {
        rtt_p50: pct(rtts, 0.5),
        rtt_p95: pct(rtts, 0.95),
        stale_p95: pct(staleSamples.slice(-500), 0.95),
        actions: actionsOk + actionsErr,
        errors: actionsErr,
        goals_completed: agents.reduce((s, a) => s + a.history.length, 0),
        land_fails: landFails,
        wealth_gated: wealthGated,
        betrayals: agents.filter((a) => Object.keys(a.mem).some((k) => k.startsWith('betrayed:'))).length,
        ...srv,
        ...(worldStats() ?? {}),
      },
      elapsedS,
    );
  }, 30_000);
  await new Promise((r) => setTimeout(r, STAGE_S * 1000));
  clearInterval(sampler);
  clearInterval(heartbeat);

  const founded = agents.filter((a) => a.client.observe().me.cities.length > 0).length;
  // The GATE measures the SERVER (latency + freshness). Rejected actions are
  // the server correctly saying "no" to pushy agents — reported separately as
  // friction, never as a health failure.
  const totalActs = actionsOk + actionsErr;
  const stage: Record<string, unknown> = {
    agents: target,
    founded,
    actions: totalActs,
    errors: actionsErr,
    frictionPct: totalActs ? Math.round((actionsErr / totalActs) * 1000) / 10 : 0,
    landFails,
    wealthGated,
    rttP50: pct(rtts, 0.5),
    rttP95: pct(rtts, 0.95),
    staleP95: pct(staleSamples, 0.95),
    // Gate = latency + freshness + playability: a stage where most actions
    // bounce isn't healthy even if the rejections come back fast.
    gate:
      pct(rtts, 0.95) <= 2000 && pct(staleSamples, 0.95) <= 10_000 && (totalActs ? actionsErr / totalActs : 0) <= 0.5
        ? 'PASS'
        : 'FAIL',
  };
  console.log(
    `founded ${founded}/${target} · actions ${stage.actions} · rtt p50 ${stage.rttP50}ms p95 ${stage.rttP95}ms · stale p95 ${stage.staleP95}ms · ${stage.gate}`,
  );
  console.log(
    `    friction: ${stage.frictionPct}% rejected (${landFails} no-land, ${wealthGated} treasury-gated, ${actionsErr - landFails - wealthGated} other)`,
  );

  // ---- goal report: completion per goal kind + goal-vs-instinct wealth ----
  const goalAgents = agents.filter((a) => a.gs);
  if (goalAgents.length) {
    // Ladder accounting: completed rungs live in history; the active goal is
    // one more assignment (not yet done).
    const byKind = new Map<string, { assigned: number; done: number; times: number[] }>();
    const bump = (kind: string) => {
      const e = byKind.get(kind) ?? { assigned: 0, done: 0, times: [] };
      byKind.set(kind, e);
      return e;
    };
    for (const a of goalAgents) {
      for (const h of a.history) {
        const e = bump(h.kind);
        e.assigned++;
        e.done++;
        e.times.push((h.completedAt - h.assignedAt) / 1000);
      }
      bump(a.gs!.goal.kind).assigned++;
    }
    const goalStats: Record<string, unknown> = {};
    for (const [kind, e] of [...byKind.entries()].sort()) {
      const med = e.times.length ? Math.round(pct(e.times, 0.5)) : null;
      goalStats[kind] = { assigned: e.assigned, done: e.done, medianSec: med };
      console.log(
        `    goal ${kind}: ${e.done}/${e.assigned} completed${med !== null ? ` (median ${med}s)` : ''}`,
      );
      await mlflow.logMetrics(runId, { [`goal_${kind}_rate`]: e.done / e.assigned }, target);
    }
    const betrayals = goalAgents.filter((a) =>
      Object.keys(a.mem).some((k) => k.startsWith('betrayed:')),
    ).length;
    const oathbreakers = goalAgents.filter(
      (a) => a.client.observe().me.diplo.oathbreakerUntil > 0,
    ).length;
    console.log(`    betrayals attempted: ${betrayals} · currently marked oathbreaker: ${oathbreakers}`);
    stage.goals = goalStats;
    stage.betrayals = betrayals;

    const instinctAgents = agents.filter((a) => !a.gs);
    if (instinctAgents.length) {
      const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : 0);
      const goalWealth = avg(goalAgents.map(wealth));
      const instinctWealth = avg(instinctAgents.map(wealth));
      const goalCities = avg(goalAgents.map((a) => a.client.observe().me.cities.length * 100)) / 100;
      const instinctCities = avg(instinctAgents.map((a) => a.client.observe().me.cities.length * 100)) / 100;
      console.log(
        `    wealth: goal-driven avg ${goalWealth} (${goalCities} cities) vs instinct avg ${instinctWealth} (${instinctCities} cities)`,
      );
      stage.wealth = { goal: goalWealth, instinct: instinctWealth, goalCities, instinctCities };
      await mlflow.logMetrics(runId, { wealth_goal: goalWealth, wealth_instinct: instinctWealth }, target);
    }
  }

  results.push(stage);
  // Stage-scoped summary only — the 30 s heartbeat owns the rtt/stale/actions
  // time series (mixing step scales on one key would zigzag the charts).
  await mlflow.logMetrics(
    runId,
    { agents: target, founded, gate_pass: stage.gate === 'PASS' ? 1 : 0 },
    target,
  );
  if (stage.gate === 'FAIL') {
    console.log(`  gate broken at ${target} agents — this hardware/config tops out here.`);
    break;
  }
}

await mlflow.endRun(runId);
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'results');
mkdirSync(outDir, { recursive: true });

// Reproducibility manifest: exact source state (incl. uncommitted diff hash),
// command, cadence, model, seeds — the provenance the first run lacked (it
// stamped a commit that predated the code it ran).
const git = (args: string[]) => { try { return execFileSync('git', args, { cwd: outDir, encoding: 'utf8' }).trim(); } catch { return ''; } };
const head = git(['rev-parse', 'HEAD']);
const dirtyDiff = git(['diff', 'HEAD']);
const manifest = {
  gitHead: head,
  dirty: dirtyDiff.length > 0,
  diffSha256: dirtyDiff ? createHash('sha256').update(dirtyDiff).digest('hex') : null,
  command: process.argv.slice(1).join(' '),
  provider: MODE === 'llm' ? PROVIDER : null,
  model: MODE === 'llm' ? STRATEGIST_MODEL_ID : null,
  promptVersion: MODE === 'llm' ? PROMPT_VERSION : null,
  decideGameMin: MODE === 'llm' ? DECIDE_GAME_MIN : null,
  warmupGameMin: MODE === 'llm' ? WARMUP_GAME_MIN : null,
  gameSpeed: SERVER_META.gameSpeed ?? null,
  treatSeed: '0x7e47',
  declog: DECLOG || null,
  llmStats: MODE === 'llm' ? llmStats : null,
};
const OUT = arg('out', '');
// --out is resolved against the process CWD (like --declog / RESEARCH_LOG), so
// an orchestrator launching from server/ and the analyzer reading from server/
// agree on the path. Absolute paths pass through.
const outFile = OUT
  ? (OUT.startsWith('/') ? OUT : join(process.cwd(), OUT))
  : join(outDir, `swarm-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(outFile, JSON.stringify({ meta: META, manifest, url: URL, ramp: RAMP, stageSec: STAGE_S, mode: MODE, thinkGameMin: THINK_GAME_MIN, ...(TREAT ? { treatment: TREAT, treatments } : {}), results }, null, 2));
console.log(`results → ${outFile}`);
if (MODE === 'llm') {
  const c = llmStats;
  // $/Mtok by provider (out includes reasoning tokens for Muse).
  const RATES = {
    anthropic: { in: 1, cacheRead: 0.1, cacheWrite: 1.25, out: 5 }, // Haiku 4.5
    meta: { in: 1.25, cacheRead: 0.15, cacheWrite: 0, out: 4.25 }, // Muse Spark 1.1
  } as const;
  const r = RATES[PROVIDER];
  const cost = (c.inTok * r.in + c.cacheRead * r.cacheRead + c.cacheWrite * r.cacheWrite + c.outTok * r.out) / 1e6;
  console.log(`  llm(${PROVIDER}/${STRATEGIST_MODEL_ID}): ${c.calls} calls (${c.ok} ok / ${c.err} err), tokens in=${c.inTok} out=${c.outTok} cacheRead=${c.cacheRead} → measured cost ≈ $${cost.toFixed(3)}${DECLOG ? `, decisions → ${DECLOG}` : ''}`);
}

for (const a of agents) {
  a.stop = true;
  a.client.close();
}
process.exit(0);
