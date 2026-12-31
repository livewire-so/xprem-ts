// Port of internal/mcp/service.go.
//
// Pending seam: Go builds on the official MCP Go SDK's streamable-HTTP
// transport (Stateless, DisableLocalhostProtection). No MCP SDK is a
// dependency of the TS port yet, so the transport here is the
// stateless JSON-RPC subset MCP clients exercise — initialize, ping,
// tools/list, tools/call, notifications — over the same per-request
// server construction. When an SDK lands (or mcptools pins the tool
// shape), McpServer/McpTool are the seam it replaces; the principal
// plumbing and per-request construction are the behavior to keep.

import { jsonEncodeAny, jsonUnmarshal } from "../gostd/encoding_json.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { version } from "../version/version.ts";
import {
  principalFromContext,
  type DashboardPrincipal,
  type PrincipalContext,
} from "../oauth/service.ts";
import { PortError } from "../types/errors.ts";

// McpTool is one tool a configurator registers, the mcp.Tool shape.
export class McpTool {
  name = "";
  description = "";
  inputSchema: Record<string, unknown> | null = null;
  outputSchema: Record<string, unknown> | null = null;
  annotations: Record<string, unknown> | null = null;

  constructor(init?: Partial<McpTool>) {
    Object.assign(this, init);
  }
}

// McpToolRequest is what a tool handler receives: the raw call params
// plus the authenticated principal (null when the caller has none —
// configurators and tools gate on it, this transport does not).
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

export type McpToolHandler = (
  ctx: AbortSignal,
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

  // addTool is mcp.AddTool: registering the same name twice is a
  // programming error and throws, like the SDK's panic.
  addTool(tool: McpTool, handler: McpToolHandler): void {
    if (tool.name === "") {
      throw new PortError("tool name is required");
    }
    if (this.tools.has(tool.name)) {
      throw new PortError(`tool ${tool.name} is already registered`);
    }
    this.tools.set(tool.name, { tool, handler });
  }
}

// ConfigureServer populates a request's server with the tools the principal
// may use. TS allows it to be async (a visibility check may read the
// database); Go's is synchronous.
export type ConfigureServer = (
  ctx: AbortSignal,
  principal: DashboardPrincipal | null,
  server: McpServer,
) => void | Promise<void>;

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
    context: PrincipalContext,
  ): Promise<Response> {
    if (request.method !== "POST") {
      // A stateless server has no server-initiated stream to GET and
      // no session to DELETE.
      return jsonRpcHttpError(405, -32000, "method not allowed");
    }
    let decoded: unknown;
    try {
      decoded = jsonUnmarshal(utf8Bytes(await request.text()));
    } catch {
      return jsonRpcResponse(null, {
        error: { code: -32700, message: "parse error" },
      });
    }
    const principal = principalFromContext(context);
    const server = new McpServer({
      name: "xprem",
      title: "xprem",
      version,
    });
    for (const configure of this.configurators) {
      await configure(context.signal, principal, server);
    }

    if (Array.isArray(decoded)) {
      const responses: unknown[] = [];
      for (const entry of decoded) {
        const response = await this.handleMessage(
          server,
          principal,
          context,
          entry,
        );
        if (response !== null) responses.push(response);
      }
      if (responses.length === 0) return new Response(null, { status: 202 });
      return jsonResponse(responses);
    }
    const response = await this.handleMessage(
      server,
      principal,
      context,
      decoded,
    );
    if (response === null) return new Response(null, { status: 202 });
    return jsonResponse(response);
  }

  private async handleMessage(
    server: McpServer,
    principal: DashboardPrincipal | null,
    context: PrincipalContext,
    message: unknown,
  ): Promise<Record<string, unknown> | null> {
    if (
      message === null ||
      typeof message !== "object" ||
      Array.isArray(message)
    ) {
      return rpcError(null, -32600, "invalid request");
    }
    const record = message as Record<string, unknown>;
    const id = record["id"];
    const isNotification = id === undefined;
    const method = record["method"];
    if (record["jsonrpc"] !== "2.0" || typeof method !== "string") {
      return isNotification ? null : rpcError(id, -32600, "invalid request");
    }
    if (isNotification) {
      // notifications/initialized and friends: acknowledged, no reply.
      return null;
    }
    const params =
      record["params"] !== null &&
      typeof record["params"] === "object" &&
      !Array.isArray(record["params"])
        ? (record["params"] as Record<string, unknown>)
        : null;
    switch (method) {
      case "initialize": {
        const requested = params?.["protocolVersion"];
        return rpcResult(id, {
          protocolVersion:
            typeof requested === "string" && requested !== ""
              ? requested
              : "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: {
            name: server.implementation.name,
            title: server.implementation.title,
            version: server.implementation.version,
          },
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list": {
        const tools = [...server.tools.values()].map(({ tool }) => {
          const entry: Record<string, unknown> = {
            name: tool.name,
            inputSchema: tool.inputSchema ?? { type: "object" },
          };
          if (tool.description !== "") entry["description"] = tool.description;
          if (tool.outputSchema !== null) {
            entry["outputSchema"] = tool.outputSchema;
          }
          if (tool.annotations !== null) {
            entry["annotations"] = tool.annotations;
          }
          return entry;
        });
        return rpcResult(id, { tools });
      }
      case "tools/call": {
        const name = params?.["name"];
        if (typeof name !== "string" || name === "") {
          return rpcError(id, -32602, "invalid params: tool name is required");
        }
        const registered = server.tools.get(name);
        if (registered === undefined) {
          return rpcError(id, -32602, `unknown tool ${name}`);
        }
        const rawArguments = params?.["arguments"];
        const args =
          rawArguments !== null &&
          typeof rawArguments === "object" &&
          !Array.isArray(rawArguments)
            ? (rawArguments as Record<string, unknown>)
            : null;
        let result: unknown;
        try {
          result = await registered.handler(context.signal, {
            params: { name, arguments: args },
            principal,
            signal: context.signal,
          });
        } catch (err) {
          // A tool failure is a tool result with isError, not a
          // protocol error — the model is meant to see and react.
          return rpcResult(id, {
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
            isError: true,
          });
        }
        return rpcResult(id, normalizeToolResult(result));
      }
      default:
        return rpcError(id, -32601, `method not found: ${method}`);
    }
  }
}

export function newMcpService(
  ...configurators: ConfigureServer[]
): McpService {
  return new McpService(...configurators);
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
      return record;
    }
  }
  return {
    content: [{ type: "text", text: jsonEncodeAny(result ?? null) }],
    structuredContent: result ?? null,
  };
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(
  id: unknown,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function jsonResponse(body: unknown): Response {
  return new Response(jsonEncodeAny(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function jsonRpcResponse(
  id: unknown,
  body: { error: { code: number; message: string } },
): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: body.error });
}

function jsonRpcHttpError(
  status: number,
  code: number,
  message: string,
): Response {
  return new Response(
    jsonEncodeAny({ jsonrpc: "2.0", id: null, error: { code, message } }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}
