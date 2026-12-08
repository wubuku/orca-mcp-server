import { type AuditLogger, extractSafeArgKeys } from "./audit.ts";
import { type ToolRuntime } from "./tools.ts";

export const SERVER_NAME = "orca-mcp-server";
export const SERVER_VERSION = "0.1.0";
export const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcError {
  const err: JsonRpcError = { jsonrpc: "2.0", id, error: { code, message } };
  if (data !== undefined) {
    err.error.data = data;
  }
  return err;
}

export function negotiateProtocolVersion(params: unknown): string {
  if (params && typeof params === "object" && !Array.isArray(params)) {
    const requested = (params as Record<string, unknown>).protocolVersion;
    if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)) {
      return requested;
    }
  }
  return DEFAULT_PROTOCOL_VERSION;
}

export interface McpDispatcher {
  handleMessage: (message: unknown) => Promise<JsonRpcResponse | null>;
}

export function createMcpDispatcher(options: {
  tools: ToolRuntime;
  audit: AuditLogger;
}): McpDispatcher {
  const { tools, audit } = options;

  async function handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }

    const req = message as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, "id");
    const id = hasId ? (req.id ?? null) : null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return jsonRpcError(id, -32600, "Invalid Request: expected jsonrpc '2.0' and string method");
    }

    // JSON-RPC notifications (e.g. notifications/initialized) receive no JSON body (HTTP 202).
    if (!hasId) {
      return null;
    }

    switch (req.method) {
      case "initialize": {
        const protocolVersion = negotiateProtocolVersion(req.params);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          },
        };
      }

      case "ping": {
        return { jsonrpc: "2.0", id, result: {} };
      }

      case "tools/list": {
        const listed = await tools.listTools();
        return { jsonrpc: "2.0", id, result: { tools: listed } };
      }

      case "tools/call": {
        if (!req.params || typeof req.params !== "object" || Array.isArray(req.params)) {
          return jsonRpcError(id, -32602, "Invalid params: expected object with 'name'");
        }
        const params = req.params as Record<string, unknown>;
        if (typeof params.name !== "string" || params.name.trim() === "") {
          return jsonRpcError(id, -32602, "Invalid params: 'name' must be a non-empty string");
        }
        const t0 = Date.now();
        const result = await tools.executeTool(params.name, params.arguments);
        const errCode =
          result.isError &&
          result.structuredContent.error &&
          typeof result.structuredContent.error === "object"
            ? String((result.structuredContent.error as Record<string, unknown>).code ?? "error")
            : undefined;
        audit.record({
          kind: "tool",
          action: params.name,
          arg_keys: extractSafeArgKeys(params.arguments),
          duration_ms: Date.now() - t0,
          ...(errCode ? { error_code: errCode } : {}),
        });
        return { jsonrpc: "2.0", id, result };
      }

      default:
        return jsonRpcError(id, -32601, `Method not found: ${req.method}`);
    }
  }

  return { handleMessage };
}
