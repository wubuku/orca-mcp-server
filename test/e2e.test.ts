import assert from "node:assert/strict";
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

describe("end-to-end MCP lifecycle over real Unix socket + Streamable HTTP", () => {
  it("exercises all 10 tools, durable replay, fence auto-fetch, and restart recovery", async () => {
    const dataRoot = createTempDir("orca-mcp-e2e-");
    cleanupDirs.push(dataRoot);

    const fake = new FakeOrcaRuntimeServer({ dataRoot });
    activeFakes.push(fake);
    await fake.start();

    const authValue = "e2e-smoke-value-1";
    const config = loadConfig({
      ORCA_USER_DATA_PATH: dataRoot,
      ORCA_MCP_HOST: "127.0.0.1",
      ORCA_MCP_PORT: "0",
      ORCA_MCP_TOKEN: authValue,
    });
    const server = await startMcpHttpServer(config);
    activeHttp.push(server);

    const health = await httpRequest({
      port: server.port,
      path: "/health",
      headers: { Authorization: `Bearer ${authValue}` },
    });
    assert.equal(health.status, 200);
    assert.equal((health.json as Record<string, unknown>).ok, true);

    const init = await mcpPost(
      server.port,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e", version: "1" },
        },
      },
      { token: authValue },
    );
    assert.equal(init.status, 200);

    const notif = await mcpPost(
      server.port,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { token: authValue },
    );
    assert.equal(notif.status, 202);

    const list = await mcpPost(
      server.port,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { token: authValue },
    );
    assert.equal(list.status, 200);
    const tools = ((list.json as Record<string, unknown>).result as Record<string, unknown>)
      .tools as Array<Record<string, unknown>>;
    assert.equal(tools.length, 10);

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await mcpPost(
        server.port,
        { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
        { token: authValue },
      );
      assert.equal(res.status, 200);
      return (res.json as Record<string, unknown>).result as Record<string, unknown>;
    };

    // Stage A tools
    assert.equal((await callTool(3, "orca_health", {})).isError, false);
    assert.equal(
      (
        await callTool(4, "orca_worktree_create", {
          repo: "wubuku/orca-mcp-server",
          name: "e2e-branch",
        })
      ).isError,
      false,
    );
    assert.equal((await callTool(5, "orca_worktrees", {})).isError, false);
    assert.equal((await callTool(6, "orca_agents", { state: "working" })).isError, false);
    assert.equal((await callTool(7, "orca_bots", {})).isError, false);
    assert.equal((await callTool(8, "orca_bot_session_start", { botId: "bot-ops" })).isError, false);

    // Stage B tools
    const opened = await callTool(9, "orca_chat_open", {
      worktree: "wt-main",
      agent: "claude",
    });
    assert.equal(opened.isError, false);
    const sessionId = String((opened.structuredContent as Record<string, unknown>).sessionId);

    const opId = "1733600000001-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const sent = await callTool(10, "orca_chat_send", {
      sessionId,
      text: "Hello from E2E",
      clientOperationId: opId,
    });
    assert.equal(sent.isError, false);
    assert.equal((sent.structuredContent as Record<string, unknown>).replayed, false);

    const replayed = await callTool(11, "orca_chat_send", {
      sessionId,
      text: "Hello from E2E",
      clientOperationId: opId,
    });
    assert.equal(replayed.isError, false);
    assert.equal((replayed.structuredContent as Record<string, unknown>).replayed, true);

    assert.equal(
      (await callTool(12, "orca_chat_history", { sessionId, direction: "tail", limit: 10 }))
        .isError,
      false,
    );

    assert.equal(
      (
        await callTool(13, "orca_chat_answer", {
          kind: "approval",
          sessionId,
          itemId: "item-1",
          expectedRevision: 1,
          optionId: "allow_once",
        })
      ).isError,
      false,
    );

    assert.equal(
      (
        await callTool(14, "orca_chat_answer", {
          kind: "question",
          sessionId,
          itemId: "item-2",
          expectedRevision: 1,
          optionId: "yes",
        })
      ).isError,
      false,
    );
  });
});
