# MIT full-parity residual: what remains after core parity

Stage-7 shard D sizing, measured at base `dab9d1f` (main after the
stage-6 merge). Sources: `MAPPING.tsv`, `inventory.md` /
`inventory.json`, `compatibility.md` (P0/P1/P2), `gap-inventory.md`,
`stage5.md`, `stage6.md`, `token-ledger.md`, and the migration plan
§5 (compatibility grades) and §6 (stages 8–9). No database change is
proposed anywhere in this document. Enterprise Edition (`ee/`)
originals were not read; ee figures below are path/count metadata
only, and ee LOC is 0 by the inventory rule, not a measured size.

## Headline finding

**Pending 617 is not 617 translations.** MIT production Go is already
fully dispositioned: 207 files = 200 ported + 4 generated (pgdb) + 3
excluded, **0 pending** (`stage5.md`, re-verified below). Of the 617
pending rows, 521 already have their `ts_path` present in the tree
(464 are keep-as-is files whose `ts_path` equals `go_path`: already-
TypeScript apps, SQL, docs, config, fixtures, assets; 57 are Go tests
whose `.test.ts` counterpart already exists but whose mapping row was
never promoted). Exactly **96 rows have no TS counterpart at all, and
all 96 are Go test files**. The residual to MIT full parity is
therefore mostly disposition, ee-boundary removal, build/packaging
integration, and verification (feature E2E plus real hosting) — not
code translation. Any estimate that prices 617 files or 156,595 LOC
as translation work overstates the remainder by an order of
magnitude; the LOC figure is also inflated by lockfiles and binary
fixtures, whose inventory LOC is a newline count, not source size
(`inventory.md`).

Status distribution re-measured (tracked rows; `ts-only` 144 port-only
artifacts are outside the tracked population): ported 200 / 30,262
LOC, generated 4 / 7,728, pending 617 / 156,595, excluded 271 /
1,224. These match `inventory.json` `by_status` exactly, which is
the cross-check that the LOC rule below reproduces the inventory.

## 1. Pending 617 classified

Partition is mutually exclusive, applied in the order listed (Go
tests first, then apps, then SQL, then the rest), so rows sum to 617
and LOC to 156,595. LOC is the inventory rule: newline count (+1 for
a final unterminated line), ee never opened. "MIT LOC" excludes
asset-license files (lockfiles, images, fonts, fixtures), which is
the closer proxy for source size.

| Category | Files | LOC (inventory) | MIT files / LOC | Asset files / LOC | Difficulty (draft grades) | Grade (compatibility.md) |
|---|---:|---:|---:|---:|---|---|
| Go test files (`*_test.go`) | 153 | 27,950 | 153 / 27,950 | 0 / 0 | D0 1, D1 112, D2 40 | Mixed P0/P1 (see below) |
| Dashboard MIT (`apps/dashboard`, ee screens excluded) | 127 | 22,319 | 120 / 16,342 | 7 / 5,977 | D0 14, D1 113 | P1 |
| eoas CLI (`apps/eoas`) | 68 | 19,908 | 67 / 10,680 | 1 / 9,228 | D0 7, D1 61 | P1 (publishing API it calls is P0, server-side, already ported) |
| example-app + control-center | 71 | 12,799 | 58 / 3,658 | 13 / 9,141 | D0 21, D1 50 | P2 / P1 (see below) |
| updates-debugger | 1 | 6 | 1 / 6 | 0 / 0 | D0 1 | P2 |
| SQL kept as-is | 55 | 4,918 | 55 / 4,918 | 0 / 0 | D0 55 | P0 (Postgres), excluded-surface (ClickHouse) |
| Go production residual | **0** | **0** | 0 / 0 | 0 / 0 | — | — |
| Docs, config, deployment, assets, fixtures | 142 | 68,695 | 49 / 5,971 | 93 / 62,724 | D0 134, D1 7, D2 1 | P1 (deployment/docs), P2 (fixtures/skills) |
| **Total** | **617** | **156,595** | **503 / 69,525** | **114 / 87,070** | **D0 233, D1 343, D2 41, D3 0** | |

Difficulty grades are the generator's draft grades and are not
comparable to the production population: every `apps/` file is D1 by
construction ("already TypeScript: maintain/integrate"), assets and
SQL are D0, Go tests are D1/D2 by package. There is no D3 in
pending, and the hardest residual work — clean-room stub semantics
at the dashboard ee boundary — carries no grade in `MAPPING.tsv` at
all (ee rows are D0; the generator notes stub interfaces are D4 work
at the MIT call sites). Difficulty distribution of the residual is
therefore: D0 233 (keep-as-is/disposition), D1 343 (maintain/
integrate/test translation), D2 41 (40 tests + `test/load/loadtest.js`),
D3 0, plus ungraded D4 stub work at 34 dashboard import sites.

### 1.1 Go tests: 153 files, 27,950 LOC — the only translation-shaped residual

- 57 files / 8,481 LOC (D1 46, D2 11) already have a `.test.ts`
  counterpart in the tree; only the mapping row is stale. Residual
  work is verification that the counterpart actually covers the Go
  test, then promotion.
- 96 files / 19,469 LOC (D0 1, D1 66, D2 29) have no 1:1 TS
  counterpart: `internal/services` 30 / 6,498, `test/` integration
  21 / 4,657, `internal/repository` 13 / 2,128, `internal/handlers`
  9 / 1,456, `internal/bucket` 6 / 1,251, `internal/expoimport`
  2 / 1,184, `internal/oauth` 3 / 717, `helm` 1 / 482,
  `internal/database` 3 / 445, `internal/providers` 4 / 299,
  `internal/update` 2 / 287, `internal/auditlog` 1 / 43,
  `internal/branch` 1 / 22.
- A missing 1:1 file is not proof of missing coverage: consolidated
  in-tree TS tests exist beyond the mapping (e.g.
  `internal/services/{auth,protocol,services}.test.ts`,
  `internal/repository/{postgres,update_postgres,...}.test.ts`,
  `internal/handlers/handlers.test.ts`, `internal/oauth/oauth.test.ts`),
  and the black-box judge is the designated replacement for non-core
  tests (`compatibility.md` intentional differences; plan §4.3).
  What is missing is the **per-file disposition record**: for each of
  the 96, which judge case or in-tree test replaces it, or a decision
  to translate. Two of the 96 (`internal/database/clickhouse/*_test.go`,
  146 LOC) are already noted "excluded at database batch" in their
  mapping notes but still carry `pending` status — a ledger
  inconsistency to fix in the disposition sweep (§2).
- Grade mapping: core protocol/bucketing/signing/publishing tests are
  P0-scope test translation; dashboard/MCP/OAuth/storage/stateless
  feature tests are P1; the rest are judge-replaced. `token-ledger.md`
  already decided that translating the whole 153-file / 27,950-LOC
  test population (≈8.9M tokens at the pilot's 319 tokens/LOC) is
  outside the stages 4–6 cap and needs its own cap decision. That
  decision is still the open one; §3 prices both scopes.

### 1.2 Dashboard MIT: 127 files, 22,319 LOC (src code 106 files / 15,963 LOC)

Already TypeScript, kept at the same path; the server side already
serves `apps/dashboard/dist` on Node/Bun
(`internal/router/routes_dashboard_assets.ts`, wired in `cmd/api/`)
and the management API handlers are ported. What remains is not the
127 files but their ee entanglement: MIT dashboard code still imports
ee paths at **34 sites in 20 files** (33 static imports + 1 dynamic,
matching `inventory.json` `dashboard_ee_imports` and the frozen
`scripts/porting/ee-import-baseline.tsv`), and the 88 ee dashboard
files are still in the tree. Residual: replace those imports with
community-mode behavior (admin/member permissions context, inactive
ee screens/navigation), remove or stub the ee screens, get the Vite
build into CI and into the deployment image, and run management-API
E2E (apps/branches/channels/rollouts/API keys/signing keys/auth)
through the real UI. P1. The 5,977 asset LOC is almost entirely
`package-lock.json` (5,918).

### 1.3 eoas: 68 files, 19,908 LOC (non-test code 40 / 7,051; its own tests 16 / 3,423)

Already TypeScript; it is the unmodified client for the P0
publishing API and already builds/tests in CI (`test-eoas`) with a
conformance harness (`scripts/conformance/eoas-e2e.mjs`). Residual
is verification and packaging, not code: full command/option/exit-
code surface (P1), publish/republish driven end-to-end against the
TS server (stage-6 gate 3 is still in progress and by construction
covers doctor + rollback only), and release packaging. The 9,228
asset LOC is `package-lock.json`.

### 1.4 example-app (61 / 11,672), control-center (10 / 1,127), updates-debugger (1 / 6)

example-app is a reference client, kept as-is and excluded from
server parity (P2); residual is a disposition record plus keeping it
buildable as a smoke client, and noting its certs/fixtures are never
distributed. Its LOC is mostly `yarn.lock` (8,117). control-center
is listed under the P2 heading in `compatibility.md` but described
there as a "P1 management surface, verified with the dashboard stage
E2E" — treat it as P1 for verification (it already typechecks in
CI), P2 for scope. updates-debugger is an empty placeholder, P2,
excluded unless judge fixtures need it; residual is one disposition
line.

### 1.5 SQL kept as-is: 55 files, 4,918 LOC

Postgres migrations 49 / 1,705 and sqlc query files 2 / 2,836 are P0
and already byte-identical by design; `pending` here is purely a
stale status. ClickHouse migrations 4 / 377 are retained in-tree
with the implementation excluded (Observe surface). Residual:
status disposition only; no SQL text change (DB-unchanged principle).

### 1.6 Docs, config, deployment, assets, fixtures: 142 files, 68,695 LOC (MIT source only 5,971)

Subdivided: test fixtures/load/keys 67 / 53,188 (mostly binary
sample-export bundles; P2 keep-as-is, test keys never distributed),
`.github` 23 / 5,918 (workflows + README images), internal testdata
12 / 5,792 (bsdiff fixtures), deployment 18 / 2,671 (helm 12,
grafana 1, Dockerfile/-dev, compose, prometheus, Makefile), skills/
cursor 8 / 550, root docs/config/misc 14 / 576. The P1 part is the
deployment/documentation surface: Node/Bun Docker image counterpart
(the current `Dockerfile` still builds the Go binary + dashboard,
per `stage6.md`), helm chart counterpart, grafana dashboard,
per-runtime deployment guides, configuration reference, replacement
guide, version/upstream-pin correspondence, and TS-era CI/release
workflows. The rest is disposition (keep, update, or record as
upstream-sync reference). Three `.github/img` screenshots depict ee
features (SSO, token restrictions, Observe); they are MIT-tree
assets, but distribution should review them under the
"not derived from ee code" allowlist rule (`license-inventory.md`).

### 1.7 Go production residual: 0

No pending non-test `.go` file exists. P1 production areas that the
plan (§6 stage 9) originally priced as future implementation — MCP
tools, bsdiff, multi-storage, stateless, Redis cache, expo-import,
key storage, OAuth — were all ported during the stage-5 fan-out,
which covered the whole MIT production population rather than only
P0. Their residual is feature-E2E/live verification (§3, R6), not
implementation. This is the single largest reason the remaining
estimate is far below the plan's stage 8+9 total.

## 2. Excluded 271 verified

| Group | Files | Verdict |
|---|---:|---|
| ee-licensed (path segment `ee`): `ee/` 178 (171 `.go`, 7 other), `apps/dashboard/src/ee/` 88 | 266 | Justified. Every ee-licensed row is excluded, every excluded ee row has an `ee` path segment, no ee row is pending/ported, and no asset-license row is excluded. Basis: `license-inventory.md` boundary rule + `compatibility.md` excluded-from-guarantee list. |
| `go.mod` / `go.sum` (MIT, D0, 526 LOC) | 2 | Justified: replaced by `package.json`/`tsconfig.json` and `package-lock.json`. Completeness of the replacement (root `package.json` is minimal; dashboard/eoas carry their own locks) is deployment-stage work, not a mapping error. |
| `internal/database/clickhouse/{clickhouse,migrations}.go` (MIT, D1+D2, 127 LOC) | 2 | Justified: Observe-only surface, excluded by the stage-5 decision recorded in `stage5.md`; SQL migrations retained. **Inconsistency:** their two test files are still `pending` with an "excluded" note (§1.1) — status should move to `excluded` in the disposition sweep. |
| `test/helpers.go` (MIT, D3, 571 LOC) | 1 | Conditionally justified: Go test harness only, TS tests use in-tree fakes/helpers. The condition is the §1.1 decision — if the 21 `test/` integration tests are judge-replaced, no counterpart is needed; if any are translated, a TS harness equivalent becomes residual work. |

**No MIT file is excluded without a recorded reason.** The only
findings are the two ClickHouse test rows whose status lags their
note, and the conditional nature of `test/helpers.go`. Two limits
of this verification: (1) it is rule-based (path segment → license,
per the inventory generator), because reading ee originals to check
internal license headers would break the clean-room boundary;
third-party material inside `ee/` therefore cannot be confirmed or
refuted here. (2) Exclusion from the parity guarantee does not mean
the files are gone: all 266 ee originals are still in the tree, no
clean-room stub exists at any `ee/*.ts` path yet, and
`check-ee-boundary.mjs --distribution` still fails. Removing/
stubbing them is residual distribution work (R7 below), and the
frozen import baseline (57 rows: 34 dashboard + 23 Go-original
sites) must shrink to zero dashboard sites as R2 lands; the Go sites
disappear with the Go originals whenever the tree stops carrying
them for upstream sync.

## 3. Residual work to MIT full parity: stages and estimate

All figures in this section are **estimates**, anchored as stated.
Person-weeks (pw) assume one experienced TS/Postgres/Expo developer
(the plan's §6 basis); calendar time is not pw divided by parallelism,
because review, hosting access, accounts, and devices are the
bottleneck. Token figures use only the pilot's measured rates
(`token-ledger.md`: test files 319 tokens/LOC; D1 256, D2 248,
D3 142) and only where the work is translation-shaped. Metering
cannot refit these rates: 42 of 52 ledger rows are incomplete and
the metered floor (1,078,977) is a subset, so no refit is claimed.

| # | Workstream (order) | Scope anchor | Difficulty | Estimate |
|---|---|---|---|---|
| R1 | Ledger disposition sweep | Re-status all 617 pending rows with reasons: promote 57 tests + 55 SQL + keep-as-is apps/fixtures after their category checks, fix 2 ClickHouse test rows, record P2 dispositions. Makes every later claim auditable. | D0/D1 | 0.5–1.0 pw |
| R2 | Dashboard MIT completion | 34 ee import sites in 20 MIT files → community semantics/stubs; 88 ee screens removed/stubbed; Vite build in CI + image; management-API E2E through UI; control-center verified alongside. | D1 + ungraded D4 stub semantics | 1.5–3.0 pw |
| R3 | eoas + auxiliary apps verification | Full CLI command/option/exit-code check; publish/republish E2E vs TS server (closes stage-6 gate 3 coverage gap); packaging. example-app/updates-debugger disposition. | D1/D0 | 0.5–1.5 pw |
| R4 | Test parity disposition (recommended scope) | Per-file map for 96 missing tests → judge case / in-tree test / translate; translate only P0-core gaps the audit finds; `test/` integration covered as judge cases. | D1/D2 | 1.0–2.0 pw |
| R5 | Deployment assets + documentation | Docker Node/Bun image, helm counterpart, grafana, runtime guides/templates → supported, config reference, replacement guide, version correspondence, CI/release workflows, README/skills refresh. | D0/D1 | 1.5–3.0 pw |
| R6 | P1 feature verification on real hosting (incremental beyond core release gates) | Live S3/GCS/Azure + presign/CDN, Redis Sentinel/TLS, MCP OAuth E2E, bsdiff generation/serving E2E, stateless + secret-manager key storage, expo-import E2E. Code exists; evidence does not. | D2/D3 verification | 1.0–2.0 pw incremental (2–4 pw including the shared core release gates) |
| R7 | Distribution boundary | Remove/stub 266 ee originals, `--distribution` green, license notices in artifacts, ee-screenshot asset review. Excludes legal-review waiting time. | D0/D4 | 0.5–1.0 pw |

**Total estimate: 6.5–13.5 pw incremental beyond core-parity (code)**,
or roughly 7.5–15.5 pw if the shared real-hosting verification is
counted in full here rather than under core release. For scale, the
plan priced stage 8 (dashboard/deployment/docs) at 3–5 pw and stage
9 (P1 completion) at 9.5–18 pw, i.e. 12.5–23 pw for this territory;
the residual is lower mainly because stage 5 ported all P1
production code early (§1.7) and the dashboard/eoas were already
TypeScript. It is not near zero because verification, hosting
evidence, and the ee boundary were not part of that early porting.

Token estimate (translation-shaped subset only): if the R4 audit
instead decided to translate **all** 96 missing Go tests, that is
19,469 LOC × 319 ≈ **6.2M implementer tokens**, ≈9.3M all-in at the
ledger's ×1.5 review/fix multiplier — outside the stages 4–6 cap,
requiring the separate cap decision `token-ledger.md` already
flagged. Under the recommended scope, the translatable remainder is
bounded above by the `test/` integration set (21 files / 4,657 LOC
≈ 1.5M implementer tokens) and likely well below it once judge
coverage is mapped; the exact figure is an output of R4, not an
input. Dashboard stub work and deployment assets are not priced in
tokens/LOC: the pilot rates measure Go→TS translation, and applying
them to already-TS UI surgery or YAML would fabricate precision.

Sequencing notes: R1 first (it converts "617 pending" into an honest
residual list and is a precondition for declaring anything). R2 and
R7 are coupled (dashboard ee removal is most of the distribution
gate). R6 depends on accounts/devices/hosting decisions outside
this sizing and overlaps the stage-6 release gates; a runtime whose
release gates stay open remains experimental and blocks a general
MIT-full-parity claim for that runtime (`stage6.md` declaration
rule). Nothing here requires a database schema, migration, or SQL
change.

## 4. Core-parity declaration vs MIT full parity

Core parity is P0 in full plus full-runtime conformance
(`compatibility.md`, `stage6.md`); MIT full parity is the whole MIT
scope at its stated verification strength (P0 + P1, P2 dispositioned,
ee excluded with fail-closed fallbacks). MIT full parity is a strict
superset: it cannot be declared for a runtime before that runtime's
core release gates close.

| Dimension | Core parity (stage-6 declaration) | MIT full parity (additional) |
|---|---|---|
| Guarantee scope | P0: update protocol, rollout/bucketing, signing, eoas publishing API, DB schema/SQL unchanged, config keys/defaults | + P1: dashboard MIT + management API, eoas CLI surface, MCP MIT tools + OAuth, multi-storage, stateless, Redis, key storage variants, expo-import, bsdiff, jobs/cron, observability contract, deployment assets + docs; P2 apps dispositioned |
| Production code | 200 ported + 4 generated + 3 excluded, 0 pending (already true; includes P1 code ported early) | Same code; no additional production translation |
| Dashboard | Not required; minimal operations without dashboard (gate 15, still in progress: emergency block + cleanup/retention unevidenced) | MIT screens usable end-to-end, ee screens removed/stubbed, 34 ee imports gone, build in CI/image, UI E2E |
| eoas | Unmodified CLI publish path against TS server (gate 3, in progress, partial coverage) | All commands/options/exit codes verified, publish/republish driven, packaged release |
| MCP / bsdiff / storage / stateless / Redis / expo-import | Code ported; conformance subset | Feature E2E each, incl. live cloud data planes and Redis Sentinel/TLS (gate 7 hosting-wait today) |
| Tests | Judge green/red on mutation + ported core tests | All 153 Go test rows dispositioned per file (translated, judge-replaced, or excluded with reason); 57 stale rows promoted, 96 mapped |
| Runtime claim | Code vs release declared separately; experimental runtime blocks general-support claim | Same rule, extended to P1 features per runtime; no permanent reduced tier |
| Deployment / docs | Templates + procedure (`stage6-hosting.md`); no deployment claimed | Docker/helm/grafana/guides/version policy such that a new operator deploys from docs alone and passes conformance smoke |
| Distribution | ee originals still in tree; explicitly not distributable | ee originals removed/stubbed, `--distribution` green, notices shipped, legal review of fallbacks done |
| DB | Schema/migrations/SQL unchanged, mixed Go↔TS operation, no-restore return (gate 4 in progress) | Identical — no further DB work |
| ee surface | Excluded, fail-closed fallbacks, intentional divergences recorded | Identical exclusion; dashboard ee UI also gone/inactive |

## Appendix: reproduction

Run from the repository root at the measured base. The script never
opens an ee file (license check precedes any read).

```sh
python3 - <<'PY'
import collections, csv, os

rows = list(csv.DictReader(open("MAPPING.tsv"), delimiter="\t"))

def loc(r):
    # Inventory rule (scripts/porting/generate-inventory.mjs): newline count,
    # +1 for a final unterminated line; ee files are never opened (LOC 0).
    if r["license"] == "ee" or not r["go_path"]:
        return 0
    b = open(r["go_path"], "rb").read()
    return b.count(b"\n") + (1 if b and not b.endswith(b"\n") else 0)

for r in rows:
    r["_loc"] = loc(r)

tracked = [r for r in rows if r["go_path"]]
print("tracked status", {s: (len(v), sum(r["_loc"] for r in v)) for s, v in
      sorted({s: [r for r in tracked if r["status"] == s]
              for s in {r["status"] for r in tracked}}.items())})
print("ts-only", sum(r["status"] == "ts-only" for r in rows))

def cat(r):
    p = r["go_path"]
    if p.endswith("_test.go"):
        return "go-tests"
    if p.startswith("apps/dashboard/"):
        return "dashboard-mit"
    if p.startswith("apps/eoas/"):
        return "eoas"
    if p.startswith(("apps/example-app/", "apps/control-center/")):
        return "example-control"
    if p.startswith("apps/updates-debugger/"):
        return "updates-debugger"
    if p.endswith(".sql"):
        return "sql-keep"
    if p.endswith(".go"):
        return "go-residual"
    return "docs-config-assets-fixtures"

pend = [r for r in rows if r["status"] == "pending"]
for name in ["go-tests", "dashboard-mit", "eoas", "example-control",
             "updates-debugger", "sql-keep", "go-residual",
             "docs-config-assets-fixtures"]:
    sub = [r for r in pend if cat(r) == name]
    print(name, len(sub), sum(r["_loc"] for r in sub),
          "mit", sum(r["license"] == "mit" for r in sub),
          sum(r["_loc"] for r in sub if r["license"] == "mit"),
          "asset", sum(r["license"] == "asset" for r in sub),
          sum(r["_loc"] for r in sub if r["license"] == "asset"),
          dict(sorted(collections.Counter(r["difficulty"] for r in sub).items())))

tests = [r for r in pend if cat(r) == "go-tests"]
for name, sub in [("tests-ts-exists", [r for r in tests if os.path.exists(r["ts_path"])]),
                  ("tests-ts-missing", [r for r in tests if not os.path.exists(r["ts_path"])])]:
    print(name, len(sub), sum(r["_loc"] for r in sub),
          dict(sorted(collections.Counter(r["difficulty"] for r in sub).items())))
print("pending-ts-path-exists", sum(os.path.exists(r["ts_path"]) for r in pend),
      "pending-ts-eq-go", sum(r["ts_path"] == r["go_path"] for r in pend))

ex = [r for r in rows if r["status"] == "excluded"]
print("excluded", len(ex), collections.Counter(r["license"] for r in ex),
      "ee-segment-all", all("ee" in r["go_path"].split("/") for r in ex
                            if r["license"] == "ee"),
      "ee-not-excluded", sum(r["license"] == "ee" and r["status"] != "excluded"
                             for r in rows))
for r in ex:
    if r["license"] != "ee":
        print("excluded-mit", r["go_path"], r["_loc"], r["difficulty"], r["notes"])
PY
# Dashboard MIT -> ee import sites (33 static + 1 dynamic = 34):
grep -rn --include='*.ts' --include='*.tsx' \
  -E "from ['\"][^'\"]*(/ee/|@/ee)|import\(['\"]@/ee" \
  apps/dashboard/src --exclude-dir=ee | wc -l
```

Expected headline output: pending 617 / 156,595; go-tests 153 /
27,950 (57 with TS counterpart, 96 without); dashboard-mit 127 /
22,319; eoas 68 / 19,908; example-control 71 / 12,799;
updates-debugger 1 / 6; sql-keep 55 / 4,918; go-residual 0;
docs-config-assets-fixtures 142 / 68,695; excluded 271 = ee 266 +
mit 5. Cross-check `by_status` in `docs/porting/inventory.json`.
