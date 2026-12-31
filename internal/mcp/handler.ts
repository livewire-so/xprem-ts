// Port of internal/mcp/handler.go.

import type { ServiceContext } from "../services/request_context.ts";
import type { McpService } from "./service.ts";

// McpHandler exposes the MCP endpoint to the router; authentication and
// CORS wrap it there.
export class McpHandler {
  readonly service: McpService;

  constructor(service: McpService) {
    this.service = service;
  }

  // globalHandler serves the single MCP endpoint every client connects to.
  async globalHandler(
    request: Request,
    context: ServiceContext,
  ): Promise<Response> {
    return this.service.streamable(request, context);
  }
}

export function newMcpHandler(service: McpService): McpHandler {
  return new McpHandler(service);
}
