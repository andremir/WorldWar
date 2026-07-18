/**
 * Tier 3 — LLM strategist agents. A language model sets the GOAL at a slow
 * cadence ("expand", "raid Byzantium", "sue for peace"); the cheap persona
 * machinery executes it every few seconds. This keeps cost tiny (one small
 * Haiku call per agent per decide interval, with the rules prompt cached)
 * while producing emergent wars, tribute rackets, and truces.
 *
 * Run:  ANTHROPIC_API_KEY=... npx tsx agents/strategists.ts --n 4
 * Dry:  npx tsx agents/strategists.ts --n 4 --dry   (random goals, no API)
 */
import type { ClientMsg } from '../../shared/types.ts';
import { AgentClient, type Observation } from './client.ts';
import { farmer, trader, turtle, warlord, type Memory, type Rng } from './personas.ts';

export interface Goal {
  /** Economic default — what the agent does when it isn't busy with a specific
   * diplomatic or military intent below. */
  stance: 'expand' | 'trade' | 'raid' | 'defend';
  /** Legacy: who to pressure. Still honored; `war.targetPlayerId` supersedes. */
  targetPlayerId?: string;
  /** A concrete diplomatic move toward a NAMED rival (playerId from the obs) —
   * the story-generating choices the old 4-stance adapter threw away. */
  diplomacy?: {
    action: 'tribute' | 'truce' | 'peace' | 'ally' | 'none';
    targetPlayerId?: string;
  };
  /** A concrete war intent: build force and strike a NAMED rival's city.
   * conquer takes it, sack demolishes it, raid loots it. */
  war?: {
    targetPlayerId?: string;
    intent?: 'raid' | 'sack' | 'conquer';
  };
  /** How to answer incoming proposals this period. */
  proposals?: 'accept' | 'reject' | 'shrewd';
  /** One-line reasoning, kept for the narrative log. */
  note?: string;
}

export const MODEL = process.env.STRATEGIST_MODEL ?? 'claude-haiku-4-5-20251001';
/** Provider is inferred from the model id (muse* → Meta Model API) unless
 * STRATEGIST_PROVIDER forces it. Both take the same Observation and return the
 * same Goal; only the wire format differs. */
export const PROVIDER: 'anthropic' | 'meta' =
  (process.env.STRATEGIST_PROVIDER as 'anthropic' | 'meta') ?? (/^muse/i.test(MODEL) ? 'meta' : 'anthropic');
const ANTHROPIC_API = 'https://api.anthropic.com/v1/messages';
const META_API = 'https://api.meta.ai/v1/chat/completions';
/** Env var holding the key for the active provider (for callers/logging). */
export const STRATEGIST_KEY_ENV = PROVIDER === 'meta' ? 'META_API_KEY' : 'ANTHROPIC_API_KEY';
/** Muse Spark is a reasoning model: it spends most completion tokens on hidden
 * reasoning (~280 even at low effort), so it needs a large budget to reach the
 * JSON, whereas Haiku answers in ~50. */
const META_MAX_TOKENS = 1024;

/** Compact, token-cheap summary of what this player can see. */
export function encodeObservation(obs: Observation): string {
  const me = obs.me;
  const cities = me.cities.map((c) => ({
    name: c.name,
    res: c.resources,
    units: c.units,
    walls: c.buildings.wall,
    coastal: c.coastal,
  }));
  const rivals: Record<string, { name: string; cities: number; nearestKm: number; oathbreaker: boolean }> = {};
  for (const c of obs.world.cities) {
    if (c.ownerId === obs.playerId) continue;
    const mine = me.cities[0];
    const d = mine
      ? Math.round(
          6371 *
            2 *
            Math.asin(
              Math.sqrt(
                Math.sin((((c.lat - mine.lat) / 2) * Math.PI) / 180) ** 2 +
                  Math.cos((mine.lat * Math.PI) / 180) *
                    Math.cos((c.lat * Math.PI) / 180) *
                    Math.sin((((c.lng - mine.lng) / 2) * Math.PI) / 180) ** 2,
              ),
            ),
        )
      : 0;
    const r = (rivals[c.ownerId] ??= { name: c.ownerName, cities: 0, nearestKm: Infinity, oathbreaker: false });
    r.cities++;
    r.nearestKm = Math.min(r.nearestKm, d);
    if (c.oathbreaker) r.oathbreaker = true;
  }
  return JSON.stringify({
    you: { name: me.name, cities, routes: me.supplyRoutes.length, oathbreaker: me.diplo.oathbreakerUntil > 0 },
    diplo: {
      relations: me.diplo.relations,
      incomingProposals: me.diplo.incoming.map((p) => ({ id: p.id, from: p.fromName, kind: p.kind, cargo: p.cargo })),
    },
    rivals: Object.entries(rivals).map(([playerId, r]) => ({ playerId, ...r })),
    recentReports: me.reports.slice(0, 6).map((r) => r.text),
  });
}

const SYSTEM = `You are the ruler of an empire in WorldWar, a persistent strategy game on a real Earth map.
Mechanics: cities produce food/wood/stone/gold; outposts harvest map nodes; caravans (raidable) haul goods; roads speed them; armies raid (loot) / sack (demolish) / conquer (seize) enemy cities; navies need harbors. Diplomacy: demand tribute, offer a truce or permanent peace, or forge an alliance; attacking a rival you hold a truce with brands you OATHBREAKER publicly. Tribute deals auto-ship goods to the demander.

Each turn you get your situation as JSON (your cities, your relations, incoming proposals, and nearby RIVALS with their playerId, distance, and whether they are oathbreakers). Decide your empire's policy for the coming period — not just a mood, but WHO you act on. Be opportunistic and dramatic: extort the weak, ally against a shared threat, betray when it pays, punish oathbreakers, sue for peace when losing.

Reply with ONLY a JSON object with these fields (omit what you don't want):
{
  "stance": "expand" | "trade" | "raid" | "defend",   // your baseline economic posture
  "diplomacy": { "action": "tribute"|"truce"|"peace"|"ally"|"none", "targetPlayerId": "<a rival's playerId>" },
  "war": { "targetPlayerId": "<a rival's playerId>", "intent": "raid"|"sack"|"conquer" },
  "proposals": "accept" | "reject" | "shrewd",   // how to answer incoming offers
  "note": "one short sentence of reasoning"
}
Name real playerIds from the rivals list. Pick war OR diplomacy toward a given rival, not both. If you have nothing pointed to do, just set a stance.`;

/** Token/latency metadata for a single LLM decision (for cost + mechanism logs). */
export interface GoalMeta {
  inTokens: number;
  outTokens: number;
  cacheRead: number;
  cacheWrite: number;
  latencyMs: number;
}

/** Raw text reply + usage from whichever provider is active. */
async function callModel(apiKey: string, personaHint: string, obs: Observation): Promise<{ text: string; meta: GoalMeta }> {
  const started = Date.now();
  const finish = (text: string, u: { in: number; out: number; cacheRead: number; cacheWrite: number }) => ({
    text,
    meta: { inTokens: u.in, outTokens: u.out, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, latencyMs: Date.now() - started },
  });

  if (PROVIDER === 'meta') {
    // OpenAI-compatible Meta Model API. Muse is a reasoning model, so give it a
    // large completion budget (most of it is spent thinking) and low effort.
    const res = await fetch(META_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODEL,
        max_completion_tokens: META_MAX_TOKENS,
        reasoning_effort: 'low',
        messages: [
          { role: 'system', content: `${SYSTEM}\n\nYour personality: ${personaHint}` },
          { role: 'user', content: encodeObservation(obs) },
        ],
      }),
      signal: AbortSignal.timeout(60_000), // reasoning models are slower
    });
    if (!res.ok) throw new Error(`Meta API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    const text = data.choices?.[0]?.message?.content ?? '';
    if (!text) throw new Error(`empty content (finish=${data.choices?.[0]?.finish_reason ?? '?'} — raise META_MAX_TOKENS)`);
    const u = data.usage ?? {};
    return finish(text, { in: u.prompt_tokens ?? 0, out: u.completion_tokens ?? 0, cacheRead: u.prompt_tokens_details?.cached_tokens ?? 0, cacheWrite: 0 });
  }

  // Anthropic Messages API (default).
  const res = await fetch(ANTHROPIC_API, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 150,
      system: [
        { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `Your personality: ${personaHint}` },
      ],
      messages: [{ role: 'user', content: encodeObservation(obs) }],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as {
    content: { type: string; text?: string }[];
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
  const text = data.content.find((b) => b.type === 'text')?.text ?? '';
  const u = data.usage ?? {};
  return finish(text, { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 });
}

/** Rich result: the goal plus per-call telemetry. `llmGoal` unwraps it for
 * callers that only want the Goal. */
export async function llmGoalMeta(
  apiKey: string,
  personaHint: string,
  obs: Observation,
): Promise<{ goal: Goal; meta: GoalMeta }> {
  const { text, meta } = await callModel(apiKey, personaHint, obs);
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`no JSON in reply: ${text.slice(0, 120)}`);
  const goal = JSON.parse(match[0]) as Goal;
  if (!['expand', 'trade', 'raid', 'defend'].includes(goal.stance)) goal.stance = 'expand';
  return { goal, meta };
}

export async function llmGoal(apiKey: string, personaHint: string, obs: Observation): Promise<Goal> {
  return (await llmGoalMeta(apiKey, personaHint, obs)).goal;
}

export const EXECUTORS = { expand: farmer, trade: trader, raid: warlord, defend: turtle } as const;

export class Strategist {
  goal: Goal = { stance: 'expand', note: 'bootstrapping' };
  decisions = 0;
  private mem: Memory = {};

  constructor(
    public client: AgentClient,
    public personaHint: string,
    private rng: Rng,
    private dry: boolean,
  ) {}

  /** One slow LLM decision (or a random one in --dry mode). */
  async decide(apiKey: string | null) {
    const obs = this.client.observe();
    if (!obs.me.cities.length) return; // wait until founded
    if (this.dry || !apiKey) {
      const stances = ['expand', 'trade', 'raid', 'defend'] as const;
      const stance = stances[Math.floor(this.rng() * stances.length)];
      const rival = obs.world.cities.find((c) => c.ownerId !== obs.playerId);
      this.goal = { stance, targetPlayerId: rival?.ownerId, note: 'dry-run random goal' };
    } else {
      this.goal = await llmGoal(apiKey, this.personaHint, obs);
    }
    this.decisions++;
    console.log(`  [${obs.me.name}] stance=${this.goal.stance}${this.goal.targetPlayerId ? ` target=${this.goal.targetPlayerId}` : ''} — ${this.goal.note ?? ''}`);
  }

  /** One fast execution step under the current goal. */
  async step(): Promise<void> {
    const obs = this.client.observe();
    let action: ClientMsg | null = null;
    if (!obs.me.cities.length) {
      action = farmer(obs, this.rng, this.mem);
    } else if (this.goal.stance === 'raid' && this.goal.targetPlayerId) {
      action = this.raidStep(obs) ?? warlord(obs, this.rng, this.mem);
    } else {
      action = EXECUTORS[this.goal.stance](obs, this.rng, this.mem);
    }
    if (action) await this.client.act(action);
  }

  /** Focused pressure on the goal's target: demand tribute once, then raid. */
  private raidStep(obs: Observation): ClientMsg | null {
    const target = this.goal.targetPlayerId!;
    const city = obs.me.cities[0];
    if (!city) return null;
    const theirs = obs.world.cities.filter((c) => c.ownerId === target);
    if (!theirs.length) return null;
    if (this.mem[`demanded:${target}`] !== true) {
      this.mem[`demanded:${target}`] = true;
      return { type: 'diplo', toPlayerId: target, kind: 'tribute', cargo: { gold: 80 }, durationHrs: 96 };
    }
    const garrison = city.units.militia + city.units.knight;
    if (garrison >= 6) {
      return {
        type: 'attack',
        cityId: city.id,
        targetType: 'city',
        targetId: theirs[0].id,
        units: { militia: Math.floor(garrison / 2) },
        intent: 'raid',
      };
    }
    if ((city.buildings.barracks ?? 0) >= 1 && city.unitCosts.militia.available) {
      return { type: 'train', cityId: city.id, unit: 'militia', count: 4 };
    }
    return null;
  }
}
