// Port of internal/middleware/body_limit_middleware.go.
//
// Go wraps r.Body in http.MaxBytesReader: reading past the limit fails with
// "http: request body too large", and a handler may set a lower limit of its
// own, never a higher one (a second MaxBytesReader inside the first still
// trips the outer one). The port transforms the request body stream the same
// way: bytes up to the limit pass through, the read that crosses it errors.
// The limit applies to the body as read, not to Content-Length, exactly as
// in Go: an oversized declared length is not refused until read. The
// declared length is nevertheless dropped from the wrapped request: once
// the body is a transformed stream, the original Content-Length no
// longer describes it (it may exceed the limit the stream enforces),
// and a downstream reader trusting the header over the stream would
// wait for bytes that can never arrive.

import { PortError } from "../types/errors.ts";
import type { Handler, MiddlewareFunc, RequestScope } from "./http.ts";

// http.MaxBytesError's message.
export const errRequestBodyTooLarge = new PortError(
  "http: request body too large",
  { code: "MaxBytesError" },
);

export function newBodyLimitMiddleware(limit: bigint): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      if (request.body === null) return next(request, scope);
      let seen = 0n;
      const limited = request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            seen += BigInt(chunk.byteLength);
            if (seen > limit) {
              // Go returns the bytes up to the limit, then the error on
              // the next read. Enqueue the in-limit prefix first so a
              // streaming reader observes the same prefix.
              const allowed = chunk.byteLength - Number(seen - limit);
              if (allowed > 0) controller.enqueue(chunk.subarray(0, allowed));
              controller.error(errRequestBodyTooLarge);
              return;
            }
            controller.enqueue(chunk);
          },
        }),
      );
      const headers = new Headers(request.headers);
      headers.delete("Content-Length");
      const limitedRequest = new Request(request, {
        body: limited,
        headers,
        // Node fetch requires duplex for stream bodies; other runtimes
        // ignore it.
        duplex: "half",
      } as RequestInit);
      // Some runtimes re-derive Content-Length from the original
      // request during construction; delete again on the result.
      try {
        limitedRequest.headers.delete("Content-Length");
      } catch {
        // Immutable headers on this runtime: the header copy above
        // already omitted it where construction honors that.
      }
      return next(limitedRequest, scope);
    };
}
