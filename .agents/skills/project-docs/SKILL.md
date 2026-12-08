---
name: project-docs
description: Create and maintain a systematic, AI-agent-friendly documentation system for orca-mcp-server. Triggers on "create documentation", "build documentation system", "文档体系建设", "创建文档", "完善文档", "set up docs", "document this project".
---

# Project Documentation System — `orca-mcp-server`

为 `orca-mcp-server` 维护一套 **AI Agent 优先、人类友好、与代码库实时同步** 的文档体系。

## Core Philosophy

1. **Repository is the single source of truth** — 所有架构、协议契约、安全边界与验收路径都沉淀在仓库内，不依赖外部 wiki 或会话记忆。
2. **Documents are for AI agents first** — 任何没有当前会话背景的 coding agent，读完 `AGENTS.md` 和对应 `docs/` 文档即可安全修改与验收。
3. **Navigation > Content** — 采用 **Hub → Guides → Reference** 三层渐进披露，避免把所有细节堆进单一巨型文档。
4. **Code change = Doc sync** — 变更工具清单、环境变量、Wire 契约或测试命令时，在同一提交内同步更新文档，及时清理过时/误导信息。

## Skill Package Self-Containment

- 本目录（`.agents/skills/project-docs/`）为完整可移植的 skill 包，所有参考模板与检查清单均通过相对路径引用，不依赖源仓库或本机外部路径。
- 创建新文档脚手架时阅读 `references/templates.md`。
- 审计或校验文档体系时阅读 `references/checklist.md`。

## Documentation System Structure（适配 `orca-mcp-server`）

```text
orca-mcp-server/
├── AGENTS.md                        # P0: AI Agent 导航入口（≤120 行）
├── README.md                        # P0: 面向用户的使用说明与着陆页（≤200 行）
├── CHANGELOG.md                     # P1: 版本变更记录
├── .env.example                     # 运行配置示例
├── docs/
│   ├── index.md                     # P1: 文档总览 + Mermaid 导航树
│   ├── ARCHITECTURE.md              # P1: 系统架构、Orca Wire 契约、MutationEnvelope 与安全边界
│   ├── LAYERS.md                    # P1: 5 层模块依赖模型与矩阵
│   ├── HARNESS.md                   # P1: 验证流水线（npm test / test:e2e / fake:serve）
│   ├── TROUBLESHOOTING.md           # P2: 按症状组织的故障排查手册
│   ├── drafts/                      # 活跃迭代中的设计草案（需要时创建）
│   └── archive/                     # 历史快照（只读）
│       ├── README.md                # 归档索引
│       ├── 2026-12-07_v0.1-implementation-plan.md
│       └── 2026-12-07_v0.1-plan-review.md
└── .agents/
    └── skills/
        └── project-docs/            # 本 skill 包
            ├── SKILL.md
            └── references/
                ├── templates.md
                └── checklist.md
```

## Root Directory Allowlist

仓库根目录仅允许存放以下 Markdown 文档，其余文档一律放入 `docs/`（或归档到 `docs/archive/`）：

| 文件 | 状态 | 说明 |
|------|------|------|
| `README.md` | 必需 | 面向用户的使用说明与快速开始（≤200 行） |
| `AGENTS.md` | 必需 | AI Agent 导航总入口（≤120 行） |
| `CHANGELOG.md` | 必需 | 版本发布记录 |
| `CONTRIBUTING.md` | 可选 | 贡献指南 |
| `LICENSE` | 可选 | 开源协议 |
| `package.json` / `tsconfig.json` / `.env.example` / `.gitignore` | 工程配置 | 非 Markdown 允许 |

## Lifecycle Management

| 类型 | 生命周期 | 位置 | 规则 |
|------|----------|------|------|
| **Live** | 随代码同步维护 | 根目录或 `docs/` | 必须与当前代码和实测行为 100% 一致 |
| **Draft** | 活跃评审/设计中 | `docs/drafts/<topic>-<type>.md` | 描述具体主题，禁用 `NOTES.md` / `TEMP.md` |
| **Historical** | 已落地且稳定 | `docs/archive/YYYY-MM-DD_<name>.md` | 只读，必须登记到 `docs/archive/README.md` 并清理旧路径引用 |

## Verification Before Closing Any Doc Update

1. 核对 `README.md`、`AGENTS.md`、`docs/` 中的工具数量（当前 10 个）、环境变量、脚本命令（`npm start` / `npm test` / `npm run test:e2e` / `npm run fake:serve`）与源码完全一致。
2. 检查仓库内所有相对 Markdown 链接有效，无死链、无已删除文件的残留引用。
3. 运行 `npm test`（以及真实 Orca 运行时的 `npm run test:e2e`）确认文档中的示例命令可真实跑通。
