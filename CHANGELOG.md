# Changelog

All notable changes to `orca-mcp-server` are documented in this file.

## [0.1.0] - 2026-12-07

### Added
- Zero-dependency Streamable HTTP MCP server (`src/http-transport.ts`, `src/mcp-server.ts`, `src/index.ts`) supporting MCP `2025-06-18`, `2025-03-26`, and `2024-11-05`, JSON-RPC notifications (`202`), `ping`, and batch requests.
- Direct local Orca Runtime NDJSON client (`src/runtime-metadata.ts`, `src/orca-client.ts`) with `ORCA_USER_DATA_PATH` override, legacy singular `transport` fallback, `daemonSocketDirIsTrusted` guard, 1 MiB frame limit, `_keepalive` timeout refresh, and `runtimeId` restart detection.
- Durable `MutationEnvelope` implementation (`src/mutation-envelope.ts`) with canonical JSON + sha256 fingerprints matching Orca host contracts (`agentSession.create`, `agentSession.send`, `agentSession.respondTo:approval`, `agentSession.respondTo:question`).
- 10 whitelisted MCP tools (`src/tools.ts`) with injectable capability gating, per-session `SessionFenceCache` + automatic `agentSession.history` fence fetch, strict parameter validation, and response field stripping.
- Redacted in-memory ring-buffer & optional JSONL audit logger (`src/audit.ts`).
- Fake Orca Runtime server (`test/fake-runtime-server.ts`), full unit/integration/fake-E2E suite (`npm test`, 30 tests), and live UX-level acceptance test (`test/e2e-live.ts`, `npm run test:e2e`).
- AI-agent-friendly documentation system (`AGENTS.md`, `README.md`, `docs/`, `.agents/skills/project-docs/`).
