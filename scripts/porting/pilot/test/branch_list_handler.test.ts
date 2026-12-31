import assert from "node:assert/strict";
import test from "node:test";
import {
  newBranchListHandler,
  surfingDisabledHeader,
  type BranchListDependencies,
  type BranchListRequest,
  type ChannelService,
  type ResponseWriter,
} from "../src/internal/handlers/branch_list_handler.ts";

const requestId = "aabbccdd-1234-4567-8abc-0123456789ab";
const ctx = { signal: new AbortController().signal, values: new Map([["test-context", "retained"]]) };
const errNotSupportedInStatelessMode = new Error("operation not supported in stateless mode");
const payload = {
  branches: [{ name: "beta", lastUpdateAt: "2026-12-01T09:08:07Z" }],
  total: 1n,
};
const jsonBody = '{"branches":[{"name":"beta","lastUpdateAt":"2026-12-01T09:08:07Z"}],"total":1}';

class ExpoProtocolError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

class ValidationError extends Error {}

class WrappedError extends Error {
  readonly causes: Error[];

  constructor(message: string, ...causes: Error[]) {
    super(message, { cause: causes[0] });
    this.causes = causes;
  }
}

function errorTree(err: Error): Error[] {
  return err instanceof WrappedError ? [err, ...err.causes.flatMap(errorTree)] : [err];
}

function request(
  headers: BranchListRequest["headers"],
  rawQuery = "",
): BranchListRequest {
  return { headers, rawQuery: new TextEncoder().encode(rawQuery), context: ctx };
}

function fixture(r: BranchListRequest, appId = "app-1", serviceError?: Error) {
  const calls: Parameters<ChannelService["listSurfableBranches"]>[] = [];
  const logs: Uint8Array[] = [];
  const parseInputs: unknown[] = [];
  const renderInputs: Parameters<BranchListDependencies["renderJson"]>[] = [];
  const events: string[] = [];
  const headers = new Headers({ "Content-Type": "application/custom", "Content-Length": "999" });
  const result = { status: 0, body: new Uint8Array() };
  const w: ResponseWriter = {
    header: () => headers,
    writeHeader(status) {
      assert.equal(result.status, 0);
      result.status = status;
      events.push("writeHeader");
    },
    write(body) {
      assert.notEqual(result.status, 0);
      result.body = body;
      events.push("write");
    },
  };
  const service: ChannelService = {
    async listSurfableBranches(...args) {
      calls.push(args);
      if (serviceError) {
        throw serviceError;
      }
      return payload;
    },
  };
  const handler = newBranchListHandler(service, {
    newUuid() {
      events.push("uuid");
      return requestId;
    },
    resolveAppId(input) {
      assert.strictEqual(input, r);
      events.push("resolve");
      return appId;
    },
    parsePlatform(raw) {
      parseInputs.push(raw);
      if (raw === "ios" || raw === "android") {
        return raw;
      }
      throw new Error("platform fixture rejected the input");
    },
    printf(format, ...args) {
      const chunks = format.split(/%[sv]/);
      assert.equal(chunks.length, args.length + 1);
      const line = chunks.flatMap((chunk, i) => {
        const arg = args[i];
        return i === args.length ? [Buffer.from(chunk)] : [
          Buffer.from(chunk), Buffer.from(arg instanceof Error ? arg.message : arg),
        ];
      });
      logs.push(Buffer.concat([...line, Buffer.from("\n")]));
    },
    renderJson(...args) {
      renderInputs.push(args);
      assert.equal(headers.get("Cache-Control"), "private, max-age=0");
      w.header().set("Content-Type", "application/json");
      w.writeHeader(args[1]);
      w.write(Buffer.from(jsonBody));
    },
    errorsAsExpoProtocolError(err) {
      const protocol = errorTree(err).find((item) => item instanceof ExpoProtocolError);
      return protocol instanceof ExpoProtocolError ? protocol : null;
    },
    isValidationError: (err) => errorTree(err).some((item) => item instanceof ValidationError),
    errorsIs: (err, target) => errorTree(err).includes(target),
    errNotSupportedInStatelessMode,
  });
  return {
    run: () => handler.handleBranchList(w, r),
    result, calls, logs, parseInputs, headers, renderInputs, events, w,
  };
}

function expectHttpError(f: ReturnType<typeof fixture>, status: number, message: string, surfingOff = false) {
  assert.equal(f.result.status, status);
  assert.deepEqual(Buffer.from(f.result.body), Buffer.from(message + "\n"));
  assert.equal(f.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.equal(f.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(f.headers.get("Content-Length"), null);
  assert.equal(f.headers.get("Cache-Control"), null);
  assert.equal(f.headers.get("xprem-branch-surfing"), surfingOff ? "off" : null);
  assert.deepEqual(f.renderInputs, []);
  assert.deepEqual(f.events, ["uuid", "resolve", "writeHeader", "write"]);
}

const channelHeader = ["expo-channel-name", "prod"] as const;
const validRequest = () => request([channelHeader], "runtimeVersion=2.0&platform=ios");

test("first case-insensitive header values win, with cache and JSON seams on success", async () => {
  const r = request([
    ["Expo-Channel-Name", "prod"], ["expo-channel-name", "wrong-channel"],
    ["EXPO-RUNTIME-VERSION", "2.1"], ["expo-runtime-version", "wrong-version"],
    ["Expo-Platform", "android"], ["expo-platform", "ios"],
  ], "channel=wrong&runtimeVersion=query-version&platform=other&all=1");
  const f = fixture(r);
  await f.run();
  assert.deepEqual(f.calls, [[ctx, "app-1", "prod", "2.1", "android", true]]);
  assert.strictEqual(f.calls[0][0], ctx);
  assert.deepEqual(f.parseInputs, ["android"]);
  assert.deepEqual(f.events, ["uuid", "resolve", "writeHeader", "write"]);
  assert.deepEqual(f.renderInputs, [[f.w, 200, payload]]);
  assert.strictEqual(f.renderInputs[0][2], payload);
  assert.equal(f.result.status, 200);
  assert.deepEqual(Buffer.from(f.result.body), Buffer.from(jsonBody));
  assert.equal(f.headers.get("content-type"), "application/json");
  assert.equal(f.headers.get("cache-control"), "private, max-age=0");
  assert.equal(f.headers.get("x-content-type-options"), null);
  assert.equal(f.headers.get("xprem-branch-surfing"), null);
  assert.deepEqual(f.logs, []);
});

test("query fallbacks honor empty first headers, Go escaping and the first valid query values", async () => {
  const f = fixture(request([
    channelHeader,
    ["expo-runtime-version", ""], ["expo-runtime-version", "later-header"],
    ["expo-platform", ""], ["expo-platform", "android"],
  ], "runtimeVersion=%XX&runtimeVersion=old;bad&runtime%56ersion=2+%2B%3B&runtimeVersion=later&platform=i%6Fs&platform=android&all=%31"));
  await f.run();
  assert.deepEqual(f.calls, [[ctx, "app-1", "prod", "2 +;", "ios", true]]);
});

test("query fallback keeps decoded non-UTF-8 bytes", async () => {
  const f = fixture(request([channelHeader], "runtimeVersion=%FF%80&platform=ios"));
  await f.run();
  assert.deepEqual(f.calls, [[ctx, "app-1", "prod", new Uint8Array([0xff, 0x80]), "ios", false]]);
});

for (const [query, expected] of [
  ["", false],
  ["&all", false],
  ["&all=1&all=0", true],
  ["&all=0&all=1", false],
  ["&all=01", false],
  ["&all=true", false],
  ["&all=1+", false],
  ["&all=&all=1", false],
  ["&all=%&all=1", true],
] as const) {
  test(`all uses exact first-value comparison for ${JSON.stringify(query)}`, async () => {
    const f = fixture(request([channelHeader], "runtimeVersion=2.0&platform=ios" + query));
    await f.run();
    assert.deepEqual(f.calls, [[ctx, "app-1", "prod", "2.0", "ios", expected]]);
  });
}

test("missing app ID is logged and rejected before processing channel or platform", async () => {
  const f = fixture(request([]), "");
  await f.run();
  expectHttpError(f, 400, "No app id provided");
  assert.deepEqual(f.logs, [Buffer.from(`[RequestID: ${requestId}] No app id provided\n`)]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.parseInputs, []);
});

test("channel must come from the first header value even when a query supplies it", async () => {
  const f = fixture(request(
    [["expo-channel-name", ""], channelHeader],
    "expo-channel-name=prod&channel=prod&runtimeVersion=2.0&platform=ios",
  ));
  await f.run();
  expectHttpError(f, 400, "No channel name provided");
  assert.deepEqual(f.logs, [Buffer.from(`[RequestID: ${requestId}] No channel name provided\n`)]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.parseInputs, []);
});

for (const [source, version, accepted] of [
  ["header", "v".repeat(128), true],
  ["header", "v".repeat(129), false],
  ["header", "é".repeat(64), true],
  ["header", "é".repeat(64) + "v", false],
  ["query", "🌲".repeat(32), true],
  ["query", "🌲".repeat(32) + "v", false],
  ["query", "", false],
] as const) {
  test(`runtime version from ${source} with ${Buffer.byteLength(version)} bytes (UTF-16 length ${version.length})`, async () => {
    const r = source === "header"
      ? request([channelHeader, ["expo-runtime-version", version]], "runtimeVersion=2.0&platform=ios")
      : request([channelHeader], `runtimeVersion=${encodeURIComponent(version)}&platform=ios`);
    const f = fixture(r);
    await f.run();
    if (accepted) {
      assert.deepEqual(f.calls, [[ctx, "app-1", "prod", version, "ios", false]]);
      assert.deepEqual(f.logs, []);
    } else {
      expectHttpError(f, 400, "No runtime version provided");
      assert.deepEqual(f.logs, [Buffer.from(`[RequestID: ${requestId}] No runtime version provided\n`)]);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.parseInputs, []);
    }
  });
}

test("invalid platform header wins over valid query and preserves raw log bytes", async () => {
  const rawPlatform = new Uint8Array([0xff]);
  const f = fixture(request([channelHeader, ["expo-platform", rawPlatform]], "runtimeVersion=2.0&platform=ios"));
  await f.run();
  expectHttpError(f, 400, 'Invalid platform. Expected "ios" or "android".');
  assert.deepEqual(f.logs, [Buffer.concat([
    Buffer.from(`[RequestID: ${requestId}] Invalid platform: `), Buffer.from([0xff, 0x0a]),
  ])]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.parseInputs, [rawPlatform]);
});

test("missing platform is sent to ParsePlatform as the empty string", async () => {
  const f = fixture(request([channelHeader], "runtimeVersion=2.0"));
  await f.run();
  expectHttpError(f, 400, 'Invalid platform. Expected "ios" or "android".');
  assert.deepEqual(f.parseInputs, [""]);
  assert.deepEqual(f.logs, [Buffer.from(`[RequestID: ${requestId}] Invalid platform: \n`)]);
  assert.deepEqual(f.calls, []);
});

for (const { name, err, status, body, surfingOff } of [
  {
    name: "wrapped protocol error wins over validation and passes status and message through",
    err: new WrappedError("service wrapper", new ValidationError("invalid"), new ExpoProtocolError(418, "request refused\n")),
    status: 418, body: "request refused\n", surfingOff: false,
  },
  {
    name: "protocol 404 marks surfing off too",
    err: new ExpoProtocolError(404, "Channel not found"),
    status: 404, body: "Channel not found", surfingOff: true,
  },
  {
    name: "wrapped validation wins over the stateless sentinel and preserves the outer message",
    err: new WrappedError("invalid request: name: invalid", errNotSupportedInStatelessMode, new ValidationError("name: invalid")),
    status: 400, body: "invalid request: name: invalid", surfingOff: false,
  },
  {
    name: "wrapped stateless sentinel returns 404 and marks surfing off",
    err: new WrappedError("service wrapper", errNotSupportedInStatelessMode),
    status: 404, body: "Branch surfing is not enabled for this channel", surfingOff: true,
  },
  {
    name: "same-text error is not the stateless sentinel",
    err: new Error("operation not supported in stateless mode"),
    status: 500, body: "Internal operational error", surfingOff: false,
  },
  {
    name: "unexpected service error stays in logs and HTTP returns the generic text",
    err: new Error("timeout reading branch"),
    status: 500, body: "Internal operational error", surfingOff: false,
  },
]) {
  test(name, async () => {
    const f = fixture(validRequest(), "app-1", err);
    await f.run();
    expectHttpError(f, status, body, surfingOff);
    assert.equal(surfingDisabledHeader, "xprem-branch-surfing");
    assert.deepEqual(f.calls, [[ctx, "app-1", "prod", "2.0", "ios", false]]);
    assert.deepEqual(f.logs, [Buffer.from(`[RequestID: ${requestId}] Branch list refused for channel prod: ${err.message}\n`)]);
  });
}
