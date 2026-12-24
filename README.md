<div align="center">

# GeminiOVO 2.0 · Forge

[English](README_EN.md) · [**简体中文**](README.md)

![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Forge](https://img.shields.io/badge/Forge-47.4.10-E27D44?style=flat-square)
![Java](https://img.shields.io/badge/Java-17-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

GeminiOVO 是面向 **Minecraft Java 1.20.1（Forge 47.4.10）** 的进程内生存伙伴模组。伙伴以持久化 `ServerPlayer` 形态留在存档中，由内置 Kotlin `PlanEngine` 执行有界多步计划，并通过本机回环 Streamable HTTP MCP 接口（默认 `http://127.0.0.1:38472/mcp`）接入支持 MCP 的 AI 客户端。

[通用交互架构](<docs/00. 顶层：伙伴通用交互.md>) · [按需获取与增量处理](<docs/16. 感知：按需获取与增量处理.md>)

## 安装 2.0

[下载 Forge 模组 JAR](https://github.com/zhangshaozaici/GeminiOVO/releases/download/v2.0.0/geminiovo-1.20.1-2.0.0.jar) · [版本说明与 SHA-256 校验文件](https://github.com/zhangshaozaici/GeminiOVO/releases/tag/v2.0.0)

1. 关闭游戏或专用服务器。将 `geminiovo-1.20.1-2.0.0.jar` 放入实际使用的实例的 `mods` 目录，移出旧版 GeminiOVO JAR。使用整合包时请检查实例目录。
2. 用 Java 17 和 Forge 47.4.10 启动 Minecraft 1.20.1，进入存档。首次使用执行 `/geminiovo bind`，再执行 `/geminiovo pair`。配对链接仅供本机受信任的客户端使用。
3. 将配对配置导入支持 Streamable HTTP 的 MCP 客户端，调用 `companion_join` 和 `companion_status` 确认伙伴在线。用 `/geminiovo stop` 可在游戏中随时停手。

从 1.x 升级时，停用旧的启动命令和 MCP 配置，再用游戏生成的新地址配对。2.0 的伙伴和 MCP 服务都运行在 Forge 进程中，直连无需 Node.js。已使用 Forge 预览版的玩家可保留原存档和 `~/.gemini-ovo-forge/`。

## 从源码构建

Forge 构建与检查使用 JDK 17。离线检查不能证明实际游戏中的动作和动画表现。

- **环境**：JDK 17（Windows 非 ASCII 路径下请将 `JAVA_HOME` 指向 JDK 17）、Minecraft Java 1.20.1、Forge 47.4.10。
- **Node.js（可选）**：玩家仅在使用 `plugin/forge-mcp-bridge.mjs` 将 stdio MCP 客户端桥接到 Forge HTTP 端点时需要（无第三方依赖，使用原生 `fetch`）。

```powershell
Set-Location forge
$env:JAVA_HOME = "C:\path\to\jdk-17"
.\gradlew.bat --no-daemon build
```

构建产物位于 `forge/build/libs/`，将 reobfuscated JAR（不含 `-slim` 后缀）放入 `.minecraft/mods/`。

## 接入 MCP 客户端

启动游戏并进入存档后，模组会把当前地址和令牌写入 `~/.gemini-ovo-forge/runtime-endpoint.json`（可通过 `-Dgeminiovo.home` 或环境变量 `GEMINI_OVO_FORGE_HOME` 覆盖主目录；令牌同时持久化在 `mcp-token`）。

- **支持 Streamable HTTP 的客户端**：在游戏内执行 `/geminiovo pair` 复制一键链接或 `mcpServers` JSON 配置。
- **仅支持 stdio MCP 的客户端**：使用 [`plugin/mcp_config.json`](plugin/mcp_config.json) 和零依赖桥接脚本 [`plugin/forge-mcp-bridge.mjs`](plugin/forge-mcp-bridge.mjs) 转发至 `http://127.0.0.1:38472/mcp`。

已挂载工具时直接调用 `companion_join`。直连客户端初始化后保留并回传 `MCP-Session-Id`。首个普通写请求取得写权。停手会取消当前、挂起和排队任务。随后可直接下新指令，重开存档也不恢复旧任务。

## 常用游戏内命令

| 命令 | 说明 |
| --- | --- |
| `/geminiovo pair` / `pair reset` | 查看配对链接与 JSON，或轮换令牌（仅绑定主人） |
| `/geminiovo bind` | 将当前玩家绑定为本机主人（写入 `<home>/binding.json`） |
| `/geminiovo status` | 查看主人绑定、伙伴在线状态与 MCP 地址 |
| `/geminiovo stop` | 绑定主人急停并中止语音，之后可立即提交新任务 |
| `/geminiovo private <x y z>` / `unprivate <x y z>` | 标记或取消私有箱子（双箱对称生效） |
| `/geminiovo skin status\|reload\|reset\|set <path> [model]` | 查看、重载、重置或设置自定义伙伴皮肤 PNG |
| `/geminiovo tts status\|on\|off\|voice <id>\|volume <val>\|test <text>\|stop\|restart` | 管理可选客户端语音（AnifLive-TTS） |

## 皮肤同步与可选语音（TTS）

- **皮肤**：服务端校验并同步自定义 PNG（`<home>/skin.png` 与 `<home>/skin.model`），内置默认皮肤 `default_skin.png`。仅向安装了本模组的客户端发送自定义网络包（原版局域网客户端不受影响）。
- **语音（可选，纯客户端）**：对接本机 AnifLive-TTS HTTP 服务（默认 `http://127.0.0.1:9880`），配置位于 `<home>/tts.json`。仓库默认不硬编码本机路径或音色名：环境变量 `ANIFLIVE_TTS_DIR` 非空时默认开启 `autoStart`，为空时默认关闭并静默降级，已有用户 `tts.json` 会原样加载。

## 核心 MCP 工具（11 个）

`companion_join`、`companion_leave`、`companion_status`、`observe`、`plan_submit`、`plan_query`、`plan_modify`、`stop`、`get_events`、`say`、`protection`。动作类型与参数通过 `observe(scope="actions")` 动态查询。驾驶规则见 [`plugin/rules/AGENTS.md`](plugin/rules/AGENTS.md) 与 [`plugin/skills/play-minecraft/SKILL.md`](plugin/skills/play-minecraft/SKILL.md)。

## 连续行动与验证

对一组已确定的位置，`for_each_pos` 让相同动作按顺序执行。等待结果用 `wait_s=15` 和 `compact=true`。重复观察先用 `want_delta=true`，再将上次的 `snapshot_id` 作为 `base_id`。可运行的计划见[陪玩示例](plugin/skills/play-minecraft/SKILL.md)。

在仓库根用 Node 24 和 JDK 17 运行 `node tools/check.mjs`。已同意当前环境的 Minecraft EULA 后可加入真实隔离服验证。见 [CI 与扩展](<docs/20. 执行：伙伴通用交互重构.md>)、[功能地图](.cursor/skills/verify-geminiovo/features/README.md)和[计量口径](<docs/17. 响应：连续执行与模型开销.md>)。

## 许可

本项目采用 [MIT](LICENSE) 协议开源。
