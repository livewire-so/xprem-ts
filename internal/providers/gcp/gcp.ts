// Port of internal/providers/gcp/gcp.go.
//
// No Google SDK dependency is added: V4 signed URLs are implemented here
// (GOOG4-RSA-SHA256 canonical request verified against the Go storage
// SDK's signature; RSA signing is a WebCrypto boundary, so signedUrl is
// async). The storage data-plane client sits behind the GcsClient seam.
// TODO(port): GCS object operations behind the GcsClient seam (OAuth2 +
// JSON/XML REST), Application Default Credentials beyond
// GOOGLE_APPLICATION_CREDENTIALS_B64 (metadata server, gcloud ADC file),
// or a recorded dependency decision for a Google SDK. Until the seam is
// injected, getClient fails closed instead of handing out a placeholder
// client that only fails at first use.

import { getEnv } from "../../../config/config.ts";
import { sha256Hex } from "../../gostd/crypto_sha256.ts";
import { base64StdDecode } from "../../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { bytesToHex } from "../../gostd/crypto_sha256.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { queryEscape } from "../../gostd/net_url.ts";
import { fields, utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano } from "../../gostd/time.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { PortError } from "../../types/errors.ts";

// GcsClient is the storage.Client surface this package hands out. The
// credentials JSON carries the service-account private key, so it is
// held in a private field and never exposed as a readable property:
// callers get hasCredentials only, and the objectstore shard must take
// a signing/token method here when it lands, not the raw JSON.
// TODO(port): credential-consuming operations on GcsClient (objectstore
// shard), without re-exposing the raw credentials JSON
export class GcsClient {
  #credentialsJson: Uint8Array | null;

  constructor(credentialsJson: Uint8Array | null) {
    // Copy: the caller must not retain a mutable alias to the key bytes.
    this.#credentialsJson =
      credentialsJson === null ? null : new Uint8Array(credentialsJson);
  }

  // True when explicit credentials JSON was supplied; false is
  // Application Default Credentials (option.WithCredentialsJSON absent
  // in Go).
  get hasCredentials(): boolean {
    return this.#credentialsJson !== null;
  }
}

function unimplementedClient(): GcsClient {
  throw new PortError(
    "TODO(port): GCS data-plane client is not implemented; inject " +
      "newClient through initGcpProvider (stage-5 integration)",
  );
}

export interface GcpProviderDeps {
  clock?: Clock;
  newClient?: (credentialsJson: Uint8Array | null) => GcsClient;
}

let deps: Required<GcpProviderDeps> = {
  clock: systemClock,
  newClient: unimplementedClient,
};

export function initGcpProvider(next: GcpProviderDeps): void {
  deps = {
    clock: next.clock ?? systemClock,
    newClient: next.newClient ?? unimplementedClient,
  };
  gcsClient = null;
  gcsClientErr = null;
  gcsClientInitialized = false;
}

export function gcpProviderClock(): Clock {
  return deps.clock;
}

let gcsClient: GcsClient | null = null;
let gcsClientErr: PortError | null = null;
let gcsClientInitialized = false;

export function getClient(): GcsClient {
  if (!gcsClientInitialized) {
    gcsClientInitialized = true;
    try {
      const credentialsJson = clientOptions();
      try {
        gcsClient = deps.newClient(credentialsJson);
      } catch (err) {
        throw new PortError(
          sprintf(
            "error initializing GCS client: %v",
            err instanceof Error ? err.message : String(err),
          ),
          { causes: [err] },
        );
      }
    } catch (err) {
      gcsClientErr =
        err instanceof PortError
          ? err
          : new PortError(String(err), { causes: [err] });
    }
  }
  if (gcsClientErr !== null) {
    throw gcsClientErr;
  }
  return gcsClient as GcsClient;
}

// clientOptions authenticates with GOOGLE_APPLICATION_CREDENTIALS_B64 when
// it is set, and with Application Default Credentials otherwise. Returns
// the credentials JSON bytes, or null for ADC.
export function clientOptions(): Uint8Array | null {
  const b64Creds = getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64");
  if (b64Creds === "") {
    return null;
  }
  try {
    return base64StdDecode(b64Creds);
  } catch (err) {
    throw new PortError(
      sprintf(
        "error decoding GOOGLE_APPLICATION_CREDENTIALS_B64: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
}

export class GoogleCreds {
  clientEmail = "";
  privateKey = "";
  // token_uri / private_key_id from the service-account JSON; the JWT
  // exchange in secretmanager.ts honors both (aud + kid) the way the Go
  // oauth2 library does.
  tokenUri = "";
  privateKeyId = "";
  // Credential "type" field ("service_account", "authorized_user", ...).
  type = "";

  constructor(init?: Partial<GoogleCreds>) {
    Object.assign(this, init);
  }
}

export function loadGoogleCreds(): GoogleCreds {
  const b64Creds = getEnv("GOOGLE_APPLICATION_CREDENTIALS_B64");
  if (b64Creds === "") {
    throw new PortError("GOOGLE_APPLICATION_CREDENTIALS_B64 not set");
  }
  let creds: Uint8Array;
  try {
    creds = base64StdDecode(b64Creds);
  } catch (err) {
    throw new PortError(
      sprintf(
        "failed to decode GOOGLE_APPLICATION_CREDENTIALS_B64: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = jsonUnmarshal(creds) as Record<string, unknown>;
  } catch (err) {
    throw new PortError(
      sprintf(
        "parse GOOGLE_APPLICATION_CREDENTIALS: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  const c = new GoogleCreds({
    clientEmail:
      typeof parsed["client_email"] === "string" ? parsed["client_email"] : "",
    privateKey:
      typeof parsed["private_key"] === "string" ? parsed["private_key"] : "",
    tokenUri:
      typeof parsed["token_uri"] === "string" ? parsed["token_uri"] : "",
    privateKeyId:
      typeof parsed["private_key_id"] === "string"
        ? parsed["private_key_id"]
        : "",
    type: typeof parsed["type"] === "string" ? parsed["type"] : "",
  });
  // TODO(port): an authorized_user credentials JSON (client_id /
  // client_secret / refresh_token, no client_email/private_key) is
  // accepted by the Go SDK through clientOptions but cannot sign URLs
  // or mint JWTs here; it fails the check below exactly as Go's
  // loadGoogleCreds does. The refresh-token flow belongs to the ADC
  // work in secretmanager.ts.
  if (c.clientEmail === "" || c.privateKey === "") {
    throw new PortError("credentials missing client_email or private_key");
  }
  return c;
}

// parsePemPrivateKey extracts the DER body and label of a PEM private
// key. The BEGIN/END labels must match.
function parsePemPrivateKey(pem: string): { label: string; der: Uint8Array } {
  const match = pem.match(
    /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----/,
  );
  if (match === null) {
    throw new PortError("private key is not a PEM block");
  }
  return {
    label: match[1],
    der: base64StdDecode(match[2].replace(/\s/g, "")),
  };
}

// pemToDer returns the DER body exactly as encoded (PKCS#8 for a
// "PRIVATE KEY" block, PKCS#1 for an "RSA PRIVATE KEY" block).
export function pemToDer(pem: string): Uint8Array {
  return parsePemPrivateKey(pem).der;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) {
    bytes.unshift(n & 0xff);
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  const length = derLength(content.length);
  const out = new Uint8Array(1 + length.length + content.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.length);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// pemToPkcs8Der returns PKCS#8 DER for WebCrypto importKey. A PKCS#1
// "RSA PRIVATE KEY" block is wrapped the way Go's signer accepts it
// (x509.ParsePKCS1PrivateKey fallback in the storage SDK): SEQUENCE {
// INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING(pkcs1) }.
export function pemToPkcs8Der(pem: string): Uint8Array {
  const { label, der } = parsePemPrivateKey(pem);
  if (label === "PRIVATE KEY") {
    return der;
  }
  const version = derTlv(0x02, new Uint8Array([0]));
  // OID 1.2.840.113549.1.1.1 (rsaEncryption) + NULL parameters.
  const algorithm = derTlv(
    0x30,
    concatBytes([
      derTlv(
        0x06,
        new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]),
      ),
      derTlv(0x05, new Uint8Array(0)),
    ]),
  );
  return derTlv(
    0x30,
    concatBytes([version, algorithm, derTlv(0x04, der)]),
  );
}

function formatGoogDate(unixNanos: bigint): { googDate: string; dateStamp: string } {
  const seconds = unixNanos / 1_000_000_000n;
  const rfc3339 = formatRFC3339Nano(seconds * 1_000_000_000n);
  const googDate = rfc3339.replace(/[-:]/g, "");
  return { googDate, dateStamp: googDate.slice(0, 8) };
}

// pathEncodeV4 is the storage SDK's V4 path encoding: each segment is
// QueryEscape'd (sub-delims like + ! ' ( ) * , ; = @ all escape, unlike
// PathEscape which leaves most of them literal), then the "+" that
// QueryEscape produced for a space becomes %20. A literal "+" in the
// key therefore signs as %2B: "a+b.png" -> "a%2Bb.png".
export function pathEncodeV4(path: string): string {
  return path
    .split("/")
    .map((segment) => queryEscape(segment).replaceAll("+", "%20"))
    .join("/");
}

// signedUrl is storage.SignedURL with SigningSchemeV4. expiresNs is Go's
// time.Duration; the wrapper passes time.Now().Add(expires) and the SDK
// truncates the remaining lifetime to whole seconds for X-Goog-Expires,
// which for a positive duration is the truncation below.
export async function signedUrl(
  bucket: string,
  key: string,
  method: string,
  contentType: string,
  expiresNs: bigint,
): Promise<string> {
  const creds = loadGoogleCreds();
  // The Go storage SDK uppercases the method and accepts only these
  // five for V4 signed URLs; anything else is an error, never signed.
  const normalizedMethod = method.toUpperCase();
  if (
    !["DELETE", "GET", "HEAD", "POST", "PUT"].includes(normalizedMethod)
  ) {
    throw new PortError(
      sprintf("storage: method %q is not supported for signed URLs", method),
    );
  }
  // V4 signatures are valid for at most seven days (X-Goog-Expires
  // <= 604800); the SDK rejects a later expiry instead of signing it.
  if (expiresNs > 7n * 24n * 60n * 60n * 1_000_000_000n) {
    throw new PortError(
      "storage: V4 signed URL expiration must be no more than 7 days",
    );
  }
  // strings.Fields + join: runs of whitespace in the content type
  // collapse to one space before signing (the SDK canonicalizes the
  // signed header value this way); an all-whitespace type signs no
  // content-type header at all.
  const normalizedContentType = fields(contentType).join(" ");
  const nowNs = deps.clock.nowWallNs();
  const { googDate, dateStamp } = formatGoogDate(nowNs);
  const expiresSeconds = Number(expiresNs / 1_000_000_000n);
  const credentialScope = `${dateStamp}/auto/storage/goog4_request`;
  const signedHeaders =
    normalizedContentType !== "" ? "content-type;host" : "host";
  const queryParams: [string, string][] = [
    ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
    ["X-Goog-Credential", `${creds.clientEmail}/${credentialScope}`],
    ["X-Goog-Date", googDate],
    ["X-Goog-Expires", String(expiresSeconds)],
    ["X-Goog-SignedHeaders", signedHeaders],
  ];
  const canonicalQuery = [...queryParams]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
  const canonicalUri =
    "/" + pathEncodeV4(bucket) + "/" + pathEncodeV4(key);
  const canonicalHeaders =
    (normalizedContentType !== ""
      ? `content-type:${normalizedContentType}\n`
      : "") + "host:storage.googleapis.com\n";
  const canonicalRequest = [
    normalizedMethod,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "GOOG4-RSA-SHA256",
    googDate,
    credentialScope,
    sha256Hex(utf8Bytes(canonicalRequest)),
  ].join("\n");
  const signature = await signRsaSha256Hex(creds.privateKey, stringToSign);
  // The SDK emits the query in alphabetical order with X-Goog-Signature
  // between X-Goog-Expires and X-Goog-SignedHeaders.
  const finalParams: [string, string][] = [
    ...queryParams.slice(0, 4),
    ["X-Goog-Signature", signature],
    queryParams[4],
  ];
  const query = finalParams
    .map(([k, v]) => `${queryEscape(k)}=${queryEscape(v)}`)
    .join("&");
  return `https://storage.googleapis.com${canonicalUri}?${query}`;
}

async function signRsaSha256Hex(
  privateKeyPem: string,
  data: string,
): Promise<string> {
  const der = pemToPkcs8Der(privateKeyPem);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      der as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (err) {
    throw new PortError(
      sprintf(
        "signing URL: %v",
        err instanceof Error ? err.message : String(err),
      ),
      { causes: [err] },
    );
  }
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    utf8Bytes(data) as BufferSource,
  );
  return bytesToHex(new Uint8Array(signature));
}

