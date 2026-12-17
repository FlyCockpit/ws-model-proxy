FROM node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS base

ARG APT_CACHE_DATE=static

# Runtime base:
#   - openssl: required by Prisma query engine
#   - postgresql-client: psql, pg_dump and pg_restore for the optional
#     pre-migration backup and the `backup` / `restore` image commands
#     (scripts/backup/). Debian 13's client is PostgreSQL 17, the supported
#     server major; a client older than the server cannot dump it, so a newer
#     Postgres server needs a newer client here.
# `apt-get upgrade` pulls the latest Debian 13 security patches for packages
# already in the node:26 trixie-slim base (glibc, libcap2, systemd libs, etc.) — the base image
# lags the Debian point release, so Trivy fails on fixable HIGH CVEs without it.
RUN echo "APT cache date: ${APT_CACHE_DATE}" && apt-get update -y && apt-get upgrade -y && apt-get install -y \
  openssl \
  postgresql-client \
  util-linux \
  tini \
  && rm -rf /var/lib/apt/lists/*

# Node.js 26.15.1 security release (CVE-2026-143945). Until the
# node:26.15.1-trixie-slim image is published, overlay the official
# SHA-256-verified v26.15.1 linux tarball onto the 26.13.1 base so every stage
# built FROM this one runs 26.15.1. The download tools are installed only for
# this step and purged again, so the image still ships no curl or wget.
# Drop this block once the FROM line moves to a node:26.15.1 (or later) image.
ENV NODE_VERSION=26.15.1
RUN set -eux; \
  savedAptMark="$(apt-mark showmanual)"; \
  apt-get update -y; \
  apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
  arch="$(dpkg --print-architecture)"; \
  case "$arch" in \
    amd64) NODE_ARCH=x64; NODE_SHA256=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae ;; \
    arm64) NODE_ARCH=arm64; NODE_SHA256=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420 ;; \
    *) echo "unsupported architecture for the Node.js overlay: $arch" >&2; exit 1 ;; \
  esac; \
  tarball="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"; \
  curl -fsSLo "/tmp/${tarball}" "https://nodejs.org/dist/v${NODE_VERSION}/${tarball}"; \
  echo "${NODE_SHA256}  /tmp/${tarball}" | sha256sum -c -; \
  rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node; \
  tar -xJf "/tmp/${tarball}" -C /usr/local --strip-components=1 --no-same-owner; \
  rm -f "/tmp/${tarball}" /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md; \
  apt-mark auto '.*' > /dev/null; \
  [ -z "$savedAptMark" ] || apt-mark manual $savedAptMark > /dev/null; \
  apt-get purge -y --auto-remove -o APT::AutoRemove::RecommendsImportant=false; \
  rm -rf /var/lib/apt/lists/*; \
  test "$(node -v)" = "v${NODE_VERSION}"; \
  npm --version

# --- Build-time base ---
# Adds git + pnpm. Not inherited by the final runtime image.
FROM base AS build-base

RUN apt-get update -y && apt-get install -y \
  git \
  && rm -rf /var/lib/apt/lists/*

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV NODE_OPTIONS="--max-old-space-size=4096"
# Node 25+ no longer bundles corepack, so pnpm comes from npm (build stages only).
# Keep the version equal to package.json's packageManager.
RUN npm install -g pnpm@12.18.0

# --- Builder stage ---
# pnpm install runs here with source files present so workspace symlinks resolve correctly
FROM build-base AS builder

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml turbo.json ./
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
COPY packages/api/package.json packages/api/
COPY packages/auth/package.json packages/auth/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/env/package.json packages/env/
COPY packages/i18n-translate/package.json packages/i18n-translate/
COPY packages/mailer/package.json packages/mailer/
COPY packages/test-utils/package.json packages/test-utils/
COPY packages/ui/package.json packages/ui/

# Prisma schema + config must be present before install (postinstall runs prisma generate)
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma packages/db/prisma
# prisma.config.ts imports @ws-model-proxy/env/root-dotenv, so env's sources must
# exist before install too — the config is loaded by `prisma generate`.
COPY packages/env/src packages/env/src

# Strip the root `postinstall` (which only runs `lefthook install`, a dev-only
# git hook installer that errors without a real repo). The real package.json is
# restored by the subsequent `COPY . .`, so this only affects the install step.
RUN node -e "const f='package.json';const p=JSON.parse(require('fs').readFileSync(f));delete p.scripts.postinstall;require('fs').writeFileSync(f,JSON.stringify(p,null,2))"

RUN pnpm install --frozen-lockfile

COPY . .

# Keep the restored root package.json from reintroducing the dev-only lefthook
# installer in later Docker build steps after the full source tree is copied.
RUN node -e "const f='package.json';const p=JSON.parse(require('fs').readFileSync(f));delete p.scripts.postinstall;require('fs').writeFileSync(f,JSON.stringify(p,null,2))"

# Remove any stale .js files next to .tsx route files (breaks TanStack Router)
RUN find apps/web/src/routes -name '*.js' -delete 2>/dev/null || true

# Build-time client env. Vite inlines VITE_* into the SPA bundle during the
# build below; VITE_APP_NAME is also carried into the runner stage so the
# server's 2FA TOTP issuer matches the built display name (and runtime env
# overrides it). Some platforms do not automatically expose runtime env vars
# to Docker builds. Pass these as build args when building the image. All are
# optional; an empty value falls back to the app default (VITE_APP_NAME ->
# "WS Model Proxy", VITE_SERVER_URL -> window.location.origin). Changing the
# inlined web bundle values requires a REBUILD, not just a restart.
ARG VITE_APP_NAME=""
ARG VITE_SERVER_URL=""
ENV VITE_APP_NAME=$VITE_APP_NAME \
    VITE_SERVER_URL=$VITE_SERVER_URL

# Deterministic build version. The web build (vite.config.ts → getBuildVersion())
# prefers process.env.BUILD_VERSION over `git rev-parse` — and `.git` is excluded
# from the Docker context, so without this the build falls back to a random UUID
# per build (a fresh "version" on every rebuild of the SAME commit). Pass a
# stable value (the git SHA) so identical content keeps the same version across
# rebuilds. Empty = falls back to the random UUID. Set BUILD_VERSION to the
# commit SHA in your image build pipeline to make it stable.
ARG BUILD_VERSION=""
ENV BUILD_VERSION=$BUILD_VERSION
# Carry the build-time display name into the server runtime so the 2FA TOTP
# issuer matches the web title/header (a runtime `-e VITE_APP_NAME=...` overrides it).
ARG VITE_APP_NAME=""
ENV VITE_APP_NAME=$VITE_APP_NAME

# --- Turborepo Remote Cache ---
# Optional and off by default: with no token, turbo reports NotLinked and the build runs
# normally with its local cache only. To replay cached app outputs from a remote cache, set
# BOTH a team and a token (a token alone is ignored). The token is a BuildKit secret, never a
# build arg (build args are recorded in the image history):
#   docker build --secret id=turbo_token,env=TURBO_TOKEN --build-arg TURBO_TEAM=… .
# The secret exists only for the build command below; no layer, ENV or later stage keeps it.
# Self-host the cache? add a matching `ARG TURBO_API=""` and pass it on the same command.
ARG TURBO_TEAM=""
RUN --mount=type=secret,id=turbo_token,required=false \
    TURBO_TOKEN="$(cat /run/secrets/turbo_token 2>/dev/null || true)" \
    TURBO_TEAM="$TURBO_TEAM" \
    pnpm turbo build --filter=server --filter=web

# Verify build outputs exist
RUN test -f apps/server/dist/index.mjs && test -d apps/web/dist/client && test -d apps/web/dist/server

# --- Production deps stage ---
FROM build-base AS prod-deps

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/api/package.json packages/api/
COPY packages/auth/package.json packages/auth/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/env/package.json packages/env/
COPY packages/i18n-translate/package.json packages/i18n-translate/
COPY packages/mailer/package.json packages/mailer/
COPY packages/test-utils/package.json packages/test-utils/
COPY packages/ui/package.json packages/ui/

# Prisma schema + config needed for postinstall
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/prisma packages/db/prisma
# prisma.config.ts imports @ws-model-proxy/env/root-dotenv (also needed at
# runtime by `prisma migrate deploy`, which loads the same config).
COPY packages/env/src packages/env/src

# Install prod deps for BOTH the server and the web app. The server bundle
# imports the built web SSR handler (apps/web/dist/server), which leaves `react`
# external — so web's runtime deps must be present in the image for SSR to load.
# --include-workspace-root adds the root package's prod dependencies: only
# @aws-sdk/client-s3, which scripts/backup/s3.mjs loads for BACKUP_S3_* uploads
# and s3:// restores (resolved from /app/node_modules).
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter=server... --filter=web... --include-workspace-root

# TypeScript is only needed while building and type-checking. It can appear in
# prod node_modules as an optional/types peer of runtime packages; remove it
# from the production dependency layer so the runtime image does not ship tsc
# or its platform-native TS 7 binary.
RUN rm -rf node_modules/.pnpm/typescript@* \
  node_modules/.pnpm/@typescript+typescript-* \
  node_modules/typescript \
  apps/server/node_modules/typescript \
  apps/web/node_modules/typescript

# --- Runner stage ---
# Server image: Hono API + SSR bundle + static web SPA. Ships the Prisma CLI,
# the committed migrations, and postgresql-client: the entrypoint migrates on
# boot (MIGRATE_ON_START, default true for the server), the `migrate` command
# runs the same runner as a one-shot job, and `backup` / `restore` run
# scripts/backup/. See docs/schema-migrations.md.
# No .env files are COPYed into the image — production env values are injected
# at runtime by the container platform.
FROM base AS runner

ENV NODE_ENV=production
# The same build identifier at runtime: a 40-hex BUILD_VERSION is the server's commit (the
# commit of the wsmp release it serves), so the Nodes page can tell two builds of one version
# apart. Empty: nodes are compared by version only.
ARG BUILD_VERSION=""
ENV BUILD_VERSION=$BUILD_VERSION
# Carry the build-time display name into the server runtime so the 2FA TOTP
# issuer matches the web title/header (a runtime `-e VITE_APP_NAME=...` overrides it).
ARG VITE_APP_NAME=""
ENV VITE_APP_NAME=$VITE_APP_NAME
ENV NODE_OPTIONS="--max-old-space-size=512"
WORKDIR /app

# Copy workspace config (needed for pnpm --filter at runtime)
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/db/package.json packages/db/
# packages/db/prisma.config.ts imports @ws-model-proxy/env/root-dotenv, and the
# migration runner loads that config when running `prisma migrate deploy`.
COPY packages/env/package.json packages/env/
COPY packages/env/src ./packages/env/src

# Copy production node_modules. The two Prisma-bearing trees are
# --chown=node:node: `prisma migrate deploy` runs at runtime as USER node and
# materializes its schema engine into node_modules, so uid 1000 must own
# them. Done at COPY time (not a RUN chown) to avoid duplicating the layer.
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --chown=node:node --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
# env's own deps (dotenv) — root-dotenv.ts is imported by prisma.config.ts.
COPY --from=prod-deps /app/packages/env/node_modules ./packages/env/node_modules
# web's node_modules: the server bundle dynamically imports apps/web/dist/server,
# whose SSR chunks resolve `react` (left external by the web build) from here.
COPY --from=prod-deps /app/apps/web/node_modules ./apps/web/node_modules

# Copy Prisma schema, committed migrations (prisma/migrations) + config for the
# runtime `prisma migrate deploy`
COPY --from=builder /app/packages/db/prisma ./packages/db/prisma
COPY --from=builder /app/packages/db/prisma.config.ts ./packages/db/prisma.config.ts
# Copy generated Prisma client (built during deps stage)
COPY --from=builder /app/packages/db/prisma/generated ./packages/db/prisma/generated
# Copy prisma CLI (devDependency, not in prod node_modules) so the migration runner can run `prisma migrate deploy`
COPY --chown=node:node --from=builder /app/packages/db/node_modules/.bin/prisma ./packages/db/node_modules/.bin/prisma
COPY --chown=node:node --from=builder /app/packages/db/node_modules/prisma ./packages/db/node_modules/prisma

# Copy built server and web SPA
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist

# Copy runtime scripts: the entrypoint, the migration runner
# (scripts/db/migrate-runtime.mjs + its libs; the SQL in
# packages/db/prisma/migrations is copied with packages/db/prisma above), and
# the backup/restore commands (scripts/backup/). pnpm docker:check-copy follows
# their relative imports and fails when one is not copied here.
COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY scripts/db/migrate-runtime.mjs ./scripts/db/
COPY scripts/db/lib/contracts.mjs scripts/db/lib/migration-state.mjs scripts/db/lib/prisma.mjs scripts/db/lib/replaces.mjs scripts/db/lib/sql.mjs ./scripts/db/lib/
COPY scripts/backup/pre-migrate.sh \
     scripts/backup/restore.sh \
     scripts/backup/restore.mjs \
     scripts/backup/lib.mjs \
     scripts/backup/s3.mjs \
     scripts/backup/schedule.mjs \
     scripts/backup/drill.mjs \
     scripts/backup/host.sh \
     ./scripts/backup/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
  ./scripts/backup/pre-migrate.sh \
  ./scripts/backup/restore.sh
# Fail the build, not a deploy, when the S3 backup path cannot load its SDK.
RUN su node -s /bin/sh -c 'node scripts/backup/s3.mjs check'

# Strip the global npm CLI from the runtime image. The server runs `node`
# directly (CMD) and the entrypoint invokes the COPY'd prisma binary by path
# (not `npx`), so npm is never used at runtime. node:slim's bundled npm
# vendors its own dependency tree (e.g. picomatch) that Trivy flags as
# fixable HIGH CVEs we cannot patch via pnpm overrides — removing npm
# eliminates that whole class, shrinks the image, and cuts attack surface.
# Build stages keep npm; this only affects the final runner image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# /backups (optional pre-migration backup destination) and /var/lib/wmp/media
# (optional local media store for MEDIA_STORAGE=local + MEDIA_ROOT=/var/lib/wmp/media).
# Create both owned by the runtime user so a fresh named volume mounted at either
# path inherits writable ownership (Docker seeds a new volume from the image
# directory). Empty directories alone are NOT treated as configured:
# scripts/backup/pre-migrate.sh only writes to /backups when it is a real mount
# (docs/backup-and-restore.md), and MEDIA_STORAGE defaults to `off`.
RUN mkdir -p /backups /var/lib/wmp/media && chown node:node /backups /var/lib/wmp /var/lib/wmp/media

# Drop privileges. The `node` user (uid 1000) ships in the node:26 trixie-slim base. The
# server only reads /app at runtime; runtime writes go to /tmp (mktemp), to
# /backups or /var/lib/wmp/media (above, when configured), and to Postgres over
# the network, so no chown of /app is needed.
USER node

# The shell stays PID 1 through startup, drops BACKUP_S3_*, then execs tini
# with the CMD so both tini and the server inherit the cleaned environment.
ENTRYPOINT ["docker-entrypoint.sh"]

EXPOSE 3000

# Container platforms can use this healthcheck for rolling updates.
# Use Node's built-in fetch; node:slim does not ship curl or wget.
HEALTHCHECK --interval=30s --timeout=5s --start-period=540s \
  CMD node -e "const port=process.env.SERVER_PORT||process.env.PORT||3000;fetch('http://localhost:'+port+'/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Start the server. Migrations (MIGRATE_ON_START) run inside the ENTRYPOINT
# before this CMD executes. See scripts/docker-entrypoint.sh.
CMD ["node", "apps/server/dist/index.mjs"]
