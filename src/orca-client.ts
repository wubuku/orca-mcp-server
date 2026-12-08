import crypto from "node:crypto";
import net from "node:net";

import {
  daemonSocketDirIsTrusted,
  OrcaMetadataError,
  readRuntimeMetadata,
  type LoadedRuntimeMetadata,
} from "./runtime-metadata.ts";

export const MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES = 1024 * 1024; // 1 MiB

export type OrcaErrorCode =
  | "orca_unavailable"
  | "orca_restarted"
  | "orca_timeout"
  | "orca_bad_response"
  | "orca_request_too_large"
  | "unauthorized"
  | "orca_rpc_error";

export class OrcaClientError extends Error {
  readonly code: OrcaErrorCode;
  readonly requestSent?: boolean;
  readonly rpcCode?: string;

  constructor(
    code: OrcaErrorCode,
    message: string,
    options: { requestSent?: boolean; rpcCode?: string } = {},
  ) {
    super(message);
    this.name = "OrcaClientError";
    this.code = code;
    if (options.requestSent !== undefined) {
      this.requestSent = options.requestSent;
    }
    if (options.rpcCode !== undefined) {
      this.rpcCode = options.rpcCode;
    }
  }
}

export interface OrcaClientOptions {
  userDataPath?: string | null;
  defaultTimeoutMs?: number;
  onRuntimeRestart?: (oldRuntimeId: string, newRuntimeId: string) => void;
  metadataReader?: () => LoadedRuntimeMetadata;
  createSocket?: (endpoint: string) => net.Socket;
}

export interface OrcaRpcCallOptions {
  timeoutMs?: number;
  isWrite?: boolean;
}

export interface OrcaRpcCallResult<T = unknown> {
  result: T;
  runtimeId: string;
}

function isKeepaliveFrame(frame: unknown): boolean {
  return (
    typeof frame === "object" &&
    frame !== null &&
    "_keepalive" in frame &&
    (frame as { _keepalive: unknown })._keepalive === true
  );
}

function validateEnvelope(raw: unknown):
  | {
      ok: true;
      id: string;
      result: unknown;
      runtimeId: string;
    }
  | {
      ok: false;
      id: string;
      errorCode: string;
      errorMessage: string;
      runtimeId: string | null;
    }
  | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.length === 0) {
    return null;
  }
  if (obj.ok === true) {
    const meta = obj._meta;
    if (
      !meta ||
      typeof meta !== "object" ||
      Array.isArray(meta) ||
      typeof (meta as Record<string, unknown>).runtimeId !== "string"
    ) {
      return null;
    }
    return {
      ok: true,
      id: obj.id,
      result: obj.result,
      runtimeId: (meta as Record<string, unknown>).runtimeId as string,
    };
  }
  if (obj.ok === false) {
    const err = obj.error;
    if (
      !err ||
      typeof err !== "object" ||
      Array.isArray(err) ||
      typeof (err as Record<string, unknown>).code !== "string" ||
      typeof (err as Record<string, unknown>).message !== "string"
    ) {
      return null;
    }
    const meta = obj._meta;
    let runtimeId: string | null = null;
    if (meta !== undefined) {
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
        return null;
      }
      const rid = (meta as Record<string, unknown>).runtimeId;
      if (rid !== null && typeof rid !== "string") {
        return null;
      }
      runtimeId = rid;
    }
    return {
      ok: false,
      id: obj.id,
      errorCode: (err as Record<string, unknown>).code as string,
      errorMessage: (err as Record<string, unknown>).message as string,
      runtimeId,
    };
  }
  return null;
}

export class OrcaClient {
  readonly userDataPath: string | null;
  readonly defaultTimeoutMs: number;
  private readonly onRuntimeRestart?: (oldRuntimeId: string, newRuntimeId: string) => void;
  private readonly metadataReader: () => LoadedRuntimeMetadata;
  private readonly createSocket: (endpoint: string) => net.Socket;
  private lastKnownRuntimeId: string | null = null;

  constructor(options: OrcaClientOptions = {}) {
    this.userDataPath = options.userDataPath ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;
    this.onRuntimeRestart = options.onRuntimeRestart;
    this.metadataReader =
      options.metadataReader ??
      (() => readRuntimeMetadata({ overridePath: this.userDataPath }));
    this.createSocket = options.createSocket ?? ((endpoint) => net.createConnection(endpoint));
  }

  getLastKnownRuntimeId(): string | null {
    return this.lastKnownRuntimeId;
  }

  private notifyRestart(oldId: string, newId: string): void {
    this.lastKnownRuntimeId = newId;
    this.onRuntimeRestart?.(oldId, newId);
  }

  readFreshMetadata(): LoadedRuntimeMetadata {
    try {
      return this.metadataReader();
    } catch (err) {
      if (err instanceof OrcaMetadataError) {
        throw new OrcaClientError("orca_unavailable", err.message, { requestSent: false });
      }
      throw new OrcaClientError(
        "orca_unavailable",
        err instanceof Error ? err.message : "Unable to read Orca runtime metadata.",
        { requestSent: false },
      );
    }
  }

  async call<T = unknown>(
    method: string,
    params: unknown = undefined,
    options: OrcaRpcCallOptions = {},
  ): Promise<OrcaRpcCallResult<T>> {
    const loaded = this.readFreshMetadata();
    const { metadata, transport, authToken } = loaded;

    if (this.lastKnownRuntimeId !== null && metadata.runtimeId !== this.lastKnownRuntimeId) {
      const oldId = this.lastKnownRuntimeId;
      this.notifyRestart(oldId, metadata.runtimeId);
      if (options.isWrite) {
        throw new OrcaClientError(
          "orca_restarted",
          "Orca runtime restarted since the previous call. Re-read state and retry explicitly if needed.",
          { requestSent: false },
        );
      }
    }

    if (transport.kind === "unix" && !daemonSocketDirIsTrusted(transport.endpoint)) {
      throw new OrcaClientError(
        "orca_unavailable",
        "Orca runtime socket directory is not private to this user.",
        { requestSent: false },
      );
    }

    const requestId = crypto.randomUUID();
    const payloadObj: Record<string, unknown> = {
      id: requestId,
      authToken,
      method,
    };
    if (params !== undefined) {
      payloadObj.params = params;
    }
    const serialized = `${JSON.stringify(payloadObj)}\n`;
    const byteLength = Buffer.byteLength(serialized, "utf8");
    if (byteLength > MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES) {
      throw new OrcaClientError(
        "orca_request_too_large",
        `Serialized RPC request exceeds ${MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES} bytes (${byteLength} bytes). Shorten the request before retrying.`,
        { requestSent: false },
      );
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const response = await this.sendFrame(
      transport.endpoint,
      serialized,
      requestId,
      metadata.runtimeId,
      timeoutMs,
    );

    if (this.lastKnownRuntimeId === null) {
      this.lastKnownRuntimeId = response.runtimeId;
    } else if (response.runtimeId !== this.lastKnownRuntimeId) {
      this.notifyRestart(this.lastKnownRuntimeId, response.runtimeId);
    }

    return {
      result: response.result as T,
      runtimeId: response.runtimeId,
    };
  }

  private sendFrame(
    endpoint: string,
    serialized: string,
    requestId: string,
    expectedRuntimeId: string,
    timeoutMs: number,
  ): Promise<{ result: unknown; runtimeId: string }> {
    return new Promise((resolve, reject) => {
      const socket = this.createSocket(endpoint);
      let settled = false;
      let requestWritten = false;
      let lineSegments: string[] = [];

      const finish = (
        err: OrcaClientError | null,
        value?: { result: unknown; runtimeId: string },
      ) => {
        if (settled) {
          return;
        }
        settled = true;
        lineSegments = [];
        clearTimeout(timer);
        socket.destroy();
        if (err) {
          reject(err);
        } else if (value) {
          resolve(value);
        }
      };

      const timer = setTimeout(() => {
        finish(
          new OrcaClientError(
            "orca_timeout",
            `Timed out waiting for Orca runtime response after ${timeoutMs}ms.`,
            requestWritten ? {} : { requestSent: false },
          ),
        );
      }, timeoutMs);

      socket.setEncoding("utf8");

      socket.once("connect", () => {
        if (settled) {
          return;
        }
        requestWritten = true;
        socket.write(serialized);
      });

      socket.once("error", (err: NodeJS.ErrnoException) => {
        const code = err.code ?? "socket_error";
        const message =
          code === "ENOENT" || code === "ECONNREFUSED"
            ? `Orca runtime is not reachable (${code}). Open the Orca desktop app and retry.`
            : `Orca runtime socket error (${code}).`;
        finish(
          new OrcaClientError(
            "orca_unavailable",
            message,
            requestWritten ? {} : { requestSent: false },
          ),
        );
      });

      socket.once("close", () => {
        finish(
          new OrcaClientError(
            "orca_unavailable",
            "Orca runtime closed the connection before responding.",
            requestWritten ? {} : { requestSent: false },
          ),
        );
      });

      socket.on("data", (chunk: string) => {
        let cursor = 0;
        while (cursor < chunk.length && !settled) {
          const newlineIndex = chunk.indexOf("\n", cursor);
          if (newlineIndex === -1) {
            lineSegments.push(chunk.slice(cursor));
            return;
          }
          const segment = chunk.slice(cursor, newlineIndex);
          let line = segment;
          if (lineSegments.length > 0) {
            lineSegments.push(segment);
            line = lineSegments.join("");
            lineSegments = [];
          }
          cursor = newlineIndex + 1;
          if (line.trim().length === 0) {
            continue;
          }

          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            finish(
              new OrcaClientError(
                "orca_bad_response",
                "Orca runtime returned a malformed JSON response frame.",
              ),
            );
            return;
          }

          if (isKeepaliveFrame(raw)) {
            timer.refresh();
            continue;
          }

          const envelope = validateEnvelope(raw);
          if (!envelope) {
            finish(
              new OrcaClientError(
                "orca_bad_response",
                "Orca runtime returned an invalid RPC response envelope.",
              ),
            );
            return;
          }

          if (envelope.id !== requestId) {
            finish(
              new OrcaClientError(
                "orca_bad_response",
                "Orca runtime returned a response with a mismatched request id.",
              ),
            );
            return;
          }

          if (envelope.runtimeId && envelope.runtimeId !== expectedRuntimeId) {
            this.notifyRestart(expectedRuntimeId, envelope.runtimeId);
            finish(
              new OrcaClientError(
                "orca_restarted",
                "Orca runtime changed while the request was in flight. Retry explicitly after checking state.",
              ),
            );
            return;
          }

          if (!envelope.ok) {
            if (envelope.errorCode === "unauthorized") {
              finish(
                new OrcaClientError(
                  "unauthorized",
                  "Orca runtime rejected authentication credentials.",
                  { rpcCode: envelope.errorCode },
                ),
              );
              return;
            }
            if (envelope.errorCode === "request_too_large") {
              finish(
                new OrcaClientError(
                  "orca_request_too_large",
                  "Orca runtime rejected the request as too large.",
                  { rpcCode: envelope.errorCode },
                ),
              );
              return;
            }
            finish(
              new OrcaClientError(
                "orca_rpc_error",
                envelope.errorMessage || `Orca RPC failed (${envelope.errorCode}).`,
                { rpcCode: envelope.errorCode },
              ),
            );
            return;
          }

          finish(null, {
            result: envelope.result,
            runtimeId: envelope.runtimeId,
          });
          return;
        }
      });
    });
  }
}
