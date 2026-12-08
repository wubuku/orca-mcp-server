import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ALL_TOOL_NAMES, isLoopbackHost, loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("loads sensible defaults for local loopback development", () => {
    const cfg = loadConfig({});
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.port, 8788);
    assert.equal(cfg.token, null);
    assert.equal(cfg.userDataPath, null);
    assert.equal(cfg.requestTimeoutMs, 15_000);
    assert.equal(cfg.allowRemoteOrigin, false);
    assert.equal(cfg.auditBufferSize, 200);
    assert.equal(cfg.auditLogPath, null);
    assert.equal(cfg.enabledTools.size, ALL_TOOL_NAMES.length);
  });

  it("refuses non-loopback host without auth configured", () => {
    assert.throws(
      () => loadConfig({ ORCA_MCP_HOST: "192.0.2.10" }),
      /Refusing to listen on non-loopback host/,
    );
    const cfg = loadConfig({ ORCA_MCP_HOST: "192.0.2.10", ORCA_MCP_TOKEN: "demo-value-1" });
    assert.equal(cfg.host, "192.0.2.10");
    assert.equal(cfg.token, "demo-value-1");
  });

  it("validates integer and boolean flags strictly", () => {
    assert.throws(() => loadConfig({ ORCA_MCP_PORT: "-1" }), /ORCA_MCP_PORT/);
    assert.throws(() => loadConfig({ ORCA_MCP_PORT: "abc" }), /ORCA_MCP_PORT/);
    assert.throws(() => loadConfig({ ORCA_MCP_PORT: "70000" }), /ORCA_MCP_PORT/);
    assert.throws(
      () => loadConfig({ ORCA_MCP_REQUEST_TIMEOUT_MS: "0" }),
      /ORCA_MCP_REQUEST_TIMEOUT_MS/,
    );
    assert.throws(
      () => loadConfig({ ORCA_MCP_ALLOW_REMOTE_ORIGIN: "maybe" }),
      /ORCA_MCP_ALLOW_REMOTE_ORIGIN/,
    );

    const cfg = loadConfig({
      ORCA_MCP_PORT: "0",
      ORCA_MCP_REQUEST_TIMEOUT_MS: "5000",
      ORCA_MCP_ALLOW_REMOTE_ORIGIN: "true",
      ORCA_MCP_AUDIT_BUFFER_SIZE: "50",
    });
    assert.equal(cfg.port, 0);
    assert.equal(cfg.requestTimeoutMs, 5000);
    assert.equal(cfg.allowRemoteOrigin, true);
    assert.equal(cfg.auditBufferSize, 50);
  });

  it("parses ORCA_MCP_TOOLS subset and fails fast on unknown tool names", () => {
    const cfg = loadConfig({ ORCA_MCP_TOOLS: "orca_health, orca_worktrees" });
    assert.deepEqual([...cfg.enabledTools], ["orca_health", "orca_worktrees"]);

    assert.throws(
      () => loadConfig({ ORCA_MCP_TOOLS: "orca_health,orca_rpc_call" }),
      /unknown tool/,
    );
  });

  it("identifies loopback hosts accurately", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("127.0.0.1:8788"), true);
    assert.equal(isLoopbackHost("localhost:8788"), true);
    assert.equal(isLoopbackHost("[::1]:8788"), true);
    assert.equal(isLoopbackHost("192.0.2.10"), false);
    assert.equal(isLoopbackHost("remote.example.test:8788"), false);
  });
});
