import crypto from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { AuditLogger } from "./audit.ts";
import { isLoopbackHost, type ServerConfig } from "./config.ts";
import {
  createMcpDispatcher,
  jsonRpcError,
  SERVER_NAME,
  SERVER_VERSION,
  type JsonRpcResponse,
} from "./mcp-server.ts";
import { OrcaClient } from "./orca-client.ts";
import {
  createToolRuntime,
  type ToolCapabilityMap,
  type ToolRuntime,
} from "./tools.ts";

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function sendUnauthorized(res: ServerResponse): void {
  const payload = JSON.stringify({ error: "Unauthorized" });
  res.writeHead(401, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "WWW-Authenticate": `Bearer realm="${SERVER_NAME}"`,
  });
  res.end(payload);
}

function constantTimeTokenMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function isAuthorized(
  req: IncomingMessage,
  url: URL,
  expectedToken: string | null,
): boolean {
  if (!expectedToken) {
    return true;
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const provided = authHeader.slice("Bearer ".length).trim();
    if (constantTimeTokenMatch(expectedToken, provided)) {
      return true;
    }
  }
  const queryToken = url.searchParams.get("token")?.trim();
  if (queryToken && constantTimeTokenMatch(expectedToken, queryToken)) {
    return true;
  }
  return false;
}

function checkLoopbackSecurity(
  req: IncomingMessage,
  config: ServerConfig,
): { ok: true } | { ok: false; status: number; reason: string } {
  if (config.allowRemoteOrigin || !isLoopbackHost(config.host)) {
    return { ok: true };
  }

  const hostHeader = req.headers.host;
  if (hostHeader && !isLoopbackHost(hostHeader)) {
    return {
      ok: false,
      status: 403,
      reason: `Forbidden Host header '${hostHeader}' on loopback server`,
    };
  }

  const originHeader = req.headers.origin;
  if (originHeader) {
    let originHost: string;
    try {
      originHost = new URL(originHeader).hostname;
    } catch {
      return {
        ok: false,
        status: 403,
        reason: `Forbidden malformed Origin header '${originHeader}'`,
      };
    }
    if (!isLoopbackHost(originHost)) {
      return {
        ok: false,
        status: 403,
        reason: `Forbidden cross-origin request from '${originHeader}'`,
      };
    }
  }

  return { ok: true };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(new Error("Request body exceeds maximum allowed size"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });

    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export interface CreatedMcpHttpServer {
  httpServer: http.Server;
  client: OrcaClient;
  tools: ToolRuntime;
  audit: AuditLogger;
}

export interface RunningMcpHttpServer extends CreatedMcpHttpServer {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export function createMcpHttpServer(
  config: ServerConfig,
  overrides: {
    capabilityMap?: ToolCapabilityMap;
  } = {},
): CreatedMcpHttpServer {
  let toolsRef: ToolRuntime | null = null;
  const client = new OrcaClient({
    userDataPath: config.userDataPath,
    defaultTimeoutMs: config.requestTimeoutMs,
    onRuntimeRestart: () => {
      toolsRef?.fenceCache.clear();
    },
  });
  const tools = createToolRuntime({
    client,
    enabledTools: config.enabledTools,
    capabilityMap: overrides.capabilityMap,
  });
  toolsRef = tools;

  const audit = new AuditLogger({
    bufferSize: config.auditBufferSize,
    logPath: config.auditLogPath,
  });
  const dispatcher = createMcpDispatcher({ tools, audit });

  const httpServer = http.createServer(async (req, res) => {
    const reqStart = Date.now();
    const serverBaseUrl = `http://${req.headers.host ?? `${config.host}:${config.port}`}`;
    const url = new URL(req.url ?? "/", serverBaseUrl);

    const security = checkLoopbackSecurity(req, config);
    if (!security.ok) {
      audit.record({
        kind: "security",
        action: "loopback.denied",
        status: security.status,
        error_code: "forbidden_origin_or_host",
      });
      sendJson(res, security.status, { error: security.reason });
      return;
    }

    // Token auth covers both /health and /mcp (deliberately stricter than herdr-mcp-server).
    if (url.pathname === "/health" && req.method === "GET") {
      if (!isAuthorized(req, url, config.token)) {
        audit.record({
          kind: "security",
          action: "health.auth_denied",
          status: 401,
          error_code: "unauthorized",
        });
        sendUnauthorized(res);
        return;
      }
      try {
        const meta = client.readFreshMetadata();
        const status = await client.call<Record<string, unknown>>("status.get", undefined, {
          timeoutMs: Math.min(config.requestTimeoutMs, 3_000),
        });
        const caps =
          status.result &&
          typeof status.result === "object" &&
          Array.isArray((status.result as Record<string, unknown>).capabilities)
            ? (status.result as Record<string, unknown>).capabilities
            : [];
        audit.record({
          kind: "http",
          action: "health.get",
          status: 200,
          duration_ms: Date.now() - reqStart,
        });
        sendJson(res, 200, {
          ok: true,
          server: SERVER_NAME,
          version: SERVER_VERSION,
          orca: {
            runtimeId: meta.metadata.runtimeId,
            capabilities: caps,
          },
        });
      } catch (err) {
        audit.record({
          kind: "http",
          action: "health.get",
          status: 503,
          error_code: "orca_unavailable",
          duration_ms: Date.now() - reqStart,
        });
        sendJson(res, 503, {
          ok: false,
          server: SERVER_NAME,
          version: SERVER_VERSION,
          error: err instanceof Error ? err.message : "Orca runtime unavailable",
        });
      }
      return;
    }

    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not Found. Use POST /mcp or GET /health." });
      return;
    }

    if (!isAuthorized(req, url, config.token)) {
      audit.record({
        kind: "security",
        action: "mcp.auth_denied",
        status: 401,
        error_code: "unauthorized",
      });
      sendUnauthorized(res);
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "GET" || req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE", "Cache-Control": "no-store" });
      res.end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      sendJson(
        res,
        413,
        jsonRpcError(null, -32600, err instanceof Error ? err.message : "Body read failed"),
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, "Parse error: invalid JSON"));
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        sendJson(res, 400, jsonRpcError(null, -32600, "Invalid Request: empty batch"));
        return;
      }
      const responses = (
        await Promise.all(parsed.map((item) => dispatcher.handleMessage(item)))
      ).filter((item): item is JsonRpcResponse => item !== null);
      if (responses.length === 0) {
        res.writeHead(202, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      sendJson(res, 200, responses);
      return;
    }

    const response = await dispatcher.handleMessage(parsed);
    if (response === null) {
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }
    sendJson(res, 200, response);
  });

  return { httpServer, client, tools, audit };
}

export async function startMcpHttpServer(
  config: ServerConfig,
  overrides: {
    capabilityMap?: ToolCapabilityMap;
  } = {},
): Promise<RunningMcpHttpServer> {
  const created = createMcpHttpServer(config, overrides);
  await new Promise<void>((resolve, reject) => {
    created.httpServer.once("error", reject);
    created.httpServer.listen(config.port, config.host, () => {
      created.httpServer.off("error", reject);
      resolve();
    });
  });

  const address = created.httpServer.address();
  const actualPort = address && typeof address === "object" ? address.port : config.port;

  return {
    ...created,
    host: config.host,
    port: actualPort,
    url: `http://${config.host}:${actualPort}/mcp`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        created.httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
