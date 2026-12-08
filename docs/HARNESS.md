# Verification Pipeline (Harness)

> **Purpose**: 定义 `orca-mcp-server` 变更前后的标准验证流水线与验收通过标准。  
> **Updated by**: 测试脚本或验收矩阵变更时同步维护。  
> **Update rule**: 覆写保持与 `package.json` 一致。

## Standard Verification Commands

| 阶段 | 命令 | 依赖真实 Orca？ | 覆盖范围与通过标准 |
| --- | --- | --- | --- |
| 1. 单元 + 集成 + Fake-E2E | `npm test` | 否 | `node --test test/*.test.ts`：覆盖配置、4 类指纹与 256 KB 限、NDJSON/keepalive/1 MB/超时/重启/跨平台、10 工具/能力降级/fence/幂等/裁剪、HTTP 鉴权/路由/413/审计与 Fake-Runtime 全链路（0 失败） |
| 2. 真实 Orca 用户体验级验收（只读） | `npm run test:e2e` | 是（桌面 App 须运行） | `node test/e2e-live.ts`：启动临时独立子进程，仅经 HTTP `fetch` 校验鉴权/回环安全/MCP 握手与批量/10 工具发现/真实 Orca 健康、worktrees、agents、bots 读取与错误提示 UX，零残留退出 |
| 3. 真实 Orca 写链路验收（可选） | `ORCA_E2E_LIVE_WRITE=1 npm run test:e2e` | 是 | 在只读验收基础上，在目标 worktree 新建结构化 chat → 发送测试消息 → 同一 `clientOperationId` 幂等重放（验证 `replayed: true`）→ 回读 `orca_chat_history` |
| 4. 跨进程手工冒烟 | `npm run fake:serve -- --data-root /tmp/orca-dev` + `npm start` | 否 | 独立验证跨进程 metadata 发现与 `curl` 交互 |

## Pre-Change & Post-Change Checklist

- [ ] 变更遵守 [`LAYERS.md`](LAYERS.md) 单向依赖约束，未引入外部 npm 依赖
- [ ] `npm test` 全部通过（0 failed）
- [ ] 如本机运行了 Orca 桌面 App，运行 `npm run test:e2e` 全部通过
- [ ] 涉及工具清单、环境变量、Wire 契约或故障表现的改动，已同步更新 `README.md` 与对应 `docs/*.md`
