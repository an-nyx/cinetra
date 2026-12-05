# Dependency security

Cinetra has two pnpm projects, `backend/` and `frontend/`. Each has its own `pnpm-lock.yaml`, and CI and Docker
install them with `pnpm install --frozen-lockfile` using **pnpm 10.18.3**. Use that same version when you change a
lockfile, so the lockfile format and the frozen CI install stay compatible:

```bash
npx pnpm@10.18.3 install
```

There is no root `package.json`. The old root `package-lock.json` was removed in December 2026. Nothing installed from
it, but it still produced Dependabot alerts for packages Cinetra no longer uses, such as mongoose and tar. Don't add a
root lockfile back.

## Updating vulnerable packages

- Prefer the smallest update that is fixed: a patch or minor release inside the existing major version.
- Raise the floor of a direct dependency in `package.json` (for example `^1.20.0`), so that regenerating a lockfile
  can never go back to a vulnerable version.
- Update indirect (transitive) packages one by one, without a blanket `pnpm update`:
  `npx pnpm@10.18.3 update --depth Infinity <name>`.
- Only accept releases that are at least 14 days old, unless no older fixed release exists:
  `--config.minimum-release-age=20160` (the value is in minutes).
- Check the result with `npx pnpm@10.18.3 audit` in both projects.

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

Then delete the `overrides` block, run `npx pnpm@10.18.3 install` (which removes the `overrides` section from
`pnpm-lock.yaml`), and confirm that `npx pnpm@10.18.3 audit` is clean. Run `prisma generate`,
`prisma migrate deploy` and the backend tests again.

If an override ever breaks Prisma, remove that one entry and treat the advisory as an accepted, low-exposure risk
(see Exposure above). Don't downgrade Prisma.
