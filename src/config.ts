export const ALL_TOOL_NAMES = [
  "orca_health",
  "orca_worktrees",
  "orca_agents",
  "orca_chat_history",
  "orca_bots",
  "orca_worktree_create",
  "orca_bot_session_start",
  "orca_chat_open",
  "orca_chat_send",
  "orca_chat_answer",
] as const;

export type OrcaToolName = (typeof ALL_TOOL_NAMES)[number];

const ALL_TOOL_NAME_SET = new Set<string>(ALL_TOOL_NAMES);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface ServerConfig {
  host: string;
  port: number;
  token: string | null;
  userDataPath: string | null;
  requestTimeoutMs: number;
  allowRemoteOrigin: boolean;
  auditBufferSize: number;
  auditLogPath: string | null;
  enabledTools: ReadonlySet<OrcaToolName>;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8788;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_AUDIT_BUFFER_SIZE = 200;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) {
    return true;
  }
  if (normalized.startsWith("[")) {
    const endBracket = normalized.indexOf("]");
    if (endBracket !== -1) {
      return LOOPBACK_HOSTS.has(normalized.slice(0, endBracket + 1));
    }
    return false;
  }
  const colonIdx = normalized.lastIndexOf(":");
  const hostname = colonIdx === -1 ? normalized : normalized.slice(0, colonIdx);
  return LOOPBACK_HOSTS.has(hostname);
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  options: { allowZero?: boolean; max?: number } = {},
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected integer, got "${raw}"`);
  }
  const value = Number.parseInt(trimmed, 10);
  const min = options.allowZero ? 0 : 1;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`Invalid ${name}: expected integer >= ${min}, got "${raw}"`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new Error(`Invalid ${name}: expected integer <= ${options.max}, got "${raw}"`);
  }
  return value;
}

function parseBooleanFlag(
  raw: string | undefined,
  fallback: boolean,
  name: string,
): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no") {
    return false;
  }
  throw new Error(`Invalid ${name}: expected boolean (true/false/1/0), got "${raw}"`);
}

function parseEnabledTools(raw: string | undefined): ReadonlySet<OrcaToolName> {
  if (raw === undefined || raw.trim() === "") {
    return new Set<OrcaToolName>(ALL_TOOL_NAMES);
  }
  const names = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (names.length === 0) {
    return new Set<OrcaToolName>(ALL_TOOL_NAMES);
  }
  const unknown = names.filter((name) => !ALL_TOOL_NAME_SET.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid ORCA_MCP_TOOLS: unknown tool(s) ${unknown.map((n) => `'${n}'`).join(", ")}. Allowed: ${ALL_TOOL_NAMES.join(", ")}`,
    );
  }
  return new Set<OrcaToolName>(names as OrcaToolName[]);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = env.ORCA_MCP_HOST?.trim() || DEFAULT_HOST;
  const port = parsePositiveInt(env.ORCA_MCP_PORT, DEFAULT_PORT, "ORCA_MCP_PORT", {
    allowZero: true,
    max: 65535,
  });
  const token = env.ORCA_MCP_TOKEN?.trim() || null;

  if (!isLoopbackHost(host) && !token) {
    throw new Error(
      `Refusing to listen on non-loopback host '${host}' without ORCA_MCP_TOKEN configured`,
    );
  }

  const userDataPath = env.ORCA_USER_DATA_PATH?.trim() || null;
  const requestTimeoutMs = parsePositiveInt(
    env.ORCA_MCP_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    "ORCA_MCP_REQUEST_TIMEOUT_MS",
  );
  const allowRemoteOrigin = parseBooleanFlag(
    env.ORCA_MCP_ALLOW_REMOTE_ORIGIN,
    false,
    "ORCA_MCP_ALLOW_REMOTE_ORIGIN",
  );
  const auditBufferSize = parsePositiveInt(
    env.ORCA_MCP_AUDIT_BUFFER_SIZE,
    DEFAULT_AUDIT_BUFFER_SIZE,
    "ORCA_MCP_AUDIT_BUFFER_SIZE",
  );
  const auditLogPath = env.ORCA_MCP_AUDIT_LOG_PATH?.trim() || null;
  const enabledTools = parseEnabledTools(env.ORCA_MCP_TOOLS);

  return {
    host,
    port,
    token,
    userDataPath,
    requestTimeoutMs,
    allowRemoteOrigin,
    auditBufferSize,
    auditLogPath,
    enabledTools,
  };
}
