// Package compression serves an asset body with the encoding the client
// asked for. Negotiation is Go's substring match on Accept-Encoding
// (brotli preferred over gzip, q-values ignored: "gzip;q=0" still
// compresses, PORTING.md section 11); do not "fix" it into RFC
// negotiation here.
//
// Encoder availability is a platform property, not a request property:
// the web-standard CompressionStream only guarantees gzip/deflate, and
// brotli support varies by runtime (present in Node/Bun, absent on
// Workers-class edge runtimes). Mirrored code therefore never casts an
// untyped "brotli" format into CompressionStream. The composition root
// injects the platform encoders it has (node:zlib brotli on Node/Bun,
// none on edge); an encoding with no encoder is unavailable and the
// request falls back to the other accepted encoding, then to identity,
// instead of failing every brotli-accepting request with a 500 the way
// a cast-hidden unsupported format would. That fallback is a recorded
// divergence from Go, whose brotli writer is always available.
//
// Failure shape: an encoder that exists but fails answers Go's
// http.Error shape - 500, "Error compressing with Brotli\n" (or Gzip),
// Content-Type text/plain; charset=utf-8, X-Content-Type-Options
// nosniff, and the Go log line. One deliberate divergence: Go sets
// Content-Encoding before writing and http.Error leaves it in place, so
// Go's plaintext error body can carry Content-Encoding: br; here the
// body is buffered before anything is written, so the error response
// drops Content-Encoding (and Content-Length) rather than label
// plaintext as compressed.

import { sprintf } from "../gostd/fmt.ts";
import { systemClock } from "../types/clock.ts";

// CompressionEncoder compresses one whole asset body. Platform code
// supplies it; mirrored code only calls it.
export type CompressionEncoder = (
  data: Uint8Array,
) => Promise<Uint8Array>;

// CompressionEncoders is the platform encoder seam. A null entry
// means the runtime has no such encoder (unavailable, fall back); an
// entry that throws means the encoder exists and failed (Go's 500
// shape). Brotli absent is unavailable - it has no web-standard
// default and must be injected to be served at all. Gzip absent
// defaults to the web-standard CompressionStream when the runtime
// provides one; gzip: null disables even that.
export interface CompressionEncoders {
  brotli?: CompressionEncoder | null;
  gzip?: CompressionEncoder | null;
}

export interface ServeCompressedAssetOptions {
  // Headers the caller already set on the response, as Go callers set
  // them on the ResponseWriter before calling ServeCompressedAsset
  // (SetUploadedContentHeaders' Content-Security-Policy and
  // X-Content-Type-Options, then the asset result's headers). They are
  // preserved verbatim - CSP included, on success, identity, and error
  // responses alike - with three exceptions this function owns, as Go
  // does: Content-Type is overwritten with the contentType argument
  // (and with text/plain on the error shape), Content-Encoding is
  // deleted from the preset and set only when the body is actually
  // encoded, and Content-Length is deleted because a preset length
  // describes the uncompressed body. The caller's Headers object is
  // copied, never mutated.
  headers?: HeadersInit;
  encoders?: CompressionEncoders;
  // Section 14 log seam: the composition root injects its log.Printf
  // equivalent (date/time prefix, IP redaction). The default keeps the
  // Go prefix shape but bypasses redaction; production wiring injects.
  logPrintf?: (message: string) => void;
}

// Go log default flags: local date/time prefix (PORTING.md section 14),
// the same shape the entry points' logLine produces.
function defaultLogPrintf(message: string): void {
  const now = new Date(Number(systemClock.nowWallNs() / 1_000_000n));
  const pad = (value: number): string => String(value).padStart(2, "0");
  const prefix =
    `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`${prefix} ${message}`);
}

function gzipViaCompressionStream(
  data: Uint8Array,
): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(data)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Response(stream)
    .arrayBuffer()
    .then((buffer) => new Uint8Array(buffer));
}

function defaultGzipEncoder(): CompressionEncoder | null {
  return typeof CompressionStream === "undefined"
    ? null
    : gzipViaCompressionStream;
}

async function compressWith(
  name: "Brotli" | "Gzip",
  encoder: CompressionEncoder,
  data: Uint8Array,
  requestId: string,
  logPrintf: (message: string) => void,
): Promise<Uint8Array> {
  try {
    return await encoder(data);
  } catch (err) {
    logPrintf(
      sprintf("[RequestID: %s] Error compressing with %s: %v", requestId, name, err),
    );
    throw err;
  }
}

export async function serveCompressedAsset(
  request: Request,
  data: Uint8Array,
  contentType: string,
  requestId: string,
  options: ServeCompressedAssetOptions = {},
): Promise<Response> {
  const injectedLog = options.logPrintf ?? defaultLogPrintf;
  // Logging is diagnostics: a throwing sink must not fail the asset
  // response or mask the encoder error it was reporting.
  const logPrintf = (message: string): void => {
    try {
      injectedLog(message);
    } catch {
      // Swallowed on purpose; see above.
    }
  };
  const headers = new Headers(options.headers);
  headers.set("Content-Type", contentType);
  headers.delete("Content-Encoding");
  headers.delete("Content-Length");
  const acceptEncoding = request.headers.get("Accept-Encoding") ?? "";
  logPrintf(
    sprintf(
      "[RequestID: %s] Serving asset with content type: %s",
      requestId,
      contentType,
    ),
  );

  // Go's preference order, restricted to encodings this runtime can
  // actually produce: brotli if accepted and injected, else gzip if
  // accepted and available, else identity.
  const brotli = options.encoders?.brotli ?? null;
  const gzip =
    options.encoders !== undefined && "gzip" in options.encoders
      ? (options.encoders.gzip ?? null)
      : defaultGzipEncoder();
  const chosen =
    acceptEncoding.includes("br") && brotli !== null
      ? { encoding: "br", name: "Brotli" as const, encoder: brotli }
      : acceptEncoding.includes("gzip") && gzip !== null
        ? { encoding: "gzip", name: "Gzip" as const, encoder: gzip }
        : null;

  if (chosen === null) {
    return new Response(new Uint8Array(data), { headers });
  }
  try {
    const compressed = await compressWith(
      chosen.name,
      chosen.encoder,
      data,
      requestId,
      logPrintf,
    );
    headers.set("Content-Encoding", chosen.encoding);
    return new Response(new Uint8Array(compressed), { headers });
  } catch {
    // Go http.Error shape, minus the Content-Encoding Go leaves on the
    // plaintext body (see the package comment). Caller headers such as
    // CSP survive; Content-Type and nosniff are http.Error's.
    headers.set("Content-Type", "text/plain; charset=utf-8");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.delete("Content-Encoding");
    headers.delete("Content-Length");
    return new Response(`Error compressing with ${chosen.name}\n`, {
      status: 500,
      headers,
    });
  }
}
