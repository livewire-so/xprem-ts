# Upstream check — 2027-01-01

First run of the upstream synchronization loop (procedure:
`docs/porting/upstream-sync.md`). This is a check only: no synchronization
was executed, `SYNC_LEDGER.tsv` and `UPSTREAM.md` are unchanged.

## Result

**No upstream changes since the pin. Nothing to synchronize.**

| Item | Value |
|---|---|
| Upstream repository | https://github.com/mercuretechnologies/xprem |
| Pinned / last synchronized commit | `6c8db842db761fffe1c755247623b8df1b59048c` (2026-12-29, "fix: answer 404 when finishing a publish on a deleted branch (#342)") |
| Upstream `main` HEAD at check time | `6c8db842db761fffe1c755247623b8df1b59048c` — identical to the pin |
| New commits since pin | 0 |
| Changed files | 0 (ee: 0, non-ee: 0, must-apply candidates: 0) |
| Security-relevant commits | none (no new commits at all) |
| Emergency path needed | no |

## How it was verified (2027-01-01)

1. `git ls-remote https://github.com/mercuretechnologies/xprem HEAD refs/heads/main`
   — both resolve to the pinned SHA.
2. Read-only fetch of upstream `main` into `FETCH_HEAD` (no local branch,
   including the `upstream` mirror branch, was moved; nothing was pushed).
   `FETCH_HEAD` equals the pin.
3. `node scripts/porting/upstream-diff.mjs --to FETCH_HEAD` — exit code 0,
   "New commits: 0 … Nothing to synchronize."

The detector itself was validated separately: unit tests
(`scripts/porting/upstream-diff.test.mjs`, 3/3) cover mapping lookup,
function/caller/test expansion, ee path-and-statistics-only reporting, and
exit codes; a replay over the real range `6c8db84^..6c8db84` correctly
mapped 5 changed files to their TS counterparts and expanded changed
functions to TS call sites and related tests.

## Notes and recommended action

- Upstream has many non-`main` feature branches. They are out of scope for
  synchronization until merged to `main`; the pin tracks `main` only
  (UPSTREAM.md). Branch names suggest active work in areas such as signing
  and secret handling, so a future merge batch may be larger than the
  current zero — the weekly check exists to catch exactly that.
- Recommended action: none. No sync PR, no ledger row (the ledger records
  commits considered; there were none), pin unchanged.
- Next check: one week from this report, or immediately if an upstream
  security advisory appears (emergency path in `upstream-sync.md`).
