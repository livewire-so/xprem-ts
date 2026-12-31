# Version compatibility: semver policy and upstream-pin correspondence

Verified 2027-01-01 on branch `stage7/coordinator` (base `dab9d1f`);
release-line split and dry-run procedure updated 2027-01-01
(stage 9 shard A, base `5404ccf`). Companion to
`docs/porting/stage7-distribution.md` and `stage8.md`. Nothing here
is published; this is the policy to adopt before the first tag.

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
| Server runtime version string | `"development"` until stamped | `internal/version/version.ts`; every entry point resolves `XPREM_VERSION` via `versionFromEnv` (`cmd/api/compose.ts`) into `initVersion`; Docker stamps it from the `VERSION` build arg, hosted runtimes set it per `platform/README.md` |
| Helm chart / appVersion | 1.0.0 / `"1.0.0"` | `helm/Chart.yaml` (placeholder values; release workflow overwrites both from the tag) |
| Docker image | untagged locally; release workflow tags from the server git tag, `VERSION` build-arg -> `XPREM_VERSION` env stamps the TS server | `Dockerfile`, `.github/workflows/release.yml`, `.github/workflows/docker.yml` |
| `eoas` / `@xprem/control-center` on the npm registry | latest 3.2.10 / 3.2.10; in-tree 2.3.0 / 0.1.0 already exist there | read-only `npm view`, 2027-01-01; namespace decision in `legal-review-checklist.md` item 4 |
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
| (unreleased, stage 9) | `6c8db842db761fffe1c755247623b8df1b59048c` | 2.3.0 in tree (registry latest 3.2.10) | 0.1.0 in tree (registry latest 3.2.10) | 1.0.0 placeholder | ee gate passing (0 originals, stage 8); legal review open; not published |
| `v0.1.0-alpha1` (proposed first server tag) | `6c8db84...` unless a sync lands first | unchanged -- server tags do not release eoas | unchanged -- server tags do not release control-center | 0.1.0-alpha1 | proposed; only after legal review and a strict dry run |
| `eoas-vX.Y.Z` / `control-center-vX.Y.Z` (first package tags) | pin at tag time | X.Y.Z = `apps/eoas/package.json` | X.Y.Z = `apps/control-center/package.json` | n/a | versions TBD by the namespace decision (legal item 4); must exceed registry latest under the chosen names |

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

- **Three independent release lines, disjoint tag namespaces**
  (stage 9): server `vX.Y.Z`, eoas `eoas-vX.Y.Z`, control-center
  `control-center-vX.Y.Z`, each optionally `-(alpha|beta|rc)N`
  (no dot: `v0.1.0-alpha1`). No tag triggers another line's
  workflow. All tags are created through `create-tag.yml`; the
  "Protect release tags" ruleset must cover all three patterns.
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
  conformance gates (stage 6) passed for every runtime claimed in
  the release notes, and one full upstream sync cycle completed
  under this policy.
- **eoas keeps its own semver** (in tree 2.3.0, upstream-owned
  lineage) and releases only from `eoas-v*` tags via
  `release-eoas.yml`. The tag version must equal
  `apps/eoas/package.json` exactly; the workflow never rewrites
  the package version from a tag (the old server-tag matrix did,
  which would have downgraded eoas below its lineage). Before
  publishing it refuses a version that already exists on the
  registry or would move the target dist-tag backwards, and it
  artifact-scans the exact tarball. Prereleases publish to the
  matching alpha/beta/rc dist-tag, stable to `latest`, always
  with provenance.
- **control-center** versions independently as a client library
  under the same rules (`control-center-v*` tags,
  `release-control-center.yml`); peer ranges
  (`expo-updates >=0.29.0`, react, react-native) are part of its
  compatibility claim and bump minor when narrowed.
- **Package version bumps land in `package.json` first**, in a
  reviewed commit; the tag only confirms the reviewed version.
  A maintenance release below the registry `latest` is refused by
  the downgrade guard by design -- it needs a deliberate
  dist-tag decision, not a silent publish.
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
5. Dry run green: `node scripts/release/dry-run.mjs --build-eoas
   --registry --strict` locally (tag simulation, ee boundary,
   version stamp, `npm pack` + artifact scans, registry guard),
   and the `release-dry-run.yml` workflow for helm
   lint/template/package and the no-push Docker build with the
   simulated tag as `VERSION`. `BLOCKED` dry-run items are
   owner/legal decisions; `--strict` makes them fail the run.
6. For a package release: `package.json` version bumped in a
   reviewed commit, above the registry dist-tag it will move.

Release steps, per line (lines release independently; a server
release does not imply a package release or the reverse):

1. Create the tag through `create-tag.yml`
   (`gh workflow run create-tag.yml -f tag=vX.Y.Z` /
   `eoas-vX.Y.Z` / `control-center-vX.Y.Z`). Tagging is the
   publish trigger; nobody tags before the preconditions hold.
2. Server workflow: boundary gate -> multi-arch image build/push
   -> chart package/push -> cosign sign + verify -> GitHub
   release with chart asset. Package workflows: boundary gate ->
   tag/package.json validation -> registry downgrade guard ->
   install/build/typecheck -> pack + artifact scan -> npm publish
   with provenance to the matching dist-tag.
3. Post-release verification: pull the image by digest, boot it
   against a scratch Postgres, check `/hc`, `/ready`, version
   string, and one eoas publish/manifest round trip; install the
   chart into a scratch namespace; `npm view` the released
   package and confirm dist-tags; verify cosign signatures
   independently.
4. Run `--artifact` scans over the produced image filesystem,
   dashboard `dist/`, and npm tarballs; archive the outputs with
   the release notes. (The workflows already scan the image in
   `docker.yml` / `release-dry-run.yml` and the tarball in each
   package workflow; this step covers the published artifacts.)
5. Promote the Docker `latest` tag only via the manual
   `promote-latest.yml` path, never automatically from a
   prerelease. It moves no npm dist-tag.

Rollback: image and chart are digest-addressed and cosign-signed,
so rollback is repointing to the previous digest; npm versions
are immutable, so a bad npm publish is deprecated and superseded,
never unpublished-and-reused. Database rollback is "run the Go
build against the same database" by design, as long as the pin
did not move schema.
