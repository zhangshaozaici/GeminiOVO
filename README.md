# GeminiOVO

面向 **Antigravity 桌面端** 的本地 **Minecraft Java 1.20.1** 原版纯生存 AI 伙伴系统（当前版本：**V7.0**）。

Antigravity 负责高层决策与目标下发，本机 Node.js 常驻 Daemon 负责物理身体控制、协议 763 键鼠执行、寻路导航、战斗生存反射、策略护栏与服务端回执核验。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

---

## 核心特性

- **零额外依赖边界**：不接入外部 LLM API Key、不包含 TTS、不要求 Minecraft 客户端或服务端安装任何 Mod；直接通过标准 Minecraft 1.20.1（协议 763）连接本地局域网或原版服务器。
- **8 MCP 工具 + 8 通用 Playbook + 13 物理原语**：
  - 常规生存直接调用内置 Playbook、前台有界 FIFO 排队（上限 6 条，异常/新指令自动 `queue_paused` 暂停并支持 `queue: "resume" | "clear"`）或单次提交多步本地 `pipeline`（支持运行/排队中 `append`/`revise` 与 `$ref` 实证传递）；`run_script` 可附带每回合 `intent`/`reason` 驱动内存回合状态机（`<runtime_state>.turn` 与异步 `decision_needed` 解耦）；`memory` 工具承载本档/跨档持久记忆、20 张 MC 1.20.1 生存知识卡、里程碑与等待唤醒条件，以及连续停滞指纹避让。
  - 仅 13 个玩家级键鼠物理原语（`mc.*`），支持 `itemRef` 附魔/耐久句柄、复活快捷栏强制同步与饮品消耗实证（药水/牛奶/蜂蜜瓶）、通用窗口槽位探测与配方过滤/手工摆槽、战斗单租约检查点 `prep` 连招、同块门类原位交互与单轴转头；所有方块/背包/窗口写入以服务端入站包核验，状态存疑如实上报 `effects: unknown`，不以本地预测冒充成功。
- **安全沙箱与策略护栏**：脚本在独立 `--permission` + `ShadowRealm` 子进程中执行，宿主侧统一通过 `acorn` AST 拦截未授权导入；游戏聊天与告示牌恒作不可信数据；本机配置绑定 `owners` 与可选 `friends` 白名单（三档信任与承诺实证核销），斜杠命令经 `CommandPolicy` 审计。
- **严格 TypeScript 与六层无环依赖**：`src/` 已全量迁移至严格 TypeScript（`strict: true`、`allowJs: false`），14 个零导入 Playbook/Helper 原样同步到 `dist/runner/playbooks/`；静态门禁守住 162 模块、660 条内部依赖边零环，以及 4 条防回归规则。
- **物理寻路、水域通行与生存反射**：`mc.move` 内置 `JourneyOrchestrator` 自动拆解长距垂直/水平分段，A* 规划器改用 `BoundedFrontierTracker` 增量维护前缘，并用 `StallDetector` 快速识别移动卡死。战斗期间由 `CombatEncounter` 统一接管走位、举盾与掩体回血，撤退不落盾；水下硬禁止进食反射，溺水优先 1 格破空换气；`gather` 优先开采脚边 6 格内露出与隔墙矿脉。
- **可观测与可对比**：内置全链路指标追踪（作业耗时、Token 估算、状态压缩率、写确认率、起手延迟、反射统计），支持 `npm run metrics` 一键生成诊断报告及与历史基线对比。

---

## 系统架构

```mermaid
flowchart LR
    AGY["Antigravity 桌面端\n(Plugin: rules + SKILL.md)"]
    BRG["Stdio MCP Bridge\n(轻量转发, 重载不断服)"]
    DMN["Bot Daemon\n(127.0.0.1 常驻状态机)"]
    RUN["Runner 子进程池\n(acorn AST + ShadowRealm)"]
    POL["Policy 层\n(主人绑定 / 命令 / 方块策略)"]
    BODY["Body 层\n(763 原语 / ActionTxn / 导航 / 战斗反射)"]
    MC["Minecraft 1.20.1\n(局域网 / 原版服)"]

    AGY <-->|Stdio MCP| BRG
    BRG <-->|127.0.0.1 HTTP + 密钥握手| DMN
    DMN <-->|白名单 JSON RPC| RUN
    DMN --> POL --> BODY
    BODY <-->|MC 1.20.1 协议 763| MC
```

### 六层单向依赖

`src/` 严格遵循 `contracts <- policy <- body & runner <- daemon <- bridge` 单向无环依赖，由 [`test/fast/architecture-boundaries.test.js`](test/fast/architecture-boundaries.test.js) 静态守护（当前覆盖 162 个源码模块、660 条依赖边）：

| 层级 | 目录 | 职责说明 |
| :--- | :--- | :--- |
| 契约层 | `src/contracts/` | 8 个 MCP 工具 Schema、13 原语签名、21 错误码（含 `OBJECTIVE_BLOCKED`）、协议限额、物品目录/聚合词表、单源方块替换词表与 20 张 MC 1.20.1 生存知识卡 |
| 策略层 | `src/policy/` | 主人/好友/陌生人三档信任注册、斜杠命令审计（`CommandPolicy`）、方块与实体写入护栏 |
| 身体层 | `src/body/` | Mineflayer 适配、763 协议挖掘与键鼠、`ActionTxn`（含床头与 `actionBar` 解析）、按槽丢弃与容器事件总线、分段寻路与 A* 规划、露出度感知与合并掉落拾取、战斗与溺水/进食自主策略 |
| 执行层 | `src/runner/` | 宿主侧 `acorn` AST 门控、`ShadowRealm` 暖子进程池、8 个 Playbook 与按需拆分的 5 组 Helper（含剥岩采矿、窄矿道挖坑隔离、炉内余料熔炼与 3D 摆工作台） |
| 守护层 | `src/daemon/` | 连接状态机、`ActionArbiter`、`MissionSupervisor`（含停滞避让与 `OBJECTIVE_BLOCKED` 诊断）、`MemoryStore`（容器开箱事件落盘）、`ProjectManager`、本地流水线、意图/背包拆分后的 `OwnerChat` 与指标追踪 |
| 桥接层 | `src/bridge/` | Stdio MCP 协议桥、Daemon 自动拉起与无断线重附着、`memory` 离线可读转发、`desktopCompact` 状态增量压缩 |

更完整的文档按 `better-notes` 规范平铺在 `docs/`，从顶层索引进入：
- 项目文档总入口：[00. 顶层：项目文档索引与阅读协议](<docs/00. 顶层：项目文档索引与阅读协议.md>)
- 逻辑架构与内核机制：[11. 架构：系统拓扑与内核机制](<docs/11. 架构：系统拓扑与内核机制.md>)
- MCP 工具与脚本契约：[12. Spec：MCP 工具与脚本契约](<docs/12. Spec：MCP 工具与脚本契约.md>)
- 研发治理入口：[AGENTS.md](AGENTS.md)

---

## 接口概览

### 8 个 MCP 工具

| 工具 | 读写 | 用途 |
| :--- | :---: | :--- |
| `status` | 只读 | 查看连接/实例状态、队列与回合态摘要、找回作业回执、查询 `plan_id` 进度或指标快照 |
| `connect` | 写 | 按本机预设档案幂等连接 Minecraft 服务器 |
| `disconnect` | 写 | 显式退服并清空队列、停止自动重连 |
| `say` | 写 | 主人优先单行游戏聊天通道（拒绝 `/` 指令与换行） |
| `get_events` | 只读 | 唯一等待与游标事件入口（支持 `wait_mode: "attention"` 与 `decision_needed`/`queue_paused`/`wait_triggered` 唤醒） |
| `run_script` | 写 | 执行内置 Playbook、多步本地 `pipeline`（支持 `append`/`revise`）、前台 FIFO 排队与 `queue: "resume" \| "clear"`、沙箱自定义 JS，可附带 `intent`/`reason` |
| `stop` | 写 | 取消指定作业/计划（含排队项），或清空队列并触发 `StopLatch` 全面停手不断线 |
| `memory` | 读/写 | 本档/跨档持久记忆、地标、里程碑与等待唤醒、承诺核销与 MC 1.20.1 生存知识卡检索（查询类动作离线可读） |

### 8 个通用生存 Playbook

单次作业或整条流水线共享 `400` 次写 / `1600` 次读 / `20` 分钟配额，支持 `~/.gemini-ovo/playbooks/` 本地有界热覆写：

| Playbook | 覆盖能力 |
| :--- | :--- |
| `survey` | 选址评估、扫描方块/矿脉、查询掉落物与容器实况 |
| `gather` | 采矿/采集资源（支持多物品 `quotas` 与 `workY` 偏好）与重生遗物回收 |
| `travel` | 坐标远行、跟随、回家（`retreat_home`）、出洞见天（`surface`）、定高/地表寻路、划船渡水回收（`boat`）与长距水下换气（`swim`） |
| `transfer` | 背包整理、存取箱子、向玩家交付物品与清理格位 |
| `sustain` | 食物、工具、盾牌、火把、下界物资与睡觉等生存整备 |
| `produce` | 带依赖链的合成（工作台自动放置/复用）与熔炉烧炼 |
| `place` | 建筑放置、整地开挖、流体搬运与下界传送门构建/点火 |
| `tend` | 农田耕作收割补种、动物照料与功能方块养护 |

完整参数与自动生成索引见 [`plugin/skills/play-minecraft/references/playbooks-index.md`](plugin/skills/play-minecraft/references/playbooks-index.md) 与 [`plugin/skills/play-minecraft/references/api-index.md`](plugin/skills/play-minecraft/references/api-index.md)。

---

## 快速开始

### 环境要求

- **操作系统**：Windows（面向 Antigravity 桌面端本地联调）
- **Node.js**：`>= 22.13.0`
- **Minecraft**：Java Edition `1.20.1` 原版（开启局域网或运行原版服务端）

### 1. 安装依赖与校验

```bash
npm install
npm run build
npm run check
```

### 2. 安装 Antigravity 插件

```bash
# 安装到当前工作区 .agents/plugins/gemini-ovo
npm run install:plugin

# 如需安装到全局用户目录
npm run install:plugin -- --global

# 校验插件清单、规则与字节预算上限
npm run check:plugin
```

### 3. 运行测试与本地仿真基准

```bash
# 完整快测 + 集成测 + 契约/插件校验
npm run check

# 本地 763 协议离线闭环仿真测试（导航/战斗/生存/对抗故障/基准）
npm run test:offline

# 运行端到端离线基准（9 项生存目标 + V5.3 流水线实证）
npm run bench:offline

# 运行同机导航/扫描/沙箱微基准
node scripts/v7-microbench.mjs --source=dist

# 验证 Bridge 重载不断服重附着
node scripts/demo-smoke.mjs --offline-only --isolated
```

### 4. 查看实时与历史诊断指标

```bash
# 输出当前 ~/.gemini-ovo/metrics.json 诊断报告
npm run metrics

# 读取仓库内已归档的真实局域网实测记录
npm run metrics -- -f docs/assets/records/2026-12-03-v62-live-12670.json

# 将当前实测与 V6.2 12670 基线做增量对比
npm run metrics -- -c docs/assets/records/2026-12-03-v62-live-12670.json
```

---

## 测试体系与当前验证状态

> **验证范围说明**：V6（[7556](<docs/22. 报告：V6 局域网 7556 真服实测记录.md>)）、V6.1（[9142](<docs/23. 报告：V6.1 局域网 9142 真服实测记录.md>)）与 V6.2（[12670](<docs/24. 报告：V6.2 局域网 12670 真服实测记录.md>)）三轮局域网真服实测暴露的问题均已按根因修复并补齐回归测试。当前 **V7.0** 已通过全部 TypeScript 严格编译、静态架构守卫、契约与插件校验、快测、集成测、协议 763 离线仿真与断连重附着冒烟；**V7.0 的 MC 1.20.1 原版局域网实机复测待执行**，离线仿真与微基准不替代真服实测。

| 验证层级 | 命令 | 当前实测结果（V7.0） |
| :--- | :--- | :--- |
| TypeScript 编译与产物同步 | `npm run typecheck && npm run build` | PASS（`strict: true`、`allowJs: false`，14 份 Playbook/Helper 原样同步） |
| 契约与生成文档同步 | `npm run check:api` | 7 份生成文档一致通过（`api-index.md` `12,107 B`、`playbooks-index.md` `3,695 B`） |
| 插件清单与字节上限 | `npm run check:plugin -- --installed` | PASS（清单、MCP 配置、规则预算、技能元数据与真装一致性全过） |
| 快速单测与架构守卫 | `npm run test:fast` | **1,219 / 1,219** 通过（48 份测试文件，162 模块 / 660 边无环零外部 LLM/TTS） |
| 进程联调集成测试 | `npm run test:integration` | **9 / 9** 通过（Bridge + Daemon + Runner 全链路） |
| 协议 763 离线仿真 | `npm run test:offline` | **102 / 102** 通过（9 份仿真测试，U 型暗弯 `Fixture 2` `goalKinds=30/30`、`backtrackPrefixes=0`） |
| 端到端离线基准 | `npm run bench:offline` | **9 / 9** 目标达成，0 剧本失败，0 误溺水取消，0 误 Tier-30 抢占 |
| 同机微基准 | `node scripts/v7-microbench.mjs --source=dist` | 导航综合节点展开较 V6.2 **+18.1%**（无解埋藏场景 **+51.8%**），`maxSliceMs` P95 `3.83 ms` |
| 断连重附着冒烟 | `demo-smoke.mjs --offline-only --isolated` | Bridge #2 复用同一 `daemon_instance_id` 无断线通过（8 工具校验通过） |

---

## 真实测试数据与迭代优化成果

项目经历了 V5 -> V5.3 -> V6 -> V6.1 -> V6.2 -> V7.0 连续迭代。仓库留存了 **5 份真实 MC 1.20.1 局域网联机原始 JSON**、**3 份真服问题详录（`7556` / `9142` / `12670`）** 以及 **离线基准与微基准基线**：

| 阶段 / 实测记录 | 环境类型 | 时长 / 作业 | 写确认率 | `mc.move` 异常率 / P95 | 起手延迟 P95 (`lease_to_first_input_ms`) | 关键观察与后续动作 |
| :--- | :--- | :--- | ---: | :--- | ---: | :--- |
| V5 重构首测 (`2026-11-27`) | 真服局域网 | 20m16s / 29 作业 | 94.5% | 40.8% / 16,776.9 ms | 244.06 ms | 跑通原语与状态压缩（66.6%），暴露寻路阻塞与 `out_of_reach` |
| V5 挖铁 64 基线 (`2026-11-27`) | 真服局域网 | 42m06s / 42 作业 | 87.7% | 48.4% / 10,000.3 ms | 2,537.12 ms | 实收 889 掉落物 / 57 矿，暴露 `search_budget`(73)、`write_fence`(10) 与高起手延迟 |
| V5.1/V5.2 挖矿 (`10512`) | 真服局域网 | 1h22m / 59 作业 | **97.8%** | 12.7% 阻塞 / **978.9 ms** | **149.78 ms** | 3,442 次写确认、1,390 挖掘实得、3,946 掉落拾取；但内联 JS 占比过高（55/59）且 `out_of_reach` 446 次 |
| V5.2 回家烧矿遇怪 (`4744`) | 真服局域网 | 18m17s / 14 作业 | 91.9% | 38.1% / 25,000.6 ms | 881.80 ms | 4 次阵亡（9 epoch）、非指令聊天卡滞、战斗薄弱与 `trip_deadline`(5)，直接催生 V5.3 |
| V5.3 根因修复基线 | 本地 763 仿真基准 | 9/9 目标 | 100% 离线 | 0 剧本失败 | **195.81 ms**（离线基准） | 解耦读写围栏、统一战斗防御适配、无阻塞闲聊与去过度防御预算 |
| V6 首轮真服实测 (`7556`) | 真服局域网 | 31m15s / 87 作业 | 93.4% | 33.0%（294 次） | —（见 22 报告） | 均摊 Token 降至 **533.3**、85.1% 首窗完成；暴露复活选槽致吃喝失效等 9 类根因，催生 V6.1 |
| V6.1 真服复测 (`9142`) | 真服局域网 | 33m18s / 46 作业 | 60.0% | 70.9%（172 次） | —（见 23 报告） | 0 内联 JS + FIFO 排队生效；暴露 `tier_10` 溺水占锁 18.678s、水下采矿死磕等 5 类问题，催生 V6.2 |
| V6.2 长时真服复测 (`12670`) | 真服局域网 | 1h46m / 78 作业 | 65.9% | 68.8%（718 次，`plan_wall=311`） | 309.95 ms（均值） | 挖齐 64 粗铁 / 66 粗金 / 64 钻石并回炉熔炼；同时暴露 `search_ms` 均值 1.84s、脚边漏矿、3 次阵亡、68 次 `missing_item`、81% 垃圾回吸与箱子记忆漏存等 28 项问题，催生 V7.0 |
| V7.0 严格 TS 迁移与 12670 治理（现行） | 本地 763 仿真与微基准（待真服复测） | 9/9 目标（1,219 快测） | 100% 离线 | 0 剧本失败；导航展开吞吐 +18.1% | 切片 P95 `3.83 ms` | 全仓迁至严格 TS（162 模块 / 660 边），完成 V7-A~V7-F 6 批 28 项缺陷根因修复与 4 条防再犯守卫 |

完整的测试明细、逐项数据对比、原始 JSON 档案与各版本迭代改造详情见：[21. 报告：测试矩阵与历代真服对比](<docs/21. 报告：测试矩阵与历代真服对比.md>)。

---

## 目录速览

```text
GeminiOVO/
├── README.md                         # 项目总览与快速开始（本文件）
├── AGENTS.md                         # 研发治理规范与测试门禁
├── docs/                             # 全部项目文档（better-notes 00~99 平铺）
│   ├── 00. 顶层：项目文档索引与阅读协议.md
│   ├── 01. 背景：立项与版本演进脉络.md
│   ├── 02. 边界：架构红线与职责分工.md
│   ├── 10~12 架构与契约组（系统拓扑、内核机制、MCP/原语契约）
│   ├── 20~24 测试与实测组（测试矩阵、7556 / 9142 / 12670 真服记录）
│   ├── 30~35 迭代方案组（V6 / V6.1 / V6.2 / V7 多语言与 V7.0 规格）
│   ├── 90. 复盘：全局复盘与版本留痕.md
│   └── assets/records/               # 真实局域网实测、离线基准与微基准原始 JSON
├── dist/                             # TypeScript 编译产物与同步的 Playbook/Helper
├── plugin/                           # Antigravity 插件源码（rules、SKILL、自动生成参考）
├── scripts/                          # 契约生成、插件安装校验、指标报告、冒烟、微基准与离线基准
├── src/                              # 严格 TS 业务源码（contracts / policy / body / runner / daemon / bridge）
└── test/                             # 全部测试代码（fast 48 / integration 1 / offline-sim 9）
```
