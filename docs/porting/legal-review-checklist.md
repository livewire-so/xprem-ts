# Legal review checklist (pre-publish)

Checklist form of the five legal review points in the porting record
("Legal review points") and the porting record section 5.
This document records questions, evidence locations, decision
owners, and publish-blocking status only. It draws no legal
conclusion; every item stays open until its decision owner closes
it in writing (record the decision and date in the item's
"Decision" line).

Status as of 2027-01-02: a risk assessment (external references
plus an independent model cross-check; not legal advice) rated
item 1 (ee substitution clause) low, item 2 (clean-room
provenance) low, and item 4 (trademark/name) medium -- the name,
not ee, is the largest residual risk. The owner decided
2027-01-02 to keep the `xprem-ts` name and strengthen
non-affiliation notices instead of renaming. Mitigations applied
2027-01-02: non-affiliation notice in the README intro, Docker
image labels, Helm chart description, and GitHub release body;
pre-push ee artifact scans for the image filesystem and chart
packages in `release.yml` (the tagged tree is already covered by
the `--distribution` gate; git history and the `upstream` branch
still contain ee originals as a public fork, which is why the
artifact scans, not the tree, are the distribution boundary);
AI provenance record-retention policy in
`clean-room-provenance.md`. Residuals: the deprecated
`expo-open-ota` image/chart copies were removed from `release.yml`
and `promote-latest.yml` (owner decision 2027-01-02: this fork has
no legacy-name deployments and the name was dropped upstream over
trademark concerns); no trademark
register search (USPTO/EUIPO/INPI) has been done; formal counsel
is still recommended before competitive hosted offerings, any
actual Enterprise-feature implementation, or if upstream objects.

Status as of 2027-01-01: the repository owner directed that every
mechanical item separable from the publish decision be applied on
best-practice defaults, while the namespace/trademark decision
(item 4) stays bound to the publish decision. That mechanical work
was applied 2027-01-01 (stage 12, legal shard) and is recorded per
item below as "Mechanical application". It does not close any item:
the legal conclusions (substitution clause, provenance sufficiency,
trademark/namespace) remain open, and the porting record still lists this
review under "Remaining before publish", so each item remains
publish-blocking for the artifacts it touches until the owner
records otherwise. Engineering gates that already enforce part of
an item are noted as evidence, not as a substitute for the
decision. No publish was performed.

## 1. ee license substitution clause vs community fallbacks

- [ ] Confirm that the community fallbacks which deny or no-op
      ee features (SSO, RBAC, audit, API token restrictions,
      Observe, licensing, and the other stubbed areas) do not
      substitute for license-key features under the ee license,
      including where the ee license permits free production use
      of some features.
- [ ] Confirm the same for user-visible surface: dashboard stub
      screens, error messages, and documentation wording that
      describe the unavailable features.
- Mechanical application (2027-01-01): user-visible wording audited
      and corrected so nothing describes an enterprise capability as
      provided or replaced by this distribution. `README.md`: license
      badge MIT-only; the intro no longer claims expo-observe
      compatibility (ingestion explicitly not included); the port
      note states stubs refuse/no-op and unenforceable restrictions
      are rejected; MCP bullet says admin/member roles instead of
      per-user permissions; license section MIT-only. `CONTRIBUTING.md`:
      open-core/commercial-edition sections replaced with this
      distribution's license boundary (enterprise features not
      included, no commercial license granted, do not implement
      them, do not consult ee source). `LICENSE.md`: MIT-only with
      the same not-included statement. Fallback semantics themselves
      were already fail-closed (PORTING.md section 12,
      `license-inventory.md` table) and were not changed.
- Evidence: `docs/porting/license-inventory.md` (license boundary
  and substitution-clause note), `docs/porting/compatibility.md`
  (community-mode semantics), `MAPPING.tsv` (`license=ee`,
  `status=stub` rows), stub files at the mirrored ee paths
  (marker grep only: `git grep -l "clean-room stub" -- ee
  apps/dashboard/src/ee`), `scripts/porting/check-ee-boundary.mjs`
  `--distribution` gate output.
- Decision owner: repository owner with legal counsel.
- Publish-blocking: yes -- any public distribution (image, chart,
  source release).
- Decision: _open_ (mechanical wording application recorded
  2027-01-01; 2027-01-02 risk assessment: low -- the ee license
  scopes itself to ee-directory code, this distribution ships no
  ee code and includes no free ee features, so the substitution
  clause's permission is not needed; no case law interprets the
  clause. Legal conclusion still open)

## 2. Clean-room provenance record

- [ ] Confirm whether the provenance record suffices to show stub
      authors did not read ee source.
- [ ] Decide whether additional records are required (signed
      attestations, third-party review) before outside contributors
      touch stub areas.
- Mechanical application (2027-01-01): record consolidated in
  `docs/porting/clean-room-provenance.md` -- author identity, stub
  replacement commit `f7a139d` (2026-12-31), composition (266
  stubs), allowed/forbidden inputs, per-file markers, ledger and
  gate evidence, history-retention rule, upstream-sync discipline,
  and a contributor attestation template for future stub-area work
  (also referenced from `CONTRIBUTING.md`).
- Evidence: `docs/porting/clean-room-provenance.md`,
  the porting record, the porting record,
  `MAPPING.tsv`, stub markers (grep above),
  `scripts/porting/ee-import-baseline.tsv`,
  `.github/workflows/porting-boundary.yml`.
- Decision owner: repository owner with legal counsel.
- Publish-blocking: yes -- any public distribution.
- Decision: _open_ (record completed 2027-01-01; 2027-01-02 risk
  assessment: low -- deny/no-op stubs leave little room for
  expression copying; residual gap is AI-specific evidence
  (instruction vs technical non-access, training exposure),
  mitigated by the isolated-checkout + record-retention policy in
  `clean-room-provenance.md`. Sufficiency still open)

## 3. License notices in tree and artifacts

- [x] Root `LICENSE.md` rewritten MIT-only (2027-01-01): upstream
      MIT copyright retained, port contributions under the same
      terms, enterprise features stated not included, no commercial
      license granted, third-party pointer added. The artifact
      scan's exact-filename allowlist is now belt-and-braces rather
      than load-bearing.
- [x] Third-party notices inventoried in `THIRD_PARTY_NOTICES.md`
      (2027-01-01): bsdiff BSD-style license reproduced (full text
      also at `internal/bsdiff/LICENSE`), Inter font OFL-1.1 (full
      text ships with the dashboard bundle via
      `apps/dashboard/public/THIRD_PARTY_NOTICES.txt`), test keys
      stated never-distributed, vendor-logo
      trademark note, dependency-license handling.
- [x] npm tarballs: moot since 2027-01-02. The eoas CLI and
      control-center were removed from this repository and are
      consumed from upstream npm; this repo publishes no npm
      packages, so there are no tarballs to carry notices.
- [x] Helm chart and Docker image carry notices (2027-01-01):
      `helm/LICENSE.md` (same text as root) ships in the chart
      package; the image already copied `LICENSE.md` and now also
      copies `THIRD_PARTY_NOTICES.md`; `internal/bsdiff/LICENSE`
      already survived the image source prune.
- Evidence: `LICENSE.md`, `THIRD_PARTY_NOTICES.md`,
  `internal/bsdiff/LICENSE`,
  `apps/dashboard/public/THIRD_PARTY_NOTICES.txt`, `helm/LICENSE.md`,
  `Dockerfile`, `scripts/release/dry-run.mjs` output.
- Decision owner: repository owner with legal counsel (notice
  text/holder); engineering applied the best-practice text above.
- Publish-blocking: mechanically resolved for image and chart; the item closes when the owner accepts the notice
  text/holder.
- Decision: _open_ (mechanical application recorded 2027-01-01)

## 4. Names, namespaces, and publishing identity

- [x] npm namespace: resolved by removal (2027-01-02, owner
      decision). The eoas CLI and control-center are not carried
      in this repository and are consumed from upstream npm
      (`eoas`, `@xprem/control-center`) at the tracked upstream
      release; this repo publishes no npm packages, so no npm
      name, scope, or provenance identity is needed. The options
      record is retained in
      `docs/porting/publish-namespace-options.md`.
- [x] Deprecated `expo-open-ota` image/chart copies removed
      (2027-01-02, owner decision): `release.yml` and
      `promote-latest.yml` publish only the canonical `xprem`
      image/chart; no upstream naming continuity is assumed.
- [x] GHCR/Helm naming decided (2027-01-02, owner decision):
      image `ghcr.io/<owner>/xprem-ts`, chart
      `oci://ghcr.io/<owner>/charts/xprem-ts`, version
      `vX.Y.Z-ts.N`; `helm/values.yaml` image repository set
      accordingly. Trademark registration search (USPTO/EUIPO/
      INPI) still not performed; residual risk accepted with
      the non-affiliation notices.
- Evidence: `docs/porting/publish-namespace-options.md`,
  `.github/workflows/release.yml`, `helm/Chart.yaml`,
  `helm/values.yaml`,
  `docs/porting/version-compatibility.md`.
- Decision owner: repository owner with legal counsel
  (trademark/namespace); engineering applies the chosen names.
- Publish-blocking: no longer blocking on naming (decided
  2027-01-02); residual trademark-search risk noted above.
- Decision: name kept with strengthened non-affiliation notices
  (owner decision 2027-01-02; 2027-01-02 risk assessment: medium --
  `xprem-ts` could be read as an official TypeScript edition and
  upstream has renamed over trademark before). Deprecated
  `expo-open-ota` copies removed 2027-01-02 (owner decision);
  GHCR/Helm naming decided 2027-01-02 (`xprem-ts`, version
  `vX.Y.Z-ts.N`); npm part closed 2027-01-02 by the
  no-npm-publish decision. Residual: trademark registration
  search not performed.
## 5. ee-feature screenshots and test fixtures

- [x] ee-feature screenshots removed (2027-01-01, best-practice
      default: do not redistribute depictions of features this
      distribution does not include): `.github/img/dashboard-sso.jpg`,
      `.github/img/dashboard-token-restrictions.jpg`,
      `.github/img/observe-metrics.png`,
      `.github/img/observe-overview.png` deleted. No README or
      user-facing docs referenced them (verified by grep; only
      historical porting ledgers mention the filenames, kept as
      record). Their `MAPPING.tsv` rows are now `excluded` with the
      removal recorded.
- [ ] Confirm `test/keys/` private keys are fixtures only, and
      confirm their absence from every final artifact (image,
      chart). (Mechanical evidence: the artifact scan blocks
      `.pem`/`.key` and `test/keys/` in scanned artifacts,
      and `THIRD_PARTY_NOTICES.md` states the never-distributed
      status; owner confirmation still open.)
- Evidence: `.github/img/` listing, `test/keys/`,
  `scripts/porting/check-ee-boundary.mjs` `--artifact` mode
  (blocks `.pem`/`.key` and `test/keys/` in scanned artifacts), `.github/workflows/docker.yml` image
  filesystem scan, `docs/porting/license-inventory.md`
  (fixtures never distributed).
- Decision owner: repository owner (retain/remove -- applied as
  remove, 2027-01-01), legal counsel if screenshot rights are in
  question.
- Publish-blocking: screenshots resolved; fixtures remain
  mechanically gated, owner confirmation open.
- Decision: _open_ (screenshot removal applied 2027-01-01)
