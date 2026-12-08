import { ALL_TOOL_NAMES, type OrcaToolName } from "./config.ts";
import {
  buildCreateIntentParams,
  buildRespondToApprovalParams,
  buildRespondToQuestionParams,
  buildSendParams,
  isAgentSessionId,
  type QuestionAnswerInput,
} from "./mutation-envelope.ts";
import { OrcaClientError, type OrcaClient } from "./orca-client.ts";

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: OrcaToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError: boolean;
}

export type ToolCapabilityMap = Readonly<Partial<Record<OrcaToolName, readonly string[]>>>;

/** v0 production capability map is intentionally empty; injectable for capability-degradation tests. */
export const DEFAULT_TOOL_CAPABILITY_MAP: ToolCapabilityMap = {};

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

const VALID_AGENT_STATES = new Set(["working", "blocked", "waiting", "done"]);
const VALID_HISTORY_DIRECTIONS = new Set(["tail", "before", "after"]);
const VALID_BOT_VIEWS = new Set(["activity", "chats"]);
const VALID_ANSWER_KINDS = new Set(["approval", "question"]);

export const ORCA_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "orca_health",
    description:
      "Check connectivity to the local Orca Runtime and return runtimeId, status, and declared capabilities.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "orca_worktrees",
    description: "List Git worktrees / workspaces known to Orca Runtime.",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: "Optional repository selector to filter worktrees.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum number of worktrees to return.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "orca_agents",
    description:
      "List running or recent Orca agents, optionally filtered by worktreeId or state (working/blocked/waiting/done).",
    inputSchema: {
      type: "object",
      properties: {
        worktreeId: {
          type: "string",
          description: "Optional worktree ID filter.",
        },
        state: {
          type: "string",
          enum: ["working", "blocked", "waiting", "done"],
          description: "Optional agent state filter.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "orca_chat_history",
    description:
      "Read conversation history for a structured Orca agent session (tail, before, or after cursor).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target structured agent session ID (^[A-Za-z0-9_-]{8,128}$).",
        },
        direction: {
          type: "string",
          enum: ["tail", "before", "after"],
          description: "Page direction ('tail', 'before', or 'after'). Defaults to 'tail'.",
        },
        cursor: {
          type: "object",
          properties: {
            epoch: { type: "string" },
            sequence: { type: "integer", minimum: 0 },
          },
          required: ["epoch", "sequence"],
          additionalProperties: false,
          description: "Journal cursor; required when direction is 'before' or 'after'.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of history items (1..200).",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "orca_bots",
    description:
      "List Orca bots (via bots.roster when botId is omitted) or inspect a specific bot's activity or chats.",
    inputSchema: {
      type: "object",
      properties: {
        botId: {
          type: "string",
          description: "Optional bot ID. Omit to list all bots on this host.",
        },
        view: {
          type: "string",
          enum: ["activity", "chats"],
          description: "When botId is provided, choose 'activity' (default) or 'chats'.",
        },
        all: {
          type: "boolean",
          description: "When view='chats', include closed chats if true.",
        },
        withoutChats: {
          type: "boolean",
          description: "When listing roster (no botId), skip per-bot chat summaries.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "orca_worktree_create",
    description: "Create a new Git worktree workspace in Orca Runtime.",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: "Required repository selector.",
        },
        name: { type: "string", description: "Optional worktree name." },
        baseBranch: { type: "string", description: "Optional base branch/ref." },
        branchNameOverride: { type: "string", description: "Optional explicit branch name." },
        displayName: { type: "string", description: "Optional display name." },
        comment: { type: "string", description: "Optional workspace note/comment." },
        activate: { type: "boolean", description: "Optional activate flag." },
        noParent: { type: "boolean", description: "Optional noParent flag." },
        clientMutationId: {
          type: "string",
          description: "Optional idempotency key for worktree creation.",
        },
      },
      required: ["repo"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "orca_bot_session_start",
    description:
      "Start or reuse an empty chat session for an Orca bot (returns sessionId; send messages via orca_chat_send).",
    inputSchema: {
      type: "object",
      properties: {
        botId: {
          type: "string",
          description: "Required bot ID.",
        },
        agent: {
          type: "string",
          description: "Optional agent override for the bot session.",
        },
      },
      required: ["botId"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "orca_chat_open",
    description:
      "Create a new structured agent session (create-intent branch) in a worktree using a durable MutationEnvelope.",
    inputSchema: {
      type: "object",
      properties: {
        worktree: {
          type: "string",
          description: "Required worktree selector.",
        },
        agent: {
          type: "string",
          description: "Required structured agent ID (e.g. 'claude', 'codex').",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID (auto-generated UUID if omitted).",
        },
        clientOperationId: {
          type: "string",
          description:
            "Optional durable operation ID (<13-digit-ms>-<32-hex>) for explicit idempotent replay.",
        },
      },
      required: ["worktree", "agent"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "orca_chat_send",
    description:
      "Send a user text message to a structured Orca agent session with durable MutationEnvelope and fence checking.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target structured agent session ID.",
        },
        text: {
          type: "string",
          description: "User message text to send (serialized blocks <= 256 KB UTF-8).",
        },
        expectedRuntimeFence: {
          type: "integer",
          minimum: 1,
          description:
            "Optional explicit runtime fence; if omitted, uses cached fence or fetches from agentSession.history.",
        },
        clientOperationId: {
          type: "string",
          description:
            "Optional durable operation ID (<13-digit-ms>-<32-hex>) for explicit idempotent replay.",
        },
      },
      required: ["sessionId", "text"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
  {
    name: "orca_chat_answer",
    description:
      "Answer a pending approval or question prompt in a structured Orca agent session with durable MutationEnvelope.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["approval", "question"],
          description: "Required prompt kind: 'approval' or 'question'.",
        },
        sessionId: {
          type: "string",
          description: "Target structured agent session ID.",
        },
        itemId: {
          type: "string",
          description: "Journal item ID of the pending approval or question.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 1,
          description: "Compare-and-set revision of the prompt item.",
        },
        optionId: {
          type: "string",
          description:
            "Selected option ID (required for 'approval'; mutually exclusive with 'answers' for 'question').",
        },
        answers: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              questionId: { type: "string" },
              optionIds: { type: "array", items: { type: "string" } },
              other: { type: "string" },
            },
            required: ["questionId", "optionIds"],
            additionalProperties: false,
          },
          description:
            "Structured answers for 'question' prompts (forbidden for 'approval'; mutually exclusive with 'optionId').",
        },
        expectedRuntimeFence: {
          type: "integer",
          minimum: 1,
          description:
            "Optional explicit runtime fence; if omitted, uses cached fence or fetches from agentSession.history.",
        },
        clientOperationId: {
          type: "string",
          description:
            "Optional durable operation ID (<13-digit-ms>-<32-hex>) for explicit idempotent replay.",
        },
      },
      required: ["kind", "sessionId", "itemId", "expectedRevision"],
      additionalProperties: false,
    },
    annotations: WRITE_ANNOTATIONS,
  },
];

const TOOL_MAP = new Map<string, McpToolDefinition>(ORCA_TOOLS.map((t) => [t.name, t]));

export interface ToolRegistryOptions {
  client: OrcaClient;
  enabledTools?: ReadonlySet<OrcaToolName>;
  capabilityMap?: ToolCapabilityMap;
}

export class SessionFenceCache {
  private readonly fences = new Map<string, number>();

  get(sessionId: string): number | undefined {
    return this.fences.get(sessionId);
  }

  set(sessionId: string, fence: unknown): void {
    if (typeof fence === "number" && Number.isInteger(fence) && fence > 0) {
      this.fences.set(sessionId, fence);
    }
  }

  clear(): void {
    this.fences.clear();
  }

  size(): number {
    return this.fences.size;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim() === "") {
    throw new Error(`Missing or invalid required string parameter '${key}'`);
  }
  return val;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new Error(`Parameter '${key}' must be a string`);
  }
  return val;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "number" || !Number.isInteger(val) || val <= 0) {
    throw new Error(`Parameter '${key}' must be a positive integer`);
  }
  return val;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "boolean") {
    throw new Error(`Parameter '${key}' must be a boolean`);
  }
  return val;
}

function assertAllowedKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Unexpected parameter '${key}'`);
    }
  }
}

function okResult(data: Record<string, unknown>): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError: false,
  };
}

function errorResult(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): McpToolCallResult {
  const payload = { error: { code, message, ...extra } };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

function pickFields(
  source: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return {};
  }
  const obj = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (obj[key] !== undefined) {
      out[key] = obj[key];
    }
  }
  return out;
}

function extractCapabilities(statusResult: unknown): string[] {
  if (!statusResult || typeof statusResult !== "object" || Array.isArray(statusResult)) {
    return [];
  }
  const caps = (statusResult as Record<string, unknown>).capabilities;
  if (Array.isArray(caps)) {
    return caps.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function projectMutationResult(
  raw: unknown,
  clientOperationId: string,
  sessionId: string,
): { data: Record<string, unknown>; fence?: number } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { data: { ok: false, sessionId, clientOperationId } };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.ok === true) {
    const fence = typeof obj.fence === "number" ? obj.fence : undefined;
    return {
      fence,
      data: {
        ok: true,
        sessionId,
        clientOperationId,
        ...(typeof obj.replayed === "boolean" ? { replayed: obj.replayed } : {}),
        ...(fence !== undefined ? { fence } : {}),
        ...(obj.cursor !== undefined ? { cursor: obj.cursor } : {}),
        ...(obj.value !== undefined ? { value: obj.value } : {}),
      },
    };
  }
  if (obj.ok === false && obj.refusal && typeof obj.refusal === "object") {
    const refusal = pickFields(obj.refusal, ["code", "message", "retryable"]);
    return {
      data: {
        ok: false,
        sessionId,
        clientOperationId,
        refusal,
      },
    };
  }
  return {
    data: {
      ok: Boolean(obj.ok),
      sessionId,
      clientOperationId,
    },
  };
}

export interface ToolRuntime {
  fenceCache: SessionFenceCache;
  listTools: () => Promise<McpToolDefinition[]>;
  executeTool: (name: string, rawArgs: unknown) => Promise<McpToolCallResult>;
}

export function createToolRuntime(options: ToolRegistryOptions): ToolRuntime {
  const { client } = options;
  const enabledTools = options.enabledTools ?? new Set<OrcaToolName>(ALL_TOOL_NAMES);
  const capabilityMap = options.capabilityMap ?? DEFAULT_TOOL_CAPABILITY_MAP;
  const fenceCache = new SessionFenceCache();

  async function resolveFence(
    sessionId: string,
    explicitFence: number | undefined,
  ): Promise<number> {
    if (explicitFence !== undefined) {
      return explicitFence;
    }
    const cached = fenceCache.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const historyResp = await client.call<Record<string, unknown>>("agentSession.history", {
      sessionId,
      direction: "tail",
      limit: 1,
    });
    const res = historyResp.result;
    let fence: unknown;
    if (res && typeof res === "object" && !Array.isArray(res)) {
      const page = (res as Record<string, unknown>).page;
      if (page && typeof page === "object" && !Array.isArray(page)) {
        fence = (page as Record<string, unknown>).fence;
      }
      if (fence === undefined) {
        fence = (res as Record<string, unknown>).fence;
      }
    }
    if (typeof fence === "number" && Number.isInteger(fence) && fence > 0) {
      fenceCache.set(sessionId, fence);
      return fence;
    }
    throw new OrcaMissingFenceError(
      `Cannot determine expectedRuntimeFence for session '${sessionId}' (history did not return page.fence). Pass expectedRuntimeFence explicitly or upgrade Orca.`,
    );
  }

  async function listTools(): Promise<McpToolDefinition[]> {
    const base = ORCA_TOOLS.filter((tool) => enabledTools.has(tool.name));
    const hasRequirements = base.some((tool) => {
      const reqs = capabilityMap[tool.name];
      return Array.isArray(reqs) && reqs.length > 0;
    });
    if (!hasRequirements) {
      return base;
    }
    let declared = new Set<string>();
    try {
      const status = await client.call("status.get");
      declared = new Set(extractCapabilities(status.result));
    } catch {
      // If status.get is unreachable while listing tools, hide tools with required capabilities.
      declared = new Set();
    }
    return base.filter((tool) => {
      const reqs = capabilityMap[tool.name];
      if (!reqs || reqs.length === 0) {
        return true;
      }
      return reqs.every((cap) => declared.has(cap));
    });
  }

  async function executeTool(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    const definition = TOOL_MAP.get(name);
    if (!definition || !enabledTools.has(definition.name)) {
      return errorResult("tool_not_allowed", `Tool '${name}' is not enabled or not in whitelist.`);
    }

    let pendingOperationId: string | undefined;

    try {
      const args = asRecord(rawArgs);

      switch (definition.name) {
        case "orca_health": {
          assertAllowedKeys(args, []);
          const meta = client.readFreshMetadata();
          const { result } = await client.call<Record<string, unknown>>("status.get");
          const projected = pickFields(result, [
            "status",
            "version",
            "capabilities",
            "startedAt",
            "uptimeMs",
          ]);
          return okResult({
            ok: true,
            runtimeId: meta.metadata.runtimeId,
            capabilities: extractCapabilities(result),
            ...projected,
          });
        }

        case "orca_worktrees": {
          assertAllowedKeys(args, ["repo", "limit"]);
          const params: Record<string, unknown> = {};
          const repo = optionalString(args, "repo");
          const limit = optionalPositiveInt(args, "limit");
          if (repo !== undefined) params.repo = repo;
          if (limit !== undefined) params.limit = limit;
          const { result } = await client.call<Record<string, unknown>>("worktree.list", params);
          return okResult(pickFields(result, ["worktrees", "items", "total", "hasMore"]));
        }

        case "orca_agents": {
          assertAllowedKeys(args, ["worktreeId", "state"]);
          const params: Record<string, unknown> = {};
          const worktreeId = optionalString(args, "worktreeId");
          const state = optionalString(args, "state");
          if (worktreeId !== undefined) {
            if (worktreeId.trim() === "") {
              throw new Error("Parameter 'worktreeId' must be non-empty");
            }
            params.worktreeId = worktreeId;
          }
          if (state !== undefined) {
            if (!VALID_AGENT_STATES.has(state)) {
              throw new Error(
                `Invalid state '${state}'. Expected one of: working, blocked, waiting, done`,
              );
            }
            params.state = state;
          }
          const { result } = await client.call<Record<string, unknown>>("agent.list", params);
          return okResult(pickFields(result, ["agents", "items", "total"]));
        }

        case "orca_chat_history": {
          assertAllowedKeys(args, ["sessionId", "direction", "cursor", "limit"]);
          const sessionId = requireNonEmptyString(args, "sessionId");
          if (!isAgentSessionId(sessionId)) {
            throw new Error(`Invalid sessionId '${sessionId}'`);
          }
          const direction = optionalString(args, "direction") ?? "tail";
          if (!VALID_HISTORY_DIRECTIONS.has(direction)) {
            throw new Error(
              `Invalid direction '${direction}'. Expected 'tail', 'before', or 'after'`,
            );
          }
          const limit = optionalPositiveInt(args, "limit");
          if (limit !== undefined && limit > 200) {
            throw new Error("Parameter 'limit' must be between 1 and 200");
          }

          let cursor: { epoch: string; sequence: number } | undefined;
          if (args.cursor !== undefined && args.cursor !== null) {
            if (typeof args.cursor !== "object" || Array.isArray(args.cursor)) {
              throw new Error("Parameter 'cursor' must be an object with 'epoch' and 'sequence'");
            }
            const c = args.cursor as Record<string, unknown>;
            assertAllowedKeys(c, ["epoch", "sequence"]);
            if (typeof c.epoch !== "string" || c.epoch.trim() === "" || c.epoch !== c.epoch.trim()) {
              throw new Error("cursor.epoch must be a non-empty trimmed string");
            }
            if (typeof c.sequence !== "number" || !Number.isInteger(c.sequence) || c.sequence < 0) {
              throw new Error("cursor.sequence must be a non-negative integer");
            }
            cursor = { epoch: c.epoch, sequence: c.sequence };
          }
          if ((direction === "before" || direction === "after") && !cursor) {
            throw new Error(`Parameter 'cursor' is required when direction is '${direction}'`);
          }

          const params: Record<string, unknown> = { sessionId, direction };
          if (cursor) params.cursor = cursor;
          if (limit !== undefined) params.limit = limit;

          const { result } = await client.call<Record<string, unknown>>(
            "agentSession.history",
            params,
          );
          if (result && typeof result === "object" && !Array.isArray(result)) {
            const page = (result as Record<string, unknown>).page;
            if (page && typeof page === "object" && !Array.isArray(page)) {
              fenceCache.set(sessionId, (page as Record<string, unknown>).fence);
            }
            fenceCache.set(sessionId, (result as Record<string, unknown>).fence);
          }
          return okResult(pickFields(result, ["ok", "reset", "page", "fence"]));
        }

        case "orca_bots": {
          assertAllowedKeys(args, ["botId", "view", "all", "withoutChats"]);
          const botId = optionalString(args, "botId");
          const view = optionalString(args, "view");
          if (view !== undefined && !VALID_BOT_VIEWS.has(view)) {
            throw new Error(`Invalid view '${view}'. Expected 'activity' or 'chats'`);
          }
          if (!botId) {
            if (view !== undefined) {
              throw new Error("Parameter 'view' requires 'botId'");
            }
            const withoutChats = optionalBoolean(args, "withoutChats");
            const params: Record<string, unknown> = {};
            if (withoutChats !== undefined) params.withoutChats = withoutChats;
            const { result } = await client.call<Record<string, unknown>>("bots.roster", params);
            return okResult(pickFields(result, ["bots", "clients"]));
          }
          if (botId.trim() === "") {
            throw new Error("Parameter 'botId' must be non-empty");
          }
          if (view === "chats") {
            const all = optionalBoolean(args, "all");
            const params: Record<string, unknown> = { botId };
            if (all !== undefined) params.all = all;
            const { result } = await client.call<Record<string, unknown>>("bots.chats", params);
            return okResult(pickFields(result, ["bot", "chats"]));
          }
          const { result } = await client.call<Record<string, unknown>>("bots.activity", {
            botId,
          });
          return okResult(pickFields(result, ["activity"]));
        }

        case "orca_worktree_create": {
          assertAllowedKeys(args, [
            "repo",
            "name",
            "baseBranch",
            "branchNameOverride",
            "displayName",
            "comment",
            "activate",
            "noParent",
            "clientMutationId",
          ]);
          const repo = requireNonEmptyString(args, "repo");
          const params: Record<string, unknown> = { repo };
          for (const key of [
            "name",
            "baseBranch",
            "branchNameOverride",
            "displayName",
            "comment",
            "clientMutationId",
          ] as const) {
            const val = optionalString(args, key);
            if (val !== undefined) params[key] = val;
          }
          for (const key of ["activate", "noParent"] as const) {
            const val = optionalBoolean(args, key);
            if (val !== undefined) params[key] = val;
          }
          const { result } = await client.call<Record<string, unknown>>(
            "worktree.create",
            params,
            { isWrite: true },
          );
          return okResult(pickFields(result, ["worktree", "id", "path", "branch", "created"]));
        }

        case "orca_bot_session_start": {
          assertAllowedKeys(args, ["botId", "agent"]);
          const botId = requireNonEmptyString(args, "botId");
          const agent = optionalString(args, "agent");
          const params: Record<string, unknown> = { botId };
          if (agent !== undefined) params.agent = agent;
          const { result } = await client.call<Record<string, unknown>>(
            "bots.session.start",
            params,
            { isWrite: true },
          );
          return okResult(pickFields(result, ["sessionId"]));
        }

        case "orca_chat_open": {
          assertAllowedKeys(args, ["worktree", "agent", "sessionId", "clientOperationId"]);
          const worktree = requireNonEmptyString(args, "worktree");
          const agent = requireNonEmptyString(args, "agent");
          const sessionId = optionalString(args, "sessionId");
          const clientOperationId = optionalString(args, "clientOperationId");
          const params = buildCreateIntentParams({
            worktree,
            agent,
            sessionId,
            clientOperationId,
          });
          pendingOperationId = params.envelope.clientOperationId;
          const { result } = await client.call<Record<string, unknown>>(
            "agentSession.create",
            params,
            { isWrite: true },
          );
          const projected = projectMutationResult(
            result,
            params.envelope.clientOperationId,
            params.envelope.sessionId,
          );
          if (projected.fence !== undefined) {
            fenceCache.set(params.envelope.sessionId, projected.fence);
          }
          return okResult(projected.data);
        }

        case "orca_chat_send": {
          assertAllowedKeys(args, [
            "sessionId",
            "text",
            "expectedRuntimeFence",
            "clientOperationId",
          ]);
          const sessionId = requireNonEmptyString(args, "sessionId");
          if (!isAgentSessionId(sessionId)) {
            throw new Error(`Invalid sessionId '${sessionId}'`);
          }
          const text = requireNonEmptyString(args, "text");
          const explicitFence = optionalPositiveInt(args, "expectedRuntimeFence");
          const clientOperationId = optionalString(args, "clientOperationId");
          // Validate text body before calling history or mutating.
          buildSendParams({
            sessionId,
            expectedRuntimeFence: explicitFence ?? 1,
            text,
            clientOperationId,
          });
          const fence = await resolveFence(sessionId, explicitFence);
          const params = buildSendParams({
            sessionId,
            expectedRuntimeFence: fence,
            text,
            clientOperationId,
          });
          pendingOperationId = params.envelope.clientOperationId;
          const { result } = await client.call<Record<string, unknown>>(
            "agentSession.send",
            params,
            { isWrite: true },
          );
          const projected = projectMutationResult(
            result,
            params.envelope.clientOperationId,
            sessionId,
          );
          if (projected.fence !== undefined) {
            fenceCache.set(sessionId, projected.fence);
          }
          return okResult(projected.data);
        }

        case "orca_chat_answer": {
          assertAllowedKeys(args, [
            "kind",
            "sessionId",
            "itemId",
            "expectedRevision",
            "optionId",
            "answers",
            "expectedRuntimeFence",
            "clientOperationId",
          ]);
          const kind = requireNonEmptyString(args, "kind");
          if (!VALID_ANSWER_KINDS.has(kind)) {
            throw new Error(`Invalid kind '${kind}'. Expected 'approval' or 'question'`);
          }
          const sessionId = requireNonEmptyString(args, "sessionId");
          if (!isAgentSessionId(sessionId)) {
            throw new Error(`Invalid sessionId '${sessionId}'`);
          }
          const itemId = requireNonEmptyString(args, "itemId");
          const expectedRevision = optionalPositiveInt(args, "expectedRevision");
          if (expectedRevision === undefined) {
            throw new Error("Missing or invalid required positive integer 'expectedRevision'");
          }
          const optionId = optionalString(args, "optionId");
          const answers = args.answers as QuestionAnswerInput[] | undefined;
          const explicitFence = optionalPositiveInt(args, "expectedRuntimeFence");
          const clientOperationId = optionalString(args, "clientOperationId");

          if (kind === "approval") {
            if (answers !== undefined) {
              throw new Error("Parameter 'answers' is not allowed when kind is 'approval'");
            }
            if (optionId === undefined) {
              throw new Error("Parameter 'optionId' is required when kind is 'approval'");
            }
            // Pre-validate before resolving fence.
            buildRespondToApprovalParams({
              sessionId,
              expectedRuntimeFence: explicitFence ?? 1,
              itemId,
              expectedRevision,
              optionId,
              clientOperationId,
            });
            const fence = await resolveFence(sessionId, explicitFence);
            const params = buildRespondToApprovalParams({
              sessionId,
              expectedRuntimeFence: fence,
              itemId,
              expectedRevision,
              optionId,
              clientOperationId,
            });
            pendingOperationId = params.envelope.clientOperationId;
            const { result } = await client.call<Record<string, unknown>>(
              "agentSession.respondToApproval",
              params,
              { isWrite: true },
            );
            const projected = projectMutationResult(
              result,
              params.envelope.clientOperationId,
              sessionId,
            );
            if (projected.fence !== undefined) {
              fenceCache.set(sessionId, projected.fence);
            }
            return okResult(projected.data);
          }

          // kind === "question"
          buildRespondToQuestionParams({
            sessionId,
            expectedRuntimeFence: explicitFence ?? 1,
            itemId,
            expectedRevision,
            optionId,
            answers,
            clientOperationId,
          });
          const fence = await resolveFence(sessionId, explicitFence);
          const params = buildRespondToQuestionParams({
            sessionId,
            expectedRuntimeFence: fence,
            itemId,
            expectedRevision,
            optionId,
            answers,
            clientOperationId,
          });
          pendingOperationId = params.envelope.clientOperationId;
          const { result } = await client.call<Record<string, unknown>>(
            "agentSession.respondToQuestion",
            params,
            { isWrite: true },
          );
          const projected = projectMutationResult(
            result,
            params.envelope.clientOperationId,
            sessionId,
          );
          if (projected.fence !== undefined) {
            fenceCache.set(sessionId, projected.fence);
          }
          return okResult(projected.data);
        }
      }
    } catch (err) {
      if (err instanceof OrcaMissingFenceError) {
        return errorResult("orca_missing_fence", err.message);
      }
      if (err instanceof OrcaClientError) {
        const extra: Record<string, unknown> = {};
        if (err.requestSent === false) {
          extra.requestSent = false;
        }
        if (pendingOperationId && err.code === "orca_timeout") {
          extra.clientOperationId = pendingOperationId;
        }
        return errorResult(err.code, err.message, extra);
      }
      return errorResult(
        "invalid_arguments",
        err instanceof Error ? err.message : "Invalid tool arguments.",
      );
    }
  }

  return {
    fenceCache,
    listTools,
    executeTool,
  };
}

class OrcaMissingFenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrcaMissingFenceError";
  }
}
