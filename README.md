# GeminiOVO

面向 **Antigravity 桌面端** 的本地 **Minecraft Java 1.20.1** 原版纯生存 AI 伙伴系统（当前版本：**V6**）。

Antigravity 负责高层决策与目标下发，本机 Node.js 常驻 Daemon 负责物理身体控制、协议 763 键鼠执行、寻路导航、战斗生存反射、策略护栏与服务端回执核验。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

---

## 核心特性

- **零额外依赖边界**：不接入外部 LLM API Key、不包含 TTS、不要求 Minecraft 客户端或服务端安装任何 Mod；直接通过标准 Minecraft 1.20.1（协议 763）连接本地局域网或原版服务器。
- **8 MCP 工具 + 8 通用 Playbook + 13 物理原语**：
  - 常规生存直接调用内置 Playbook 或单次提交多步本地 `pipeline`（支持 `$ref` 传递已核验方块锚点与物品，无需逐步回调外脑）；新增 `memory` 工具承载本档/跨档持久记忆、20 张 MC 1.20.1 生存知识卡、里程碑与等待唤醒条件，以及连续停滞指纹避让。
  - 仅 13 个玩家级键鼠物理原语（`mc.*`），扩展 `itemRef` 附魔/耐久句柄、通用窗口槽位探测与动态摆配方、战斗单租约检查点 `prep` 连招；所有方块/背包/窗口写入以服务端入站包核验，状态存疑如实上报 `effects: unknown`，不以本地预测冒充成功。
- **安全沙箱与策略护栏**：脚本在独立 `--permission` + `ShadowRealm` 子进程中执行，宿主侧统一通过 `acorn` AST 拦截未授权导入；游戏聊天与告示牌恒作不可信数据；本机配置绑定 `owners` 与可选 `friends` 白名单（三档信任与承诺实证核销），斜杠命令经 `CommandPolicy` 审计。
- **物理寻路、水域通行与战术闭环**：`RegionGraph` 区域图提示 + 姿态图滚动加权 A*（`w = 1.35`）+ 统一执行器核验移动与预算内编辑；支持水下气穴（门/气泡柱/岩浆块潜行）分阶段换气与船只放/上/划/下/回收渡水闭环；`TacticalFrame` 随启动与 RPC 回执注入有界地形、危害与库存证据；`Encounter` 与 `AutonomyStack` 共用接战、掩护、脱离与恢复判断。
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

`src/` 严格遵循 `contracts <- policy <- body & runner <- daemon <- bridge` 单向无环依赖，由 [`test/fast/architecture-boundaries.test.js`](test/fast/architecture-boundaries.test.js) 静态守护（当前覆盖 118 个源码模块、431 条依赖边）：

| 层级 | 目录 | 职责说明 |
| :--- | :--- | :--- |
| 契约层 | `src/contracts/` | 8 个 MCP 工具 Schema、13 原语签名、20 错误码、协议限额、物品目录、NLP 映射与 20 张 MC 1.20.1 生存知识卡（单源真源） |
| 策略层 | `src/policy/` | 主人/好友/陌生人三档信任注册、斜杠命令审计（`CommandPolicy`）、方块与实体写入护栏 |
| 身体层 | `src/body/` | Mineflayer 适配、763 协议挖掘与键鼠、`ActionTxn`、`itemRef`、通用窗口执行、水下换气与划船导航、战斗 `prep` 连招与生存反射 |
| 执行层 | `src/runner/` | 宿主侧 `acorn` AST 门控、`ShadowRealm` 暖子进程池、8 个 Playbook 与按需拆分的 5 组 Helper |
| 守护层 | `src/daemon/` | 连接状态机、`ActionArbiter`、`MissionSupervisor`（含停滞避让）、`MemoryStore`、`ProjectManager`、本地流水线、`OwnerChat`、游标事件与指标追踪 |
| 桥接层 | `src/bridge/` | Stdio MCP 协议桥、Daemon 自动拉起与无断线重附着、`memory` 离线可读转发、`desktopCompact` 状态增量压缩 |

更完整的架构说明与协议契约见：
- 技术架构说明：[`docs/architecture.md`](docs/architecture.md)
- MCP 工具与脚本契约：[`docs/mcp-and-script-contracts.md`](docs/mcp-and-script-contracts.md)
- 研发治理入口：[`AGENTS.md`](AGENTS.md)

---

## 接口概览

### 8 个 MCP 工具

| 工具 | 读写 | 用途 |
| :--- | :---: | :--- |
| `status` | 只读 | 查看连接/实例状态、找回作业回执、查询 `plan_id` 进度或指标快照 |
| `connect` | 写 | 按本机预设档案幂等连接 Minecraft 服务器 |
| `disconnect` | 写 | 显式退服并停止自动重连 |
| `say` | 写 | 主人优先单行游戏聊天通道（拒绝 `/` 指令与换行） |
| `get_events` | 只读 | 唯一等待与游标事件入口（支持 `wait_mode: "attention"` 与 `decision_needed`/`wait_triggered` 唤醒） |
| `run_script` | 写 | 执行内置 Playbook、多步本地 `pipeline` 或沙箱自定义 JS |
| `stop` | 写 | 取消指定作业/计划，或触发 `StopLatch` 全面停手不断线 |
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

# 验证 Bridge 重载不断服重附着
node scripts/demo-smoke.mjs --offline-only --isolated
```

### 4. 查看实时与历史诊断指标

```bash
# 输出当前 ~/.gemini-ovo/metrics.json 诊断报告
npm run metrics

# 读取仓库内已归档的真实局域网实测记录
npm run metrics -- -f docs/benchmarks/records/2026-11-29-v5-mining-run-10512.json

# 将当前实测与历史基线做增量对比
npm run metrics -- -c docs/benchmarks/records/2026-11-29-v52-home-smelt-combat-4744.json
```

---

## 测试体系与当前验证状态

> **验证范围说明**：V6 现行版本已通过全部静态架构守卫、契约与插件校验、快测、集成测、协议 763 离线闭环仿真（含 9/9 MCP 综合基准）与断连重附着冒烟；**V6 版本的 MC 1.20.1 原版局域网实机复测待执行**，离线仿真成绩不替代真服实测。

| 验证层级 | 命令 | 当前实测结果（V6） |
| :--- | :--- | :--- |
| 契约与生成文档同步 | `npm run check:api` | 7 份生成文档一致通过 |
| 插件清单与字节上限 | `npm run check:plugin` | OK（`playbooks-index` 3,695 B、`api-index` 12,086 B、`companion` 1,346 B、`rules` 2,644 B） |
| 快速单测与架构守卫 | `npm run test:fast` | **1,142 / 1,142** 通过（36 份测试文件，118 模块 / 431 边无环零外部 LLM/TTS；注：满核高并发下个别墙钟寻路断言可能抖动，`--test-concurrency=2` 全通过） |
| 进程联调集成测试 | `npm run test:integration` | **9 / 9** 通过（Bridge + Daemon + Runner 全链路） |
| 协议 763 离线仿真 | `npm run test:offline` | **102 / 102** 通过（9 份仿真测试：含物理闭环、复杂导航、战斗原型、对抗故障、生存剧本与 9/9 MCP 基准；注：与快测并跑时 2 份时间敏感仿真受负载影响，单独复跑均全通过） |
| 端到端离线基准 | `npm run bench:offline` | **9 / 9** 生存目标达成，0 剧本失败，详见 [`docs/benchmarks/README.md`](docs/benchmarks/README.md) |
| 断连重附着冒烟 | `demo-smoke.mjs --offline-only --isolated` | Bridge #2 复用同一 `daemon_instance_id` 无断线通过（8 工具校验通过） |

---

## 真实测试数据与迭代优化成果

项目经历了 **V5 重构 -> V5.1/V5.2 挖矿与流水线演进 -> V5.3 根因攻坚 -> V6 记忆、自主唤醒、泛化操控与水域/社交闭环** 四阶段迭代。仓库已完整留存 **4 份真实 MC 1.20.1 局域网联机实测原始 JSON** 与 **V5.3 离线仿真基准数据**：

| 阶段 / 实测记录 | 环境类型 | 时长 / 作业 | 写确认率 | `mc.move` 异常率 / P95 | 起手延迟 P95 (`lease_to_first_input_ms`) | 关键观察与后续动作 |
| :--- | :--- | :--- | ---: | :--- | ---: | :--- |
| V5 重构首测 (`2026-11-27`) | 真服局域网 | 20m16s / 29 作业 | 94.5% | 40.8% / 16,776.9 ms | 244.06 ms | 跑通原语与状态压缩（66.6%），暴露寻路阻塞与 `out_of_reach` |
| V5 挖铁 64 基线 (`2026-11-27`) | 真服局域网 | 42m06s / 42 作业 | 87.7% | 48.4% / 10,000.3 ms | 2,537.12 ms | 实收 889 掉落物 / 57 矿，暴露 `search_budget`(73)、`write_fence`(10) 与高起手延迟 |
| V5.1/V5.2 挖矿 (`10512`) | 真服局域网 | 1h22m / 59 作业 | **97.8%** | 12.7% 阻塞 / **978.9 ms** | **149.78 ms** | 3,442 次写确认、1,390 挖掘实得、3,946 掉落拾取；但内联 JS 占比过高（55/59）且 `out_of_reach` 446 次 |
| V5.2 回家烧矿遇怪 (`4744`) | 真服局域网 | 18m17s / 14 作业 | 91.9% | 38.1% / 25,000.6 ms | 881.80 ms | 4 次阵亡（9 epoch）、非指令聊天卡滞、战斗薄弱与 `trip_deadline`(5)，直接催生 V5.3 根因改造 |
| V5.3 根因修复基线 | 本地 763 仿真基准 | 9/9 目标 | 100% 离线 | 0 剧本失败 | **195.81 ms**（离线基准） | 解耦读写围栏、重构战斗防御适配与无阻塞闲聊、剔除过度保守预算与 `write_fence` 误判 |
| V6 记忆与泛化闭环（现行） | 本地 763 仿真（待真服复测） | 9/9 目标（1,142 快测） | 100% 离线 | 0 剧本失败 | **217.03 ms**（离线 MCP 基准） | 落地 `memory` 双层记忆/知识卡/唤醒与停滞避让、`itemRef`/窗口泛化/`prep` 连招、水下/划船与三档信任社交 |

完整的测试明细、逐项数据对比、原始 JSON 档案与各版本迭代改造详情见：**[`docs/benchmarks/README.md`](docs/benchmarks/README.md)**。

---

## 目录速览

```text
GeminiOVO/
├── README.md                         # 项目总览与快速开始（本文件）
├── AGENTS.md                         # 研发治理规范与测试门禁
├── docs/
│   ├── architecture.md               # V6 系统架构与内核机制
│   ├── mcp-and-script-contracts.md   # 8 MCP 工具、事件游标、沙箱与 13 原语契约
│   ├── archive/                      # 历史阶段技术规格归档（如 v6-plan.md）
│   └── benchmarks/
│       ├── README.md                 # 测试矩阵、真实局域网数据对比与迭代优化档案
│       └── records/                  # 真实局域网实测与离线基准原始 JSON 数据
├── plugin/                           # Antigravity 插件源码（rules、SKILL、自动生成参考）
├── scripts/                          # 契约生成、插件安装校验、指标报告、冒烟与离线基准
├── src/                              # contracts / policy / body / runner / daemon / bridge
└── test/                             # fast (36) / integration (1) / offline-sim (9)
```
