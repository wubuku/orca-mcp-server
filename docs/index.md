# 文档导航

> **Purpose**: `orca-mcp-server` 全部工程文档与归档记录的统一索引。  
> **Updated by**: 随文档结构变更同步更新。  
> **Update rule**: 新增、移动或归档文档时立即更新本表与 [`AGENTS.md`](../AGENTS.md)。

## 快速决策树

```mermaid
graph TD
    A["开始使用或修改 orca-mcp-server"] --> B{"你的目标？"}
    B -->|"接入 MCP 客户端 / 启动服务"| C["README.md"]
    B -->|"中文用户：使用说明 / 客户端配置"| J["README.zh-CN.md"]
    B -->|"AI Agent 首次进入仓库"| D["AGENTS.md"]
    B -->|"理解协议、指纹与安全边界"| E["docs/ARCHITECTURE.md"]
    B -->|"新增或重构模块"| F["docs/LAYERS.md"]
    B -->|"运行测试与真实 Orca 验收"| G["docs/HARNESS.md"]
    B -->|"排查报错或连接问题"| H["docs/TROUBLESHOOTING.md"]
    B -->|"查看历史设计与审查记录"| I["docs/archive/README.md"]
```

## 文档目录

| 文档 | 层级 | 说明 |
| --- | --- | --- |
| [`../README.md`](../README.md) | P0 | 面向用户的英文使用说明、客户端配置、10 个工具与环境变量 |
| [`../README.zh-CN.md`](../README.zh-CN.md) | P0 | 面向用户的中文使用说明、客户端配置、10 个工具与环境变量 |
| [`../AGENTS.md`](../AGENTS.md) | P0 | AI Agent 导航总入口、模块映射与修改约束 |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | P1 | 系统上下文、Orca Wire 契约、`MutationEnvelope` 与安全边界 |
| [`LAYERS.md`](LAYERS.md) | P1 | 5 层架构依赖模型与依赖矩阵 |
| [`HARNESS.md`](HARNESS.md) | P1 | 单元 / 集成 / Fake-E2E / Live-E2E 验证流水线 |
| [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) | P2 | 按症状组织的常见问题排查 |
| [`../CHANGELOG.md`](../CHANGELOG.md) | P1 | 版本变更记录 |
| [`archive/README.md`](archive/README.md) | Archive | 已归档的 v0.1 实施规划与 3/3 审查记录 |
