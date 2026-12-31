# scripts/release: split release lines and dry run

Three independent release lines, disjoint tag namespaces
(`docs/porting/version-compatibility.md`):

| Line | Tag | Workflow | Version source |
| --- | --- | --- | --- |
| Server (image, chart, GitHub release) | `vX.Y.Z[-(alpha\|beta\|rc)N]` | `.github/workflows/release.yml` | the tag |
| eoas CLI (npm `eoas`) | `eoas-vX.Y.Z[-(alpha\|beta\|rc)N]` | `.github/workflows/release-eoas.yml` | `apps/eoas/package.json`, tag must equal it |
| control-center (npm `@xprem/control-center`) | `control-center-vX.Y.Z[-(alpha\|beta\|rc)N]` | `.github/workflows/release-control-center.yml` | `apps/control-center/package.json`, tag must equal it |

A server tag never publishes npm packages, and no workflow
rewrites a package version from a tag. Package releases bump
`package.json` in a reviewed commit, then create the tag through
`create-tag.yml` (the "Protect release tags" ruleset must cover
all three patterns). Before publishing, each package workflow
validates tag == package.json, refuses registry duplicates and
dist-tag downgrades, and artifact-scans the exact tarball.

## Files

- `package-release.mjs` -- shared tag/semver/dist-tag logic and
  the CLI both package workflows and the dry run call
  (`validate`, `guard-registry`, `validate-server-tag`).
  `guard-registry` is read-only (`npm view`) and fail-closed.
- `package-release.test.mjs` -- unit tests:
  `node --test scripts/release/package-release.test.mjs`
- `dry-run.mjs` -- publish-free rehearsal of all three lines.

## Dry run

```sh
node scripts/release/dry-run.mjs --build-eoas
node scripts/release/dry-run.mjs --build-eoas --registry   # + read-only npm guard
```

or the `release-dry-run.yml` workflow (adds helm lint/template/
package and a no-push Docker build, which need those binaries).
Steps: workflow YAML parse, tag-namespace disjointness against the
workflow triggers, tag simulation (valid tags accepted; server tag
and registry downgrade refused by the package gates), ee boundary
plain + `--distribution`, `XPREM_VERSION` stamp into
`initVersion` and version-embedded cache keys, `npm pack` for both
packages with `--artifact` scans of the extracted tarballs,
optional registry guard, helm and docker when available.

Statuses: `PASS`, `FAIL` (mechanics broken, exit 1), `BLOCKED`
(owner/legal decision outstanding -- currently the missing license
notice in the npm tarballs and the registry namespace; exit 1 only
with `--strict`), `SKIP` (tool unavailable locally; `--require-*`
flags make CI fail instead). See
`docs/porting/legal-review-checklist.md` for the blocked items.
