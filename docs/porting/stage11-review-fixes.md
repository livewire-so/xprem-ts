# Stage 11 shard C: opposite-family review + lower-defect fixes

Base: `main` `ca22b9a`. Branch: `stage11/review-fixes`.
No schema or SQL changed. No `ee/**` original was opened. No live
cloud, publish, or deployment was touched.

## Opposite-family review (Codex quota: available)

The Codex CLI on the review host was logged in (ChatGPT
subscription) and callable: a probe call to `gpt-6.3-astra`
succeeded, then one read-only adversarial review at `xhigh`
over four security-sensitive samples — signing
(`internal/crypto`, protocol service, manifest handler, key
store), rollout bucketing, auth/API-key, and SQL transactions
(`pgdb` executor + advisory locks) — plus the three lower
defects below. Review consumption: 219,358 tokens (plus 7,210
for the probe). Every finding was re-verified against the code
before fixing; the fixes and their tests are in this branch.

### Confirmed findings, fixed

1. **High — rollout revert could promote a bad update to 100%.**
   `revertUpdateRollout` cleared the rollout (lifting the
   percentage restriction) before resolving the control update;
   a missing control, cancellation, or republish failure left
   the rolled-out update served to every device. Inherited from
   Go's clear-first claim. Fix: preflight every control update
   before clearing (a preflight failure leaves the rollout
   untouched), and run restoration on a bounded context
   detached from the caller so a client disconnect cannot stop
   the republish half-way. Residual: a republish failure after
   the claim still leaves the rollout ended; the error names
   the affected platforms, as before. Recorded divergence from
   Go.
2. **Medium — advisory-lock acquisition hung forever on
   transaction startup failure.** `acquired` settled only inside
   the transaction callback; a checkout/startup rejection was
   absorbed and nobody settled it, and caller cancellation
   could not rescue the waiter. Fix: forward pre-callback
   transaction failure (including a synchronous throw) to
   `acquiredReject`.
3. **Medium — cancelled acquisition could report a released
   lock.** A forwarded abort could roll the holding transaction
   back while `take()` resolved, after which success was
   published unconditionally. Fix: `throwIfAborted` after
   `take()` and before publishing success. The existing
   abort-in-flight test now pins refusal instead of completion.
4. **Medium — signing accepted RSA keys below Go's 1024-bit
   floor** (verified signing with a 768-bit key; Go refuses).
   Fix: enforce the floor in `parseRSAPrivateKeyPEM`, covering
   every signing path that parses through it. Recorded
   divergence: Go parses an undersized key and fails only when
   signing.
5. **Medium — synchronous RSA validation (~100 ms) repeated on
   every signature-cache miss.** Fix: bounded (8) validated-key
   cache in `signRSASHA256`, keyed by PEM fingerprint,
   coalescing concurrent imports, never caching failures.
   Callers still resolve the currently authorized key first, so
   rotation/retirement stays effective.
6. **Medium — GCS upload cancellation could leave a resumable
   session outstanding.** `put()` waited on `reader.read()`
   without observing the context; a stalled source prevented
   `writer.abort()`. Fix: cancel the reader on context abort,
   refuse to close after abort, always reach writer abort.
7. **Low — JWT `nbf` overflow wrapped to already-satisfied.**
   `nbf: 1e30` passed verification under Go's int64 conversion.
   Fix: out-of-range `nbf` is refused as invalid (recorded
   divergence, fail-closed); `exp` overflow stays expired.
8. **Low — GCS `newReader` accepted incomplete media as a full
   read** (206 partial, or bodyless success). Fix: only a
   full-object 200 with a body (or explicit `Content-Length: 0`)
   is handed off.
9. **Conditional, fixed — plaintext additional signing keys
   could enter the shared app-config cache.**
   `carriesPlaintextSecret` checked only the main key and the
   access token while additional keys serialize into the same
   cached config. Fix: any additional key with `privateB64`
   keeps the config out of the cache.
10. **Conditional, fixed — API-key probe truthiness.** A truthy
    non-boolean probe result allowed access. Fix: allowance
    requires `unrestricted === true`. The stateless `keyId 0`
    exemption remains shape-based; making it mode-explicit is
    left for the composition-root owner (not established as
    reachable with a DB credential).
11. **Conditional, fixed — prefix deletion trusted listed
    names.** A listing naming out-of-prefix objects would delete
    them. Fix: `requireListedKeysWithinPrefix` on the GCS,
    Azure, and S3 drivers; the whole deletion is refused before
    anything is removed.

Clean areas per the review: bucketing byte order / float
conversion / thresholds, signature cache separation, AES-GCM
context binding, HS256 pinning and required `exp`, transaction
executor binding, callback-style advisory helpers.

## Lower defects

### Duplicate header folding

Fetch `Headers` folds repeats with `", "`; Node's
`req.headers` had already folded or discarded repeats before
the Fetch request was built, so Go `Header.Get` (first line)
semantics were lost for custom headers — a folded
`EAS-Client-ID` buckets a device differently, a folded
`Use-Cli-Auth: true, false` selects the wrong auth path. Fix at
the Node entry (`cmd/api/main.ts`): build headers from
`req.rawHeaders`, first line wins, except
`expo-expect-signature` (Go `Header.Values` joined, so both
dictionary lines survive), `x-forwarded-for` (the whole
trusted-proxy chain; recorded divergence from Go's `Get`), and
`cookie` (`"; "` join, as Node does). Raw-socket test pins all
four shapes. Residual: Fetch-only entry points (edge runtimes)
receive platform-folded headers and cannot recover line
boundaries; that ambiguity is unchanged and remains recorded
in PORTING.md section 11.

### SFV other-member rejection

No malformed sibling member was found that the TS dictionary
parser accepts while httpsfv v1.1.2 rejects — parameters,
inner lists, byte sequences, dates, display strings, decimals,
integers, tokens, and duplicate keys were probed against the
pinned Go parser, and the sibling matrix is now pinned in
tests (a malformed sibling fails the whole dictionary, so a
custom `keyid` is never trusted on a partial parse). Two
discrepancies in the opposite direction were fixed:

- A valid display-string sibling with a raw backslash
  (`other=%"a\b"`) was refused by TS, forcing the original key
  where Go honors the requested `keyid`. RFC 9651 permits the
  raw backslash; TS now accepts it.
- A leading HTAB was accepted by the standalone parser;
  httpsfv discards leading spaces only. TS now rejects it
  (OWS around member commas still admits HTAB).

### GCP storage fail-closed paths: test coverage

Added fake-seam tests (no live cloud) for previously untested
fail-closed branches: non-absence errors surface from
exists/get/delete/copy/list/listPrefixes (never read as
absence); writer-creation failure cancels the body; write
failure aborts exactly once and never closes, with cleanup
errors yielding to the original; close failure rejects;
context abort cancels a stalled source and aborts the writer;
second listing page failure deletes nothing; out-of-prefix
listing is refused; empty bucket refuses every operation
before touching the client; `authorized_user` credentials are
refused for URL signing; `newReader` refuses 206/bodyless
media. Still uncovered from the review's list (behaviour
probed correct by the reviewer, tests not yet written):
resumable session-URL validation, chunk acknowledgement
regressions, ambiguous-PUT status probing, token-source
validation, explicit credential-file fallthrough, rewrite
continuation exhaustion, oversized control responses. These
remain follow-up coverage candidates, not known defects.

## Verification

- `tsc --noEmit`: clean.
- Affected suites pass locally (handlers, crypto/JWT, advisory
  lock, objectstore, GCP data plane, services, protocol cache,
  duplicate-header raw-socket test).
- Known local-only failure: `cmd/api/boot.test.ts` IPv6 bind
  test exits the process on this host (no IPv6 loopback;
  `EADDRNOTAVAIL` reaches the entry point's fatal path before
  the test's catch). Pre-existing environment issue, unrelated
  to this branch; CI is the judge.
