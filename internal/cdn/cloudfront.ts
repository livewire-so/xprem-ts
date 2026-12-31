// Port of internal/cdn/cloudfront.go. Signing is a pure
// implementation of the AWS SDK's canned-policy URL signer (no AWS
// SDK): policy JSON with HTML escaping off, RSA PKCS#1 v1.5 over
// SHA-1 (the SDK default), CloudFront's base64 alphabet (+ -> -,
// = -> _, / -> ~), Policy/Signature/Key-Pair-Id query parameters.

import { configLogger, getEnv } from "../../config/config.ts";
import { parseRSAPrivateKeyPEM, type RsaPrivateKey } from "../crypto/crypto.ts";
import { base64StdDecode, base64StdEncode } from "../gostd/encoding_base64.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { parseUrl, parseQuery } from "../gostd/net_url.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";
import {
  bucketKeys,
  cdnClock,
  cdnDeps,
  type CDN,
  type CloudfrontKeySource,
} from "./cdn.ts";

function getCloudfrontDomain(): string {
  let domain = getEnv("CLOUDFRONT_DOMAIN");
  // The AWS SDK URL signer requires a scheme; tolerate the bare
  // domain shown in the documentation examples.
  if (
    domain !== "" &&
    !domain.startsWith("http://") &&
    !domain.startsWith("https://")
  ) {
    domain = "https://" + domain;
  }
  return domain;
}

function getCloudfrontKeyPairId(): string {
  return getEnv("CLOUDFRONT_KEY_PAIR_ID");
}

let cloudfrontSourceMismatchLogged = false;

export function resetCloudfrontForTest(): void {
  cloudfrontSourceMismatchLogged = false;
}

function warnCloudfrontSourceMismatch(
  mode: string,
  selectedEmpty: boolean,
  otherSet: boolean,
): void {
  if (!selectedEmpty || !otherSet || cloudfrontSourceMismatchLogged) {
    return;
  }
  cloudfrontSourceMismatchLogged = true;
  configLogger().printf(
    "KEYS_STORAGE_TYPE=%s selects an empty CloudFront private key source while another CloudFront key variable is set; the other variable is ignored and the CloudFront CDN stays disabled",
    mode,
  );
}

function decodeB64(b64: string): string {
  if (b64 === "") {
    return "";
  }
  try {
    return stringFromUtf8(base64StdDecode(b64));
  } catch (err) {
    configLogger().printf(
      "Failed to decode base64 key: %v",
      err instanceof Error ? err.message : err,
    );
    return "";
  }
}

// The default key source reproduces keyStore.GetPrivateCloudfrontKey
// / HasPrivateCloudfrontKey env selection. The Secrets Manager and
// PEM-file reads are seams: absent, they read as "" — which keeps
// CloudFront selected-but-failing for a configured secret, exactly
// as a denied secret does in Go, instead of silently falling
// through to another CDN mode.
const defaultCloudfrontKeySource: CloudfrontKeySource = {
  getPrivateCloudfrontKey(): string {
    const secretId = getEnv("AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID");
    const b64 = getEnv("PRIVATE_CLOUDFRONT_KEY_B64");
    const path = getEnv("PRIVATE_CLOUDFRONT_KEY_PATH");
    const mode = getEnv("KEYS_STORAGE_TYPE");
    switch (mode) {
      case "aws-secrets-manager":
        warnCloudfrontSourceMismatch(mode, secretId === "", b64 !== "" || path !== "");
        if (secretId === "") {
          return "";
        }
        return cdnDeps().fetchSecret?.(secretId) ?? "";
      case "environment":
        warnCloudfrontSourceMismatch(mode, b64 === "", secretId !== "" || path !== "");
        return decodeB64(b64);
      case "local":
        warnCloudfrontSourceMismatch(mode, path === "", secretId !== "" || b64 !== "");
        return path === "" ? "" : (cdnDeps().readPemFile?.(path) ?? "");
    }
    if (secretId !== "") {
      return cdnDeps().fetchSecret?.(secretId) ?? "";
    }
    if (b64 !== "") {
      return decodeB64(b64);
    }
    if (path !== "") {
      return cdnDeps().readPemFile?.(path) ?? "";
    }
    return "";
  },
  hasPrivateCloudfrontKey(): boolean {
    // A key kept in AWS Secrets Manager counts as present without
    // reading it: the CDN is chosen once per process, so an
    // unreadable secret would otherwise disable CloudFront until
    // the next restart.
    const mode = getEnv("KEYS_STORAGE_TYPE");
    if (
      mode !== "environment" &&
      mode !== "local" &&
      getEnv("AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID") !== ""
    ) {
      return true;
    }
    return this.getPrivateCloudfrontKey() !== "";
  },
};

function cloudfrontKeySource(): CloudfrontKeySource {
  return cdnDeps().cloudfrontKey ?? defaultCloudfrontKeySource;
}

export class CloudfrontCDN implements CDN {
  isCdnAvailable(): boolean {
    const domain = getCloudfrontDomain();
    const keyPairId = getCloudfrontKeyPairId();
    return (
      cloudfrontKeySource().hasPrivateCloudfrontKey() &&
      domain !== "" &&
      keyPairId !== ""
    );
  }

  async computeRedirectionUrlForAsset(
    appId: string,
    branch: string,
    runtimeVersion: string,
    updateId: string,
    asset: string,
  ): Promise<string> {
    // Must match the v2 bucket layout exactly, if the CloudFront
    // origin is an S3 bucket, the object sits at
    // {BUCKET_KEY_PREFIX}{appId}/{branch}/… Operators using
    // BUCKET_KEY_PREFIX must NOT also configure a CloudFront Origin
    // Path equal to the prefix; the path is part of the signed
    // resource and would be applied twice.
    const endpoint =
      bucketKeys().resolveKeyPrefix() +
      sprintf("%s/%s/%s/%s/%s", appId, branch, runtimeVersion, updateId, asset);
    return this.signObjectKey(endpoint);
  }

  async computeRedirectionUrlForBlob(
    appId: string,
    hash: string,
  ): Promise<string> {
    return this.signObjectKey(
      bucketKeys().resolveKeyPrefix() + bucketKeys().blobObjectKey(appId, hash),
    );
  }

  async computeRedirectionUrlForPatch(
    appId: string,
    branch: string,
    targetUpdateUUID: string,
    sourceUpdateUUID: string,
  ): Promise<string> {
    return this.signObjectKey(
      bucketKeys().resolveKeyPrefix() +
        bucketKeys().bsDiffObjectKey(appId, branch, targetUpdateUUID, sourceUpdateUUID),
    );
  }

  private async signObjectKey(endpoint: string): Promise<string> {
    const domain = getCloudfrontDomain();
    const keyPairId = getCloudfrontKeyPairId();
    const privateCloudfrontCert =
      cloudfrontKeySource().getPrivateCloudfrontKey();

    if (domain === "" || keyPairId === "" || privateCloudfrontCert === "") {
      throw new PortError("CloudFront configuration is incomplete");
    }

    let privateKey: RsaPrivateKey;
    try {
      privateKey = await getSigner(privateCloudfrontCert);
    } catch (err) {
      // Go wraps twice: getSigner and this caller both prefix
      // "error parsing private key".
      throw errorf("error parsing private key: %w", err);
    }

    const resource = sprintf("%s/%s", domain, endpoint);
    const expiresNs =
      cdnClock().nowWallNs() + 10n * 60n * 1_000_000_000n;
    return signWithCannedPolicy(resource, keyPairId, privateKey, expiresNs);
  }
}

// getSigner parses PKCS#8 or PKCS#1 PEM (the crypto port dispatches
// on DER structure, as Go's two-step load does).
async function getSigner(key: string): Promise<RsaPrivateKey> {
  try {
    return await parseRSAPrivateKeyPEM(key);
  } catch (err) {
    throw errorf("error parsing private key: %w", err);
  }
}

// cleanUrlScheme is the SDK's: split on the first "://", strip one
// "*" from the scheme, lowercase it.
function cleanUrlScheme(u: string): [string, string] {
  const index = u.indexOf("://");
  if (index < 0) {
    throw new PortError("invalid URL, missing scheme and domain/path");
  }
  const scheme = u.slice(0, index).replace("*", "");
  const cleaned = `${scheme}://${u.slice(index + 3)}`;
  return [scheme.toLowerCase(), cleaned];
}

const illegalQueryParams = ["Expires", "Policy", "Signature", "Key-Pair-Id"];

function validateUrl(u: string): void {
  let parsed;
  try {
    parsed = parseUrl(u);
  } catch (err) {
    throw errorf("unable to parse URL, err: %s", err instanceof Error ? err.message : err);
  }
  if (parsed.scheme === "") {
    throw new PortError(sprintf("URL missing valid scheme, %s", u));
  }
  const { values: query } = parseQuery(parsed.rawQuery);
  for (const param of illegalQueryParams) {
    if (query.has(param)) {
      throw new PortError(
        sprintf("%s cannot be a query parameter for a signed URL", param),
      );
    }
  }
}

// awsEscapeEncoded replaces the base64 characters CloudFront does
// not allow in a query value.
function awsEscapeEncoded(encoded: string): string {
  return encoded
    .replaceAll("+", "-")
    .replaceAll("=", "_")
    .replaceAll("/", "~");
}

// jsonQuoteNoHtmlEscape is encoding/json with SetEscapeHTML(false)
// for an ASCII string (the policy validator rejects non-ASCII
// resources before this runs).
function jsonQuoteNoHtmlEscape(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"' || ch === "\\") {
      out += "\\" + ch;
    } else if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else if (code < 0x20) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else {
      out += ch;
    }
  }
  return out + '"';
}

async function signWithCannedPolicy(
  rawUrl: string,
  keyPairId: string,
  privateKey: RsaPrivateKey,
  expiresNs: bigint,
): Promise<string> {
  const [scheme, cleanedUrl] = cleanUrlScheme(rawUrl);
  validateUrl(cleanedUrl);

  // Policy.Validate: the resource must be ASCII.
  for (const ch of rawUrl) {
    if ((ch.codePointAt(0) as number) > 0x7f) {
      throw new PortError(
        sprintf(
          "unable to sign resource, [%s]. Resources must only contain ascii characters. Hostnames with unicode should be encoded as Punycode, (e.g. golang.org/x/net/idna), and URL unicode path/query characters should be escaped.",
          rawUrl,
        ),
      );
    }
  }

  const epochSeconds = expiresNs / 1_000_000_000n;
  const jsonPolicy =
    `{"Statement":[{"Resource":${jsonQuoteNoHtmlEscape(rawUrl)},` +
    `"Condition":{"DateLessThan":{"AWS:EpochTime":${epochSeconds}}}}]}`;
  const b64Policy = awsEscapeEncoded(
    base64StdEncode(utf8Bytes(jsonPolicy)),
  );

  // The crypto port imports keys bound to SHA-256; CloudFront's
  // default hash is SHA-1, so re-import the same PKCS#8 DER.
  const sha1Key = await crypto.subtle.importKey(
    "pkcs8",
    privateKey.pkcs8Der as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      sha1Key,
      utf8Bytes(jsonPolicy) as BufferSource,
    ),
  );
  const b64Signature = awsEscapeEncoded(base64StdEncode(signature));

  const pred = cleanedUrl.includes("?") ? "&" : "?";
  let signedUrl =
    cleanedUrl +
    pred +
    `Policy=${b64Policy}&Signature=${b64Signature}&Key-Pair-Id=${keyPairId}`;
  if (scheme === "rtmp") {
    const parsed = parseUrl(signedUrl);
    signedUrl = parsed.path.replace(/^\/+/, "");
    if (parsed.rawQuery !== "") {
      signedUrl += "?" + parsed.rawQuery;
    }
  }
  return signedUrl;
}
