import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computePayloadFingerprint } from "../src/mutation-envelope.ts";

export interface RecordedCall {
  method: string;
  params: unknown;
  at: number;
}

export interface FakeRuntimeOptions {
  dataRoot: string;
  runtimeId?: string;
  authToken?: string;
  legacySingularTransport?: boolean;
  capabilities?: string[];
  omitHistoryFence?: boolean;
}

export interface FakeRuntimeFaults {
  hangMethods?: Set<string>;
  keepaliveDelayMs?: number;
  mismatchResponseId?: boolean;
  malformedJson?: boolean;
  overrideResponseRuntimeId?: string | null;
  omitHistoryFence?: boolean;
  delayConnectResponseMs?: number;
}

interface StoredOperation {
  fingerprint: string;
  result: Record<string, unknown>;
}

interface StoredSession {
  sessionId: string;
  worktree: string;
  agent: string;
  fence: number;
  sequence: number;
  items: Array<Record<string, unknown>>;
}

export class FakeOrcaRuntimeServer {
  readonly dataRoot: string;
  readonly metadataPath: string;
  readonly socketPath: string;
  readonly transportKind: "unix" | "named-pipe";
  runtimeId: string;
  authToken: string;
  capabilities: string[];
  legacySingularTransport: boolean;
  faults: FakeRuntimeFaults = {};

  readonly calls: RecordedCall[] = [];
  readonly operations = new Map<string, StoredOperation>();
  readonly sessions = new Map<string, StoredSession>();
  readonly worktrees: Array<Record<string, unknown>> = [
    {
      id: "wt-main",
      repo: "wubuku/orca-mcp-server",
      branch: "main",
      path: "/tmp/repo/main",
      _internalSecret: "do-not-leak",
    },
  ];
  readonly agents: Array<Record<string, unknown>> = [
    {
      id: "agent-1",
      worktreeId: "wt-main",
      state: "working",
      agentType: "claude",
      _internalSecret: "do-not-leak",
    },
  ];
  readonly bots: Array<Record<string, unknown>> = [
    {
      id: "bot-ops",
      name: "Ops Bot",
      description: "Handles CI and releases",
    },
  ];

  private server: net.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private mutationEffectCount = 0;

  constructor(options: FakeRuntimeOptions) {
    this.dataRoot = options.dataRoot;
    this.metadataPath = path.join(this.dataRoot, "orca-runtime.json");
    this.runtimeId = options.runtimeId ?? `rt-${crypto.randomUUID().slice(0, 8)}`;
    this.authToken = options.authToken ?? `tok-${crypto.randomBytes(16).toString("hex")}`;
    this.capabilities = options.capabilities ?? [];
    this.legacySingularTransport = options.legacySingularTransport ?? false;
    if (options.omitHistoryFence) {
      this.faults.omitHistoryFence = true;
    }

    const suffix = crypto.randomBytes(4).toString("hex");
    if (process.platform === "win32") {
      this.transportKind = "named-pipe";
      this.socketPath = `\\\\.\\pipe\\orca-fake-${process.pid}-${suffix}`;
    } else {
      this.transportKind = "unix";
      this.socketPath = path.join(this.dataRoot, `o-${process.pid}-${suffix}.sock`);
    }

    // Seed an externally created session so tests can exercise history-based fence lookup.
    this.sessions.set("ext-session-0001", {
      sessionId: "ext-session-0001",
      worktree: "wt-main",
      agent: "claude",
      fence: 7,
      sequence: 1,
      items: [
        {
          itemId: "item-1",
          sequence: 1,
          revision: 1,
          body: { kind: "message", role: "user", blocks: [{ type: "text", text: "hello" }] },
        },
      ],
    });
  }

  getMutationEffectCount(): number {
    return this.mutationEffectCount;
  }

  writeMetadata(): void {
    fs.mkdirSync(this.dataRoot, { recursive: true, mode: 0o700 });
    const transport = { kind: this.transportKind, endpoint: this.socketPath };
    const metadata: Record<string, unknown> = {
      runtimeId: this.runtimeId,
      pid: process.pid,
      ...(this.legacySingularTransport
        ? { transport }
        : {
            transports: [
              transport,
              { kind: "websocket", endpoint: "ws://127.0.0.1:19999/ws" },
            ],
          }),
      authToken: this.authToken,
      startedAt: Date.now(),
    };
    fs.writeFileSync(this.metadataPath, JSON.stringify(metadata, null, 2), { mode: 0o600 });
  }

  rotateRuntimeId(nextRuntimeId?: string): string {
    this.runtimeId = nextRuntimeId ?? `rt-${crypto.randomUUID().slice(0, 8)}`;
    this.writeMetadata();
    return this.runtimeId;
  }

  async start(): Promise<void> {
    fs.mkdirSync(this.dataRoot, { recursive: true, mode: 0o700 });
    if (this.transportKind === "unix" && fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }

    this.server = net.createServer((socket) => {
      this.activeSockets.add(socket);
      socket.on("close", () => this.activeSockets.delete(socket));
      socket.setEncoding("utf8");

      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.trim().length > 0) {
            void this.handleLine(socket, line);
          }
          idx = buffer.indexOf("\n");
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.socketPath, () => {
        this.server!.off("error", reject);
        resolve();
      });
    });

    this.writeMetadata();
  }

  async stop(): Promise<void> {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
    }
    if (this.transportKind === "unix" && fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  private async handleLine(socket: net.Socket, rawLine: string): Promise<void> {
    let req: Record<string, unknown>;
    try {
      req = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      this.send(socket, {
        id: "unknown",
        ok: false,
        error: { code: "bad_request", message: "Invalid JSON request" },
        _meta: { runtimeId: this.runtimeId },
      });
      return;
    }

    const id = typeof req.id === "string" ? req.id : "unknown";
    const method = typeof req.method === "string" ? req.method : "";
    const params = req.params;

    if (req.authToken !== this.authToken) {
      this.send(socket, {
        id,
        ok: false,
        error: {
          code: "unauthorized",
          message: "Invalid auth token",
          data: { leakedToken: this.authToken },
        },
        _meta: { runtimeId: this.runtimeId },
      });
      return;
    }

    this.calls.push({ method, params, at: Date.now() });

    if (this.faults.hangMethods?.has(method)) {
      return;
    }

    if (this.faults.malformedJson) {
      socket.write("{not-valid-json\n");
      return;
    }

    if (this.faults.keepaliveDelayMs && this.faults.keepaliveDelayMs > 0) {
      const interval = Math.max(10, Math.floor(this.faults.keepaliveDelayMs / 3));
      await new Promise((r) => setTimeout(r, interval));
      if (!socket.destroyed) socket.write(`${JSON.stringify({ _keepalive: true })}\n`);
      await new Promise((r) => setTimeout(r, interval));
      if (!socket.destroyed) socket.write(`${JSON.stringify({ _keepalive: true })}\n`);
      await new Promise((r) => setTimeout(r, interval));
    }

    const responseId = this.faults.mismatchResponseId ? `${id}-wrong` : id;
    const responseRuntimeId = this.faults.overrideResponseRuntimeId ?? this.runtimeId;

    try {
      const result = this.dispatch(method, params);
      this.send(socket, {
        id: responseId,
        ok: true,
        result,
        _meta: { runtimeId: responseRuntimeId },
      });
    } catch (err) {
      const code = err instanceof FakeRpcError ? err.code : "rpc_error";
      const message = err instanceof Error ? err.message : String(err);
      this.send(socket, {
        id: responseId,
        ok: false,
        error: {
          code,
          message,
          data: { internalStack: "fake-internal-stack", authToken: this.authToken },
        },
        _meta: { runtimeId: responseRuntimeId },
      });
    }
  }

  private send(socket: net.Socket, payload: unknown): void {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(payload)}\n`);
    }
  }

  private dispatch(method: string, rawParams: unknown): Record<string, unknown> {
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};

    switch (method) {
      case "status.get":
        return {
          status: "running",
          version: "1.4.214-fake",
          capabilities: [...this.capabilities],
          startedAt: Date.now() - 1000,
          authToken: this.authToken,
          _internalDebug: "should-be-stripped",
        };

      case "worktree.list": {
        let items = [...this.worktrees];
        if (typeof params.repo === "string") {
          items = items.filter((w) => w.repo === params.repo);
        }
        if (typeof params.limit === "number") {
          items = items.slice(0, params.limit);
        }
        return {
          worktrees: items,
          total: items.length,
          authToken: this.authToken,
        };
      }

      case "worktree.create": {
        if (typeof params.repo !== "string" || params.repo.trim() === "") {
          throw new FakeRpcError("invalid_argument", "Missing repo selector");
        }
        const wt = {
          id: `wt-${this.worktrees.length + 1}`,
          repo: params.repo,
          branch: params.branchNameOverride ?? params.name ?? "feat/new",
          path: `/tmp/repo/${params.name ?? `wt-${this.worktrees.length + 1}`}`,
        };
        this.worktrees.push(wt);
        return { worktree: wt, id: wt.id, path: wt.path, branch: wt.branch, created: true };
      }

      case "agent.list": {
        let items = [...this.agents];
        if (typeof params.worktreeId === "string") {
          items = items.filter((a) => a.worktreeId === params.worktreeId);
        }
        if (typeof params.state === "string") {
          items = items.filter((a) => a.state === params.state);
        }
        return { agents: items, total: items.length, _internalOnly: "strip-me" };
      }

      case "bots.roster":
        return {
          bots: this.bots.map((b) => ({
            ...b,
            ...(params.withoutChats ? {} : { chats: { count: 1, home: true } }),
          })),
        };

      case "bots.activity": {
        if (typeof params.botId !== "string" || params.botId.trim() === "") {
          throw new FakeRpcError("invalid_argument", "Missing bot id");
        }
        return {
          activity: [{ id: "act-1", botId: params.botId, summary: "Checked PR #42" }],
        };
      }

      case "bots.chats": {
        if (typeof params.botId !== "string" || params.botId.trim() === "") {
          throw new FakeRpcError(
            "invalid_argument",
            "Name the bot with --bot, or run this from the bot's chat.",
          );
        }
        return {
          bot: "Ops Bot",
          chats: [{ id: "bot-chat-0001", title: "Home Chat", home: true, closed: false }],
        };
      }

      case "bots.session.start": {
        if (typeof params.botId !== "string" || params.botId.trim() === "") {
          throw new FakeRpcError("invalid_argument", "Missing bot id");
        }
        const sessionId = `bot-sess-${crypto.randomUUID().slice(0, 8)}`;
        this.sessions.set(sessionId, {
          sessionId,
          worktree: "bot-home",
          agent: typeof params.agent === "string" ? params.agent : "claude",
          fence: 1,
          sequence: 0,
          items: [],
        });
        return { sessionId };
      }

      case "agentSession.history": {
        const sessionId = params.sessionId;
        if (typeof sessionId !== "string") {
          throw new FakeRpcError("invalid_argument", "Missing sessionId");
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
          throw new FakeRpcError("not_found", `Unknown session '${sessionId}'`);
        }
        const direction = typeof params.direction === "string" ? params.direction : "tail";
        const limit = typeof params.limit === "number" ? params.limit : 40;
        const page: Record<string, unknown> = {
          sessionId,
          epoch: "epoch-1",
          ...(this.faults.omitHistoryFence ? {} : { fence: session.fence }),
          direction,
          items: session.items.slice(-limit),
          removedItemIds: [],
          submissions: [],
          window: {
            oldest: session.items.length > 0 ? { epoch: "epoch-1", sequence: 1 } : null,
            newest:
              session.items.length > 0
                ? { epoch: "epoch-1", sequence: session.sequence }
                : null,
            nextCursor: { epoch: "epoch-1", sequence: session.sequence },
          },
          hasOlder: false,
          hasNewer: false,
        };
        return { ok: true, page };
      }

      case "agentSession.create":
        return this.handleCreate(params);

      case "agentSession.send":
        return this.handleSend(params);

      case "agentSession.respondToApproval":
        return this.handleRespond(params, "approval");

      case "agentSession.respondToQuestion":
        return this.handleRespond(params, "question");

      default:
        throw new FakeRpcError("method_not_found", `Unknown RPC method '${method}'`);
    }
  }

  private verifyEnvelope(
    params: Record<string, unknown>,
    fingerprintMethod: string,
    fields: Record<string, unknown>,
    expectNullFence: boolean,
  ): {
    sessionId: string;
    clientOperationId: string;
    expectedRuntimeFence: number | null;
    payloadFingerprint: string;
    replayed?: Record<string, unknown>;
  } {
    const env = params.envelope as Record<string, unknown> | undefined;
    if (!env || typeof env !== "object") {
      throw new FakeRpcError("invalid_argument", "Missing envelope");
    }
    const sessionId = String(env.sessionId ?? "");
    const clientOperationId = String(env.clientOperationId ?? "");
    const expectedRuntimeFence = env.expectedRuntimeFence as number | null;
    const payloadFingerprint = String(env.payloadFingerprint ?? "");

    if (expectNullFence && expectedRuntimeFence !== null) {
      throw new FakeRpcError("invalid_argument", "create requires expectedRuntimeFence: null");
    }
    if (
      !expectNullFence &&
      (typeof expectedRuntimeFence !== "number" ||
        !Number.isInteger(expectedRuntimeFence) ||
        expectedRuntimeFence <= 0)
    ) {
      throw new FakeRpcError("invalid_argument", "mutation requires positive expectedRuntimeFence");
    }

    const expectedFingerprint = computePayloadFingerprint({
      method: fingerprintMethod,
      sessionId,
      fields,
    });
    if (payloadFingerprint !== expectedFingerprint) {
      throw new FakeRpcError(
        "fingerprint_mismatch",
        `Payload fingerprint mismatch for ${fingerprintMethod}`,
      );
    }

    const existing = this.operations.get(clientOperationId);
    if (existing) {
      if (existing.fingerprint !== payloadFingerprint) {
        throw new FakeRpcError(
          "operation_conflict",
          `clientOperationId '${clientOperationId}' already used with a different payload`,
        );
      }
      return {
        sessionId,
        clientOperationId,
        expectedRuntimeFence,
        payloadFingerprint,
        replayed: { ...existing.result, replayed: true },
      };
    }

    return {
      sessionId,
      clientOperationId,
      expectedRuntimeFence,
      payloadFingerprint,
    };
  }

  private handleCreate(params: Record<string, unknown>): Record<string, unknown> {
    const worktree = params.worktree;
    const agent = params.agent;
    if (typeof worktree !== "string" || typeof agent !== "string") {
      throw new FakeRpcError("invalid_argument", "Missing worktree or agent");
    }
    const check = this.verifyEnvelope(
      params,
      "agentSession.create",
      {
        worktree,
        agent,
        resumeFrom: params.resumeFrom,
        forkFrom: params.forkFrom,
        tabId: params.tabId,
        firstMessage: params.firstMessage,
        optionsMode: params.optionsMode,
        options: params.options,
      },
      true,
    );
    if (check.replayed) {
      return check.replayed;
    }

    this.mutationEffectCount += 1;
    const session: StoredSession = {
      sessionId: check.sessionId,
      worktree,
      agent,
      fence: 1,
      sequence: 0,
      items: [],
    };
    this.sessions.set(check.sessionId, session);

    const response: Record<string, unknown> = {
      ok: true,
      replayed: false,
      fence: session.fence,
      cursor: { epoch: "epoch-1", sequence: 0 },
      value: { sessionId: check.sessionId, worktree, agent },
    };
    this.operations.set(check.clientOperationId, {
      fingerprint: check.payloadFingerprint,
      result: response,
    });
    return response;
  }

  private handleSend(params: Record<string, unknown>): Record<string, unknown> {
    const body = params.body;
    const check = this.verifyEnvelope(params, "agentSession.send", { body }, false);
    if (check.replayed) {
      return check.replayed;
    }

    const session = this.sessions.get(check.sessionId);
    if (!session) {
      throw new FakeRpcError("not_found", `Unknown session '${check.sessionId}'`);
    }
    if (check.expectedRuntimeFence !== session.fence) {
      return {
        ok: false,
        refusal: { code: "stale_fence", message: "Runtime fence mismatch", retryable: true },
      };
    }

    this.mutationEffectCount += 1;
    session.sequence += 1;
    session.items.push({
      itemId: `item-${session.sequence}`,
      sequence: session.sequence,
      revision: 1,
      body,
    });

    const response: Record<string, unknown> = {
      ok: true,
      replayed: false,
      fence: session.fence,
      cursor: { epoch: "epoch-1", sequence: session.sequence },
      value: {
        clientMessageId: check.clientOperationId,
        submission: { status: "accepted", sequence: session.sequence },
      },
    };
    this.operations.set(check.clientOperationId, {
      fingerprint: check.payloadFingerprint,
      result: response,
    });
    return response;
  }

  private handleRespond(
    params: Record<string, unknown>,
    kind: "approval" | "question",
  ): Record<string, unknown> {
    const fields: Record<string, unknown> = {
      itemId: params.itemId,
      expectedRevision: params.expectedRevision,
      ...(params.optionId !== undefined ? { optionId: params.optionId } : {}),
      ...(params.answers !== undefined ? { answers: params.answers } : {}),
    };
    const check = this.verifyEnvelope(
      params,
      `agentSession.respondTo:${kind}`,
      fields,
      false,
    );
    if (check.replayed) {
      return check.replayed;
    }

    const session = this.sessions.get(check.sessionId);
    if (!session) {
      throw new FakeRpcError("not_found", `Unknown session '${check.sessionId}'`);
    }

    this.mutationEffectCount += 1;
    session.sequence += 1;
    const response: Record<string, unknown> = {
      ok: true,
      replayed: false,
      fence: session.fence,
      cursor: { epoch: "epoch-1", sequence: session.sequence },
      value: {
        itemId: params.itemId,
        revision: Number(params.expectedRevision) + 1,
        resolution: {
          state: "resolved",
          ...(params.optionId !== undefined ? { selectedOptionId: params.optionId } : {}),
        },
      },
    };
    this.operations.set(check.clientOperationId, {
      fingerprint: check.payloadFingerprint,
      result: response,
    });
    return response;
  }
}

class FakeRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// CLI mode: `npm run fake:serve -- --data-root /tmp/orca-mcp-fixture`
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  let dataRoot = "";
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--data-root" && args[i + 1]) {
      dataRoot = args[i + 1]!;
      i += 1;
    }
  }
  if (!dataRoot) {
    process.stderr.write("Usage: node test/fake-runtime-server.ts --data-root <dir>\n");
    process.exit(2);
  }

  const fake = new FakeOrcaRuntimeServer({ dataRoot });
  await fake.start();
  process.stderr.write(
    `[fake-orca-runtime] listening on ${fake.socketPath}\n` +
      `[fake-orca-runtime] metadata: ${fake.metadataPath}\n` +
      `[fake-orca-runtime] runtimeId: ${fake.runtimeId}\n`,
  );

  const shutdown = async () => {
    await fake.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
