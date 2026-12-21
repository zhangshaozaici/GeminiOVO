# GeminiOVO 开发文档

## Forge 1.20.1 伙伴 Mod · MVP 已运行，底层重构方案已确认

从[伙伴开发导航](<forge/00. 顶层：伙伴开发导航.md>)开始。新版采用 Java 17 + Kotlin/JVM，目标是一个 JAR，在当前世界创建独立生存伙伴。

接手先运行[Forge 红绿灯检查](../forge-acceptance/README.md)。完整范围见[重构任务书](<forge/14. 执行：MVP 底层重构.md>)和[重构验收](<forge/21. 验收：重构对照与盲测.md>)。分工见[架构设计](<forge/10. 架构：全局架构汇总与导读.md>)，玩法用词见[项目词表](../GLOSSARY.md)。

## Node.js 与 Mineflayer · 当前可运行版本

下面的进程、免装 Mod、脚本和离线验证说明适用于现有 TypeScript 工程。旧版的测试结果不能证明 Forge 版已经可用。

| 想了解或排查什么 | 对应文档 |
| --- | --- |
| 一次请求经过哪些进程和模块，出问题从哪查 | [架构与排障入口](architecture.md) |
| 断线重连、丢回包、队列暂停和聊天打断规则 | [MCP 中断与恢复流程](mcp-contract.md) |
| 条件式队列、穿插与顺路任务、保护区和共同经历 | [伙伴玩法规划](companion-planning.md) · [词表](../GLOSSARY.md) |
| 为什么免装 Mod、什么时候该考虑原生寻路或换沙箱 | [设计边界](design-boundaries.md) |
| 不开游戏验证 Bridge、Daemon、工具清单和记忆读写 | [离线验证清单](../.cursor/skills/verify-gemini-ovo/features/README.md) · [运行与排障说明](../.cursor/skills/verify-gemini-ovo/SKILL.md) |
| 内置生存剧本和底层原语的参数说明 | [剧本索引](../plugin/skills/play-minecraft/references/playbooks-index.md) · [原语索引](../plugin/skills/play-minecraft/references/api-index.md) |

跑测试时把离线结果和真实 Minecraft Java 1.20.1 局域网实测分开记录。常用入口：[简体中文 README](../README.md) · [English README](../README_EN.md) · [贡献指南](../CONTRIBUTING.md) · [安全说明](../SECURITY.md)
