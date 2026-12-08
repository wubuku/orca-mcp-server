# orca-mcp-server

零依赖的 Streamable HTTP MCP Server，直连本机 **Orca 桌面 App** 的 Runtime RPC，让 Claude / Codex 等外部 Agent 操作正在运行的 worktree、agent 与 bot（Node >= 22.18）。

## 特性

- **零依赖**：仅用 Node.js 内置模块与原生 TypeScript 类型剥离，无 npm 外部依赖，不 spawn `orca` CLI。
- **10 工具白名单与字段裁剪**：只暴露经过校验的 10 个工具，不提供任意 RPC 透传；响应仅回传声明字段，owner token 与内部字段不外泄。
- **Streamable HTTP + 安全边界**：`POST /mcp` 承载 JSON-RPC 2.0；默认只监听回环，Host/Origin 校验与 Bearer / `?token=` 鉴权覆盖 `/mcp` 与 `/health`。
- **幂等与自动 fence**：写工具携带 `MutationEnvelope`（sha256 指纹 + durable `clientOperationId`），自动从 history 读取 `fence`，超时不自动重发。
- **脱敏审计**：内存环形缓冲 + 可选 JSONL 落盘，token 与消息正文不写入日志。

## 快速开始

前置条件：Node.js >= 22.18；Orca 桌面 App 已启动（Server 自动读取本机 Orca 的 `orca-runtime.json`，多 profile 时用 `ORCA_USER_DATA_PATH` 指定）。

```bash
cd /Users/yangjiefeng/Documents/wubuku/orca-mcp-server
ORCA_MCP_TOKEN="<your-token>" npm start
```

另开终端验证健康检查：

```bash
curl -sS -H "Authorization: Bearer <your-token>" http://127.0.0.1:8788/health
# {"ok":true,"server":"orca-mcp-server","version":"0.1.0","orca":{"runtimeId":"...","capabilities":[...]}}
```

## MCP 客户端接入

Streamable HTTP 端点为 `http://127.0.0.1:8788/mcp`，用 `Authorization: Bearer <your-token>` 传入令牌：

```json
{
  "mcpServers": {
    "orca": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp",
      "headers": { "Authorization": "Bearer <your-token>" }
    }
  }
}
```

不支持自定义 Header 的客户端可改用查询参数：`http://127.0.0.1:8788/mcp?token=<your-token>`。

## 工具清单（10 个）

| 工具 | 读/写 | 说明 |
|---|---|---|
| `orca_health` | 读 | 连通性、runtimeId 与 capabilities |
| `orca_worktrees` | 读 | worktree 列表，可按 `repo` / `limit` 过滤 |
| `orca_agents` | 读 | agent 列表，可按 `worktreeId` / `state` 过滤 |
| `orca_chat_history` | 读 | 结构化会话历史；`direction` = tail/before/after，`cursor` = {epoch,sequence} |
| `orca_bots` | 读 | bot 列表；传 `botId` 查 activity 或 chats |
| `orca_worktree_create` | 写 | 新建 worktree，必填 `repo` |
| `orca_bot_session_start` | 写 | 启动/复用 bot 会话，必填 `botId` |
| `orca_chat_open` | 写 | 新建结构化会话，必填 `worktree` / `agent` |
| `orca_chat_send` | 写 | 向结构化会话发消息，必填 `sessionId` / `text` |
| `orca_chat_answer` | 写 | 应答审批/提问，必填 `kind` / `sessionId` / `itemId` / `expectedRevision` |

> **重要**：`orca_agents` 返回的 `kind: "terminal"` 会话不是结构化会话，直接对其调用 `orca_chat_history` 会报 `agent_session_identity_required`。请先用 `orca_chat_open` 在该 worktree 创建结构化会话，再用 `orca_chat_send` / `orca_chat_history` 操作返回的 `sessionId`。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ORCA_MCP_HOST` | `127.0.0.1` | 监听地址；非回环监听必须同时设置 token |
| `ORCA_MCP_PORT` | `8788` | HTTP 端口 |
| `ORCA_MCP_TOKEN` | 空 | Bearer / `?token=` 令牌；留空仅限本机开发 |
| `ORCA_USER_DATA_PATH` | 空 | 覆盖 Orca userDataPath，留空用平台默认 |
| `ORCA_MCP_REQUEST_TIMEOUT_MS` | `15000` | 单次 RPC 超时（毫秒） |
| `ORCA_MCP_ALLOW_REMOTE_ORIGIN` | `false` | 允许跨 Origin，仅在可信反向代理后启用 |
| `ORCA_MCP_AUDIT_BUFFER_SIZE` | `200` | 审计环形缓冲大小 |
| `ORCA_MCP_AUDIT_LOG_PATH` | 空 | 审计 JSONL 路径，留空不落盘 |
| `ORCA_MCP_TOOLS` | 空（全部） | 逗号分隔的工具白名单子集 |

## 测试与验收

```bash
npm test                                           # 单元 / 集成 / Fake-Runtime E2E，无需真实 Orca
npm run test:e2e                                   # 真实 Orca App 端到端验收（只读无残留）
ORCA_E2E_LIVE_WRITE=1 npm run test:e2e             # 含真实写链路（会新建一个测试 chat）
npm run fake:serve -- --data-root /tmp/orca-dev    # 独立启动 Fake Runtime 供手工冒烟
```

## 文档导航

- [AGENTS.md](AGENTS.md) — AI Agent 导航与修改约束
- [docs/index.md](docs/index.md) — 文档总览
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 架构与 Wire 契约
- [docs/LAYERS.md](docs/LAYERS.md) — 模块分层
- [docs/HARNESS.md](docs/HARNESS.md) — 验证流水线
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — 故障排查
- [CHANGELOG.md](CHANGELOG.md) — 版本记录
