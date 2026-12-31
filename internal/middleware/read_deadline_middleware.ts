// Port of internal/middleware/read_deadline_middleware.go.
//
// Go sets a connection read deadline: a body that has not fully arrived by
// then fails its reads. There is no connection to bound in the Fetch shape,
// so the port bounds the body stream itself: a read still pending when the
// deadline passes errors, and the scope signal aborts with a TimeoutError
// reason so downstream I/O observing the signal stops too (PORTING.md
// section 7: deadline expiry stays distinguishable from caller cancel).
// A request with no body cannot stall a read, so it passes through, which
// is also the Go behavior where the writer cannot carry a deadline
// (ErrNotSupported is ignored rather than failed).
//
// The timer is the platform timer, not the injected clock: the deadline is
// a real-time bound on a live stream, and a fake clock cannot expire a
// socket. Tests use short real deadlines, as the Go test does.

import { PortError } from "../types/errors.ts";
import {
  httpError,
  withScope,
  type Handler,
  type MiddlewareFunc,
  type RequestScope,
} from "./http.ts";

export function newReadDeadlineMiddleware(
  deadlineNs: bigint,
): MiddlewareFunc {
  return (next: Handler): Handler =>
    async (request: Request, scope: RequestScope): Promise<Response> => {
      if (deadlineNs < 0n) {
        return httpError("Could not bound the request", 500);
      }
      if (request.body === null) return next(request, scope);
      const controller = new AbortController();
      const onParentAbort = (): void => {
        controller.abort(scope.signal.reason);
      };
      if (scope.signal.aborted) {
        controller.abort(scope.signal.reason);
      } else {
        scope.signal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timeout = setTimeout(() => {
        controller.abort(
          new DOMException("The operation timed out.", "TimeoutError"),
        );
      }, Number(deadlineNs / 1_000_000n));
      // A pending deadline must not hold a Node/Bun process open after the
      // response; unref where the runtime offers it.
      const maybeUnref = timeout as unknown as { unref?: () => void };
      maybeUnref.unref?.();
      const bounded = request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, streamController) {
            if (controller.signal.aborted) {
              streamController.error(
                controller.signal.reason ??
                  new PortError("read deadline exceeded"),
              );
              return;
            }
            streamController.enqueue(chunk);
          },
        }),
      );
      // If the deadline fires while no chunk is in flight, error the
      // stream so a pending read settles instead of hanging.
      const reader = bounded.getReader();
      const guarded = new ReadableStream<Uint8Array>({
        async pull(streamController) {
          try {
            const result = await Promise.race([
              reader.read(),
              new Promise<never>((_resolve, reject) => {
                if (controller.signal.aborted) {
                  reject(controller.signal.reason);
                } else {
                  controller.signal.addEventListener(
                    "abort",
                    () => reject(controller.signal.reason),
                    { once: true },
                  );
                }
              }),
            ]);
            if (result.done) {
              streamController.close();
            } else {
              streamController.enqueue(result.value);
            }
          } catch (err) {
            streamController.error(err);
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      try {
        const boundedRequest = new Request(request, {
          body: guarded,
          duplex: "half",
        } as RequestInit);
        return await next(
          boundedRequest,
          withScope(scope, { signal: controller.signal }),
        );
      } finally {
        clearTimeout(timeout);
        scope.signal.removeEventListener("abort", onParentAbort);
      }
    };
}
