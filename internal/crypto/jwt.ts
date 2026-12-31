// Port of jwt.go (HS256 minting) with the recorded intentional
// divergence on verification (PORTING.md section 9, MAPPING.tsv):
// alg is pinned to HS256 and exp is required at every site, where
// Go's bare ParseWithClaims accepts HS384/HS512 and exp-less
// tokens. Leeway stays at Go's zero, iat is not time-validated
// (parity), and aud is not checked here (call sites do). HMAC
// comparison is constant-time via subtle.verify.

import {
  base64RawUrlDecode,
  base64RawUrlEncode,
} from "../gostd/encoding_base64.ts";
import { jsonQuote, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { stringCompare, utf8Bytes } from "../gostd/strings.ts";
import { type Clock, systemClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";

export type JwtClaims = Record<string, unknown>;

export interface JwtToken {
  header: Record<string, unknown>;
  claims: JwtClaims;
  valid: true;
}

const jwtHeaderJson = '{"alg":"HS256","typ":"JWT"}';

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    utf8Bytes(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

// Go encoding/json encoding of a MapClaims value: map keys sorted
// bytewise, HTML escaping, Go number formatting. Struct claims are
// marshaled by their generated marshal functions (D-21) and passed
// as a pre-encoded JSON string, used verbatim so field order and
// omitempty stay exactly as Go emitted them.
function encodeClaimsValue(value: unknown): string {
  if (value === null) return "null";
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
      if (Array.isArray(value)) {
        return `[${value.map(encodeClaimsValue).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort(stringCompare);
      const parts = keys.map(
        (key) => `${jsonQuote(key)}:${encodeClaimsValue(record[key])}`,
      );
      return `{${parts.join(",")}}`;
    }
    default:
      throw new PortError(`json: unsupported type: ${typeof value}`);
  }
}

// Go encoding/json float64 formatting: shortest round-trip decimal,
// exponent form outside [1e-6, 1e21), cleaned exponent (e-9, not
// e-09). Integers within float64 exactness print without a decimal
// point, which is how jwt NumericDate seconds marshal.
function formatGoJsonNumber(value: number): string {
  if (value === 0) return "0";
  const absolute = Math.abs(value);
  if (absolute >= 1e-6 && absolute < 1e21) {
    // JS decimal form matches Go's shortest form in this range,
    // except JS switches to exponent at 1e21 only, same as Go.
    return String(value);
  }
  // Exponent form: JS gives "1e-7"/"1.5e+21"; Go gives "1e-7"/
  // "1.5e+21" with the exponent cleaned of leading zeros. JS already
  // emits no leading zero in the exponent.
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
    claimsJson = encodeClaimsValue(claims);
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

function decodeJsonObjectSegment(segment: string, what: string): Record<string, unknown> {
  let bytes: Uint8Array;
  try {
    bytes = base64RawUrlDecode(segment);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`token is malformed: could not base64 decode ${what}: ${detail}`, {
      causes: [err],
    });
  }
  let parsed: unknown;
  try {
    parsed = jsonUnmarshal(bytes);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PortError(`token is malformed: could not JSON decode ${what}: ${detail}`, {
      causes: [err],
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PortError(`token is malformed: ${what} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

// NumericDate claims are seconds; Go jwt truncates fractional
// seconds toward zero before comparing.
function numericDateSeconds(claims: JwtClaims, name: string): number | null {
  const value = claims[name];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PortError(
      `token has invalid claims: invalid type for claim: ${name} is invalid`,
    );
  }
  return Math.trunc(value);
}

export async function decodeAndExtractJWTToken(
  secret: string,
  tokenString: string,
  options?: { clock?: Clock; nowNs?: bigint },
): Promise<JwtToken> {
  const segments = tokenString.split(".");
  if (segments.length !== 3) {
    throw new PortError(
      "token is malformed: token contains an invalid number of segments",
    );
  }
  const [headerSegment, claimsSegment, signatureSegment] = segments;
  // Go order: header parse, claims parse, alg check, signature
  // verification, then claims validation.
  const header = decodeJsonObjectSegment(headerSegment, "header");
  const claims = decodeJsonObjectSegment(claimsSegment, "claims");

  const alg = header["alg"];
  if (alg === undefined || alg === null || alg === "") {
    throw new PortError("token is unverifiable: signing method (alg) is unspecified");
  }
  if (alg === "none") {
    throw new PortError(
      "token signature is invalid: token is unverifiable: 'none' signature type is not allowed",
    );
  }
  if (alg !== "HS256") {
    throw new PortError(
      `token signature is invalid: signing method ${String(alg)} is invalid`,
    );
  }

  let signature: Uint8Array;
  try {
    signature = base64RawUrlDecode(signatureSegment);
  } catch {
    throw new PortError("token signature is invalid: signature is invalid");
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
    throw new PortError("token signature is invalid: signature is invalid");
  }

  const nowNs = options?.nowNs ?? (options?.clock ?? systemClock).nowWallNs();
  const expSeconds = numericDateSeconds(claims, "exp");
  if (expSeconds === null) {
    throw new PortError(
      "token has invalid claims: token is missing required claim: exp claim is required",
    );
  }
  // Expired when exp <= now, compared in nanoseconds against the
  // truncated whole second (Go: exp == now is already expired).
  if (nowNs >= BigInt(expSeconds) * 1_000_000_000n) {
    throw new PortError("token has invalid claims: token is expired");
  }
  const nbfSeconds = numericDateSeconds(claims, "nbf");
  if (nbfSeconds !== null && nowNs < BigInt(nbfSeconds) * 1_000_000_000n) {
    throw new PortError("token has invalid claims: token is not valid yet");
  }
  // iat type is checked like Go's MapClaims getter path only when
  // present and non-numeric; its value is never time-validated.
  numericDateSeconds(claims, "iat");

  return { header, claims, valid: true };
}
