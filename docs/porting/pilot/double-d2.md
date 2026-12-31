# Double translation diff: D2 shard (router.go, localCache.go)

Stage-3 pilot, 2026-12-31. Rulebook side: Codex `gpt-6.2-sol` medium,
strictly by `PORTING.md`, output under `scripts/porting/pilot/src/`.
Idiomatic side: Muse (opposite model family), written from the Go
originals only, before the rulebook versions existed, output under
`scripts/porting/pilot/idiomatic/`. Judge assertions for the idiomatic
side: `scripts/porting/pilot/test/idiomatic_double.test.ts` (5 pass,
2 skipped known divergences C-1/R-1). Costs are separated in
`ledger-d2.tsv`.

Classification: **rulebook correct** (rulebook side right, idiomatic
diverges) / **rulebook missing** (PORTING.md does not cover it; both
sides improvised) / **rulebook wrong** (PORTING.md statement is
incorrect or misleading) / **style-only**.

## internal/cache/localCache.go

| ID | Diff | Class |
|---|---|---|
| C-1 | Namespace collapse: Go keeps `items` and `setItems`/`setExpirations` as independent namespaces — one key can hold a value and a set at once; `Delete`/`Clear` touch values only. Rulebook side keeps three maps. Idiomatic single-Map discriminated union makes `sadd` evict a value and vice versa. Observable divergence, idiomatic wrong. | rulebook correct (§1 1:1 shape) |
| C-2 | Sweep: rulebook side ports `maybeSweepLocked` (write-path only, 1-minute interval, `lastSweep` from construction, no-TTL entries kept). Idiomatic lazy expiry only — expired entries for never-reread keys accumulate for process life, exactly the leak the Go sweep exists to prevent. Memory-observable, not value-observable. | rulebook correct (§6/§1) |
| C-3 | Expiry boundary comparisons differ per method in Go (`Get`/`Sadd`/`Scard`/sweep: expired iff `now > exp`; `TryLock`/`Incr`: live iff `now < exp`, so equality is claimable/restart). Both sides preserved each comparison exactly. | rulebook correct; idiomatic also correct — boundary density is the risk, not the rule |
| C-4 | Key prefix: Go reads `CACHE_KEY_PREFIX` via `config.GetEnv` on every `withPrefix` call, so a runtime env change re-scopes keys. Rulebook side: per-call prefix getter. Idiomatic: fixed at construction. | rulebook correct (§14 preserve which read is which) |
| C-5 | TTL type: Go `*int` seconds → rulebook `bigint \| null` with int64-wrapping duration multiplication; idiomatic `number \| null`. Rulebook is faithful (incl. overflow wrap) but every caller must pass `60n`; PORTING §2 says Go `int` is 64-bit → `bigint`, yet gives no ergonomics exception for small bounded ints (TTL seconds, body limits). | rulebook missing (bounded-int exception criteria) |
| C-6 | Clock seam units: rulebook side invented fractional-millisecond `nowMs()` rounded to nanoseconds; idiomatic plain ms `number`. §8 requires an injected monotonic clock but never states its unit/precision contract, so two shards will invent incompatible clocks. | rulebook missing (§8) |
| C-7 | Nil receiver: Go `Delete` guards `c == nil`. Rulebook side emulates with `delete(this: LocalCache \| null, …)`; idiomatic drops it. PORTING.md never maps nil-receiver methods (also in jobs `Stop`/`Enqueue`/`Get`/`Cancel`). | rulebook missing |
| C-8 | `Incr` error: Go is a bare `fmt.Errorf("cache: value at %q is not an integer")`, no sentinel. Rulebook side invents `CacheValueNotIntegerError` with a `code`; idiomatic throws plain `Error` with simplified quoting. §5 assumes sentinels exist; ad-hoc `Errorf` sites need a stated mapping (invent code? plain PortError?). `%q` quoting itself: rulebook side ports Go `strconv.Quote` printability approximately (Unicode categories); idiomatic does not. | rulebook missing (§5 ad-hoc errors; §3 %q printability table) |
| C-9 | Error returns dropped by both: Go `Set`/`Clear`/`TryLock`/`Sadd`/`Scard`/`Incr` return `error` (interface-level; Redis impl can fail), local impl always nil. Both sides return bare values / throw. Substitutability against the `Cache` interface is lost either way; §5 does not state when an always-nil error return may become void vs must stay in the signature. | rulebook missing (§5) |
| C-10 | `Clear` scope and development gate, `TryLock` `"locked"` value, `Sadd` TTL-only-on-creation, `Incr` missing-deadline fill and int64 wrap: both sides identical. | rulebook correct |
| C-11 | Naming/shape: `#private` fields + options object (idiomatic) vs `private` fields + deps interface + declaration order/comments carried over (rulebook). | style-only |

## internal/router/router.go

| ID | Diff | Class |
|---|---|---|
| R-1 | Dot segments: §11 says SkipClean means "double slash / dot segment → 404". That is oversimplified: SkipClean only disables cleaning/redirect; matching proceeds on the unclean path, so `.`/`..` can match a `{BRANCH}` variable, and an unknown `/api/...` path can 405 via the OPTIONS catch-all. Rulebook side implements matching-on-unclean-path; idiomatic side implemented the §11 sentence literally (`isCleanPath` → 404) and diverges. The rulebook text misleads even a careful implementer. | **rulebook wrong** (§11 wording) |
| R-2 | Middleware application timing: gorilla/mux applies a router's `Use` chain at match time to all its routes, including routes registered before later `Use` calls — so the `/api` OPTIONS catch-all is wrapped by body-limit and auth too, and only CORS short-circuiting keeps preflight unauthenticated. Rulebook side: match-time wrapping. Idiomatic: snapshot chain at registration, OPTIONS never sees auth. Same preflight outcome only while CORS short-circuits. | rulebook correct (§11 order), but the timing rule itself is unstated in PORTING.md — add it |
| R-3 | 405 shape: mux default is status 405, empty body. Rulebook side matches. Idiomatic invents `"Method Not Allowed\n"`. §11 says "405 with Go's exact body/headers" without stating them. | rulebook missing (§11 exact 404/405 bytes) |
| R-4 | 404 shape: rulebook side emits `404 page not found\n` + `Content-Type: text/plain; charset=utf-8` + `X-Content-Type-Options: nosniff`, HEAD body suppressed. Idiomatic: body only. Same gap as R-3. HEAD suppression is net/http server-layer behavior, not mux — which layer owns it in TS is unstated. | rulebook missing (§11) |
| R-5 | Path decoding: Go matches on decoded `URL.Path` (`%2F` becomes a segment separator before matching, absent `UseEncodedPath`). Rulebook side decodes the whole raw path first; idiomatic matches encoded and decodes per variable — different route selection for encoded slashes in static segments. Rulebook side also throws on malformed escapes where Go's server answers 400 before routing; neither side was told. Fetch `Request.url` additionally normalizes dot segments before dispatch, so the rulebook side takes a raw-path parameter — §11 does not mention this platform trap. | rulebook missing (§11 decoding + raw target) |
| R-6 | Trailing-slash routes: idiomatic `isCleanPath` rejects `/api/` outright, so a route registered with a trailing slash can never match; rulebook template matching handles it. Consequence of R-1's literal reading. | rulebook wrong (via R-1) |
| R-7 | Geo middleware seam: rulebook side documents fail-closed provider contract (§12/D-17: configured-but-unevaluable policy must deny); idiomatic treats absent geo as simply no middleware. | rulebook correct (§12) |
| R-8 | Constants: `maxAPIBody = 1 << 20` untyped Go const → rulebook `1n << 20n` (bigint body-limit seam), idiomatic `number`. Same bounded-int gap as C-5. `branchVar`/`healthCheck` identical. | rulebook missing (C-5) |
| R-9 | `newRouter(container, deps)` preserves the Go argument and registrar signatures (rulebook) vs deps-only object with flattened prefix routing (idiomatic). Subrouter-as-child with vars merging vs prefix flattening: no observable diff found in judge cases. | style-only (signature), rulebook correct (registrar order) |
| R-10 | `{VAR}` pattern: both use `[^/]+`. Mux also supports `{VAR:regex}`; §11 states none exist at the pin, so neither side implements it. Rulebook side would silently treat `VAR:regex` as a variable name if upstream adds one — a sync-time hazard worth a lint. | rulebook missing (guard) |

## Summary

21 findings: rulebook correct 7, rulebook missing 10, rulebook wrong 2
(R-1, R-6 — same root), style-only 2 (C-11, R-9).
The single wrong statement (§11 SkipClean sentence) caused the largest
idiomatic divergence; the missing items cluster on §5 (ad-hoc errors,
always-nil error returns), §8 (clock contract), §11 (exact 404/405
bytes, decoding, middleware timing), and §2 (bounded-int exception).
Every non-style finding above is a PORTING.md amendment candidate
before fan-out, per the pilot plan. No finding required reading
`ee/**`; the geo seam was taken from the MIT call site only.
