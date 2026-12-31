# Stage 9 shard B: MIT sidebar cleanup + dashboard/control-center ledger gate

Base `5404ccf`, measured 2027-01-01 in worktree `stage9/b-sidebar`.
Scope: `apps/dashboard/**` pending 127 + `apps/control-center/**`
pending 10 = 137 rows (stage-8 rules 6 and 8). Dispositions are in
`stage9-ledger-dashboard.tsv` (`go_path, new_status, notes_append,
divergence`) for the coordinator to apply to `MAPPING.tsv`; this
shard does not modify `MAPPING.tsv`. No database change.

## 1. Sidebar cleanup (this shard's code change)

`apps/dashboard/src/components/app-sidebar.tsx` (552 -> 419 lines):

- Removed the Observe expandable group, Server > License, and
  Access & Security > Roles / SSO / Audit log menu entries.
- Removed the footer `EnterpriseBadge`, the per-entry
  `EnterpriseNavBadge`, the `license` react-query and
  `showEnterpriseNavBadges`.
- Removed now-unused `ObserveNav` / `EnterpriseNavBadge`
  components, the three `@/ee/...` imports, six lucide icons, and
  the `badge`/`title` props of `SubNavLink` (Observe-only).
- `serverPaths` is now `['/settings', '/mcp', '/account']`;
  `accessSecurityPaths` is gone. Access & Security had only Users
  left, so it collapsed to a single top-level Users `NavLink`
  (pending-approval badge and control-plane/admin gating kept).
- Kept MIT entries: Updates, Channels, Branches, App info,
  API tokens, Settings, MCP, My account, Users.
- Routes and stub pages are untouched (out of scope by decision);
  `api.getLicense()` stays because `BranchesTable` still uses it.
- Out of scope but adjacent: `CommandPalette.tsx` still lists
  Observe destinations from the stub navigation module. Removing
  those entries is a follow-up decision, not done here.

Verification: `npm ci && npm run build` (`tsc -b && vite build`)
passes; `npx eslint src/components/app-sidebar.tsx` is clean
(whole-app lint has 51 pre-existing problems and is not a CI gate
for the dashboard); artifact scan below passes.

## 2. Gate measurement (stage-8 section 3, rules 6 and 8)

### (a) MIT -> ee imports: stub boundary confirmed, not zero

- All 88 files under `apps/dashboard/src/ee/` are clean-room
  stubs (marker grep 88/88; their `MAPPING.tsv` status is already
  `stub`, 88 rows). No ee originals remain in the tree.
- After this shard, 31 import sites in 19 MIT files still import
  `@/ee/...` paths (was 34 sites / 20 files in
  `mit-parity-residual.md`; the sidebar's 3 sites are gone). Every
  site resolves to a stub: `node scripts/porting/check-ee-boundary.mjs`
  passes ("0 ee originals remain in tree"), and it fails on any
  ee import that does not resolve to a stub.
- Judgment: gate (a) is met in its "stub boundary confirmed"
  form. Literal zero imports would require deleting the community
  semantics wiring (permissions provider, explainer dialogs, stub
  routes) that stage 8 deliberately kept; that is a product
  decision, not ledger debt. The 19 importing files carry a
  `divergence` note saying so.

### (b) Vite build in CI + deployment image: met

- `.github/workflows/push.yml` `dashboard-build`: `npm ci`,
  `npm run build`, then
  `check-ee-boundary.mjs --artifact apps/dashboard/dist` and a
  stub-marker grep over the bundle.
- `Dockerfile` has a `dashboard-builder` stage and copies
  `apps/dashboard/dist` into the runtime image;
  `.github/workflows/docker.yml` builds the image (no push),
  asserts `dist/index.html` exists, no `ee` directory anywhere in
  the image, and runs the artifact scan over the extracted `/app`.
- Reproduced locally 2027-01-01: dashboard build passes (1,846
  modules), `--artifact apps/dashboard/dist` passes, stub marker
  present in the bundle. The Docker image itself was not rebuilt
  locally; CI definition + local bundle scan are the evidence.

### (c) Management-API E2E through the real UI: not met as written

- No browser E2E exists in the tree (no Playwright or equivalent;
  dashboard has no test script). Running one needs a hosted
  server + database + browser harness that does not exist yet;
  that is external infrastructure, not a file translation owed.
- Substitute evidence run locally: management handler tests
  `node --test internal/handlers/dashboard/*.test.ts
  internal/dashboard/*.test.ts` = 33/33 pass, covering the API
  surface the MIT screens call (apps, users, settings, tokens,
  auth, rollouts). These also run in `judge.yml`.
- Judgment: promotion does not wait for (c). Per stage-8 section 1,
  `ported` for keep-as-is files means "verified present at the
  same path, no translation owed" -- true for all 137 rows today,
  and they already ship in the image. Leaving them `pending`
  would falsely imply translation debt. The residual (no real-UI
  E2E) is recorded here and in every dashboard row's notes; if a
  UI E2E harness lands later it is a verification upgrade, not a
  ledger state change. The coordinator may reject this judgment
  and keep the 127 pending on gate (c) alone -- that is the only
  open alternative, and it should be an explicit decision.

### control-center (rule 8)

- `npm run typecheck` passes; `npm pack --dry-run` lists 9 files
  (README, package.json, 7 `src/` files; `tsconfig.json` is a
  repo file, excluded from the tarball by `files` design).
- `push.yml` already has a `typecheck-control-center` job doing
  exactly typecheck + pack dry-run. ee imports: 0. No runtime
  verification against a real Expo app was done (needs a device /
  Expo build; external), same residual class as gate (c).

## 3. Disposition

All 137 rows -> `ported` (keep-as-is), 0 `excluded`, 0 `pending`
kept:

| Rows | Count | Basis |
|---|---:|---|
| `apps/dashboard/**` | 127 | gates (a) stub-boundary + (b) met; (c) substitute + residual noted |
| `apps/control-center/**` | 10 | typecheck + pack + CI job; ee imports 0 |

20 rows carry a `divergence`: `app-sidebar.tsx` (ee nav removed,
routes/stubs retained) and the 19 MIT files importing ee stubs.
Every row's `notes_append` states the gate evidence so `ported`
is not misread as a Go -> TS translation.

Coordinator application: set `status=new_status`, append
`notes_append` to `notes` with `; `, set `divergence` where
non-empty, regenerate inventory, re-run `check-ee-boundary.mjs`.
Expected after application: pending 395 -> 258, ported 358 -> 495.
