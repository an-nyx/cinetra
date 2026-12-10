FROM node:25.1.0-alpine3.22 AS node-pnpm

# Pinned pnpm, kept on major 10: the unpinned get.pnpm.io script started installing pnpm 12,
# which puts the binary in $PNPM_HOME/bin and broke `pnpm` on PATH. Must match CI.
# pnpm exists only in the build stages; the runtime image below has no package manager.
RUN npm install -g pnpm@10.34.9

FROM node-pnpm AS frontend-builder

WORKDIR /frontend

COPY frontend/package.json .
COPY frontend/pnpm-lock.yaml .

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

COPY frontend .

RUN pnpm build

FROM node-pnpm AS backend-builder

WORKDIR /backend

COPY backend/package.json .
COPY backend/pnpm-lock.yaml .
# pnpm-workspace.yaml holds the security `overrides` recorded in the lockfile; without it
# `pnpm install --frozen-lockfile` fails with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH.
COPY backend/pnpm-workspace.yaml .

RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

COPY backend .

# prisma.config.ts requires DATABASE_URL to load; generate never connects, so a placeholder is enough.
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" pnpm prisma generate

RUN pnpm build

# Runtime image: same Node base, no package managers. npm, npx, pnpm and Yarn are only needed to
# install and build, and they bundle their own copies of node-tar that Dependabot cannot see.
# The app, Prisma's CLI and engines, and native modules all run with plain `node`.
# See docs/dependency-security.md ("Runtime image").
FROM node:25.1.0-alpine3.22

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* \
  && apk add --no-cache tini~=0.19

# Signals: `sh -c` execs the last command, so without an init the app would be PID 1, and Node
# ignores SIGTERM as PID 1 (the app installs no handler), turning every stop into a SIGKILL after
# the timeout. pnpm used to sit at PID 1 and pass SIGTERM on. tini does that now, for the whole
# process group (-g), including during `migrate deploy`.
ENTRYPOINT ["/sbin/tini", "-g", "--", "docker-entrypoint.sh"]

WORKDIR /backend

# The whole built backend, as before: node_modules (with Prisma engines and generated client),
# compiled dist/, prisma/ schema and migrations, prisma.config.ts and package.json.
COPY --from=backend-builder /backend /backend
COPY --from=frontend-builder /frontend/dist ./dist/ui

# Review only by default. Full-library writes require separate explicit activation.
ENV TV_STATUS_RECONCILIATION_ENABLED=false
ENV TV_STATUS_RECONCILIATION_MODE=review

# Apply pending Prisma migrations before starting (replaces the compose "migrate" service).
# Same two steps as `pnpm prisma migrate deploy && pnpm start`, run with node directly.
CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy && node dist/src/index.js"]
