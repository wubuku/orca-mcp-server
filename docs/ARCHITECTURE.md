# Architecture Design

> **Purpose**: 记录 `orca-mcp-server` 的系统架构、Orca Runtime 本地 Wire 契约、`MutationEnvelope` 规则与安全边界。  
> **Updated by**: 随协议或模块结构演进同步维护。  
> **Update rule**: 覆写保持与当前源码一致。

## 1. System Context

Orca 的 CLI、桌面 App（Electron）、移动端与 Web 共享同一套 **Orca Runtime** 后端。`orca-mcp-server` 作为 Runtime 的外部 HTTP 前端，直接连接本地 socket/named-pipe RPC，不依赖也不 spawn `orca` CLI。

```mermaid
graph LR
    Client["MCP Client<br/>(Claude / Codex / Gemini)"] -->|"Streamable HTTP<br/>JSON-RPC 2.0 · Bearer / ?token="| HTTP["http-transport.ts<br/>+ mcp-server.ts"]
    HTTP --> Tools["tools.ts<br/>10 Whitelisted Tools<br/>+ SessionFenceCache"]
    Tools --> Env["mutation-envelope.ts<br/>Canonicalize + SHA256"]
    Tools --> RPC["orca-client.ts<br/>NDJSON · Keepalive · Restart"]
    RPC --> Meta["runtime-metadata.ts<br/>orca-runtime.json"]
    RPC -->|"Unix Socket /<br/>Named Pipe"| Orca["Orca Desktop App Runtime"]
    HTTP --> Audit["audit.ts<br/>Redacted Ring + JSONL"]
```

## 2. Orca Runtime Local Wire Contract

| 项 | 规则 | 实现位置 |
| --- | --- | --- |
| 元数据发现 | 每次 RPC 前实时读取 `<userDataPath>/orca-runtime.json`，不做进程内长期缓存；支持 `ORCA_USER_DATA_PATH` 覆盖 | `src/runtime-metadata.ts` |
| Transport 选择 | 优先 `transports[]` 中 `unix`/`named-pipe`，缺失时回退旧版单数 `transport` 字段；忽略 `websocket` | `src/runtime-metadata.ts` |
| Socket 目录校验 | 复刻 Orca CLI `daemonSocketDirIsTrusted()`：对 `/tmp/.orca-daemon-<uid>/` 重定位短目录强制检查属主与 `0700` 权限 | `src/runtime-metadata.ts` |
| NDJSON 帧格式 | 请求 `{id, authToken, method, params}\n`，写侧限制 `<= 1 MiB`（超限返回 `orca_request_too_large` 且 `requestSent: false`） | `src/orca-client.ts` |
| Keepalive 与响应校验 | 先处理 `{_keepalive: true}` 刷新超时计时器，再校验响应 envelope、`id` 匹配与 `_meta.runtimeId` | `src/orca-client.ts` |
| 调用者身份 | 本地 socket 认证获得 `OWNER_RPC_CALLER_SCOPE`，同时 `caller` 固定为 `local-cli`（非 `desktop`）。因此仅允许 `desktop`/`paired-device` 的方法（如 `bots.groups.send`）不纳入白名单 | `src/tools.ts` |
| Runtime 重启处理 | 响应 `_meta.runtimeId` 不一致或两次调用间 metadata 的 `runtimeId` 变化时，清空 `SessionFenceCache`；写请求返回 `orca_restarted` 且不重发，读请求自动重绑 | `src/orca-client.ts`, `src/http-transport.ts` |

## 3. MutationEnvelope & Fingerprint Rules

所有结构化会话写操作均通过 `src/mutation-envelope.ts` 构造 `MutationEnvelope`：

- `sessionId`：满足 `^[A-Za-z0-9_-]{8,128}$`（`orca_chat_open` 省略时自动生成 UUID）。
- `clientOperationId`：格式 `<13位毫秒时间戳>-<32位小写hex>`；调用方可显式传入以做幂等重放。
- `expectedRuntimeFence`：`create` 固定为 `null`；`send`/`answer` 优先用显式参数，其次读 `SessionFenceCache`，未命中自动调一次 `agentSession.history({sessionId, direction:'tail', limit:1})` 取 `page.fence`，仍缺失则拒绝写并返回 `orca_missing_fence`。
- `payloadFingerprint`：对 `{method, sessionId, fields}` 做字典序键排序并丢弃 `undefined` 后的 JSON 字符串求 sha256（64 位小写 hex）：

| RPC 方法 | Host Fingerprint `method` | v0 `fields` |
| --- | --- | --- |
| `agentSession.create` | `'agentSession.create'` | `{worktree, agent}`（其余可选字段为 `undefined` 被丢弃） |
| `agentSession.send` | `'agentSession.send'` | `{body}`（`SendBody` 的 `blocks` JSON 序列化 `<= 256 KB`） |
| `agentSession.respondToApproval` | `'agentSession.respondTo:approval'` | `{itemId, expectedRevision, optionId}` |
| `agentSession.respondToQuestion` | `'agentSession.respondTo:question'` | `{itemId, expectedRevision, optionId}` 或 `{itemId, expectedRevision, answers}` |

## 4. Security Boundaries

1. **工具白名单**：仅开放 10 个明确定义 schema 的工具；`ORCA_MCP_TOOLS` 可进一步收缩，含未知工具名启动即报错。
2. **结果裁剪**：`authToken`、`_meta`、`error.data` 及未声明内部字段不会进入 MCP 响应。
3. **HTTP 边界**：非回环 `ORCA_MCP_HOST` 无 `ORCA_MCP_TOKEN` 拒绝启动；所有路由均启用回环 `Host`/`Origin` 403 校验；Token 鉴权（`timingSafeEqual`）同时覆盖 `/mcp` 与 `/health`；请求体上限 `2 MiB`（超限返回 `413`）。
4. **审计脱敏**：`src/audit.ts` 仅记录工具名、非敏感参数键名、状态码、耗时与错误码，自动脱敏 `Bearer`/`token`/`authToken` 且 fail-closed。
