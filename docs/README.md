# 00. 顶层：GeminiOVO 开发文档

> 文档定位：从这里找研发约定、验证方法和历次实测结果。
> 使用方式：复跑离线检查，直接看[验证清单](../.cursor/skills/verify-gemini-ovo/features/README.md)。查上一次跑出了什么，读[验证记录](<90. 复盘：MCP 离线验证.md>)。

## 阅读协议

先看架构和设计边界，再按改动查协议或剧本。验证时从客户端发起请求，核对回执和实际状态后再写复盘。离线结果和局域网实测分开记录。

| 要做的事 | 从这里开始 |
| --- | --- |
| 找到改动所属的进程和模块 | [架构](architecture.md) |
| 处理断线、队列暂停或回执丢失 | [MCP 恢复流程](mcp-contract.md) |
| 验证 Bridge 和 Daemon 能否配合工作 | [运行 `npm run verify:mcp`，查看证据和排障步骤](../.cursor/skills/verify-gemini-ovo/SKILL.md) |
| 评估新功能、原生寻路或沙箱方案 | [设计边界](design-boundaries.md) |
| 查内置剧本和自定义脚本参数 | [剧本](../plugin/skills/play-minecraft/references/playbooks-index.md) · [原语](../plugin/skills/play-minecraft/references/api-index.md) |

[安装](../README.md) · [English](../README_EN.md) · [贡献](../CONTRIBUTING.md) · [安全问题](../SECURITY.md)
