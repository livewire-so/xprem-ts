# Legal review checklist (pre-publish)

Checklist form of the five legal review points in `stage8.md`
("Legal review points") and `stage7-distribution.md` section 5.
This document records questions, evidence locations, decision
owners, and publish-blocking status only. It draws no legal
conclusion; every item stays open until its decision owner closes
it in writing (record the decision and date in the item's
"Decision" line).

Status as of 2027-01-01: all five items open. `stage8.md` lists
this review under "Remaining before publish", so each item is
treated as publish-blocking for the artifacts it touches until the
owner records otherwise. Engineering gates that already enforce
part of an item are noted as evidence, not as a substitute for the
decision.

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
- Decision: _open_

## 2. Clean-room provenance record

- [ ] Confirm whether the existing provenance record suffices to
      show stub authors did not read ee source: `stage8.md`
      statement, per-file stub markers, `MAPPING.tsv` disposition,
      and `stage8-ledger-disposition.md`.
- [ ] Decide whether additional records are required (per-stub
      author/date log, commit-history retention, contributor
      attestations) before outside contributors touch stub areas.
- Evidence: `docs/porting/stage8.md` (decisions and distribution
  blockers), `docs/porting/stage8-ledger-disposition.md`,
  `MAPPING.tsv`, stub markers (grep above),
  `scripts/porting/ee-import-baseline.tsv`,
  `.github/workflows/porting-boundary.yml`.
- Decision owner: repository owner with legal counsel.
- Publish-blocking: yes -- any public distribution.
- Decision: _open_

## 3. License notices in tree and artifacts

- [ ] Decide the root `LICENSE.md` rewrite: it still carries the
      dual-license preamble naming ee paths, while the tree now
      contains stubs at those paths. The artifact scan allowlists
      it by exact filename pending this decision.
- [ ] Confirm third-party notices ship in every artifact:
      `internal/bsdiff/LICENSE`, `apps/eoas/THIRD_PARTY_NOTICES`,
      npm dependency license inventory, dashboard font/asset
      licenses (`@fontsource-variable/inter` via
      `apps/dashboard/package.json` / `src/index.css`).
- [ ] Resolve the measured gap: neither npm tarball contains a
      `LICENSE`/`NOTICE` file today (`npm pack --dry-run` in
      `apps/eoas` and `apps/control-center`, verified 2027-01-01
      by `scripts/release/dry-run.mjs`, which reports this as
      BLOCKED). Decide the notice text and copyright holder to
      add to each package; the publish workflows run the artifact
      scan as a hard gate, so publishing fails until this closes.
- [ ] Confirm the Helm chart and Docker image carry the notices
      their artifact scans require.
- Evidence: `LICENSE.md`, `internal/bsdiff/LICENSE`,
  `apps/eoas/THIRD_PARTY_NOTICES`, `apps/eoas/package.json` and
  `apps/control-center/package.json` (`license: MIT`, `files`
  lists), `docs/porting/license-inventory.md`,
  `scripts/porting/check-ee-boundary.mjs` `--artifact` mode,
  `scripts/release/dry-run.mjs` output.
- Decision owner: repository owner with legal counsel (notice
  text/holder); engineering applies the decided text.
- Publish-blocking: yes -- mechanically enforced for npm
  tarballs and the image by the artifact-scan gates; the root
  notice rewrite blocks a source release.
- Decision: _open_

## 4. Names, namespaces, and publishing identity

- [ ] Trademark/namespace review for publishing `eoas` and
      `@xprem/control-center` to npm and `xprem` /
      `expo-open-ota` images and charts to GHCR under this
      repository's owner, including the deprecated-name copies in
      `release.yml` (image and chart), which assume upstream
      ownership continuity.
- [ ] Resolve the measured registry state (read-only `npm view`,
      2027-01-01): `eoas` latest is 3.2.10 and
      `@xprem/control-center` latest is 3.2.10, both above the
      in-tree versions (2.3.0 / 0.1.0), so the registry downgrade
      guard in the package workflows refuses to publish the
      in-tree versions under these names. Decide: publish under
      these names above the current registry versions, rename, or
      do not publish to npm.
- [ ] Confirm npm provenance identity: both `package.json`
      `repository` fields point at the upstream repository, while
      provenance attestation binds the publishing repository.
      Decide the `repository` values that match the chosen
      namespace before the first publish.
- [ ] Confirm GHCR namespace and the `helm/values.yaml` image
      repository for the chosen owner, and whether the
      `expo-open-ota` deprecated copies continue.
- Evidence: `apps/eoas/package.json`, `apps/control-center/package.json`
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
- Decision: _open_

## 5. ee-feature screenshots and test fixtures

- [ ] Confirm retain/remove for the ee-feature screenshots in
      `.github/img/` (stage8 counts 4; candidates by filename:
      `dashboard-sso.jpg`, `dashboard-token-restrictions.jpg`,
      `observe-metrics.png`, `observe-overview.png` -- confirm
      which files depict ee features) and check README/docs
      references to any removed file.
- [ ] Confirm `test/keys/` private keys and example-app
      certificates are fixtures only, and confirm their absence
      from every final artifact (image, chart, npm tarballs).
- Evidence: `.github/img/` listing, `test/keys/`,
  `apps/example-app/` certificate material,
  `scripts/porting/check-ee-boundary.mjs` `--artifact` mode
  (blocks `.pem`/`.key`, `test/keys/`, `example-app/certs/` in
  scanned artifacts), `.github/workflows/docker.yml` image
  filesystem scan, `docs/porting/license-inventory.md`
  (fixtures never distributed).
- Decision owner: repository owner (retain/remove), legal
  counsel if screenshot rights are in question.
- Publish-blocking: yes for artifacts containing the fixtures
  (mechanically gated); screenshots block a source/docs release
  until retain/remove is decided.
- Decision: _open_
