#!/bin/bash
# Full test gate: boots a fresh throwaway server, runs the e2e + marches
# suites against it, and always tears it down. Usage: npm test (from server/).
set -u
cd "$(dirname "$0")/.."

PORT="${TEST_PORT:-3777}"
WORLD=data/test-world-ci.json
WAL=data/test-wal-ci.log
LOG="${TMPDIR:-/tmp}/worldwar-test-server.log"

cleanup() {
  [ -n "${SERVER_PID:-}" ] && kill -9 "$SERVER_PID" 2>/dev/null
  for p in "$PORT" $((PORT + 2)); do
    lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null | xargs kill -9 2>/dev/null
  done
  rm -f "$WORLD" "$WORLD.bak" "$WAL" "$WAL.prev"
  true
}
trap cleanup EXIT
cleanup

PORT=$PORT GAME_SPEED=100000 ALLOW_TEST_AUTH=1 ADMIN_EMAILS=admin@test.com \
  WORLD_FILE=$WORLD WAL_FILE=$WAL ALLOW_FRESH_WORLD=1 \
  npx tsx src/index.ts > "$LOG" 2>&1 &
SERVER_PID=$!

wait_ws() { # /stats comes up before the WS gateways — wait for a real WS accept
  for i in $(seq 1 60); do
    node -e "
const WebSocket = require('ws');
const ws = new WebSocket('ws://localhost:$1');
ws.on('open', () => { ws.close(); process.exit(0); });
ws.on('error', () => process.exit(1));
setTimeout(() => process.exit(1), 1500);
" && return 0
    sleep 0.5
  done
  return 1
}

wait_ws "$PORT" || { echo "server never became WS-ready"; exit 1; }

FAIL=0
WW_URL=ws://localhost:$PORT WW_STATS_URL=http://localhost:$((PORT + 1))/stats node test/e2e.mjs || FAIL=1

# Self-contained suites (spawn their own servers)
node test/integrity.mjs || FAIL=1
node test/wal.mjs || FAIL=1
npx tsx test/routing.ts || FAIL=1

# marches needs its own fresh world (empty Madrid/Beijing spots) — and its
# own port, so a lingering socket from server #1 can never bite.
kill -9 "$SERVER_PID" 2>/dev/null; sleep 1
rm -f "$WORLD" "$WORLD.bak" "$WAL" "$WAL.prev"
PORT=$((PORT + 2))
PORT=$PORT GAME_SPEED=100000 ALLOW_TEST_AUTH=1 \
  WORLD_FILE=$WORLD WAL_FILE=$WAL ALLOW_FRESH_WORLD=1 \
  npx tsx src/index.ts > "$LOG" 2>&1 &
SERVER_PID=$!
wait_ws "$PORT" || { echo "marches server never became WS-ready"; exit 1; }
WW_URL=ws://localhost:$PORT node test/marches.mjs || FAIL=1

if [ "$FAIL" -ne 0 ]; then
  echo "❌ TEST GATE FAILED (server log: $LOG)"
  exit 1
fi
echo "✅ TEST GATE PASSED"
