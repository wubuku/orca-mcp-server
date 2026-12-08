import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { loadConfig } from "../src/config.ts";
import { startMcpHttpServer, type RunningMcpHttpServer } from "../src/http-transport.ts";
import { FakeOrcaRuntimeServer } from "./fake-runtime-server.ts";
import { createTempDir, httpRequest, mcpPost, removeTempDir } from "./helpers.ts";

const cleanupDirs: string[] = [];
const activeFakes: FakeOrcaRuntimeServer[] = [];
const activeHttp: RunningMcpHttpServer[] = [];

afterEach(async () => {
  while (activeHttp.length > 0) {
    await activeHttp.pop()!.close();
  }
  while (activeFakes.length > 0) {
    await activeFakes.pop()!.stop();
  }
  while (cleanupDirs.length > 0) {
    removeTempDir(cleanupDirs.pop()!);
  }
});

describe("MCP Streamable HTTP transport & audit", () => {
  it("handles auth (Bearer + query including /health), routes (405/204/404/413/503), and loopback 403", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const auditLogPath = path.join(dir, "audit.jsonl");

    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeFakes.push(fake);
    await fake.start();

    const authValue = "sample-auth-value-99";
    const config = loadConfig({
      ORCA_MCP_HOST: "127.0.0.1",
      ORCA_MCP_PORT: "0",
      ORCA_MCP_TOKEN: authValue,
      ORCA_USER_DATA_PATH: dir,
      ORCA_MCP_AUDIT_LOG_PATH: auditLogPath,
    });
    const server = await startMcpHttpServer(config);
    activeHttp.push(server);

    // 1) /health requires auth (401 + WWW-Authenticate without credential).
    const healthNoAuth = await httpRequest({ port: server.port, path: "/health" });
    assert.equal(healthNoAuth.status, 401);
    assert.match(String(healthNoAuth.headers["www-authenticate"]), /Bearer/);

    // 2) /health succeeds with Bearer credential and does not leak credentials.
    const healthOk = await httpRequest({
      port: server.port,
      path: "/health",
      headers: { Authorization: `Bearer ${authValue}` },
    });
    assert.equal(healthOk.status, 200);
    assert.equal((healthOk.json as Record<string, unknown>).ok, true);
    assert.equal(healthOk.text.includes(authValue), false);
    assert.equal(healthOk.text.includes(fake.authToken), false);

    // 3) Loopback Host & Origin protection -> 403.
    const badHost = await httpRequest({
      port: server.port,
      path: "/health",
      headers: { Host: "remote.example.test:8788", Authorization: `Bearer ${authValue}` },
    });
    assert.equal(badHost.status, 403);

    const badOrigin = await httpRequest({
      port: server.port,
      path: "/mcp",
      method: "POST",
      headers: {
        Origin: "https://remote.example.test",
        Authorization: `Bearer ${authValue}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(badOrigin.status, 403);

    // 4) GET /mcp -> 405, DELETE /mcp -> 204, unknown -> 404.
    const getMcp = await httpRequest({
      port: server.port,
      method: "GET",
      path: "/mcp",
      headers: { Authorization: `Bearer ${authValue}` },
    });
    assert.equal(getMcp.status, 405);

    const delMcp = await httpRequest({
      port: server.port,
      method: "DELETE",
      path: "/mcp",
      headers: { Authorization: `Bearer ${authValue}` },
    });
    assert.equal(delMcp.status, 204);

    const notFound = await httpRequest({
      port: server.port,
      method: "GET",
      path: "/unknown",
      headers: { Authorization: `Bearer ${authValue}` },
    });
    assert.equal(notFound.status, 404);

    // 5) Query auth works for /mcp.
    const pingQuery = await mcpPost(
      server.port,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { queryToken: authValue },
    );
    assert.equal(pingQuery.status, 200);
    assert.deepEqual(pingQuery.json, { jsonrpc: "2.0", id: 1, result: {} });

    // 6) Oversized >2 MiB body -> 413.
    const hugeBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "orca_chat_send",
        arguments: { sessionId: "ext-session-0001", text: "a".repeat(2.1 * 1024 * 1024) },
      },
    });
    const tooLarge = await mcpPost(server.port, hugeBody, { token: authValue });
    assert.equal(tooLarge.status, 413);

    // 7) Audit log redaction (no credentials, no message text).
    const sampleText = "PRIVATE_USER_MESSAGE_BODY_12345";
    const sendRes = await mcpPost(
      server.port,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "orca_chat_send",
          arguments: { sessionId: "ext-session-0001", text: sampleText },
        },
      },
      { token: authValue },
    );
    assert.equal(sendRes.status, 200);

    const auditContent = fs.readFileSync(auditLogPath, "utf8");
    assert.equal(auditContent.includes(authValue), false);
    assert.equal(auditContent.includes(fake.authToken), false);
    assert.equal(auditContent.includes(sampleText), false);
    assert.equal(auditContent.includes("orca_chat_send"), true);

    const tail = server.audit.tail();
    assert.equal(tail.entries.some((e) => e.action === "orca_chat_send"), true);

    // 8) When fake runtime stops, /health returns 503.
    await fake.stop();
    const healthDown = await httpRequest({
      port: server.port,
      path: "/health",
      headers: { Authorization: `Bearer ${authValue}` },
    });
    assert.equal(healthDown.status, 503);
    assert.equal((healthDown.json as Record<string, unknown>).ok, false);
  });

  it("supports MCP protocol version negotiation, notifications (202), and batch JSON-RPC", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeFakes.push(fake);
    await fake.start();

    const config = loadConfig({
      ORCA_MCP_HOST: "127.0.0.1",
      ORCA_MCP_PORT: "0",
      ORCA_USER_DATA_PATH: dir,
    });
    const server = await startMcpHttpServer(config);
    activeHttp.push(server);

    for (const version of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
      const init = await mcpPost(server.port, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      });
      assert.equal(init.status, 200);
      assert.equal(
        ((init.json as Record<string, unknown>).result as Record<string, unknown>).protocolVersion,
        version,
      );
    }

    const fallback = await mcpPost(server.port, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    assert.equal(
      ((fallback.json as Record<string, unknown>).result as Record<string, unknown>).protocolVersion,
      "2025-03-26",
    );

    const notif = await mcpPost(server.port, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notif.status, 202);
    assert.equal(notif.text, "");

    const emptyBatch = await mcpPost(server.port, []);
    assert.equal(emptyBatch.status, 400);

    const batch = await mcpPost(server.port, [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 10, method: "ping" },
    ]);
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json, [{ jsonrpc: "2.0", id: 10, result: {} }]);
  });
});
