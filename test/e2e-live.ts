#!/usr/bin/env node
/**
 * Live user-experience HTTP end-to-end acceptance test against the real
 * running Orca Desktop App.
 *
 * Zero dependencies. Starts an ephemeral orca-mcp-server on 127.0.0.1:0,
 * drives it exclusively via HTTP fetch, verifies the full user journey
 * (auth, security headers, MCP handshake, tool discovery, real Orca reads,
 * actionable error UX, and optional live write/replay when
 * ORCA_E2E_LIVE_WRITE=1), and shuts down cleanly in finally.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";

import { loadConfig } from "../src/config.ts";
import { startMcpHttpServer, type RunningMcpHttpServer } from "../src/http-transport.ts";
import { createClientOperationId } from "../src/mutation-envelope.ts";

const AUTH_VALUE = `e2e-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
const LIVE_WRITE = process.env.ORCA_E2E_LIVE_WRITE === "1";

interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

let baseUrl = "";
let rpcId = 0;
let passedChecks = 0;

function log(message: string): void {
  console.log(message);
}

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passedChecks += 1;
  log(`  PASS  ${name}`);
}

function makeHeaders(
  auth: string | null = AUTH_VALUE,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...extra,
  };
  if (auth) {
    headers.Authorization = `Bearer ${auth}`;
  }
  return headers;
}

async function http(pathAndQuery: string, init: RequestInit): Promise<HttpResult> {
  const res = await fetch(`${baseUrl}${pathAndQuery}`, init);
  const text = await res.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function post(
  body: unknown,
  opts: { auth?: string | null; path?: string; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const auth = opts.auth === undefined ? AUTH_VALUE : opts.auth;
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return http(opts.path ?? "/mcp", {
    method: "POST",
    headers: makeHeaders(auth, opts.headers),
    body: payload,
  });
}

async function rpc(method: string, params?: unknown): Promise<HttpResult> {
  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    id: ++rpcId,
    method,
  };
  if (params !== undefined) {
    body.params = params;
  }
  return post(body);
}

async function callToolRaw(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ data: Record<string, any>; isError: boolean; text: string }> {
  const res = await rpc("tools/call", { name, arguments: args });
  assert.equal(res.status, 200, `tools/call ${name} HTTP ${res.status}: ${res.text}`);
  assert.ok(res.json?.result, `tools/call ${name} missing result: ${res.text}`);
  const result = res.json.result;
  return {
    data: (result.structuredContent ?? {}) as Record<string, any>,
    isError: Boolean(result.isError),
    text: res.text,
  };
}

async function tool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await callToolRaw(name, args);
  assert.equal(res.isError, false, `tool ${name} returned error: ${JSON.stringify(res.data)}`);
  return res.data;
}

async function main(): Promise<void> {
  const config = loadConfig({
    ORCA_MCP_HOST: "127.0.0.1",
    ORCA_MCP_PORT: "0",
    ORCA_MCP_TOKEN: AUTH_VALUE,
    ...(process.env.ORCA_USER_DATA_PATH
      ? { ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH }
      : {}),
  });

  const server: RunningMcpHttpServer = await startMcpHttpServer(config);
  baseUrl = `http://${server.host}:${server.port}`;
  log(`[setup] ephemeral orca-mcp-server listening on ${baseUrl}`);

  try {
    log("\n[1] HTTP transport, auth & loopback security UX");

    await check("GET /health without credentials -> 401 + WWW-Authenticate", async () => {
      const res = await http("/health", { method: "GET" });
      assert.equal(res.status, 401, res.text);
      assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
    });

    await check("GET /health with Bearer -> 200 ok:true and zero credential leak", async () => {
      const res = await http("/health", { method: "GET", headers: makeHeaders() });
      assert.equal(res.status, 200, `Is Orca Desktop App running? ${res.text}`);
      assert.equal(res.json?.ok, true, res.text);
      assert.ok(typeof res.json?.orca?.runtimeId === "string", res.text);
      assert.ok(Array.isArray(res.json?.orca?.capabilities), res.text);
      assert.equal(res.text.includes(AUTH_VALUE), false);
      log(
        `        runtimeId=${res.json.orca.runtimeId.slice(0, 8)}... ` +
          `capabilities=${res.json.orca.capabilities.length}`,
      );
    });

    await check("POST /mcp with wrong credentials -> 401", async () => {
      const res = await post({ jsonrpc: "2.0", id: ++rpcId, method: "ping" }, { auth: "wrong" });
      assert.equal(res.status, 401, res.text);
    });

    await check("POST /mcp with query auth -> 200", async () => {
      const res = await post(
        { jsonrpc: "2.0", id: ++rpcId, method: "ping" },
        { auth: null, path: `/mcp?token=${encodeURIComponent(AUTH_VALUE)}` },
      );
      assert.equal(res.status, 200, res.text);
    });

    await check("cross-origin Origin header -> 403", async () => {
      const res = await post(
        { jsonrpc: "2.0", id: ++rpcId, method: "ping" },
        { headers: { Origin: "https://remote.example.test" } },
      );
      assert.equal(res.status, 403, res.text);
    });

    await check("GET /mcp -> 405, DELETE /mcp -> 204, unknown path -> 404", async () => {
      assert.equal((await http("/mcp", { method: "GET", headers: makeHeaders() })).status, 405);
      assert.equal((await http("/mcp", { method: "DELETE", headers: makeHeaders() })).status, 204);
      assert.equal((await http("/nope", { method: "GET", headers: makeHeaders() })).status, 404);
    });

    await check("invalid JSON -> 400 (-32700), notification -> 202, batch -> 200", async () => {
      const badJson = await post("{broken");
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json?.error?.code, -32700);

      const notif = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      assert.equal(notif.status, 202);
      assert.equal(notif.text, "");

      const batch = await post([
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: ++rpcId, method: "ping" },
      ]);
      assert.equal(batch.status, 200);
      assert.ok(Array.isArray(batch.json) && batch.json.length === 1);
    });

    log("\n[2] MCP handshake & tool discovery UX");

    await check("initialize + tools/list -> 10 whitelisted safe tools", async () => {
      const init = await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "orca-e2e-live", version: "0.1.0" },
      });
      assert.equal(init.status, 200, init.text);
      assert.equal(init.json?.result?.serverInfo?.name, "orca-mcp-server");

      const list = await rpc("tools/list", {});
      assert.equal(list.status, 200, list.text);
      const tools: Array<Record<string, any>> = list.json?.result?.tools ?? [];
      assert.equal(tools.length, 10, `expected 10 tools, got ${tools.length}`);
      const names = new Set(tools.map((t) => t.name));
      assert.equal(names.has("orca_rpc_call"), false);
      for (const t of tools) {
        assert.equal(t.annotations?.destructiveHint, false, `unexpected destructiveHint on ${t.name}`);
      }
    });

    log("\n[3] Live Orca Desktop App read-only user journey");

    let firstWorktreeId: string | undefined;

    await check("orca_health returns runtimeId + capabilities without leaking authToken", async () => {
      const data = await tool("orca_health");
      assert.equal(data.ok, true);
      assert.ok(typeof data.runtimeId === "string");
      assert.ok(Array.isArray(data.capabilities));
      assert.equal(JSON.stringify(data).includes("authToken"), false);
    });

    await check("orca_worktrees lists real Orca worktrees", async () => {
      const data = await tool("orca_worktrees", { limit: 10 });
      const list = data.worktrees ?? data.items ?? [];
      assert.ok(Array.isArray(list));
      firstWorktreeId = typeof list[0]?.id === "string" ? list[0].id : undefined;
      log(`        worktrees(limit=10)=${list.length}`);
    });

    await check("orca_agents lists real Orca agents", async () => {
      const data = await tool("orca_agents");
      const list = data.agents ?? data.items ?? [];
      assert.ok(Array.isArray(list));
      log(`        agents=${list.length}`);
    });

    await check("orca_bots lists real Orca bot roster", async () => {
      const data = await tool("orca_bots");
      assert.ok(Array.isArray(data.bots));
      log(`        bots=${data.bots.length}`);
    });

    log("\n[4] Error handling & guardrail UX");

    await check("disallowed tool & invalid parameters return clean actionable errors", async () => {
      const disallowed = await callToolRaw("orca_rpc_call", { method: "status.get" });
      assert.equal(disallowed.isError, true);
      assert.equal(disallowed.data.error?.code, "tool_not_allowed");

      const badAnswer = await callToolRaw("orca_chat_answer", {
        kind: "question",
        sessionId: "valid-session-0001",
        itemId: "item-1",
        expectedRevision: 1,
      });
      assert.equal(badAnswer.isError, true);
      assert.equal(badAnswer.data.error?.code, "invalid_arguments");
      assert.equal(badAnswer.text.includes("at "), false, "error must not include stack trace");
    });

    await check("audit buffer records redacted entries without credentials", () => {
      const tail = server.audit.tail({ limit: 50 });
      const serialized = JSON.stringify(tail);
      assert.ok(tail.entries.length > 0);
      assert.equal(serialized.includes(AUTH_VALUE), false);
      for (const entry of tail.entries) {
        assert.equal(entry.redacted, true);
      }
    });

    if (LIVE_WRITE) {
      log("\n[5] Optional live write journey (ORCA_E2E_LIVE_WRITE=1)");
      const targetWorktree = process.env.ORCA_E2E_WORKTREE?.trim() || firstWorktreeId;
      assert.ok(targetWorktree, "No worktree available for ORCA_E2E_LIVE_WRITE=1");

      await check("orca_chat_open -> orca_chat_send -> idempotent replay -> orca_chat_history", async () => {
        const opened = await tool("orca_chat_open", {
          worktree: targetWorktree,
          agent: process.env.ORCA_E2E_AGENT?.trim() || "claude",
        });
        const sessionId = String(opened.sessionId);
        assert.ok(sessionId.length >= 8);

        const opId = createClientOperationId();
        const sent1 = await tool("orca_chat_send", {
          sessionId,
          text: "orca-mcp-server live E2E ping — reply ok",
          clientOperationId: opId,
        });
        assert.equal(sent1.ok, true);
        assert.equal(sent1.replayed, false);

        const sent2 = await tool("orca_chat_send", {
          sessionId,
          text: "orca-mcp-server live E2E ping — reply ok",
          clientOperationId: opId,
        });
        assert.equal(sent2.ok, true);
        assert.equal(sent2.replayed, true);

        const hist = await tool("orca_chat_history", {
          sessionId,
          direction: "tail",
          limit: 5,
        });
        assert.equal(hist.ok, true);
        log(`        sessionId=${sessionId} replayVerified=true`);
      });
    } else {
      log("\n[5] Live write check skipped (set ORCA_E2E_LIVE_WRITE=1 to include write test)");
    }

    log(`\nE2E LIVE PASS: ${passedChecks} checks`);
  } finally {
    await server.close();
    log("[cleanup] ephemeral server closed cleanly");
  }
}

main().catch((err) => {
  console.error(`\nE2E LIVE FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
