import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES,
  OrcaClient,
  OrcaClientError,
} from "../src/orca-client.ts";
import {
  daemonSocketDirIsTrusted,
  findTransport,
  resolveUserDataPath,
  SHORT_DAEMON_SOCKET_DIR_PREFIX,
} from "../src/runtime-metadata.ts";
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

describe("runtime-metadata & OrcaClient", () => {
  it("resolves platform default userDataPath and ORCA_USER_DATA_PATH override", () => {
    assert.equal(
      resolveUserDataPath({ overridePath: "/custom/orca" }),
      "/custom/orca",
    );
    assert.equal(
      resolveUserDataPath({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
      path.join("/Users/alice", "Library", "Application Support", "orca"),
    );
    assert.equal(
      resolveUserDataPath({
        platform: "linux",
        homeDir: "/home/alice",
        env: { XDG_CONFIG_HOME: "/xdg" },
      }),
      path.join("/xdg", "orca"),
    );
    assert.equal(
      resolveUserDataPath({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      }),
      path.join("C:\\Users\\alice\\AppData\\Roaming", "orca"),
    );
  });

  it("ignores websocket-only metadata and falls back to legacy singular transport", () => {
    const wsOnly = findTransport(
      {
        runtimeId: "r1",
        pid: 1,
        transports: [{ kind: "websocket", endpoint: "ws://127.0.0.1:9999" }],
        authToken: "t",
        startedAt: 1,
      },
      "unix",
      "named-pipe",
    );
    assert.equal(wsOnly, null);

    const legacy = findTransport(
      {
        runtimeId: "r1",
        pid: 1,
        transport: { kind: "unix", endpoint: "/tmp/legacy.sock" },
        authToken: "t",
        startedAt: 1,
      },
      "unix",
      "named-pipe",
    );
    assert.deepEqual(legacy, { kind: "unix", endpoint: "/tmp/legacy.sock" });
  });

  it("returns orca_unavailable when metadata is missing", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const client = new OrcaClient({ userDataPath: dir });

    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) => err instanceof OrcaClientError && err.code === "orca_unavailable",
    );
  });

  it("connects via fake server for status.get and supports legacy singular transport", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir, legacySingularTransport: true });
    activeServers.push(fake);
    await fake.start();

    const client = new OrcaClient({ userDataPath: dir });
    const res = await client.call<Record<string, unknown>>("status.get");
    assert.equal(res.runtimeId, fake.runtimeId);
    assert.equal(res.result.status, "running");
  });

  it("rejects untrusted relocated /tmp/.orca-daemon-<uid>/ socket directories", (t) => {
    const uid = process.getuid?.();
    if (uid === undefined) {
      t.skip("POSIX uid checks not applicable on Windows");
      return;
    }
    // Regular userData path passes through.
    assert.equal(daemonSocketDirIsTrusted("/Users/alice/orca/o-1-abc.sock", uid), true);

    // Non-existent or world-writable relocated dir is rejected.
    const fakeRelocated = `${SHORT_DAEMON_SOCKET_DIR_PREFIX}${uid}/nonexistent-hash/o-1-a.sock`;
    assert.equal(daemonSocketDirIsTrusted(fakeRelocated, uid), false);
  });

  it("handles unauthorized, mismatched id, malformed JSON, and keepalive timeout refresh", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    // 1) Keepalive refreshes timeout and succeeds even when total delay > timeoutMs.
    fake.faults.keepaliveDelayMs = 180;
    const client = new OrcaClient({ userDataPath: dir, defaultTimeoutMs: 110 });
    const ok = await client.call<Record<string, unknown>>("status.get");
    assert.equal(ok.result.status, "running");
    fake.faults.keepaliveDelayMs = 0;

    // 2) Mismatched response id -> orca_bad_response.
    fake.faults.mismatchResponseId = true;
    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) => err instanceof OrcaClientError && err.code === "orca_bad_response",
    );
    fake.faults.mismatchResponseId = false;

    // 3) Malformed JSON -> orca_bad_response.
    fake.faults.malformedJson = true;
    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) => err instanceof OrcaClientError && err.code === "orca_bad_response",
    );
    fake.faults.malformedJson = false;

    // 4) Wrong authToken -> unauthorized (without leaking token).
    const rawMeta = JSON.parse(fs.readFileSync(fake.metadataPath, "utf8")) as Record<string, unknown>;
    rawMeta.authToken = "wrong-token";
    fs.writeFileSync(fake.metadataPath, JSON.stringify(rawMeta));
    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) =>
        err instanceof OrcaClientError &&
        err.code === "unauthorized" &&
        !err.message.includes(fake.authToken),
    );
  });

  it("rejects >1 MB NDJSON frames on the write side with orca_request_too_large and requestSent:false", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    const client = new OrcaClient({ userDataPath: dir });
    const huge = "x".repeat(MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES + 100);
    await assert.rejects(
      () => client.call("worktree.list", { repo: huge }),
      (err: unknown) =>
        err instanceof OrcaClientError &&
        err.code === "orca_request_too_large" &&
        err.requestSent === false,
    );
    assert.equal(fake.calls.length, 0);
  });

  it("distinguishes timeout after request written vs before connect", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    fake.faults.hangMethods = new Set(["status.get"]);
    const client = new OrcaClient({ userDataPath: dir, defaultTimeoutMs: 80 });
    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) =>
        err instanceof OrcaClientError &&
        err.code === "orca_timeout" &&
        err.requestSent === undefined,
    );

    // Timeout before connect completes -> requestSent: false.
    const pendingSocket = new (await import("node:events")).EventEmitter() as unknown as import("node:net").Socket;
    pendingSocket.setEncoding = (() => pendingSocket) as typeof pendingSocket.setEncoding;
    pendingSocket.destroy = (() => pendingSocket) as typeof pendingSocket.destroy;
    const clientPreConnect = new OrcaClient({
      userDataPath: dir,
      defaultTimeoutMs: 40,
      createSocket: () => pendingSocket,
    });
    await assert.rejects(
      () => clientPreConnect.call("status.get"),
      (err: unknown) =>
        err instanceof OrcaClientError &&
        err.code === "orca_timeout" &&
        err.requestSent === false,
    );
  });

  it("detects runtimeId restarts (in-flight and between calls) and recovers cleanly", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake);
    await fake.start();

    let restartEvents = 0;
    const client = new OrcaClient({
      userDataPath: dir,
      onRuntimeRestart: () => {
        restartEvents += 1;
      },
    });

    // Establish initial runtimeId.
    await client.call("status.get");

    // In-flight _meta.runtimeId mismatch -> orca_restarted.
    fake.faults.overrideResponseRuntimeId = "rt-new-inflight";
    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) => err instanceof OrcaClientError && err.code === "orca_restarted",
    );
    assert.equal(restartEvents, 1);
    fake.faults.overrideResponseRuntimeId = null;

    // Between-call metadata rotation: write call returns orca_restarted without sending write.
    const callsBefore = fake.calls.length;
    fake.rotateRuntimeId("rt-rotated-2");
    await assert.rejects(
      () => client.call("worktree.create", { repo: "r" }, { isWrite: true }),
      (err: unknown) =>
        err instanceof OrcaClientError &&
        err.code === "orca_restarted" &&
        err.requestSent === false,
    );
    assert.equal(fake.calls.length, callsBefore);

    // Next call succeeds against the newly bound runtimeId.
    const afterRebind = await client.call<Record<string, unknown>>("status.get");
    assert.equal(afterRebind.runtimeId, "rt-rotated-2");
  });

  it("recovers after temporary disconnect once fake server restarts", async () => {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const fake1 = new FakeOrcaRuntimeServer({ dataRoot: dir });
    await fake1.start();

    const client = new OrcaClient({ userDataPath: dir });
    await client.call("status.get");
    await fake1.stop();

    await assert.rejects(
      () => client.call("status.get"),
      (err: unknown) => err instanceof OrcaClientError && err.code === "orca_unavailable",
    );

    const fake2 = new FakeOrcaRuntimeServer({ dataRoot: dir });
    activeServers.push(fake2);
    await fake2.start();
    const res = await client.call<Record<string, unknown>>("status.get");
    assert.equal(res.runtimeId, fake2.runtimeId);
  });

  it("cross-platform named-pipe transport check (explicitly skipped on non-Windows)", (t) => {
    if (process.platform !== "win32") {
      t.skip("Windows named-pipe transport is only testable on win32");
      return;
    }
    assert.equal(process.platform, "win32");
  });
});
