// Port of internal/keyStore/keyStore.go, plus the composition-root
// seam for the local key files Go read with os.Open: mirrored code
// has no filesystem (PORTING.md section 15), so the entry point
// injects readFile. Without it, a local key reads as missing and
// every caller fails closed on the empty key.

import type { AppConfig } from "../../config/apps.ts";
import { mainSigningKeyId } from "../../config/apps.ts";
import { configLogger, getEnv } from "../../config/config.ts";
import { base64StdDecode } from "../gostd/encoding_base64.ts";
import { sprintf } from "../gostd/fmt.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import {
  checkSecret as awsCheckSecret,
  fetchSecret as awsFetchSecret,
} from "../providers/aws/aws.ts";
import { readPrivateKey, readPublicKey, readSecret } from "./signing_keys.ts";

export interface KeyStoreDeps {
  // os.Open + io.ReadAll for a PEM file. Errors carry Go's os error
  // text where readPemFile prints them.
  readFile?: (path: string) => Promise<Uint8Array>;
  print?: (line: string) => void;
}

let keyStoreDeps: KeyStoreDeps = {};

export function initKeyStoreDeps(deps: KeyStoreDeps): void {
  keyStoreDeps = deps;
}

export function resetKeyStoreDepsForTest(): void {
  keyStoreDeps = {};
}

function printLine(line: string): void {
  if (keyStoreDeps.print !== undefined) {
    keyStoreDeps.print(line);
  } else {
    console.log(line);
  }
}

// MainPublicKey returns the PEM public half of the app's main signing key,
// in every keys mode. It returns "" when the key is not configured or cannot
// be read.
export async function mainPublicKey(app: AppConfig): Promise<string> {
  try {
    return await readPublicKey(app, mainSigningKeyId, readSecret);
  } catch {
    return "";
  }
}

// MainPrivateKey is MainPublicKey for the private half.
export async function mainPrivateKey(app: AppConfig): Promise<string> {
  try {
    return await readPrivateKey(app, mainSigningKeyId, readSecret);
  } catch {
    return "";
  }
}

// AppKeyAAD binds a mode=database sealed key blob to the app id it belongs to
// and to which half of the pair it is, as AES-GCM additional authenticated data.
//
// Every app seals under the same deployment-wide master key, so without this
// binding any sealed blob decrypts cleanly from any row: a staging dump restored
// over prod, a botched migration, or a future query joining the wrong row would
// hand back a valid-looking key of the wrong app, and the mistake would only
// surface as a signature rejection on every already-installed client. Binding
// makes the unseal fail at the point of the mistake instead.
//
// The value is derived, never stored, it is rebuilt at unseal time from the
// app id of the row the blob was actually read from, which is what makes the
// check meaningful. Changing this format invalidates every existing blob.
export function appKeyAad(appId: string, isPublic: boolean): Uint8Array {
  const half = isPublic ? "public" : "private";
  return utf8Bytes(appId + "|" + half);
}

// ReadDBKeysMasterKey retrieves the 32-byte symmetric master key as raw
// bytes. To avoid the logistical overhead and lack of native OpenSSL standard
// commands for symmetric PEM files, the secret is strictly managed as a standard 44-character Base64 text string.
// It decodes the payload at runtime into its 32 binary bytes, supporting both production
// (AWS Secrets Manager) and local development (flat environment variables) workflows.
// An empty result means no master key is configured or readable; Go
// returns the raw bytes in a string, which a JS string cannot hold.
export async function readDbKeysMasterKey(): Promise<Uint8Array> {
  const secretId = getEnv("AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID");
  if (secretId !== "") {
    const b64Secret = await awsFetchSecret(secretId);
    if (b64Secret === "") {
      return new Uint8Array(0);
    }
    return decodeB64Bytes(b64Secret);
  }
  const b64Env = getEnv("DB_KEYS_MASTER_KEY_B64");
  if (b64Env !== "") {
    return decodeB64Bytes(b64Env);
  }
  return new Uint8Array(0);
}

export async function checkDbKeysMasterKey(): Promise<void> {
  const secretId = getEnv("AWSSM_DB_KEYS_MASTER_KEY_SECRET_ID");
  if (secretId !== "") {
    await awsCheckSecret(secretId);
  }
}

// GetPrivateCloudfrontKey is deployment-global (one CDN per server) so it
// stays on plain env vars and is not part of the per-app config.
//
// When KEYS_STORAGE_TYPE is set it selects the CloudFront key source, the same
// way it selects the Expo key source in stateless mode:
// aws-secrets-manager → AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID,
// environment → PRIVATE_CLOUDFRONT_KEY_B64, local → PRIVATE_CLOUDFRONT_KEY_PATH.
// A source set for a different mode is deliberately ignored (with a one-time
// warning) instead of silently winning over the configured mode.
//
// When KEYS_STORAGE_TYPE is unset the sources are tried in order: AWSSM,
// then B64, then PATH.
export async function getPrivateCloudfrontKey(): Promise<string> {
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
      return awsFetchSecret(secretId);
    case "environment":
      warnCloudfrontSourceMismatch(mode, b64 === "", secretId !== "" || path !== "");
      return decodeB64(b64);
    case "local":
      warnCloudfrontSourceMismatch(mode, path === "", secretId !== "" || b64 !== "");
      return readPemFile(path);
  }
  if (secretId !== "") {
    return awsFetchSecret(secretId);
  }
  if (b64 !== "") {
    return decodeB64(b64);
  }
  if (path !== "") {
    return readPemFile(path);
  }
  return "";
}

// HasPrivateCloudfrontKey counts a key kept in AWS Secrets Manager as present
// without reading it: the CDN is chosen once per process, so an unreadable
// secret would otherwise disable CloudFront until the next restart.
export async function hasPrivateCloudfrontKey(): Promise<boolean> {
  const mode = getEnv("KEYS_STORAGE_TYPE");
  if (
    mode !== "environment" &&
    mode !== "local" &&
    getEnv("AWSSM_CLOUDFRONT_PRIVATE_KEY_SECRET_ID") !== ""
  ) {
    return true;
  }
  return (await getPrivateCloudfrontKey()) !== "";
}

let cloudfrontSourceMismatchOnce = false;

// warnCloudfrontSourceMismatch logs once when KEYS_STORAGE_TYPE selects an
// empty CloudFront key source while another source is set, the exact
// misconfiguration that used to be silently masked by the old
// first-source-wins behavior, and that now disables the CDN.
export function warnCloudfrontSourceMismatch(
  mode: string,
  selectedEmpty: boolean,
  otherSet: boolean,
): void {
  if (!selectedEmpty || !otherSet) {
    return;
  }
  if (!cloudfrontSourceMismatchOnce) {
    cloudfrontSourceMismatchOnce = true;
    configLogger().printf(
      "KEYS_STORAGE_TYPE=%s selects an empty CloudFront private key source while another CloudFront key variable is set; the other variable is ignored and the CloudFront CDN stays disabled",
      mode,
    );
  }
}

export async function readPemFile(path: string): Promise<string> {
  if (path === "") {
    return "";
  }
  const readFile = keyStoreDeps.readFile;
  if (readFile === undefined) {
    printLine(
      sprintf(
        "Error opening key file: open %s: no filesystem is available on this runtime",
        path,
      ),
    );
    return "";
  }
  let content: Uint8Array;
  try {
    content = await readFile(path);
  } catch (err) {
    printLine(
      sprintf(
        "Error opening key file: %v",
        err instanceof Error ? err.message : String(err),
      ),
    );
    return "";
  }
  return stringFromUtf8(content);
}

export function decodeB64Bytes(b64: string): Uint8Array {
  if (b64 === "") {
    return new Uint8Array(0);
  }
  try {
    return base64StdDecode(b64);
  } catch (err) {
    configLogger().printf(
      "Failed to decode base64 key: %v",
      err instanceof Error ? err.message : String(err),
    );
    return new Uint8Array(0);
  }
}

export function decodeB64(b64: string): string {
  return stringFromUtf8(decodeB64Bytes(b64));
}
