# GeminiOVO 开发文档

GeminiOVO 是一个本地运行的 Minecraft Java 1.20.1 纯生存伙伴系统（当前版本 `v1.0.0`），面向 Antigravity、Claude Code、Codex、Cursor、Claude Desktop 等支持 MCP 的 AI 客户端。系统不接外部模型 SDK 或 API Key，不内置 TTS，也不要求游戏客户端或服务端安装模组。

## 文档目录

| 文档 | 说明 |
|---|---|
| [architecture.md](architecture.md) | 进程拓扑、六层目录分工、寻路与战斗机制、写确认事务、后台常驻与日志 |
| [mcp-contract.md](mcp-contract.md) | 9 个 MCP 工具、事件流、FIFO 排队、本地流水线、沙箱限额、21 个错误码与 13 个 `mc.*` 原语 |
| [design-boundaries.md](design-boundaries.md) | 功能边界、六层单向依赖、静态门禁、测试规范与研发/驾驶两份规则的隔离方式 |

## 按场景查找

- 安装、配置客户端和连服上手：看根目录的 [README.md](../README.md) 或 [README_EN.md](../README_EN.md)。
- 查安全边界与信任模型：看 [SECURITY.md](../SECURITY.md) 与 [design-boundaries.md](design-boundaries.md)。
- 改 `src/` 源码或排查导航、战斗、事务、后台连接问题：看 [architecture.md](architecture.md)。
- 查 MCP 工具参数、事件唤醒规则、错误码或 `mc.*` 原语：看 [mcp-contract.md](mcp-contract.md)。
- 查由 `src/contracts/` 自动生成的 API 与内置剧本签名：看 [api-index.md](../plugin/skills/play-minecraft/references/api-index.md) 和 [playbooks-index.md](../plugin/skills/play-minecraft/references/playbooks-index.md)。

## 仓库分区

| 目录 | 承载内容 |
|---|---|
| `src/`、`bin/`、`plugin/`、`scripts/` | TypeScript 六层源码（241 模块，零循环依赖）、统一 CLI（`setup` / `doctor` / `bridge` / `daemon`）、插件与 13 项静态检查脚本 |
| `test/`、`.github/workflows/ci.yml` | 22 组隔离单元测试（135 用例，全程使用临时目录）与 Windows / Ubuntu × Node 22 / 24 CI |
| `docs/` | 架构、协议契约与设计边界文档 |
