# Version compatibility: semver policy and upstream-pin correspondence

Updated 2027-01-02: the eoas CLI and control-center were removed
from this repository. Nothing here is published yet; this is the
policy to adopt before the first tag.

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
| Helm chart / appVersion | 1.0.0 / `"1.0.0"` | `helm/Chart.yaml` (placeholder values; release workflow overwrites both from the tag) |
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
| (unreleased) | `6c8db842db761fffe1c755247623b8df1b59048c` (`v3.2.10`) | 3.2.10 | 3.2.10 | 1.0.0 placeholder | ee gate passing (0 originals); legal review open; not published |

Rules for keeping the table true:

- Every release adds a row before tagging; the pin column copies
  `UPSTREAM.md`'s last-synchronized commit and tracked release at
  tag time.
- A synchronization that moves the pin is a minor-version event at
  minimum (behavior surface changed), even if the diff is small;
  security syncs may ride a patch release with the pin change
  called out in the release notes.
- `MAPPING.tsv` `last_synced_sha` and `SYNC_LEDGER.tsv` remain the
  per-file/per-commit record; this table is the release-level
  summary and must not contradict them.

## Semver policy (draft)

- **One release line**: server `vX.Y.Z`, optionally
  `-(alpha|beta|rc)N` (no dot: `v0.1.0-alpha1`). Tags are created
  through `create-tag.yml`; the "Protect release tags" ruleset
  covers the `v*` pattern. There are no npm package tag
  namespaces.
- **Server, Docker image, Helm chart share one version**: the git
  tag `vX.Y.Z` (prereleases marked as GitHub prereleases by
  `release.yml`). Chart version = `X.Y.Z[-...]`, appVersion =
  `vX.Y.Z`, image tag = `vX.Y.Z`, runtime version string =
  `vX.Y.Z` via the `VERSION` build arg -> `XPREM_VERSION` stamp
  (hosted runtimes set `XPREM_VERSION` themselves;
  `platform/README.md`). Cache keys embed the version, so a
  stamped release rotates cache namespaces by design and an
  unstamped (`development`) deployment never does.
- **Pre-1.0**: `0.MINOR.PATCH`. Minor bumps for upstream-pin moves,
  new runtime support claims, or config/env changes; patch for
  fixes against the same pin. Breaking changes to the update
  protocol surface are not expected (parity is the product); if
  parity itself changes intentionally, that is a minor bump with a
  `compatibility.md` amendment.
- **1.0.0** when: ee gate green in a published release, hosted
  conformance gates passed for every runtime claimed in the
  release notes, and one full upstream sync cycle completed under
  this policy.
- **Dashboard** is not versioned separately; it ships inside the
  server image at the server version.
- Database schema is not versioned by this policy: migrations and
  SQL text stay identical to upstream at the pin, and mixed
  Go/TS operation against one database remains supported. A
  release that cannot run against the previous pin's database is
  a stop condition (UPSTREAM.md rule 6), not a major bump.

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
   (`gh workflow run create-tag.yml -f tag=vX.Y.Z`). Tagging is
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
