# orca-mcp-server 实施规划

- **状态**：draft
- **索引**：由 [`README.md`](README.md) 指向本文件
- **方法**：遵循 `enterprise-superagent/docs/PLANNING-QUALITY.md`
- **依据版本**：`stablyai/orca` @ `b10f4b9bae1`（`package.json` `1.4.214`）；参考实现 `herdr-mcp-server` @ 本机 2026-12-06 工作副本
- **时长目标**：未设定，质量规范中的时长纪律不适用

---

## 1. 为什么改

### 1.1 问题与缺口

外部 Agent（Claude、Codex 等 MCP 客户端）目前无法直接驱动 Orca 中正在运行的 agent / worktree / bot。Orca 自身是 MCP **客户端**（把 MCP server 的工具喂给它启动的 agent），反方向的能力不存在：仓库内没有 `orca mcp serve` 或任何对外 MCP 端点（`src/cli/mcp/` 全是 `connect`/`exec`，`src/main/mcp-servers/` 是消费侧）。

### 1.2 用户价值

绝大多数用户使用 Orca **桌面 App**，而非 CLI。让外部 Agent 通过一个 MCP server 直接操作 App 中已有的 worktree、chat 和 bot，才能覆盖真实用户。

### 1.3 关键判断（已由源码验证）

Orca 的 CLI 与桌面 App 不是两套产品，而是**同一套 Runtime 的两个前端**：

- Runtime 后端：`src/main/runtime` 的 RPC Server、Session Graph、host store、daemon、agent sessions、bots。
- CLI：`src/cli` 只做命令 spec、参数解析、输出格式化，业务操作通过 `RuntimeClient` 发 RPC；必要时可反向拉起 App（`src/cli/runtime/launch.ts:72` 的 `launchOrcaApp()`）。
- 桌面 App：Electron 主进程宿主 Runtime + renderer 前端。
- 手机 / Web / 配对 Orca：同一 Runtime 的其它前端，走配对 WebSocket。

**因此本项目的 MCP server 是 Runtime 的另一个前端，直连后端 RPC，不 spawn CLI。**

### 1.4 成功定义

1. 本仓库内可独立运行一个 MCP server，通过 App 的本地 RPC 读取 worktree / agent / chat 状态并发起受控变更。
2. 全部关键行为可用**仓库内的 fake runtime server** 自动验收，不依赖真实 Orca App 或任何外部系统。
3. 默认拒绝任意 RPC 透传；owner token 不外泄。
4. 真实 Orca App 的联调作为**另立提案**，不构成本规划的验收前置。

---

## 2. 改什么

### 2.1 目标架构

```
MCP Client (Claude / Codex / ...)
   │ Streamable HTTP · JSON-RPC 2.0 · Bearer token · 127.0.0.1:8788/mcp
   ▼
orca-mcp-server  ← 本仓库产物；Runtime 的一个新前端
   │ NDJSON · 1 行 1 请求 · id 匹配 · Unix socket / Windows named pipe
   ▼
Orca Runtime  ← 外部系统；本规划不修改它
   │  status.get / worktree.list / agent.list / agentSession.* / bots.*
```

### 2.2 后端接入合同（source of truth：`stablyai/orca`）

| 项 | 结论 | 依据 |
|---|---|---|
| 元数据路径 | `<userDataPath>/orca-runtime.json`；macOS `~/Library/Application Support/orca`、Windows `%APPDATA%/orca`、Linux `$XDG_CONFIG_HOME/orca` 或 `~/.config/orca`；`ORCA_USER_DATA_PATH` 覆盖 | `src/cli/runtime/profile/metadata.ts:72-102` |
| 元数据结构 | `{runtimeId, pid, transports:[{kind:'unix'\|'named-pipe'\|'websocket',endpoint}], authToken: string\|null, startedAt}`；老版本 metadata 可能只有单数 `transport` 字段 | `src/shared/remote-runtime/bootstrap/runtime-bootstrap.ts:3-23,25-39` |
| transport 选择 | 必须按 `findTransport(metadata,'unix','named-pipe')` 语义：优先 `transports` 数组，缺失时回退单数 `transport`；忽略 `websocket`（配对通道，不在本规划范围） | `src/shared/remote-runtime/bootstrap/runtime-bootstrap.ts:26-39`、`src/cli/runtime/connection/transport.ts:51` |
| socket 命名 | Unix `o-<pid>-<suffix>.sock`（长路径重定位）；Windows `\\.\pipe\orca-<pid>-<suffix>` | `src/main/runtime/rpc/server/runtime-rpc-socket-metadata.ts:58-77` |
| 请求帧 | `{id,authToken,method,params}` + `\n`，逐行 NDJSON；≤1 MB（v0 不发送 orchestration / expectedRuntimeSource 字段） | `src/cli/runtime/connection/transport.ts:238-265`、`src/shared/remote-runtime/rpc/local-runtime-rpc-limits.ts:1` |
| 响应帧 | `{id,ok:true,result,_meta:{runtimeId}}` / `{id,ok:false,error,_meta?}` / `{_keepalive:true}`；keepalive 必须在 envelope 校验前处理 | `src/shared/remote-runtime/rpc/runtime-rpc-envelope.ts:8-80`、`src/cli/runtime/connection/transport.ts:173-196` |
| 鉴权 | `authToken === runtime.authToken` → `OWNER_RPC_CALLER_SCOPE`，本地客户端等同 App 自己 | `src/main/runtime/rpc/server/runtime-rpc-request-admission.ts:145-158` |
| 能力面 | 1217 个方法（本规划只用白名单子集） | `src/shared/rpc-contract/rpc-params-catalog.generated.ts:1155` |
| 重启 | `runtimeId` 变化即旧连接失效，须重读 metadata；每次调用前重读，不缓存 | `src/cli/runtime/connection/local-runtime-send.ts:38-120` |

### 2.3 变更合同（关键实施依赖）

`agentSession.create` / `agentSession.send` / 两个 respond 方法都不是普通 RPC：参数必须携带 `MutationEnvelope`。

| 字段 | 规则 | 依据 |
|---|---|---|
| `sessionId` | 会话 id（≤512 字符且通过 `isAgentSessionId`） | `src/shared/rpc-contract/structured-agent-session/structured-agent-session-mutation-envelope.ts:5-17`、`src/shared/rpc-contract/structured-agent-session/structured-agent-session-identifiers.ts:5-9` |
| `clientOperationId` | 客户端生成的 durable id，格式 `<13位毫秒时间戳>-<32位小写hex>` | `src/shared/agent-session/lifecycle/operations/structured-agent-session-mutation.ts:76-86` |
| `expectedRuntimeFence` | 正整数或 `null`；create 用 `null`（"必须尚不存在"） | `src/shared/agent-session/lifecycle/operations/structured-agent-session-create.ts:79` |
| `payloadFingerprint` | sha256 十六进制；对 `{method,sessionId,fields}` 做稳定序列化后哈希；字段排序、丢弃 `undefined` | `src/shared/agent-session/lifecycle/operations/structured-agent-session-mutation.ts:9-33` |

`agentSession.create` 的 `CreateParams` 是 `AttachParams | CreateIntentParams` 联合。**v0 只走 create-intent 分支**：必填 `worktree`（Identifier）与 `agent`（结构化 agent id 字符串），不实现需 `location` / `providerHandle` / `accountHome` 的 attach 分支。fingerprint 必须使用 `structuredAgentSessionCreateFingerprint` 的固定字段集合（`worktree, agent, resumeFrom, forkFrom, tabId, firstMessage, optionsMode, options`），v0 仅填 `worktree` 与 `agent`。依据：`src/shared/rpc-contract/structured-agent-session/structured-agent-session-core-params.ts:67-136`、`src/shared/agent-session/lifecycle/operations/structured-agent-session-create.ts:46-87`。

消息体：`{kind:'message', role:'user', blocks:[{type:'text',text:'...'}]}`；`blocks` 为 1–64 项，`blocks` 的 UTF-8 字节数 ≤256 KB。依据：`src/shared/rpc-contract/structured-agent-session/structured-agent-session-message-params.ts:9-11,38-80`。新 Runtime 对写入忽略 `expectedRuntimeFence`，旧 Runtime 仍检查（`src/shared/agent-session/lifecycle/operations/agent-session-mutation-envelope.ts:66`）。

### 2.4 工具白名单（本规划的全部对外能力）

| MCP 工具 | RPC 方法 | 读/写 | 阶段 |
|---|---|---|---|
| `orca_health` | `status.get` | 读 | A |
| `orca_worktrees` | `worktree.list`（`{repo?,limit?}`） | 读 | A |
| `orca_agents` | `agent.list`（`{worktreeId?,state?}`，`state` ∈ `working` / `blocked` / `waiting` / `done`） | 读 | A |
| `orca_chat_history` | `agentSession.history`（`{sessionId,direction:'tail'\|'before'\|'after',cursor?:{epoch,sequence},limit?}`；`before` / `after` 必填 `cursor`） | 读 | A |
| `orca_bots` | 无 `botId` → `bots.chats({})`；有 `botId` → `bots.activity({botId})`。`BotChats` 全字段可选，`BotActivityRead` **必填 `botId`**，不能传空对象 | 读 | A |
| `orca_worktree_create` | `worktree.create`（必填 `repo`，其余可选，无 envelope） | 写 | A |
| `orca_bot_send` | `bots.groups.send`（`{groupId,revision,threadId?,messageId:uuid,text}`，`text` 非空或附 `images`，无 envelope） | 写 | A |
| `orca_chat_open` | `agentSession.create`（create-intent 分支：必填 `worktree` + `agent`，含 envelope） | 写 | B |
| `orca_chat_send` | `agentSession.send`（含 envelope + 必填 `body`） | 写 | B |
| `orca_chat_answer` | `agentSession.respondToApproval`（`RespondParams`：envelope + `itemId` + `expectedRevision` + **必填** `optionId`）或 `agentSession.respondToQuestion`（`RespondToQuestionParams`：envelope + `itemId` + `expectedRevision` + **`optionId` / `answers` 二选一**） | 写 | B |

bot 组参数依据 `src/shared/bots/bot-group-command-schemas.ts:41-58`；`bots.chats` / `bots.activity` 参数依据 `src/shared/rpc-contract/bots-params.ts:24-26,96-103`；审批参数依据 `src/shared/rpc-contract/structured-agent-session/structured-agent-session-core-params.ts:182-191`；提问应答参数依据 `src/shared/rpc-contract/structured-agent-session/structured-agent-session-question-params.ts:39-54`。

`direction` 取值来自 `src/shared/agent-session/agent-session-wire.ts:57`。

**不提供 `orca_rpc_call(method, params)` 通用透传**：外部 Agent 可能被 prompt injection 影响，不能调用 `accounts.*`、`plugin.*`、`automation.*`。白名单即安全边界。

**能力映射（可执行规则）**：v0 的 10 个工具只使用基础方法参数，**不依赖任何可选 capability**——例如 `agentSession.create` 不发送 `firstMessage` / `tabPlacement`，因此不需要 `agentSession.create.message.v1` / `agentSession.create.tab-placement.v1`。`status.get` 的 capabilities 只用于 `orca_health` 的展示与未来扩展。任何新工具若要使用可选字段，必须先在本表登记“工具 → capability”映射，并在 `tools/list` 中按该映射隐藏；未登记不得实现。**v0 生产映射为空表；`tools.ts` 必须把该映射表作为可注入参数暴露，供 §5.2 能力降级验收注入测试映射。**

### 2.5 运行时状态机

| 状态 | 进入条件 | 可见反馈 | 恢复路径 | 可观测点 |
|---|---|---|---|---|
| `unconfigured` | 无 metadata 或无法解析 userDataPath | 工具返回 `orca_unavailable`  + 提示打开 App | 设置 `ORCA_USER_DATA_PATH` 后重试 | 单测：metadata 缺失用例 |
| `ready` | 成功读取 metadata 且建立 socket | `orca_health` 返回 runtimeId / capabilities | — | 单测：fake server 握手 |
| `stale` | `runtimeId` 变化或连接被拒 | 工具返回 `orca_restarted`，不重发写请求 | 重读 metadata 并重新绑定 | 单测：重启模拟 |
| `degraded` | 请求超时 / 响应非法 | 工具返回 `orca_timeout` / `orca_bad_response` | 调用方显式重试；写请求需带原 `clientOperationId` | 单测：超时/畸形帧 |

reset baseline：每次调用前重读 metadata，不做进程内长期缓存。

---

## 3. 不改什么

### 3.1 Non-goals（本规划明确不做）

- 不 spawn `orca` CLI，不解析 CLI 输出，不把 CLI 作为运行时依赖。
- 不修改 `stablyai/orca` 仓库任何代码、配置或数据。
- 不实现配对 WebSocket 远程通道（手机 / Web 用的 E2EE v2 协议）；另立提案。
- 不做真实 Orca App 的在线联调验收；另立提案。
- 不暴露 `accounts.*`、`plugin.*`、`automation.*`、`terminal.*` 工具。
- 不提供 Web UI；对外是 HTTP JSON API，无响应式 / 键盘 / 屏幕阅读器界面。

### 3.2 不变的稳定边界

- Orca Runtime 的 wire 协议与鉴权模型由 Orca 仓库拥有；本仓库只实现客户端，不要求对方改动。
- 配对链接 / owner token 的保密性不变；本仓库不得扩大其暴露面。
- 工具白名单以外的能力一律不可达。

---

## 4. 如何实现（文件级落点）

### 4.1 仓库结构

```
package.json                 零依赖；type: module；engines node >=22.18；scripts start/test/fake:serve
.gitignore                   node_modules, out/, *.log, .env
README.md                    概览 + 状态 + 指向 PLAN.md（索引）
PLAN.md                      本文件
docs/PLAN-REVIEW.md          检查记录（修复轮 + 连续三轮）
src/config.ts                环境变量解析与校验
src/runtime-metadata.ts      userDataPath 推导 + orca-runtime.json 读取 + transport 解析
src/orca-client.ts           NDJSON 连接、id 匹配、超时、runtimeId 重绑、错误分类
src/mutation-envelope.ts     stable canonicalize + sha256 + operationId + envelope 构造
src/tools.ts                 白名单、inputSchema、annotations、参数映射、结果裁剪
src/mcp-server.ts            JSON-RPC dispatch：initialize / tools/list / tools/call
src/http-transport.ts        Streamable HTTP、Bearer + Query token、Loopback Host/Origin 校验
src/audit.ts                 脱敏审计（环形缓冲 + 可选 JSONL）
src/index.ts                 启动、SIGINT/SIGTERM、stderr 摘要
test/fake-runtime-server.ts   测试专用 fake：写临时 metadata、监听 socket、响应白名单方法
test/helpers.ts              fixture 重置、请求构造、等待工具
test/*.test.ts               node --test 用例
```

### 4.2  Card 清单与依赖

| Card | 内容 | 依赖 | 本仓可验收证据 |
|---|---|---|---|
| C0 脚手架 | `package.json`、`.gitignore`、`README.md` 索引、配置解析、`test/config.test.ts` | — | `npm test` 可运行；`loadConfig()` 默认值与非法值用例 |
| C1 RPC 客户端 | `runtime-metadata.ts`、`orca-client.ts` | C0 | fake server：`status.get` 往返、id 匹配、超时、runtimeId 变化重绑 |
| C2 变更合同 | `mutation-envelope.ts` | C0 | 固定输入 → 固定 fingerprint（含 create-intent 固定字段集）；replay 同 id 不重复；`SendBody` 构造；fence 两来源（mutation 结果、history page）与缺失拒绝 |
| C3 工具层 | `tools.ts` | C1（阶段 B 部分还需 C2） | `tools/list` 只含白名单；`tools/call` 参数映射与结果裁剪；未知工具拒绝；`bots.activity` 缺 `botId`、answer 缺 `optionId`/`answers` 时输入校验拒绝；阶段 B 工具在 C2 完成后才注册 |
| C4 MCP/HTTP | `mcp-server.ts`、`http-transport.ts`、`audit.ts`、`index.ts` | C3 | `curl` 跑 initialize/list/call；错误 token / Host / Origin 被拒；审计脱敏 |
| C5 验收套件 | `fake-runtime-server.ts`、`helpers.ts`、`*.test.ts` | C1-C4 | `npm test` 全绿；`npm run fake:serve -- --data-root <dir>` 可启动并写 metadata |

阶段 A = C0-C1-C3-C4（只读工具 + 不依赖变更合同的简单写工具 `orca_worktree_create` / `orca_bot_send`）；阶段 B = C2 + 依赖 `MutationEnvelope` 的 agent session 写工具（`orca_chat_open` / `orca_chat_send` / `orca_chat_answer`）。阶段 B 依赖 C2 完成，但**不依赖真实 App**。

### 4.3 配置默认值（阻断性决策已定）

| 变量 | 默认 | 理由 / 可逆边界 |
|---|---|---|
| `ORCA_MCP_HOST` | `127.0.0.1` | 只监听回环；要外网需显式改，且同时要求 token |
| `ORCA_MCP_PORT` | `8788` | 避开 herdr-mcp-server 的 8787 |
| `ORCA_MCP_TOKEN` | `null` | 留空仅本机开发；非回环监听时若为空则启动失败 |
| `ORCA_USER_DATA_PATH` | 未设置则按平台默认 | 与 Orca 自身一致；多 profile 时由此选择目标 App |
| `ORCA_MCP_REQUEST_TIMEOUT_MS` | `15000` | 与 herdr 一致 |
| `ORCA_MCP_MAX_WAIT_MS` | `120000` | 有界等待上限 |
| `ORCA_MCP_ALLOW_REMOTE_ORIGIN` | `false` | 默认拒绝跨 Origin |
| `ORCA_MCP_AUDIT_BUFFER_SIZE` | `200` | 与 herdr 一致 |
| `ORCA_MCP_AUDIT_LOG_PATH` | `null` | 空则不落盘 |
| `ORCA_MCP_TOOLS` | 全部白名单 | 逗号分隔可缩小；写工具可单独关闭 |

MCP 协议版本支持 `2025-06-18`、`2025-03-26`、`2024-11-05`，默认 `2025-03-26`（与参考实现一致）。

HTTP 路由（路由形状与 `herdr-mcp-server` 一致）：`POST /mcp` 处理 JSON-RPC 请求；`GET /mcp` 返回 405；`DELETE /mcp` 返回 204；`GET /health` 返回本服务与 Runtime 连通摘要。Loopback Host/Origin 校验对所有路由生效；**token 校验也覆盖 `/health`**——这是比参考实现更严格的有意选择（herdr 的 `/health` 不校验 token），因此无 token 的 `/health` 返回 401。

### 4.4 关键实现约束

- NDJSON 帧 ≤1 MB；超限在写侧拒绝，错误码 `orca_request_too_large`。
- Unix socket 目录校验与 CLI 的 `daemonSocketDirIsTrusted()` 保持一致：**connect 前必须调用，拒绝时工具返回 `orca_unavailable`**。该函数仅对 `/tmp/.orca-daemon-<uid>/` 下的重定位短目录做属主与权限收紧；普通 userData 路径会直接通过。不得在文档中把它描述为对所有路径的强制权限校验，也不得据此声称可完全阻止 planted listener。依据：`src/main/daemon/endpoint/publication/daemon-socket-endpoint-path.ts:61-68`、`src/cli/runtime/connection/transport.ts:61-70`。
- Windows 走 named pipe；测试在可用平台验证，另一平台以 skip 明示，不得静默通过。
- `clientOperationId` 与 `payloadFingerprint` 一旦生成即随重试复用，保证 durable replay；超时后区分“未发出”与“可能已生效”，后者不自动重发。
- 结果裁剪：RPC 响应只回传工具声明的字段。`authToken`、`_meta`、`error.data` 及任何未声明的内部字段都不得进入 MCP 结果（`_meta.runtimeId` 也是内部字段，不对外暴露）；`orca_health` 需要 `runtimeId` 时只能从 metadata 读取后按白名单输出。
- 审计记录工具名、参数摘要、耗时、结果状态；token / 消息正文脱敏。

---

## 5. 如何验收

### 5.1 可执行命令

```bash
cd /Users/yangjiefeng/Documents/wubuku/orca-mcp-server
npm test                       # node --test test/*.test.ts，全部 green
# 冒烟：先在另一个终端启动 fake server（写出临时 userDataPath 的 orca-runtime.json）
npm run fake:serve -- --data-root /tmp/orca-mcp-fixture
export ORCA_USER_DATA_PATH=/tmp/orca-mcp-fixture ORCA_MCP_TOKEN=test-token
npm start                      # 连接上面的 fake server
curl -sf -X POST http://127.0.0.1:8788/mcp \
  -H 'Content-Type: application/json' -H 'Authorization: Bearer test-token' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
curl -sf -X POST http://127.0.0.1:8788/mcp \
  -H 'Content-Type: application/json' -H 'Authorization: Bearer test-token' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
curl -sf -X POST http://127.0.0.1:8788/mcp \
  -H 'Content-Type: application/json' -H 'Authorization: Bearer test-token' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"orca_health","arguments":{}}}'
```

`--data-root` 即 userDataPath：fake server 在该目录写 `orca-runtime.json`；`npm start` 必须用同一个 `ORCA_USER_DATA_PATH` 读取它。

### 5.2 必须覆盖的行为

| 类别 | 验收点 | 期望 |
|---|---|---|
| 连通 | metadata 存在 / 缺失；metadata 只有单数 `transport` 字段（老版本） | ready / `orca_unavailable`；老版本仍能连接成功 |
| 鉴权 | HTTP token 错误、缺失（含 `/health`）；Orca authToken 错误 | 401 / `unauthorized`，且不泄露 token |
| 网络边界 | 非回环 Host、跨 Origin、无 token 的非回环启动 | 403 / 启动失败 |
| MCP 握手 | `initialize` 版本协商、`tools/list`、`tools/call` | 支持三个版本；默认 `2025-03-26`；未知版本降级 |
| HTTP 路由 | `GET /mcp`、`DELETE /mcp`、`GET /health` | 405 / 204 / 200 且摘要不含 token |
| 协议 | id 错配、畸形 JSON、`_keepalive`、超 1 MB 帧 | 不串包；`orca_request_too_large`；不崩溃 |
| 重启 | 运行中替换 metadata 的 `runtimeId` | `orca_restarted`，不重发写请求，重绑后可用 |
| 超时 | fake server 不回应；另测连接建立前即超时 | `orca_timeout`；请求已写出时不带 `requestSent`（可能已生效，不自动重发），未写出时带 `requestSent:false` |
| 幂等 | 同一 `clientOperationId` 重放 `agentSession.send` | fingerprint 一致；fake server 记录仅一次生效 |
| 权限 | 调用未列入白名单的方法；`ORCA_MCP_TOOLS` 关闭写工具 | `tools/call` 拒绝；fake server 零调用 |
| 能力降级 | fake server 返回空 capabilities；再对 `tools.ts` 注入测试用映射 `{'orca_chat_open':['agentSession.create.message.v1']}`（v0 生产映射为空表，见 §2.4）并让 fake server 不声明该 capability | 空 capabilities 时 10 个工具仍全可用；注入映射后 `orca_chat_open` 不在 `tools/list`，其余 9 个仍在 |
| fence 来源 | fake server 在 `agentSession.history` 的 `page.fence` 返回正整数；另测不返回 `fence` | 外部创建的会话可写；缺 fence 时拒绝写并返回明确错误，fake server 零写调用 |
| 参数边界 | `bots.activity` 不传 `botId`；`orca_chat_answer` 不传 `optionId`/`answers`；消息体 >256 KB；NDJSON 帧 >1 MB | 输入校验拒绝；fake server 零调用 |
| 恢复 | 断开后重连 | 重读 metadata 后成功 |
| 可重复 | 每个测试用新建临时 userDataPath 的 fake server | 测试间零状态残留 |
| 跨平台 | Unix / named pipe 两种 transport | 当前平台实跑；另一平台 skip 且输出明示 |
| 错误信息 | 各类失败的 MCP error message | 可操作、无 stack、无 token |
| 审计 | 触发一次带 token 的调用 | 日志无 token 与消息正文 |

### 5.3 不依赖未实现系统

fake runtime server 在本仓库内实现 Orca wire 协议的最小子集，所有测试对它运行。真实 App 联调不参与 `npm test`。

---

## 6. 如何继续

### 6.1 阶段顺序与依赖

1. **C0 → C1**：先把元数据解析与 NDJSON 客户端跑通，再谈工具。
2. **C1 → C3（阶段 A）**：只读工具先上线，验证白名单与结果裁剪。
3. **C3 → C4**：套上 MCP/HTTP 与审计，完成 `curl` 冒烟。
4. **C2 → 阶段 B**：实现变更合同，再逐个开放写工具；每个写工具必须有幂等用例。
5. **C5** 贯穿各 Card，每完成一个 Card 即补齐对应测试。

### 6.2 风险与降级

| 风险 | 缓解 | 降级 |
|---|---|---|
| Orca RPC schema 随版本漂移 | 契约用例固定字段名；fake server 按本规划依据版本建模；`orca_health` 暴露 capabilities | 按 §2.4 已登记映射隐藏对应工具；v0 映射为空，退化为仅告警 |
| owner token 泄露 | metadata 0600、审计脱敏、结果裁剪、不提供透传 | 发现泄露即关闭 `ORCA_MCP_TOKEN` 之外的监听并重置 |
| 写请求重复生效 | durable `clientOperationId` + fingerprint replay；超时不自动重发 | 用户可用 `ORCA_MCP_TOOLS` 关闭写工具 |
| 跨平台 socket 差异 | 抽象 transport，Unix/named-pipe 双实现 | 非当前平台 skip 并在测试输出明示 |
| fake server 与真实 Runtime 分歧 | fake 只建模本规划引用的方法；真实联调另立提案 | 分歧时先修 fake 与契约，不猜真实行为 |

### 6.3 回滚/降级策略

- 配置层 `ORCA_MCP_TOOLS` 可逐工具关闭；整体停服只需停止进程，不写 Orca 状态。
- 本仓库不修改 Orca 数据与配置，回滚无外部副作用。
- 写工具全部通过 `ORCA_MCP_TOOLS` 开关控制；阶段 A 可在仅启用只读工具的配置下稳定可用。

### 6.4 已决事项（不再悬置）

| 议题 | 默认值 | 理由 | 重议触发 |
|---|---|---|---|
| 目标 App/profile 选择 | `ORCA_USER_DATA_PATH`，否则平台默认 | 与 Orca 自身一致 | 需要同时管理多个 profile 时 |
| `expectedRuntimeFence` | create 用 `null`；send/answer 用**同一会话最近一次 mutation 返回的 `fence`**（`AgentSessionMutationResult.fence`，`src/shared/agent-session/agent-session-wire.ts:337-342`）；对外部创建的会话，从 `agentSession.history` 结果的 `page.fence`（`src/shared/agent-session/agent-session-wire.ts:78-85`）取；`fence` 缺失（老宿主）时拒绝写并返回明确错误，不猜值 | `MutationEnvelope` 注释明确 null 仅用于 create；`AgentSessionStatusSummary` 不含 fence，但 history page / attach result / subscribe snapshot 都携带，不能笼统说"拿不到 fence" | 真实联调发现旧宿主拒绝，或拿到更可靠的 fence 来源 |
| 写工具是否进本规划 | 进，作为阶段 B，依赖 C2 | 核心价值在驱动 agent；有 fake server 可验收 | 契约用例无法通过时 |
| 真实 App 联调 | 另立提案，不阻塞本规划 | 外部系统不进本规划验收 | 用户明确要求联调 |

### 6.5 少量待确认问题（均不阻塞）

1. `orca_chat_answer` 的审批方法名在目标 Orca 版本上是否仍为 `agentSession.respondToApproval`（本规划按 `rpc-params-catalog.generated.ts` 当前快照建模）。
2. `bots.groups.send` 是否需要额外 owner 上下文；若 fake 契约无法覆盖，可用 `ORCA_MCP_TOOLS` 关闭该工具。

---

## 7. 关键源码索引

| 主题 | Orca 源码位置 |
|---|---|
| App 本地 RPC 元数据 | `src/cli/runtime/profile/metadata.ts` |
| 元数据契约 | `src/shared/remote-runtime/bootstrap/runtime-bootstrap.ts` |
| socket 路径 | `src/main/runtime/rpc/server/runtime-rpc-socket-metadata.ts` |
| NDJSON 客户端 | `src/cli/runtime/connection/transport.ts` |
| Owner 鉴权 | `src/main/runtime/rpc/server/runtime-rpc-request-admission.ts` |
| 方法目录 | `src/shared/rpc-contract/rpc-params-catalog.generated.ts` |
| 变更合同 | `src/shared/rpc-contract/structured-agent-session/structured-agent-session-mutation-envelope.ts`、`src/shared/agent-session/lifecycle/operations/structured-agent-session-mutation.ts`、`src/shared/agent-session/lifecycle/operations/structured-agent-session-create.ts` |
| create / send / answer 参数 | `src/shared/rpc-contract/structured-agent-session/structured-agent-session-core-params.ts`、`src/shared/rpc-contract/structured-agent-session/structured-agent-session-question-params.ts` |
| fence / 历史页 | `src/shared/agent-session/agent-session-wire.ts` |
| 消息体 | `src/shared/rpc-contract/structured-agent-session/structured-agent-session-message-params.ts` |
| bot 参数 | `src/shared/bots/bot-group-command-schemas.ts`、`src/shared/rpc-contract/bots-params.ts` |
| socket 目录校验 | `src/main/daemon/endpoint/publication/daemon-socket-endpoint-path.ts` |
| 重启处理参考 | `src/cli/runtime/connection/local-runtime-send.ts` |
