# Node 24 LTS ("Krypton", supported until 2028-04-30) on Alpine 3.24. Both FROM lines must name
# the same image, pinned by tag and multi-arch digest. Only move to a release (and image push)
# that is at least 14 days old, except for an approved security release; 24.24.0 is one
# (see docs/dependency-security.md, "Node base image").
# ALPINE_BRANCH must name the base image's Alpine release; the runtime stage fails the build if it doesn't.
ARG ALPINE_BRANCH=v3.24
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS node-pnpm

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

# Alpine's package indexes for that branch, used only as the cache key of the runtime stage's `apk upgrade` (they are
# bind-mounted there, never copied into the image). Without them Docker reuses the cached upgrade layer as long as the
# RUN line is unchanged, so fixes Alpine published later never reached the image (busybox stayed at r32 after r35 was
# out). With them, that one step re-runs whenever Alpine publishes anything on the branch and stays cached otherwise;
# the build stages are unaffected. The same applies to every BuildKit cache (GitHub Actions and Coolify). x86_64 is the
# production and CI architecture; Alpine publishes all architectures together, so it is the signal for other builds too.
FROM scratch AS alpine-security-index
ARG ALPINE_BRANCH
ADD https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/main/x86_64/APKINDEX.tar.gz /main-APKINDEX.tar.gz
ADD https://dl-cdn.alpinelinux.org/alpine/${ALPINE_BRANCH}/community/x86_64/APKINDEX.tar.gz /community-APKINDEX.tar.gz

# Runtime image: same Node base, no package managers. npm, npx, pnpm and Yarn are only needed to
# install and build, and they bundle their own copies of node-tar that Dependabot cannot see.
# The app, Prisma's CLI and engines, and native modules all run with plain `node`.
# See docs/dependency-security.md ("Runtime image").
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

# `apk upgrade` applies the Alpine 3.24 security updates published since the base image was built
# (stable-branch fixes only, same ABI), so OS fixes don't wait for a new Node image. The mounted indexes make it re-run
# when Alpine publishes (see alpine-security-index); their checksums in the build log record the repository state used.
ARG ALPINE_BRANCH
RUN --mount=type=bind,from=alpine-security-index,target=/tmp/alpine-security-index \
    case "$(cat /etc/alpine-release)" in "${ALPINE_BRANCH#v}".*) ;; \
      *) echo "ALPINE_BRANCH=${ALPINE_BRANCH} does not match Alpine $(cat /etc/alpine-release)" >&2; exit 1 ;; esac \
  && sha256sum /tmp/alpine-security-index/*.tar.gz \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* \
  && apk upgrade --no-cache \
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
