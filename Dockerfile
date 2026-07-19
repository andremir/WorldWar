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
# Firebase web config is baked into the client at build time (public identifiers).
# Railway passes these as build args from the service variables; if unset, the
# client runs guest-only. Guest login stays on as an instant-demo fallback.
ARG VITE_FIREBASE_API_KEY
ARG VITE_FIREBASE_AUTH_DOMAIN
ARG VITE_FIREBASE_PROJECT_ID
ARG VITE_FIREBASE_STORAGE_BUCKET
ARG VITE_FIREBASE_MESSAGING_SENDER_ID
ARG VITE_FIREBASE_APP_ID
ENV VITE_ALLOW_GUEST=1 \
    VITE_FIREBASE_API_KEY=$VITE_FIREBASE_API_KEY \
    VITE_FIREBASE_AUTH_DOMAIN=$VITE_FIREBASE_AUTH_DOMAIN \
    VITE_FIREBASE_PROJECT_ID=$VITE_FIREBASE_PROJECT_ID \
    VITE_FIREBASE_STORAGE_BUCKET=$VITE_FIREBASE_STORAGE_BUCKET \
    VITE_FIREBASE_MESSAGING_SENDER_ID=$VITE_FIREBASE_MESSAGING_SENDER_ID \
    VITE_FIREBASE_APP_ID=$VITE_FIREBASE_APP_ID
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
