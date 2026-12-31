// Port of internal/bucket/upload.go.

import { getEnv, isDbMode } from "../../config/config.ts";
import { generateJWTToken, decodeAndExtractJWTToken } from "../crypto/jwt.ts";
import { base64RawUrlEncode } from "../gostd/encoding_base64.ts";
import { Sha256 } from "../gostd/crypto_sha256.ts";
import { errorf } from "../gostd/fmt.ts";
import { jsonQuote } from "../gostd/encoding_json.ts";
import { parseUrl, pathUnescape, urlString, type Url } from "../gostd/net_url.ts";
import { pathJoin } from "../gostd/path.ts";
import { validateKey, type Store, UploadRequest } from "../objectstore/store.ts";
import { fetchSelfUsername } from "../providers/expo/expo.ts";
import { errorsIs, PortError } from "../types/errors.ts";
import {
  bucketClock,
  bucketRandomBytes,
  closeBucketFile,
  copyObject,
  detachedContext,
  requireBucket,
  requireObjectStore,
  requireReader,
} from "./bucket.ts";
import {
  casDir,
  sourcemapsDir,
  validateBlobHash,
  validateSegment,
} from "./keys.ts";

export const localUploadTokenHeader = "local-upload-token";

// presignUpload hands out the request an uploader PUTs key with. A local
// directory has no upload URL, so local uploads go through the server's own
// route with a token scoped to the app and the branch.
export async function presignUpload(
  ctx: AbortSignal,
  objectStore: Store,
  localUploads: boolean,
  appId: string,
  branch: string,
  key: string,
): Promise<UploadRequest> {
  if (!localUploads) {
    return objectStore.presignPut(ctx, key);
  }
  const token = await mintUploadToken({ key, appId, branch });
  const baseUrlValue = getEnv("BASE_URL");
  let uploadUrl;
  try {
    uploadUrl = parseUrl(baseUrlValue);
  } catch (err) {
    throw invalidBaseUrlError(baseUrlValue, err);
  }
  try {
    // JoinPath returns the escaped path and Go assigns it to
    // URL.Path, so String() escapes it a second time: a base path
    // or appId needing escaping ("a b", "a%20b", "a?b") reaches the
    // uploader double-escaped (%2520, %253F), exactly as Go emits.
    uploadUrl.path = joinUrlPath(uploadUrl.path, appId, "uploadLocalFile");
  } catch (err) {
    throw errorf("error joining path: %w", err);
  }
  // Go clears only RawQuery and Fragment. ForceQuery survives, so a
  // BASE_URL ending in "?" yields an upload URL ending in "?"; the
  // stale RawPath/RawFragment also survive and String() applies
  // Go's validity rules to them. Clearing more would diverge.
  uploadUrl.rawQuery = "";
  uploadUrl.fragment = "";
  return new UploadRequest({
    url: urlString(uploadUrl),
    method: "PUT",
    headers: new Map([[localUploadTokenHeader, token]]),
  });
}

// redactUrlUserinfo replaces the userinfo of an absolute URL with
// "***" for error text: url.Parse errors quote the whole raw URL,
// and a BASE_URL carrying credentials must not leak its password
// into logs or API errors through a wrapped parse failure.
export function redactUrlUserinfo(raw: string): string {
  return raw.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#]*@/u,
    "$1***@",
  );
}

// invalidBaseUrlError is fmt.Errorf("invalid base URL: %w", err)
// with the userinfo redacted and the original error deliberately
// NOT attached as a cause: its message quotes the raw BASE_URL, so
// any logger walking causes would re-expose the password.
export function invalidBaseUrlError(raw: string, err: unknown): PortError {
  const detail = err instanceof Error ? err.message : String(err);
  const redacted = detail.split(raw).join(redactUrlUserinfo(raw));
  return new PortError(`invalid base URL: ${redactUrlUserinfo(redacted)}`);
}

// joinUrlPath is url.JoinPath(base, elem...) exactly, including its
// parse of base as a URL and the escaped-path result the caller then
// assigns to URL.Path (which double-escapes a base path that needed
// escaping, as Go does). gostd net_url has no JoinPath yet.
export function joinUrlPath(base: string, ...elem: string[]): string {
  const parsed = parseUrl(base);
  const escapedPath = urlString({
    scheme: "",
    opaque: "",
    user: null,
    host: "",
    path: parsed.path,
    // Go's EscapedPath only honors RawPath when it is a valid encoding
    // of Path; a hint carrying a literal space is not.
    rawPath: validEncodedPath(parsed.rawPath) ? parsed.rawPath : "",
    rawQuery: "",
    forceQuery: false,
    fragment: "",
    rawFragment: "",
  });
  const elems = [escapedPath, ...elem];
  let joined: string;
  if (!elems[0].startsWith("/")) {
    // Return a relative path if the base is relative, but ensure that
    // it contains no ../ elements.
    elems[0] = "/" + elems[0];
    joined = pathJoin(...elems).slice(1);
  } else {
    joined = pathJoin(...elems);
  }
  // path.Join will remove any trailing slashes. Preserve at least one.
  if (elems[elems.length - 1].endsWith("/") && !joined.endsWith("/")) {
    joined += "/";
  }
  // url.setPath(joined), then String(): joined is the escaped form.
  const decoded = pathUnescape(joined);
  const result: Url = {
    ...parsed,
    path: decoded,
    rawPath: "",
  };
  const defaultEncoding = urlString({
    scheme: "",
    opaque: "",
    user: null,
    host: "",
    path: decoded,
    rawPath: "",
    rawQuery: "",
    forceQuery: false,
    fragment: "",
    rawFragment: "",
  });
  // Go's EscapedPath honors RawPath only when it is a valid
  // encoding of Path; an elem carrying a literal space, "?", or
  // "#" makes joined an invalid encoding, and String() falls back
  // to escaping Path. (gostd urlString lacks the validEncoded
  // check, so it is applied here where RawPath is set.)
  if (defaultEncoding !== joined && validEncodedPath(joined)) {
    result.rawPath = joined;
  }
  return urlString(result);
}

// validEncodedPath is url.validEncoded with encodePath: every byte
// that must be escaped appears as a %XX escape.
function validEncodedPath(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "%") {
      if (!/^[0-9a-fA-F]{2}$/.test(value.slice(i + 1, i + 3))) {
        return false;
      }
      i += 2;
    } else if (/[\s"<>#?^`{|}\\\u007f-\uffff]/.test(ch)) {
      return false;
    }
  }
  return true;
}

// uploadClaims is the claim set of a local upload token. The embedded
// jwt.RegisteredClaims fields marshal first (sub, exp), then key,
// action, appId, branch; the claims JSON is built in that order and
// handed to the JWT minter pre-marshaled so the signed bytes match
// Go's struct marshal.
export interface uploadClaims {
  key: string;
  action?: string;
  appId: string;
  branch: string;
  subject?: string;
  expiresAtSeconds?: bigint;
}

export async function mintUploadToken(claims: uploadClaims): Promise<string> {
  const action = "uploadLocalFile";
  if (claims.appId === "") {
    // Fail closed (divergence): no app, no determinable subject.
    throw errorf("cannot mint upload token without an app id");
  }
  const subject = await getSubjectForApp(claims.appId);
  if (subject === "") {
    // Fail closed (M3, divergence from Go): in stateless mode an
    // empty subject means the Expo account owner could not be
    // resolved (no server token, Expo unreachable). Go mints the
    // token anyway -- RegisteredClaims.Subject is omitempty, so the
    // sub claim is simply absent -- and ValidateUploadToken then
    // compares "" with the equally unresolved "" and accepts. A
    // token whose subject cannot be determined must not be issued.
    throw errorf("cannot mint upload token: subject for app could not be resolved");
  }
  // jwt.NewNumericDate truncates to whole seconds.
  const expiresAtSeconds =
    (bucketClock().nowWallNs() + 10n * 60n * 1_000_000_000n) / 1_000_000_000n;
  // RegisteredClaims marshal first in Go field order; sub carries
  // omitempty, so an empty subject is omitted, never "sub":"". The
  // fail-closed check above means a minted token always has one,
  // but the marshal stays Go-exact if that policy ever relaxes.
  const subjectClaim = subject === "" ? "" : `"sub":${jsonQuote(subject)},`;
  const claimsJson =
    "{" +
    subjectClaim +
    `"exp":${expiresAtSeconds.toString()},` +
    `"key":${jsonQuote(claims.key)},` +
    `"action":${jsonQuote(action)},` +
    `"appId":${jsonQuote(claims.appId)},` +
    `"branch":${jsonQuote(claims.branch)}` +
    "}";
  return generateJWTToken(getEnv("JWT_SECRET"), claimsJson);
}

// GetSubjectForApp is the token subject of an app: the app id in control-plane
// mode, the Expo account owner in stateless mode.
export async function getSubjectForApp(appId: string): Promise<string> {
  if (!isDbMode()) {
    return fetchSelfUsername(appId);
  }
  return `app:${appId}`;
}

// assertUploadClaimTypes rejects present-but-wrong-typed claims the
// way Go's struct decode would, with the same message shape
// (jwt.ErrTokenMalformed wrapping the json type error is flattened
// to the inner text; the route only needs the refusal).
function assertUploadClaimTypes(claims: Record<string, unknown>): void {
  const stringClaims = ["sub", "iss", "jti", "key", "action", "appId", "branch"];
  for (const name of stringClaims) {
    const value = claims[name];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw errorf(
        "could not JSON decode claim: json: cannot unmarshal %s into Go struct field uploadClaims.%s of type string",
        jsonKind(value),
        name,
      );
    }
  }
  const aud = claims["aud"];
  if (aud !== undefined && aud !== null) {
    const audOk =
      typeof aud === "string" ||
      (Array.isArray(aud) && aud.every((entry) => typeof entry === "string"));
    if (!audOk) {
      throw errorf(
        "could not JSON decode claim: json: cannot unmarshal %s into Go struct field uploadClaims.aud of type jwt.ClaimStrings",
        jsonKind(aud),
      );
    }
  }
  for (const name of ["exp", "nbf", "iat"]) {
    const value = claims[name];
    if (value !== undefined && value !== null && typeof value !== "number") {
      throw errorf(
        "could not JSON decode claim: json: cannot unmarshal %s into Go struct field uploadClaims.%s of type jwt.NumericDate",
        jsonKind(value),
        name,
      );
    }
  }
}

function jsonKind(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (typeof value === "boolean") return "bool";
  return typeof value;
}

// ValidateUploadToken verifies a local upload token and returns the key it
// grants, with the app and branch it was minted for so the route can check
// them against the request.
export async function validateUploadToken(
  token: string,
): Promise<[string, string, string]> {
  const decoded = await decodeAndExtractJWTToken(getEnv("JWT_SECRET"), token, {
    clock: bucketClock(),
  });
  const claims = decoded.claims;
  // Go decodes into the uploadClaims struct: a claim present with
  // the wrong JSON type is a decode error, not a zero value. The
  // generic MapClaims decode in crypto/jwt.ts cannot know the
  // struct, so the types are enforced here -- including the
  // RegisteredClaims fields (aud/iss/jti and the NumericDates)
  // this route does not otherwise consult. A JSON null is Go's
  // no-op decode and stays absent.
  assertUploadClaimTypes(claims);
  const key = typeof claims["key"] === "string" ? claims["key"] : "";
  const appId = typeof claims["appId"] === "string" ? claims["appId"] : "";
  const branch = typeof claims["branch"] === "string" ? claims["branch"] : "";
  const subject = typeof claims["sub"] === "string" ? claims["sub"] : "";
  const action = typeof claims["action"] === "string" ? claims["action"] : "";
  const expectedSubject = appId === "" ? "" : await getSubjectForApp(appId);
  if (
    appId === "" ||
    subject === "" ||
    expectedSubject === "" ||
    subject !== expectedSubject
  ) {
    // Fail closed (M3): an absent/empty sub never matches, and a
    // subject that cannot be resolved now (stateless mode, Expo
    // unreachable) validates nothing -- "" === "" is not identity.
    throw errorf("invalid token sub");
  }
  if (action !== "uploadLocalFile") {
    throw errorf("invalid token action");
  }
  // A blob or sourcemap key sits outside any branch, but the branch claim is
  // still required so scoped keys can be judged.
  const [, isSourcemapKey] = sourcemapKeyHash(key, appId);
  if (
    branch === "" ||
    !(keyInBranch(key, appId, branch) || isBlobKey(key, appId) || isSourcemapKey)
  ) {
    throw errorf("upload token key does not match its branch");
  }
  return [key, appId, branch];
}

export function keyInBranch(key: string, appId: string, branch: string): boolean {
  const prefix = appId + "/" + branch + "/";
  if (!key.startsWith(prefix) || key.length <= prefix.length) {
    return false;
  }
  try {
    validateKey(key);
    return true;
  } catch {
    return false;
  }
}

export function isBlobKey(key: string, appId: string): boolean {
  const prefix = appId + "/" + casDir + "/";
  if (!key.startsWith(prefix)) {
    return false;
  }
  try {
    validateBlobHash(key.slice(prefix.length));
    return true;
  } catch {
    return false;
  }
}

// SourcemapKeyHash returns the hash a source map key of appId names.
export function sourcemapKeyHash(key: string, appId: string): [string, boolean] {
  try {
    validateSegment("appId", appId);
  } catch {
    return ["", false];
  }
  const prefix = sourcemapsDir + "/" + appId + "/";
  if (!key.startsWith(prefix) || !key.endsWith(".map")) {
    return ["", false];
  }
  const hash = key.slice(prefix.length, key.length - ".map".length);
  try {
    validateBlobHash(hash);
    return [hash, true];
  } catch {
    return [hash, false];
  }
}

// ResolveUploadTokenBranch returns the branch an upload token was minted for,
// through the same validation the handler runs, so one definition of a valid
// token drives both the access decision and the write.
export async function resolveUploadTokenBranch(token: string): Promise<string> {
  const [, , branch] = await validateUploadToken(token);
  return branch;
}

// ErrBlobHashMismatch reports a blob whose bytes do not hash to its name.
export const errBlobHashMismatch = new PortError(
  "uploaded blob does not match its hash",
  { code: "ErrBlobHashMismatch" },
);

// HandleUpload stores a local upload under the key its token granted to the
// app. A blob must hash to its own name, or nothing lands at the key.
// A source map key (sourcemaps/{appId}/{hash}.map) is held to the
// same rule (M2, divergence from Go, which checked only cas/ keys
// here and relied on SourcemapStore.Put/promote to catch a bad map
// later): the local-upload route writes the final key directly, so
// unchecked bytes would land at the content address. The .map.idx
// index is not the map's bytes and is never hash-checked.
export async function handleUpload(
  ctx: AbortSignal,
  appId: string,
  key: string,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  let storedBody = body;
  if (isBlobKey(key, appId)) {
    storedBody = hashCheckedReader(
      body,
      key.slice((appId + "/" + casDir + "/").length),
    );
  } else {
    const [sourcemapHash, isSourcemapKey] = sourcemapKeyHash(key, appId);
    if (isSourcemapKey) {
      storedBody = hashCheckedReader(body, sourcemapHash);
    }
  }
  await requireObjectStore(requireBucket()).put(ctx, key, storedBody);
}

export const errUploadMissing = new PortError("upload not found", {
  code: "ErrUploadMissing",
});

// promoteUpload stores a staged upload at final once its bytes match hash. The
// staged key can still be written through its upload URL, so the bytes are
// hashed on a private copy, and that copy is the one stored. The
// already-stored shortcut is hash-verified, not existence-only
// (M1 divergence, recorded at the site).
export async function promoteUpload(
  ctx: AbortSignal,
  objectStore: Store,
  staged: string,
  final: string,
  hash: string,
): Promise<void> {
  const pending = final + ".pending-" + newUuidString();
  try {
    try {
      await copyObject(ctx, objectStore, staged, pending);
    } catch (err) {
      let exists = false;
      let existsFailed = false;
      try {
        exists = await objectStore.exists(ctx, staged);
      } catch {
        existsFailed = true;
      }
      if (existsFailed || exists) {
        throw err;
      }
      // A concurrent call for the same update may have just stored
      // it. Divergence from Go (hardening, M1): Go returns success
      // when final merely exists, so wrong bytes planted at the
      // content address beforehand would pass verification by
      // name. Here the stored bytes must hash to hash; a missing
      // final is ErrUploadMissing, a mismatch or a storage failure
      // surfaces as itself so the caller can classify it.
      try {
        await checkObjectHash(ctx, objectStore, final, hash);
        return;
      } catch (checkErr) {
        if (errorsIs(checkErr, errUploadMissing)) {
          throw errUploadMissing;
        }
        throw checkErr;
      }
    }
    await checkObjectHash(ctx, objectStore, pending, hash);
    try {
      await copyObject(ctx, objectStore, pending, final);
    } catch (err) {
      // Another update may be storing the same blob at the same time.
      try {
        await checkObjectHash(ctx, objectStore, final, hash);
        return;
      } catch {
        throw err;
      }
    }
  } finally {
    // context.WithoutCancel: the cleanup is not cancelled by the
    // failure that triggered it (PORTING.md section 7).
    try {
      await objectStore.delete(detachedContext(), pending);
    } catch {
      // Go discards the delete error.
    }
  }
}

export async function checkObjectHash(
  ctx: AbortSignal,
  objectStore: Store,
  key: string,
  hash: string,
): Promise<void> {
  const file = await objectStore.get(ctx, key);
  if (file === null) {
    throw errUploadMissing;
  }
  const reader = requireReader(file);
  try {
    // Drain chunk by chunk, discarding bytes: the verified blob can
    // be arbitrarily large and buffering it would break the
    // bounded-memory rule for edge runtimes (D-9). The mismatch
    // error surfaces at EOF, exactly as a full read would surface
    // it. hashCheckedReader releases its lock on the underlying
    // reader at EOF/error, so the close below can cancel it instead
    // of rejecting on a locked stream and leaking the descriptor.
    const checked = hashCheckedReader(reader, hash).getReader();
    try {
      for (;;) {
        const { done } = await checked.read();
        if (done) break;
      }
    } finally {
      checked.releaseLock();
    }
  } finally {
    await closeBucketFile(file);
  }
}

// hashCheckedReader passes body through while hashing it, erroring at
// EOF when the digest is not expected. Go's reader returns the
// mismatch with the final Read; a stream errors after the last chunk,
// so a consumer that stops early never sees the check, as in Go.
export function hashCheckedReader(
  body: ReadableStream<Uint8Array>,
  expected: string,
): ReadableStream<Uint8Array> {
  const digest = new Sha256();
  const reader = body.getReader();
  let finished = false;
  // The internal lock is released on every terminal path (EOF,
  // mismatch, read error, cancel). Holding it past EOF would make
  // the owner's closeReader(body) reject on a locked stream and
  // leak the underlying descriptor.
  const release = (): void => {
    try {
      reader.releaseLock();
    } catch {
      // Already released; releaseLock on an unlocked reader is the
      // only failure here and it is benign.
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) {
        return;
      }
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        finished = true;
        release();
        controller.error(err);
        return;
      }
      if (chunk.done) {
        finished = true;
        release();
        if (base64RawUrlEncode(digest.digest()) !== expected) {
          controller.error(errBlobHashMismatch);
        } else {
          controller.close();
        }
        return;
      }
      digest.update(chunk.value);
      controller.enqueue(chunk.value);
    },
    async cancel(reason) {
      finished = true;
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

// newUuidString is uuid.NewString: a version-4 UUID from the injected
// RNG (PORTING.md section 8), lowercase hyphenated.
export function newUuidString(): string {
  const bytes = bucketRandomBytes(16);
  if (bytes.length !== 16) {
    throw new PortError("bucket: random source returned wrong length for a UUID");
  }
  const id = new Uint8Array(bytes);
  id[6] = (id[6] & 0x0f) | 0x40;
  id[8] = (id[8] & 0x3f) | 0x80;
  const hex = [...id].map((b) => b.toString(16).padStart(2, "0")).join("");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}
