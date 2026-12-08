# orca-mcp-server

English | [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen)
![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-success)
![MCP 2025-03-26](https://img.shields.io/badge/MCP-2025--03--26-blue)

A zero-dependency Streamable HTTP MCP server that lets Claude, Codex, Cursor, or any Streamable HTTP MCP client drive the **Orca Desktop App already running on your machine**. It connects directly to the local Runtime RPC — it never spawns the `orca` CLI and pulls in no external npm dependencies.

```
External MCP Client (Claude / Codex / Cursor / ...)
        │  Streamable HTTP · JSON-RPC 2.0
        ▼
orca-mcp-server
        │  NDJSON over Unix Socket / Windows Named Pipe
        ▼
Orca Desktop App Runtime
```

## Highlights

- **Zero dependencies, modern Node** — Node.js >= 22.18 with native TypeScript type stripping and ESM; no npm packages, no CLI subprocess.
- **Direct desktop Runtime bridge** — reads `orca-runtime.json` from the local Orca profile and talks to the same Runtime the App hosts, so worktrees, chats, and agents are the real ones on screen.
- **Ten-tool whitelist** — only ten validated tools are exposed; no generic RPC passthrough, and responses are field-pruned so credentials and internal fields never leave the server.
- **Durable mutations** — `MutationEnvelope` carries a sha256 fingerprint and a durable `clientOperationId` for idempotent replay; the fence is resolved automatically from session history, and timed-out writes are never blindly retried.
- **Streamable HTTP with a tight security boundary** — loopback-only by default, Host/Origin 403 checks, and Bearer or `?token=` authentication on both `/mcp` and `/health`.
- **Redacted audit log** — in-memory ring buffer with optional JSONL file output; tokens and message bodies are never written.

## Quick Start

Prerequisites: Node.js >= 22.18 and a running Orca Desktop App. The server discovers the local `orca-runtime.json` automatically; set `ORCA_USER_DATA_PATH` to target a different profile.

`ORCA_MCP_TOKEN` is **optional**: on the loopback address (`127.0.0.1`) you can start with zero configuration using plain `npm start` — loopback Host/Origin 403 protection still applies. This is especially convenient for MCP clients that do not support a custom `Authorization` header.

```bash
git clone https://github.com/wubuku/orca-mcp-server.git
cd orca-mcp-server
npm start
```

To require a token instead, start it explicitly:

```bash
ORCA_MCP_TOKEN="<your-token>" npm start
```

Verify the health endpoint in another terminal (add `-H "Authorization: Bearer <your-token>"` only if you set a token):

```bash
curl -sS http://127.0.0.1:8788/health
# {"ok":true,"server":"orca-mcp-server","version":"0.1.0","orca":{"runtimeId":"...","capabilities":[...]}}
```

## MCP Client Configuration

The Streamable HTTP endpoint is `http://127.0.0.1:8788/mcp`. With the default loopback bind and no token, the minimal configuration only needs `type` and `url`:

```json
{
  "mcpServers": {
    "orca": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp"
    }
  }
}
```

Optionally set `ORCA_MCP_TOKEN` and pass it as a Bearer header:

```json
{
  "mcpServers": {
    "orca": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

A client that cannot set custom headers can use the query parameter instead: `http://127.0.0.1:8788/mcp?token=<your-token>`. The token is **mandatory only for a non-loopback bind** (`ORCA_MCP_HOST` other than `127.0.0.1` / `localhost` / `::1`).

## Tool Reference

| Tool | Access | Description |
| --- | --- | --- |
| `orca_health` | read | Connectivity, runtimeId, and declared capabilities |
| `orca_worktrees` | read | List worktrees; optional `repo` / `limit` filters |
| `orca_agents` | read | List agents; optional `worktreeId` / `state` filters |
| `orca_chat_history` | read | Structured session history; `direction` = tail/before/after, `cursor` = {epoch, sequence} |
| `orca_bots` | read | Bot roster; pass `botId` to read activity or chats |
| `orca_worktree_create` | write | Create a worktree; required `repo` |
| `orca_bot_session_start` | write | Start or reuse a bot session; required `botId` |
| `orca_chat_open` | write | Create a structured session; required `worktree` / `agent` |
| `orca_chat_send` | write | Send a message; required `sessionId` / `text` |
| `orca_chat_answer` | write | Answer an approval or question; required `kind` / `sessionId` / `itemId` / `expectedRevision` |

> **Note**: sessions reported by `orca_agents` with `kind: "terminal"` are not structured sessions. Calling `orca_chat_history` on them directly fails with `agent_session_identity_required`. First create a structured session with `orca_chat_open` in the target worktree, then use `orca_chat_send` / `orca_chat_history` with the returned `sessionId`.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `ORCA_MCP_HOST` | `127.0.0.1` | Bind address; a non-loopback host requires a token |
| `ORCA_MCP_PORT` | `8788` | HTTP port |
| `ORCA_MCP_TOKEN` | empty | Optional on loopback — leave empty for zero-config `npm start`; Bearer / `?token=` credential; **required** for non-loopback binds |
| `ORCA_USER_DATA_PATH` | empty | Override the Orca userDataPath; empty uses the platform default |
| `ORCA_MCP_REQUEST_TIMEOUT_MS` | `15000` | Per-RPC timeout in milliseconds |
| `ORCA_MCP_ALLOW_REMOTE_ORIGIN` | `false` | Allow cross-origin requests; only behind a trusted reverse proxy |
| `ORCA_MCP_AUDIT_BUFFER_SIZE` | `200` | In-memory redacted audit ring buffer size |
| `ORCA_MCP_AUDIT_LOG_PATH` | empty | Optional audit JSONL path; empty disables file output |
| `ORCA_MCP_TOOLS` | empty (all) | Comma-separated subset of the whitelisted tools |

## Security Model

1. **Whitelist, no passthrough** — ten explicit tools; no generic `orca_rpc_call`, and accounts / plugin / automation RPCs are unreachable.
2. **No credential leakage** — owner `authToken`, `_meta`, and `error.data` are stripped from results, and responses are pruned to declared fields.
3. **Network boundary** — loopback-only by default with Host/Origin 403 checks; a non-loopback bind is refused unless a token is configured.
4. **Redacted audit** — tool name, argument summary, elapsed time, and result status are recorded; tokens and message bodies are masked.

## Testing & Verification

```bash
npm test                                           # unit / integration / fake-runtime E2E, no real Orca needed
npm run test:e2e                                   # live Orca Desktop App E2E, read-only and residue-free
ORCA_E2E_LIVE_WRITE=1 npm run test:e2e             # includes a real write journey (creates one test chat)
npm run fake:serve -- --data-root /tmp/orca-dev    # standalone fake Orca Runtime for manual smoke tests
```

## Documentation

- [AGENTS.md](AGENTS.md) (Chinese) — AI agent navigation and modification constraints
- [docs/index.md](docs/index.md) (Chinese) — documentation overview
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (Chinese) — architecture and wire contract
- [docs/LAYERS.md](docs/LAYERS.md) (Chinese) — module layers
- [docs/HARNESS.md](docs/HARNESS.md) (Chinese) — verification pipeline
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) (Chinese) — troubleshooting
- [CHANGELOG.md](CHANGELOG.md) (Chinese) — release history

## License

[MIT](LICENSE)
