import { loadConfig } from "./config.ts";
import { startMcpHttpServer } from "./http-transport.ts";
import { resolveUserDataPath } from "./runtime-metadata.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const running = await startMcpHttpServer(config);

  const authMode = config.token ? "bearer-or-query-token" : "disabled (local-only)";
  let userDataSummary = config.userDataPath ?? "(platform default)";
  try {
    userDataSummary = resolveUserDataPath({ overridePath: config.userDataPath });
  } catch {
    // Keep fallback summary if platform default cannot be resolved yet.
  }

  process.stderr.write(
    `[orca-mcp-server] listening on ${running.url}\n` +
      `[orca-mcp-server] healthcheck: http://${running.host}:${running.port}/health\n` +
      `[orca-mcp-server] userDataPath: ${userDataSummary}\n` +
      `[orca-mcp-server] auth: ${authMode}\n` +
      `[orca-mcp-server] tools enabled: ${config.enabledTools.size}\n`,
  );

  const shutdown = async (signal: string) => {
    process.stderr.write(`[orca-mcp-server] received ${signal}, shutting down...\n`);
    try {
      await running.close();
      process.exit(0);
    } catch (err) {
      process.stderr.write(
        `[orca-mcp-server] shutdown error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  process.stderr.write(
    `[orca-mcp-server] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
