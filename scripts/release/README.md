# scripts/release: server release line and dry run

One release line (`docs/porting/version-compatibility.md`):

| Line | Tag | Workflow | Version source |
| --- | --- | --- | --- |
| Server (image, chart, GitHub release) | `vX.Y.Z` (exactly the tracked upstream version) | `.github/workflows/release.yml` | the tag |

This repo publishes no npm packages. The eoas CLI and
control-center are not carried in the tree; users and CI consume
the upstream npm packages (`eoas`, `@xprem/control-center`) at the
version matching the tracked upstream release in `UPSTREAM.md`.
Tags are created through `create-tag.yml`; the "Protect release
tags" ruleset covers the `v*` pattern.

## Files

- `package-release.mjs` -- server tag parsing/validation and the
  `validate-server-tag` CLI the dry run and release workflows call.
- `package-release.test.mjs` -- unit tests:
  `node --test scripts/release/package-release.test.mjs`
- `dry-run.mjs` -- publish-free rehearsal of the server line.

## Dry run

```sh
node scripts/release/dry-run.mjs
```

or the `release-dry-run.yml` workflow (adds helm lint/template/
package and a no-push Docker build, which need those binaries).
Steps: workflow YAML parse, tag-namespace check against the
workflow triggers (server tag only; no npm publish path), tag
simulation, ee boundary plain + `--distribution`, `XPREM_VERSION`
stamp into `initVersion` and version-embedded cache keys, helm
and docker when available.

Statuses: `PASS`, `FAIL` (mechanics broken, exit 1), `BLOCKED`
(owner/legal decision outstanding; exit 1 only with `--strict`),
`SKIP` (tool unavailable locally; `--require-*` flags make CI fail
instead). See `docs/porting/legal-review-checklist.md` for the
blocked items.
