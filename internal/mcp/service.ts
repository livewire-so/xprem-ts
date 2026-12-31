// Port of internal/mcp/service.go.
//
// Pending seam: Go builds on the official MCP Go SDK's streamable-HTTP
// transport (Stateless, DisableLocalhostProtection). No MCP SDK is a
// dependency of the TS port yet, so the transport here reproduces the
// SDK's stateless wire behavior directly: header validation
// (Mcp-Protocol-Version / Content-Type / Accept), plain-text HTTP
// errors, SSE-framed JSON-RPC responses, batch rules, and the
// per-request server construction with the principal plumbing.
//
// Recorded divergences from the SDK (no SDK dependency to lean on):
// - Server-initiated messages during a tool call (progress,
//   sampling, elicitation) have no channel here; tools return one
//   result, delivered as one SSE message event. The SDK would
//   interleave those notifications on the same stream.
// - The 2026-07-28 per-request protocol (_meta protocolVersion,
//   Mcp-Method/Mcp-Name header validation, subscriptions/listen)
//   is not implemented; requests carrying it are answered with the
//   legacy shapes below. server/discover returns the supported
//   versions and capabilities so a probing client can fall back.
// - Input-schema validation covers the JSON Schema subset the
//   registered tools use (type/required/properties/items/enum/
//   additionalProperties and composition), not the full 2020-12
//   draft the SDK validates with.

import { configLogger } from "../../config/config.ts";
import { jsonEncodeAny, jsonQuote, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { readBodyCappedBytes } from "../oauth/handler.ts";
import type { DashboardPrincipal } from "../services/dashboard_auth_service.ts";
import {
  principalFromContext,
  type ServiceContext,
} from "../services/request_context.ts";
import { PortError } from "../types/errors.ts";
import { version } from "../version/version.ts";

// McpTool is one tool a configurator registers, the mcp.Tool shape.
export class McpTool {
  name = "";
  title = "";
  description = "";
  inputSchema: Record<string, unknown> | null = null;
  outputSchema: Record<string, unknown> | null = null;
  annotations: Record<string, unknown> | null = null;

  constructor(init?: Partial<McpTool>) {
    Object.assign(this, init);
  }
}

// McpToolRequest is what a tool handler receives: the raw call params
// plus the authenticated principal. The transport fails closed on a
// null principal (no tools are exposed or executed), so a handler
// that runs always has one.
export interface McpToolRequest {
  params: {
    name: string;
    arguments: Record<string, unknown> | null;
  };
  principal: DashboardPrincipal | null;
  signal: AbortSignal;
}

// McpToolResult is the mcp.CallToolResult shape. A handler may also
// return a string (one text content) or any other JSON value
// (structured content plus its JSON text), the SDK's conveniences.
export interface McpToolResult {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
}

// The handler ctx is the request's ServiceContext (Go's
// context.Context): signal, principal, and the audit request meta
// travel together, so a tool's mutations audit with the caller's
// network context instead of an empty one.
export type McpToolHandler = (
  ctx: ServiceContext,
  request: McpToolRequest,
) => Promise<McpToolResult | string | unknown>;

// McpServer is the per-request server a configurator populates.
export class McpServer {
  readonly implementation: { name: string; title: string; version: string };
  readonly tools = new Map<
    string,
    { tool: McpTool; handler: McpToolHandler }
  >();

  constructor(implementation: { name: string; title: string; version: string }) {
    this.implementation = implementation;
  }

  // addTool is mcp.AddTool: registering the same name twice replaces
  // the previous tool in the SDK; an empty name or a missing/non-
  // object input schema is a programming error and throws, like the
  // SDK's panic.
  addTool(tool: McpTool, handler: McpToolHandler): void {
    if (tool.name === "") {
      throw new PortError("tool name is required");
    }
    if (
      tool.inputSchema !== null &&
      tool.inputSchema["type"] !== undefined &&
      tool.inputSchema["type"] !== "object"
    ) {
      throw new PortError(
        `AddTool ${jsonQuote(tool.name)}: input schema must have type "object"`,
      );
    }
    this.tools.set(tool.name, { tool, handler });
  }
}

// ConfigureServer populates a request's server with the tools the principal
// may use. TS allows it to be async (a visibility check may read the
// database); Go's is synchronous.
export type ConfigureServer = (
  ctx: ServiceContext,
  principal: DashboardPrincipal | null,
  server: McpServer,
) => void | Promise<void>;

// The SDK's supported protocol versions, newest first, and the
// legacy initialize cap (negotiatedVersion).
const supportedProtocolVersions = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const protocolVersion20250618 = "2025-06-18";
const protocolVersion20251125 = "2025-11-25";
const protocolVersion20260728 = "2026-07-28";

// The SDK defaults MaxRequestBodyBytes to 4 MiB.
const maxMcpRequestBody = 4 * 1024 * 1024;

interface MethodInfo {
  notification: boolean;
  missingParamsOk: boolean;
}

const serverMethods = new Map<string, MethodInfo>([
  ["completion/complete", { notification: false, missingParamsOk: false }],
  ["server/discover", { notification: false, missingParamsOk: true }],
  ["initialize", { notification: false, missingParamsOk: false }],
  ["ping", { notification: false, missingParamsOk: true }],
  ["prompts/list", { notification: false, missingParamsOk: true }],
  ["prompts/get", { notification: false, missingParamsOk: false }],
  ["tools/list", { notification: false, missingParamsOk: true }],
  ["tools/call", { notification: false, missingParamsOk: false }],
  ["resources/list", { notification: false, missingParamsOk: true }],
  ["resources/templates/list", { notification: false, missingParamsOk: true }],
  ["resources/read", { notification: false, missingParamsOk: false }],
  ["logging/setLevel", { notification: false, missingParamsOk: false }],
  ["resources/subscribe", { notification: false, missingParamsOk: false }],
  ["subscriptions/listen", { notification: false, missingParamsOk: false }],
  ["resources/unsubscribe", { notification: false, missingParamsOk: false }],
  ["notifications/cancelled", { notification: true, missingParamsOk: true }],
  ["notifications/initialized", { notification: true, missingParamsOk: true }],
  ["notifications/roots/list_changed", { notification: true, missingParamsOk: true }],
  ["notifications/progress", { notification: true, missingParamsOk: false }],
]);

interface RpcMessage {
  id: string | number | null;
  hasId: boolean;
  method: string;
  params: unknown;
  hasParams: boolean;
}

// McpService serves the streamable HTTP MCP endpoint.
export class McpService {
  readonly configurators: ConfigureServer[];

  constructor(...configurators: ConfigureServer[]) {
    this.configurators = configurators;
  }

  // streamable is the HTTP handler: one fresh server per request, the
  // principal read from the request context the auth middleware
  // stamped, no session state kept between calls (Stateless), and no
  // Host/Origin rejection (DisableLocalhostProtection — the endpoint
  // is Bearer-authenticated and meant to be reached cross-origin).
  async streamable(
    request: Request,
    context: ServiceContext,
  ): Promise<Response> {
    // Mcp-Protocol-Version: when present it must be supported,
    // unless it names a future version the SDK lets through to the
    // per-request protocol checks.
    const headerVersion = request.headers.get("mcp-protocol-version") ?? "";
    if (
      headerVersion !== "" &&
      !supportedProtocolVersions.includes(headerVersion) &&
      headerVersion < protocolVersion20260728
    ) {
      return httpError(
        400,
        `Bad Request: Unsupported protocol version (supported versions: ${supportedProtocolVersions.join(",")})`,
      );
    }
    if (request.method !== "POST") {
      // A stateless server has no server-initiated stream to GET and
      // no session to DELETE.
      return httpError(405, "Method Not Allowed", { Allow: "POST" });
    }
    if (baseMediaType(request.headers.get("content-type") ?? "") !== "application/json") {
      return httpError(415, "Content-Type must be 'application/json'");
    }
    const accept = streamableAccepts(request.headers.get("accept") ?? "");
    if (!accept.jsonOk || !accept.streamOk) {
      return httpError(
        400,
        "Accept must contain both 'application/json' and 'text/event-stream'",
      );
    }
    if (request.headers.has("last-event-id")) {
      return httpError(400, "can't send Last-Event-ID for POST request");
    }

    let body: Uint8Array;
    try {
      body = await readBodyCappedBytes(request, maxMcpRequestBody);
    } catch {
      return httpError(
        413,
        `request body exceeds ${maxMcpRequestBody} bytes`,
      );
    }
    if (body.byteLength === 0) {
      return httpError(400, "POST requires a non-empty body");
    }
    let incoming: RpcMessage[];
    let isBatch: boolean;
    try {
      ({ messages: incoming, isBatch } = readBatch(body));
    } catch (err) {
      return httpError(
        400,
        `malformed payload: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const protocolVersion =
      headerVersion === "" ? "2025-03-26" : headerVersion;
    if (isBatch && protocolVersion >= protocolVersion20250618) {
      return httpError(
        400,
        `JSON-RPC batching is not supported in ${protocolVersion20250618} and later (request version: ${protocolVersion})`,
      );
    }
    for (const message of incoming) {
      const problem = checkRequest(message);
      if (problem !== null) return httpError(400, problem);
    }

    const principal = principalFromContext(context);
    const server = new McpServer({
      name: "xprem",
      title: "xprem",
      version,
    });
    // Fail closed: without a principal no configurator runs and no
    // tool is exposed or executed. The auth middleware is expected
    // to have stamped one; its absence is a wiring bug, not a
    // public endpoint.
    if (principal !== null) {
      for (const configure of this.configurators) {
        await configure(context, principal, server);
      }
    }

    const responses: string[] = [];
    for (const message of incoming) {
      const response = await this.handleMessage(
        server,
        principal,
        context,
        message,
      );
      if (response !== null) responses.push(response);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202 });
    }
    // The SDK's default (JSONResponse unset) is SSE framing.
    const sse = responses
      .map((data) => `event: message\ndata: ${data}\n\n`)
      .join("");
    return new Response(sse, {
      status: 200,
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "Content-Type": "text/event-stream",
        Connection: "keep-alive",
      },
    });
  }

  private async handleMessage(
    server: McpServer,
    principal: DashboardPrincipal | null,
    context: ServiceContext,
    message: RpcMessage,
  ): Promise<string | null> {
    const info = serverMethods.get(message.method) as MethodInfo;
    if (info.notification) return null;
    const id = message.id;
    const params = message.params;
    if (!info.missingParamsOk && params === null) {
      return rpcError(
        id,
        -32602,
        'invalid params: missing required "params"',
      );
    }
    if (
      params !== null &&
      (typeof params !== "object" || Array.isArray(params))
    ) {
      return rpcError(
        id,
        -32602,
        `invalid params: unmarshaling params into ${message.method} params: json: cannot unmarshal ${jsonKind(params)} into Go value of type struct`,
      );
    }
    const record = (params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case "initialize": {
        const requested = record["protocolVersion"];
        if (requested !== undefined && typeof requested !== "string") {
          return invalidParamsType(id, "protocolVersion", requested);
        }
        return rpcResult(id, {
          capabilities: capabilitiesOf(server),
          protocolVersion: negotiatedVersion(
            typeof requested === "string" ? requested : "",
          ),
          serverInfo: {
            name: server.implementation.name,
            title: server.implementation.title,
            version: server.implementation.version,
          },
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "server/discover":
        return rpcResult(id, {
          ttlMs: 0,
          cacheScope: "public",
          supportedVersions: supportedProtocolVersions,
          capabilities: capabilitiesOf(server),
        });
      case "tools/list": {
        const tools = [...server.tools.values()]
          .sort((a, b) => compareUtf8(a.tool.name, b.tool.name))
          .map(({ tool }) => toolEntry(tool));
        return rpcResult(id, {
          ttlMs: 0,
          cacheScope: "public",
          tools,
        });
      }
      case "resources/list":
        return rpcResult(id, {
          ttlMs: 0,
          cacheScope: "public",
          resources: [],
        });
      case "resources/templates/list":
        return rpcResult(id, {
          ttlMs: 0,
          cacheScope: "public",
          resourceTemplates: [],
        });
      case "prompts/list":
        return rpcResult(id, {
          ttlMs: 0,
          cacheScope: "public",
          prompts: [],
        });
      case "logging/setLevel":
        return rpcResult(id, {});
      case "completion/complete": {
        // No completion handler is registered.
        if (record["ref"] === undefined || record["ref"] === null) {
          return rpcError(
            id,
            -32602,
            "invalid params: missing required 'ref' field",
          );
        }
        const argument = record["argument"];
        const argumentName =
          argument !== null &&
          typeof argument === "object" &&
          !Array.isArray(argument)
            ? (argument as Record<string, unknown>)["name"]
            : undefined;
        if (typeof argumentName !== "string" || argumentName === "") {
          return rpcError(
            id,
            -32602,
            "invalid params: missing required 'argument.name' field",
          );
        }
        return rpcError(id, -32601, "method not found");
      }
      case "tools/call":
        return this.callTool(server, principal, context, id, record);
      case "prompts/get": {
        const name = record["name"];
        return rpcError(
          id,
          -32602,
          `unknown prompt ${jsonQuote(typeof name === "string" ? name : "")}`,
        );
      }
      case "resources/read": {
        const uri = record["uri"];
        return rpcError(
          id,
          -32602,
          `resource not found: ${typeof uri === "string" ? uri : ""}`,
        );
      }
      default:
        // subscribe/unsubscribe/subscriptions-listen have no backing
        // feature here; the SDK answers method-not-found when no
        // handler is registered.
        return rpcError(
          id,
          -32601,
          `method not found: ${jsonQuote(message.method)}`,
        );
    }
  }

  private async callTool(
    server: McpServer,
    principal: DashboardPrincipal | null,
    context: ServiceContext,
    id: string | number | null,
    params: Record<string, unknown>,
  ): Promise<string> {
    const name = params["name"];
    if (typeof name !== "string") {
      return invalidParamsType(id, "name", name);
    }
    const registered = server.tools.get(name);
    if (registered === undefined) {
      return rpcError(id, -32602, `unknown tool ${jsonQuote(name)}`);
    }
    const rawArguments = params["arguments"];
    if (
      rawArguments !== undefined &&
      rawArguments !== null &&
      (typeof rawArguments !== "object" || Array.isArray(rawArguments))
    ) {
      return toolErrorResult(
        id,
        `validating "arguments": unmarshaling arguments: json: cannot unmarshal ${jsonKind(rawArguments)} into Go value of type map[string]interface {}`,
      );
    }
    const args = (rawArguments ?? {}) as Record<string, unknown>;
    const schema = registered.tool.inputSchema ?? { type: "object" };
    const validationError = checkSchema(schema) ?? validateAgainstSchema(schema, args, "");
    if (validationError !== null) {
      return toolErrorResult(
        id,
        `validating "arguments": ${validationError}`,
      );
    }
    let result: unknown;
    try {
      result = await registered.handler(context, {
        params: { name, arguments: args },
        principal,
        signal: context.signal,
      });
    } catch (err) {
      // A tool failure is a tool result with isError, not a protocol
      // error — but the message is masked: handler errors routinely
      // carry internal detail (paths, SQL, upstream bodies) that
      // must not reach the model or the client. The original goes
      // to the server log only.
      configLogger().printf(
        "[mcp] tool %s failed: %v",
        name,
        err instanceof Error ? err.message : String(err),
      );
      return toolErrorResult(id, "tool execution failed");
    }
    return rpcResult(id, normalizeToolResult(result));
  }
}

export function newMcpService(
  ...configurators: ConfigureServer[]
): McpService {
  return new McpService(...configurators);
}

function capabilitiesOf(server: McpServer): Record<string, unknown> {
  const capabilities: Record<string, unknown> = { logging: {} };
  if (server.tools.size > 0) {
    capabilities["tools"] = { listChanged: true };
  }
  return capabilities;
}

function negotiatedVersion(clientVersion: string): string {
  if (
    supportedProtocolVersions.includes(clientVersion) &&
    clientVersion < protocolVersion20260728
  ) {
    return clientVersion;
  }
  return protocolVersion20251125;
}

function toolEntry(tool: McpTool): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  if (tool.annotations !== null) entry["annotations"] = rawJson(tool.annotations);
  if (tool.description !== "") entry["description"] = tool.description;
  entry["inputSchema"] = rawJson(tool.inputSchema ?? { type: "object" });
  entry["name"] = tool.name;
  if (tool.outputSchema !== null) {
    entry["outputSchema"] = rawJson(tool.outputSchema);
  }
  if (tool.title !== "") entry["title"] = tool.title;
  return entry;
}

function normalizeToolResult(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }] };
  }
  if (result !== null && typeof result === "object" && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    if (
      "content" in record ||
      "structuredContent" in record ||
      "isError" in record
    ) {
      const out: Record<string, unknown> = {};
      if (record["content"] !== undefined) {
        out["content"] = rawJson(record["content"]);
      } else {
        out["content"] = [];
      }
      if (record["isError"] === true) out["isError"] = true;
      if (record["structuredContent"] !== undefined) {
        out["structuredContent"] = rawJson(record["structuredContent"]);
      }
      return out;
    }
  }
  return {
    content: [{ type: "text", text: jsonEncodeAny(result ?? null) }],
    structuredContent: rawJson(result ?? null),
  };
}

function toolErrorResult(id: string | number | null, text: string): string {
  return rpcResult(id, {
    content: [{ type: "text", text }],
    isError: true,
  });
}

function invalidParamsType(
  id: string | number | null,
  field: string,
  value: unknown,
): string {
  return rpcError(
    id,
    -32602,
    `invalid params: json: cannot unmarshal ${jsonKind(value)} into Go struct field params.${field} of type string`,
  );
}

function jsonKind(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

// checkRequest is the SDK's pre-flight validation; its failures are
// HTTP 400 plain text, not JSON-RPC errors, so a request with a bad
// method or a missing ID is never silently swallowed.
function checkRequest(message: RpcMessage): string | null {
  const info = serverMethods.get(message.method);
  if (info === undefined) {
    return `JSON RPC not handled: ${jsonQuote(message.method)} unsupported`;
  }
  if (info.notification && message.hasId) {
    return `invalid request: unexpected id for ${jsonQuote(message.method)}`;
  }
  if (!info.notification && !message.hasId) {
    return `invalid request: missing id for ${jsonQuote(message.method)}`;
  }
  if (!info.missingParamsOk && !message.hasParams) {
    return 'invalid request: missing required "params"';
  }
  return null;
}

// readBatch is the SDK's readBatch + jsonrpc2.DecodeMessage: an
// array is a batch (empty is malformed), anything else a single
// message; each message must carry jsonrpc "2.0", a string method,
// and an id that is a string, a number, or absent/null.
function readBatch(body: Uint8Array): {
  messages: RpcMessage[];
  isBatch: boolean;
} {
  const decoded = jsonUnmarshal(body);
  if (Array.isArray(decoded)) {
    if (decoded.length === 0) throw new PortError("empty batch");
    return { messages: decoded.map(decodeMessage), isBatch: true };
  }
  return { messages: [decodeMessage(decoded)], isBatch: false };
}

function decodeMessage(value: unknown): RpcMessage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PortError(
      "unmarshaling jsonrpc message: json: cannot unmarshal into Go value of type jsonrpc2.wireDecode",
    );
  }
  const record = value as Record<string, unknown>;
  const tag = record["jsonrpc"];
  if (tag !== "2.0") {
    throw new PortError(
      `invalid message version tag ${jsonQuote(typeof tag === "string" ? tag : "")}; expected "2.0"`,
    );
  }
  const rawId = record["id"];
  let id: string | number | null = null;
  let hasId = false;
  if (typeof rawId === "string") {
    id = rawId;
    hasId = true;
  } else if (typeof rawId === "number") {
    // MakeID truncates to int64.
    id = Math.trunc(rawId);
    hasId = true;
  } else if (rawId !== undefined && rawId !== null) {
    throw new PortError(
      `parse error: invalid ID type ${typeof rawId === "boolean" ? "bool" : jsonKind(rawId)}`,
    );
  }
  if (!("method" in record)) {
    // A response message: only valid with an id, and a stateless
    // server has nothing awaiting one — the SDK publishes it and
    // answers 202. Represent it as a no-op notification.
    if (!hasId) throw new PortError("invalid request");
    return {
      id,
      hasId: false,
      method: "notifications/cancelled",
      params: null,
      hasParams: false,
    };
  }
  const method = record["method"];
  if (typeof method !== "string") {
    throw new PortError(
      "unmarshaling jsonrpc message: json: cannot unmarshal into Go struct field wireDecode.method of type string",
    );
  }
  return {
    id,
    hasId,
    method,
    params: "params" in record ? record["params"] : null,
    hasParams: "params" in record,
  };
}

function streamableAccepts(value: string): {
  jsonOk: boolean;
  streamOk: boolean;
} {
  let jsonOk = false;
  let streamOk = false;
  for (const raw of value.split(",")) {
    const base = raw.split(";")[0].trim().toLowerCase();
    if (base === "application/json" || base === "application/*") {
      jsonOk = true;
    } else if (base === "text/event-stream" || base === "text/*") {
      streamOk = true;
    } else if (base === "*/*") {
      jsonOk = true;
      streamOk = true;
    }
  }
  return { jsonOk, streamOk };
}

function baseMediaType(value: string): string {
  const semi = value.indexOf(";");
  const base = (semi === -1 ? value : value.slice(0, semi))
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(base)) return "";
  return base;
}

// httpError is Go's http.Error: plain text, newline-terminated.
function httpError(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(message + "\n", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

// --- Ordered JSON encoding -------------------------------------------
// Go marshals structs in field order and maps with sorted keys; the
// values built above are structs, the rawJson-wrapped ones are maps
// or arbitrary handler output.

class RawJson {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

function rawJson(value: unknown): RawJson {
  return new RawJson(jsonEncodeAny(value));
}

function encodeOrdered(value: unknown): string {
  if (value instanceof RawJson) return value.text;
  if (Array.isArray(value)) {
    return "[" + value.map(encodeOrdered).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const parts = Object.keys(record).map(
      (key) => `${jsonQuote(key)}:${encodeOrdered(record[key])}`,
    );
    return "{" + parts.join(",") + "}";
  }
  return jsonEncodeAny(value);
}

function rpcResult(
  id: string | number | null,
  result: Record<string, unknown>,
): string {
  return `{"jsonrpc":"2.0","id":${jsonEncodeAny(id)},"result":${encodeOrdered(result)}}`;
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
): string {
  return `{"jsonrpc":"2.0","id":${jsonEncodeAny(id)},"error":{"code":${code},"message":${jsonQuote(message)}}}`;
}

function compareUtf8(a: string, b: string): number {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
}

// --- Input-schema validation (subset) --------------------------------

// Reject unsupported and malformed schemas before evaluating any branch.
function checkSchema(schema: unknown): string | null {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return "unsupported schema";
  const record = schema as Record<string, unknown>;
  const allowed = new Set(["type", "required", "properties", "items", "enum", "const", "additionalProperties", "allOf", "anyOf", "oneOf", "minItems", "maxItems", "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "description", "title", "default"]);
  for (const key of Object.keys(record)) if (!allowed.has(key)) return "unsupported schema";
  const types = ["object", "array", "string", "boolean", "number", "integer", "null"];
  if ("type" in record) {
    const t = record["type"];
    if (!(typeof t === "string" && types.includes(t)) && !(Array.isArray(t) && t.length > 0 && t.every(x => typeof x === "string" && types.includes(x)) && new Set(t).size === t.length)) return "unsupported schema";
  }
  if ("required" in record && !(Array.isArray(record["required"]) && record["required"].every(x => typeof x === "string") && new Set(record["required"]).size === record["required"].length)) return "unsupported schema";
  if ("enum" in record && !(Array.isArray(record["enum"]) && record["enum"].length > 0)) return "unsupported schema";
  for (const key of ["allOf", "anyOf", "oneOf"]) if (key in record) {
    const subs = record[key];
    if (!Array.isArray(subs) || subs.length === 0 || subs.some(sub => checkSchema(sub) !== null)) return "unsupported schema";
  }
  if ("properties" in record) {
    const props = record["properties"];
    if (props === null || typeof props !== "object" || Array.isArray(props) || Object.values(props).some(sub => checkSchema(sub) !== null)) return "unsupported schema";
  }
  if ("items" in record && checkSchema(record["items"]) !== null) return "unsupported schema";
  if ("additionalProperties" in record && typeof record["additionalProperties"] !== "boolean" && checkSchema(record["additionalProperties"]) !== null) return "unsupported schema";
  for (const key of ["minItems", "maxItems", "minLength", "maxLength"]) if (key in record && !(typeof record[key] === "number" && Number.isInteger(record[key]) && (record[key] as number) >= 0)) return "unsupported schema";
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) if (key in record && !(typeof record[key] === "number" && Number.isFinite(record[key]))) return "unsupported schema";
  if ("pattern" in record) {
    if (typeof record["pattern"] !== "string") return "unsupported schema";
    try { new RegExp(record["pattern"]); } catch { return "unsupported schema"; }
  }
  return null;
}

function validateAgainstSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
): string | null {
  const where = path === "" ? "arguments" : `arguments${path}`;
  const enumValues = schema["enum"];
  if (Array.isArray(enumValues)) {
    const encoded = jsonEncodeAny(value ?? null);
    if (!enumValues.some((entry) => jsonEncodeAny(entry ?? null) === encoded)) {
      return `${where}: value is not one of the allowed enum values`;
    }
  }
  if ("const" in schema) {
    if (jsonEncodeAny(schema["const"] ?? null) !== jsonEncodeAny(value ?? null)) {
      return `${where}: value does not equal the schema const`;
    }
  }
  for (const key of ["allOf"] as const) {
    const subs = schema[key];
    if (Array.isArray(subs)) {
      for (const sub of subs) {
        if (sub !== null && typeof sub === "object" && !Array.isArray(sub)) {
          const err = validateAgainstSchema(
            sub as Record<string, unknown>,
            value,
            path,
          );
          if (err !== null) return err;
        }
      }
    }
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const subs = schema[key];
    if (Array.isArray(subs) && subs.length > 0) {
      const matches = subs.filter(
        (sub) =>
          sub !== null &&
          typeof sub === "object" &&
          !Array.isArray(sub) &&
          validateAgainstSchema(sub as Record<string, unknown>, value, path) ===
            null,
      ).length;
      if (key === "anyOf" && matches === 0) {
        return `${where}: value does not match any of the anyOf schemas`;
      }
      if (key === "oneOf" && matches !== 1) {
        return `${where}: value does not match exactly one of the oneOf schemas`;
      }
    }
  }
  const type = schema["type"];
  const types =
    typeof type === "string"
      ? [type]
      : Array.isArray(type)
        ? type.filter((entry): entry is string => typeof entry === "string")
        : [];
  if (types.length > 0 && !types.some((t) => matchesType(t, value))) {
    return `${where}: expected ${types.join(" or ")}, got ${jsonKind(value)}`;
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !Object.hasOwn(record, key)) {
          return `${where}: missing required property ${jsonQuote(key)}`;
        }
      }
    }
    const properties =
      schema["properties"] !== null &&
      typeof schema["properties"] === "object" &&
      !Array.isArray(schema["properties"])
        ? (schema["properties"] as Record<string, unknown>)
        : {};
    for (const [key, entry] of Object.entries(record)) {
      const sub = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (
        sub !== null &&
        typeof sub === "object" &&
        !Array.isArray(sub)
      ) {
        const err = validateAgainstSchema(
          sub as Record<string, unknown>,
          entry,
          `${path}.${key}`,
        );
        if (err !== null) return err;
      } else if (schema["additionalProperties"] === false) {
        return `${where}: additional property ${jsonQuote(key)} is not allowed`;
      } else if (
        schema["additionalProperties"] !== null &&
        typeof schema["additionalProperties"] === "object" &&
        !Array.isArray(schema["additionalProperties"])
      ) {
        const err = validateAgainstSchema(
          schema["additionalProperties"] as Record<string, unknown>,
          entry,
          `${path}.${key}`,
        );
        if (err !== null) return err;
      }
    }
  }
  if (Array.isArray(value)) {
    const items = schema["items"];
    if (items !== null && typeof items === "object" && !Array.isArray(items)) {
      for (let i = 0; i < value.length; i++) {
        const err = validateAgainstSchema(
          items as Record<string, unknown>,
          value[i],
          `${path}[${i}]`,
        );
        if (err !== null) return err;
      }
    }
    const minItems = schema["minItems"];
    if (typeof minItems === "number" && value.length < minItems) {
      return `${where}: array has fewer than ${minItems} items`;
    }
    const maxItems = schema["maxItems"];
    if (typeof maxItems === "number" && value.length > maxItems) {
      return `${where}: array has more than ${maxItems} items`;
    }
  }
  if (typeof value === "string") {
    const minLength = schema["minLength"];
    if (typeof minLength === "number" && [...value].length < minLength) {
      return `${where}: string is shorter than ${minLength} characters`;
    }
    const maxLength = schema["maxLength"];
    if (typeof maxLength === "number" && [...value].length > maxLength) {
      return `${where}: string is longer than ${maxLength} characters`;
    }
    const pattern = schema["pattern"];
    if (typeof pattern === "string") {
      try {
        if (!new RegExp(pattern).test(value)) {
          return `${where}: string does not match pattern ${jsonQuote(pattern)}`;
        }
      } catch {
        // An invalid pattern is the schema author's bug; the SDK
        // rejects the schema at registration, which this seam
        // cannot reproduce for every draft feature.
      }
    }
  }
  if (typeof value === "number") {
    const minimum = schema["minimum"];
    if (typeof minimum === "number" && value < minimum) {
      return `${where}: value is less than the minimum ${minimum}`;
    }
    const maximum = schema["maximum"];
    if (typeof maximum === "number" && value > maximum) {
      return `${where}: value is greater than the maximum ${maximum}`;
    }
    const exclusiveMinimum = schema["exclusiveMinimum"];
    if (typeof exclusiveMinimum === "number" && value <= exclusiveMinimum) {
      return `${where}: value is not greater than ${exclusiveMinimum}`;
    }
    const exclusiveMaximum = schema["exclusiveMaximum"];
    if (typeof exclusiveMaximum === "number" && value >= exclusiveMaximum) {
      return `${where}: value is not less than ${exclusiveMaximum}`;
    }
  }
  return null;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}
