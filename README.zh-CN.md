# orca-mcp-server

[English](README.md) | 简体中文

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen)
![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-success)
![MCP 2025-03-26](https://img.shields.io/badge/MCP-2025--03--26-blue)

零依赖的 Streamable HTTP MCP Server，让 Claude、Codex、Cursor 或任意 Streamable HTTP MCP 客户端直接驱动**本机正在运行的 Orca 桌面 App**。它直连本地 Runtime RPC，不 spawn `orca` CLI，也不引入任何外部 npm 依赖。

```
外部 MCP 客户端（Claude / Codex / Cursor / ...）
        │  Streamable HTTP · JSON-RPC 2.0
        ▼
orca-mcp-server
        │  NDJSON over Unix Socket / Windows Named Pipe
        ▼
Orca 桌面 App Runtime
```

## 亮点

- **零依赖、现代 Node** —— Node.js >= 22.18，使用原生 TypeScript 类型剥离与 ESM；无 npm 包、无 CLI 子进程。
- **直连桌面 Runtime** —— 从本机 Orca profile 读取 `orca-runtime.json`，与 App 宿主的是同一套 Runtime，屏幕上的 worktree、chat 与 agent 都是真实对象。
- **十工具白名单** —— 只暴露十个经过校验的工具；不提供任意 RPC 透传，响应按字段裁剪，凭据与内部字段绝不出服务。
- **持久化变更** —— `MutationEnvelope` 携带 sha256 指纹与 durable `clientOperationId` 实现幂等重放；fence 自动从会话历史解析，超时写入绝不盲目重试。
- **Streamable HTTP 与安全边界** —— 默认只监听回环，Host/Origin 403 校验，`/mcp` 与 `/health` 均支持 Bearer / `?token=` 鉴权。
- **脱敏审计** —— 内存环形缓冲 + 可选 JSONL 落盘；token 与消息正文不写入日志。

## 快速开始

前置条件：Node.js >= 22.18，且 Orca 桌面 App 已启动。Server 会自动发现本机 `orca-runtime.json`；设置 `ORCA_USER_DATA_PATH` 可指定其它 profile。

**`ORCA_MCP_TOKEN` 可以留空**：在本机回环地址（`127.0.0.1`）上直接 `npm start` 即可零配置启动，回环 Host / Origin 403 防护仍然生效。这特别适合对自定义 `Authorization` Header 支持不友好的 MCP 客户端。

```bash
git clone https://github.com/wubuku/orca-mcp-server.git
cd orca-mcp-server
npm start
```

如需强制令牌鉴权，可显式设置：

```bash
ORCA_MCP_TOKEN="<your-token>" npm start
```

另开终端验证健康检查（只有设置了 token 时才需要加 `-H "Authorization: Bearer <your-token>"`）：

```bash
curl -sS http://127.0.0.1:8788/health
# {"ok":true,"server":"orca-mcp-server","version":"0.1.0","orca":{"runtimeId":"...","capabilities":[...]}}
```

## MCP 客户端配置

Streamable HTTP 端点为 `http://127.0.0.1:8788/mcp`。默认回环监听且不设置 token 时，最简配置只需 `type` 与 `url`：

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

也可以可选地设置 `ORCA_MCP_TOKEN`，并通过 Bearer Header 传入：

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

不支持自定义 Header 的客户端可改用查询参数：`http://127.0.0.1:8788/mcp?token=<your-token>`。**仅在非回环监听**（`ORCA_MCP_HOST` 不是 `127.0.0.1` / `localhost` / `::1`）时强制要求设置 Token。

## 工具清单

| 工具 | 读/写 | 说明 |
| --- | --- | --- |
| `orca_health` | 读 | 连通性、runtimeId 与声明的 capabilities |
| `orca_worktrees` | 读 | worktree 列表；可选 `repo` / `limit` 过滤 |
| `orca_agents` | 读 | agent 列表；可选 `worktreeId` / `state` 过滤 |
| `orca_chat_history` | 读 | 结构化会话历史；`direction` = tail/before/after，`cursor` = {epoch, sequence} |
| `orca_bots` | 读 | bot 列表；传 `botId` 查 activity 或 chats |
| `orca_worktree_create` | 写 | 新建 worktree，必填 `repo` |
| `orca_bot_session_start` | 写 | 启动/复用 bot 会话，必填 `botId` |
| `orca_chat_open` | 写 | 新建结构化会话，必填 `worktree` / `agent` |
| `orca_chat_send` | 写 | 发送消息，必填 `sessionId` / `text` |
| `orca_chat_answer` | 写 | 应答审批/提问，必填 `kind` / `sessionId` / `itemId` / `expectedRevision` |

> **注意**：`orca_agents` 返回的 `kind: "terminal"` 会话不是结构化会话，直接对其调用 `orca_chat_history` 会报 `agent_session_identity_required`。请先用 `orca_chat_open` 在该 worktree 创建结构化会话，再用返回的 `sessionId` 调用 `orca_chat_send` / `orca_chat_history`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ORCA_MCP_HOST` | `127.0.0.1` | 监听地址；非回环监听必须同时设置 token |
| `ORCA_MCP_PORT` | `8788` | HTTP 端口 |
| `ORCA_MCP_TOKEN` | 空 | 回环监听时可留空，直接零配置 `npm start`；Bearer / `?token=` 令牌；**非回环监听时必填** |
| `ORCA_USER_DATA_PATH` | 空 | 覆盖 Orca userDataPath，留空用平台默认 |
| `ORCA_MCP_REQUEST_TIMEOUT_MS` | `15000` | 单次 RPC 超时（毫秒） |
| `ORCA_MCP_ALLOW_REMOTE_ORIGIN` | `false` | 允许跨 Origin，仅在可信反向代理后启用 |
| `ORCA_MCP_AUDIT_BUFFER_SIZE` | `200` | 审计环形缓冲大小 |
| `ORCA_MCP_AUDIT_LOG_PATH` | 空 | 审计 JSONL 路径，留空不落盘 |
| `ORCA_MCP_TOOLS` | 空（全部） | 逗号分隔的工具白名单子集 |

## 安全模型

1. **白名单、无透传** —— 仅十个明确工具；没有通用 `orca_rpc_call`，accounts / plugin / automation RPC 不可达。
2. **凭据不外泄** —— owner `authToken`、`_meta` 与 `error.data` 从结果中剔除，响应只回传声明字段。
3. **网络边界** —— 默认只监听回环并做 Host/Origin 403 校验；非回环监听未配置 token 时直接拒绝启动。
4. **脱敏审计** —— 记录工具名、参数摘要、耗时与结果状态；token 与消息正文被遮蔽。

## 测试与验收

```bash
npm test                                           # 单元 / 集成 / Fake-Runtime E2E，无需真实 Orca
npm run test:e2e                                   # 真实 Orca 桌面 App 端到端验收（只读无残留）
ORCA_E2E_LIVE_WRITE=1 npm run test:e2e             # 含真实写链路（会新建一个测试 chat）
npm run fake:serve -- --data-root /tmp/orca-dev    # 独立启动 Fake Runtime 供手工冒烟
```

## 文档导航

- [AGENTS.md](AGENTS.md) —— AI Agent 导航与修改约束
- [docs/index.md](docs/index.md) —— 文档总览
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) —— 架构与 Wire 契约
- [docs/LAYERS.md](docs/LAYERS.md) —— 模块分层
- [docs/HARNESS.md](docs/HARNESS.md) —— 验证流水线
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) —— 故障排查
- [CHANGELOG.md](CHANGELOG.md) —— 版本记录

## 许可证

[MIT](LICENSE)
