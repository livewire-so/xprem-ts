# Stage 8 ledger disposition: pending 617, mechanically

Disposition plan for the 617 `pending` rows in `MAPPING.tsv`,
based on `mit-parity-residual.md` sections 1-2 (measured at base
`dab9d1f`) and re-verified against `MAPPING.tsv` in this shard:
pending 617 = MIT 503 + asset 114; 464 rows have
`ts_path == go_path` (keep-as-is files already in the tree), 57
are Go tests whose `.test.ts` counterpart exists, 96 are Go tests
with no counterpart. No database change is proposed. This
document does not modify `MAPPING.tsv`; the coordinator applies
it (procedure in section 4).

## 1. Status vocabulary constraint

`scripts/porting/generate-inventory.mjs` recomputes status on
regeneration and preserves a manual status only if it is
`ported`, `stub`, or `excluded`. A new status value (e.g.
`keep-as-is`) would silently revert to `pending` on the next
inventory regeneration unless the generator changes too. The
dispositions below therefore use only the existing vocabulary:

- **Promote** = set `status=ported`. For keep-as-is files this
  means "verified present at the same path, no translation
  owed", recorded in `notes` so nobody reads it as a Go->TS
  translation.
- **Exclude** = set `status=excluded` with the reason in
  `notes` (and `divergence` where the parity guarantee itself
  is what is excluded).
- **Keep** = leave `status=pending`, append the gate that ends
  the pending state to `notes`. Every keep rule below names its
  terminal transition; a keep without a gate is not a
  disposition.

## 2. Rules (first match wins, in order)

Counts are exact against the current `MAPPING.tsv` and sum to
617. "Now" = apply in the first sweep; "gated" = apply when the
named check passes; "keep" = pending until the named gate, then
the terminal transition in section 3.

| # | Rule (path predicate) | Rows | Disposition |
|---|---|---:|---|
| 1 | `internal/database/clickhouse/{clickhouse,migrations}_test.go` | 2 | **Exclude now** (section 2.1) |
| 2 | `*_test.go` and `ts_path` exists in tree | 57 | **Promote, gated** on coverage check (section 3) |
| 3 | `*_test.go`, no counterpart | 94 | Keep; terminal per section 5 plan |
| 4 | `apps/example-app/**` | 61 | **Exclude now**: P2 reference client, excluded from server parity; certs/fixtures never distributed |
| 5 | `apps/updates-debugger/**` | 1 | **Exclude now**: P2 empty placeholder, excluded unless judge fixtures need it |
| 6 | `apps/dashboard/**` | 127 | Keep until R2 gate (ee imports gone, build in CI/image, management E2E) |
| 7 | `apps/eoas/**` | 68 | Keep until CLI-surface + packaging verification (gate-3 CI job now exists) |
| 8 | `apps/control-center/**` | 10 | Keep until verified alongside dashboard E2E (P1 verification) |
| 9 | `*.sql` | 55 | **Promote now**: keep-as-is, byte-identical by design (Postgres 51 P0; ClickHouse migrations 4 retained with implementation excluded -- note that on those 4) |
| 10 | `test/load/loadtest.js` | 1 | Keep until hosted load gate runs it or a TS-era counterpart replaces it |
| 11 | `test/**` (rest: fixtures, sample exports, test updates, test keys, load results) | 66 | **Promote now**: keep-as-is fixtures (P2; test keys never distributed) |
| 12 | `internal/bsdiff/**` (testdata + LICENSE) | 12 | **Promote now**: keep-as-is fixtures |
| 13 | `.github/img/{dashboard-sso.jpg,dashboard-token-restrictions.jpg,observe-metrics.png,observe-overview.png}` | 4 | Keep until distribution review (section 2.2) |
| 14 | `.github/img/**` (rest) | 13 | **Promote now**: keep-as-is assets |
| 15 | `.github/workflows/**` | 4 | Keep until TS-era CI/release rework (R5) |
| 16 | `.github/**` (rest: FUNDING, issue template) | 2 | **Promote now**: keep-as-is |
| 17 | Deployment set: `Dockerfile`, `Dockerfile-dev`, `docker-compose.yml`, `Makefile`, `prometheus.yml`, `.dockerignore`, `scripts/test-docker-nonroot.sh`, `helm/**`, `grafana/**` | 20 | Keep until Node/Bun deployment counterpart lands (R5) |
| 18 | `skills/**`, `.cursor/**`, `.cursor-plugin/**` | 8 | Keep until refreshed for the TS deployment surface |
| 19 | `README.md` | 1 | Keep until TS-era refresh (R5) |
| 20 | `mcp.json` | 1 | Keep until verified against the TS MCP surface |
| 21 | Everything else (`.gitignore`, `AI_POLICY.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `LICENSE.md`, `SECURITY.md`, `keys/.keep`, `sqlc.yaml`, `updates/.keep`, `updates/DO_NOT_USE/.keep`) | 10 | **Promote now**: keep-as-is |

Totals: promote now 158, promote gated 57, exclude now 64,
keep 338. After the first sweep: pending 617 -> 395
(338 keep + 57 gated), ported 200 -> 358, excluded 271 -> 335.
After the gated test promotion: pending 338, ported 415.

### 2.1 ClickHouse test rows (rule 1)

`internal/database/clickhouse/clickhouse_test.go` and
`internal/database/clickhouse/migrations_test.go` (146 LOC
together) still carry `pending` while their notes already say
"excluded at database batch: Observe-only surface, SQL
migrations stay as-is", and their production counterparts
(`clickhouse.go`, `migrations.go`) are already `excluded`.
Disposition: both rows -> `excluded`, notes replaced with
`excluded: Observe-only surface (stage-5 decision); SQL
migrations retained keep-as-is`, divergence
`Observe/ClickHouse implementation excluded from parity
guarantee`. This is **2 rows**; any summary counting this
inconsistency as 1 item is counting the finding, not the rows
-- apply it to both. The 4 ClickHouse migration `.sql` rows are
not part of this: they promote under rule 9 with a retained-
schema note, because the SQL text itself is keep-as-is even
though no implementation runs it.

### 2.2 ee-feature screenshots (rule 13)

`mit-parity-residual.md` section 1.6 says three `.github/img`
screenshots depict ee features (SSO, token restrictions,
Observe). On disk that is 4 files across those 3 feature areas
(Observe has two: `observe-metrics.png`,
`observe-overview.png`). All 4 keep pending until the
distribution review decides retain/remove under the "not
derived from ee code" allowlist rule; retain -> promote,
remove -> the row drops out on regeneration (record the
decision in the commit, not by pre-excluding a file that may
stay).

## 3. Gates and terminal transitions for keep/gated rows

- Rule 2 (57 tests, 8,481 LOC): per file, verify the existing
  `.test.ts` counterpart actually covers the Go test (same
  behaviours asserted, file included in the test run). Pass ->
  `ported`, notes append `counterpart verified stage 8:
  <ts_path>`. Fail -> row moves to the rule-3 pool and is
  dispositioned by the section 5 plan; do not promote on
  existence alone.
- Rule 6 (dashboard 127): promote when (a) MIT->ee import sites
  are zero (frozen baseline shrunk accordingly), (b) the Vite
  build runs in CI and ships in the deployment image, (c)
  management-API E2E passes through the real UI. Files removed
  as ee-entangled drop out on regeneration instead.
- Rule 7 (eoas 68): promote when the manual/weekly
  `eoas-e2e.yml` job is green on a runner, the full
  command/option/exit-code surface is checked, and release
  packaging is settled.
- Rule 8 (control-center 10): promote with the dashboard E2E
  verification (rule 6c).
- Rule 10 (loadtest): promote if the hosted load gate runs it
  as-is; if replaced, `excluded` with `replaced by <path>`.
- Rules 15/17/19 (workflows, deployment, README): each file
  either updated in place for the TS era -> `ported`, or
  retired -> `excluded` with `replaced by <path>` in notes.
  Never leave a Go-era deployment file promoted as-is: the
  current `Dockerfile` builds the Go binary, so promoting it
  before its counterpart lands would falsify the ledger.
- Rule 18 (skills/cursor 8): refreshed -> `ported`; dropped ->
  `excluded` with reason.
- Rule 20 (`mcp.json`): verified against the TS MCP surface ->
  `ported`; superseded -> `excluded` with replaced-by note.
- Rule 3 (94 tests): terminal transitions in section 5.

Notes templates (append with `; ` if notes non-empty, replace
only where stated): promote-now keep-as-is:
`stage-8 disposition: keep-as-is verified present, no
translation owed`; rule 4: `excluded: P2 reference client, out
of server parity; certs/fixtures never distributed`; rule 5:
`excluded: P2 placeholder, out of parity unless judge fixtures
need it`; rule 9 ClickHouse SQL: append `retained schema;
implementation excluded (Observe-only)`. Keep rows: append
`stage-8 disposition: pending until <gate from section 3>`.

## 4. Application procedure (coordinator)

1. Run the script below from the repo root. It applies only
   promote-now and exclude-now, prints the gated/keep lists by
   rule, and asserts the counts. It is idempotent: already-
   dispositioned rows are no longer `pending`, so a re-run
   changes nothing.
2. Regenerate the inventory (`generate-inventory.mjs`) and
   confirm the manual statuses survived (section 1 constraint)
   and `by_status` matches: pending 395, ported 358, excluded
   335, generated 4, ts-only unchanged.
3. Run `check-ee-boundary.mjs` (non-distribution mode) to
   confirm no ee row changed state.
4. Commit `MAPPING.tsv` + regenerated inventory together, with
   this document referenced. Rollback is reverting that commit;
   no other file depends on the sweep.

```python
import csv, collections, os

EE_SHOTS = {".github/img/dashboard-sso.jpg",
            ".github/img/dashboard-token-restrictions.jpg",
            ".github/img/observe-metrics.png",
            ".github/img/observe-overview.png"}
DEPLOY = {"Dockerfile", "Dockerfile-dev", "docker-compose.yml",
          "Makefile", "prometheus.yml", ".dockerignore",
          "scripts/test-docker-nonroot.sh"}

def rule(r):
    p = r["go_path"]
    if p in ("internal/database/clickhouse/clickhouse_test.go",
             "internal/database/clickhouse/migrations_test.go"):
        return 1
    if p.endswith("_test.go"):
        return 2 if os.path.exists(r["ts_path"]) else 3
    if p.startswith("apps/example-app/"): return 4
    if p.startswith("apps/updates-debugger/"): return 5
    if p.startswith("apps/dashboard/"): return 6
    if p.startswith("apps/eoas/"): return 7
    if p.startswith("apps/control-center/"): return 8
    if p.endswith(".sql"): return 9
    if p == "test/load/loadtest.js": return 10
    if p.startswith("test/"): return 11
    if p.startswith("internal/bsdiff/"): return 12
    if p in EE_SHOTS: return 13
    if p.startswith(".github/img/"): return 14
    if p.startswith(".github/workflows/"): return 15
    if p.startswith(".github/"): return 16
    if p in DEPLOY or p.startswith(("helm/", "grafana/")): return 17
    if p.startswith(("skills/", ".cursor/", ".cursor-plugin/")): return 18
    if p == "README.md": return 19
    if p == "mcp.json": return 20
    return 21

PROMOTE_NOW = {9, 11, 12, 14, 16, 21}
EXCLUDE_NOW = {1, 4, 5}
NOTES = {
    1: ("excluded: Observe-only surface (stage-5 decision); "
        "SQL migrations retained keep-as-is", True),
    4: ("excluded: P2 reference client, out of server parity; "
        "certs/fixtures never distributed", False),
    5: ("excluded: P2 placeholder, out of parity unless judge "
        "fixtures need it", False),
}
KEEP_AS_IS = ("stage-8 disposition: keep-as-is verified "
              "present, no translation owed")

rows = list(csv.DictReader(open("MAPPING.tsv"), delimiter="\t"))
fields = list(rows[0].keys())
counts = collections.Counter()
for r in rows:
    if r["status"] != "pending":
        continue
    n = rule(r)
    counts[n] += 1
    if n in PROMOTE_NOW:
        r["status"] = "ported"
        note = KEEP_AS_IS
        if n == 9 and "/clickhouse/" in r["go_path"]:
            note += "; retained schema, implementation excluded (Observe-only)"
        r["notes"] = f"{r['notes']}; {note}" if r["notes"] else note
    elif n in EXCLUDE_NOW:
        r["status"] = "excluded"
        note, replace = NOTES[n]
        r["notes"] = note if replace or not r["notes"] else f"{r['notes']}; {note}"
        if n == 1:
            r["divergence"] = ("Observe/ClickHouse implementation "
                               "excluded from parity guarantee")
print("pending by rule:", dict(sorted(counts.items())),
      "total", sum(counts.values()))
assert sum(counts.values()) in (617, 395, 338)  # before / after / after gated
with open("MAPPING.tsv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=fields, delimiter="\t",
                       lineterminator="\n")
    w.writeheader()
    w.writerows(rows)
```

Expected first-run output: rules
`{1:2, 2:57, 3:94, 4:61, 5:1, 6:127, 7:68, 8:10, 9:55, 10:1,
11:66, 12:12, 13:4, 14:13, 15:4, 16:2, 17:20, 18:8, 19:1,
20:1, 21:10}` total 617; 222 rows change status.

## 5. Go test 96: disposition and translation plan

The 96 counterpart-less Go tests are 19,469 LOC
(`internal/services` 30, `test/` integration 21,
`internal/repository` 13, `internal/handlers` 9,
`internal/bucket` 6, `internal/expoimport` 2, `internal/oauth`
3, `helm` 1, `internal/database` 3, `internal/providers` 4,
`internal/update` 2, `internal/auditlog` 1, `internal/branch`
1). Two are the ClickHouse rows excluded by rule 1, leaving 94
files / 19,323 LOC in the rule-3 pool.

**Full translation price (estimate):** 19,469 LOC x 319
tokens/LOC (pilot test-file rate, `token-ledger.md`) =
**approx. 6.2M implementer tokens, approx. 9.3M all-in** at the
ledger's x1.5 review/fix multiplier. That is outside the
stages 4-6 cap and **needs its own cap decision before anyone
starts**; it is not approved by this plan. (Excluding the 2
ClickHouse files first lowers it only marginally, to approx.
6.16M / 9.25M for 94 files.)

**Recommended scope: judge-replacement mapping + P0 gaps only**
(per `compatibility.md`: core protocol/bucketing/signing/
publishing tests are ported, the rest are replaced by the
black-box judge with the replacement recorded per file).
Execution is a later stage; the steps are:

1. **Audit and map (all 94).** Per file, classify P0-core /
   P1-feature / judge-covered, and record exactly one of:
   (a) judge case id(s) that replace it, (b) in-tree
   consolidated TS test that already covers it (e.g. the
   `services`/`repository`/`handlers` consolidated suites --
   a missing 1:1 file is not proof of missing coverage), or
   (c) uncovered gap. Output is a per-file table the
   coordinator can apply to `notes` without re-judging.
2. **Verify the replacements.** For (a), confirm the judge
   case is mutation-sensitive (green on the port, red on a
   seeded mutation) -- a case that cannot go red replaces
   nothing. For (b), confirm the consolidated test asserts the
   same behaviours, as in the rule-2 coverage check.
3. **Cap decision gate.** Price the (c) P0 gaps from step 1 at
   319 tokens/LOC x1.5 and get an explicit cap for that subset
   before translating. Upper bound if every `test/` integration
   file (21 / 4,657 LOC) had to be translated instead of
   judge-covered: approx. 1.5M implementer / 2.2M all-in
   tokens; the audited P0 subset should land well below it.
   If the decision instead is full translation of all 94, the
   approx. 9.3M all-in figure above is the number to approve.
4. **Translate P0 gaps only.** One file at a time: translate,
   run in the suite, mutation-check where the behaviour is
   protocol-visible, then set the row `ported` with
   `translated stage <n>` in notes.
5. **Close the rest terminally.** Judge-replaced rows ->
   `excluded`, notes `judge-replaced: <case ids>`, divergence
   `covered by black-box judge, not file-ported`.
   Consolidated-coverage rows -> `ported`, notes
   `covered by consolidated <test path>`. P1 gaps not worth
   translating -> `excluded` with the P1 reason, or stay
   `pending` only with a named owner and decision date in
   notes; silent pending is what this sweep exists to end.
   `test/helpers.go` (already excluded, conditional) needs a
   TS harness counterpart only if step 4 translates any
   `test/` integration file that depends on it.
6. **Ledger close-out.** Regenerate inventory, verify pending
   test rows = 0 (or exactly the named-owner P1 remainder),
   and record the final counts against section 2's table.

Sequencing: step 1-2 are audit work with no cap implication
and can start immediately; step 4 is the only token-heavy step
and is blocked on step 3's decision.
