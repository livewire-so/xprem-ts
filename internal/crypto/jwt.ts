// Port of jwt.go (HS256 minting) with the recorded intentional
// divergences on verification (PORTING.md section 9, MAPPING.tsv):
// alg is pinned to HS256, exp is required at every site, and any
// crit header is rejected (no critical extension is understood),
// where Go's bare ParseWithClaims accepts HS384/HS512, exp-less
// tokens, and ignores crit. An empty secret is also rejected:
// WebCrypto cannot import a zero-length HMAC key, where Go would
// happily sign with one. Leeway stays at Go's zero, iat is not
// validated at all (parity: neither its value nor its type), and
// aud is not checked here (call sites do). HMAC comparison is
// constant-time via subtle.verify. Error messages and sentinel
// identity follow golang-jwt/jwt v5.3.1: every failure is a
// PortError whose message joins the sentinel text, context, and
// inner error with ": " (jwt's newError), and whose causes carry
// the sentinel so errorsIs matches Go's errors.Is.

import {
  base64RawUrlDecode,
  base64RawUrlEncode,
  base64StdEncode,
} from "../gostd/encoding_base64.ts";
import { jsonQuote, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { stringCompare, utf8Bytes } from "../gostd/strings.ts";
import { type Clock, systemClock } from "../types/clock.ts";
import { joinErrors, PortError } from "../types/errors.ts";

export type JwtClaims = Record<string, unknown>;

export interface JwtToken {
  header: Record<string, unknown>;
  claims: JwtClaims;
  valid: true;
}

// jwt/v5 sentinel errors (errors.go, hmac.go, none signing method).
// Identity is the check: errorsIs(err, errTokenExpired), never the
// message or the code string.
export const errTokenMalformed = new PortError("token is malformed", {
  code: "ErrTokenMalformed",
});
export const errTokenUnverifiable = new PortError("token is unverifiable", {
  code: "ErrTokenUnverifiable",
});
export const errTokenSignatureInvalid = new PortError(
  "token signature is invalid",
  { code: "ErrTokenSignatureInvalid" },
);
export const errSignatureInvalid = new PortError("signature is invalid", {
  code: "ErrSignatureInvalid",
});
export const errNoneSignatureTypeNotAllowed = new PortError(
  "'none' signature type is not allowed",
  { code: "ErrNoneSignatureTypeNotAllowed" },
);
export const errTokenRequiredClaimMissing = new PortError(
  "token is missing required claim",
  { code: "ErrTokenRequiredClaimMissing" },
);
export const errTokenExpired = new PortError("token is expired", {
  code: "ErrTokenExpired",
});
export const errTokenNotValidYet = new PortError("token is not valid yet", {
  code: "ErrTokenNotValidYet",
});
export const errTokenInvalidClaims = new PortError(
  "token has invalid claims",
  { code: "ErrTokenInvalidClaims" },
);
export const errInvalidType = new PortError("invalid type for claim", {
  code: "ErrInvalidType",
});

// jwt/v5 newError(message, sentinel, inner...): the message is the
// sentinel text, then the context message, then each inner error,
// joined with ": "; errors.Is reaches the sentinel and the inners.
function jwtError(
  message: string,
  sentinel: PortError,
  inner?: unknown,
): PortError {
  const parts = [sentinel.message];
  if (message !== "") parts.push(message);
  const causes: unknown[] = [sentinel];
  if (inner !== undefined && inner !== null) {
    parts.push(inner instanceof Error ? inner.message : String(inner));
    causes.push(inner);
  }
  return new PortError(parts.join(": "), { causes });
}

const jwtHeaderJson = '{"alg":"HS256","typ":"JWT"}';

async function importHmacKey(secret: string): Promise<CryptoKey> {
  // utf8Bytes rejects lone surrogates with TypeError (PORTING.md
  // section 3); that is not a JWT failure and is not wrapped.
  const keyBytes = utf8Bytes(secret);
  if (keyBytes.length === 0) {
    throw new PortError("jwt: secret must not be empty");
  }
  try {
    return await crypto.subtle.importKey(
      "raw",
      keyBytes as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`jwt: failed to import secret: ${detail}`, {
      causes: [err],
    });
  }
}

// Go encoding/json encoding of a MapClaims value: map keys sorted
// bytewise, HTML escaping, Go number formatting. Struct claims are
// marshaled by their generated marshal functions (D-21) and passed
// as a pre-encoded JSON string, used verbatim so field order and
// omitempty stay exactly as Go emitted them.
function encodeClaimsValue(
  value: unknown,
  seen: Set<object>,
  depth: number,
): string {
  if (value === null || value === undefined) return "null";
  switch (typeof value) {
    case "string":
      return jsonQuote(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return value.toString();
    case "number": {
      if (Number.isNaN(value)) {
        throw new PortError("json: unsupported value: NaN");
      }
      if (!Number.isFinite(value)) {
        throw new PortError(
          `json: unsupported value: ${value > 0 ? "+Inf" : "-Inf"}`,
        );
      }
      return formatGoJsonNumber(value);
    }
    case "object": {
      // Go []byte marshals as a base64 standard-encoding string.
      if (value instanceof Uint8Array) {
        return jsonQuote(base64StdEncode(value));
      }
      if (value instanceof Date) {
        // Go time.Time marshals as an RFC 3339 Nano string.
        if (Number.isNaN(value.getTime())) {
          throw new PortError(
            "json: error calling MarshalJSON for type time.Time: " +
              "Time.MarshalJSON: invalid time",
          );
        }
        const iso = value.toISOString();
        return jsonQuote(
          iso.endsWith(".000Z") ? iso.slice(0, -5) + "Z" : iso,
        );
      }
      if (depth > 512) {
        throw new PortError("json: unsupported value: nested too deeply");
      }
      if (seen.has(value)) {
        // Go's cycle error names the container type the cycle
        // passes through.
        const via = Array.isArray(value)
          ? "[]interface {}"
          : "map[string]interface {}";
        throw new PortError(
          `json: unsupported value: encountered a cycle via ${via}`,
        );
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return `[${value
            .map((item) => encodeClaimsValue(item, seen, depth + 1))
            .join(",")}]`;
        }
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort(stringCompare);
        const parts = keys.map(
          (key) =>
            `${jsonQuote(key)}:${encodeClaimsValue(record[key], seen, depth + 1)}`,
        );
        return `{${parts.join(",")}}`;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new PortError(`json: unsupported type: ${typeof value}`);
  }
}

// Go encoding/json float64 formatting: shortest round-trip decimal,
// exponent form outside [1e-6, 1e21), cleaned exponent (e-9, not
// e-09). Integers within float64 exactness print without a decimal
// point, which is how jwt NumericDate seconds marshal. Negative
// zero keeps its sign, as in Go ("-0", where JS String(-0) is "0").
function formatGoJsonNumber(value: number): string {
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  return String(value);
}

export async function generateJWTToken(
  secret: string,
  claims: JwtClaims | string,
): Promise<string> {
  let claimsJson: string;
  if (typeof claims === "string") {
    // Pre-marshaled struct claims: validate it is a JSON object,
    // then use the bytes verbatim (signed bodies are never
    // re-serialized, PORTING.md section 4).
    const parsed = jsonUnmarshal(utf8Bytes(claims));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PortError("json: claims must marshal to a JSON object");
    }
    claimsJson = claims;
  } else {
    claimsJson = encodeClaimsValue(claims, new Set(), 0);
  }
  const signingInput =
    `${base64RawUrlEncode(utf8Bytes(jwtHeaderJson))}.` +
    base64RawUrlEncode(utf8Bytes(claimsJson));
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8Bytes(signingInput) as BufferSource,
  );
  return `${signingInput}.${base64RawUrlEncode(new Uint8Array(signature))}`;
}

// One header/claim segment, Go ParseUnverified order and messages.
// A JSON null decodes into a nil map in Go and is not an error: the
// header then has no alg, the claims have no exp. Any other
// non-object is Go's UnmarshalTypeError for the map target.
function decodeJsonObjectSegment(
  segment: string,
  what: "header" | "claim",
): Record<string, unknown> {
  let bytes: Uint8Array;
  try {
    bytes = base64RawUrlDecode(segment);
  } catch (err) {
    throw jwtError(`could not base64 decode ${what}`, errTokenMalformed, err);
  }
  let parsed: unknown;
  try {
    parsed = jsonUnmarshal(bytes);
  } catch (err) {
    throw jwtError(`could not JSON decode ${what}`, errTokenMalformed, err);
  }
  if (parsed === null) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    const kind = Array.isArray(parsed)
      ? "array"
      : typeof parsed === "boolean"
        ? "bool"
        : typeof parsed;
    const target =
      what === "header" ? "map[string]interface {}" : "jwt.MapClaims";
    throw jwtError(
      `could not JSON decode ${what}`,
      errTokenMalformed,
      new PortError(
        `json: cannot unmarshal ${kind} into Go value of type ${target}`,
      ),
    );
  }
  return parsed as Record<string, unknown>;
}

// NumericDate claims are seconds; Go MapClaims converts the float64
// with int64(value), truncating fractional seconds toward zero.
// A magnitude beyond int64 converts to the minimum int64 on the
// Go platforms this port is judged against, so an exp of 1e30 is
// far in the past (expired), never a far-future token. For nbf the
// same wrap would read as already satisfied, silently dropping
// the not-before constraint, so an out-of-range nbf is refused as
// invalid instead (recorded divergence from Go, fail-closed).
// Present-but-not-a-number (including null) is ErrInvalidType;
// absent is null here.
function numericDateSeconds(
  claims: JwtClaims,
  name: string,
): bigint | null {
  if (!Object.prototype.hasOwnProperty.call(claims, name)) return null;
  const value = claims[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw jwtError(`${name} is invalid`, errInvalidType);
  }
  const truncated = Math.trunc(value);
  if (truncated >= 2 ** 63 || truncated < -(2 ** 63)) {
    if (name === "nbf") {
      throw jwtError(`${name} is invalid`, errInvalidType);
    }
    return -(2n ** 63n);
  }
  return BigInt(truncated);
}

const knownSigningMethods = new Set([
  "HS256",
  "HS384",
  "HS512",
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "PS384",
  "PS512",
  "EdDSA",
  "none",
]);

// RFC 7515 section 4.3: a crit header lists extensions that must
// be understood and processed. This port understands none, so any
// crit is rejected (Go's jwt ignores crit entirely; recorded
// divergence). Malformed crit shapes are rejected the same way.
function rejectCriticalHeader(header: Record<string, unknown>): void {
  if (!Object.prototype.hasOwnProperty.call(header, "crit")) return;
  const crit = header["crit"];
  const malformed = () =>
    jwtError(
      "critical header parameter is malformed",
      errTokenUnverifiable,
    );
  if (!Array.isArray(crit) || crit.length === 0) throw malformed();
  for (const name of crit) {
    if (
      typeof name !== "string" ||
      name === "" ||
      name === "crit" ||
      name === "alg" ||
      name === "typ" ||
      name === "cty" ||
      !Object.prototype.hasOwnProperty.call(header, name)
    ) {
      throw malformed();
    }
    throw jwtError(
      `critical header parameter "${name}" is not understood`,
      errTokenUnverifiable,
    );
  }
}

export async function decodeAndExtractJWTToken(
  secret: string,
  tokenString: string,
  options?: { clock?: Clock; nowNs?: bigint },
): Promise<JwtToken> {
  const segments = tokenString.split(".");
  if (segments.length !== 3) {
    throw jwtError(
      "token contains an invalid number of segments",
      errTokenMalformed,
    );
  }
  const [headerSegment, claimsSegment, signatureSegment] = segments;
  // Go order: header parse, claims parse, alg lookup, valid-methods
  // check, signature decode, signature verification, then claims
  // validation. The crit rejection sits with the alg checks, before
  // any claim is trusted.
  const header = decodeJsonObjectSegment(headerSegment, "header");
  const claims = decodeJsonObjectSegment(claimsSegment, "claim");

  const alg = header["alg"];
  if (typeof alg !== "string") {
    throw jwtError(
      "signing method (alg) is unspecified",
      errTokenUnverifiable,
    );
  }
  if (!knownSigningMethods.has(alg)) {
    throw jwtError(
      "signing method (alg) is unavailable",
      errTokenUnverifiable,
    );
  }
  if (alg === "none") {
    throw jwtError("", errTokenSignatureInvalid, errNoneSignatureTypeNotAllowed);
  }
  if (alg !== "HS256") {
    // The recorded pin, with Go's WithValidMethods message shape.
    throw jwtError(
      `signing method ${alg} is invalid`,
      errTokenSignatureInvalid,
    );
  }
  rejectCriticalHeader(header);

  let signature: Uint8Array;
  try {
    signature = base64RawUrlDecode(signatureSegment);
  } catch (err) {
    throw jwtError(
      "could not base64 decode signature",
      errTokenMalformed,
      err,
    );
  }
  const key = await importHmacKey(secret);
  const signingInput = `${headerSegment}.${claimsSegment}`;
  const verified = await crypto.subtle.verify(
    "HMAC",
    key,
    signature as BufferSource,
    utf8Bytes(signingInput) as BufferSource,
  );
  if (!verified) {
    throw jwtError("", errTokenSignatureInvalid, errSignatureInvalid);
  }

  // Claims validation collects every failure, as Go's Validator
  // does, and joins them under ErrTokenInvalidClaims: an expired
  // token that is also not yet valid reports both, in exp-then-nbf
  // order. iat is never looked at (parity).
  const nowNs = options?.nowNs ?? (options?.clock ?? systemClock).nowWallNs();
  const failures: unknown[] = [];
  let expSeconds: bigint | null = null;
  try {
    expSeconds = numericDateSeconds(claims, "exp");
  } catch (err) {
    failures.push(err);
  }
  if (failures.length === 0) {
    if (expSeconds === null) {
      failures.push(
        jwtError("exp claim is required", errTokenRequiredClaimMissing),
      );
    } else if (nowNs >= expSeconds * 1_000_000_000n) {
      // Expired when exp <= now, compared in nanoseconds against
      // the truncated whole second (Go: exp == now is expired).
      failures.push(errTokenExpired);
    }
  }
  let nbfSeconds: bigint | null = null;
  try {
    nbfSeconds = numericDateSeconds(claims, "nbf");
  } catch (err) {
    failures.push(err);
  }
  if (
    nbfSeconds !== null &&
    nowNs < nbfSeconds * 1_000_000_000n
  ) {
    failures.push(errTokenNotValidYet);
  }
  if (failures.length > 0) {
    throw jwtError(
      "",
      errTokenInvalidClaims,
      failures.length === 1 ? failures[0] : joinErrors(...failures),
    );
  }

  return { header, claims, valid: true };
}
