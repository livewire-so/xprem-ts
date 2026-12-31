// Handler-level Vercel adapter: serves cmd/api/vercel.ts's exported
// fetch handler over node:http so the conformance suite can judge it
// without Vercel credentials.
//
// This is NOT the Vercel platform. `vercel dev` refuses to start
// without account credentials ("No existing credentials found",
// verified locally 2027-01-01 with vercel@69.12.0), so real-platform
// conformance is a hosted gate needing a Vercel account/token (see
// README.md). What this shim proves: the entry module loads, its
// handler answers the probe contract, and -- once the composition
// root is wired -- the full suite passes through the exact handler
// Vercel would invoke. What it cannot prove: Vercel routing/rewrites,
// function cold start, platform env injection, cron invocation.
//
// The conversion mirrors cmd/api/main.ts's adapter shape (streamed
// request body, streamed response) minus raw-target context, which
// the Vercel entry itself declares unavailable.

import { createServer } from "node:http";
import { Readable } from "node:stream";
import handler from "../../cmd/api/vercel.ts";

const port = Number(process.env.PORT ?? "3000");
const host = process.env.BIND_TO_ADDRESS ?? "127.0.0.1";

const server = createServer((req, res) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const method = req.method ?? "GET";
  const url = `http://${host}${req.url ?? "/"}`;
  const init =
    method === "GET" || method === "HEAD"
      ? { method, headers }
      : {
          method,
          headers,
          body: Readable.toWeb(req),
          duplex: "half",
        };
  handler(new Request(url, init)).then(
    async (response) => {
      res.statusCode = response.status;
      response.headers.forEach((value, name) => res.setHeader(name, value));
      if (response.body === null) {
        res.end();
        return;
      }
      const stream = Readable.fromWeb(response.body);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    },
    () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    },
  );
});

server.listen(port, host, () => {
  console.log(`vercel-shim listening on http://${host}:${port}`);
});
