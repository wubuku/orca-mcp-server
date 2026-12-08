# orca-mcp-server — Agent Navigation

## 1. Project Overview
- **Type**: Zero-dependency Streamable HTTP MCP Server bridging external AI agents to Orca Runtime's local RPC
- **Tech stack**: Node.js `>= 22.18.0` (native TypeScript type stripping, ESM, zero external npm dependencies)
- **Status**: `v0.1.0` implemented and verified (unit/integration/E2E tests + live Orca Desktop App verified)

## 2. Documentation Index
- [README.md](README.md) — 面向用户的英文使用说明、客户端配置与快速开始
- [README.zh-CN.md](README.zh-CN.md) — 面向用户的中文使用说明、客户端配置与快速开始
- [docs/index.md](docs/index.md) — 文档总览与导航决策树
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 架构、Orca Wire 契约、`MutationEnvelope` 与安全边界
- [docs/LAYERS.md](docs/LAYERS.md) — 5 层模块划分与依赖矩阵
- [docs/HARNESS.md](docs/HARNESS.md) — 验证流水线（单元测试、集成测试、真实 Orca 端到端验收）
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — 常见问题与症状排查
- [CHANGELOG.md](CHANGELOG.md) — 版本发布记录
- [docs/archive/README.md](docs/archive/README.md) — 已归档的 v0.1 实施规划与 3/3 审查记录

## 3. Quick Commands

```bash
npm start                                          # 启动 HTTP MCP Server（默认 127.0.0.1:8788）
npm test                                           # 运行全部单元 / 集成 / Fake-Runtime E2E（无需真实 Orca）
npm run test:e2e                                   # 真实 Orca App 用户体验级 E2E 验收（只读无残留）
ORCA_E2E_LIVE_WRITE=1 npm run test:e2e             # 含真实写链路的 Live E2E（会新建一个测试 chat）
npm run fake:serve -- --data-root /tmp/orca-dev    # 独立启动 Fake Orca Runtime 供手工冒烟
```

## 4. Module Overview

| Module | Path | Responsibility |
|--------|------|----------------|
| Config | `src/config.ts` | 环境变量解析、工具白名单校验、非回环无 token 拒绝 |
| Metadata | `src/runtime-metadata.ts` | `userDataPath` 推导、`orca-runtime.json` 读取、`findTransport` 回退、`daemonSocketDirIsTrusted` |
| RPC Client | `src/orca-client.ts` | 本地 NDJSON 传输、1 MB 帧限、`_keepalive` 续期、超时 `requestSent` 与 `runtimeId` 重启处理 |
| Mutation Envelope | `src/mutation-envelope.ts` | 稳定 JSON 序列化、sha256 指纹、durable `clientOperationId`、`SendBody` 256 KB 限制 |
| Tools | `src/tools.ts` | 10 个白名单工具、能力映射注入、`SessionFenceCache`、参数校验、结果裁剪 |
| MCP Server | `src/mcp-server.ts` | JSON-RPC 2.0 分发（`initialize`/`ping`/`tools/list`/`tools/call`/通知/批量） |
| HTTP Transport | `src/http-transport.ts` | Streamable HTTP、Loopback 403、`/mcp` 与 `/health` Token 鉴权、2 MiB 413 保护 |
| Audit | `src/audit.ts` | 脱敏审计（环形缓冲 + 可选 JSONL，fail-closed） |
| Entry | `src/index.ts` | 启动、stderr 摘要、SIGINT/SIGTERM 优雅退出 |
| Test Harness | `test/fake-runtime-server.ts`, `test/e2e-live.ts`, `test/*.test.ts` | Fake Runtime、单元/集成/E2E 与真实 Orca 验收脚本 |

## 5. Agent Constraints
- **DO NOT** introduce external npm dependencies or spawn the `orca` CLI.
- **DO NOT** add generic RPC passthrough (e.g. `orca_rpc_call`) or expose `authToken` / `_meta` / `error.data` in MCP responses or logs.
- **DO NOT** expose `desktop`/`paired-device`-only RPCs (such as `bots.groups.send`) over the `local-cli` socket.
- **ALWAYS** keep `payloadFingerprint` host method strings exact (`agentSession.create`, `agentSession.send`, `agentSession.respondTo:approval`, `agentSession.respondTo:question`).
- **ALWAYS** run `npm test` after any code change, and sync affected docs (`README.md` / `docs/`) in the same commit.

## 6. Maintenance
- 遵循 `.agents/skills/project-docs/SKILL.md` 管理文档生命周期；根目录保持精简，历史规划归档到 `docs/archive/`。
