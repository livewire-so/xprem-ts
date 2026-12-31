export type HeaderMap = ReadonlyMap<string, readonly string[] | null>;

export interface HttpRequest extends Pick<Request, "method" | "signal"> {
  // The adapter supplies these before Fetch URL normalization or header folding.
  path: string;
  requestUri: string;
  rawQuery: string;
  headers: HeaderMap;
}

export interface HttpResponseWriter extends Pick<Response, "headers"> {
  // The server writer owns response commitment, including implicit 200 on write.
  writeHeader(code: number): void;
  write(body: Uint8Array): void;
  flush?(): void;
  unwrap?(): HttpResponseWriter;
}

export type HttpHandler = (w: HttpResponseWriter, r: HttpRequest) => void | Promise<void>;

export interface LoggingDependencies {
  // TODO(port): wire config.HideIPAddressInLogs (G-21)
  hideIpAddressInLogs(): boolean;
  monotonicNow(): bigint; // Nanoseconds on the same monotonic clock.
  // TODO(port): supply Go log flags and the peer-address redaction wrapper (G-21)
  log(message: string): void;
  // TODO(port): supply panic-value formatting and the recovery stack diagnostic (G-21)
  formatPanic(err: unknown): string;
  stack(): string;
}

const clientIpHeaders = new Map([
  ["ali-cdn-real-ip", true],
  ["cf-connecting-ip", true],
  ["cf-connecting-ipv6", true],
  ["cf-pseudo-ipv4", true],
  ["client-ip", true],
  ["cloudfront-viewer-address", true],
  ["do-connecting-ip", true],
  ["fastly-client-ip", true],
  ["fly-client-ip", true],
  ["forwarded", true],
  ["forwarded-for", true],
  ["incap-client-ip", true],
  ["true-client-ip", true],
  ["x-appengine-user-ip", true],
  ["x-azure-clientip", true],
  ["x-azure-socketip", true],
  ["x-client-ip", true],
  ["x-cluster-client-ip", true],
  ["x-envoy-external-address", true],
  ["x-forwarded", true],
  ["x-forwarded-for", true],
  ["x-nf-client-connection-ip", true],
  ["x-original-forwarded-for", true],
  ["x-real-ip", true],
  ["x-sucuri-clientip", true],
  ["x-vercel-forwarded-for", true],
]);

function redactHeaders(headers: HeaderMap, deps: Pick<LoggingDependencies, "hideIpAddressInLogs">): HeaderMap {
  const hideClientIp = deps.hideIpAddressInLogs();
  const redactedHeaders = new Map<string, readonly string[] | null>();
  for (const [key, values] of headers) {
    if (/^(?:Authorization|X-Expo-Access-Token|local-upload-token)$/iu.test(key)) {
      redactedHeaders.set(key, ["REDACTED"]);
    } else if (hideClientIp && clientIpHeaders.get(simpleLowerCase(key))) {
      redactedHeaders.set(key, ["REDACTED"]);
    } else {
      redactedHeaders.set(key, values);
    }
  }
  return redactedHeaders;
}

export function loggingMiddleware(next: HttpHandler, deps: LoggingDependencies): HttpHandler {
  return async (w, r) => {
    if (r.path === "/hc" || r.path === "/metrics" || r.path === "/health") {
      await next(w, r);
      return;
    }

    const safeHeaders = redactHeaders(r.headers, deps);
    try {
      // Telemetry ingestion fires on every app-background of every device;
      // logging each batch would drown the request log.
      if (r.path.endsWith("/v1/logs") || r.path.endsWith("/v1/metrics")) {
        await next(w, r);
        return;
      }
      const start = deps.monotonicNow();

      deps.log(`Started ${r.method} ${r.requestUri} with query: ${r.rawQuery} and headers: ${formatHeaders(safeHeaders)}`);

      const recorder = new StatusRecorder(w, 200);

      await next(recorder, r);

      if (recorder.statusCode >= 500) {
        deps.log(`Error detected: ${r.method} ${r.requestUri} returned status ${recorder.statusCode}`);
      }
      deps.log(`Completed ${r.requestUri} ${recorder.statusCode} in ${formatDuration(elapsedSince(deps.monotonicNow(), start))}`);
    } catch (err) {
      deps.log(`Panic recovered during ${r.method} ${r.requestUri}\nQuery: ${r.rawQuery}\nHeaders: ${formatHeaders(safeHeaders)}\nError: ${deps.formatPanic(err)}\nStack Trace:\n${deps.stack()}`);
      httpError(w, "Internal Server Error", 500);
    }
  };
}

class StatusRecorder implements HttpResponseWriter {
  readonly responseWriter: HttpResponseWriter;
  statusCode: number;

  constructor(responseWriter: HttpResponseWriter, statusCode: number) {
    this.responseWriter = responseWriter;
    this.statusCode = statusCode;
  }

  writeHeader(code: number): void {
    this.statusCode = code;
    this.responseWriter.writeHeader(code);
  }

  flush(): void {
    this.responseWriter.flush?.();
  }

  unwrap(): HttpResponseWriter {
    return this.responseWriter;
  }

  get headers(): Headers {
    return this.responseWriter.headers;
  }

  write(body: Uint8Array): void {
    this.responseWriter.write(body);
  }
}

function simpleLowerCase(value: string): string {
  // Go lowercases each rune independently and maps U+0130 to plain i.
  return Array.from(value, (rune) => rune === "İ" ? "i" : rune.toLowerCase()).join("");
}

function formatHeaders(headers: HeaderMap): string {
  const encoder = new TextEncoder();
  const keys = Array.from(headers.keys(), (key) => ({ key, bytes: encoder.encode(key) }));
  keys.sort((a, b) => {
    const length = Math.min(a.bytes.length, b.bytes.length);
    for (let i = 0; i < length; i++) {
      if (a.bytes[i] !== b.bytes[i]) return a.bytes[i] - b.bytes[i];
    }
    return a.bytes.length - b.bytes.length;
  });
  return "map[" + keys.map(({ key }) => key + ":[" + (headers.get(key)?.join(" ") ?? "") + "]").join(" ") + "]";
}

function elapsedSince(now: bigint, start: bigint): bigint {
  const elapsed = now - start;
  const max = (1n << 63n) - 1n;
  if (elapsed > max) return max;
  if (elapsed < -max - 1n) return -max - 1n;
  return elapsed;
}

function formatDuration(duration: bigint): string {
  if (duration === 0n) return "0s";
  const negative = duration < 0n ? "-" : "";
  const ns = duration < 0n ? -duration : duration;
  if (ns < 1_000n) return negative + ns + "ns";
  if (ns < 1_000_000n) return negative + durationDecimal(ns, 3) + "µs";
  if (ns < 1_000_000_000n) return negative + durationDecimal(ns, 6) + "ms";
  const hours = ns / 3_600_000_000_000n;
  const minutes = (ns / 60_000_000_000n) % 60n;
  const seconds = ns % 60_000_000_000n;
  return negative
    + (hours > 0n ? hours + "h" : "")
    + (hours > 0n || minutes > 0n ? minutes + "m" : "")
    + durationDecimal(seconds, 9) + "s";
}

function durationDecimal(ns: bigint, places: number): string {
  const digits = ns.toString().padStart(places + 1, "0");
  const fractional = digits.slice(-places).replace(/0+$/, "");
  return digits.slice(0, -places) + (fractional === "" ? "" : "." + fractional);
}

function httpError(w: HttpResponseWriter, message: string, code: number): void {
  w.headers.delete("Content-Length");
  w.headers.set("Content-Type", "text/plain; charset=utf-8");
  w.headers.set("X-Content-Type-Options", "nosniff");
  w.writeHeader(code);
  w.write(new TextEncoder().encode(message + "\n"));
}
