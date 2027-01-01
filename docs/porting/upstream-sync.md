# Upstream synchronization procedure

Operationalizes the synchronization rules in `UPSTREAM.md`. The pin, the
tracked release, and the last synchronized commit live in `UPSTREAM.md`;
per-commit decisions live in
`SYNC_LEDGER.tsv`; per-file mapping lives in `MAPPING.tsv` (generated, never
hand-edited). Synchronization is managed separately from other project
cycles, and sync pull requests are approved by a human.

## Cadence

- **Weekly release check** (release-based tracking, decided 2027-01-02):
  only a new **stable GitHub Release** on upstream triggers
  synchronization. Commits on upstream `main` alone never do — including
  security fixes, which are picked up when a release contains them (the
  manual emergency path below remains available). Prereleases are
  excluded: `releases/latest` skips drafts and prereleases, and upstream
  beta tags frequently point at the same commit as the following stable
  release (measured 2027-01-02: `v3.2.10-beta1` == `v3.2.10` ==
  `6c8db84`, the current pin; latest stable release `v3.2.10` published
  2026-12-30, so the tracked release starts at `v3.2.10` and nothing is
  pending). A tag without a release (e.g. the annotated `v3.3.3` tag
  pointing at an old commit) does not count. If upstream ever has no
  stable release at all, the workflow says so in its summary and exits
  quietly; the first stable release then triggers it with no change.
  Automated by `.github/workflows/upstream-sync.yml` (Mondays 01:00 UTC =
  10:00 KST, plus `workflow_dispatch` with testing overrides
  `from_sha` / `tracked_release` / `release_tag`). It is fully
  deterministic — no AI call. When the latest stable tag differs from
  the tracked release in `UPSTREAM.md`, it runs the detector via
  `scripts/porting/prepare-upstream-sync.mjs` for
  last-synchronized..release-commit, commits the impact report
  (`docs/porting/upstream-sync-report.md`) and draft `pending` ledger rows
  on branch `upstream-sync/<release-tag>`, and opens a **draft** PR
  carrying the commit list, security/SQL/ee flags, and the manual porting
  checklist. An already-open PR for that branch is left untouched, so a
  human porting on it is never force-pushed over. The workflow never moves
  the pin, the tracked release, the last-synchronized commit, or the
  `upstream` mirror branch; those move when the sync PR merges. Known
  limitations: PRs opened with `GITHUB_TOKEN` do not trigger other
  workflows, so CI runs only after a human pushes a commit or
  closes/reopens the PR (stated in its checklist). PR creation requires
  the organization setting "Allow GitHub Actions to create and approve
  pull requests": it was off when first measured (2027-01-02, repo level
  cannot override it), the owner enabled it the same day, and a
  workflow_dispatch test then opened a draft PR end to end; the test PR
  and its branch were closed/deleted after verification. If that setting
  is ever turned off again, PR creation is rejected and the workflow
  falls back to opening one issue with the same body plus a compare link
  to the pushed branch; repo issues are disabled (measured 2027-01-02),
  so in that state the fallback is the pushed branch plus a failing run
  whose summary carries the compare link.
- **Relation to the agent weekly check**: the workflow is the first-line
  detector and PR factory. The separate agent-side weekly check remains the
  human-facing layer — it notices the draft PR (especially
  `[security]`-titled ones), reports impact in chat, and drives the actual
  classification/translation. If the workflow silently breaks, the agent
  check is the backstop that distinguishes "checked, nothing new" from
  "not checked".
- **Security emergency path**: under release-based tracking a security fix
  on upstream `main` does **not** trigger the workflow until a stable
  release contains it. An upstream security fix or advisory that cannot
  wait for that release uses the manual emergency path (see pre-approval
  scope below), invoked by a human/agent — it is not automated. When a
  release does carry security-flagged commits, the workflow flags them in
  the PR title/body.

## Running a check

```sh
# 1. Latest stable release tag (drafts/prereleases excluded).
gh api repos/mercuretechnologies/xprem/releases/latest --jq .tag_name
#    Compare with "Tracked upstream release" in UPSTREAM.md. Same tag:
#    stop — main commits alone never trigger synchronization.

# 2. Read-only fetch of that release tag (never push to the upstream
#    mirror branch from a check; moving it is part of an approved sync PR).
git fetch --no-tags https://github.com/mercuretechnologies/xprem \
  "+refs/tags/<tag>:refs/remotes/upstream/release"

# 3. Diff report: last synchronized (from UPSTREAM.md) vs release commit.
node scripts/porting/upstream-diff.mjs --to refs/remotes/upstream/release
#    --from <sha>   override the baseline (default: last synchronized)
#    --to <ref>     default: origin/upstream, else local upstream branch
#    --format json  machine-readable report
#    --out <file>   write the report to a file instead of stdout
```

Exit codes: `0` nothing to synchronize, `2` changes exist, `1` error.

The report lists new commits (security-relevant subjects flagged), changed
files mapped through `MAPPING.tsv` to TS counterparts and status, a
first-pass classification, and impact expansion: changed Go functions, TS
call sites referencing those symbols, related tests, and SQL/generated
neighbours. Anything the script cannot decide is listed under "Manual
review required" — treat that list as part of the work, not noise. In
particular:

- **Unmapped / renamed files**: verify with fingerprint anchors
  (`file::substring`) that a rename moved the mapping row instead of
  orphaning the TS counterpart; regenerate `MAPPING.tsv` with
  `scripts/porting/generate-inventory.mjs` rather than editing it by hand.
- **Recorded divergence**: re-check the intentional difference still holds
  against the new upstream behavior.
- **Generated counterparts**: regenerate, never hand-edit.
- **Caller expansion flags**: changed Go functions are expanded to TS
  references via the mechanical rename table (acronyms included:
  `UserID` -> `userId`, `GetDBURL` -> `getDbUrl`). A symbol flagged
  **[manual review]** needs a human look: its reference list was
  truncated at the cap (total shown), its TS name is generic
  (`id`, `name`, ...), it contains an acronym outside the PORTING.md
  section 1 table, or no TS reference was found for any searched
  variant (renamed, removed, or not yet ported). None of these is
  silently dropped from the report.
- **SQL / migration changes**: stop condition (UPSTREAM.md rule 6). Schema,
  migrations, and SQL text stay identical to upstream; assess
  schema-compatibility level and migration order before applying anything.

## Classification

Per commit, using the detector's first pass as a starting point only:

| Class | Treatment |
|---|---|
| Protocol, schema, bucketing, signing, security | must apply |
| eoas API, MIT dashboard | apply selectively, record the reasoning |
| `ee/` | excluded (see ee rules below) |
| Non-core refactoring | may skip |

Translation scope is the affected functions plus their call sites, SQL, and
tests — never whole-module retranslation. New upstream files follow the
normal porting fan-out procedure.

## SYNC_LEDGER.tsv updates

One row per upstream commit considered, appended in upstream order, in the
same PR that applies (or deliberately does not apply) the change:

```
upstream_sha<TAB>decision<TAB>reason<TAB>pr
```

- `decision` is `applied`, `skipped`, or `rejected`. The automation seeds
  `pending` draft rows; classification replaces every `pending` before merge.
- `reason` states the classification and, for skipped/rejected, why — the
  point of the ledger is that rejected changes are not re-litigated each
  cycle. For security commits, say so explicitly in the reason.
- `pr` is the synchronization PR that carried the decision (empty only for
  the initial pin row).
- A check that finds no new release adds **no** ledger rows; it is recorded
  as a dated check report instead.
- When a sync PR merges, update "Tracked upstream release" and
  "Last synchronized upstream commit" in `UPSTREAM.md` (the latter to the
  release commit the ledger covers), and move the `upstream` mirror
  branch to that commit. The pin itself only moves by explicit decision.

## Synchronization PR procedure

1. Branch from `main`; run the detector and attach its report to the PR.
2. Classify every new commit; draft the ledger rows before translating.
3. Translate affected functions/call sites/SQL/tests. Keep TS-only code in
   `platform/` and `cmd/api/` entry points so upstream diffs do not
   collide with it.
4. Gates: typecheck, ported tests, differential judge, golden vectors.
   Protocol and security changes additionally compare previous Go, new Go,
   and TypeScript behavior (three-way). Other changes may reduce to diff
   classification plus judge re-run.
5. Include the ledger rows, the `UPSTREAM.md` tracked-release and
   last-synchronized updates, and any regenerated `MAPPING.tsv` in the
   same PR.
6. Human approval is required to merge. Deployment follows the normal
   release gates; a sync PR never deploys by itself.

## Security emergency pre-approval scope

Pre-approved without waiting for the weekly cycle or a separate go-ahead:
fetching and diffing upstream, classifying the fix, preparing the
translation and its tests/judge evidence, and opening the synchronization
PR marked as a security emergency.

Not pre-approved: merging without human approval, deploying, changing
database schema/migrations/SQL text beyond what the upstream fix itself
carries, widening the change beyond the security fix and its direct call
sites/tests, or touching ee code. If the fix cannot be applied without one
of those, stop and escalate with the detector report attached.

## ee/ change rules (clean room)

- ee source is commercial-licensed. It is never read by implementers,
  reviewers, scouts, or search indexes, and never copied into reports, PR
  descriptions, or prompts.
- The detector reports ee changes by **path and diff statistics only**; its
  patch pass excludes every ee path segment. Do not run patch-producing
  diffs over ee paths manually either.
- Default decision for ee-only commits: `skipped`, reason "ee excluded".
- The one signal that matters: if MIT code newly depends on an ee
  interface, record it in the ledger reason as a **fallback-review signal**
  (the clean-room stub/fallback may need rework) and flag it in the PR.
  Judging this uses the MIT-side diff only.
- `scripts/porting/check-ee-boundary.mjs` must stay green; a sync that
  grows the ee-import baseline requires explicit review.
