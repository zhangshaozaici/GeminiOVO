<div align="center">

# GeminiOVO 2.0 · Forge

[English](README_EN.md) · [**简体中文**](README.md)

![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Forge](https://img.shields.io/badge/Forge-47.4.10-E27D44?style=flat-square)
![Java](https://img.shields.io/badge/Java-17-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

GeminiOVO 让 AI 以一名生存伙伴的身份加入你的 **Minecraft Java 1.20.1** 存档。它有自己的背包，可以跟随、采集、放置方块、操作容器和在游戏里回话。你可以随时用 `/geminiovo stop` 叫停。

你需要 **Java 17、Forge 47.4.10** 和一个能调用 MCP 工具的 AI 客户端。模组在游戏或专用服务器进程里提供 MCP 服务，AI 客户端与该进程在同一台电脑上运行。

## 安装 2.0

[下载 Forge 模组 JAR](https://github.com/zhangshaozaici/GeminiOVO/releases/download/v2.0.0/geminiovo-1.20.1-2.0.0.jar) · [版本说明与 SHA-256 校验文件](https://github.com/zhangshaozaici/GeminiOVO/releases/tag/v2.0.0)

1. 关闭游戏或专用服务器。将 `geminiovo-1.20.1-2.0.0.jar` 放入实际使用的实例的 `mods` 目录，移出旧版 GeminiOVO JAR。使用整合包时请检查实例目录。
2. 用 Java 17 和 Forge 47.4.10 启动 Minecraft 1.20.1，进入存档。首次使用执行 `/geminiovo bind`，再执行 `/geminiovo pair`。配对链接仅供本机受信任的客户端使用。
3. 按下方说明连接 AI 客户端。让它先调用 `companion_join`，再用 `companion_status` 确认伙伴在线。

从 1.x 升级时，停用旧的启动命令和 MCP 配置，再用游戏生成的新地址配对。2.0 的伙伴和 MCP 服务都运行在 Forge 进程中，直连无需 Node.js。已使用 Forge 预览版的玩家可保留原存档和 `~/.gemini-ovo-forge/`。

## 接入 MCP 客户端

选择一种接入方式即可。先进入存档，再连接客户端。

- **支持 Streamable HTTP**　执行 `/geminiovo pair`，点「复制配置JSON」，把配置导入受信任的本机客户端。如果客户端已挂载工具，点「复制给Agent」即可获取加入存档的提示词。
- **仅支持 stdio**　安装 Node.js 24，下载[桥接脚本](https://github.com/zhangshaozaici/GeminiOVO/raw/refs/tags/v2.0.0/plugin/forge-mcp-bridge.mjs)。使用[配置模板](plugin/mcp_config.json)，把 `${PLUGIN_ROOT}` 换成脚本所在目录的绝对路径。Windows 下可以写成 `"args": ["C:/Minecraft/forge-mcp-bridge.mjs"]`。脚本从本机读取当前端口和令牌，无需安装 npm 包。

**试一下**　在 AI 客户端输入「加入我的存档，在游戏里打个招呼，然后告诉我你手上拿着什么。」伙伴应出现在游戏里并发出文字消息。

**连不上时**　用 `/geminiovo status` 检查当前地址。默认端口 `38472` 被占用时，模组会改用临时端口，请重新复制配对配置。桥接脚本默认读取 `~/.gemini-ovo-forge/runtime-endpoint.json`。自定义目录时，为脚本和模组设置相同的 `GEMINI_OVO_FORGE_HOME`。配对配置包含访问凭据，切勿贴到公开问题或截图中。

## 常用游戏内命令

| 命令 | 说明 |
| --- | --- |
| `/geminiovo pair` / `pair reset` | 查看配对链接与 JSON，或轮换令牌（仅绑定主人） |
| `/geminiovo bind` | 将当前玩家绑定为本机主人（写入 `<home>/binding.json`） |
| `/geminiovo status` | 查看主人绑定、伙伴在线状态与 MCP 地址 |
| `/geminiovo stop` | 绑定主人立即停止当前、挂起和排队的动作，之后可立即提交新任务 |
| `/geminiovo private <x y z>` / `unprivate <x y z>` | 标记或取消私有箱子（双箱对称生效） |
| `/geminiovo skin status\|reload\|reset\|set <path> [model]` | 查看、重载、重置或设置自定义伙伴皮肤 PNG |

服务端校验并同步伙伴皮肤（`<home>/skin.png` 与 `<home>/skin.model`）。自定义皮肤只同步到安装了模组的客户端。

## 核心 MCP 工具（11 个）

`companion_join`、`companion_leave`、`companion_status`、`observe`、`plan_submit`、`plan_query`、`plan_modify`、`stop`、`get_events`、`say`、`protection`。动作类型与参数通过 `observe(scope="actions")` 动态查询。

## 连续行动与验证

对一组已确定的位置，`for_each_pos` 让相同动作按顺序执行。等待结果用 `wait_s=15` 和 `compact=true`。重复观察先用 `want_delta=true`，再将上次的 `snapshot_id` 作为 `base_id`。可运行的计划见[陪玩示例](plugin/skills/play-minecraft/SKILL.md)。

## 从源码构建

使用 JDK 17 和 Node.js 24，在仓库根目录运行 `node tools/check.mjs`。Windows 下请先将 `JAVA_HOME` 指向 JDK 17。检查通过后，将 `forge/build/libs/geminiovo-1.20.1-2.0.0.jar` 放进实例的 `mods` 目录。开发与隔离服检查见[贡献指南](CONTRIBUTING.md)。发现敏感信息或权限问题请按[安全说明](SECURITY.md)私下反馈。

## 许可

本项目采用 [MIT](LICENSE) 协议开源。
