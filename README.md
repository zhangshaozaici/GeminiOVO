<div align="center">

# GeminiOVO

[English](README_EN.md) · [**简体中文**](README.md)

![Version](https://img.shields.io/badge/version-v1.2.0-38D39F?style=flat-square)
![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-22.17%2B%20%7C%2024.4%2B-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[**安装**](#安装) · [**快速开始**](#快速开始) · [**它能做什么**](#它能做什么) · [**实测数据**](#实测数据) · [**工作原理**](#工作原理) · [**常见问题**](#常见问题)

<img src="https://raw.githubusercontent.com/zhangshaozaici/GeminiOVO/main/assets/readme/hero-banner.jpg" alt="GeminiOVO" width="100%">

</div>

GeminiOVO 让你正在用的 AI 客户端以另一名玩家的身份进入 **Minecraft Java 1.20.1**。它能跟你下矿、做工具、盖房，也能用游戏聊天回话。原版客户端和服务端就能玩，推理用现有 AI 客户端的额度，无需为 GeminiOVO 另配模型密钥。

## 安装

### 直接发给你的 Agent

把下面这段发给能在游戏电脑上运行命令、支持本地 stdio MCP 的 Agent。只支持网页聊天或远程 HTTP 的客户端无法直接启动它。

> 请帮我安装 https://github.com/zhangshaozaici/GeminiOVO 的 main 分支。先确认当前客户端和我的 Minecraft 游戏名，在本机选一个长期保留的目录。按 README 检查 Node.js，执行 `npm ci`、`npm run build`，然后只运行下表中当前客户端对应的非交互命令。保留已有主人绑定和其他 MCP 配置。运行 `npm run doctor -- --client 客户端标识 --no-lan`。重载 MCP 后实际调用 GeminiOVO 的 `status`。如果当前会话需要重启，请告诉我如何刷新。分别汇报配置写入、客户端加载和游戏连接结果。等我说可以进游戏再连接。

### 从发布包安装

已有 Node.js 和 npm 时，可以从 [GitHub Releases](https://github.com/zhangshaozaici/GeminiOVO/releases) 安装编译好的 1.2.0。推荐使用最新的 Node.js 24 补丁版。以下以 Codex 为例，把 `MC_NAME` 换成你的游戏名。

```bash
npm install --global https://github.com/zhangshaozaici/GeminiOVO/releases/download/v1.2.0/gemini-ovo-1.2.0.tgz
gemini-ovo setup --owner MC_NAME --client codex --apply
gemini-ovo doctor --client codex --no-lan
```

装好后直接跳到[检查加载](#怎样确认能用)。其他客户端的参数见下表，把 `npm run setup --` 换成 `gemini-ovo setup` 即可。发布包通过上面的完整网址安装。

### 从源码安装

- **环境**　Git、Node.js 和 npm。推荐最新的 Node.js 24 补丁版。支持 Node.js 22.x（最低 22.17.0）或 24.4.0 及以上。Windows 上较早版本可能编译成功，却无法执行游戏任务。
- **游戏**　Minecraft Java 1.20.1 单人世界对局域网开放，或一台兼容的服务器。可先不开游戏，完成下面的离线检查。

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm ci
npm run build
```

## 快速开始

在自己的终端可以运行 `npm run setup` 逐步配置。Agent 在非交互终端请从下表**只选一行**，把 `MC_NAME` 换成你实际使用的游戏名。

| 客户端 | 安装命令 |
| --- | --- |
| Codex | `npm run setup -- --owner MC_NAME --client codex --apply` |
| Claude Code | `npm run setup -- --owner MC_NAME --client claude-code --apply` |
| Cursor | `npm run setup -- --owner MC_NAME --client cursor --apply` |
| Claude Desktop | `npm run setup -- --owner MC_NAME --client claude-desktop --apply` |
| Antigravity | `npm run setup -- --owner MC_NAME --client antigravity --global` |

其他本地 stdio MCP 客户端先运行 `npm run setup -- --owner MC_NAME` 绑定主人，再用 `npm run --silent setup -- --client generic --print` 输出 JSON，按客户端说明手动注册。`--print` 只预览，不写文件。Antigravity 省略 `--global` 时只安装到本仓库工作区。

### 怎样确认能用

1. **检查配置**　以 Codex 为例，运行 `npm run doctor -- --client codex --no-lan`。其余客户端换成上表的 `--client` 值。检查警告，尤其是主人档案和 MCP 注册路径。通用客户端需要在宿主内手动确认。
2. **检查加载**　重载客户端的 MCP 服务或重启客户端，新开对话，让 Agent 调用 GeminiOVO 的 `status`。返回 `offline` 表示工具已经可用，尚未进游戏。若看不到工具，先检查客户端是否启用了 `gemini-ovo`。安装目录移动或 Node 路径变化后，请重跑对应的安装命令。
3. **进入世界**　在 Java 1.20.1 单人存档中选择「对局域网开放」，运行 `npm run doctor`（发布包用 `gemini-ovo doctor`）查看 `minecraft_server`。让 Agent 调用 `connect`，参数为 `{"profile":"local"}`，等状态变为 `ready` 后再安排任务。

> 进我的本地世界，先和我打个招呼，再收集木头，做一个工作台和一把木镐。

<details>
<summary>已有配置、备份和多名主人</summary>

配置保存在 `~/.gemini-ovo/profiles.json`。重复安装保留已有绑定。要明确替换主人列表，请检查旧名单，再运行 `npm run setup -- --owner Alex,Sam --replace-owners`，填写所有需要保留的名字。使用 UUID 绑定时，请直接维护该文件，以免改为只按名字识别。

修改已有主人档案或客户端 MCP 配置时会在旁边保存一份 `.bak`。技能和插件内的文件会随安装更新，请把人设定制放在下文的本机文件中。自定义档案可在安装时加 `--profiles-path "绝对路径"`，切换路径后需要重启对应的后台进程，或用 `--daemon-port` 为它选择独立端口。

</details>

### 修改聊天人设

GeminiOVO 默认是一位说话用敬语、偶尔嘴硬的女仆。她只在游戏里这样说话。想换个性格，把[默认人设](plugin/skills/play-minecraft/references/persona.md)复制到 `~/.gemini-ovo/persona.md`，改成你喜欢的称呼、语气和几句对话示例。重启 GeminiOVO 的 MCP 连接并新开对话即可生效。删除本机文件可恢复默认。

本机文件会完整替换默认人设，所有存档共用。请使用 UTF-8 纯文本，最多 4096 字节。文件为空或无法读取时会回到默认人设。人设会发给 AI 客户端，请勿填写密钥。它不改变主人绑定、游戏权限或操作确认规则。

### 连接远程服务器

要进远程 1.20.1 服务器，跑下面这条命令新增一套档案就行（完整字段可以参考 [`profiles.example.json`](profiles.example.json)）：

```bash
npm run setup -- --profile survival --host play.example.com --port 25565 --auth microsoft --owner 你的MC游戏名
```

这条命令只新增或更新档案。连接时请明确传入 `{"profile":"survival"}`。

## 它能做什么

<img src="https://raw.githubusercontent.com/zhangshaozaici/GeminiOVO/main/assets/readme/survival-showcase.jpg" alt="GeminiOVO 生存画面" width="100%">

日常生存里折腾人的活，它基本都能接手。

- **采矿与合成**：砍树、找矿脉、挖矿、摆工作台，能按合成表把整条前置材料顺下来，也能把矿塞进熔炉烧。
- **建造与蓝图**：内置小屋、别墅、仓库等模板，也支持自定义方块层。动工前会先算缺哪些材料，施工时自己垫脚搭架，盖完拆干净。
- **赶路与保命**：长距离寻路、跟着你走、自己回家、从矿洞摸回地面、划船过海。水里快憋死或遇到怪偷袭时，会先自保再继续干活。
- **箱子与农牧**：帮你存取箱子、把物资递给你、收菜种田、喂养动物，下界里也能拿金锭跟猪灵换东西。
- **记忆与聊天**：记得住家和矿点的坐标，也记得之前踩过的坑。你在游戏聊天框里叫它，它会按实际情况自然搭话。

## 实测数据

下面两组数据来自本机原版 Minecraft Java 1.20.1 局域网实机长跑（测试驱动模型：**Gemini 4 Hydrogen High**，通过 Antigravity MCP 接入）与同机离线寻路基准。

<details>
<summary>查看历史实测数据与统计口径</summary>

### 真服长跑与 Token 消耗

| 实测场次 | 连续时长 | 完成的复杂操作 | 服务端写确认率 | MCP 载荷估算 Token |
|---|---|---|---|---|
| 深层挖矿与熔炼（`4271`） | 95.3 分钟 | 全程走内置剧本（50 次零手写脚本），执行 4,589 次底层原语，挖掘 578 次、移动 896 次、窗口合成熔炼 137 次、拾取 2,003 件物品 | 91.0%（1,177 / 1,294） | 约 13.4 万（增量状态省 45.4%） |
| 铁金钻各一组采矿（`12670`） | 107 分钟 | 挖齐 64 铁、66 金、64 钻并回城烧矿，拾取 3,268 件掉落物 | 65.9%（早期版本，后续已优化） | 约 10.7 万（增量状态省 47.0%） |
| 综合采集建造与战斗（`6704`） | 80.4 分钟 | 挖掘 429 次、交互与放块 603 次、主动战斗 19 次、容器合成 73 次，拾取 1,815 件物品 | 95.6%（1,388 / 1,452） | 约 39.5 万（含 30 次临时手写脚本） |
| 寻要塞点末地门（`5577`） | 46.7 分钟 | 下洞寻路定位要塞、清怪（自动切武器 31 次）、点亮末地传送门并铺设复活床 | 93.2%（414 / 444） | 约 21.7 万（增量状态省 60.2%） |

上面列出的 Token 按 MCP 通信 JSON 载荷统计（中文 1 Token，英文 0.25 Token，不含宿主客户端自身的系统提示词与模型内部思考消耗）。对照 `4271` 和 `6704` 可以直观看出内置剧本的作用：把高频生存动作留在本地执行后，跑满一个半小时的通信载荷依然能压在 13 万 Token 左右。

### 关键延迟与寻路优化

| 指标 | 实测数据 | 说明 |
|---|---|---|
| 本地 MCP 桥接转发（P50） | `0.09 ms` | 真服实测，Stdio 帧落盘与转发耗时 |
| 队列任务无缝交接（P50） | `0.96 - 2.20 ms` | 真服实测，双缓冲队列预排下前后任务切换耗时 |
| 沙箱预热与首条指令发出 | 预热命中 `100%`，首条 RPC P50 `8.9 - 25.0 ms` | 真服实测，零子进程冷启动 |
| 周围感知 / 方块扫描（P50） | `0.09 - 0.33 ms` / `0.17 - 0.54 ms` | 真服实测，`mc.observe` 与 `mc.find` 耗时 |
| 放置方块服务端确认（P50） | `32.6 ms` | 真服实测（`4271` 局），局域网 1 游戏刻内收到回执 |
| 24 格矿洞荒野寻路（P50） | `73.0 ms -> 4.90 ms`（降幅 >90%） | 同机离线微基准，吞吐约 `14,200 - 17,000 nodes/s` |
| 10 轮连续热重规划（P50） | `66.1 ms -> 4.80 ms` | 同机离线微基准，吞吐约 `16,500 - 18,400 nodes/s` |
| 40 格深洞回地表攀爬（P50） | `451.2 ms -> 68.5 ms`（降幅 84%） | 同机离线微基准 |

</details>

## 工作原理

```mermaid
flowchart LR
  Agent["你的 AI 客户端"] <-->|"MCP"| Daemon["本地后台进程"]
  Daemon <-->|"游戏协议"| MC["Minecraft 1.20.1"]
```

你的 AI 客户端在最上面，负责定目标。中间是一个跑在本机后台的 Node.js 进程，管着长连接、任务排队、世界记忆和脚本沙箱。最底层直接连 Minecraft 1.20.1，负责走路、挖方块和打怪，每次挖、放、存取箱子都会等服务端确认后再报完工。

想看模块划分、MCP 工具定义和内置剧本细节，可以直接翻 [架构与开发文档](https://github.com/zhangshaozaici/GeminiOVO/blob/main/docs/README.md)。

## 常见问题

**需要装模组吗？要另外花钱买模型 API 吗？**
GeminiOVO 支持原版 1.20.1，无需单独购买模型 API Key。实际用量和费用取决于你的 AI 客户端。

**机器人进世界了，但在游戏聊天里喊它没反应？**
为了安全，默认配置里没有预填任何人的游戏名。游戏里没绑定过的 ID 都会被当成陌生人聊天，不能指挥机器人。首次绑定可运行 `npm run setup -- --owner 你的MC游戏名`。根据终端提示确认后台进程是否已重新加载档案，然后让 Agent 继续监听游戏事件。

**重启编辑器或切换对话，机器人会掉线吗？**
不会。游戏连接挂在本地后台进程上，你重启 AI 客户端或新开会话，它照样站在原地等你。想看运行状态或排错，直接跑 `npm run doctor` 或 `npm run logs -- --tail 50`。

**能同时开两个 AI 客户端连机器人吗？**
默认端口 `38471` 同一时间只让一个客户端控制，防止两边指令打架。要同时控制两个独立机器人，给第二个客户端的环境变量配一个不同的 `GEMINI_OVO_DAEMON_PORT`（比如 `38472`）就行。

## 许可

本项目采用 [MIT](LICENSE) 协议开源。参与贡献请看 [CONTRIBUTING.md](CONTRIBUTING.md)，安全相关说明见 [SECURITY.md](SECURITY.md)。
