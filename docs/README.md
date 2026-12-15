# GeminiOVO 开发文档

这里放着项目的模块说明、契约规范和离线验证入口。看代码之前，可以先翻一遍架构和设计边界，改动涉及连接恢复、队列暂停或内置剧本时，再按下面的表找对应文档。

| 想了解或排查什么 | 对应文档 |
| --- | --- |
| 一次请求经过哪些进程和模块，出问题从哪查 | [架构与排障入口](architecture.md) |
| 断线重连、丢回包、队列暂停和聊天打断规则 | [MCP 中断与恢复流程](mcp-contract.md) |
| 条件式队列、穿插与顺路任务、保护区和共同经历 | [伙伴玩法规划](companion-planning.md) · [词表](../GLOSSARY.md) |
| 为什么免装 Mod、什么时候该考虑原生寻路或换沙箱 | [设计边界](design-boundaries.md) |
| 不开游戏验证 Bridge、Daemon、工具清单和记忆读写 | [离线验证清单](../.cursor/skills/verify-gemini-ovo/features/README.md) · [运行与排障说明](../.cursor/skills/verify-gemini-ovo/SKILL.md) |
| 内置生存剧本和底层原语的参数说明 | [剧本索引](../plugin/skills/play-minecraft/references/playbooks-index.md) · [原语索引](../plugin/skills/play-minecraft/references/api-index.md) |

跑测试时把离线结果和真实 Minecraft Java 1.20.1 局域网实测分开记录。常用入口：[简体中文 README](../README.md) · [English README](../README_EN.md) · [贡献指南](../CONTRIBUTING.md) · [安全说明](../SECURITY.md)
