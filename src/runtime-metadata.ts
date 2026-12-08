import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type RuntimeTransportKind = "unix" | "named-pipe" | "websocket";

export interface RuntimeTransport {
  kind: RuntimeTransportKind;
  endpoint: string;
}

export interface RuntimeMetadata {
  runtimeId: string;
  pid: number;
  transports?: RuntimeTransport[];
  transport?: RuntimeTransport;
  authToken: string | null;
  startedAt: number;
}

export const RUNTIME_METADATA_FILENAME = "orca-runtime.json";
export const SHORT_DAEMON_SOCKET_DIR_PREFIX = "/tmp/.orca-daemon-";

export class OrcaMetadataError extends Error {
  readonly code: "orca_unavailable";

  constructor(message: string) {
    super(message);
    this.name = "OrcaMetadataError";
    this.code = "orca_unavailable";
  }
}

export function resolveUserDataPath(options: {
  overridePath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
} = {}): string {
  const env = options.env ?? process.env;
  const explicit = options.overridePath?.trim() || env.ORCA_USER_DATA_PATH?.trim();
  if (explicit) {
    return explicit;
  }
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();

  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "orca");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (!appData) {
      throw new OrcaMetadataError(
        "APPDATA is not set, so the Orca runtime metadata path cannot be resolved. Set ORCA_USER_DATA_PATH or launch Orca.",
      );
    }
    return path.join(appData, "orca");
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return path.join(xdg || path.join(homeDir, ".config"), "orca");
}

export function getRuntimeMetadataPath(userDataPath: string): string {
  return path.join(userDataPath, RUNTIME_METADATA_FILENAME);
}

function isValidTransport(value: unknown): value is RuntimeTransport {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.kind === "unix" ||
      candidate.kind === "named-pipe" ||
      candidate.kind === "websocket") &&
    typeof candidate.endpoint === "string" &&
    candidate.endpoint.trim().length > 0
  );
}

/**
 * Mirrors Orca's `findTransport(metadata, ...kinds)` semantics:
 * prefers `transports[]`, falls back to legacy singular `transport`,
 * and only returns transports whose `kind` is in `kinds`.
 */
export function findTransport(
  metadata: RuntimeMetadata,
  ...kinds: RuntimeTransportKind[]
): RuntimeTransport | null {
  const allowed = new Set<RuntimeTransportKind>(kinds);
  const list: RuntimeTransport[] = [];
  if (Array.isArray(metadata.transports)) {
    for (const entry of metadata.transports) {
      if (isValidTransport(entry)) {
        list.push(entry);
      }
    }
  } else if (isValidTransport(metadata.transport)) {
    list.push(metadata.transport);
  }
  for (const preferredKind of kinds) {
    if (!allowed.has(preferredKind)) {
      continue;
    }
    const found = list.find((entry) => entry.kind === preferredKind);
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Mirrors Orca CLI's `daemonSocketDirIsTrusted()`:
 * Only enforces uid ownership & 0700 privacy on relocated short socket paths
 * under `/tmp/.orca-daemon-<uid>/`. Regular userData paths pass through.
 */
export function daemonSocketDirIsTrusted(
  socketPath: string,
  uid: number | undefined = process.getuid?.(),
): boolean {
  if (uid === undefined || !socketPath.startsWith(`${SHORT_DAEMON_SOCKET_DIR_PREFIX}${uid}/`)) {
    return true;
  }
  const runtimeDir = path.posix.dirname(socketPath);
  const parentDir = path.posix.dirname(runtimeDir);
  for (const dir of [parentDir, runtimeDir]) {
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export interface LoadedRuntimeMetadata {
  metadataPath: string;
  metadata: RuntimeMetadata;
  transport: RuntimeTransport;
  authToken: string;
}

export function readRuntimeMetadata(options: {
  overridePath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
} = {}): LoadedRuntimeMetadata {
  const userDataPath = resolveUserDataPath(options);
  const metadataPath = getRuntimeMetadataPath(userDataPath);

  let rawText: string;
  try {
    rawText = fs.readFileSync(metadataPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new OrcaMetadataError(
        `Permission denied reading Orca runtime metadata at ${metadataPath}. Ensure Orca is running as the same user.`,
      );
    }
    throw new OrcaMetadataError(
      `Orca runtime metadata not found at ${metadataPath}. Open the Orca desktop app or set ORCA_USER_DATA_PATH.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new OrcaMetadataError(
      `Orca runtime metadata at ${metadataPath} is not valid JSON. Restart the Orca app and retry.`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OrcaMetadataError(`Orca runtime metadata at ${metadataPath} is malformed.`);
  }

  const candidate = parsed as Record<string, unknown>;
  if (typeof candidate.runtimeId !== "string" || candidate.runtimeId.trim().length === 0) {
    throw new OrcaMetadataError(`Orca runtime metadata at ${metadataPath} is missing runtimeId.`);
  }
  if (typeof candidate.authToken !== "string" || candidate.authToken.length === 0) {
    throw new OrcaMetadataError(
      `Orca runtime metadata at ${metadataPath} is missing authToken. Open the Orca desktop app and retry.`,
    );
  }

  const metadata: RuntimeMetadata = {
    runtimeId: candidate.runtimeId,
    pid: typeof candidate.pid === "number" ? candidate.pid : 0,
    ...(Array.isArray(candidate.transports)
      ? { transports: candidate.transports as RuntimeTransport[] }
      : {}),
    ...(candidate.transport && typeof candidate.transport === "object"
      ? { transport: candidate.transport as RuntimeTransport }
      : {}),
    authToken: candidate.authToken,
    startedAt: typeof candidate.startedAt === "number" ? candidate.startedAt : 0,
  };

  const transport = findTransport(metadata, "unix", "named-pipe");
  if (!transport) {
    throw new OrcaMetadataError(
      `No compatible local transport (unix or named-pipe) found in Orca runtime metadata at ${metadataPath}.`,
    );
  }

  return {
    metadataPath,
    metadata,
    transport,
    authToken: candidate.authToken,
  };
}
