# Dependency security

Cinetra has two pnpm projects, `backend/` and `frontend/`. Each has its own `pnpm-lock.yaml`, and CI and Docker
install them with `pnpm install --frozen-lockfile` using **pnpm 10.34.9**. Use that same version when you change a
lockfile, so the lockfile format and the frozen CI install stay compatible:

```bash
npx pnpm@10.34.9 install
```

The version is pinned in two places, the `dockerfile` and `.github/workflows/deploy.yml`. Change both together, stay on
major 10, and only pick a release that is at least 14 days old. 10.34.9 fixes all 26 pnpm advisories that affected
10.18.3. Since 10.34, pnpm honours `allowBuilds` in `pnpm-workspace.yaml`, so the approved install scripts now run:
bcrypt selects its prebuilt binary, and `@prisma/engines` downloads the engines during install instead of during
`prisma generate`. The lockfiles and the resulting engine and bcrypt binaries are byte-identical.

There is no root `package.json`. The old root `package-lock.json` was removed in December 2026. Nothing installed from
it, but it still produced Dependabot alerts for packages Cinetra no longer uses, such as mongoose and tar. Don't add a
root lockfile back.

## Updating vulnerable packages

- Prefer the smallest update that is fixed: a patch or minor release inside the existing major version.
- Raise the floor of a direct dependency in `package.json` (for example `^1.20.0`), so that regenerating a lockfile
  can never go back to a vulnerable version.
- Update indirect (transitive) packages one by one, without a blanket `pnpm update`:
  `npx pnpm@10.34.9 update --depth Infinity <name>`.
- Only accept releases that are at least 14 days old, unless no older fixed release exists:
  `--config.minimum-release-age=20160` (the value is in minutes).
- Check the result with `npx pnpm@10.34.9 audit` in both projects.

## Temporary override: Prisma's `effect` and `deepmerge-ts` (backend)

`backend/pnpm-workspace.yaml`:

```yaml
overrides:
  '@prisma/config>effect': ^3.22.1
  '@prisma/config>deepmerge-ts': ^8.0.0
```

**Why.** `@prisma/config` (used by `prisma` and `@prisma/client` 6.19.x) pins exact versions of two dependencies that
have advisories:

| Package | Pinned by Prisma 6.19.0 / 6.19.3 | Advisories | Fixed in |
|---|---|---|---|
| `effect` | 3.18.4 / 3.21.0 | GHSA-7589-6fvf-x4pw (ReDoS in `Schema.TemplateLiteral`), GHSA-38f7-945m-qr2g (AsyncLocalStorage context loss) | 3.22.1 |
| `deepmerge-ts` | 7.1.5 | GHSA-ggr8-5vv4-36mx (stack exhaustion on recursive objects) | 8.0.0 |

Because the pins are exact, a normal update can't move them, so the override replaces them only for
`@prisma/config`.

**Docker.** `pnpm-lock.yaml` records the overrides, and `pnpm install --frozen-lockfile` refuses to run when the
configured overrides don't match (`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`). That is why the `dockerfile` copies
`backend/pnpm-workspace.yaml` next to `package.json` and the lockfile before installing. Keep the overrides in
`pnpm-workspace.yaml`: pnpm 11 no longer reads the `pnpm` field in `package.json`. CI checks out the whole
repository, so a missing copy shows up only in the Coolify image build. Run the Docker build (see below) after
changing any pnpm setting. When you remove the overrides, keep the `COPY` line, because it does no harm.

```bash
docker build -f dockerfile -t cinetra-check .
```

**Exposure.** Low. Both packages run only while the Prisma CLI loads `prisma.config.ts` (generate, migrate). They
never receive request data. The override is defense in depth, and it clears the alerts.

**Risk.** `deepmerge-ts` 8 is a new major version of an indirect dependency. Its API (`deepmerge`,
`deepmergeCustom`) and its CommonJS and ESM exports are unchanged. With the override in place, these all passed:
`prisma generate`, `prisma migrate deploy` and the backend's database integration tests.

**Remove the override when** a Prisma release you upgrade to depends on `effect` >= 3.22.1 and on `deepmerge-ts`
>= 8.0.0, or on no affected version. To check a candidate Prisma version:

```bash
npm view @prisma/config@<version> dependencies
```

Then delete the `overrides` block, run `npx pnpm@10.34.9 install` (which removes the `overrides` section from
`pnpm-lock.yaml`), and confirm that `npx pnpm@10.34.9 audit` is clean. Run `prisma generate`,
`prisma migrate deploy` and the backend tests again.

If an override ever breaks Prisma, remove that one entry and treat the advisory as an accepted, low-exposure risk
(see Exposure above). Don't downgrade Prisma.

## Runtime image: no package managers

The production image (the last stage of `dockerfile`) contains Node, the built backend with its `node_modules`, and the
built frontend. It has **no npm, npx, pnpm, Yarn or corepack**. They are only needed in the build stages.

**Why.** Each of those tools bundles its own copies of libraries such as `node-tar`, `cross-spawn`, `minimatch` and
`glob`. Those copies are not in either lockfile, so Dependabot never sees them and `pnpm audit` never reports them.
Upstream fixes reach them late: in December 2026, no npm release and no pnpm 10 or 11 release bundled `tar` >= 8.0.0,
which almost all of that month's node-tar advisories require. Leaving the tools out of the runtime image removes them
whatever their release schedule. In December 2026 this cut Trivy's findings for the image from 130 HIGH/CRITICAL to
31 and the image size from 221 MB to 151 MB. The base-image move to Node 24 (see "Node base image") then removed the
remaining 31.

**How the app starts without pnpm.** The CMD runs the same two steps that `pnpm prisma migrate deploy && pnpm start`
ran, using `node` directly:

```sh
node node_modules/prisma/build/index.js migrate deploy && node dist/src/index.js
```

Prisma's CLI, its engines and the generated client in `generated/prisma` are all in the copied `/backend`, so
migrations need no network and no package manager. Nothing in the backend starts npm, npx or pnpm at runtime.

**Signals.** `sh -c` execs the last command, which would make Node PID 1. As PID 1 without a SIGTERM handler, Node
ignores SIGTERM, and every stop or redeploy would wait for the SIGKILL timeout. pnpm used to sit at PID 1 and pass
SIGTERM on. Now `tini -g` (Alpine package) is PID 1 and passes signals to the whole process group, including during
`migrate deploy`, so `docker stop` returns at once, as it did before. The app itself still has no graceful-shutdown
handler, as before.

**Secrets.** `.dockerignore` keeps every local environment file (`.env`, `.env.*`, `*.env`, in any directory) out of
the build context, so a local `docker build` can't bake them into the image. The committed templates (`example.env`,
`.env.example`) are kept. Runtime variables come from Coolify, never from the image.

**Coolify.** The app uses the Dockerfile build pack with no target stage, no custom start command, no
pre/post-deployment commands, no custom `docker run` options and no Coolify health check (read-only check, December
2026), so Coolify runs the image's own ENTRYPOINT and CMD. If you add a Coolify health check or deployment command,
use `wget` (busybox) or `node`, not npm, npx or pnpm, and not `curl`, which the image doesn't include.

**Need a package manager inside the running container?** Don't add one back to the image. Run the tool from a
build-stage image, or locally, instead.

**CI guards** (job "Production image build and smoke test"):

- The image must start, migrate a fresh database and serve the UI and API (unchanged).
- *Check the runtime image hardening* fails the job if npm, npx, pnpm, Yarn or corepack, or any `node_modules/tar`
  under `/usr/local` or `/opt`, is present, or if `docker stop` takes 10 s or longer.
- *Security scan of the production image* runs Trivy (version and SHA-256 pinned; a direct release download, not a
  mutable action tag) and writes the HIGH/CRITICAL findings to the job summary. It is **report only**: it never fails
  the job, has no secrets, and uploads nothing.

## Node base image

Cinetra runs on **Node 24 LTS** ("Krypton", supported until 2028-04-30) on **Alpine 3.24**:
`node:24.24.0-alpine3.24`, pinned by tag and multi-arch digest in both `FROM` lines of the `dockerfile`. CI's test job
uses the same Node release (`setup-node` with `node-version: 24.24.0`), so tests run on the production runtime.

**Choosing a version.** Use the newest Node 24 release whose image tag was pushed at least 14 days ago, prefer the
newest Alpine variant, and update the tag, the digest and CI's `node-version` together. Get the digest with:

```bash
docker buildx imagetools inspect node:<version>-alpine3.24 --format '{{json .Manifest.Digest}}'
```

Stay on an LTS line. Odd majors (such as 25) are short-lived; Node 25 reached end of life on 2026-06-01. Native modules
are unaffected by Node upgrades: bcrypt uses N-API prebuilds, and Prisma's engines are separate binaries linked against
the system OpenSSL.

**Security-release exception.** A Node security release can be adopted before it is 14 days old, with explicit
approval, after these checks:

1. Read the official advisory and release notes.
2. Confirm that the Docker Hub tag digest matches the multi-arch index.
3. Check the image's provenance attestation: it must be built by `docker-library` from a verified `nodejs/docker-node`
   commit.
4. Verify that the `node` binary in the image is byte-identical to the official `linux-x64-musl` release, whose
   `SHASUMS256` is GPG-signed by a Node.js release key.
5. Run the full regression, smoke, Trivy and secret checks.

**Node 24.24.0 was adopted under this exception on 2026-12-10, one day after release.** It is the 2026-12-09 security
release, with 16 CVEs, 4 of them high: TLS renegotiation with client certificates, IPv6 SAN matching, HTTP/2
`respondWithFD`, and PEM `Proc-Type` parsing. The checks found:

- The image (`sha256:0a86784c…`) was built by `docker-library` from `nodejs/docker-node@b2c4882`, a verified commit.
- The binary's SHA-256 (`4b59b8e3…`) matches the GPG-verified official tarball.
- No regressions have been reported against it.

**OS security updates.** The runtime stage runs `apk upgrade --no-cache`, which installs the Alpine 3.24 security
updates published since the Node image was built (stable-branch fixes with the same ABI). The Trivy summary in CI shows
whether anything is left. When Alpine fixes a package, the next build picks the fix up without waiting for a new Node
image.

Docker caches that step like any other: as long as its `RUN` line is unchanged, BuildKit reuses the old layer, in
GitHub Actions (`type=gha` cache) and on the Coolify host alike. Until December 2026 this kept busybox at r32 for
weeks after Alpine published r35 (6 HIGH Trivy findings). The `alpine-security-index` stage therefore downloads
Alpine's `APKINDEX.tar.gz` for `main` and `community` and bind-mounts them into the upgrade step, so the step's cache
key follows the repository: it re-runs whenever Alpine publishes on the branch and stays cached otherwise. Nothing
from the indexes is copied into the image, the build stages keep their cache, and the build log records the indexes'
SHA-256, i.e. the repository state that was applied. `ALPINE_BRANCH` (top of the dockerfile) must match the base
image's Alpine release; the build fails if it doesn't, so update it together with the Node image. CI's image check
fails if any package in the runtime image still has a newer build on the branch.

**December 2026 migration (Node 25.1.0 / Alpine 3.22 → Node 24.24.0 / Alpine 3.24).** Trivy went from 131 findings
(2 CRITICAL, 29 HIGH) to **0**, with no secrets found. Without `apk upgrade`, busybox and OpenSSL would leave 7 HIGH
findings. The image grew from 151.5 MB to 160.3 MB: Node 24's binary is about 5 MB larger, and the upgraded OS
packages add a layer. Startup and stop times didn't change. `/backend` is byte-identical (app, generated Prisma client,
migrations, native modules, frontend bundle).

## Dependabot emails versus alerts

Dependabot creates alerts only for manifests and lockfiles on the default branch. It never scans Docker images or the
tools inside them. To find out where an alert email comes from, look up the alert itself; don't go by the email:

```bash
gh api 'repos/an-nyx/cinetra/dependabot/alerts?state=open'
gh api 'repos/an-nyx/cinetra/dependabot/alerts?sort=created&direction=desc&per_page=10'
```

If the email's repository, alert number or GHSA ID doesn't match an alert here, the email is about another repository,
or it is a digest of alerts that are already fixed. Check the email's links before changing Cinetra.
