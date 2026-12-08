<p align="center">
  <img src="./assets/readme/hero-banner.jpg" width="100%" alt="GeminiOVO — Minecraft Java 1.20.1 生存体素全景：火把映照的橡木小屋、熔炉、工作台、麦田、探险伙伴与矿洞入口">
</p>

<h1 align="center">GeminiOVO</h1>

<p align="center">
  <strong>让你的 AI Agent 直接走进原版 Minecraft Java 1.20.1，当一名真正可靠的纯生存伙伴</strong>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <a href="#5-分钟上手">5 分钟上手</a> ·
  <a href="#多-agent-接入">多 Agent 接入</a> ·
  <a href="#生存能力与机制">能力清单</a> ·
  <a href="#架构与安全边界">架构与安全</a> ·
  <a href="#配置与常见问题">配置与 FAQ</a> ·
  <a href="./docs/00.%20顶层：项目文档索引与阅读协议.md">架构文档</a>
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-v1.0.0-38D39F?style=flat-square">
  <img alt="Minecraft" src="https://img.shields.io/badge/Minecraft-Java%201.20.1%20Vanilla-F2A65A?style=flat-square">
  <img alt="Node" src="https://img.shields.io/badge/Node.js-%3E%3D22.13.0-56CCF2?style=flat-square">
  <img alt="Protocol" src="https://img.shields.io/badge/MCP-Tools%20%7C%20Resources%20%7C%20Prompts-7C8FA6?style=flat-square">
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MIT-blue?style=flat-square"></a>
</p>

---

**GeminiOVO** 把 **Antigravity、Claude Code、Cursor、Codex、Claude Desktop** 等任意支持 MCP 的 AI Agent 变成你的 Minecraft 决策大脑，而把高频寻路、采矿拾取、蓝图建造、战斗求生与协议确认交给本机 Node.js 常驻 Daemon 执行。

- **零额外成本**：不接外部 LLM Key、不包含 TTS，直接复用你正在用的 AI Agent。
- **零 Mod 侵入**：客户端和服务端都不需要装 Mod，开原版单人局域网（Open to LAN）或直连原版 1.20.1 服即可开玩。
- **原生多 Agent 自包含**：MCP 握手自动注入驾驶规则（`instructions`），内置离线手册资源（`gemini-ovo://guide`、`gemini-ovo://playbooks`）与快捷 Prompt（`play-minecraft`、`mine-and-craft`、`build-base`）。
- **证据先于进度**：方块挖掘、放置、箱子交互与丢弃全部等待 MC 1.20.1 服务端回执核验，不靠本地猜测谎报成功。

---

## 5 分钟上手

### 环境要求

- **Node.js `>= 22.13.0`**（用于 `--permission` 沙箱子进程隔离）
- **Minecraft Java Edition `1.20.1`** 原版（单人世界点击 **对局域网开放**，或任意原版 1.20.1 服务器）
- **支持平台**：Windows / Linux / macOS（Windows 本机 MC 1.20.1 局域网实测通过；GitHub Actions 覆盖 Windows 与 Ubuntu 双平台 Node 22/24 CI；macOS 共用 POSIX 路径）

### 1. 克隆并构建

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm install
npm run build
```

### 2. 一键向导配置（推荐）

运行交互式向导，自动探测本机已安装的 AI 客户端，绑定你的 Minecraft 游戏名并写入配置（修改既有客户端配置前会自动创建 `.bak` 备份）：

```bash
npm run setup
```

也可以用一行非交互命令直接完成（以 Claude Code 或 Antigravity 为例）：

```bash
# Antigravity 桌面端（全局插件 + 绑定主人游戏名）
npm run setup -- --owner 你的MC游戏名 --client antigravity --global

# Claude Code（自动写入 ~/.claude.json 并安装 play-minecraft Skill）
npm run setup -- --owner 你的MC游戏名 --client claude-code --apply

# 仅打印配置片段而不改任何本地文件
npm run setup -- --client codex --print
```

### 3. 一键环境体检

打开 Minecraft 1.20.1 单人存档并点击 **对局域网开放（Open to LAN）**，然后运行体检命令：

```bash
npm run doctor
```

`doctor` 会一次性核对 Node 版本、编译产物、`~/.gemini-ovo/profiles.json` 与主人绑定状态、密钥权限、Daemon 状态以及本机 MC 1.20.1 局域网房间是否可见。

### 4. 开始一起玩

在你的 AI Agent 中直接对话（或在支持 MCP Prompts 的客户端里选择 `/play-minecraft`）：

> “连上本地 Minecraft 1.20.1 世界，跟我打个招呼，先看看周围地形和背包，再去砍树做工作台和木镐。”

---

## 多 Agent 接入

所有客户端均通过标准 Stdio MCP 启动 `dist/bridge/cli.js`（Bridge 会按需自动拉起后台常驻 Daemon，重载客户端不断线）。运行 `npm run setup -- --client <名称> --apply` 可自动配置，或展开下方查看手动片段：

<details>
<summary><strong>Antigravity 桌面端</strong>（完整插件 + 规则 + Skill）</summary>

```bash
# 安装到当前工作区或全局插件目录
npm run setup -- --owner 你的MC游戏名 --client antigravity --global

# 需要便携分发启动器时附加 --portable
npm run setup -- --client antigravity --global --portable
```

</details>

<details>
<summary><strong>Claude Code</strong>（自动写入 <code>~/.claude.json</code> + Skill）</summary>

```bash
# 一键写入配置并安装 Skill 到 ~/.claude/skills/play-minecraft
npm run setup -- --owner 你的MC游戏名 --client claude-code --apply

# 或查看可直接执行的 claude mcp add 命令
npm run setup -- --client claude-code --print
```

</details>

<details>
<summary><strong>Codex CLI</strong>（自动写入 <code>~/.codex/config.toml</code> + Skill）</summary>

```bash
# 一键写入 TOML 并安装 Skill 到 ~/.codex/skills/play-minecraft
npm run setup -- --owner 你的MC游戏名 --client codex --apply

# 或查看 TOML 片段与 codex mcp add 命令
npm run setup -- --client codex --print
```

</details>

<details>
<summary><strong>Cursor / Claude Desktop / 任意 MCP 客户端</strong></summary>

```bash
# Cursor（写入 ~/.cursor/mcp.json，自动备份 .bak）
npm run setup -- --owner 你的MC游戏名 --client cursor --apply

# Claude Desktop（自动识别 Windows / macOS / Linux 配置路径）
npm run setup -- --owner 你的MC游戏名 --client claude-desktop --apply

# 其他任意 MCP 客户端（输出标准 mcpServers JSON）
npm run setup -- --client generic --print
```

如需把通用 `play-minecraft` Skill（含全部参考手册）复制到自定义目录，可追加 `--install-skill <目标目录>`。

</details>

---

## 生存能力与机制

<p align="center">
  <img src="./assets/readme/survival-showcase.jpg" width="100%" alt="GeminiOVO 生存闭环体素剖面图：地表小屋、双箱、熔炉与麦田，地下火把矿道、水池、岩浆圆石桥与采集钻石矿的铁甲伙伴">
</p>

单次作业或整条流水线共享 `400` 写 / `1600` 读 / `20` 分钟配额；所有复杂任务优先调用内置 Playbook，减少模型 Token 消耗与临场脚本出错。

| 9 个 MCP 工具 | 用途 | 8 个内置 Playbook | 覆盖场景 |
| :--- | :--- | :--- | :--- |
| `connect` / `disconnect` | 按本机预设档案幂等连服 / 显式退服 | `survey` | 选址、矿脉扫描、掉落物与箱子实况 |
| `status` | 查连接态、队列回合、计划进度与指标 | `gather` | 脚边优先采矿、隔墙剥岩、拾取预筛与捡遗物 |
| `run_script` | 跑 Playbook、多步 `pipeline`、FIFO 排队或沙箱 JS | `travel` | 远行、跟随、回家、出洞、划船与水域换气脱困 |
| `get_events` | 唯一游标事件流与 `attention` 阻塞等待 | `transfer` | 存取箱子、玩家交付、按槽清包与矿道封坑 |
| `say` | 单行纯聊天（拦截 `/` 指令与换行） | `sustain` | 食物、工具、盾牌、火把整备与床头入睡 |
| `stop` | 取消指定任务或锁 `StopLatch` 全面停手不断线 | `produce` | 带依赖链合成（3D 摆工作台）与熔炼 |
| `memory` | 本档/跨档记忆、地标、里程碑与实战教训 | `place` | 建筑开挖、蓝图分片施工、垫脚拆回与传送门 |
| `blueprint` | 编译/核料/追踪建筑蓝图（`cabin`/`villa`/`warehouse` 或自定义层） | `tend` | 农牧养护与猪灵以物易物 |

除工具外，Bridge 还暴露 4 个只读资源（`gemini-ovo://guide`、`gemini-ovo://playbooks`、`gemini-ovo://metrics`、`gemini-ovo://metrics/report`）与 3 个快捷 Prompt（`play-minecraft`、`mine-and-craft`、`build-base`）。

---

## 架构与安全边界

```mermaid
flowchart LR
  Agent["AI Agent<br/>Antigravity / Claude / Cursor / Codex"]
  Bridge["Stdio MCP Bridge<br/>Tools · Resources · Prompts"]
  Daemon["Persistent Bot Daemon<br/>127.0.0.1 · HMAC Auth · FIFO Queue · Memory"]
  Runner["Sandboxed Runner<br/>Node --permission · ShadowRealm · Acorn AST"]
  Body["Mineflayer Body<br/>A* Nav · Server Receipts · Combat & Vital Reflex"]
  MC["Minecraft Java 1.20.1<br/>Vanilla LAN / Server (Protocol 763)"]

  Agent <-->|Stdio JSON-RPC| Bridge
  Bridge <-->|Loopback HTTP + HMAC| Daemon
  Daemon <-->|IPC| Runner
  Daemon <--> Body
  Body <-->|Protocol 763| MC
```

- **六层单向依赖**：`contracts <- policy <- body & runner <- daemon <- bridge`，由 `npm run verify:static` 13 项静态门禁守卫（零环、严格 TypeScript 零显式 `any`、零死导出、反测试作假校验）。
- **多层安全隔离**：脚本在 `--permission` + `ShadowRealm` 子进程运行，宿主侧经 `acorn` AST 拦阻非法导入；游戏内聊天与告示牌恒视作不可信数据，只有 `~/.gemini-ovo/profiles.json` 中绑定的 `owners` 能指挥机器人；详细威胁模型见 [SECURITY.md](./SECURITY.md)。
- **验证范围说明**：`npm run ci` 覆盖 13 项静态门禁（含默认与 `--portable` 临时目录双真装校验）与 22 组隔离单元测试，GitHub Actions 跑通 Windows / Ubuntu × Node 22 / 24 四矩阵；离线单测用于守护跨层契约与不变量，不替代真实 MC 1.20.1 服务器实机长跑体验。

---

## 配置与常见问题

### 配置文件（`~/.gemini-ovo/profiles.json`）

完整字段参考仓库根目录的 [`profiles.example.json`](./profiles.example.json)。常见修改可直接用命令行完成，**若后台 Daemon 已在运行会自动热刷新主人名单，无需重启进程**：

```bash
# 绑定或修改主人游戏名（支持逗号分隔多个）
npm run setup -- --owner Steve,Alex

# 连接远程正版 1.20.1 服务器
npm run setup -- --profile survival --host play.example.com --port 25565 --auth microsoft --owner Steve
```

### 常见问题（FAQ）

<details>
<summary><strong>1. 连上游戏了，但机器人在游戏聊天里不理我？</strong></summary>

默认模板的 `owners` 为空数组（不预填任何人的账号），此时 MCP 控制正常，但游戏内发言会按陌生人处理。运行 `npm run setup -- --owner 你的MC游戏名` 绑定后会自动热生效。

</details>

<details>
<summary><strong>2. 同时开两个 AI 客户端连机器人，第二个报 <code>BODY_BUSY</code>？</strong></summary>

默认端口 `38471` 同一时间只允许一个写控制端防止指令打架。如需同时控制两个独立机器人，在第二个客户端的 MCP `env` 里指定不同的 `GEMINI_OVO_DAEMON_PORT`（如 `38472`）即可。

</details>

<details>
<summary><strong>3. 对话变长被上下文压缩后，Agent 看不懂增量状态？</strong></summary>

告知 Agent 调用 `status({ full_state: true })` 或 `get_events({ full_state: true })` 即可立即取回完整 `<runtime_state>`（内置 MCP `instructions` 已自动告知这一规则）。

</details>

<details>
<summary><strong>4. Linux / macOS 启动提示密钥权限不安全？</strong></summary>

非 Windows 系统强制 `~/.gemini-ovo/daemon.key` 为非符号链接且权限为 `0600`。执行 `chmod 600 ~/.gemini-ovo/daemon.key` 后重跑 `npm run doctor` 即可。

</details>

---

## 开发诊断、文档与开源协议

```bash
npm run doctor          # 一键环境与局域网房间体检（支持 --json / --no-lan）
npm run logs -- --tail 50   # 查看 Daemon 因果日志（支持 --errors / --job / --plan）
npm run metrics         # 查看当前会话指标摘要
npm run ci              # 完整 13 项静态门禁 + 全套单元测试
```

- 项目架构与契约文档：[00. 文档索引](docs/00.%20顶层：项目文档索引与阅读协议.md) · [11. 系统架构](docs/11.%20架构：系统拓扑与内核机制.md) · [12. MCP 与脚本契约](docs/12.%20Spec：MCP%20工具与脚本契约.md)
- 自动生成签名索引：[Playbooks 索引](plugin/skills/play-minecraft/references/playbooks-index.md) · [API 索引](plugin/skills/play-minecraft/references/api-index.md)
- 社区规范：[贡献指南（CONTRIBUTING.md）](./CONTRIBUTING.md) · [安全策略（SECURITY.md）](./SECURITY.md) · [MIT 开源协议（LICENSE）](./LICENSE)
