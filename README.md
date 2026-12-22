<div align="center">

# GeminiOVO

[English](README_EN.md) · [**简体中文**](README.md)

![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Forge](https://img.shields.io/badge/Forge-47.4.10-E27D44?style=flat-square)
![Java](https://img.shields.io/badge/Java-17-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

GeminiOVO 是面向 **Minecraft Java 1.20.1（Forge 47.4.10）** 的进程内生存伙伴模组。伙伴以持久化 `ServerPlayer` 形态留在存档中，由内置 Kotlin `PlanEngine` 执行有界多步计划，并通过本机回环 Streamable HTTP MCP 接口（默认 `http://127.0.0.1:38472/mcp`）接入支持 MCP 的 AI 客户端。

[通用交互架构](<docs/00. 顶层：伙伴通用交互.md>) · [按需获取与增量处理](<docs/16. 感知：按需获取与增量处理.md>)

## 环境与构建

Forge 构建与检查使用 JDK 17。离线检查不能证明实际游戏中的动作和动画表现。

- **环境**：JDK 17（Windows 非 ASCII 路径下请将 `JAVA_HOME` 指向 JDK 17）、Minecraft Java 1.20.1、Forge 47.4.10。
- **Node.js（可选）**：玩家仅在使用 `plugin/forge-mcp-bridge.mjs` 将 stdio MCP 客户端桥接到 Forge HTTP 端点时需要（无第三方依赖，使用原生 `fetch`）。

```powershell
cd forge
$env:JAVA_HOME = "C:\path\to\jdk-17"
.\gradlew.bat --no-daemon build
```

构建产物位于 `forge/build/libs/`，将 reobfuscated JAR（不含 `-slim` 后缀）放入 `.minecraft/mods/`。

## 接入 MCP 客户端

启动游戏并进入存档后，模组会把当前地址和令牌写入 `~/.gemini-ovo-forge/runtime-endpoint.json`（可通过 `-Dgeminiovo.home` 或环境变量 `GEMINI_OVO_FORGE_HOME` 覆盖主目录；令牌同时持久化在 `mcp-token`）。

- **支持 Streamable HTTP 的客户端**：在游戏内执行 `/geminiovo pair` 复制一键链接或 `mcpServers` JSON 配置。
- **仅支持 stdio MCP 的客户端**：使用 [`plugin/mcp_config.json`](plugin/mcp_config.json) 和零依赖桥接脚本 [`plugin/forge-mcp-bridge.mjs`](plugin/forge-mcp-bridge.mjs) 转发至 `http://127.0.0.1:38472/mcp`。

已挂载工具时直接调用 `companion_join`。直连客户端初始化后保留并回传 `MCP-Session-Id`。首个普通写请求取得写权。重开存档仍保持停止锁，只有绑定主人在游戏里明确解除后才能重新安排任务。

## 常用游戏内命令

| 命令 | 说明 |
| --- | --- |
| `/geminiovo pair` / `pair reset` | 查看配对链接与 JSON，或轮换令牌（仅绑定主人） |
| `/geminiovo bind` | 将当前玩家绑定为本机主人（写入 `<home>/binding.json`） |
| `/geminiovo status` | 查看主人绑定、伙伴在线状态、停手锁与 MCP 地址 |
| `/geminiovo stop` / `resume` | 绑定主人急停（同步发送 TTS 停止）或显式解锁 |
| `/geminiovo private <x y z>` / `unprivate <x y z>` | 标记或取消私有箱子（双箱对称生效） |
| `/geminiovo skin status\|reload\|reset\|set <path> [model]` | 查看、重载、重置或设置自定义伙伴皮肤 PNG |
| `/geminiovo tts status\|on\|off\|voice <id>\|volume <val>\|test <text>\|stop\|restart` | 管理可选客户端语音（AnifLive-TTS） |

## 皮肤同步与可选语音（TTS）

- **皮肤**：服务端校验并同步自定义 PNG（`<home>/skin.png` 与 `<home>/skin.model`），内置默认皮肤 `default_skin.png`。仅向安装了本模组的客户端发送自定义网络包（原版局域网客户端不受影响）。
- **语音（可选，纯客户端）**：对接本机 AnifLive-TTS HTTP 服务（默认 `http://127.0.0.1:9880`），配置位于 `<home>/tts.json`。仓库默认不硬编码本机路径或音色名：环境变量 `ANIFLIVE_TTS_DIR` 非空时默认开启 `autoStart`，为空时默认关闭并静默降级，已有用户 `tts.json` 会原样加载。

## 核心 MCP 工具（12 个）

`companion_join`、`companion_leave`、`companion_status`、`observe`、`plan_submit`、`plan_query`、`plan_modify`、`stop`、`resume`、`get_events`、`say`、`protection`。动作类型与参数通过 `observe(scope="actions")` 动态查询。驾驶规则见 [`plugin/rules/AGENTS.md`](plugin/rules/AGENTS.md) 与 [`plugin/skills/play-minecraft/SKILL.md`](plugin/skills/play-minecraft/SKILL.md)。

## 校验与测试

```powershell
node --check plugin/forge-mcp-bridge.mjs
cd forge
$env:JAVA_HOME = "C:\path\to\jdk-17"
.\gradlew.bat --no-daemon reviewGate check
```

研发约定见 [AGENTS.md](AGENTS.md)，具体职责见[交互架构](<docs/10. 架构：全局交互汇总与导读.md>)。

## 许可

本项目采用 [MIT](LICENSE) 协议开源。
