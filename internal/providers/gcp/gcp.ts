// Port of internal/providers/gcp/gcp.go.
//
// No Google SDK dependency is added: V4 signed URLs are implemented here
// (GOOG4-RSA-SHA256 canonical request verified against the Go storage
// SDK's signature; RSA signing is a WebCrypto boundary, so signedUrl is
// async). The storage data-plane client sits behind the GcsClient seam.
// TODO(port): GCS object operations behind the GcsClient seam (OAuth2 +
// JSON/XML REST), Application Default Credentials beyond
// GOOGLE_APPLICATION_CREDENTIALS_B64 (metadata server, gcloud ADC file),
// or a recorded dependency decision for a Google SDK

import { getEnv } from "../../../config/config.ts";
import { sha256Hex } from "../../gostd/crypto_sha256.ts";
import { base64StdDecode } from "../../gostd/encoding_base64.ts";
import { jsonUnmarshal } from "../../gostd/encoding_json.ts";
import { bytesToHex } from "../../gostd/crypto_sha256.ts";
import { sprintf } from "../../gostd/fmt.ts";
import { pathEscape, queryEscape } from "../../gostd/net_url.ts";
import { utf8Bytes } from "../../gostd/strings.ts";
import { formatRFC3339Nano } from "../../gostd/time.ts";
import { systemClock, type Clock } from "../../types/clock.ts";
import { PortError } from "../../types/errors.ts";

// GcsClient is the storage.Client surface this package hands out:
// resolved credential material for the objectstore shard to build on.
export interface GcsClient {
  // Raw credentials JSON bytes, or null for Application Default
  // Credentials (option.WithCredentialsJSON absent in Go).
  credentialsJson: Uint8Array | null;
}

export interface GcpProviderDeps {
  clock?: Clock;
  newClient?: (credentialsJson: Uint8Array | null) => GcsClient;
}

let deps: Required<GcpProviderDeps> = {
  clock: systemClock,
  newClient: (credentialsJson) => ({ credentialsJson }),
};

export function initGcpProvider(next: GcpProviderDeps): void {
  deps = {
    clock: next.clock ?? systemClock,
    newClient: next.newClient ?? ((credentialsJson) => ({ credentialsJson })),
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
  });
  if (c.clientEmail === "" || c.privateKey === "") {
    throw new PortError("credentials missing client_email or private_key");
  }
  return c;
}

// pemToDer extracts the DER body of a PKCS#8 PEM private key the way Go's
// storage signer accepts it (it parses with x509.ParsePKCS8PrivateKey
// after pem.Decode; a PKCS#1 "RSA PRIVATE KEY" block is also accepted by
// the SDK's fallback).
export function pemToDer(pem: string): Uint8Array {
  const match = pem.match(
    /-----BEGIN (?:RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END (?:RSA )?PRIVATE KEY-----/,
  );
  if (match === null) {
    throw new PortError("private key is not a PEM block");
  }
  return base64StdDecode(match[1].replace(/\s/g, ""));
}

function formatGoogDate(unixNanos: bigint): { googDate: string; dateStamp: string } {
  const seconds = unixNanos / 1_000_000_000n;
  const rfc3339 = formatRFC3339Nano(seconds * 1_000_000_000n);
  const googDate = rfc3339.replace(/[-:]/g, "");
  return { googDate, dateStamp: googDate.slice(0, 8) };
}

// signedUrl is storage.SignedURL with SigningSchemeV4. expiresNs is Go's
// time.Duration; the SDK truncates the remaining lifetime to whole
// seconds for X-Goog-Expires.
export async function signedUrl(
  bucket: string,
  key: string,
  method: string,
  contentType: string,
  expiresNs: bigint,
): Promise<string> {
  const creds = loadGoogleCreds();
  const nowNs = deps.clock.nowWallNs();
  const { googDate, dateStamp } = formatGoogDate(nowNs);
  const expiresSeconds = Number(expiresNs / 1_000_000_000n);
  const credentialScope = `${dateStamp}/auto/storage/goog4_request`;
  const signedHeaders = contentType !== "" ? "content-type;host" : "host";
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
    "/" +
    pathEscape(bucket) +
    "/" +
    key.split("/").map((segment) => pathEscape(segment)).join("/");
  const canonicalHeaders =
    (contentType !== "" ? `content-type:${contentType}\n` : "") +
    "host:storage.googleapis.com\n";
  const canonicalRequest = [
    method,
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
  const der = pemToDer(privateKeyPem);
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

