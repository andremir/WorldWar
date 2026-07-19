# Deploying WorldWar

WorldWar deploys as **one Docker container**: the game server runs the simulation
*and* serves the built web client from the same origin/port. So a cloud deploy is
a single service with one domain — WebSocket and static files share `$PORT`. No
database, Redis, or load balancer.

Live demo: **https://worldwar-production.up.railway.app** (guest mode — click
"Play as guest").

## How it fits together

- `Dockerfile` (repo root) is multi-stage: stage 1 builds the client (`vite
  build`), stage 2 runs the server with the client bundle copied to
  `CLIENT_DIR=/app/client-dist`.
- The gateway's HTTP server serves those static files for plain GETs (with an
  SPA fallback) and routes WebSocket upgrades to the game (`server/src/gateway.ts`).
- The client connects **same-origin `wss://`** in production, `:3001` in local dev
  (`client/src/net.ts`); `VITE_WS_URL` overrides both.

## Environment variables

| Var | Purpose |
| --- | --- |
| `PORT` | Injected by the host; the server binds it. |
| `ALLOW_TEST_AUTH=1` | Enables **guest play** (no Firebase). Set this for a public demo. |
| `CLIENT_DIR` | Where the server finds the built client (set to `/app/client-dist` in the Dockerfile). |
| `GAME_SPEED` | Tempo (default `60` = 1 real minute ≈ 1 game hour). |
| `GATEWAYS` / `PATH_WORKERS` | Concurrency; `1`/`1` is fine for a small box. |

For **real accounts instead of guest**: drop `ALLOW_TEST_AUTH`, pass the client's
`VITE_FIREBASE_*` as Docker build args (see `client/.env.example`), and add your
deploy domain to the Firebase project's authorized-domains list.

## Test the exact image locally first

```bash
docker build -t worldwar .
docker run --rm -e PORT=8099 -e ALLOW_TEST_AUTH=1 -p 8099:8099 worldwar
# → http://localhost:8099  (click "Play as guest")
```

## Deploy to Railway

The Railway CLI (`railway login`) drives it end to end:

```bash
railway init -n WorldWar                                   # create the project
railway add --service worldwar --variables "ALLOW_TEST_AUTH=1" --variables "GAME_SPEED=60"
railway up -c --service worldwar                           # build the Dockerfile + deploy
railway domain                                             # get a public https/wss URL
railway volume add -m /app/server/data                     # persist the world across restarts
```

Redeploy after any change with `railway up`. A fresh deploy starts with an **empty
world** (players found the first cities); the volume keeps it between restarts.

## Cost

A small always-on service is roughly **$5/month** on Railway's usage-based
pricing — there's no database or bandwidth-heavy CDN to pay for, and the client
is served by the same container. Budget hosts (Hetzner/DO/Fly) run similar specs
for less; AWS/GCP cost several times more, mostly on WebSocket egress. See the
main README for scale-vs-cost detail. **LLM research runs are separate** — they're
on-demand API spend, not part of hosting.
