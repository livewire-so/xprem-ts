# Version compatibility: semver policy and upstream-pin correspondence

Verified 2027-01-01 on branch `stage7/coordinator` (base `dab9d1f`).
Companion to `docs/porting/stage7-distribution.md`. Nothing here is
published; this is the policy draft to adopt before the first tag.

## Current versions (measured, not assumed)

| Artifact | Version today | Source |
| --- | --- | --- |
| Upstream pin | commit `6c8db842db761fffe1c755247623b8df1b59048c` (2026-12-29) | `UPSTREAM.md`; upstream publishes no usable tags, so the SHA is the baseline |
| Last synchronized upstream commit | same `6c8db84...` | `UPSTREAM.md` |
| eoas CLI at the pin | 2.3.0 | `UPSTREAM.md`, `apps/eoas/package.json` |
| `eoas` npm package in tree | 2.3.0 | `apps/eoas/package.json` |
| `@xprem/control-center` npm package | 0.1.0 | `apps/control-center/package.json` |
| Dashboard | 0.0.0, private | `apps/dashboard/package.json` |
| Server (root package) | none: `private: true`, no `version` field | `package.json` |
| Server runtime version string | `"development"` | `internal/version/version.ts`; `initVersion` exists but no entry point passes `deps.version` yet |
| Helm chart / appVersion | 1.0.0 / `"1.0.0"` | `helm/Chart.yaml` (placeholder values; release workflow overwrites both from the tag) |
| Docker image | untagged locally; release workflow tags from git tag, `VERSION` build-arg stamps the Go binary | `Dockerfile`, `.github/workflows/release.yml` |
| Git tags in this clone | none | `git tag` (empty) |
| Deno Postgres driver (Supabase Edge) | `jsr:@db/postgres@0.19.5` pinned | `platform/supabase-edge/deno.json` |
| Node runtime target | 24 (Dockerfile dashboard stage, release CI, Vercel `nodejs24.x`) | `Dockerfile`, `release.yml`, `platform/vercel/vercel.json.example` |

## Correspondence table

One row per release. The upstream column is the compatibility
baseline: a release claims parity with the Go implementation at
that commit (MIT scope, per `compatibility.md`), not with any
upstream version number, because upstream has none.

| xprem-ts release | Upstream pin | eoas CLI | control-center | Helm chart | Status |
| --- | --- | --- | --- | --- | --- |
| (unreleased, stage 7) | `6c8db842db761fffe1c755247623b8df1b59048c` | 2.3.0 | 0.1.0 | 1.0.0 placeholder | ee gate failing (266 originals); not distributable |
| `v0.1.0-alpha.1` (proposed first) | `6c8db84...` unless a sync lands first | 2.3.0 (unchanged) | 0.1.0 or as-is | 0.1.0-alpha.1 | proposed; only after `--distribution` passes and legal review |

Rules for keeping the table true:

- Every release adds a row before tagging; the pin column copies
  `UPSTREAM.md`'s last-synchronized commit at tag time.
- A synchronization that moves the pin is a minor-version event at
  minimum (behavior surface changed), even if the diff is small;
  security syncs may ride a patch release with the pin change
  called out in the release notes.
- `MAPPING.tsv` `last_synced_sha` and `SYNC_LEDGER.tsv` remain the
  per-file/per-commit record; this table is the release-level
  summary and must not contradict them.

## Semver policy (draft)

- **Server, Docker image, Helm chart share one version**: the git
  tag `vX.Y.Z` (prereleases `vX.Y.Z-alpha.N` / `-beta.N` / `-rc.N`,
  which `release.yml` already routes to matching npm dist-tags and
  marks as GitHub prereleases). Chart version = `X.Y.Z`,
  appVersion = `vX.Y.Z`, image tag = `vX.Y.Z`, runtime version
  string = `vX.Y.Z` (once `initVersion` is wired; until then no
  release, because cache keys embed the version and would never
  rotate).
- **Pre-1.0**: `0.MINOR.PATCH`. Minor bumps for upstream-pin moves,
  new runtime support claims, or config/env changes; patch for
  fixes against the same pin. Breaking changes to the update
  protocol surface are not expected (parity is the product); if
  parity itself changes intentionally, that is a minor bump with a
  `compatibility.md` amendment.
- **1.0.0** when: ee gate green in a published release, hosted
  conformance gates (stage 6) passed for every runtime claimed in
  the release notes, and one full upstream sync cycle completed
  under this policy.
- **eoas keeps its own semver** (currently 2.3.0, upstream-owned
  lineage). It must be decoupled from the server tag: today
  `release.yml` runs `npm version "$VERSION"` from the tag for
  both npm packages, so a first server tag of `v0.1.0-alpha.1`
  would attempt to publish `eoas@0.1.0-alpha.1`, a downgrade from
  2.3.0 that npm would accept under the `alpha` dist-tag and
  confuse every consumer. Before the first tag, either remove
  eoas from the tag-driven matrix (publish it on its own cadence)
  or guard the job to fail when the tag version is below the
  package's current version. Same guard for control-center
  (0.1.0) once the server version passes it.
- **control-center** versions independently as a client library;
  peer ranges (`expo-updates >=0.29.0`, react, react-native) are
  part of its compatibility claim and bump minor when narrowed.
- **Dashboard** is not versioned separately; it ships inside the
  server image at the server version.
- Database schema is not versioned by this policy: migrations and
  SQL text stay identical to upstream at the pin, and mixed
  Go/TS operation against one database remains supported. A
  release that cannot run against the previous pin's database is
  a stop condition (UPSTREAM.md rule 6), not a major bump.

## Release procedure (draft)

Preconditions, all hard gates:

1. `node scripts/porting/check-ee-boundary.mjs --distribution`
   passes (zero ee originals) and plain mode passes.
2. Legal review items in `stage7-distribution.md` section 5 are
   closed for this release's artifact set.
3. Typecheck, ported tests, differential judge, and conformance
   suites green on the release commit; entry tests green.
4. Correspondence table row added; `UPSTREAM.md` pin and
   `SYNC_LEDGER.tsv` current.
5. Version injection verified: a locally built image/bundle
   reports the release version (not `development`) and `/hc` +
   `/ready` behave per contract against a real Postgres.
6. `npm pack --dry-run` for eoas (after build) and control-center
   reviewed; eoas version guard (above) in place.
7. Helm chart lint/template clean; image repository in
   `values.yaml` matches the registry the workflow pushes to.

Release steps:

1. Tag `vX.Y.Z[-alpha.N]` on the release commit; push the tag.
   (Tagging is the publish trigger — `release.yml` does the rest.
   Nobody tags before the preconditions hold.)
2. Workflow: boundary gate -> multi-arch image build/push ->
   chart package/push -> cosign sign + verify -> npm publish with
   provenance -> GitHub release with chart asset.
3. Post-release verification: pull the image by digest, boot it
   against a scratch Postgres, check `/hc`, `/ready`, version
   string, and one eoas publish/manifest round trip; install the
   chart into a scratch namespace; `npm view` both packages and
   confirm dist-tags; verify cosign signatures independently.
4. Run `--artifact` scans over the produced image filesystem,
   dashboard `dist/`, and npm tarballs; archive the outputs with
   the release notes.
5. Promote `latest` only via the manual `promote-latest.yml`
   path, never automatically from a prerelease.

Rollback: image and chart are digest-addressed and cosign-signed,
so rollback is repointing to the previous digest; npm versions
are immutable, so a bad npm publish is deprecated and superseded,
never unpublished-and-reused. Database rollback is "run the Go
build against the same database" by design, as long as the pin
did not move schema.
