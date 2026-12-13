<div align="center">

# GeminiOVO

[English](README_EN.md) · [**简体中文**](README.md)

![Version](https://img.shields.io/badge/version-v1.0.0-38D39F?style=flat-square)
![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[**安装**](#安装) · [**快速开始**](#快速开始) · [**它能做什么**](#它能做什么) · [**实测数据**](#实测数据) · [**工作原理**](#工作原理) · [**常见问题**](#常见问题)

<img src="assets/readme/hero-banner.jpg" alt="GeminiOVO" width="100%">

</div>

GeminiOVO 是一个本地运行的 **Minecraft Java 1.20.1 纯生存伙伴**。它直接连进原版游戏，把你手头正在用的 AI 客户端（Antigravity、Claude Code、Codex、Cursor、Claude Desktop 或任意支持 MCP 的工具）当成机器人的大脑，客户端和服务端都免装模组，也不用另外买 API Key。

## 安装

运行前需要准备下面两样东西：

| 环境 | 要求 |
|---|---|
| Minecraft | Java 版 1.20.1 原版（单人局域网或原版服务器） |
| Node.js | 22.13.0 及以上（支持 Windows、Linux、macOS） |

拉取代码并编译：

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm install
npm run build
```

## 快速开始

1. **跑一遍配置向导。** 在项目目录执行 `npm run setup`。向导会自动扫描本机装了哪些 AI 客户端，帮你绑定 Minecraft 游戏名并写好 MCP 配置，改动前会自动留一份 `.bak` 备份。
2. **打开游戏局域网。** 进 Minecraft 1.20.1 单人存档，点 **对局域网开放**，然后跑 `npm run doctor` 检查一遍，确认局域网房间能连上。
3. **直接开口指挥。** 回到你的 AI 客户端，用平时聊天的话告诉它想干嘛就行，比如让它进本地世界、砍点木头做工作台和木镐，或者跟着你下矿。

如果习惯用命令行直接配，也可以一行搞定：

```bash
# Antigravity 桌面端
npm run setup -- --owner 你的MC游戏名 --client antigravity --global

# Claude Code / Codex / Cursor / Claude Desktop（把 client 换成对应名字即可）
npm run setup -- --owner 你的MC游戏名 --client claude-code --apply
```

### 修改聊天人设

GeminiOVO 默认是一位说话用敬语、偶尔嘴硬的女仆。她只在游戏里这样说话。想换个性格，把[默认人设](plugin/skills/play-minecraft/references/persona.md)复制到 `~/.gemini-ovo/persona.md`，改成你喜欢的称呼、语气和几句对话示例。重启 GeminiOVO 的 MCP 连接并新开对话即可生效。删除本机文件可恢复默认。

本机文件会完整替换默认人设，所有存档共用。请使用 UTF-8 纯文本，最多 4096 字节。文件为空或无法读取时会回到默认人设。人设会发给 AI 客户端，请勿填写密钥。它不改变主人绑定、游戏权限或操作确认规则。

### 连接远程服务器

要进远程 1.20.1 服务器，跑下面这条命令新增一套档案就行（完整字段可以参考 [`profiles.example.json`](profiles.example.json)）：

```bash
npm run setup -- --profile survival --host play.example.com --port 25565 --auth microsoft --owner 你的MC游戏名
```

## 它能做什么

<img src="assets/readme/survival-showcase.jpg" alt="GeminiOVO 生存画面" width="100%">

日常生存里折腾人的活，它基本都能接手。

- **采矿与合成**：砍树、找矿脉、挖矿、摆工作台，能按合成表把整条前置材料顺下来，也能把矿塞进熔炉烧。
- **建造与蓝图**：内置小屋、别墅、仓库等模板，也支持自定义方块层。动工前会先算缺哪些材料，施工时自己垫脚搭架，盖完拆干净。
- **赶路与保命**：长距离寻路、跟着你走、自己回家、从矿洞摸回地面、划船过海。水里快憋死或遇到怪偷袭时，会先自保再继续干活。
- **箱子与农牧**：帮你存取箱子、把物资递给你、收菜种田、喂养动物，下界里也能拿金锭跟猪灵换东西。
- **记忆与聊天**：记得住家和矿点的坐标，也记得之前踩过的坑。你在游戏聊天框里叫它，它会按实际情况自然搭话。

## 实测数据

下面两组数据来自本机原版 Minecraft Java 1.20.1 局域网实机长跑（测试驱动模型：**Gemini 4 Hydrogen High**，通过 Antigravity MCP 接入）与同机离线寻路基准。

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

## 工作原理

```mermaid
flowchart LR
  Agent["你的 AI 客户端"] <-->|"MCP"| Daemon["本地后台进程"]
  Daemon <-->|"游戏协议"| MC["Minecraft 1.20.1"]
```

你的 AI 客户端在最上面，负责定目标。中间是一个跑在本机后台的 Node.js 进程，管着长连接、任务排队、世界记忆和脚本沙箱。最底层直接连 Minecraft 1.20.1，负责走路、挖方块和打怪，每次挖、放、存取箱子都会等服务端确认后再报完工。

想看模块划分、MCP 工具定义和内置剧本细节，可以直接翻 [架构与开发文档](docs/README.md)。

## 常见问题

**需要装模组吗？要另外花钱买模型 API 吗？**
都不用。GeminiOVO 连的是原版 1.20.1，推理直接走你当前 AI 客户端自带的额度，没有额外费用。

**机器人进世界了，但在游戏聊天里喊它没反应？**
为了安全，默认配置里没有预填任何人的游戏名。游戏里没绑定过的 ID 都会被当成陌生人聊天，不能指挥机器人。跑一次 `npm run setup -- --owner 你的MC游戏名` 就会立刻热生效，不用重启游戏或进程。

**重启编辑器或切换对话，机器人会掉线吗？**
不会。游戏连接挂在本地后台进程上，你重启 AI 客户端或新开会话，它照样站在原地等你。想看运行状态或排错，直接跑 `npm run doctor` 或 `npm run logs -- --tail 50`。

**能同时开两个 AI 客户端连机器人吗？**
默认端口 `38471` 同一时间只让一个客户端控制，防止两边指令打架。要同时控制两个独立机器人，给第二个客户端的环境变量配一个不同的 `GEMINI_OVO_DAEMON_PORT`（比如 `38472`）就行。

## 许可

本项目采用 [MIT](LICENSE) 协议开源。参与贡献请看 [CONTRIBUTING.md](CONTRIBUTING.md)，安全相关说明见 [SECURITY.md](SECURITY.md)。
