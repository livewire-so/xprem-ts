// Workers entry for the edge streaming proof: runs the same
// measureStreaming() as the Node/Bun CLI inside workerd (wrangler
// dev --local in CI) and answers with the result as JSON. The CI job
// asserts every check passed and records the metrics; in-flight byte
// accounting is the memory evidence here because Workers exposes no
// RSS (streaming.ts reports rssDeltaBytes: null rather than
// inventing a number).
//
// GET /?mib=4  (default 4 MiB: pure-TS hashing is CPU-bound in
// workerd and measureStreaming makes several passes, so the default
// keeps one request to a few seconds; in-flight accounting, not
// asset size, is the bounded-memory evidence. Raise ?mib= for a
// longer soak.)

import { measureStreaming } from "./streaming.ts";

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mib = Math.min(64, Math.max(1, Number(url.searchParams.get("mib") ?? "4")));
    const result = await measureStreaming(mib);
    const ok = result.checks.every((check) => check.ok);
    return Response.json(result, { status: ok ? 200 : 500 });
  },
};
