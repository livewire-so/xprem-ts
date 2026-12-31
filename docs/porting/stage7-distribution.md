# Stage 7 shard C: distribution artifact readiness

Verified 2027-01-01 on branch `stage7/coordinator` (base `dab9d1f`).
Scope: inventory and local verification only. Nothing was published,
pushed, or deployed; no cloud resource was created; the database was
not touched; ee originals were not read, deleted, or modified (file
counts and paths only, via `git ls-files` and `MAPPING.tsv`).

## Verdict

No artifact in this tree is distributable yet. The release workflow's
own gate says so and is correct:

```
$ node scripts/porting/check-ee-boundary.mjs --distribution
ee boundary check FAILED (1):
  distribution gate: 266 ee original files remain in the tree;
  replace with clean-room stubs before distributing   (exit 1)

$ node scripts/porting/check-ee-boundary.mjs
ee boundary check passed (1679 tracked files scanned;
  266 ee originals remain in tree, distribution gated)   (exit 0)
```

(Tracked-file count drifts as sibling shards add files; the ee count
is stable at 266.) Everything below is readiness evidence for the
day the gate passes, plus the gaps that must close before then.

## Inventory of existing distribution assets

| Asset | State |
| --- | --- |
| `Dockerfile` | Upstream Go image: dashboard-builder (node:24-alpine, `npm ci` + `npm run build`), golang:1.26-alpine builder (`go build ./cmd/api`, `VERSION` ldflags stamp), alpine runtime, uid/gid 100:101, `EXPOSE 3000`. Copies `ee/` into the builder. **Not a TypeScript image.** |
| `Dockerfile-dev` + `docker-compose.yml` | Go dev loop (reflex, `go run cmd/api/main.go`), postgres, clickhouse, prometheus. Also copies `ee/` and `test/`. Dev only. |
| Root `package.json` | `name: xprem-ts`, `private: true`, **no `version`**, no `files`/`main`/`bin`. Scripts: `typecheck`, `test:gostd`, `test:entry`. Deps: `pg` only; devDeps typescript 5.9.3, @types/node, @types/pg. Not an npm package as-is. |
| `apps/eoas/package.json` | `eoas@2.3.0`, `files: [/bin, /dist, /THIRD_PARTY_NOTICES]`, bin `eoas`, build `tsc`, engines node >=18. Publishable shape (upstream). |
| `apps/control-center/package.json` | `@xprem/control-center@0.1.0`, `files: [src, README.md]`, ships TypeScript sources (`main: src/index.ts`), peerDeps expo-constants/expo-updates/react/react-native. Publishable shape (upstream). |
| `apps/dashboard/package.json` | `dashboard@0.0.0`, `private: true`. Built into the image, never published. |
| `helm/` | Chart `xprem` version 1.0.0 / appVersion 1.0.0, `values.yaml` (~24 KB, image `ghcr.io/mercuretechnologies/xprem:latest`), templates deployment/hpa/ingress/secret/service/serviceaccount + test-connection. Probes: liveness `/hc`, readiness `/ready`, containerPort 3000. |
| `platform/` templates | `workers/wrangler.toml.example`, `vercel/vercel.json.example`, `supabase-edge/config.toml.example` + `deno.json` (pinned `jsr:@db/postgres@0.19.5`), `node/README-deploy.md`, `postgres/README-deploy.md`, `platform/README.md` wiring table. Example-only files; no live config committed. |
| `.github/workflows/release.yml` | Tag `v*` triggered. Jobs: `porting-boundary` (`--distribution` gate) -> `docker` (buildx amd64+arm64, GHCR `xprem` + deprecated `expo-open-ota`, `VERSION` build-arg) -> `helm` (package + push OCI charts, both names) -> `sign` (cosign keyless, verify) and `npm` (matrix eoas build=true, control-center build=false; `npm pack --dry-run`, version from tag, provenance, prerelease tag routing) -> `github-release`. Least-privilege permissions per job; tag name passed via env, not interpolated. |
| `scripts/porting/check-ee-boundary.mjs` | Plain mode: no new ee imports outside the frozen baseline (57 sites: 34 dashboard TS/TSX + 23 Go), mapping/license consistency, stub markers, forbidden service name in porting artifacts. `--distribution`: fails while any ee original remains. `--artifact <dir>`: path segment, key/cert fixture, and content scan (`ee/...` strings, "Enterprise Edition License"), plus license-notice presence. |

## 1. Docker image

**Docker is not available in this environment** (`docker: command
not found`; also no `go`, `helm`, or `deno` binaries). The image was
therefore not built and its size is unmeasured. Manual reproduction
of each build stage instead:

- Dashboard stage (reproduced exactly, in a scratch copy):
  `npm ci` (365 packages) + `npm run build` (`tsc -b && vite build`)
  succeeds; `dist/` is 1.7 MB (largest chunk `index-*.js`
  1,012 kB / gzip 303 kB). This stage bundles ee dashboard code:
  34 frozen baseline import sites in MIT dashboard code point into
  `apps/dashboard/src/ee/` (88 ee files). Note the artifact scan
  does **not** catch this: minified `dist/` contains no `ee/...`
  path strings, so `--artifact` on `dist/` passes content checks.
  The `--distribution` tree gate is the only thing standing between
  this bundle and a published image; bundle scanning is not a
  substitute.
- Go builder stage: not reproducible here (no Go toolchain) and not
  the target artifact. It copies `ee/` wholesale, so even a
  successful build produces an image containing compiled ee code.
- TypeScript server bundle (the future image payload), via
  `bun build` as a bundling check only: `cmd/api/main.ts`
  (node target) 1.98 MB / 302 modules, `cmd/api/bun.ts` 1.98 MB,
  `cmd/api/vercel.ts` 1.94 MB, `cmd/api/workers.ts` 1.93 MB
  (node target; browser target fails on `pg` requiring `tls`,
  which is exactly why the Workers template mandates
  `nodejs_compat`). `cmd/api/supabase-edge.ts` does not bundle
  outside Deno (`jsr:@db/postgres@0.19.5` unresolvable by bun) —
  expected, recorded, not a defect. The node bundle contains zero
  `ee/` strings and passes `--artifact` when given a MIT-only
  license file (see the LICENSE.md false positive below).
- Boot smoke (no image; entry point directly): `node cmd/api/main.ts`
  with `PORT`/`BIND_TO_ADDRESS`/`JWT_SECRET` and an unreachable
  `DB_URL` binds and answers `GET /hc` -> 200 during the boot
  phase, then exits on database initialization failure. With no app
  config at all it exits with the stateless-mode config error after
  bucket migrations. A full `/ready` 200 smoke needs a real
  Postgres and app config; not done here (DB untouched by design).

Gaps for a TypeScript image (none closed in this shard):

1. No `Dockerfile` for the TS server exists yet.
   `platform/node/README-deploy.md` already records this ("the TS
   image is a separate artifact gated on the composition root and
   eoas E2E"). The Go `Dockerfile` must not be repurposed by
   accident: it would ship ee code the day the gate is bypassed.
2. Version stamping is unwired: `internal/version` defaults to
   `"development"` and `initVersion` is only called when
   `deps.version` is passed; no entry point (`main.ts`, `bun.ts`,
   `workers.ts`, `vercel.ts`, `supabase-edge.ts`) passes it. Every
   cache key embeds the version (see the Go Dockerfile comment), so
   a TS image released as-is reports `development` forever and cache
   keys never rotate. The release build must inject the tag (build
   arg -> env or bundle-time define -> `deps.version`) before first
   release.
3. Dashboard `dist/` serving path in the TS server and its place in
   the image layout are unverified end-to-end (no image to test).

## 2. npm packages

`npm pack --dry-run` results (no publish; eoas/control-center builds
done in scratch copies so the tree stays clean):

| Package | Result |
| --- | --- |
| root `xprem-ts` | Fails: `npm error Invalid package, must have name and version` (private, no version). Correctly unpublishable today; if a server npm package is ever wanted it needs name/version/files/engines designed first — not a drive-by edit. |
| `eoas@2.3.0` (unbuilt tree) | 7 files, 2.7 kB packed / 5.5 kB unpacked — **broken**: `dist/` absent, so the tarball has bin shims pointing at nothing. The release workflow builds first, so CI would not ship this; a manual `npm publish` from a clean checkout would. |
| `eoas@2.3.0` (after `npm ci` + `npm run build`) | Build succeeds; 79 files, 71.9 kB packed / 291.9 kB unpacked; zero ee files. This matches what the release `npm` job would publish. |
| `@xprem/control-center@0.1.0` | 9 files, 13.5 kB packed / 39.9 kB unpacked (`README.md`, `package.json`, 7 `src/` files); zero ee files. Ships TS sources by design. `npm run typecheck` passes only with peer dependencies installed (466 packages, tsc 6.0.3); with `--legacy-peer-deps` it fails on missing `react-native`/`expo-*` types. The release job's plain `npm install` gets peers, so CI is fine, but the typecheck is not self-contained. No lockfile: installs are not reproducible. |

Root typecheck (`tsc --noEmit`, typescript 5.9.3) passes over the
whole `tsconfig.json` include set (mirrored packages + `platform/**`
+ `cmd/api/**`). Entry tests: `node --test cmd/api/*.test.ts`,
13 pass / 0 fail.

## 3. Runtime templates

Syntax and consistency checks only; no hosted deploy, no resource
creation, no billing surface touched.

- `platform/workers/wrangler.toml.example`: parses as TOML.
  `main = ../../cmd/api/workers.ts` resolves to a real entry point;
  `compatibility_flags = ["nodejs_compat"]` (required, documented
  in-file; matches the pg/`tls` bundling evidence above);
  Hyperdrive binding placeholder, query cache must be disabled
  (documented); cron trigger `* * * * *`; secrets via
  `wrangler secret put`, none in file. Consistent with
  `platform/README.md` (local cache only, S3-compatible storage,
  no R2 binding read).
- `platform/vercel/vercel.json.example`: parses as JSON. Cron
  `/api/cron` every minute, function `api/index.ts` nodejs24.x
  maxDuration 60, rewrite all to `/api/index`. Caveat: the template
  assumes a deployment-root layout (`api/index.ts`) that does not
  exist in this repo — `cmd/api/vercel.ts` must be re-exported from
  `api/index.ts` in the deployment repo. `CRON_SECRET` required,
  fail-closed (matches entry tests). Env in project settings, none
  committed.
- `platform/supabase-edge/config.toml.example` + `deno.json`:
  parse as TOML/JSON. `verify_jwt = false` with rationale,
  entrypoint `../../cmd/api/supabase-edge.ts` exists, deno-postgres
  pinned. Periodic jobs explicitly **not** wired on this runtime
  (enqueue works, execution does not) — documented in-file and in
  the wiring table; a deployment must not assume cron.
- `platform/node/README-deploy.md`, `platform/postgres/README-deploy.md`:
  consistent with the wiring table (direct pool, single migration
  job D-5, Redis required for multi-replica auth surfaces D-18,
  `/hc` + `/ready` 503/`Retry-After: 15` boot contract, `/metrics`
  perimeter restriction). The boot contract was observed live in
  the smoke above (`/hc` 200 pre-composition).
- `helm/`: `Chart.yaml`/`values.yaml` parse as YAML; all workflow
  YAML parses. Probes and port match the server contract.
  Inconsistencies to fix before release: chart `description` still
  says "open-source Go implementation"; `values.yaml` image points
  at `ghcr.io/mercuretechnologies/xprem` while `release.yml` pushes
  to `ghcr.io/<repository_owner>/xprem` — for this fork those
  differ, so a chart install would pull the upstream Go image, not
  the TS image. `helm template`/`helm lint` not run (no helm
  binary); `helm/helm_template_test.go` exists but needs Go.

## 4. Versioning

Current state and the pin correspondence are in
`docs/porting/version-compatibility.md`. Headlines: the only
versioned artifacts today are eoas 2.3.0 (matches the pin), control-
center 0.1.0, and helm 1.0.0/1.0.0; the server itself has no
version anywhere (root package private/versionless,
`internal/version` = `development`, no git tags in this clone).
`release.yml` derives every artifact version from one `v*` tag,
including overwriting the eoas and control-center npm versions —
so the first server tag must not silently downgrade eoas below
2.3.0. Recommendation and release procedure draft are in the
compatibility document.

## 5. ee distribution gate and stub-replacement plan

Gate results: plain check passes; `--distribution` fails with the
single expected failure (266 ee originals). `--artifact` on the TS
server bundle passes with a MIT-only license file and fails with
the repo-root `LICENSE.md`, because that file's dual-licensing
preamble contains the literal text `ee/` paths and the
"Enterprise Edition License" name. That is a false positive with a
real consequence: the artifact that ships must carry a rewritten
MIT-only license notice (the dual-license preamble describes a
tree that no longer contains ee code), or the scan needs a narrow
allowlist for the license file itself. Rewriting the notice is the
correct fix; it is also a legal-review item, not an engineering
drive-by.

Remaining ee originals: 266 files, all `excluded/ee` in
`MAPPING.tsv`, zero stubs yet. By area (paths only): dashboard
`apps/dashboard/src/ee/` 88; `ee/observe` 68; `ee/symbolication`
18; `ee/rbac` 14; `ee/mcptools` 13; `ee/apikeyrestrictions` 12;
`ee/audit` 12; `ee/identity` 11; `ee/licensing` 10; `ee/sso` 8;
`ee/geoip` 6; `ee/branchprotection` 3; `ee/telemetry` 1;
`ee/LICENSE` + `ee/README.md` 2. Extensions: 171 `.go`, 48 `.tsx`,
38 `.ts`, 5 `.json`, 2 `.md`, 1 `.css`, 1 license.

Import pressure: MIT code references ee at 57 frozen baseline sites
(34 dashboard, 23 Go in `internal/router`). The TypeScript server
already imports no ee paths (plain boundary check passes), so the
server-side work is deletion plus fallback verification, while the
dashboard still actively bundles ee screens.

Proposed replacement order (plan only; nothing deleted or modified
in this shard):

1. **Dashboard ee screens first** (88 files, 34 import sites).
   Replace with inactive clean-room stubs at the same import
   points (permissions provider, AuditLog/License/Roles/Sso/Observe
   pages, badges/banners) so the baseline shrinks to zero and the
   dashboard bundle stops containing ee code. This is the only
   place ee code reaches a built artifact today, so it is the
   highest-risk item. Each stub carries the `clean-room stub`
   marker; `MAPPING.tsv` rows move `excluded` -> `stub` with
   `ts_path` set, which the boundary check enforces.
2. **No-op fallback packages**: `ee/telemetry`, `ee/audit`,
   `ee/identity`, `ee/observe`, `ee/licensing` (102 files).
   Community behavior is already specified (no reporting, no audit
   writes, ack-and-drop ingest, community-mode license status).
   Delete originals once the MIT-side fallbacks are verified
   against `compatibility.md`; stubs only where an interface point
   must remain.
3. **Fail-closed packages**: `ee/rbac`, `ee/sso`,
   `ee/apikeyrestrictions`, `ee/geoip`, `ee/branchprotection`,
   `ee/mcptools`, `ee/symbolication` (74 files). These deny rather
   than degrade, so each needs its denial path tested before the
   original is removed; order within the group by blast radius
   (rbac/sso last, they gate sign-in and authorization).
4. **Go originals and baseline cleanup**: the 23 Go ee import
   sites disappear with the unported Go tree; shrink
   `ee-import-baseline.tsv` to empty and keep the
   `--baseline-ref` shrink-only check in CI.
5. **`ee/LICENSE` / `ee/README.md` last**, together with the
   root `LICENSE.md` rewrite to a MIT-only notice. Until this
   step the tree still declares dual licensing, which is accurate.
6. Flip the gate: `--distribution` passes only when the count
   reaches zero; run `--artifact` over every produced artifact
   (image filesystem export, dashboard `dist/`, npm tarballs,
   helm chart) in the release workflow, not just the tree check.

Legal-review points before any public distribution (engineering
inventory, not legal advice; `license-inventory.md` already flags
separate legal review):

- The ee license's substitution clause: community fallbacks that
  deny or no-op ee features must be reviewed as non-substituting;
  free-production-use permission for some ee features does not
  extend to a build that substitutes for license-key features.
- Clean-room provenance: stub authors must not have read ee
  source; provenance records per stub, and the dashboard stubs in
  step 1 are the first real test of that process.
- License notices in artifacts: MIT notice rewrite (above),
  `internal/bsdiff/LICENSE` and other third-party notices,
  `apps/eoas/THIRD_PARTY_NOTICES`, npm dependency license
  inventory (stage-8 deliverable per `license-inventory.md`),
  dashboard font/asset licenses.
- Names and namespaces: publishing `eoas` and
  `@xprem/control-center` to npm, and `xprem`/`expo-open-ota`
  images/charts to GHCR under a different owner than
  `mercuretechnologies`, needs trademark/namespace review; the
  deprecated-name copies in `release.yml` assume upstream
  ownership continuity that a fork does not have.
- Test fixtures: `test/keys/` private keys and example-app certs
  are already blocked by `--artifact`; confirm they are absent
  from the final image and chart.

## What remains before publish

1. ee stub replacement per the plan above until `--distribution`
   passes (266 -> 0), including dashboard bundle decontamination.
2. Legal review: substitution clause, clean-room provenance,
   license-notice rewrite, npm/GHCR namespace and trademark.
3. A TypeScript `Dockerfile` (node or bun runtime, dashboard
   `dist/`, non-root, `/hc`+`/ready` contract) with the release
   version actually injected into `initVersion`; image build and
   size verified on a machine with Docker; multi-arch buildx run.
4. Helm chart fixes: description, image repository owner,
   `helm lint`/`helm template` verification, appVersion wiring.
5. Version policy adopted (see `version-compatibility.md`),
   especially decoupling eoas semver from the server tag.
6. Release workflow dry run on a prerelease tag in a fork-owned
   namespace, including `--artifact` scans of produced artifacts
   and cosign verification; npm provenance identity confirmed.
7. Hosted-runtime conformance gates from stage 6 (Hyperdrive,
   poolers, Supabase scheduler gap) before claiming Workers/
   Vercel/Supabase support in release notes.
