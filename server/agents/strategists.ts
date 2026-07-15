/**
 * Run N LLM strategist agents against a server.
 *
 *   ANTHROPIC_API_KEY=sk-... npx tsx agents/strategists.ts --n 4 --url ws://localhost:3999
 *   npx tsx agents/strategists.ts --n 4 --dry          # no API key needed
 *
 * Cost model: one Haiku call per agent per --decide interval (default 120 s),
 * with the rules prompt cached — roughly $0.05–0.10 per agent-hour.
 */
import { AgentClient } from './client.ts';
import { Strategist } from './strategist.ts';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const URL = arg('url', 'ws://localhost:3999');
const N = Number(arg('n', '4'));
const DECIDE_S = Number(arg('decide', '120'));
const STEP_S = Number(arg('step', '4'));
const DRY = process.argv.includes('--dry');

const apiKey = process.env.ANTHROPIC_API_KEY ?? null;
if (!apiKey && !DRY) {
  console.error('Set ANTHROPIC_API_KEY (or pass --dry for random goals without the API).');
  process.exit(1);
}

const PERSONALITIES = [
  'An expansionist who believes land is destiny; prefers settling and outposts, fights only when crowded.',
  'A merchant prince: profit over pride. Loves trade routes and harbors; pays tribute if it is cheaper than war.',
  'A ruthless conqueror who respects only strength. Extorts the weak, honors truces only while rearming.',
  'A cautious defender: walls first, then diplomacy. Offers truces widely and never breaks an oath.',
];

const mulberry = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

console.log(`strategists: n=${N} decide=${DECIDE_S}s step=${STEP_S}s ${DRY ? '(DRY RUN — random goals)' : `model calls enabled`}`);
const strategists: Strategist[] = [];
for (let i = 0; i < N; i++) {
  const client = await AgentClient.connect(URL, `strat${i}`, `Lord${i}`);
  strategists.push(new Strategist(client, PERSONALITIES[i % PERSONALITIES.length], mulberry(0x51a7 + i), DRY));
}

// Fast execution loop.
setInterval(() => {
  for (const s of strategists) void s.step().catch(() => void 0);
}, STEP_S * 1000);

// Slow decision loop (staggered so API calls don't burst).
for (let i = 0; i < strategists.length; i++) {
  const s = strategists[i];
  setTimeout(
    () => {
      const loop = () => void s.decide(apiKey).catch((err) => console.error(`  [decide] ${err.message}`));
      loop();
      setInterval(loop, DECIDE_S * 1000);
    },
    (i * DECIDE_S * 1000) / Math.max(1, strategists.length),
  );
}

process.on('SIGINT', () => {
  console.log(`\n${strategists.reduce((n, s) => n + s.decisions, 0)} LLM decisions made. Bye.`);
  process.exit(0);
});
