# Single-service deploy (Railway et al.): builds the web client, then runs the
# game server which serves that client from the same origin/port. One domain,
# WebSocket + static on the same $PORT.

# ---- stage 1: build the web client ----
FROM node:22-slim AS client
WORKDIR /app
COPY client/package.json ./client/package.json
RUN cd client && npm install --no-audit --no-fund
COPY shared ./shared
COPY client ./client
# Guest login on (no Firebase needed for a public demo). To use Firebase instead,
# pass VITE_FIREBASE_* build args and drop VITE_ALLOW_GUEST.
ENV VITE_ALLOW_GUEST=1
RUN cd client && npx vite build

# ---- stage 2: server runtime ----
FROM node:22-slim
WORKDIR /app
COPY server/package.json ./server/package.json
RUN cd server && npm install --no-audit --no-fund
COPY shared ./shared
COPY server ./server
COPY --from=client /app/client/dist ./client-dist
WORKDIR /app/server
ENV NODE_ENV=production
ENV GATEWAYS=1
ENV PATH_WORKERS=1
ENV CLIENT_DIR=/app/client-dist
# Railway injects $PORT; the server reads process.env.PORT. World state persists
# to /app/server/data (mount a volume there). Set ALLOW_TEST_AUTH=1 for guest play.
CMD ["npx", "tsx", "src/index.ts"]
