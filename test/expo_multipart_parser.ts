// Port of test/expo_multipart_parser.go for Expo manifest response tests.
import { getAppConfig } from "../config/apps.ts";
import { pemDecode } from "../internal/crypto/crypto.ts";
import { bytesEqual } from "../internal/gostd/bytes.ts";
import { base64StdDecode } from "../internal/gostd/encoding_base64.ts";
import { stringFromUtf8, utf8Bytes } from "../internal/gostd/strings.ts";
import { parseMediaType } from "../internal/handlers/http_seam.ts";
import { mainPublicKey } from "../internal/keyStore/keyStore.ts";
import { PortError } from "../internal/types/errors.ts";

export interface MultipartPart {
  // Go string(body) preserves arbitrary bytes, including invalid UTF-8.
  body: Uint8Array;
  headers: Map<string, string>;
  name: string;
  disposition: string;
  parameters: Map<string, string> | null;
}

export function parseMultipartMixedResponse(
  contentTypeHeader: string,
  bodyBuffer: Uint8Array,
): MultipartPart[] | null {
  const { mediaType, params, error } = parseMediaType(contentTypeHeader);
  if (error !== null) throw new PortError(error);
  const boundary = params.get("boundary");
  // Both Go early returns reuse the nil ParseMediaType error.
  if (!mediaType.startsWith("multipart/") || boundary === undefined) return null;
  if (boundary === "") throw new PortError("multipart: boundary is empty");

  const marker = utf8Bytes("--" + boundary);
  const parts: MultipartPart[] = [];
  let pos = 0;
  let crlf = true;

  // Only a whole delimiter line counts. The first one selects Go's
  // CRLF or LF mode. Keep offsets in the original bytes for signing.
  function nextBoundary(): { end: number; last: boolean } {
    const start = pos;
    const preamble = start === 0;
    while (pos < bodyBuffer.length) {
      const line = pos;
      const lf = bodyBuffer.indexOf(10, line);
      pos = lf < 0 ? bodyBuffer.length : lf + 1;
      const hasCR = lf > line && bodyBuffer[lf - 1] === 13;
      let end = lf < 0 ? pos : lf - Number(hasCR);
      if (!preamble && line !== start && crlf && bodyBuffer[line - 2] !== 13) continue;
      if (!bytesEqual(bodyBuffer.subarray(line, line + marker.length), marker)) continue;
      const after = line + marker.length;
      while (end > after && (bodyBuffer[end - 1] === 32 || bodyBuffer[end - 1] === 9)) end--;
      const last = end === after + 2 && bodyBuffer[after] === 45 && bodyBuffer[after + 1] === 45;
      if (!last && (end !== after || lf < 0)) continue;
      if (preamble) crlf = hasCR;
      if (lf >= 0 && hasCR !== crlf) continue;
      return { end: line === start ? line : line - (crlf ? 2 : 1), last };
    }
    throw new PortError(preamble ? "multipart: NextPart: EOF" : "unexpected EOF");
  }

  let delimiter = nextBoundary();
  while (!delimiter.last) {
    const values = new Map<string, string[]>();
    let previous: string[] | undefined;
    const headerStart = pos;
    let count = 0;
    for (;;) {
      const lf = bodyBuffer.indexOf(10, pos);
      if (lf < 0) throw new PortError("unexpected EOF");
      if (lf - headerStart > (10 << 20)) throw new PortError("multipart: message too large");
      const line = stringFromUtf8(bodyBuffer.subarray(pos, lf)).replace(/\r$/, "");
      pos = lf + 1;
      if (line === "") break;
      if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) {
        throw new PortError("malformed MIME header line: " + line);
      }
      if (/^[ \t]/.test(line) && previous) {
        previous[previous.length - 1] += " " + trimHeader(line);
        continue;
      }
      const colon = line.indexOf(":");
      const field = line.slice(0, colon);
      if (colon < 1 || !/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(field)) {
        throw new PortError("malformed MIME header line: " + line);
      }
      if (++count > 10000) throw new PortError("multipart: message too large");
      const key = field.toLowerCase().replace(/(^|-)[a-z]/g, s => s.toUpperCase());
      previous = values.get(key) ?? [];
      previous.push(trimHeader(line.slice(colon + 1)));
      values.set(key, previous);
    }

    const start = pos;
    delimiter = nextBoundary();
    let body = bodyBuffer.slice(start, delimiter.end);
    if (values.get("Content-Transfer-Encoding")?.[0].toLowerCase() === "quoted-printable") {
      values.delete("Content-Transfer-Encoding");
      body = quotedPrintable(body);
    }
    const headers = new Map<string, string>();
    for (const [key, list] of values) headers.set(key, list.join(", "));

    // Header.Get uses the first value before joining. Go ignores this
    // ParseMediaType error, retaining the disposition and nil parameters.
    const parsed = parseMediaType(values.get("Content-Disposition")?.[0] ?? "");
    parts.push({
      body, headers,
      name: parsed.params.get("name") ?? "",
      disposition: parsed.mediaType,
      parameters: parsed.error === null ? parsed.params : null,
    });
  }
  return parts.length === 0 ? null : parts;
}

export function isMultipartPartWithName(part: MultipartPart, name: string): boolean {
  return part.name === name;
}

export async function validateSignatureHeader(
  appId: string,
  signature: string,
  content: Uint8Array | string,
): Promise<boolean> {
  try {
    // Go's content string cannot change while the public key loads.
    const data = new Uint8Array(typeof content === "string" ? utf8Bytes(content) : content);
    const publicCert = await mainPublicKey(getAppConfig(appId));
    const fields = signature.split(",");
    if (fields.length !== 2) return false;
    // TrimPrefix is optional and the space before keyid is significant.
    const sig = fields[0].replace(/^sig=/, "").replace(/^"+|"+$/g, "");
    const keyId = fields[1].replace(/^ keyid=/, "").replace(/^"+|"+$/g, "");
    if (keyId !== "main") return false;
    const decoded = base64StdDecode(sig);
    const block = pemDecode(publicCert);
    if (block === null) return false;
    // ParsePKIXPublicKey accepts SPKI only. The general RSA PEM helper
    // also accepts PKCS#1, which would widen the Go verifier's input.
    const key = await crypto.subtle.importKey(
      "spki", new Uint8Array(block.bytes),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    );
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, new Uint8Array(decoded), data,
    );
  } catch {
    // Unknown app, key load, decoding and verification errors all deny.
    return false;
  }
}

function trimHeader(s: string): string {
  return s.replace(/^[ \t]+|[ \t]+$/g, "");
}

// NextPart (unlike NextRawPart) transparently decodes quoted-printable.
function quotedPrintable(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(input.length);
  let used = 0;
  let start = 0;
  while (start < input.length) {
    const lf = input.indexOf(10, start);
    let end = lf < 0 ? input.length : lf;
    const crlf = end > start && input[end - 1] === 13;
    if (crlf) end--;
    while (end > start && (input[end - 1] === 32 || input[end - 1] === 9)) end--;
    const soft = end > start && input[end - 1] === 61;
    if (soft) end--;
    for (let i = start; i < end; i++) {
      if (input[i] === 61 && i + 2 < end) {
        const hex = stringFromUtf8(input.subarray(i + 1, i + 3));
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          output[used++] = parseInt(hex, 16);
          i += 2;
          continue;
        }
      }
      output[used++] = input[i];
    }
    if (lf < 0) break;
    if (!soft) {
      if (crlf) output[used++] = 13;
      output[used++] = 10;
    }
    start = lf + 1;
  }
  return output.subarray(0, used);
}
