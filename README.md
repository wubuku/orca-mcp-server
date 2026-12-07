# orca-mcp-server

> **状态**：draft — 设计已升级为可实施规划，见 [`PLAN.md`](PLAN.md)。
> **索引**：本文件是概览；实施顺序、合同、文件落点与验收全部在 `PLAN.md`。
> 依据：`stablyai/orca` 源码 @ `b10f4b9bae1`（`package.json` 版本 `1.4.214`）。

## 0. 一句话结论

**本项目的 MCP Server 是 Orca Runtime 的又一个客户端（前端），直接接后端 RPC；不 spawn `orca` CLI。**

```
External Agent (Claude / Codex / 任意 MCP 客户端)
        │  Streamable HTTP · JSON-RPC 2.0 · Bearer token
        ▼
orca-mcp-server   ← 一个新的 Orca 客户端
        │  NDJSON over Unix socket / Windows named pipe
        │  endpoint + authToken 来自 <userData>/orca-runtime.json
        ▼
Orca Runtime  ← 后端，唯一的“一套”
        │  worktrees / agent sessions / terminals / bots / browser / automations
```

---

## 1. 架构定位：为什么“接后端”才是关键

Orca 的 CLI 和桌面 App 不是两套产品，而是**同一套 Runtime 的两个前端**：

- **Runtime（后端）**：`src/main/runtime` 下的 RPC Server、Session Graph、host store、daemon、terminal host、agent sessions、bots、browser 等。桌面 App 打开时跑在 Electron 主进程里；`orca serve` / `orcad` 是它的无窗口形态。
- **前端们**：CLI（`src/cli`）、Electron renderer（`src/renderer`）、手机（`mobile/`）、Web（`src/renderer/src/web`）、配对的其他 Orca。它们都把领域操作发成 Runtime RPC；共享 `src/shared` 的契约、capability 字符串和 RPC envelope。
- **CLI 的特殊性**：它只是命令 spec + 参数解析 + 输出格式化 + 一个 `RuntimeClient`；必要时还能反过来拉起 App（`src/cli/runtime/launch.ts:72` 的 `launchOrcaApp()`）。它不实现业务逻辑。

因此：

| 方案 | 本质 | 评价 |
|---|---|---|
| spawn `orca` CLI | 多一个前端转发一层 | 用户装 App 居多；多一层进程、版本与参数兼容问题 |
| 直连本地 socket | 自己做一个前端 | **首选**：覆盖所有 App 用户，与 App/CLI 平级，能力完全一致 |
| 配对 WebSocket | 自己做一个远程前端 | 跨机器场景的扩展，复用手机/Web 已验证的协议 |

MCP Server 应当被视作**第七个前端**：实现 Runtime RPC 客户端，工具调用直接映射为 RPC 方法。

---

## 2. 已验证的后端接入点（源码证据）

以下均来自源码，非推测。

### 2.1 找到 Runtime 在听哪里

`src/cli/runtime/profile/metadata.ts:66-92`、`src/shared/remote-runtime/bootstrap/runtime-bootstrap.ts:31-39`

| 平台 | 默认 `userDataPath` |
|---|---|
| macOS | `~/Library/Application Support/orca` |
| Windows | `%APPDATA%/orca` |
| Linux | `$XDG_CONFIG_HOME/orca` 或 `~/.config/orca` |

`ORCA_USER_DATA_PATH` 可覆盖（dev profile、worktree profile 靠它区分）。

元数据文件：`<userDataPath>/orca-runtime.json`

```ts
type RuntimeMetadata = {
  runtimeId: string
  pid: number
  transports: [{ kind: 'unix' | 'named-pipe', endpoint: string }, ...]
  authToken: string | null
  startedAt: number
}
```

Socket 命名（`src/main/runtime/rpc/server/runtime-rpc-socket-metadata.ts:52-78`）：
- Unix：`o-<pid>-<runtimeId 前 4 位>.sock`（长路径会重定位到短目录）
- Windows：`\\.\pipe\orca-<pid>-<suffix>`

### 2.2 线上协议：NDJSON 一问一答

`src/cli/runtime/connection/transport.ts:35-290`

连接后逐行写：

```json
{"id":"<uuid>","authToken":"<metadata 里的>","method":"status.get","params":{}}
```

逐行读到匹配的 `id` 为止：

```ts
{ id, ok: true, result, _meta: { runtimeId } }
| { id, ok: false, error: { code, message, data? } }
| { _keepalive: true }
```

约束：
- 单帧 ≤ 1 MB（`MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES`）
- 32 连接上限、Unix socket `0600`、30s 空闲超时（长轮询有 keepalive）
- Unix socket 目录须通过 `daemonSocketDirIsTrusted()` 检查，防止 planted listener 骗走 token（`transport.ts:61-68`）

### 2.3 鉴权：本地客户端 = Owner

`src/main/runtime/rpc/server/runtime-rpc-request-admission.ts:19-25, 140-155`

```ts
if (request.authToken === this.authToken) {
  return { request, callerScope: OWNER_RPC_CALLER_SCOPE }
}
```

本地 socket 调用者被标为 `LOCAL_CLI_RPC_CALLER` + `OWNER_RPC_CALLER_SCOPE`，与 App 自己的操作等价。MCP Server 拿到该 token 即拥有 owner 级控制权——这是能力来源，也是最大的安全责任。

### 2.4 能力面与生命周期

- `src/shared/rpc-contract/rpc-params-catalog.generated.ts`：1217 个方法，覆盖 `status.*`、`worktree.*`、`agentSession.*`、`bots.*`、`terminal.*`、`browser.*`、`automation.*`。
- 手机的 allowlist（`runtime-rpc-mobile-method-routing.ts`）不适用于本地 socket 客户端。
- App 重启会换 `runtimeId` / socket / authToken；客户端须重读 metadata 并比对 `runtimeId` 后再重试（参照 `src/cli/runtime/connection/local-runtime-send.ts:37-120`）。

---

## 3. 连接策略

### 3.1 同机（v0，主路径）

每次调用前重读 `orca-runtime.json` → 取 transport + authToken → 连接 → 发 NDJSON → 匹配响应。App 没开时给出明确提示（“先打开 Orca App”），不自动拉起，避免意外改用户桌面状态。

### 3.2 跨机（v1，扩展）

走 `orca serve` 的配对 WebSocket：手机/Web 已证明可行（`src/renderer/src/web/pairing/web-pairing.ts:14-23`、`src/cli/runtime/connection/websocket-transport.ts`）。配对链接＝密码，需 owner 一次性配置；协议含 E2EE v2 握手、sealed frames、capability 协商。

### 3.3 不做的事

不 spawn CLI、不解析 CLI 输出、不依赖 CLI 版本；不把 `orca` 二进制作为运行时依赖。

---

## 4. MCP Server 设计

### 4.1 工程形态（沿用 `herdr-mcp-server` 风格）

- 零外部依赖，Node >= 22.18 原生 TS type stripping，`npm start` 直接跑 `.ts`
- Streamable HTTP，默认 `127.0.0.1:8788/mcp`（避免与 herdr 的 8787 冲突）
- Bearer token + Origin/Loopback 防护；token 留空仅用于本机开发

```
src/
  index.ts          入口：HTTP 路由与启动
  config.ts         环境变量：token、userDataPath、超时、工具开关
  mcp-server.ts     JSON-RPC dispatch：initialize / tools/list / tools/call
  orca-client.ts    metadata 读取 + NDJSON RPC + runtimeId 变更重连
  rpc-methods.ts    方法白名单、参数映射、结果裁剪
  tools.ts          工具注册表（annotations）
  audit.ts          脱敏审计（环形缓冲 + 可选 JSONL）
```

### 4.2 v0 工具集（候选，参数在 Phase 0 用真实 App 校准）

| MCP 工具 | Runtime RPC | 读/写 | 用途 |
|---|---|---|---|
| `orca_health` | `status.get` | 读 | App 是否在线、版本、capability |
| `orca_worktrees` | `worktree.list` | 读 | 列出 worktree / workspace |
| `orca_worktree_create` | `worktree.create` | 写 | 开一个隔离 worktree |
| `orca_agents` | `agent.list` | 读 | 列出 agent 会话 |
| `orca_chat_open` | `agentSession.create` | 写 | 在 App 里开一个 chat |
| `orca_chat_send` | `agentSession.send` | 写 | 给 chat 发消息 |
| `orca_chat_history` | `agentSession.history` | 读 | 读取对话与产物 |
| `orca_chat_wait` | 轮询 `history` / status | 读 | 等待 agent 完成（有界） |
| `orca_chat_answer` | `agentSession.respondToQuestion` / `respondToApproval` | 写 | 回答问题 / 批准 |
| `orca_chat_close` | `agentSession.close` | 写 | 结束会话 |
| `orca_bots` | `bots.chats` / `bots.activity` | 读 | 查看 bot 会话 |
| `orca_bot_send` | `bots.groups.send` | 写 | 给 bot 发消息 |

所有只读工具标 `readOnlyHint=true`，写操作标 `false`，`destructiveHint` 按实际设置；避免 Gemini 等客户端反复弹审批。

**不提供 `orca_rpc_call(method, params)` 通用透传**：外部 Agent 可能被 prompt injection 影响，不应能调用 `accounts.*`、`plugin.*`、`automation.*` 等敏感方法。白名单即安全边界。

### 4.3 长任务

`agentSession.send` 是异步的；`orca_chat_wait` 用有界轮询（参考 herdr 的 `agent_wait`），不长期占用 Runtime 的 long-poll 名额。MCP 会话 → Orca chat id 的映射保存在进程内，有界、可清理。

---

## 5. 安全模型

- **owner token 视为 root 凭据**：仅从 `0600` metadata 读取；绝不写日志、绝不作为 MCP 工具返回值、绝不返回给客户端。
- **HTTP 边界**：Loopback + Bearer token + Origin 校验，与 herdr-mcp-server 一致。
- **工具白名单**：v0 只暴露上表方法，按需逐步放开。
- **审计**：记录工具名、参数摘要、耗时、结果状态；token、消息正文等敏感字段脱敏；环形缓冲 + 可选 JSONL。
- **破坏性操作**：`worktree.create`、bot 发送等可配置为需二次确认。
- **socket 目录校验**：沿用 `daemonSocketDirIsTrusted()` 的同等检查，拒绝不可信目录。

---

## 6. 可靠性

- App 未运行 / metadata 缺失 → 明确错误与恢复指引，不静默重试。
- App 重启 → 重读 metadata，`runtimeId` 变化则废弃旧连接并按新 endpoint 重发。
- 每次请求带 UUID id 与超时；超时后区分“未发出”与“可能已生效”，后者不自动重发。
- capability / 版本探测：启动与 `orca_health` 时读取 `status.get` 的 capabilities，对老版本 Runtime 降级或隐藏工具。

---

## 7. 路线图

- **Phase 0 — 协议探针**：连本机 App，验证 `status.get`、`worktree.list`、`agentSession.create/send/history` 的真实参数与返回形状；固定白名单签名。
- **Phase 1 — Orca RPC Client**：metadata 读取、socket 连接、NDJSON、错误分类、重启重连、单测（mock socket）。
- **Phase 2 — MCP Server**：Streamable HTTP、鉴权、tools/list/call、审计、白名单。
- **Phase 3 — 真实 App 联调**：在 App 中开 chat、发消息、等待完成、回答审批；跑通一条真实 Agent 任务。
- **Phase 4 — 远程客户端**：配对 WebSocket 通道，支持跨机器调用。

---

## 8. 待确认问题

1. `agentSession.create` 由外部 owner 客户端调用时，是否需要 App 前端参与（如 tab 绑定）？
2. 多 profile（`orca-dev` / worktree profile）如何通过 `ORCA_USER_DATA_PATH` 或配置项选择目标 App？
3. bot 相关工具是否纳入 v0，还是等 Phase 3 后再定？
4. 是否需要把 MCP 会话身份注入 Orca（如 `agentSession.toolCaller`），以便 App 内显示“外部 Agent”来源？

---

## 9. 关键源码索引

| 主题 | 文件 |
|---|---|
| metadata 读取与默认路径 | `src/cli/runtime/profile/metadata.ts` |
| metadata 类型 | `src/shared/remote-runtime/bootstrap/runtime-bootstrap.ts` |
| socket 路径推导 | `src/main/runtime/rpc/server/runtime-rpc-socket-metadata.ts` |
| NDJSON 请求/响应 | `src/cli/runtime/connection/transport.ts` |
| 本地鉴权与 owner scope | `src/main/runtime/rpc/server/runtime-rpc-request-admission.ts` |
| RPC 方法目录 | `src/shared/rpc-contract/rpc-params-catalog.generated.ts` |
| 重启与 runtimeId pin | `src/cli/runtime/connection/local-runtime-send.ts` |
| 配对远程客户端参考 | `src/renderer/src/web/pairing/web-pairing.ts`、`src/cli/runtime/connection/websocket-transport.ts` |
