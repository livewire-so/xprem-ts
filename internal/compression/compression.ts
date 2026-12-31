import { sprintf } from "../gostd/fmt.ts";

async function compressWithGzip(data: Uint8Array, requestId: string, logPrintf: (message: string) => void): Promise<Uint8Array> {
  try {
    const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    logPrintf(sprintf("[RequestID: %s] Error compressing with Gzip: %v", requestId, err));
    throw err;
  }
}

async function compressWithBrotli(data: Uint8Array, requestId: string, logPrintf: (message: string) => void): Promise<Uint8Array> {
  try {
    const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new CompressionStream("brotli" as CompressionFormat));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    logPrintf(sprintf("[RequestID: %s] Error compressing with Brotli: %v", requestId, err));
    throw err;
  }
}

export async function serveCompressedAsset(request: Request, data: Uint8Array, contentType: string, requestId: string, logPrintf: (message: string) => void = console.log): Promise<Response> {
  const acceptEncoding = request.headers.get("Accept-Encoding") ?? "";
  logPrintf(sprintf("[RequestID: %s] Serving asset with content type: %s", requestId, contentType));
  const encoding = acceptEncoding.includes("br") ? "br" : acceptEncoding.includes("gzip") ? "gzip" : null;
  if (encoding !== null) {
    try {
      const compressed = encoding === "br"
        ? await compressWithBrotli(data, requestId, logPrintf)
        : await compressWithGzip(data, requestId, logPrintf);
      return new Response(new Uint8Array(compressed), { headers: { "Content-Type": contentType, "Content-Encoding": encoding } });
    } catch {
      const name = encoding === "br" ? "Brotli" : "Gzip";
      return new Response(`Error compressing with ${name}\n`, { status: 500, headers: {
        "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Content-Encoding": encoding,
      } });
    }
  }
  return new Response(new Uint8Array(data), { headers: { "Content-Type": contentType } });
}
