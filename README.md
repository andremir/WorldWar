# 🌍 WorldWar

A massively-multiplayer strategy game where **every player on the planet shares one persistent Earth map**. Found a city anywhere on the real world map, claim the resources around you, run supply chains, build roads and war galleys, and raid your neighbors — on real geography with real land/sea rules.

## Why this design

A true real-time RTS (unit micro like Age of Empires) can't run with the whole world on one map. WorldWar uses the **persistent-empire model** (Travian / Clash of Clans lineage): buildings, armies, and caravans take real time, battles resolve when armies arrive, and the server only needs to process events — the architecture that scales to one shared world.

## Running it

```bash
npm install

# terminal 1 — game server (ws://localhost:3001)
npm run dev:server

# terminal 2 — web client (http://localhost:5173)
npm run dev:client
```

Open http://localhost:5173, **sign in** (Google or email/password), name your empire, and click land to found your capital. Open a second browser (or incognito window) with a different account to play a rival empire and go to war.

## Accounts (Firebase Authentication)

Players sign in with **Google** or **email/password** via Firebase Auth. Your empire is bound to your Firebase UID, so signing in on any browser or device resumes the same city — identity no longer lives in the browser.

How it works end to end:

1. The client authenticates with Firebase and gets an **ID token** (`client/src/firebase.ts`).
2. It sends the token over the WebSocket as `{ type: 'auth', idToken, name? }`.
3. The server verifies the token with the Firebase Admin SDK — using only the project ID, which needs no service-account secret (`server/src/firebase.ts`) — and looks up or creates the empire by UID. A brand-new account is asked to name its empire; a returning one drops straight into its city.
4. The Firebase SDK auto-refreshes the ID token (~hourly); the client re-auths the socket transparently.

Firebase project: **`worldwar-game-0276`** (Email/Password and Google providers enabled). The web config in `client/src/firebase.ts` contains only public identifiers — safe to commit; access is governed by Firebase Auth and its authorized-domains list (`localhost` is allowed for dev).

### Configuration (env vars for the server)

| Var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3001` | WebSocket port |
| `GAME_SPEED` | `60` | Global speed multiplier. 60 = one real minute is one game hour. |
| `WORLD_FILE` | `data/world.json` | Where the world is persisted (every 30 s and on shutdown). |
| `FIREBASE_PROJECT_ID` | `worldwar-game-0276` | Firebase project whose ID tokens the server trusts. |
| `ALLOW_TEST_AUTH` | _(unset)_ | When `1`, accept `test:<uid>:<email>` tokens without Firebase. **Tests only** — never in production. |
| `ADMIN_EMAILS` | _(unset)_ | Comma-separated sign-in emails allowed to open the **🛠 Admin panel** (per-player usage stats: logins, when, session time, online now). |
| `GATEWAYS` | `2` | Number of gateway processes (WebSocket termination + per-session work). Size to CPU cores in production. |
| `PATH_WORKERS` | `2` | Worker threads for attack pathfinding (`0` = compute inline on the sim thread). |
| `METRICS` | _(unset)_ | When `1`, log sim tick + publication p95 every 10 s. |

Deploy-specific values can live in `server/.env` (KEY=VALUE lines, gitignored — copy `server/.env.example`); real environment variables take precedence.

## The world model

The server builds a **0.25° land/water grid of the real Earth** at boot from Natural Earth 50m polygons (public domain, via the `world-atlas` package). Everything that moves — armies, fleets, caravans — is routed with A* over that grid, so armies march around coastlines and ships sail through straits. Famous chokepoints (Gibraltar, Dover, Bosphorus, Suez, Panama, Bering, Malacca, Hormuz…) are carved as navigable water lanes.

## Gameplay

- **City economy**: Farm/Lumber Mill/Quarry/Gold Mine produce a base income; Town Hall caps storage and gates building levels.
- **Resource nodes** 🌲⛰️✨🌾🐟 spawn on the map around each city. Claim one with an **outpost** (within 600 km); it stockpiles goods on site.
- **Caravans** 📦 automatically haul outpost stock home along real routes — visible to every player, and **raidable**: click an enemy caravan, send troops, and the server computes an interception course. Too slow to catch it and the raid is refused.
- **Roads** 🛤 (2 levels) speed caravans +40% per level and are drawn on the map for all to see. You **draw the road's path yourself** — click waypoints to route it (through friendly land, around water, or the direct line). Caravans follow the drawn route, the cost scales with its length, and razing targets its midpoint, so where you run a road is a real decision.
- **Road cost scales with length** — a shorter road is cheaper and faster to build (the draw banner shows the live km and cost estimate as you route it). So instead of a long full road, build a cheap **connector** 🔗: a short road from your city that ends at a **junction on an existing road**, joining the whole network for a fraction of the cost.
- **Road network** 🕸: roads are a **connected network**, not isolated links. Roads that share a city, outpost, or a **junction** (snap a new road's waypoint onto an existing one while drawing — it turns cyan) fuse together, and shipments **route through the whole web** via the fastest path (Dijkstra over roads + off-road connectors). Build an on-ramp from an outpost onto your highway and its goods ride the highway home. The router only takes a road when it's actually faster, so a long detour road is ignored — true logistics.
- **Outposts can be captured**: win at an enemy outpost within range of your city and it (plus its stock) is yours; beyond range you raze it and take the goods.
- **Land vs sea**: armies without ships are refused sea crossings. A coastal city can build a **Harbor** and train **War Galleys** — each ferries 10 land units, fights, and hauls loot. Amphibious invasions follow actual sea lanes.
- **Multiple cities** (a capital + up to 20 colonies): keep an inland capital and settle expansions (e.g. a coastal city for a Harbor). When you found one you **name it yourself**. Extra cities cost resources from your capital — and **your treasury sets your allowance**: every 400🪙 held across the empire unlocks one more city slot. The more money you have, the more cities you can have; conquest ignores the gate (spoils of war). **Settling overseas** (no land route from your capital) takes a **settler fleet** — a Harbor plus 1 Merchant Ship, consumed on arrival — and claiming a resource node across the water requires the claiming city to have a Harbor. No empire presence across water without a port.
- **Sea connections**: a road can cross open water — draw it over the sea (over-water stretches render as a dashed blue **sea lane**). A sea road requires a **Harbor at both cities**, and shipping across it consumes **Merchant Ships** ⛵ (built at the Harbor, each carries 300 goods): the ships sail the cargo across and return to port. No ships, no sea shipment — so a blockaded or ship-poor port can be cut off. (Armies still need War Galleys to cross; the two fleets are separate.)
- **Trade & logistics**: ship resources between your own cities (**transfer** 🚚) or to another player (**tribute** 🎁). Every shipment is a **raidable caravan** that travels in real time, so protecting supply lines is strategy. Build **city↔city roads** to speed shipments along a corridor. Send tribute by clicking another player's city on the map.
- **Standing supply routes** 🔁: set up a link once and it auto-ships the configured cargo between two of your cities on repeat (one shipment in flight at a time). Stop it any time.
- **Attackable roads** 🧨: an enemy's interconnection road can be razed — click it on the map and march an army to it. Catapults level it in one hit; other troops knock it down a grade. Razing strips the shipment speed bonus, so cutting supply lines is a tactic.
- **Escorts** 🛡: send troops along with any shipment. If a raider attacks, the escort fights — a strong enough guard destroys the raiders and the goods get through; too weak and the raiders take losses but plunder the cargo. Escort size is visible to would-be raiders (composition isn't). A transfer's escort reinforces the destination city (a way to relocate troops); a tribute's escort marches home.
- **Soundtrack** 🎵: an ambient orchestral score — slow modal chord pads, plucked melody, war drums, wind — **generated live with the Web Audio API** (no audio files, nothing copyrighted). Toggle it with the 🎵 button in the top bar; the preference is remembered.
- **Diplomacy** 🕊: click an enemy city to **demand tribute** (goods per shipment, with a duration), **offer a truce**, or **offer permanent peace**. Accepted tribute demands auto-create a supply route from the payer to the demander (the payer can defy it — the demander is told). Truces are *softly* enforced: you CAN attack under one, but the truce shatters and you're publicly branded an **oathbreaker** 🚩 on every one of your cities. Betrayal is a choice with a price, not an error.
- **Combat & conquest**: attack vs defense power, walls +10%/level, catapults breach walls. When you win a city assault you choose the **intent**: **Raid** (loot + wreck the garrison, city survives), **Sack** (catapults demolish its buildings — a lasting setback), or **Conquer** (catapults must first batter the walls to 0, and you need a free empire slot — the city then becomes **yours**; a player who loses their last city is driven from the map and must found a new capital). Everyone sees army/caravan movements; only owners see the contents.

## Architecture

```
shared/types.ts         protocol types (client ⇄ server)
server/src/landgrid.ts  Earth land/water grid + A* pathfinding + strait carving
server/src/defs.ts      balance constants, cost/time formulas, path timing
server/src/game.ts      world state + all game rules (pure logic, no I/O)
server/src/index.ts     PRIMARY: simulation, tick loop, WAL, persistence — and the
                        TCP front door that hands sockets to gateways
server/src/gateway.ts   GATEWAY (×N forks): WebSocket termination, Firebase token
                        verification, per-session viewport filtering + delta diffing
server/src/protocol.ts  sim ⇄ gateway IPC messages
server/src/pathworker.ts / saveworker.ts   worker threads: A* + snapshot writes
client/src/main.ts      Leaflet map, city/node/caravan UI, path-following animation
client/src/net.ts       reconnecting WebSocket wrapper
```

The server is **two kinds of process on one port** (Option A+ 2c): the primary
runs the simulation and accepts TCP connections only to hand each socket to one
of `GATEWAYS` forked gateway processes over Node IPC — no load balancer, no
Redis, no external anything. The sim publishes one world blob per broadcast
tick; gateways do all per-session work (filtering, owner masking, diffing,
JSON). Heavy compute stays off the sim thread (2d): attack pathfinding runs in
a worker pool and world snapshots are serialized in a worker.

Key server principles already in place for scale:

- **Lazy accrual** — city resources and outpost stock are computed from `lastUpdate` + rate on access, never ticked per entity.
- **Event-driven tick** — the 1 s loop only completes finished builds/trainings, dispatches caravans, and resolves arrivals.
- **Stateless sessions** — a token reconnects you to your empire from any device.
- **Viewport interest management** — clients subscribe to their map view (`view` message); the server sends only entities inside it (via a geographic bucket index) plus everything the player owns. Payload scales with what you're looking at, not with world size.
- **Write-ahead log** — every accepted action is journaled (`data/wal.log`); crash recovery = snapshot + deterministic replay (all randomness is seeded through the world's PRNG). Verified by `test/wal.mjs` with a SIGKILL before any snapshot.
- **Delta sync** — after the first snapshot, sessions receive only entities whose content changed (per-entity FNV hashes), plus removals. Measured ~1.4 KB/s per active player with 300 bots (`test/bots.mjs`).
- **Non-blocking persistence** — world saves are async and atomic (tmp + rename); only shutdown saves synchronously.

## Testing

```bash
cd server
rm -f data/test-world.json data/test-wal.log data/test-wal.log.prev   # e2e needs a fresh world
PORT=3999 GAME_SPEED=100000 ALLOW_TEST_AUTH=1 ADMIN_EMAILS=admin@test.com WORLD_FILE=data/test-world.json WAL_FILE=data/test-wal.log npx tsx src/index.ts &
npx tsx test/routing.ts   # road-network router unit tests (reuse, hubs, junctions)
node test/e2e.mjs    # ~57 checks: auth, economy, supply chain, drawn-path roads, capture, naval + amphibious war, multi-city, transfers/tribute, supply routes, escorts, road-razing, sea trade, conquest, viewport IM
node test/wal.mjs    # crash recovery: SIGKILL the server mid-game, restart, verify zero lost actions + deterministic replay
node test/bots.mjs 100 30   # load harness: N bots playing; reports per-bot bandwidth (gate: <10 KB/s active)
node test/marches.mjs 200   # 2d gate: 200 long-range attacks — pathfinding in workers, tick must stay smooth (fresh server)
```

## AI agents, load testing & game research

`server/agents/` is a full agent stack on top of the public protocol — see [`server/agents/README.md`](server/agents/README.md):

- **Agent SDK** (`client.ts`): headless client with `observe()` / `act()` (act RTT = action-feedback latency).
- **Persona swarm** (`swarm.ts`): thousands of rule-based Farmers/Traders/Warlords/Turtles that found cities, trade, raid and negotiate — the realistic user-limit test. Measured: **1,000 agents on one laptop, action RTT p95 135 ms, all gates green**.
- **LLM strategists** (`strategists.ts`): Claude Haiku sets each empire's strategy at a slow cadence; personas execute it (~$0.05–0.10 per agent-hour).
- **WorldWarEnv** (`env.ts`) + **tournaments**: Gym-style `reset()/step()` environment with configurable rewards; every episode's WAL doubles as a deterministic action dataset (`export-episode.mjs`).
- **MLflow tracking** (`mlflow.ts`): swarm stages and tournament reward curves log to any `MLFLOW_TRACKING_URI` (start one with `mlflow server --backend-store-uri sqlite:///mlflow.db`).
- **🧪 The Lab** (`cd server && npm run lab` → http://127.0.0.1:4600): a web control room — launch any experiment from a form (with queueing and scheduling), watch live charts stream from MLflow, compare past runs, and start/stop a managed test game server. No CLI required.

## Roadmap to "world-size"

> The full researched scaling plan — grounded in how Screeps, Albion Online, EVE Online, and BitCraft/SpacetimeDB solved the same problem — lives in [`docs/SCALING.md`](docs/SCALING.md).

1. ~~**Interest management**~~ — ✅ done: clients receive only their viewport plus their own assets.
2. ~~**Delta updates**~~ — ✅ done: per-entity hash diffing sends only what changed (~1.4 KB/s per active player @ 300 bots); write-ahead log + deterministic replay means a `kill -9` loses zero accepted actions.
3. ~~**Gateway split (2c) + worker offload (2d)**~~ — ✅ done, without Redis: N gateway processes take the sockets/filtering/diffing (1,000 active bots: sim tick p95 <1 ms), pathfinding and snapshot writes run in worker threads (200 simultaneous long marches with zero tick impact).
4. **Sharding by geography** — partition the globe into regions, one process per region; armies crossing borders become inter-shard messages. Trigger: ~5–10k concurrent on one box.
5. **More depth** — alliances, trade between players, tech tree, leaderboards, naval blockades.
