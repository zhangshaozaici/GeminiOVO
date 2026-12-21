# 设计边界

GeminiOVO 面向 **Minecraft Java 1.20.1（Forge 47.4.10）** 生存玩法。模组在单游戏进程内托管持久化伙伴实体（`CompanionPlayer`），由内置 Kotlin `PlanEngine` 驱动有界多步行动计划，并通过仅绑定本机回环地址（`127.0.0.1`）的 Streamable HTTP MCP 端口（默认 `38472`）对接外部 AI 客户端。

- **外部推理与可选语音**：项目不内置 LLM SDK 或云端模型密钥，推理额度来自外部 MCP 客户端。可选的本地 AnifLive-TTS 仅作为纯客户端 HTTP 集成存在，不依赖 `net.minecraft.*`，缺省不硬编码本机路径或音色名，服务不可达时静默降级。
- **同进程同步核验**：世界、容器和实体交互直接调用原版/Forge API（`destroyBlock`、`useItemOn`、`containerMenu.clicked`、`drop`、`attack`、`interactOn`），在当刻通过执行前后状态对比同步核验，不拦截或伪造客户端网络包。
- **通用模组与寻路能力**：`CraftingAndSmelting` 与 `MenuTransfers` 按槽位结构兼容模组工作台、两阶段延迟结果（如 FastWorkbench）及无燃料槽熔炉（`fuelSlot = -1`）。寻路支持在 `allow_place` 与 `place_budget` 授权且目标可修改时执行 `PLACE_BLOCK` 搭桥与垫高。
- **客户端兼容性**：`net.minecraft.client.*` 导入严格隔离在 `client/` 包内，保证专用服务端可加载；自定义网络通道发送前通过 `isRemotePresent` 检查对端，避免向未安装模组的原版局域网客户端发送自定义包。
- **持久化与安全**：主人绑定保存在 `<home>/binding.json`（默认 `~/.gemini-ovo-forge/binding.json`），与历史目录隔离。`CompanionStore` 使用 schema v5 持久化世界记忆、保护区域与停手待办，静默忽略已移除的旧键；重启后清除陈旧停手锁，不会自动重放中断前的写入计划。
- **验证要求**：离线核心契约与架构不变量通过 `forge/` 下的 `reviewGate check` 核验；涉及寻路物理、容器交互或模组兼容的行为变更须结合真服验证。研发约定见 [AGENTS.md](../AGENTS.md)。
