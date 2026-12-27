# GeminiOVO

GeminiOVO 是一个 Minecraft Forge 模组，能让你常用的 AI 加入存档，和你一起玩生存。

**[下载 2.4.0 版模组](https://github.com/zhangshaozaici/GeminiOVO/releases/download/v2.4.0/geminiovo-1.20.1-2.4.0.jar)** · [更新说明](https://github.com/zhangshaozaici/GeminiOVO/releases/tag/v2.4.0) · [English](README_EN.md)

> 我来砍树。你帮我捡原木，做一张工作台，剩下的木头放进门口的箱子。

伙伴有自己的背包。你在游戏里跟它说一声，就能看着它走过去捡东西、打开箱子。想让它停下？输入 `/geminiovo stop`，然后就能交代别的事。

**2.4 支持按数量取放物品。** 熔炉里有 33 个铁锭时，可以让伙伴拿 32 个，把最后 1 个留在输出槽。如果无法安全取出指定数量，严格模式会在动手前停下。中途喊停后，AI 能查到多少已进背包、多少还在光标上。

伙伴还能给讲台上的书翻页，筛选并选择切石机配方和织布机图案。在同一次游戏中重新连接后，AI 可以查回原任务的进度，再决定下一步。

装有兼容的 FTB Teams 时，你可以邀请伙伴加入自己的队伍，再明确让它接受邀请。入队可能合并任务进度或影响领地配额。装有 FTB Quests 时，伙伴还能查看可见任务和团队进度，空闲时挑一条支线接着做。伙伴不会替你交任务或领奖，两个模组都可选。

伙伴还能记住自己动过哪些方块。一起搭平台时，它会核对你已经补好的位置，在授权和预算内选择绕路、清障或搭桥。

## 第一次一起玩

**游戏环境**　Minecraft Java 版 1.20.1 · Forge 47.4.10 · Java 17

在运行游戏的电脑上打开支持本机 **Streamable HTTP MCP** 的 AI 客户端。游戏里只需安装一个发行 JAR。直连无需 Node.js、Python 或专用插件，也不用给模组提供模型密钥、用量记录或日志。让客户端保持在线，它负责调用模型、理解新消息和下达新指令。

**1. 安装模组**

先退出游戏。从启动器打开你要玩的游戏或整合包的目录，把 `geminiovo-1.20.1-2.4.0.jar` 放进里面的 `mods` 文件夹。升级时移出旧版 JAR。

**2. 进入单人世界**

第一次进世界，模组会自动把单人房主绑定为主人，并在聊天栏里发一条带按钮的配对消息。按 `T` 打开聊天栏。如果找不到这条消息，输入 `/geminiovo pair` 就能让它重新显示。

| 你的 AI 客户端 | 在聊天栏里点什么 |
| --- | --- |
| 支持导入 MCP 配置 | 点 **复制配置JSON** 并导入客户端。启用工具后，点 **复制给Agent**，把文字发给 AI。 |
| 能直接调用本机 Streamable HTTP MCP | 点 **复制首次接入**，把整段文字仅交给受信任的本机客户端。 |
| 已经能调用 GeminiOVO 工具 | 点 **复制给Agent**，把文字发给 AI。 |

> [!WARNING]
> 首次接入说明和配置 JSON 里都有密钥，请勿公开截图或贴到 Issue 里。如果密钥泄露，用 `/geminiovo pair reset` 重新生成并配对。

**3. 和伙伴说句话**

等伙伴上线后，试试在游戏聊天栏里喊它一起走。

> 跟我来，看看附近有什么。

没看到伙伴？输入 `/geminiovo status`，如果显示 `CompanionPresent=true`，说明它已经进了这个世界。想知道它现在能做什么，可以让 AI 查看这个世界的工具列表和动作说明。换客户端或掉线后，让它先查看当前任务和原请求的结果，避免重复操作。

## 常用命令

| 想做什么 | 游戏内命令 |
| --- | --- |
| 让伙伴停手，取消排队的任务 | `/geminiovo stop` |
| 查看主人、伙伴和连接状态 | `/geminiovo status` |
| 重新显示配对按钮 | `/geminiovo pair` |
| 将箱子设为私有，双箱两侧一起生效 | `/geminiovo private <x> <y> <z>` |
| 解除箱子保护 | `/geminiovo unprivate <x> <y> <z>` |

## 其他用法

<details>
<summary>连不上，或者换了游戏账号</summary>

先进入存档。默认端口 `38472` 被占用时，模组会换用临时端口，这时要用 `/geminiovo pair` 重新复制配置。同一时间只有一个 AI 会话能控制伙伴。

换账号后，如果 `/geminiovo status` 显示的主人不对，单人房主可以用 `/geminiovo bind` 重新绑定。从 1.x 升级时，先停用旧的 Node 服务和 MCP 配置。

</details>

<details>
<summary>客户端只支持 stdio</summary>

直连用的是 Streamable HTTP，无需安装 Node.js。

安装 Node.js 24 后，保存[桥接脚本](plugin/forge-mcp-bridge.mjs)，把[配置模板](plugin/mcp_config.json)中的 `${PLUGIN_ROOT}` 换成脚本所在目录的绝对路径。Windows 路径可以写成 `C:/Minecraft/forge-mcp-bridge.mjs`。

脚本从 `~/.gemini-ovo-forge/runtime-endpoint.json` 读取当前连接信息。如果改过目录，请为脚本和模组设置相同的 `GEMINI_OVO_FORGE_HOME`。

</details>

<details>
<summary>在专用服务器上玩</summary>

MCP 只接受本机连接。把模组装到服务器的 `mods` 目录，AI 客户端也要在这台机器上运行。

启动前，用运行服务器的系统账号创建 `~/.gemini-ovo-forge/binding.json`，填入主人在这台服务器上的玩家 UUID。

```json
{ "owner_uuid": "<玩家 UUID>" }
```

保存后启动服务器。专服的 OP 不能用 `/geminiovo bind` 更换主人，需要由配置中指定的玩家进服执行 `/geminiovo pair`。

</details>

<details>
<summary>给伙伴换皮肤</summary>

准备一张 PNG。在运行世界的电脑上保存这张皮肤，然后在游戏中用 `/geminiovo skin set <路径> [模型]` 载入。其他玩家也要安装模组才能看到它。

| 操作 | 命令 |
| --- | --- |
| 查看当前皮肤 | `/geminiovo skin status` |
| 重读皮肤文件 | `/geminiovo skin reload` |
| 恢复默认皮肤 | `/geminiovo skin reset` |

</details>

## 更多资料

[陪玩示例](plugin/skills/play-minecraft/SKILL.md) · [构建与测试](CONTRIBUTING.md) · [报告安全问题](SECURITY.md) · [MIT 许可](LICENSE)
