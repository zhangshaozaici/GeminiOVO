# 设计边界

GeminiOVO 面向 **Minecraft Java 1.20.1（Forge 47.4.10）** 生存玩法。模组在单游戏进程内托管持久化伙伴实体（`CompanionPlayer`），由内置 Kotlin `PlanEngine` 驱动有界多步行动计划，并通过仅绑定本机回环地址（`127.0.0.1`）的 Streamable HTTP MCP 端口（默认 `38472`）对接外部 AI 客户端。

- **外部推理与可选语音**：项目不内置 LLM SDK 或云端模型密钥，推理额度来自外部 MCP 客户端。可选的本地 AnifLive-TTS 仅作为纯客户端 HTTP 集成存在，不依赖 `net.minecraft.*`，缺省不硬编码本机路径或音色名，服务不可达时静默降级。
- **客户端兼容性**：`net.minecraft.client.*` 导入严格隔离在 `client/` 包内，保证专用服务端可加载；自定义网络通道发送前通过 `isRemotePresent` 检查对端，避免向未安装模组的原版局域网客户端发送自定义包。
- **持久化与安全**：主人绑定保存在 `<home>/binding.json`（默认 `~/.gemini-ovo-forge/binding.json`），与历史目录隔离。世界记忆、未决操作与停手锁可跨重启保存，但不会在重启后自动重放中断前的写入计划。
- **验证要求**：涉及寻路、物理、容器交互或网络时序的结论须以真服测试为准。日常离线与核心架构回归通过 `forge/` 下的 `reviewGate check` 核验，研发约定见 [AGENTS.md](../AGENTS.md)。
