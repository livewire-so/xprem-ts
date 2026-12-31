# Stage 8: distribution blockers closed

Base: `main` c23f792 (PR #28 merged). No public publish, real
deployment, or billing was performed. ee originals were not read by
any implementer; stubs were written from MIT-side import/call sites,
`compatibility.md` community semantics, and path metadata only.

## Decisions applied (coordinator-confirmed)

- **Mixed no-5xx**: criterion explicitly narrowed to upstream-defect
  parity. The DB contract is unchanged; the `pk_updates` 23505
  same-millisecond publish collision (reproduced Go-vs-Go) is
  documented in `stage7-gates.md` gate 4 and the harness expectation
  in `scripts/conformance/mixed-race.mjs` is fixed to that criterion:
  that specific collision is tolerated, every invariant violation
  and every other 5xx still fails.
- **D-17**: `stage6-hosting.md` section 7 corrected to actual
  behaviour (admin-only signing-key add/retire also refuse 403 in DB
  mode). No seam exemption was added; fail-closed stands.
- **eoas fixture**: heavy eoas E2E moved to a separate CI job
  (`.github/workflows/eoas-e2e.yml`, `workflow_dispatch` + weekly
  schedule), not the per-push seeded job.

## Distribution blockers

| Blocker (stage7-distribution.md) | State |
| --- | --- |
| No TS Dockerfile | Closed: root `Dockerfile` is now the TypeScript server image (dashboard build stage, production deps, pruned runtime source, non-root 100:101, `/hc`+`/ready` contract). No ee path is copied into the final image. Build verification is CI-only (`.github/workflows/docker.yml`, build without push); no local Docker existed to measure size. |
| Version stamp unwired | Closed: `ARG VERSION` -> `XPREM_VERSION` env -> entrypoints pass `deps.version` -> `initVersion`. Absent env keeps `development`. |
| Helm description/owner | Closed: description no longer claims a Go implementation; image points at `ghcr.io/<repository-owner>/xprem`. `helm lint/template` not run (no helm binary locally); YAML parses. |
| eoas semver overwritten by server tag | Closed: release workflow guards eoas/control-center versions so a server tag cannot downgrade them below their current lineage. |
| 266 ee originals; `--distribution` red | Closed: all 266 replaced by clean-room stubs at mirrored paths (dashboard 88 in place; root ee Go 171 -> `.ts`/`.test.ts` stubs, originals deleted; 7 non-Go replaced in place). `check-ee-boundary.mjs --distribution` passes with 0 ee originals. Dashboard MIT imports now resolve to stubs; the boundary check allows stub imports explicitly and the frozen baseline shrank from 57 to the 23 Go-original sites. |
| Dashboard bundle contains ee code; `--artifact` blind spot | Closed with residual limit: bundle is built from the stubbed tree, contains the stub marker, and passes `--artifact`; the scan now also checks source-map `sources`, and CI (`push.yml` dashboard-build, `docker.yml` image-filesystem scan) runs it on every relevant change. A minified bundle still cannot prove a negative by string scan alone; the tree gate plus in-image build from the stubbed tree is the primary evidence. |
| Ledger disposition | Applied per `stage8-ledger-disposition.md`: promote-now 158, exclude-now 64 (including both ClickHouse test rows, the inconsistency finding), ee rows 266 `excluded` -> `stub`. Result: pending 395, ported 358, stub 266, excluded 69, generated 4, ts-only 144. Inventory regenerated deterministically. |
| Go test 96 disposition | Plan only, per instruction: `stage8-ledger-disposition.md` section 5. Full translation approx. 6.2M implementer / 9.3M all-in tokens, needs its own cap decision; recommended scope is judge-replacement mapping plus P0 gaps only. Execution is a later stage. |

The upstream Go lint/test CI jobs were removed from `push.yml`:
with ee Go originals stubbed, the Go tree no longer builds as a
whole. The Go reference lives on the `upstream` branch and as the
pinned oracle in judge/conformance CI.

## Legal review points (for the owner; not engineering decisions)

1. ee license substitution clause: community fallbacks that deny or
   no-op ee features must be reviewed as non-substituting before
   public distribution.
2. Clean-room provenance: stub authors did not read ee source;
   provenance is this document plus the stub markers. Review whether
   that record suffices.
3. License notices: root `LICENSE.md` still carries the dual-license
   preamble naming ee paths. The artifact scan allowlists it by exact
   filename; rewriting it to a MIT-only notice is a legal-review
   item, as are third-party notices (`internal/bsdiff/LICENSE`,
   `apps/eoas/THIRD_PARTY_NOTICES`, npm dependency inventory,
   dashboard font/asset licenses).
4. Names/namespaces: publishing `eoas`, `@xprem/control-center`,
   and `xprem`/`expo-open-ota` images/charts under this owner needs
   trademark/namespace review; the deprecated-name copies in
   `release.yml` assume upstream ownership continuity.
5. ee-feature screenshots in `.github/img` (4 files) and test
   fixtures (`test/keys/`, example-app certs): confirm retain/remove
   and absence from final artifacts.

## Remaining before publish

- Legal review above (owner).
- Real-hosting conformance (Hyperdrive, poolers, Supabase scheduler
  gap) before claiming hosted runtime support in release notes.
- Go test translation cap decision (section 5 of the disposition
  document) and the gated ledger promotions (57 test counterparts,
  dashboard/eoas/deployment keep rows).
- Release dry run on a prerelease tag in an owner namespace,
  including cosign verification and npm provenance identity. Not
  performed here: no publish was authorized.
