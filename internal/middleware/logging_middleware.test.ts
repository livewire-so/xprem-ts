// Port of internal/middleware/logging_middleware_test.go.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { sprintf } from "../gostd/fmt.ts";
import { redactPeerAddresses } from "./log_output.ts";
import { loggingMiddleware } from "./logging_middleware.ts";
import {
  newRequestScope,
  type Handler,
  type RequestScope,
} from "./http.ts";

function setupConfig(env: Record<string, string> = {}): string[] {
  const lines: string[] = [];
  resetConfigForTest();
  initConfigDefaults((key) => env[key] ?? "", {
    logger: {
      printf(format, ...args) {
        lines.push(sprintf(format, ...args));
      },
      fatalf(format, ...args): never {
        throw new Error(sprintf(format, ...args));
      },
    },
  });
  return lines;
}

async function runLogging(
  handler: Handler,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<{ response: Response; lines: string[] }> {
  const lines = setupConfig();
  const scope: RequestScope = newRequestScope({
    path,
    rawTarget: path,
    logger: {
      printf(format, ...args) {
        lines.push(sprintf(format, ...args));
      },
      fatalf(format, ...args): never {
        throw new Error(sprintf(format, ...args));
      },
    },
  });
  const response = await loggingMiddleware(handler)(
    new Request("http://test" + path, { method, headers }),
    scope,
  );
  return { response, lines };
}

test("logging middleware recovers telemetry panics", async () => {
  for (const path of [
    "/observe/app-1/project-1/v1/logs",
    "/observe/app-1/project-1/v1/metrics",
  ]) {
    const { response, lines } = await runLogging(
      async () => {
        throw new Error("boom");
      },
      path,
      {},
      "POST",
    );
    assert.equal(response.status, 500, path);
    assert.equal(await response.text(), "Internal Server Error\n");
    // No Started/Completed lines for telemetry, but the panic is logged.
    assert.equal(lines.some((l) => l.startsWith("Started")), false);
    assert.equal(lines.some((l) => l.includes("Panic recovered")), true);
  }
});

test("logging middleware redacts local upload header", async () => {
  const grant = "eyJhbGciOiJIUzI1NiJ9.UPLOADGRANT.sig";
  for (const header of [
    "local-upload-token",
    "Local-Upload-Token",
    "LOCAL-UPLOAD-TOKEN",
  ]) {
    for (const panics of [false, true]) {
      const { lines } = await runLogging(
        async (request) => {
          assert.equal(request.headers.get(header), grant);
          if (panics) throw new Error("upload failed");
          return new Response(null, { status: 204 });
        },
        "/app-1/uploadLocalFile",
        { [header]: grant, Authorization: "Bearer eoo-secret" },
        "PUT",
      );
      const joined = lines.join("\n");
      assert.equal(joined.includes("REDACTED"), true, header);
      assert.equal(joined.includes(grant), false, header);
      assert.equal(joined.includes("eoo-secret"), false, header);
    }
  }
});

test("logging middleware hides client IP headers", async () => {
  for (const header of [
    "X-Forwarded-For",
    "x-real-ip",
    "FORWARDED",
    "Cf-Connecting-Ip",
    "True-Client-Ip",
  ]) {
    for (const hidden of ["", "true"]) {
      const lines: string[] = [];
      resetConfigForTest();
      initConfigDefaults(
        (key) => (key === "HIDE_IP_ADDRESS_IN_LOGS" ? hidden : ""),
        {
          logger: {
            printf(format, ...args) {
              lines.push(sprintf(format, ...args));
            },
            fatalf(format, ...args): never {
              throw new Error(sprintf(format, ...args));
            },
          },
        },
      );
      const scope = newRequestScope({
        path: "/manifest",
        rawTarget: "/manifest",
        logger: {
          printf(format, ...args) {
            lines.push(sprintf(format, ...args));
          },
          fatalf(format, ...args): never {
            throw new Error(sprintf(format, ...args));
          },
        },
      });
      await loggingMiddleware(async () => new Response(null, { status: 200 }))(
        new Request("http://test/manifest", {
          headers: { [header]: "203.0.113.7, 198.51.100.2" },
        }),
        scope,
      );
      const joined = lines.join("\n");
      for (const address of ["203.0.113.7", "198.51.100.2"]) {
        if (hidden === "true") {
          assert.equal(joined.includes(address), false, `${header} hidden`);
        } else {
          assert.equal(joined.includes(address), true, `${header} shown`);
        }
      }
    }
  }
});

test("health and metrics paths skip logging entirely", async () => {
  for (const path of ["/hc", "/metrics", "/health"]) {
    const { response, lines } = await runLogging(
      async () => new Response(null, { status: 200 }),
      path,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(lines, []);
  }
});

test("started/completed lines carry method, uri, status", async () => {
  const { lines } = await runLogging(
    async () => new Response(null, { status: 503 }),
    "/manifest",
  );
  assert.equal(lines[0].startsWith("Started GET /manifest"), true);
  assert.equal(
    lines.some((l) => l === "Error detected: GET /manifest returned status 503"),
    true,
  );
  assert.equal(lines[lines.length - 1].startsWith("Completed /manifest 503 in "), true);
});

test("redact peer addresses", () => {
  const chunks: string[] = [];
  const writer = redactPeerAddresses({
    write(line: Uint8Array) {
      chunks.push(new TextDecoder().decode(line));
    },
  });
  const write = (line: string): void => {
    writer.write(new TextEncoder().encode(line));
  };
  write(
    "Error writing response: write tcp 10.0.0.5:3000->203.0.113.7:51234: broken pipe\n",
  );
  write(
    "Error reading body: read tcp [fd00::5]:3000->[2001:db8::7%br-1234]:51234: connection reset by peer\n",
  );
  write("Started GET /manifest?runtimeVersion=1.2.3.4\n");
  assert.equal(
    chunks.join(""),
    "Error writing response: write tcp REDACTED->REDACTED: broken pipe\n" +
      "Error reading body: read tcp REDACTED->REDACTED: connection reset by peer\n" +
      "Started GET /manifest?runtimeVersion=1.2.3.4\n",
  );
});

test("logging middleware redacts session headers and secret query params", async () => {
  const { lines } = await runLogging(
    async () => new Response(null, { status: 200 }),
    "/oauth/authorize?code=authcode123&state=xyz&next=/dashboard",
    {
      "expo-session": "session-secret-value",
      Cookie: "session=cookie-secret-value",
      "X-Api-Key": "api-key-value",
    },
  );
  const joined = lines.join("\n");
  for (const secret of [
    "session-secret-value",
    "cookie-secret-value",
    "api-key-value",
    "authcode123",
    "xyz",
  ]) {
    assert.equal(joined.includes(secret), false, secret);
  }
  assert.equal(joined.includes("code=REDACTED"), true);
  assert.equal(joined.includes("next=/dashboard"), true);
});
