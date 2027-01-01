# Stage 10 shard D1: gate-16 cleanup job (A-1) + provider timeout (A-3)

Base: `main` 29bf281 (PR #31 merged). Scope: the two locally
closable code items from the stage-10 residual audit
(`stage10-residual-audit.md`, PR #32) assigned to this shard.
No public publish, real deployment, billing, or legal judgment
was performed. ee originals were not read. No database schema,
SQL, or migration was changed.

## A-1. Gate 16: staged-upload cleanup job + retention tests

The audit's only missing production behaviour. Implemented as a
TS-only periodic job on the existing River contract:

- `internal/jobs/staged_upload_cleanup.ts` (new, `ts-only`
  ledger rows added; inventory regenerated, rows 1236 -> 1238).
  Job kind `staged-upload-cleanup`, empty args, live-state
  uniqueness, 15-minute worker timeout, daily
  `periodicInterval` registered in `internal/router/wire.ts`
  wherever a jobs client exists. Single-fire is the periodic
  contract's unique insert per period bucket (D-10), not a
  leader election.
- Candidates are strictly classified staged scratch only:
  - `{appId}/{branch}/{runtimeVersion}/{updateId}/.uploads/**`
  - `sourcemaps/{appId}/.uploads/{branch}/{runtimeVersion}/{updateId}/{hash}.map`
  - promote scratch `{appId}/cas/{hash}.pending-{uuid}` and
    `sourcemaps/{appId}/{hash}.map.pending-{uuid}` left by a
    crash inside `promoteUpload`.
- Retention age 7 days. `.uploads` age comes from the updateId
  publish-timestamp segment (upload credentials that write
  staged keys expire in 10-15 minutes, so 7 days is far past
  any in-flight publish); `.pending-` age is the store-reported
  creation time, body never read. Unparseable/future updateIds
  and unknown/future creation times keep the object (fail
  closed). Deletes are capped at 5000 per run; the next period
  continues in deterministic scan order. Per-prefix/per-object
  failures are collected, everything else is still attempted,
  and the run then throws so the job retries (deletes are
  idempotent). An aborted context deletes nothing further.
- Retention is by construction rather than by row reference
  counting: no update/asset row and no serving path names a
  staged key (rows carry hashes and update ids; manifest/asset
  reads resolve final keys outside `.uploads`), so a strictly
  classified staged delete cannot remove a rollback target, an
  old-runtime asset, or an object an incomplete download
  references. Every non-staged key is kept whatever its age.
  This is why no reference query was added: there is no row
  that can reference the deleted keys, and the classification
  boundary is the protection. Recorded here because the audit
  method sketched a reference check; the implemented guarantee
  is stronger (final keys are never candidates at all).
- Stores scanned: the updates store plus the source-map store
  when it is a separate location (duplicate identities scan
  once). Source-map scratch in a shared updates location is
  covered by the updates-store scan.
- Known limits:
  - Stateless mode has no jobs client, hence no reaper. Staged
    scratch there still never becomes visible; it is reaped
    only if the same bucket is later served in DB mode.
  - The daily scan lists `{appId}/cas/` and
    `sourcemaps/{appId}/` key names to find `.pending-`
    scratch, so its listing cost is O(blob + map key count)
    once a day. Deletes and body reads stay bounded (cap, and
    pending age reads close the file unread).
  - Mixed Go/TS operation: the Go build has no such job kind.
    During mixed operation periodic firing is already owned by
    one side only (D-10); if the TS side owns it, a Go worker
    fetching this kind would discard it as unregistered, so
    the cleanup effectively requires a TS jobs host. No Go
    behaviour changes.

Retention tests (`internal/jobs/staged_upload_cleanup.test.ts`,
10 tests, in the Node `internal/jobs/*.test.ts` and Bun
`internal/jobs/` CI lists): stale staged scratch in all four
shapes reaped while rollback-target finals (`.check`, metadata,
bundle), old-runtime finals, the CAS blob the staged upload
promoted to, source-map final + index, bundle patch, and the
instance marker all survive at the same age; young and
boundary-age (exactly 7 days) staged uploads survive;
future/unparseable updateIds and zero/future pending creation
times survive; strict classification table (reserved branches,
wrong-depth `.uploads`, non-hash maps, malformed pending
suffixes are not candidates); delete cap and continuation;
delete failure reported after other candidates are reaped;
aborted context deletes nothing; duplicate store scanned once;
invalid configuration fails closed; args/worker/periodic shape
follows the jobs contract.

Gate 16 verdict: closed locally. The cleanup job and retention
tests exist and run in CI; hosted proof that the daily tick
fires on a real deployment remains part of the hosted gates
(B-2/B-3 in the audit), as with every periodic job.

## A-3. Stateless provider lookup timeout (fail-closed)

Stage7-gates finding 2: stateless dashboard reads hung on an
external Expo provider lookup with no deadline (branches
unanswered past 12s). Implemented as the audit's first option:
bounded timeout + cached fallback, recorded as an intentional
divergence in `compatibility.md` and in the `MAPPING.tsv`
divergence column for `expo.go`.

- `makeGraphQLRequest` combines the caller signal with
  `AbortSignal.timeout(graphQLTimeoutMs)`; the default bound
  is 5 seconds (`defaultGraphQLTimeoutMs` in
  `expo_cache.ts`, overridable through the provider deps seam,
  non-positive/non-finite values refuse at init). The bound
  covers the fetch, redirects, and the body read.
- Fail-closed outcomes: read paths (`fetchBranches`,
  `fetchBranchesMapping`, channel mapping, history/import)
  surface a named `expo GraphQL request timed out after 5000ms`
  error instead of an empty result; `fetchSelfUsername`
  answers `""`, so credential validation and upload-token
  minting refuse rather than matching unresolved identities;
  `fetchAppName` falls back to the app id and negative-caches
  the failure (existing 300s TTL), so repeat dashboard reads
  do not re-hang. A caller abort is never relabelled as a
  timeout and is still not negative-cached.
- The bound applies to every provider GraphQL call, including
  the `createBranch` mutation: a timed-out mutation reports
  failure with unknown outcome, which is the fail-closed side;
  branch creation is re-checkable through the branches read.

Tests (`internal/providers/expo/expo.test.ts`, +5): default
bound and invalid-bound refusal; hung provider (signal-respecting
stub) times out fail-closed on branch reads well under the
hang; hung lookup fails auth closed; app-name timeout falls
back and negative-caches (second read makes no fetch); caller
abort surfaces as itself.

## Measured verification (local, Node 24)

- `internal/jobs/staged_upload_cleanup.test.ts`: 10/10.
- `internal/providers/expo/expo.test.ts`: 23/23 (18 before, +5).
- `internal/jobs/*.test.ts internal/providers/expo/*.test.ts
  internal/bucket/*.test.ts`: 110/110.
- `internal/services/*.test.ts internal/repository/*.test.ts
  internal/expoimport/*.test.ts`: 140/140.
- `internal/router/*.test.ts cmd/api/*.test.ts`: 61 pass, 1
  fail -- `cmd/api/boot.test.ts` IPv6 `EADDRNOTAVAIL ::1` in
  this VM, reproduced unchanged on the audit branch (base
  main), so pre-existing environment failure, not this shard.
- `npm run typecheck`: clean.
- `generate-inventory.mjs --check`: clean after regeneration.
- `check-async-inventory.mjs`: pass after `--write` (275
  files, 1264 async functions).
- `check-ee-boundary.mjs --baseline-ref origin/main`: pass.

CI results are recorded in the PR; this document is the local
record and does not claim hosted verification.
