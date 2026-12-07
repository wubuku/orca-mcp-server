# orca-mcp-server

> **状态**：draft
> **唯一实施真源**：[`PLAN.md`](PLAN.md) — 本文件只做概览与索引。
> **检查记录**：[`docs/PLAN-REVIEW.md`](docs/PLAN-REVIEW.md)

## 概览

把外部 Agent（Claude / Codex / 任意 MCP 客户端）接到正在运行的 **Orca 桌面 App** 上。MCP Server 是 Orca Runtime 的**另一个前端**，直连后端 RPC，不 spawn `orca` CLI。

```
External Agent
   │ Streamable HTTP · JSON-RPC 2.0 · Bearer token
   ▼
orca-mcp-server
   │ NDJSON over Unix socket / Windows named pipe
   │ endpoint + authToken 来自 <userData>/orca-runtime.json
   ▼
Orca Runtime（后端）
```

## 为什么这样定位

Orca 的 CLI 和桌面 App 是同一套 Runtime 的两个前端：CLI 只做参数解析与输出格式化，业务操作通过 `RuntimeClient` 发 RPC；桌面 App 的 Electron 主进程宿主 Runtime，renderer 是它的一个前端。手机、Web、配对 Orca 也都是 Runtime 的前端。因此外部调用的正确接入点是 Runtime RPC，而不是 CLI。

绝大多数用户使用桌面 App 而非 CLI，所以这决定了本项目的用户覆盖面。

## 已定边界（详见 PLAN.md）

- 同机走本地 socket；配对 WebSocket 远程通道另立提案。
- 真实 Orca App 在线联调另立提案；本仓库用 fake runtime server 完成全部验收。
- 工具白名单制，不提供任意 RPC 透传；owner token 不外泄。
- 变更类工具依赖 `MutationEnvelope`（sha256 指纹 + durable operationId + fence），按阶段 B 实施。
- 零外部依赖，Node >= 22.18，沿用 `herdr-mcp-server` 的 Streamable HTTP 风格。

实施顺序、Card 依赖、文件落点、配置默认值、验收命令与风险降级全部以 `PLAN.md` 为准。
