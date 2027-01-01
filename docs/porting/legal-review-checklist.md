# Legal review checklist (pre-publish)

Checklist form of the five legal review points in `stage8.md`
("Legal review points") and `stage7-distribution.md` section 5.
This document records questions, evidence locations, decision
owners, and publish-blocking status only. It draws no legal
conclusion; every item stays open until its decision owner closes
it in writing (record the decision and date in the item's
"Decision" line).

Status as of 2027-01-01: the repository owner directed that every
mechanical item separable from the publish decision be applied on
best-practice defaults, while the namespace/trademark decision
(item 4) stays bound to the publish decision. That mechanical work
was applied 2027-01-01 (stage 12, legal shard) and is recorded per
item below as "Mechanical application". It does not close any item:
the legal conclusions (substitution clause, provenance sufficiency,
trademark/namespace) remain open, and `stage8.md` still lists this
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
  npm packages, source release).
- Decision: _open_ (mechanical wording application recorded
  2027-01-01; legal conclusion still open)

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
  `docs/porting/stage8.md`, `docs/porting/stage8-ledger-disposition.md`,
  `MAPPING.tsv`, stub markers (grep above),
  `scripts/porting/ee-import-baseline.tsv`,
  `.github/workflows/porting-boundary.yml`.
- Decision owner: repository owner with legal counsel.
- Publish-blocking: yes -- any public distribution.
- Decision: _open_ (record completed 2027-01-01; sufficiency still
  open)

## 3. License notices in tree and artifacts

- [x] Root `LICENSE.md` rewritten MIT-only (2027-01-01): upstream
      MIT copyright retained, port contributions under the same
      terms, enterprise features stated not included, no commercial
      license granted, third-party pointer added. The artifact
      scan's exact-filename allowlist is now belt-and-braces rather
      than load-bearing.
- [x] Third-party notices inventoried in `THIRD_PARTY_NOTICES.md`
      (2027-01-01): bsdiff BSD-style license reproduced (full text
      also at `internal/bsdiff/LICENSE`), eas-cli MIT excerpts
      (`apps/eoas/THIRD_PARTY_NOTICES`), Inter font OFL-1.1 (full
      text ships with the dashboard bundle via
      `apps/dashboard/public/THIRD_PARTY_NOTICES.txt`), example-app
      assets and test keys stated never-distributed, vendor-logo
      trademark note, dependency-license handling.
- [x] npm tarball gap closed (2027-01-01): `apps/eoas/LICENSE` and
      `apps/control-center/LICENSE` added and listed in each
      `files` array; eoas already shipped `THIRD_PARTY_NOTICES`.
      Release dry run artifact scans for both tarballs no longer
      report BLOCKED for missing license notice (registry-guard
      BLOCKED under `--registry` remains, item 4).
- [x] Helm chart and Docker image carry notices (2027-01-01):
      `helm/LICENSE.md` (same text as root) ships in the chart
      package; the image already copied `LICENSE.md` and now also
      copies `THIRD_PARTY_NOTICES.md`; `internal/bsdiff/LICENSE`
      already survived the image source prune.
- Evidence: `LICENSE.md`, `THIRD_PARTY_NOTICES.md`,
  `internal/bsdiff/LICENSE`, `apps/eoas/LICENSE`,
  `apps/eoas/THIRD_PARTY_NOTICES`, `apps/control-center/LICENSE`,
  `apps/dashboard/public/THIRD_PARTY_NOTICES.txt`, `helm/LICENSE.md`,
  `Dockerfile`, `scripts/release/dry-run.mjs` output.
- Decision owner: repository owner with legal counsel (notice
  text/holder); engineering applied the best-practice text above.
- Publish-blocking: mechanically resolved for npm tarballs, image,
  and chart; the item closes when the owner accepts the notice
  text/holder.
- Decision: _open_ (mechanical application recorded 2027-01-01)

## 4. Names, namespaces, and publishing identity

- [ ] Trademark/namespace review for publishing `eoas` and
      `@xprem/control-center` to npm and `xprem` /
      `expo-open-ota` images and charts to GHCR under this
      repository's owner, including the deprecated-name copies in
      `release.yml` (image and chart), which assume upstream
      ownership continuity.
- [ ] Decide: publish under the upstream names above the current
      registry versions (needs upstream agreement), rename (new
      unscoped names or a new scope), no npm publish, or full
      rename.
- [ ] Confirm npm provenance identity: both `package.json`
      `repository` fields point at the upstream repository, while
      provenance attestation binds the publishing repository.
      Decide the `repository` values that match the chosen
      namespace before the first publish.
- [ ] Confirm GHCR namespace and the `helm/values.yaml` image
      repository for the chosen owner, and whether the
      `expo-open-ota` deprecated copies continue.
- Mechanical application (2027-01-01): none -- by owner direction
  this item is bound to the publish decision and no name was
  changed. Options and measured registry state (including
  candidate-name 404s and their limits) are recorded in
  `docs/porting/publish-namespace-options.md` for that decision.
- Evidence: `docs/porting/publish-namespace-options.md`,
  `apps/eoas/package.json`, `apps/control-center/package.json`
  (name, version, repository), `.github/workflows/release.yml`
  (deprecated image/chart copies), `.github/workflows/release-eoas.yml`,
  `.github/workflows/release-control-center.yml` (provenance,
  registry guard), `scripts/release/package-release.mjs`
  `guard-registry`, `helm/Chart.yaml`, `helm/values.yaml`,
  `docs/porting/version-compatibility.md`.
- Decision owner: repository owner with legal counsel
  (trademark/namespace); engineering applies the chosen names.
- Publish-blocking: yes -- mechanically enforced for npm by the
  registry guard at current versions; image/chart naming blocks
  the server release.
- Decision: _open_ (deferred to the publish decision by owner
  direction, 2027-01-01)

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
- [ ] Confirm `test/keys/` private keys and example-app
      certificates are fixtures only, and confirm their absence
      from every final artifact (image, chart, npm tarballs).
      (Mechanical evidence: the artifact scan blocks `.pem`/`.key`,
      `test/keys/`, and `example-app/certs/` in scanned artifacts,
      and `THIRD_PARTY_NOTICES.md` states the never-distributed
      status; owner confirmation still open.)
- Evidence: `.github/img/` listing, `test/keys/`,
  `apps/example-app/` certificate material,
  `scripts/porting/check-ee-boundary.mjs` `--artifact` mode
  (blocks `.pem`/`.key`, `test/keys/`, `example-app/certs/` in
  scanned artifacts), `.github/workflows/docker.yml` image
  filesystem scan, `docs/porting/license-inventory.md`
  (fixtures never distributed).
- Decision owner: repository owner (retain/remove -- applied as
  remove, 2027-01-01), legal counsel if screenshot rights are in
  question.
- Publish-blocking: screenshots resolved; fixtures remain
  mechanically gated, owner confirmation open.
- Decision: _open_ (screenshot removal applied 2027-01-01)
