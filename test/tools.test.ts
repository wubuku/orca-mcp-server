import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { MAX_PROMPT_BYTES } from "../src/mutation-envelope.ts";
import { OrcaClient } from "../src/orca-client.ts";
import { createToolRuntime, ORCA_TOOLS } from "../src/tools.ts";
import { FakeOrcaRuntimeServer } from "./fake-runtime-server.ts";
import { createTempDir, removeTempDir } from "./helpers.ts";

const cleanupDirs: string[] = [];
const activeServers: FakeOrcaRuntimeServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.stop();
  }
  while (cleanupDirs.length > 0) {
    removeTempDir(cleanupDirs.pop()!);
  }
});

describe("tools layer", () => {
  it("lists all 10 whitelisted tools with empty capabilities, and hides tools via injectable capabilityMap", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir, capabilities: [] });
    activeServers.push(fake);
    await fake.start();

    const client = new OrcaClient({ userDataPath: dir });
    const defaultRuntime = createToolRuntime({ client });
    const allListed = await defaultRuntime.listTools();
    assert.equal(allListed.length, 10);
    assert.equal(allListed.length, ORCA_TOOLS.length);

    // Inject test capability map requiring a capability fake server does not advertise.
    const gatedRuntime = createToolRuntime({
      client,
      capabilityMap: {
        orca_chat_open: ["agentSession.create.message.v1"],
      },
    });
    const degraded = await gatedRuntime.listTools();
    assert.equal(degraded.length, 9);
    assert.equal(
      degraded.some((t) => t.name === "orca_chat_open"),
      false,
    );

    // Once fake server declares the capability, orca_chat_open reappears.
    fake.capabilities = ["agentSession.create.message.v1"];
    const restored = await gatedRuntime.listTools();
    assert.equal(restored.length, 10);
  });

  it("enforces whitelist & ORCA_MCP_TOOLS subset and strips internal fields from outputs", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    const client = new OrcaClient({ userDataPath: dir });
    const runtime = createToolRuntime({
      client,
      enabledTools: new Set(["orca_health", "orca_worktrees", "orca_agents"]),
    });

    // Unknown or disabled tool is rejected with zero RPC calls.
    const unknown = await runtime.executeTool("orca_rpc_call", { method: "accounts.list" });
    assert.equal(unknown.isError, true);
    assert.equal((unknown.structuredContent.error as Record<string, unknown>).code, "tool_not_allowed");

    const disabledWrite = await runtime.executeTool("orca_worktree_create", { repo: "x" });
    assert.equal(disabledWrite.isError, true);
    assert.equal(fake.calls.length, 0);

    // Result stripping: authToken, _meta, _internalDebug never appear in MCP results.
    const health = await runtime.executeTool("orca_health", {});
    assert.equal(health.isError, false);
    const healthJson = JSON.stringify(health.structuredContent);
    assert.equal(healthJson.includes(fake.authToken), false);
    assert.equal(healthJson.includes("_internalDebug"), false);
    assert.equal(healthJson.includes("_meta"), false);
    assert.equal(health.structuredContent.runtimeId, fake.runtimeId);

    const worktrees = await runtime.executeTool("orca_worktrees", {});
    assert.equal(worktrees.isError, false);
    assert.equal(JSON.stringify(worktrees.structuredContent).includes(fake.authToken), false);
  });

  it("routes orca_bots to bots.roster, bots.activity, and bots.chats and supports orca_bot_session_start", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    const client = new OrcaClient({ userDataPath: dir });
    const runtime = createToolRuntime({ client });

    // No botId -> bots.roster
    const roster = await runtime.executeTool("orca_bots", {});
    assert.equal(roster.isError, false);
    assert.equal(fake.calls.at(-1)?.method, "bots.roster");

    // With botId (default view) -> bots.activity
    const activity = await runtime.executeTool("orca_bots", { botId: "bot-ops" });
    assert.equal(activity.isError, false);
    assert.equal(fake.calls.at(-1)?.method, "bots.activity");

    // With botId + view='chats' -> bots.chats
    const chats = await runtime.executeTool("orca_bots", { botId: "bot-ops", view: "chats" });
    assert.equal(chats.isError, false);
    assert.equal(fake.calls.at(-1)?.method, "bots.chats");

    // Start bot session -> bots.session.start
    const started = await runtime.executeTool("orca_bot_session_start", { botId: "bot-ops" });
    assert.equal(started.isError, false);
    assert.equal(fake.calls.at(-1)?.method, "bots.session.start");
    assert.equal(typeof started.structuredContent.sessionId, "string");
  });

  it("runs Stage B mutations with durable replay, fence auto-fetch, missing-fence refusal, and restart cache clear", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    let runtimeRef: ReturnType<typeof createToolRuntime> | null = null;
    const client = new OrcaClient({
      userDataPath: dir,
      onRuntimeRestart: () => {
        runtimeRef?.fenceCache.clear();
      },
    });
    const runtime = createToolRuntime({ client });
    runtimeRef = runtime;

    // 1) orca_chat_open creates session & caches fence = 1.
    const opened = await runtime.executeTool("orca_chat_open", {
      worktree: "wt-main",
      agent: "claude",
    });
    assert.equal(opened.isError, false);
    const sessionId = String(opened.structuredContent.sessionId);
    assert.equal(runtime.fenceCache.get(sessionId), 1);

    // 2) orca_chat_send with explicit clientOperationId replays idempotently.
    const opId = "1733600000000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const send1 = await runtime.executeTool("orca_chat_send", {
      sessionId,
      text: "Check lint",
      clientOperationId: opId,
    });
    assert.equal(send1.isError, false);
    assert.equal(send1.structuredContent.replayed, false);
    const effectsAfterFirst = fake.getMutationEffectCount();

    const sendReplay = await runtime.executeTool("orca_chat_send", {
      sessionId,
      text: "Check lint",
      clientOperationId: opId,
    });
    assert.equal(sendReplay.isError, false);
    assert.equal(sendReplay.structuredContent.replayed, true);
    assert.equal(fake.getMutationEffectCount(), effectsAfterFirst);

    // 3) Same clientOperationId with different text conflicts.
    const conflict = await runtime.executeTool("orca_chat_send", {
      sessionId,
      text: "Different message",
      clientOperationId: opId,
    });
    assert.equal(conflict.isError, true);

    // 4) Externally created session ('ext-session-0001') auto-fetches fence=7 from history.
    const extSend = await runtime.executeTool("orca_chat_send", {
      sessionId: "ext-session-0001",
      text: "Continue external session",
    });
    assert.equal(extSend.isError, false);
    assert.equal(runtime.fenceCache.get("ext-session-0001"), 7);

    // 5) Approval & question answers both verify host fingerprints.
    const approval = await runtime.executeTool("orca_chat_answer", {
      kind: "approval",
      sessionId,
      itemId: "item-app-1",
      expectedRevision: 1,
      optionId: "allow_once",
    });
    assert.equal(approval.isError, false);

    const question = await runtime.executeTool("orca_chat_answer", {
      kind: "question",
      sessionId,
      itemId: "item-q-1",
      expectedRevision: 2,
      answers: [{ questionId: "q1", optionIds: ["opt-1"] }],
    });
    assert.equal(question.isError, false);

    // 6) Missing fence from history rejects write with zero send calls.
    runtime.fenceCache.clear();
    fake.faults.omitHistoryFence = true;
    const sendCallsBefore = fake.calls.filter((c) => c.method === "agentSession.send").length;
    const noFence = await runtime.executeTool("orca_chat_send", {
      sessionId: "ext-session-0001",
      text: "Should fail without fence",
    });
    assert.equal(noFence.isError, true);
    assert.equal(
      (noFence.structuredContent.error as Record<string, unknown>).code,
      "orca_missing_fence",
    );
    assert.equal(
      fake.calls.filter((c) => c.method === "agentSession.send").length,
      sendCallsBefore,
    );
    fake.faults.omitHistoryFence = false;

    // 7) Runtime restart clears fence cache and refuses write once.
    runtime.fenceCache.set(sessionId, 1);
    fake.rotateRuntimeId("rt-after-restart");
    const restartedWrite = await runtime.executeTool("orca_chat_send", {
      sessionId,
      text: "After restart",
    });
    assert.equal(restartedWrite.isError, true);
    assert.equal(
      (restartedWrite.structuredContent.error as Record<string, unknown>).code,
      "orca_restarted",
    );
    assert.equal(runtime.fenceCache.size(), 0);
  });

  it("rejects invalid parameter boundaries with zero RPC calls", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    const client = new OrcaClient({ userDataPath: dir });
    const runtime = createToolRuntime({ client });

    // 1) orca_chat_answer missing optionId/answers
    const r1 = await runtime.executeTool("orca_chat_answer", {
      kind: "question",
      sessionId: "ext-session-0001",
      itemId: "item-1",
      expectedRevision: 1,
    });
    assert.equal(r1.isError, true);

    // 2) orca_chat_answer approval with answers instead of optionId
    const r2 = await runtime.executeTool("orca_chat_answer", {
      kind: "approval",
      sessionId: "ext-session-0001",
      itemId: "item-1",
      expectedRevision: 1,
      answers: [{ questionId: "q1", optionIds: ["o1"] }],
    });
    assert.equal(r2.isError, true);

    // 3) orca_chat_send >256 KB
    const r3 = await runtime.executeTool("orca_chat_send", {
      sessionId: "ext-session-0001",
      text: "x".repeat(MAX_PROMPT_BYTES + 10),
    });
    assert.equal(r3.isError, true);

    // 4) orca_chat_history before without cursor
    const r4 = await runtime.executeTool("orca_chat_history", {
      sessionId: "ext-session-0001",
      direction: "before",
    });
    assert.equal(r4.isError, true);

    // 5) orca_agents invalid state
    const r5 = await runtime.executeTool("orca_agents", { state: "invalid" });
    assert.equal(r5.isError, true);

    assert.equal(fake.calls.length, 0);
  });
});
