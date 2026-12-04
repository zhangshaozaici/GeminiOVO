<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="GeminiOVO：面向 Antigravity 桌面端的 Minecraft Java 1.20.1 原版纯生存 AI 伙伴系统，零外部 Key、服务端零 Mod、协议 763 服务端回执核验">
</p>

<p align="center">
  <a href="#快速上手">快速上手</a> ·
  <a href="#实测证据与验证状态">实测证据</a> ·
  <a href="#系统架构与接口">系统架构</a> ·
  <a href="#能力清单">能力清单</a> ·
  <a href="./docs/00.%20顶层：项目文档索引与阅读协议.md">完整文档</a>
</p>

GeminiOVO 让 **Antigravity 桌面端** 直接扮演 **Minecraft Java 1.20.1** 纯生存伙伴的高层决策大脑，把高频移动、分段寻路、采矿拾取、战斗求生与协议确认留给本机 Node.js 常驻 Daemon 执行。系统不接外部模型 Key、不包含 TTS，也不要求客户端或服务端安装任何 Mod。

---

## 实测证据与验证状态

<p align="center">
  <img src="./assets/readme/proof-board.svg" width="100%" alt="GeminiOVO 真实 MC 1.20.1 局域网实测数据（12670 单局 1h46m 挖齐 64 粗铁、66 粗金、64 钻石）与 v0.7.1 严格 TypeScript 门禁及同机微基准对比（无解埋藏场景 A* 节点展开提升 51.8%，切片 P50 3.18ms / P95 3.83ms）">
</p>

| 验证层级 | 命令 | 当前结果（`v0.7.1` 预发布） |
| :--- | :--- | :--- |
| TypeScript 编译与同步 | `npm run typecheck && npm run build` | 通过（`strict: true`、`allowJs: false`，168 模块 / 716 边零环，14 份 Playbook 原样同步） |
| 契约与插件校验 | `npm run check:api && npm run check:plugin -- --dir .agents/plugins/gemini-ovo --installed` | 通过（7 份生成文档同步、`api-index.md` 12,107 B、真装一致） |
| 快速单测与集成测 | `npm run test:fast && npm run test:integration` | **1,269 / 1,269** 快测（55 文件）+ **9 / 9** 跨进程集成测通过 |
| 协议 763 离线仿真与基准 | `npm run test:offline && npm run bench:offline` | **102 / 102** 仿真通过 + **9 / 9** 生存目标达成（0 剧本失败、0 误溺水取消，`6,711` tokens） |
| 同机导航/扫描微基准 | `node scripts/v7-microbench.mjs --source=dist` | 导航综合节点展开较 `v0.6.2` **+18.1%**（无解埋藏 **+51.8%**），`maxSliceMs` P50 `3.18 ms` / P95 `3.83 ms` |
| 重载不断线冒烟 | `node scripts/demo-smoke.mjs --offline-only --isolated` | Bridge 重启复用同一 `daemon_instance_id`，游戏连接不中断 |

> **版本与验证范围说明**：本项目在真服长期实测流畅且无明显缺陷前统一采用 `0.x` 预发布版本号（正式稳定版再切入 `1.x`）。历史已完成 7 轮 MC 1.20.1 原版局域网真服实测（留存 5 份原始 JSON 与 `7556` / `9142` / `12670` 问题单）。`v0.7.0` 已落地 `12670` 全部 28 项缺陷修复，`v0.7.1` 在其基础上完成全仓独立审查治理（24 项阻塞与核心修复、Mixin 强类型化、四大热点拆解与词表单源收口）并跑通上述本机门禁与离线仿真；**`v0.7.1` 的 MC 1.20.1 局域网真服实机复测待执行**，离线数据不替代真服实测。

<details>
<summary>展开查看历代真服局域网实测横向对比（v0.5 → v0.7.1）</summary>

| 阶段 / 记录 | 环境 | 时长 / 作业 | 写确认率 | `mc.move` 异常率 / 耗时 | 关键观察 |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `v0.5` 首测 (`2026-11-27`) | 真服局域网 | 20m16s / 29 作业 | 94.5% | 40.8% / P95 16.8s | 跑通原语与状态压缩（66.6%） |
| `v0.5` 挖铁 64 (`2026-11-27`) | 真服局域网 | 42m06s / 42 作业 | 87.7% | 48.4% / P95 10.0s | 实收 889 掉落物，暴露 `search_budget`(73) |
| `v0.5.1` / `v0.5.2` (`10512`) | 真服局域网 | 1h22m / 59 作业 | **97.8%** | 12.7% / P95 978.9ms | 实得 1,390 矿、拾取 3,946 掉落；内联 JS 偏多 |
| `v0.5.2` (`4744`) | 真服局域网 | 18m17s / 14 作业 | 91.9% | 38.1% / P95 25.0s | 4 次阵亡与闲聊卡滞，催生 `v0.5.3` 战斗与围栏重构 |
| `v0.6.0` (`7556`) | 真服局域网 | 31m15s / 87 作业 | 93.4% | 33.0%（294 次） | 均摊 Token 降至 **533.3**、85.1% 首窗完成 |
| `v0.6.1` (`9142`) | 真服局域网 | 33m18s / 46 作业 | 60.0% | 70.9%（172 次） | 0 内联 JS + FIFO 排队生效；暴露溺水占锁 |
| `v0.6.2` (`12670`) | 真服局域网 | 1h46m / 78 作业 | 65.9% | 68.8%（`search_ms` 1.84s） | 挖齐 64 铁/66 金/64 钻并熔炼；暴露 28 项缺陷催生 `v0.7.0` |
| `v0.7.1`（当前预发布） | 本地 763 仿真 | 9/9 目标（1,269 快测） | 100% 离线 | 展开吞吐 +18.1% | 严格 TS + 28 项缺陷根治 + 全仓审查治理与解耦，待真服复测 |

完整档案与原始 JSON 复现方式见 [21. 报告：测试矩阵与历代真服对比](<docs/21. 报告：测试矩阵与历代真服对比.md>)。

</details>

---

## 核心机制

- **证据先于进度**：所有方块、槽位、窗口与丢弃操作必须等待 MC 1.20.1 服务端入站包核验。确定性受阻返回 `OBJECTIVE_BLOCKED` 与结构化诊断，真实存疑如实上报 `effects: unknown`，不靠本地预测伪报成功。
- **确定性执行与自主求生**：`mc.move` 内置 `JourneyOrchestrator` 自动拆解垂直与水平分段，A* 规划器改用 `BoundedFrontierTracker` 增量追踪前缘并配 400ms 卡死检测；战斗期间由 `CombatEncounter` 统一掌管举盾、撤退与回血，水下硬禁止进食反射并优先 1 格破空换气。
- **沙箱隔离与三档信任**：脚本在 `--permission` + `ShadowRealm` 暖子进程中运行，宿主侧用 `acorn` AST 拦截未授权导入；游戏聊天和告示牌恒作不可信数据，主人与好友权限仅由本机 `profiles.json` 绑定，斜杠命令经 `CommandPolicy` 审计。

---

## 系统架构与接口

<p align="center">
  <img src="./assets/readme/architecture-flow.svg" width="100%" alt="GeminiOVO 进程拓扑图与严格 TypeScript 六层单向依赖图：contracts <- policy <- body & runner <- daemon <- bridge，共 168 模块 716 条边零环">
</p>

`src/` 由 [`test/fast/architecture-boundaries.test.js`](test/fast/architecture-boundaries.test.js) 静态守卫无环单向依赖与零外部 LLM/TTS，同时内置跨模块防回归守卫（`src/body/` 禁 `{ ...op }` 浅拷贝、Playbook 合法 `mc.*` 原语调用、单源方块与生存词表、Playbook 契约参数同步与 `sustain <= 115,000 B` 预载体积门禁）。

---

## 快速上手

**环境要求**：Windows · Node.js `>= 22.13.0` · Minecraft Java Edition `1.20.1` 原版（开启局域网或原版服）

### 1. 安装、编译并跑通门禁

```bash
npm install
npm run build
npm run install:plugin
npm run check
```

需要安装到全局 Antigravity 插件目录时，执行 `npm run install:plugin -- --global`。

### 2. 运行离线仿真、微基准与指标对比

```bash
# 协议 763 离线闭环仿真（102 用例）与 9/9 端到端离线基准
npm run test:offline
npm run bench:offline

# 同机导航 / 区块扫描 / 沙箱冷暖微基准
node scripts/v7-microbench.mjs --source=dist

# 查看当前会话指标，或与 v0.6.2 (12670) 真实局域网基线对比
npm run metrics
npm run metrics -- -c docs/assets/records/2026-12-03-v62-live-12670.json
```

---

## 能力清单

单次作业或整条流水线共享 `400` 写 / `1600` 读 / `20` 分钟配额，支持 `~/.gemini-ovo/playbooks/` 本地有界热覆写。

| 8 个 MCP 工具 | 用途 | 8 个通用 Playbook | 覆盖任务 |
| :--- | :--- | :--- | :--- |
| `status` | 查连接状态、队列回合、计划进度与指标 | `survey` | 选址、矿脉扫描、掉落物与箱子实况 |
| `connect` / `disconnect` | 按本机档案幂等连服 / 显式退服 | `gather` | 脚边优先采矿、隔墙剥岩与重生捡遗物 |
| `run_script` | 跑 Playbook、本地 `pipeline`、FIFO 排队或沙箱 JS | `travel` | 远行、跟随、回家、出洞、划船与水下换气 |
| `get_events` | 唯一游标事件与 `attention` 等待入口 | `transfer` | 存取箱子、玩家交付、按槽清包与窄矿道封坑 |
| `say` | 主人优先单行聊天（拒绝 `/` 指令与换行） | `sustain` | 食物、工具、盾牌、火把整备与床头入睡 |
| `stop` | 取消指定任务或锁 `StopLatch` 全面停手不断线 | `produce` | 带依赖链合成（3D 摆工作台）与炉内余料熔炼 |
| `memory` | 本档/跨档记忆、地标、里程碑与 20 张生存知识卡 | `place` / `tend` | 建筑开挖、流体/传送门构建与农牧养护 |

完整参数与 13 个 `mc.*` 原语签名均由 `src/contracts/` 自动生成（禁止手改）：[`playbooks-index.md`](plugin/skills/play-minecraft/references/playbooks-index.md) · [`api-index.md`](plugin/skills/play-minecraft/references/api-index.md)

---

## 文档导航与目录结构

- 项目文档总入口：[00. 顶层：项目文档索引与阅读协议](<docs/00. 顶层：项目文档索引与阅读协议.md>)
- 系统拓扑与内核机制：[11. 架构：系统拓扑与内核机制](<docs/11. 架构：系统拓扑与内核机制.md>)
- MCP 工具与脚本契约：[12. Spec：MCP 工具与脚本契约](<docs/12. Spec：MCP 工具与脚本契约.md>)
- 测试矩阵与历代真服对比：[21. 报告：测试矩阵与历代真服对比](<docs/21. 报告：测试矩阵与历代真服对比.md>)
- 研发治理规范与测试门禁：[AGENTS.md](AGENTS.md)

<details>
<summary>展开查看仓库目录结构</summary>

```text
GeminiOVO/
├── README.md                    # 项目主页与快速上手（本文件）
├── AGENTS.md                    # 研发治理规范、路由表与测试门禁
├── assets/readme/               # README 专属纯 SVG 视觉资产
├── docs/                        # 00~99 平铺项目文档与 assets/records/ 实测 JSON
├── dist/                        # TypeScript 编译产物与同步的 Playbook/Helper
├── plugin/                      # Antigravity 插件源码（rules、SKILL、自动生成参考）
├── scripts/                     # 契约生成、插件校验、指标报告、微基准与离线基准
├── src/                         # 严格 TS 六层源码（contracts / policy / body / runner / daemon / bridge）
└── test/                        # 全量测试（fast 55 / integration 1 / offline-sim 9）
```

</details>
