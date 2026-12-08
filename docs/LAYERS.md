# Layer Model

> **Purpose**: 定义 `orca-mcp-server` 的 5 层模块边界与依赖方向，防止循环依赖与安全边界退化。  
> **Updated by**: 新增模块或调整依赖时同步维护。  
> **Update rule**: 覆写保持与 `src/` 目录一致。

## Layer Definitions

| Layer | Name | Files | Responsibility |
| --- | --- | --- | --- |
| **L0** | Config & Tool Catalog | `src/config.ts` | 环境变量解析、回环主机判断、白名单工具名常量 |
| **L1** | Pure Domain & Audit | `src/mutation-envelope.ts`, `src/audit.ts` | 稳定 JSON 序列化、sha256 指纹、`SendBody` 构造、脱敏审计日志 |
| **L2** | Runtime Transport | `src/runtime-metadata.ts`, `src/orca-client.ts` | 元数据路径推导与读取、socket 目录校验、NDJSON 帧收发与重启检测 |
| **L3** | MCP Tools & Dispatch | `src/tools.ts`, `src/mcp-server.ts` | 10 工具参数校验、`SessionFenceCache`、结果裁剪、JSON-RPC 2.0 分发 |
| **L4** | HTTP & Entrypoint | `src/http-transport.ts`, `src/index.ts` | Streamable HTTP 路由、Loopback/Token 鉴权、进程启动与信号退出 |

## Dependency Matrix

- ✅ 仅允许自顶向下单向依赖（`L4 → L3 → L2 → L1 → L0`）
- ❌ 禁止反向依赖或跨层循环引用

| From \ To | L0 | L1 | L2 | L3 | L4 |
| --- | --- | --- | --- | --- | --- |
| **L0** (`config`) | — | ❌ | ❌ | ❌ | ❌ |
| **L1** (`mutation-envelope`, `audit`) | ❌ | — | ❌ | ❌ | ❌ |
| **L2** (`runtime-metadata`, `orca-client`) | ❌ | ❌ | — | ❌ | ❌ |
| **L3** (`tools`, `mcp-server`) | ✅ | ✅ | ✅ | — | ❌ |
| **L4** (`http-transport`, `index`) | ✅ | ✅ | ✅ | ✅ | — |
