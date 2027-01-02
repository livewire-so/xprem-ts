# Publish namespace options (decided 2027-01-02)

> **Decision (2027-01-02): no npm publish.** The eoas CLI and
> control-center were removed from this repository and are consumed
> from upstream npm at the tracked upstream release. The npm
> namespace options below are retained as the decision record only;
> **Decision (2027-01-02): GHCR/Helm naming is `xprem-ts`.**
> Docker image `ghcr.io/<owner>/xprem-ts`, Helm chart
> `oci://ghcr.io/<owner>/charts/xprem-ts`, version
> `vX.Y.Z-ts.N` (tracked upstream version plus fork build
> number; first release `v3.2.10-ts.1`). The deprecated
> `expo-open-ota` image/chart copies were removed 2027-01-02
> (owner decision); only the canonical `xprem-ts` image/chart
> are published. See `version-compatibility.md`.


Options record for legal-review item 4 (`legal-review-checklist.md`).
The npm options below were superseded by the no-npm-publish
decision above. This document records the measured registry
state and the trade-offs so that decision can be made without
re-measuring. Nothing in the tree was renamed for this record, and no
publish was performed.

## Measured state (read-only, 2027-01-01)

`npm view` against the public registry:

| Name | Registry state | In-tree |
| --- | --- | --- |
| `eoas` | exists, `latest` 3.2.10, maintainer is the upstream author, `repository` points at the upstream repository | 2.3.0 (`apps/eoas/package.json`) |
| `@xprem/control-center` | exists, `latest` 3.2.10, same maintainer/repository | 0.1.0 (`apps/control-center/package.json`) |
| `@xprem/eoas` | 404 (no such package; the `@xprem` scope itself exists, as `@xprem/control-center` shows) | -- |
| `eoas-ts`, `xprem-eoas`, `xprem-control-center`, `xprem-ts`, `expo-open-ota` | 404 (no such package) | -- |
| `@xprem-ts/eoas`, `@xprem-ts/control-center` | 404; for a scoped name this does **not** prove the scope is unclaimed -- scope/org availability can only be settled by attempting to create the org, which is part of the publish decision | -- |

Consequences already enforced mechanically:

- The registry downgrade guard (`scripts/release/package-release.mjs`
  `guard-registry`, run by both package workflows and by the dry run
  with `--registry`) refuses to publish the in-tree versions under
  `eoas` / `@xprem/control-center`, because 2.3.0 / 0.1.0 are below the
  registry `latest` 3.2.10. Publishing under the upstream names would
  require versions above 3.2.10 **and** publish rights to those names,
  which this repository does not currently have.
- Both `package.json` `repository` fields point at the upstream
  repository. npm provenance attestation binds the publishing
  repository, so the `repository` values must be decided together with
  the namespace, before the first publish, whichever option is chosen.
- A 404 today is not a reservation: any candidate name can be taken,
  and npm's name-similarity/typosquatting checks can still reject
  names close to existing packages (relevant to `eoas-ts`-style
  variants) at publish time.

## Options

### A. Upstream names, with upstream agreement

Publish `eoas` and `@xprem/control-center` above 3.2.10, plus
`xprem` image/chart, as a continuation of the upstream project.

- Needs: explicit agreement/transfer from the upstream owner
  (npm maintainer rights, trademark posture for "xprem"), version
  policy that continues the 3.2.x line, `repository` fields updated to
  the publishing repository.
- Keeps: user continuity (`npx eoas`, existing installs, docs).
- Risk if done without agreement: name/trademark conflict and
  provenance mismatch; the guard already blocks the mechanical path.

### B. New unscoped names

Publish under fresh unscoped names, e.g. `xprem-eoas` +
`xprem-control-center` (both 404 on 2027-01-01), keeping the `eoas`
binary name inside the package.

- Needs: rename in both `package.json` files, release workflow
  references, docs; version line can restart or continue by choice.
- Keeps: no org/scope administration; names still describe the
  upstream project, so trademark review still applies to the "xprem"
  element.
- Risk: similarity checks, future name collisions, user confusion
  between two similarly named CLIs.

### C. New npm scope

Publish `@xprem-ts/eoas` + `@xprem-ts/control-center` (404 measured;
scope availability unproven, see above), or another scope the owner
controls.

- Needs: npm org creation under the chosen scope (a publish-decision
  action), `publishConfig.access: public` handling already present in
  the workflows (`--access public --provenance`).
- Keeps: a namespace that can grow (future packages), clear separation
  from upstream's `@xprem` scope while staying descriptive.
- Risk: scope may already be claimed; "xprem" element still needs
  trademark review.

### D. No npm publish

Ship only the server image/chart (GHCR under the repository owner's
namespace, which is already distinct from upstream's) and distribute
the CLI as a release tarball / from source.

- Needs: `helm/values.yaml` image repository for the chosen
  owner. (The deprecated `expo-open-ota` copies were dropped
  2027-01-02.)
- Keeps: zero npm namespace exposure; eoas remains usable from the
  repo.
- Risk: worse install ergonomics; downstream users pinning `eoas`
  from npm get the upstream CLI, whose compatibility with this server
  then has to be stated explicitly.

### E. Full rename

Rename the product (server, CLI, chart, image) to a name with no
upstream element.

- Needs: trademark search/clearance for the new name, rename across
  code, docs, env-var prefixes (a compatibility break to plan, not a
  find-and-replace), new namespaces everywhere.
- Keeps: cleanest trademark posture; no confusion with upstream.
- Risk: highest cost; breaks upstream-tracking ergonomics and every
  existing reference; likely only worth it if counsel advises against
  any "xprem" use.

## Cross-cutting items for whichever option is chosen

- Trademark review for "xprem" in package, image, chart, and
  documentation use -- owner with counsel.
- `repository` fields, provenance identity, and README badges/links
  updated to the publishing identity in the same change as the first
  publish; not before, to avoid claiming a namespace that is not yet
  decided.
- Version lines: continuing above 3.2.10 (option A) vs restarting
  (B/C) vs server-only versioning (D); `version-compatibility.md`
  records the correspondence either way.
- GHCR: image/chart names live under the repository owner's namespace
  already; the deprecated `expo-open-ota` copies were removed
  2027-01-02.

## Status

Decision deferred to the publish decision (owner with counsel).
Mechanical prerequisites that do not depend on the namespace --
license notices in both tarballs, screenshot removal, wording audit,
provenance record -- were applied 2027-01-01; see
`legal-review-checklist.md`.
