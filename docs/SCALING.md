# WorldWar — Scaling Plan (Phase 2+), grounded in how real one-world games did it

Research date: 2026-07-14. Goal: one shared Earth for **all** players (no world instances), target 100k registered / 10k–50k concurrent, evolving from today's single Node process.

---

## 1. What comparable games actually do

### Screeps — the closest match (Node.js one-world MMO)
Source: [official architecture doc](https://docs.screeps.com/architecture.html)

- **Same stack as us**: Node.js + MongoDB + Redis, ~20k lines of server JS.
- **All game state lives in MongoDB, one document per game object.** The tick pipeline reads what it needs, computes, then applies all changes as **bulk writes after the tick** — the DB is a write-behind journal, not a synchronous dependency.
- **Redis holds the tick-sync + task queues** (Redis Lists). Stateless runtime workers (40 quad-core machines) pull tasks, compute, push results. Adding compute = just adding workers.
- **Single-writer rule**: one room / one player is always processed by exactly one core — *"which rules out various race conditions."* No locks anywhere.
- Their MongoDB (24 cores / 128 GB) handles **30k update requests/sec**; disk flush once a minute.
- When one world hit its ceiling they added **shards connected by in-game portals** — spatial partitioning as the last resort, exposed as game fiction.

### Albion Online — a single world for all players, zone processes
Source: [David Salz (tech director) blog / Unite & GDC talks](https://davidsalz.de/category/game-development/)

- *"There is only a single game world shared by all players on all platforms. No separate 'shards', 'servers' or whatever."*
- The world is split into **~600 zones (1×1 km clusters); each cluster's game logic is a single thread.** Player commands enter a synchronized event queue; **DB ops, pathfinding and logging are offloaded to thread pools** that post results back into the queue.
- **"There is no real game loop"** — everything is scheduled events/timers (identical philosophy to our event-driven tick).
- **State lives in memory while you play**; Cassandra is used with *fast writes / slow reads* — written on every change ("just in case the server crashes"), read only at login/zone-change. Postgres on the side for query-heavy features (market).
- **Interest management**: grid spatial hash (10×10 m cells) + per-player interest areas with an inner "start seeing" rectangle and a larger "stop seeing" rectangle (hysteresis) — the same pattern as our Phase 1 viewport + padding.
- Farm layout: **login server + chat server + game servers (by location) + world server** for cross-zone features (guilds, parties). Client reconnects to a different game server as it moves.

### EVE Online — the famous single shard
Sources: [GDC: "The Server Technology of EVE Online: How to Cope with 300,000 Players"](https://gdcvault.com/play/1030721/The-Server-Technology-of-EVE), [Engadget architecture overview](https://www.engadget.com/2010-08-10-a-look-into-the-nuts-and-bolts-of-eve-onlines-single-shard-arch.html)

- One universe for everyone, *"held together by a single database at its nucleus."*
- The cluster assigns **one process (SOL node) per solar system** — spatial single-writer again. Proxy nodes terminate client connections (gateway layer).
- When a battle overloads one system's node, **Time Dilation (TiDi)** slows simulation time in that system instead of crashing — degrade gracefully, locally.

### BitCraft / SpacetimeDB — the modern "database is the server" approach
Source: [Clockwork Labs: SpacetimeDB and BitCraft](https://clockwork-labs.medium.com/spacetimedb-and-bitcraft-bc957a7faf40)

- Game logic is uploaded **into the database** as transactional reducers; clients connect straight to the DB. Persistence (WAL), atomic transactions (no dupe bugs), permissions, and **automatic client state sync via subscription queries** come for free.
- Honest limitation, from them: one SpacetimeDB is bounded by a single machine's memory, so BitCraft's "infinitely scalable single world" is **spatial partitions across many SpacetimeDB instances, built on top** — even the newest stack ends at geographic partitioning.

### Travian-class browser games (our genre ancestors)
They generally **don't** solve this problem — they run many separate world instances of a few thousand players each. That works commercially but abandons the one-Earth vision, so it's explicitly *not* our path (kept here for honesty).

---

## 2. The patterns every one of them shares

1. **RAM is the game, the DB is a journal.** State stays in memory; changes are written behind (bulk post-tick in Screeps, write-on-change in Albion, WAL in SpacetimeDB). Nobody queries a DB inside the simulation loop.
2. **Single writer per spatial unit.** Room (Screeps), cluster thread (Albion), solar-system node (EVE), partition (BitCraft). No locks, no races. Our single process is the degenerate one-unit case — scaling means shrinking the unit, not adding locks.
3. **Event-driven simulation, no per-entity game loop.** Albion literally has no Update() loop — timers only. We already work this way.
4. **Grid interest management with hysteresis.** Albion's inner/outer rectangles ≈ our Phase 1 viewport + 3° padding. ✅ done.
5. **Gateway layer separate from simulation.** EVE proxy nodes, Albion login/chat/game split. Connections are a different scaling problem from simulation.
6. **Queues between layers.** Redis lists (Screeps), event queues + thread pools (Albion).
7. **Geographic partitioning is the endgame, and it can be game fiction.** Screeps portals, EVE star systems, Albion zone loading screens, BitCraft partitions. Our real-Earth map with slow travel is *ideal* for this — cross-region traffic is inherently rare and slow.

---

## 3. Phase 2 options for WorldWar

### Option A+ — "Screeps/Albion plumbing, SpacetimeDB's best ideas" (recommended)
Keep the TypeScript simulation exactly as it is (single-writer, event-driven — already the proven shape) and replace the plumbing around it, in four independent steps. The "+" over the original Option A: persistence is done **WAL-style** and sync is done with **entity versioning** — the two load-bearing ideas borrowed from SpacetimeDB (see §7) without building a database product.

- **2a. WAL persistence.** Append every accepted mutation to a **write-ahead log**; snapshot the world periodically; crash recovery = load snapshot + replay log. Strictly stronger than a dirty-set flusher (zero accepted actions can be lost, not "up to N seconds"), and no harder to build — our single-writer sim means the log is just an ordered stream of state deltas. (Design note: combat/spawns use randomness, so log *state deltas*, not commands — or seed the RNG.) Store: local append-only file first, then **Postgres** (JSONB snapshot tables + a log table) when we want managed durability. The current JSON file remains as a dev-mode fallback.
- **2b. Versioned delta sync.** Give every entity a version counter bumped on mutation; each session remembers the last version it saw per entity and receives **only what changed** in its viewport (plus enter/leave events as the view moves). This is the poor-man's version of SpacetimeDB's subscription queries — sufficient because our only queries are "viewport + things I own." Cuts steady-state bandwidth by ~10–50× on top of Phase 1.
- **2c. Gateway split + pub/sub.** Move WebSocket handling into N gateway processes (or `ws` → uWebSockets.js for ~10× connection headroom). Simulation publishes per-tick change-sets to **Redis pub/sub**; gateways hold sessions + viewports + version maps and do per-client filtering (they already have the GeoIndex logic). Firebase JWT verification also moves to gateways — it never needed to be in the sim.
  - **As built (2026-07-14): no Redis needed.** The primary process runs the sim and accepts TCP connections only to hand the raw sockets to N forked gateway processes (`server/src/gateway.ts`) round-robin over Node IPC — one port, zero external infrastructure, $0. The sim publishes ONE owner-complete world blob per broadcast tick (`protocol.ts`); gateways mask private fields per viewer (`views.ts`), filter by viewport, diff per session, and serialize. Token verification lives in gateways. Redis/pub-sub only becomes necessary when gateways move to other machines — the `Pub` message is the seam where it would slot in.
- **2d. Compute offload.** Pathfinding (A*) and JSON serialization to **worker threads** (Albion offloads exactly these). The land grid is read-only shared memory.
  - **As built (2026-07-14):** attack pathfinding runs in a worker pool (`pathworker.ts`/`pathpool.ts`, each worker owns a grid copy) — the sim injects the precomputed route as a hint that `march()` only trusts when it matches exactly; WAL replay just recomputes inline (findPath is deterministic, identical result). World snapshots are serialized + written in a worker (`saveworker.ts`). Not yet offloaded: `routeCaravan` road-network routing at ship/tick time (cheap Dijkstra + short A* connectors; revisit if tick p95 says so).

**Why this order:** each step is deployable alone, nothing changes game code, 2a+2b give the biggest correctness/bandwidth wins before any process split, and every piece survives Phase 3 unchanged (region shards reuse the same log, versioning, queues, and gateways).

### Option B — SpacetimeDB rewrite
Port `game.ts` rules into SpacetimeDB reducers; get persistence, transactions, and client sync for free. **Pros:** eliminates 2a+2b outright; atomic transactions kill classes of bugs. **Cons:** full server rewrite (Rust/C# reducers), platform lock-in, young ecosystem, and BitCraft proves you *still* build spatial partitioning yourself at 100k scale. Verdict: right choice for a greenfield; poor trade for us mid-flight. Worth a spike only if Option A stalls.

### Option C — Adopt a multiplayer framework (Nakama/Colyseus/Photon)
Albion's lesson: they used Photon **only as a low-level transport** and built everything else themselves, because persistent-one-world doesn't fit match/room-based frameworks. For us this option degenerates into "use a faster WS library," which is already inside Option A (2b). Not a real alternative.

---

## 4. Phase 3 (unchanged, now evidence-backed)
Geographic region processes over the Earth grid (our 0.25° land grid gives natural boundaries), single-writer per region, cross-region movement as handoff messages carrying `(path, arriveAt)` — exactly EVE's systems / Albion's clusters / BitCraft's partitions. Optional EVE-style local degradation (slow a hot region's tick, not the world). Trigger: see §5.

---

## 5. How to evaluate (measurable gates)

Build a **bot swarm harness** first (extend `test/e2e.mjs`'s client into N scripted empires: settle, build, trade, raid). Then:

| Milestone | Test | Pass gate | Status (2026-07-14) |
|---|---|---|---|
| Baseline | bot swarm (`test/bots.mjs`) | tick p95 < 100 ms, no missed broadcasts | ✅ 300 bots: tick p95 0.6 ms, broadcast p95 82 ms |
| 2a WAL | kill -9 mid-action (`test/wal.mjs`) | **zero** accepted actions lost; recovery < 10 s; tick unaffected | ✅ SIGKILL before any snapshot; player/city/upgrades recovered; deterministic replay (same ids, same 8 node spawns) |
| 2b deltas | bots, steady state | per-client bandwidth < 2 KB/s idle, < 10 KB/s active | ✅ **1.4–1.5 KB/s while actively playing** (100 & 300 bots); required removing per-action global fan-out (actor gets instant push, others on the 2 s interval) |
| 2c gateways | 1000 active bots across 6 gateways (`test/bots.mjs`) | sim CPU flat vs baseline; gateway crash drops no sim state | ✅ tick p95 **0.4–0.9 ms at 1000 concurrent actively-playing bots** (laptop); 4.1 KB/s per bot; per-session work now runs in gateways; gateways hold no sim state and are respawned on crash. Built on fork+socket-handoff IPC — **no Redis, $0 infra** |
| 2d workers | 200 simultaneous marches (`test/marches.mjs`) | pathfinding off main thread; tick p95 unchanged | ✅ 200 Madrid→Beijing marches (~51 ms A* each) accepted in 5.0 s through a 2-worker pool; **tick p95 0.1–0.5 ms during the burst**. Snapshot writes also off-thread |
| Phase 3 trigger | sustained growth | start region split when sim tick p95 > 250 ms **or** > ~20k concurrent | — new sim bottleneck is publication building (75 ms/2 s at 1000 online, grows with world size + online count), pointing at ~5–10k concurrent per box before Phase 3 partitioning |

Rough infra at 5–10k concurrent on Option A: 1 sim VM (8–16 cores), 2 small gateway VMs, managed Postgres + Redis — order of $150–400/mo.

---

## 6. Recommendation

**Option A+, in order 2a → 2b → 2c → 2d**, keeping the simulation code untouched. It is the documented path of the two games most like ours (Screeps = same stack, Albion = same "no game loop" design), upgraded with the two SpacetimeDB ideas that fit in weeks not years, every step is independently shippable and load-testable, and nothing is thrown away when Phase 3 partitioning arrives.

---

## 7. Addendum: "Why not build our own SpacetimeDB?" (and the Google/EVE news)

### What happened with Google and EVE Online (May 2026)
- Pearl Abyss sold CCP Games back to its own management for **$120M** (having paid $425M in 2018); CCP rebranded as **Fenris Creations** ([GamesIndustry.biz](https://www.gamesindustry.biz/ccp-games-rebrands-as-fenris-creations-following-sale-from-pearl-abyss)).
- **Google DeepMind took a minority stake** — "millions" of dollars per CCP's CEO in [Bloomberg](https://www.bloomberg.com/news/articles/2026-05-06/google-deepmind-takes-minority-stake-in-maker-of-eve-online) — plus a **research partnership**: DeepMind will study *"how intelligence functions in complex dynamic systems"* using an autonomous copy of EVE Online on a local server ([Game World Observer](https://gameworldobserver.com/2026/05/07/google-deepmind-acquired-a-minority-stake-in-the-studio-behind-eve-online)).

**Reading:** Google did **not** buy server/database technology — it bought access to a persistent world as an **AI research environment** (the Atari → AlphaGo → AlphaStar lineage continued). The strategic lesson for WorldWar: the *simulation world itself* is the valuable asset; the plumbing should stay boring.

### Should we build a SpacetimeDB-like database from scratch? No — borrow, don't build.
What SpacetimeDB actually is, under the marketing: an in-memory relational engine with indexes; a WAL with snapshots and recovery; an atomic transaction engine; a sandboxed WASM module host running user logic inside the DB; **incremental subscription queries** (the genuinely hard part — computing per-client row deltas for arbitrary queries); and a multi-language client SDK matrix. Clockwork Labs' own account: ~80% of BitCraft's engineering went into this, over ~5 years of funded work — and BitCraft still needed spatial partitioning built on top.

The cautionary tale is **Improbable/SpatialOS**: over half a billion dollars raised to build general infrastructure for persistent worlds; the flagship customer game (Worlds Adrift) shut down, Unity blocked the platform, the company pivoted repeatedly. Building general-purpose game infrastructure *while* shipping a game is the best-documented way ambitious multiplayer projects die. The survivors most like us (Screeps, Albion) used boring off-the-shelf storage and spent their invention budget on the game.

**What we take instead — the three ideas, scoped to one game (ours):**
1. **WAL persistence** → step 2a. Days of work in our single-writer sim, not years.
2. **Atomic actions** → already structurally true (single thread + validate-before-commit discipline); keep it a code rule, not a transaction engine.
3. **Subscription deltas** → step 2b, as per-entity version counters for the only two queries we need ("viewport" + "mine").

What we deliberately **don't** build: the module host, arbitrary query subscriptions, multi-tenancy, SDK matrix — ~90% of SpacetimeDB's engineering, ~0% of WorldWar's needs. And because `game.ts` is pure logic, migrating onto the real SpacetimeDB later remains a viable escape hatch if our plumbing ever becomes the bottleneck.

---

## 8. Measured ceiling under realistic AI agents (2026-07-15)

Load source: the persona/goal swarm (`agents/swarm.ts`) — real play (founding,
building, trading, raiding, diplomacy), decision cadence 60–120 game-minutes,
server at 1000× with 8 gateways on a 14-core laptop. Gate: action RTT p95 ≤ 2 s
and world staleness p95 ≤ 10 s.

| Setup | 1000 agents | 1333–1500 agents |
|---|---|---|
| Co-located (agents on same laptop) | PASS | FAIL (rtt p95 3.8 s) |
| Two-machine (agents on Mac mini over LAN) | PASS (rtt p95 300 ms) | FAIL (rtt p95 6.5 s) |
| Two-machine, generator sharded 3 processes | PASS | FAIL (rtt p95 6.3 s) |
| Two-machine, **12 gateways** instead of 8 | PASS (rtt p95 465 ms) | FAIL (rtt p95 ~4 s) |
| Two-machine, generator sharded 2 processes, fresh world | PASS | **PASS at 1500** (rtt p95 1.7 s), FAIL at 2000 (rtt p95 8.3 s) |
| **+ once-per-pub entity hashing (328dc18), ethernet, 3 shards** | PASS (rtt p95 245 ms) | **PASS at 1950** (rtt p95 770 ms), marginal FAIL at 2400 (rtt p95 2.1 s vs 2 s gate) |
| **Rules v4 (markets + market personas), Wi-Fi, 3 shards** | PASS (rtt p95 ~395 ms) | **PASS at 1950** (rtt p95 1.7 s), collapse at 2400 (70 s staleness, sessions shedding — Wi-Fi bandwidth wall, sim healthy at tick p95 46 ms; ethernet rerun needed for the true v4 2000+ number) |

Measurement hygiene (learned 2026-07-15 evening): back-to-back ramps degrade
monotonically on the same hardware even with identical code — three identical
runs saw stage-1 p95 go 400 ms → 1.28 s while sim tick stayed ≤30 ms
(thermal throttling after hours of sustained load, plus orphan gateway trees
accumulating between runs). Capacity numbers are only comparable from a COLD
machine, one run per session, all orphans killed first (`pgrep -f
gateway.ts`). Also: dumping the full population into an empty world at once
(no ramp stages) fails the gate on founding-stampede contention alone —
onboarding rate matters, not just steady-state population.

Findings:
- **The ceiling is real and server-side**: ~1,000–1,500 concurrent *actively
  playing* agents per box (best run: 1,500 passed on a fresh world, 2,000
  failed with sim still healthy — tick p95 24 ms, pub p95 75 ms at 2,002
  sessions, gateways at ~400% combined CPU). Moving the load generator
  off-machine and sharding it changed little; the knee is not a test artifact.
- **The simulation is NOT the bottleneck**: at the knee the sim's tick p95 was
  10–30 ms and full publication cost 40–60 ms per 2 s cycle (2%–3% duty).
- **The wall is the gateway tier**, and adding gateways on the same box does
  not help (12 performed no better than 8): each gateway rebuilds its spatial
  and owner indexes over the *whole world* every publication, so gateway count
  multiplies that fixed cost as fast as it divides the per-session work.
- Path to more per box: make gateways incremental (diff the pub against the
  previous one instead of re-indexing the world), or ship the sim's own
  GeoIndex once per pub. Path past one box (unchanged): gateways are stateless
  WS terminators — spread them across machines in front of the one sim.
- **Update (328dc18):** per-session re-hashing was the dominant gateway cost —
  entities are now fingerprinted once per pub and sessions diff integers.
  Result: latency at every load level dropped ~7× (1,500 agents: 1.7 s →
  245 ms p95) and the knee moved to **~2,000–2,400** (1,950 passes at 770 ms;
  2,400 fails marginally at 2.1 s vs the 2 s gate) with the sim still at
  tick p95 36 ms / pub 96 ms at 2,400 sessions and 4,300 cities. Next lever:
  the per-session army/caravan scans and mask allocations in buildState
  (O(world) per session), then cross-machine gateways. Measurement notes:
  home Wi-Fi adds an 8× jitter tail in the evening (22.7 ms avg, 100 ms
  spikes vs 2.2 ms on ethernet) — LAN load tests need a wired path, and one
  swarm process saturates near 1,500 clients, so shard the generator.

Caveat: agents at 1000× think every ~4–7 s real; 1,000 such agents ≈ many more
*human* players at 1× (humans act far less often), so "1,000 agents" is a
stress floor for humans, not a cap.
