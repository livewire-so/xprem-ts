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
      // One abort listener for the whole stream, registered once and
      // removed when the stream settles: a listener per pull would
      // accumulate on the signal for every chunk of a long body, and
      // each would outlive its read. The listener errors the stream
      // so a read pending at the deadline settles instead of hanging,
      // and cancels the source so the sender stops being drained.
      const reader = request.body.getReader();
      let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        const reason =
          controller.signal.reason ??
          new PortError("read deadline exceeded");
        if (!settled) {
          settled = true;
          try {
            streamControllerRef?.error(reason);
          } catch {
            // Already closed/errored by a racing pull; nothing to do.
          }
        }
        // Stop pulling from the source: a body that missed its
        // deadline must not keep the connection draining.
        void reader.cancel(reason).catch(() => undefined);
      };
      if (controller.signal.aborted) {
        onAbort();
      } else {
        controller.signal.addEventListener("abort", onAbort, {
          once: true,
        });
      }
      const guarded = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamControllerRef = streamController;
          if (controller.signal.aborted) {
            onAbort();
          }
        },
        async pull(streamController) {
          if (settled) return;
          try {
            const result = await reader.read();
            if (settled) return;
            if (result.done) {
              settle();
              streamController.close();
            } else {
              streamController.enqueue(result.value);
            }
          } catch (err) {
            if (!settled) {
              settled = true;
              controller.signal.removeEventListener("abort", onAbort);
              streamController.error(err);
            }
          }
        },
        async cancel(reason) {
          settle();
          await reader.cancel(reason);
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
        // If the handler never read (or stopped early), drop the
        // abort listener and cancel the source instead of leaving
        // both attached to a body nobody will drain.
        if (!settled) {
          settle();
          void reader.cancel().catch(() => undefined);
        }
      }
    };
}
