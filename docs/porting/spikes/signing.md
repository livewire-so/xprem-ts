# Spike: RSA signing — WebCrypto vs node:crypto, PKCS#1 conversion, Bun

Stage 1 runtime-risk spike. Measured 2026-12-31 with
`scripts/porting/spike-signing.mjs` on Node v24.22.1 and Bun 1.4.4
(10/10 checks passed on both). No database or network involved.

## Upstream key forms [measured from source]

`internal/crypto/crypto.go`:

- `GenerateRSAKeyPair` emits a **PKCS#1 private PEM**
  (`BEGIN RSA PRIVATE KEY`, `x509.MarshalPKCS1PrivateKey`) and an
  **SPKI public PEM** (`BEGIN PUBLIC KEY`). 2048-bit RSA.
- `SignRSASHA256` accepts private keys in **PKCS#1 or PKCS#8** (tries
  PKCS#1 first, falls back to PKCS#8, rejects non-RSA), signs
  SHA-256 with RSA PKCS#1 v1.5, returns base64.
- `ParseRSAPublicKeyPEM` accepts **PKCS#1 or SPKI** public keys.
- Signing call site signs the exact manifest/directive JSON bytes and
  caches by content hash + key fingerprint
  (`internal/services/expo_protocol_service.go:149`).

So stored keys in the wild are predominantly PKCS#1 private PEM (that is
what the generator produces), while WebCrypto `importKey` accepts only
`pkcs8` (private) and `spki` (public). That mismatch is the spike.

## Results [measured]

| Check | Node v24.22.1 | Bun 1.4.4 |
|---|---|---|
| node:crypto sign with PKCS#1 PEM | pass (256-byte sig) | pass |
| node:crypto verify with SPKI / PKCS#1 public PEM | pass | pass |
| WebCrypto pkcs8 sign == node:crypto sign, byte-identical | pass | pass |
| WebCrypto spki verify of node:crypto signature | pass | pass |
| WebCrypto pkcs8 import of raw PKCS#1 private DER | rejected (`DataError`) | rejected (`DataError`) |
| WebCrypto spki import of raw PKCS#1 public DER | rejected (`DataError`) | rejected (`DataError`) |
| DER-wrapped PKCS#1 private → WebCrypto sign, identical bytes | pass | pass |
| DER-wrapped PKCS#1 public → WebCrypto verify | pass | pass |

Informational timing (50 iterations, this VM, not a gate):
Node node:crypto sign 0.97 ms/op, WebCrypto sign 0.57 ms/op,
wrap+import 0.12 ms/op; Bun 1.18 / 1.08 / 0.20 ms/op. Either path is
far below request-path relevance, especially with the upstream
signature cache and pre-signing of fixed bodies.

## Conclusions

1. **Conversion is required, and it is trivial.** Runtime-neutral code
   must wrap PKCS#1 DER before WebCrypto import:
   `PrivateKeyInfo ::= SEQUENCE { INTEGER 0, rsaEncryption
   AlgorithmIdentifier, OCTET STRING(pkcs1) }` and
   `SubjectPublicKeyInfo ::= SEQUENCE { AlgorithmIdentifier,
   BIT STRING(pkcs1) }`. The spike implements both in ~20 lines of
   dependency-free DER encoding and proves byte-identical signatures.
   No ASN.1 library, no node:crypto, no key re-issuance, and stored
   PEM text stays untouched (conversion happens in memory at import).
2. **PKCS#1 v1.5 determinism is a free judge oracle.** Same key + same
   bytes ⇒ same signature across Go, node:crypto, WebCrypto, and Bun.
   Any signature mismatch in differential testing is a serialization or
   key-selection defect, never noise. (This does not hold if PSS is ever
   introduced; upstream does not use it.)
3. **Bun needs no special case for signing.** Its `node:crypto` and
   WebCrypto both behaved identically to Node's in this spike, including
   error type on invalid key data.
4. **Import once, cache the `CryptoKey`.** Wrap+import is ~0.1–0.2 ms;
   still, per-request import of a private key is wasted work and widens
   key-material lifetime. Cache by key ID + fingerprint, mirroring the
   upstream signature-cache key discipline; evict on rotation.
5. **Fail closed on unparseable keys — but dispatch on DER, not on
   the PEM label.** Upstream never checks the label: `pem.Decode`
   returns the first block whatever it is called, and the parsers try
   PKCS#1 DER first, then PKCS#8/PKIX, rejecting non-RSA
   (`internal/crypto/crypto.go:84,194,214`). Mirror that acceptance
   exactly (PKCS#1 or PKCS#8 private; PKCS#1 or SPKI public; RSA
   only): a PKCS#1 body under a `PRIVATE KEY` label that Go signs
   with must sign in TS, so the wrap decision comes from inspecting
   the DER structure, never from trusting/confirming the label.
   Reject everything else, including EC keys in PKCS#8 clothing; a
   PKCS#8 key whose algorithm is not rsaEncryption must not be
   re-wrapped or signed with. Requiring the canonical label would be
   stricter than Go and needs a recorded divergence (PORTING.md §9).

## Not covered / open questions

- Workers/Deno WebCrypto: same standard API, but not executed here;
  add to runtime conformance (import pkcs8/spki, sign, verify against
  the golden vectors from this spike).
- AES-256-GCM key sealing (DB-stored keys, AAD binding) was out of
  scope for this spike; WebCrypto `AES-GCM` import of a raw 32-byte
  master key plus nonce/tag layout compatibility with Go's
  `SealAESGCM` (nonce prefix, tag suffix) needs its own vector test.
  Note the AAD layout is asymmetric (PORTING.md §9): main key
  `"<appId>|<public|private>"` with no key-ID segment, additional keys
  `"<appId>|<keyID>|<public|private>"`
  (`internal/keyStore/signing_keys.go:86`).
- Self-signed certificate generation (`GenerateSelfSigned...`) has no
  WebCrypto equivalent; where it runs in the port (Node/Bun-only admin
  path vs pre-generated) is an open design point.
- Key sizes beyond 2048 (e.g. operator-supplied 4096) and PEM files with
  CRLF/extra whitespace: parser must be tested against Go's `pem.Decode`
  tolerance.
