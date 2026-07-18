# WorldWar AI Agents — load testing & game research

> **Research validity note:** all findings published before 2026-07-15 (goal
> completion rates, wealth comparisons, Gini/war dynamics, arena leaderboards)
> are **preliminary** — small samples, wall-clock cadence, and pre-ack RTT
> measurement. Every run now stamps git commit, rules version, game speed and
> cadence into MLflow + its results JSON; action results are exactly
> correlated (acks, durable-before-acknowledge); agent cadence is expressed in
> game-time; leaderboards report Elo and 95% CIs and label themselves
> PRELIMINARY under 30 episodes. Pool only runs with matching metadata.

## 🧪 The Lab (web control room — start here)

```bash
cd server && npm run lab     # → http://127.0.0.1:4600
```

Everything below is launchable from a browser instead of CLI flags:
- **Launch** — every method as a form (swarm, arena, evolution, DQN training,
  LLM war), with optional *scheduling*; runs queue under a concurrency cap.
- **Live** — running experiments with streaming logs and **live charts**
  (pulled from MLflow every few seconds, no manual refresh).
- **Results** — finished runs with headline output; select two runs of the
  same method to **overlay their curves**.
- **Server** — start/stop a managed test game server (speed, gateways, fresh
  world) that swarm/LLM experiments target; watch it at localhost:5173.

The Lab binds to 127.0.0.1 and persists its history in `results/lab-state.json`.
On a cloud box it must sit behind the same admin gate as the game's admin panel.

Everything here talks to the server over the normal WebSocket protocol using
test tokens, so the target server must run with `ALLOW_TEST_AUTH=1` (never in
production). Run all commands from `server/`.

## The tiers

| Tier | What | Cost | Scale |
|---|---|---|---|
| 1 | `test/bots.mjs` — scripted bots | free | thousands |
| 2 | **persona swarm** — rule-based Farmer/Trader/Warlord/Turtle | free | thousands |
| 3 | **LLM strategists** — Claude sets goals, personas execute | ~$0.05–0.10 / agent-hour | tens–hundreds |
| 4 | **WorldWarEnv** — Gym-style env for self-play / RL studies | free | per-episode |

## Files

- `client.ts` — **Agent SDK**: headless client (`AgentClient.connect → observe()/act()`); `act()` resolves on the first server response, so its `rttMs` is the action-feedback latency.
- `personas.ts` — the four rule policies (they found cities, claim nodes, build roads, trade, raid, and answer diplomacy per personality).
- `swarm.ts` — **user-limit ramp harness**:
  ```bash
  npx tsx agents/swarm.ts --url ws://localhost:3999 --ramp 250,500,1000 --stage 40
  ```
  Measures per stage: action RTT p50/p95, publication staleness, error rate. Gate: RTT p95 ≤ 2 s and errors ≤ 10%. Results → console + `agents/results/*.json` + MLflow.
- `strategist.ts` / `strategists.ts` — **Tier 3**:
  ```bash
  ANTHROPIC_API_KEY=sk-... npx tsx agents/strategists.ts --n 8 --decide 120
  npx tsx agents/strategists.ts --n 8 --dry     # no API key: random goals
  ```
  One small Haiku call per agent per `--decide` seconds (rules prompt cached); personas execute the chosen stance (expand / trade / raid+target / defend) every `--step` seconds.
- `env.ts` — **WorldWarEnv**: `reset()/step(actions) → { obs, rewards, done }`. Spawns a dedicated throwaway server per episode (own world + WAL, high game speed), auto-founds spread-out capitals, delta rewards from configurable weights (resources/cities/outposts/units/survival).
- `tournament.ts` — self-play: personas fight over fresh worlds, leaderboard + MLflow:
  ```bash
  npx tsx agents/tournament.ts --episodes 5 --steps 60
  ```
- `export-episode.mjs` — episode dataset: the WAL **is** the action log (deterministic replay thanks to the seeded RNG):
  ```bash
  node agents/export-episode.mjs <world.json> <wal.log> episode.jsonl
  ```
- `mlflow.ts` — MLflow tracking over REST (no Python in the repo). Start a tracker and everything logs automatically:
  ```bash
  mlflow server --host 127.0.0.1 --port 5005 --backend-store-uri sqlite:///mlflow.db
  MLFLOW_TRACKING_URI=http://127.0.0.1:5005 npx tsx agents/swarm.ts ...
  ```
  Experiments: `worldwar-swarm` (ramp metrics per stage) and `worldwar-tournament` (reward curves + finals per episode). Without a tracker everything still runs (one notice, then no-ops).

## Measured (M-series laptop, 6 gateways, GAME_SPEED=1000)

| Persona agents | founded | actions/40s | RTT p50 / p95 | gate |
|---|---|---|---|---|
| 250 | 250 | 1,564 | 2 / 4 ms | PASS |
| 500 | 500 | 2,754 | 2 / 4 ms | PASS |
| 1,000 | 996 | 5,182 | 2 / 135 ms | PASS |

Past ~1–2k agents the *generator* machine becomes the bottleneck — run the swarm
from a second machine (`--url ws://<server>:3001`) for honest bigger numbers.

## Goal-driven agents (`goals.ts`)

Rule-based agents can carry explicit objectives — `colonies(n)`, `treasury(gold)`,
`outposts(n)`, `vassals(n)` (extortion), `region(name, share)` (**geographical
hegemony** over a named region: Iberia, Anatolia, Maghreb… — the planner settles
inside it and SACKS the regional leader once it has catapults), `hegemon(radius)`,
`pacifist(hold)`. On completion the **ladder** assigns the next, harder rung
(`nextGoal`), so long runs keep every agent motivated. The `opportunist` trait
accepts truces while weak and breaks them when strong (public oathbreaker mark —
betrayal economics in the data).

`swarm.ts --mode goals|instinct|mixed` runs the comparison study and reports
per-goal completion rates + median times, betrayals, and goal-vs-instinct wealth.
A dedicated **observer** client watches the whole world and streams world-level
science every 30 s: total cities, empire count, **Gini coefficient** (inequality /
oligopoly), armies in flight (war intensity), plus land-scarcity (`land_fails`)
and treasury-gate (`wealth_gated`) rejection counters.

## The Arena (cross-paradigm league)

Every AI implements one `Policy` interface (`policy.ts`): observe → one move.
Learners additionally get a **22-macro discrete action menu** (economy, war,
diplomacy, naval, logistics, conquest), **legal-action masks**, and a **32-float
observation vector** (`MACROS` / `encodeObs`) — deterministic given a seed.

- `arena.ts` — mixed tournaments, seat-rotated, leaderboard + MLflow (`worldwar-arena`):
  ```bash
  npx tsx agents/arena.ts --episodes 6 --steps 40 \
    --genome agents/results/best-genome.json --brain agents/results/dqn.json
  ```
- `evolve.ts` — genetic algorithm over macro-preference genomes (co-evolution:
  genomes fight each other; top half breeds, champion preserved). Champion →
  `results/best-genome.json` (+ human-readable labeled variant). MLflow `worldwar-evolve`.
- `bridge.ts` + `py/worldwar_env.py` + `py/train_dqn.py` — the RL pipeline:
  a Gymnasium env over a stdio bridge, PyTorch DQN training with MLflow curves
  (`worldwar-dqn`), weights exported as JSON the arena can field.

First championship (6-way, 6 episodes — PRELIMINARY, n=6): evolved genome
249.9 avg (5 wins) > goal-ladder 195.6 > DQN-25ep 163.8 > farmer 81.7 =
random 81.7 > warlord 62.1. The evolved champion is an *armed pacifist
expansionist* — max militia/claims/settling/truce-offering, minimal raiding:
deterrence, discovered not designed. (Correction from review: the lineup did
not include trader or turtle, so "DQN beat the personas" means it beat FARMER
and WARLORD only, after 25 episodes; it needs 10–100× more training.)

**Rules v3 arena (5-way, 30 episodes × 40 steps, 2026-07-15):** trader Elo
1372 (340.7 ±10.5, 20 wins) > goal-ladder 1226 (236.9 ±41.4, 10 wins) >
turtle 955 > farmer 887 > **warlord 560 (85.0 ±3.4, 0 wins)** — turtle vs
farmer statistically inseparable. Despite rules v3's cheaper-to-profit
raiding (65% loot, defender exponent 1.8), war still does not pay at a
40-step horizon: armies cost upfront, and early-game neighbors are too poor
to loot. Open balance question: test longer horizons (raiding *rich* empires)
before concluding war is structurally dominated; at this horizon the arena
says build economy, not soldiers.

**DQN 300-episode championship (6-way, 30 episodes × 40 steps, 2026-07-15):**
**[INVALIDATED — do not cite]** a review found the Bellman target maximized
over illegal actions (no next-state mask in the replay buffer) and arena
inference ran unmasked while training was masked — training and evaluation
used different policies. Original (invalid) numbers kept below for the record.

**CORRECTED championship (2026-07-16, masked training + masked inference,
paired-CI arena):** the properly trained DQN places **second of six**:
trader 1368 (322.0 ±12.2, 17 wins) > **dqn 1274 (308.6 ±3.2, 7 wins)** >
goal-ladder 1084 > turtle 946 > farmer 826 > warlord 502. Every adjacent
rank separable by paired 95% CI, including trader > dqn (Δ13.4 ±12.5 —
barely). Training eval improved to +39% over random (was +24%), idle rate
7.4%. The invalid run's agent scored a CONSTANT 130.8 every episode; the
corrected agent scores 300–321 with per-episode variation and wins 7
episodes outright — masked learning didn't just move the number, it
produced a qualitatively different (adaptive) policy. RL now beats every
scripted persona except the trader's compounding routes.

*Invalid run, for the record only:* trader 1452 > goal-ladder 1167 >
turtle 1023 > dqn 947 (constant 130.8 every episode — one memorized build
order) > farmer 898 > warlord 511.
Next levers: reward shaping toward trade routes, longer horizons, opponent
randomization during training, or ε>0 at evaluation to break determinism.

## Trajectory datasets (TRAJ_LOG)

Set `TRAJ_LOG=<path.jsonl>` on any agent process (swarm, arena, evolve,
bridge/DQN) and every study doubles as an offline dataset. Record kinds, one
JSON object per line:

- `meta` — process stamp (argv, sample rate, pid)
- `decision` — a policy chose: `p` player, `pol` policy name, `o` 32-dim obs
  vector, `a` action type, `am` full action message
- `act` — the attempt hit the server: full payload, `ok`/`err` (rejections
  included — they never reach the WAL), `rtt`, `gn` game-time
- `step` — gym transition: obs vector, action, `r` reward, `d` done

`TRAJ_SAMPLE=0.1` downsamples decision/step records for mega-swarms (act
records are always kept). Combined with the WAL (deterministic world replay)
and the research ledger (strategic events), this is full data capture:
imitation learning from any persona, offline RL over recorded transitions,
and post-hoc "why did the betrayal cascade start" analysis all read from
these files. Volume guide: ~1 GB/hour at 2,000 agents unsampled — gzip old
runs.

**Conserved-fitness championship (2026-07-16, net-worth scoring counts
in-flight armies/loot/cargo/escrow):** with the evaluation bias fixed
(previous scoring treated a dispatched army or posted order as destroyed
wealth), the retrained DQN takes **first place — statistically tied with
trader**: dqn 1387 (343.8 ±8.9, 14/30 wins) ≈ trader 1296 (330.1 ±13.7,
10 wins; paired Δ13.7 ±15.1 includes 0) > goal-ladder 1032 > turtle 930 >
farmer 835 > warlord 521. Training eval +43% over random. Note warlord's
mean rose ~23% under fair accounting (armies in flight now count) but war
remains last at this 40-step horizon — the qualitative conclusion held up
under corrected measurement, with a smaller margin. Longer-horizon runs are
the open question.

**DETERMINISTIC championship (2026-07-16, logical clock + asset-aware
fitness + full provenance — the citable one):** trader retakes clear first;
the DQN is a clear second; and for the first time EVERY adjacent rank is
separable by paired 95% CI: **trader 1360 (384.9 ±9.1, 15 wins) > dqn 1276
(334.5 ±32.9, 11 wins; Δ50.4 ±39.4) > goal-ladder 1128 > farmer 907 >
turtle 831 > warlord 497**. Notable: the earlier wall-clock "DQN tied for
first" did not survive the cleaner harness — deterministic episodes with
varied seeds expose higher DQN variance (±32.9). Queued-investment
accounting also flipped farmer above turtle (active builders were being
under-counted). The 5-episode training eval read -1% vs random (n=5 noise;
the random baseline also gained from asset-aware scoring) while the
30-episode arena shows the trained net's real strength — small-n evals are
decorative, the arena is the measurement. Full stack: masked training =
masked inference, logical time, asset-aware fitness, paired CIs, stamped
seeds/brain/rules provenance.

**MULTI-SEED championship (2026-07-16, 5 independently trained seeds ×
300 eps, obs v2 with social/market macros, deterministic arenas):** the DQN
places **top-2 in all five seeds — ranks [1, 1, 2, 2, 2]** — with cross-seed
Elo 1295 ± 126 (95% CI) and score 367.9 ± 24.7. In two of five seeds the
learned agent beat the trader outright (16 and 14 wins of 30). One seed is
an anecdote; five say: RL reliably reaches the top tier of this game, and
whether it edges the best scripted strategy depends on the training draw.
Summary: agents/results/multiseed-summary.json (per-seed brains carry full
training provenance).

**Exposure experiment #1 (2026-07-16, randomized, n=600, pre-registered):**
does wider information exposure change behavior? 298 agents got 12° viewports
vs 302 controls at 4° (seeded assignment), 15 real minutes at 1000×, outcomes
from the server ledger. **Result: null.** Trades-any 76.8% vs 75.8% (z=0.29),
diplo 31.5% vs 30.8% (z=0.20), battles 21.8% vs 23.5% (z=-0.50). Mechanistic
reading: scripted persona/goal policies act on NEARBY entities (distance-capped
target selection, own-city order books), so extra exposure is delivered but
never consumed — information causes nothing when the decision rule ignores it.
That is itself a finding, and it fixes the next design: exposure effects need
information-SENSITIVE agents (learners whose obs includes the price/social
features, or LLM strategists). Artifacts: exposure-experiment-summary.json,
exposure-run.json (assignments), exposure-ledger.jsonl (309k events).

**Exposure experiment #2 (2026-07-17, randomized, n=400 trained DQN agents):**
the follow-up the #1 null demanded — same 12° vs 4° viewport intervention,
but on information-SENSITIVE agents. **Result: a large causal effect exactly
where the mechanism predicts one.** Diplomatic contact: treated 17.5% vs
control 3.0% (z = 4.78, p < 1e-5) — the tribute-demand macro targets rivals
up to 2,500 km away, which a 4° window hides and a 12° window reveals.
Clean nulls where predicted: outpost claims (targets within 550 km are
visible to BOTH arms; z = -0.54) and alliance creation (saturated at ~85%
in both arms). Battles and market orders floored at zero for this brain in
this population — untestable here, noted honestly. Together with #1: in this
world, information exposure causes behavior only through agents whose
decision rules consume distant state — scripted locals ignore it, learned
agents convert it into diplomacy. Artifacts: exposure2-summary.json,
exposure2-run.json, exposure2-ledger.jsonl.

**Exposure experiments #3-#4 (2026-07-17): replication + dose-response.**
#3 replicated the design on the seed-44 brain and found a different
personality entirely — near-universal diplomacy (88-92%) and trading (76-82%)
where seed 33 had none — with the treatment effect emerging in its one
non-saturated channel: **alliance participation 100% vs 90.5% (z = 4.47)**.
#4 ran seed 33 across five viewport doses (2°/4°/8°/12°/16°, ~80 agents
each): diplomatic contact rose **0% → 9.3% → 14.7% → 18.4%**, then
saturated at 13.2% for 16° — trend z = 2.94 — plateauing exactly where the
2,500 km demand radius is fully covered by the viewport, i.e., where more
information stops adding targets. Together with #1-#2: information exposure
causes social behavior in this world (a) only through agents whose policies
consume it, (b) through seed-dependent channels, and (c) monotonically up to
the mechanistic saturation point. Zero battles in any arm of any experiment
— both champion seeds are pure social-economic players. Artifacts:
exposure{3,4}-{run,summary}.json + ledgers.

**Exposure experiment #5 (2026-07-17): LLM strategists — PRELIMINARY, no
detected effect.** `swarm.ts --mode llm` puts a Haiku 4.5 strategist
(claude-haiku-4-5) on the viewport-treatment harness — the model picks a coarse
stance (expand/trade/raid/defend) every ~90 s real; scripted persona executors
run it fast. A 60-agent pilot pointed *negative* (diplomacy 16% vs 34%,
z = −1.58) but that was underpowered and confounded (the cautious persona landed
3 treated vs 13 control). The full one-world run (200 treated / 200 control)
showed **no detectable difference in whether an agent ever proposed diplomacy:
24.5% vs 25.5%, risk-diff −1.0 pt, 95% CI [−9.5, +7.5], z = −0.23** — real trades
(market_trade) 13% vs 17.5% (n.s.), alliances and battles near-zero in both arms.

What this does and does NOT show. It argues against another DQN-sized
+14.5-pt diplomacy effect surviving *this* setup. It does **not** establish a
true null or measure Haiku generally, for four reasons, all open: (1) all 400
agents share ONE world and interfere (proposals, wars, prices), so the p-value
is a within-world descriptive contrast, not a networked-system test — "no
detected effect" ≠ equivalence; (2) this tests the coarse **adapter**, not the
model — the LLM's chosen targetPlayerId is discarded (swarm calls
EXECUTORS[stance] directly; targeting lives only in Strategist.step), so the
channel where distant information would matter most never reaches the outcome;
(3) the viewport is applied only after an agent founds a city, so the first
decision(s) run on the default full-world view; (4) the run logged no stance
distributions, prompt rival-counts, tokens, or errors, so no mechanism claim is
supported and the ≈$3 / ~3.6k-call figure is an unverified estimate. Treatment
was also not blocked by persona/spawn. Provenance gap: the run.json records
commit 29ed65c, but --mode llm was uncommitted at run time and landed later as
f80b099. See exposure6 for the corrected multi-world design. New tools:
`--mode llm` in swarm.ts, `analyze-exposure.mjs` (validated — reproduces #2's
diplo z = 4.78 exactly; measures diplo/alliance/trades/battle only, the real
research-ledger kinds). Artifacts: exposure5-{ledger,summary}.json,
exposure5-pilot-{ledger,summary}.json, swarm-*.json run files.

**Exposure experiment #6 (2026-07-17): corrected multi-world design — harness
validated, science underpowered.** Rebuilt to answer #5's four open problems.
Five INDEPENDENT worlds (separate servers, no cross-world interference), each at
a randomized viewport-saturation (0 / 25 / 50 / 75 / 100% of agents wide), 20
Haiku agents each. Fixes carried by the new harness: the LLM's chosen
targetPlayerId is now ROUTED (raid → tribute → attack), viewports are applied +
warmed up before any prompt, every decision is logged (stance/target/rival-count/
tokens/latency/errors), treatment is persona-blocked, and a manifest records the
clean commit + measured cost. Analysis treats the WORLD as the unit of
randomization: world-level slope with a permutation p-value (no within-world
independence assumed), plus cluster-SE direct effect and spillover.

Result at this (deliberately minimal, ~$8) scale: **no effect on anything, and
the harness works.** World-level diplomacy density is flat at 25% across every
saturation 0→100% (perm_p = 1) — making more of the world information-rich
changed nothing. The within-world direct effect is +8 pts but swings −7 to +25
across the three mixed worlds (95% CI [−10, +27], p = 0.36); spillover null;
alliances/trades/battles had zero events at 20 agents × 500 s. Two things the
now-working decision log shows: (a) the manipulation is real — wide agents
carried **723 rival cities** in their prompts vs **306** for narrow (~2.4×,
~24 k vs ~10 k tokens); (b) Haiku nonetheless chose only *expand* (78%) or
*defend* (22%), **never raid or trade** in 460 calls, so the target-routing path
never even activated and the stance mix barely moved between arms. That is the
same story as #5 — the coarse-stance channel doesn't convert the information
difference into different strategy — now with the interference, provenance, and
mechanism gaps closed. Caveat: 5 worlds × 1 rep is far too few for real power;
scale reps/agents/duration for an inferential claim. Debugging note: the first
two sweeps silently produced 4/5 dead worlds (a port-collision + a
gameSpeed-fallback bug) — caught only because the decision log came up empty,
which is exactly why #4's "log everything" mattered. New tools:
`run-multiworld.mjs`, `analyze-multiworld.mjs`. Committed artifacts:
exposure6-analysis.json, exposure6-manifest.json (per-world ledgers/decisions/
run files are local, git-ignored like all prior ledgers).

**Action-space upgrade + exposure experiment #7 (2026-07-17): a world that
actually plays.** #6's post-mortem said the real bottleneck was the adapter, not
the model — the LLM only ever picked expand/defend because that's all the
4-stance wrapper let it express. So `--mode llm` was rebuilt to let the model
name concrete, targeted intents — diplomacy {tribute|truce|peace|ally, target},
war {target, raid|sack|conquer}, and how to answer proposals — carried out by a
faithful executor; alliances now form by JOINING (client tracks the leaderboard;
"ally" joins the largest bloc, unique tags on create). Single-world validation
(24 Haiku agents): the model uses the whole vocabulary — all four stances,
tribute 175 / truce 328 / ally 58 / peace 28 across 589 named targets, conquer
intents — and the ledger came alive: **83 diplomacy proposals, a 6-member
alliance, 22 battles** where the old adapter produced ~0-2. #7 then re-ran the
5-world saturation sweep on this living system. Every world now behaves
(diplomacy 31-39, alliances 2-4, battles 0-27 per world). First exposure signal
with something real to measure — all underpowered at 5 worlds × 1 rep, but the
point estimates lean the same way: wider viewports → marginally **less**
diplomacy-proposing (world-slope −0.12, perm p 0.10) and **less** war (battle
direct effect −0.06 pt, p 0.07; the two highest-saturation worlds had zero
battles) and slightly more allying (n.s.). Suggestive "more information → more
cautious, less violent," opposite to the trained DQN's information-hunger and
needing a powered run to confirm. Manipulation real (723 vs 306 rivals);
measured cost $6.31. Trades stay inert — there is no market-order intent, only
diplo/war/alliance. Committed artifacts: exposure7-analysis.json,
exposure7-manifest.json.

**Exposure experiment #8 (2026-07-18): POWERED — wider information makes LLM
agents less violent.** The confirmatory run #7 called for: 15 independent worlds
across the full saturation gradient (0/25/50/75/100% wide, 3 worlds each), 30
Haiku agents per world, on the living action-space system. World is the unit of
randomization (permutation-inference p-values make no within-world independence
assumption). **Headline, significant on both estimands: more information → less
war.** Battle: world-level slope −0.071 (**perm p = 0.001**), within-world direct
effect −0.069 (**p = 0.001**, 95% CI [−0.11, −0.03]). Battle density falls down
the gradient — **30 → 8 → 19 → 2 → 0 per world** as saturation rises — hitting
**zero once every agent is wide.** The mechanism is right there in the decision
log: **wide agents chose the "raid" stance 0 times in 812 calls; narrow agents
chose it 38 times.** A narrow view nudges an agent to raid the nearest visible
rival; a wide view of the crowded neighborhood never does. Secondary (direct
effects significant, world-level n.s.): wide agents propose slightly **less**
diplomacy (−0.068, p = 0.018) and form slightly **more** alliances (+0.118,
p = 0.043). Trades null (no market intent). This is the first well-powered
exposure result in the program, and it is the **opposite** of the trained DQN
(#2, which turned information into aggression, z = +4.78): a coarse-RL policy
weaponizes information, a stronger LLM policy pacifies with it. Caveats: one
model (Haiku), one action design, 15 worlds; the diplo/alliance world-level
(spillover) effects are not significant — only the direct within-world effects
are. Manipulation real (710 vs 297 rivals). Measured decision cost $26.73 (1
error / 1556 calls); the true spend was higher because a multi-world
orchestrator bug forced the high-saturation worlds to be run as fresh single
batches and merged (valid — worlds are independent units). **That bug is now
fixed** (see below), so a clean single powered run is possible going forward.
Committed artifacts: exposure8full-analysis.json, exposure8full-manifest.json.

**Multi-world orchestrator root-cause fix (2026-07-18).** The "servers past the
first batch fail to start" failures were misdiagnosed twice as resource
exhaustion (longer timeouts, process-group teardown — neither helped). Capturing
the server logs (previously `stdio: 'ignore'`) revealed the truth: every world's
server read/wrote the SAME default `data/world.json`, so concurrent saves raced
on the tmp→snapshot→.bak rotate and corrupted it, and the next server refused to
boot over "corrupted saves." Fix: a `NO_SAVE=1` server flag (ephemeral research
servers load the snapshot read-only and never persist) plus a per-world
`WAL_FILE`; the orchestrator sets both and now captures per-world server logs.
Verified free in `--mode goals`: 9/9 worlds start across 3 batches (was 6/9),
and the canonical world.json is left untouched. `run-multiworld.mjs` also gained
a `--mode` passthrough so infra can be tested without spending on the API.

## Research ideas this unlocks

- Logistics emergence: do agents rediscover connector-road hubs and chokepoints (Gibraltar, Suez)?
- Diplomacy studies: truce honoring vs. betrayal rates by persona/LLM personality (oathbreaker marks are in the data).
- Economy balance: which resource binds first; tribute-racket equilibria.
- Map fairness: reward by spawn region across many episodes.
- Imitation/RL: train policies on exported episodes; evaluate in `WorldWarEnv` against the persona baselines.
