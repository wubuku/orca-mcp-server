import fs from "node:fs";
import path from "node:path";

export type AuditKind = "http" | "tool" | "security";

export interface AuditEntry {
  seq: number;
  ts: string;
  kind: AuditKind;
  action: string;
  target?: string;
  arg_keys?: string[];
  status?: number;
  duration_ms?: number;
  error_code?: string;
  redacted: true;
}

export interface AuditRecordInput {
  kind: AuditKind;
  action: string;
  target?: string;
  arg_keys?: string[];
  status?: number;
  duration_ms?: number;
  error_code?: string;
}

export interface AuditTailResult {
  entries: AuditEntry[];
  latest_seq: number;
  dropped_count: number;
  file_enabled: boolean;
  buffer_size: number;
}

export interface AuditLoggerOptions {
  bufferSize?: number;
  logPath?: string | null;
}

const DEFAULT_BUFFER_SIZE = 200;
const SENSITIVE_KEY_RE =
  /^(text|prompt|payload|body|message|answers|other|comment|token|authToken|authorization|secret|password|api[_-]?key|cookie)$/i;

function sanitizeString(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/token=[^&\s]+/gi, "token=[REDACTED]")
    .replace(/authToken["']?\s*[:=]\s*["']?[^"'\s,}]+/gi, "authToken=[REDACTED]")
    .slice(0, 160);
}

export function extractSafeArgKeys(rawArgs: unknown): string[] | undefined {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return undefined;
  }
  const keys = Object.keys(rawArgs as Record<string, unknown>)
    .filter((k) => !SENSITIVE_KEY_RE.test(k))
    .slice(0, 20);
  return keys.length > 0 ? keys : undefined;
}

export class AuditLogger {
  readonly bufferSize: number;
  readonly logPath: string | null;
  private readonly ring: AuditEntry[] = [];
  private seq = 0;
  private droppedCount = 0;

  constructor(options: AuditLoggerOptions = {}) {
    this.bufferSize = options.bufferSize ?? DEFAULT_BUFFER_SIZE;
    this.logPath = options.logPath?.trim() || null;

    if (this.logPath) {
      const parent = path.dirname(this.logPath);
      if (!fs.existsSync(parent)) {
        throw new Error(
          `ORCA_MCP_AUDIT_LOG_PATH parent directory does not exist: ${parent}`,
        );
      }
    }
  }

  record(input: AuditRecordInput): void {
    try {
      this.seq += 1;
      const entry: AuditEntry = {
        seq: this.seq,
        ts: new Date().toISOString(),
        kind: input.kind,
        action: sanitizeString(input.action) ?? "unknown",
        ...(input.target ? { target: sanitizeString(input.target) } : {}),
        ...(input.arg_keys && input.arg_keys.length > 0 ? { arg_keys: input.arg_keys } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.duration_ms !== undefined ? { duration_ms: input.duration_ms } : {}),
        ...(input.error_code ? { error_code: sanitizeString(input.error_code) } : {}),
        redacted: true,
      };

      this.ring.push(entry);
      if (this.ring.length > this.bufferSize) {
        this.ring.shift();
        this.droppedCount += 1;
      }

      if (this.logPath) {
        try {
          fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, "utf8");
        } catch (err) {
          process.stderr.write(
            `[orca-mcp-server] audit append error: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    } catch {
      // Fail-closed: drop record rather than throwing or leaking raw data.
    }
  }

  tail(options: { limit?: number; since_seq?: number } = {}): AuditTailResult {
    const sinceSeq = options.since_seq ?? 0;
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const matching = this.ring.filter((entry) => entry.seq > sinceSeq);
    const entries = matching.slice(-limit);
    return {
      entries,
      latest_seq: this.seq,
      dropped_count: this.droppedCount,
      file_enabled: this.logPath !== null,
      buffer_size: this.bufferSize,
    };
  }
}
