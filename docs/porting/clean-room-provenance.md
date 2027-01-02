# Clean-room provenance record

Record for legal-review item 2 (`legal-review-checklist.md`). This is an
engineering provenance record, not a legal conclusion: whether it is
sufficient for public distribution remains the repository owner's
decision with counsel. It exists so that decision, and any future
contributor, can see who wrote the enterprise-feature stubs, when, from
what inputs, and how that is verified mechanically.

## What the stubs are

Every upstream file under a directory named `ee/` (root `ee/` and
`apps/dashboard/src/ee/`) was replaced by a clean-room stub written for
this port. Stubs deny or no-op the corresponding enterprise capability
(fail-closed for authorization surfaces; see `license-inventory.md` for
the per-package fallback table and PORTING.md section 12 for the
authoritative policy). No Enterprise Edition feature is implemented.

Measured 2027-01-01 on `main` `08d1582`:

- `MAPPING.tsv` rows with `status=stub`: 266 (all `license=ee`).
- Files carrying the `clean-room stub` marker under `ee/` and
  `apps/dashboard/src/ee/`: 266 (`git grep -l "clean-room stub"`).
- `node scripts/porting/check-ee-boundary.mjs --distribution` passes
  with 0 ee originals remaining (stage 8; re-verified by the release
  dry run).

## Author, date, method

| Item | Record |
| --- | --- |
| Stub replacement commit | `f7a139d` "Stage 8: distribution blockers, ee clean-room stubs, ledger disposition", 2026-12-31 |
| Commit author identity | `xprem-ts port <port@localhost>` (the port's automation identity; stage work was directed and reviewed by the repository owner) |
| Composition (stage 8 record) | dashboard 88 stubs in place; root `ee/` 171 Go files replaced by `.ts`/`.test.ts` stubs with originals deleted; 7 non-Go files replaced in place; total 266 |
| Allowed inputs | MIT-side import/call sites and their interface signatures, the community-mode behavior specification in `compatibility.md` / `license-inventory.md`, and path metadata (file names) only |
| Forbidden inputs | Enterprise Edition source content in any form: not read in context, not via search, not via review (PORTING.md section 12, "ee clean room" rule) |
| Per-file marker | Every stub states its clean-room origin in its header (`clean-room stub: written from the MIT import points and the community ...`); the boundary check fails on unmarked ee-path files |
| Ledger | `MAPPING.tsv` (`license=ee`, `status=stub` rows), the porting record, the porting record, `scripts/porting/ee-import-baseline.tsv` (frozen MIT->ee import sites; may only shrink) |

The rule predates the stubs: it was fixed in the porting plan before
implementation (ee excluded from the parity guarantee, implementers
must not read ee originals) and codified in PORTING.md section 12.
Inventory tooling follows the same rule -- `generate-inventory.mjs`
classifies ee files by path only and never reads their content, and
the judge/conformance harnesses treat ee surfaces as deny/no-op
expectations derived from the community specification.

## Enforcement that stays on

- `.github/workflows/porting-boundary.yml`: ee-boundary check (new ee
  imports from MIT code fail outside the frozen baseline; unmarked
  stubs fail; mapping/license inconsistencies fail) and mapping
  reverse-completeness.
- Artifact scans (`check-ee-boundary.mjs --artifact`) on the dashboard
  bundle, the Docker image filesystem, and the packaged Helm chart: ee paths
  or ee-referencing content in a distribution artifact fail the build.
  The release workflow runs the image and chart scans before pushing
  either artifact (pre-push gates in `release.yml`); this repo
  publishes no npm packages (eoas/control-center come from upstream
  npm), so there are no tarballs to scan.
- The release dry run (`scripts/release/dry-run.mjs`) runs the
  distribution gate before any publish step.

## Retention

- Git history is not rewritten: the stub replacement commit, the
  upstream pin (`6c8db84`, see `UPSTREAM.md`), and the stage reports
  stay reachable so the sequence "rule fixed -> stubs written from
  MIT-side inputs -> originals deleted" remains auditable.
- `MAPPING.tsv` and `SYNC_LEDGER.tsv` are regenerated, never
  hand-pruned; stub rows keep their `license=ee` classification so the
  boundary stays visible to tooling.
- Upstream synchronization must keep the same discipline: new or
  changed upstream ee files are handled by path/metadata and MIT-side
  call sites only, and any new stub gets the header marker plus a
  ledger row in the same change.

## Contributor attestation (for future stub-area work)

Anyone -- human or agent -- touching `ee/` paths, dashboard ee screens,
or community-fallback behavior should be able to state, in the pull
request description:

> I did not read, copy, or consult upstream Enterprise Edition source
> for this change. The stub/fallback behavior is derived only from
> MIT-side interface signatures and the community-mode specification
> in `docs/porting/compatibility.md` / `license-inventory.md`, and it
> denies or no-ops the enterprise capability rather than providing it.

Pull requests that implement an enterprise capability, or that cannot
make this statement, are not merged (see `CONTRIBUTING.md`).

## AI-assisted work: record retention policy

Stub and fallback work in this repository is AI-assisted. The
evidentiary weak point of an instruction not to read ee source is
that it is a direction, not a technical access block, and model
training exposure cannot be ruled out from inside the process.
Policy from 2027-01-02:

- Future stub/fallback changes are generated from an isolated
  checkout that contains neither ee source nor git history reaching
  it (for example a fresh export of the MIT-side tree at the tracked
  pin with ee paths removed before the agent session starts), so
  non-access is structural rather than instructed.
- For each such change, retain with the pull request or the porting
  record: the prompt/instruction text, the model identifier and
  provider, the tool-access log or session transcript reference, and
  the isolated-checkout construction (base commit, paths removed).
- The contributor attestation above still applies; the retained
  records are what make it auditable after the fact.
- Marketing and release wording must not describe the stubs as
  replacing, unlocking, or working around Enterprise features; they
  deny or no-op them.

## Open decision

Whether this record suffices for public distribution, and whether
additional records (signed attestations, third-party review) are
required before outside contributors touch stub areas, is
legal-review item 2 -- owner with counsel, still open. The mechanical
record above is complete as of 2027-01-01; no publish is authorized by
this document.
