FROM node:22-bookworm-slim AS ui-build

WORKDIR /app/ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY ui/ ./
ARG VITE_CLERK_PUBLISHABLE_KEY
ENV VITE_CLERK_PUBLISHABLE_KEY=$VITE_CLERK_PUBLISHABLE_KEY
RUN npm run build

FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
# Audit runs separately; image builds must not wait for the advisory service.
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends tini ffmpeg libcap2-bin \
  && rm -rf /var/lib/apt/lists/* \
  && setcap 'cap_net_bind_service=+ep' /usr/local/bin/node \
  && groupadd --gid 10001 harness \
  && useradd --uid 10001 --gid harness --create-home --home-dir /home/harness --shell /usr/sbin/nologin harness

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=ui-build /app/ui/dist ./ui/dist

RUN mkdir -p /data \
  && chown -R harness:harness /data /home/harness

ENV NODE_ENV=production \
    VH_APP_HOST=0.0.0.0 \
    VH_APP_PORT=3210 \
    VH_UI_DIST_DIR=/app/ui/dist

USER harness
EXPOSE 3210
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/infrastructure/index.js"]
