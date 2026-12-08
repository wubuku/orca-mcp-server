# Troubleshooting Guide

> **Purpose**: 按用户与 Agent 实际遇到的症状组织排查步骤与修复方式。  
> **Updated by**: 随真实联调与用户反馈持续补充。  
> **Update rule**: 按症状分组增量维护。

## 1. 启动与连通问题

### `orca_unavailable`: 找不到 `orca-runtime.json` 或连接被拒
- **症状**：调用 `orca_health` 返回 `orca_unavailable`，或 `GET /health` 返回 `503`。
- **排查**：确认本机 Orca 桌面 App 已打开，并检查默认元数据文件是否存在（macOS 为 `~/Library/Application Support/orca/orca-runtime.json`）。
- **解决**：打开 Orca 桌面 App；若使用自定义 profile，设置 `ORCA_USER_DATA_PATH=<profile目录>` 后重试（本服务每次调用都会重读元数据，无需重启）。

### 启动报错 `Refusing to listen on non-loopback host`
- **症状**：将 `ORCA_MCP_HOST` 设为非回环地址（如 `0.0.0.0`）时启动失败。
- **原因**：安全策略禁止在无鉴权下对外网监听。
- **解决**：保持 `ORCA_MCP_HOST=127.0.0.1`，或同时配置 `ORCA_MCP_TOKEN`。

### 启动报错 `Invalid ORCA_MCP_TOOLS: unknown tool`
- **症状**：配置 `ORCA_MCP_TOOLS` 后启动立即退出。
- **解决**：核对工具名是否全部属于 [`README.md`](../README.md) 列出的 10 个白名单工具（逗号分隔，无拼写错误）。

## 2. HTTP 鉴权与网络边界

### `/health` 或 `/mcp` 返回 `401 Unauthorized`
- **原因**：设置了 `ORCA_MCP_TOKEN` 时，`/mcp` 与 `/health` 均要求通过 `Authorization: Bearer <token>` 或 `?token=<token>` 提供一致凭据。
- **解决**：确认请求头或 query 参数中的 token 与服务端一致。

### 返回 `403 Forbidden`（Host / Origin）
- **原因**：回环服务器默认拒绝非回环 `Host` 或跨站 `Origin`（防止 DNS rebinding / 跨站调用）。
- **解决**：直接通过 `127.0.0.1` / `localhost` 访问；仅在可信反向代理后设置 `ORCA_MCP_ALLOW_REMOTE_ORIGIN=true`。

### 返回 `413` 或 `orca_request_too_large`
- **原因**：HTTP 请求体超过 `2 MiB`，或单条 NDJSON RPC 帧超过 `1 MiB`，或 `orca_chat_send` 文本序列化超过 `256 KB`。
- **解决**：缩短输入文本或分批发送。

## 3. 会话与写操作问题

### `orca_chat_history` 返回 `agent_session_identity_required`
- **症状**：拿 `orca_agents` 返回的 `orcaSessionId` 去查历史或发消息时报错 `agent_session_identity_required`。
- **原因**：该条目在 `orca_agents` 中为 `kind: "terminal"`（终端 PTY 窗格会话），不是 Orca 原生结构化 Chat 会话。
- **解决**：先用 `orca_chat_open` 在目标 `worktree` 下创建结构化会话（如 `agent: "claude"` 或 `"codex"`），再使用返回的 `sessionId` 调用 `orca_chat_send` 与 `orca_chat_history`。

### 写请求返回 `orca_restarted`
- **原因**：Orca 桌面 App 重启导致 `runtimeId` 变化，服务已自动清空旧 `fence` 缓存且未重发该写请求。
- **解决**：先读一次状态（或直接重试一次读/写调用，服务已重绑到新的 `runtimeId`）。

### 写请求返回 `orca_missing_fence`
- **原因**：缓存未命中且 `agentSession.history` 未返回 `page.fence`（常见于老版本 Orca 宿主）。
- **解决**：显式传入 `expectedRuntimeFence`，或升级 Orca 桌面 App。
