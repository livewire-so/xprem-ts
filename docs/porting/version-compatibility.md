# Version compatibility: semver policy and upstream-pin correspondence

Updated 2027-01-02: the eoas CLI and control-center were removed
from this repository, and the owner decided the release naming
and version scheme below. Nothing here is published yet; the
first release will be `v3.2.10-ts.1` when the owner directs it.

## Artifact names (decided 2027-01-02)

| Artifact | Name |
| --- | --- |
| Docker image | `ghcr.io/<owner>/xprem-ts` |
| Helm chart | `oci://ghcr.io/<owner>/charts/xprem-ts` (chart name `xprem-ts`) |
| GitHub release | tag `vX.Y.Z-ts.N` on this repository |

No deprecated `expo-open-ota` copies are published. The image
and chart names carry the `-ts` suffix so they are not read as
upstream artifacts; non-affiliation notices ship in the README,
image labels, chart description, and release notes.

## CLI and control-center: upstream npm, not this repo

This repository publishes **no npm packages**. The eoas CLI and
control-center are upstream TypeScript that needed no porting, so
they are consumed from upstream npm at the version matching the
tracked upstream release (`UPSTREAM.md`):

| Package | Use | Source |
| --- | --- | --- |
| `eoas` | `npx eoas@<tracked release>` (currently `eoas@3.2.10`) | upstream npm |
| `@xprem/control-center` | `@xprem/control-center@<tracked release>` (currently `3.2.10`) | upstream npm |

CI drives the unmodified upstream CLI at that version against the
TypeScript server (conformance and eoas-e2e workflows), so the
verified combination is always server-at-pin + CLI-at-tracked-
release. When synchronization moves the tracked release, the CLI
version moves with it; there is no separate CLI version to manage
here.

One known gap: upstream `eoas server:init` does not emit the
port-only `SINGLE_TENANT_DASHBOARD` variable. Single-tenant
dashboard deployments add `SINGLE_TENANT_DASHBOARD=true` manually
(README).

## Current versions (measured, not assumed)

| Artifact | Version today | Source |
| --- | --- | --- |
| Upstream pin | commit `6c8db842db761fffe1c755247623b8df1b59048c` (2026-12-29), exactly upstream `v3.2.10` | `UPSTREAM.md` |
| Tracked upstream release | `v3.2.10` | `UPSTREAM.md` |
| eoas CLI / control-center | upstream npm `3.2.10` / `3.2.10` | npm registry; not in this tree |
| Dashboard | 0.0.0, private | `apps/dashboard/package.json` |
| Server (root package) | none: `private: true`, no `version` field | `package.json` |
| Server runtime version string | `"development"` until stamped | `internal/version/version.ts`; entry points resolve `XPREM_VERSION` via `versionFromEnv` (`cmd/api/compose.ts`); Docker stamps it from the `VERSION` build arg, hosted runtimes set it per `platform/README.md` |
| Helm chart / appVersion | 0.0.0-ts.0 / `"v0.0.0-ts.0"` | `helm/Chart.yaml` (placeholder values; release workflow overwrites both from the tag) |
| Docker image | untagged locally; release workflow tags from the server git tag | `Dockerfile`, `.github/workflows/release.yml`, `.github/workflows/docker.yml` |
| Node runtime target | 24 | `Dockerfile`, `release.yml`, `platform/vercel/vercel.json.example` |

## Correspondence table

One row per release. The upstream column is the compatibility
baseline: a release claims parity with the Go implementation at
that commit (MIT scope, per `compatibility.md`). The eoas and
control-center columns name the upstream npm versions verified
against that release.

| xprem-ts release | Upstream pin | eoas CLI (upstream npm) | control-center (upstream npm) | Helm chart | Status |
| --- | --- | --- | --- | --- | --- |
| `v3.2.10-ts.1` (planned first release) | `6c8db842db761fffe1c755247623b8df1b59048c` (`v3.2.10`) | 3.2.10 | 3.2.10 | 3.2.10-ts.1 | ee gate passing (0 originals); naming/version decided 2027-01-02; not yet tagged or published |

Rules for keeping the table true:

- Every release adds a row before tagging; the pin column copies
  `UPSTREAM.md`'s last-synchronized commit and tracked release at
  tag time.
- A synchronization that moves the pin moves `X.Y.Z` to the new
  tracked upstream release and resets `N` to 1, even if the diff
  is small; the pin change is called out in the release notes.
- `MAPPING.tsv` `last_synced_sha` and `SYNC_LEDGER.tsv` remain the
  per-file/per-commit record; this table is the release-level
  summary and must not contradict them.

## Version scheme (decided 2027-01-02)

- **One release line**: `vX.Y.Z-ts.N`, where `X.Y.Z` is the
  tracked upstream release version (`UPSTREAM.md`) and `N` is
  this fork's build number against that upstream release,
  starting at 1. First release: `v3.2.10-ts.1`. A bare `vX.Y.Z`
  tag is never valid here -- it would be indistinguishable from
  an upstream release -- and `create-tag.yml` /
  `scripts/release/package-release.mjs` reject it.
- **Fork-only fixes** against the same upstream release bump
  `N` (`v3.2.10-ts.2`). **Upstream syncs** move `X.Y.Z` to the
  new tracked release and reset `N` to 1. There is no separate
  fork semver line and no pre-1.0 phase: the version always
  names the upstream baseline it claims parity with.
- **Prereleases** append `-(alpha|beta|rc)M` after the suffix
  (`v3.2.10-ts.2-beta1`); `release.yml` marks them as GitHub
  prereleases and they are never promoted to `latest`.
  `promote-latest.yml` accepts only stable `vX.Y.Z-ts.N` tags.
- **Server, Docker image, Helm chart share one version**: git
  tag and image tag `vX.Y.Z-ts.N`, chart version `X.Y.Z-ts.N`
  (valid semver prerelease shape), appVersion `vX.Y.Z-ts.N`,
  runtime version string `vX.Y.Z-ts.N` via the `VERSION` build
  arg -> `XPREM_VERSION` stamp (hosted runtimes set
  `XPREM_VERSION` themselves; `platform/README.md`). Cache keys
  embed the version, so a stamped release rotates cache
  namespaces by design and an unstamped (`development`)
  deployment never does.
- Tags are created through `create-tag.yml`; the "Protect
  release tags" ruleset covers the `v*` pattern. There are no
  npm package tag namespaces.
- **Dashboard** is not versioned separately; it ships inside the
  server image at the server version.
- Database schema is not versioned by this policy: migrations and
  SQL text stay identical to upstream at the pin, and mixed
  Go/TS operation against one database remains supported. A
  release that cannot run against the previous pin's database is
  a stop condition (UPSTREAM.md rule 6), not a version bump.

## Release procedure

Preconditions, all hard gates:

1. `node scripts/porting/check-ee-boundary.mjs --distribution`
   passes (zero ee originals) and plain mode passes.
2. Legal review items in `legal-review-checklist.md` are closed
   for this release's artifact set.
3. Typecheck, ported tests, differential judge, and conformance
   suites green on the release commit; entry tests green.
4. Correspondence table row added; `UPSTREAM.md` pin and
   `SYNC_LEDGER.tsv` current.
5. Dry run green: `node scripts/release/dry-run.mjs --strict`
   locally (tag simulation, ee boundary, version stamp), and the
   `release-dry-run.yml` workflow for helm lint/template/package
   and the no-push Docker build with the simulated tag as
   `VERSION`. `BLOCKED` dry-run items are owner/legal decisions;
   `--strict` makes them fail the run.

Release steps:

1. Create the tag through `create-tag.yml`
   (`gh workflow run create-tag.yml -f tag=vX.Y.Z-ts.N`). Tagging is
   the publish trigger; nobody tags before the preconditions hold.
2. Server workflow: boundary gate -> multi-arch image build/push
   -> chart package/push -> cosign sign + verify -> GitHub
   release with chart asset.
3. Post-release verification: pull the image by digest, boot it
   against a scratch Postgres, check `/hc`, `/ready`, version
   string, and one upstream-eoas publish/manifest round trip;
   install the chart into a scratch namespace; verify cosign
   signatures independently.
4. Run `--artifact` scans over the produced image filesystem and
   dashboard `dist/`; archive the outputs with the release notes.
5. Promote the Docker `latest` tag only via the manual
   `promote-latest.yml` path, never automatically from a
   prerelease.

Rollback: image and chart are digest-addressed and cosign-signed,
so rollback is repointing to the previous digest. Database
rollback is "run the Go build against the same database" by
design, as long as the pin did not move schema.
