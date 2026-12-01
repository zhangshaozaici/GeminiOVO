# GeminiOVO 测试体系、真实实测记录与迭代优化档案

本文档完整记录 GeminiOVO 从 **V5 重构 -> V5.1/V5.2 挖矿与流水线演进 -> V5.3 根因攻坚 -> V6 记忆与泛化闭环（含 7556 真服实测） -> V6.1 真服根因修复、前台排队与回合状态机** 的真实测试数据、自动化测试矩阵与关键工程改造。

> **验证范围声明**：
> - `records/` 下前 4 份文件均为 **Minecraft Java 1.20.1 原版局域网真服实机运行** 导出的原始指标快照，未经人为篡改，可直接用 `npm run metrics -- -f <文件>` 复现完整报告。
> - [`2026-12-01-v6-lan-live-issues-7556.md`](2026-12-01-v6-lan-live-issues-7556.md) 为 **V6 首轮 MC 1.20.1 局域网真服实机运行（端口 7556）** 的现场指标摘要与 9 类问题详录（未改动代码纯观察记录）。
> - [`2026-12-01-v61-lan-live-issues-9142.md`](2026-12-01-v61-lan-live-issues-9142.md) 为 **V6.1 MC 1.20.1 局域网真服实机复测（端口 9142）** 的现场指标摘要与 5 类新暴露问题详录（未改动代码纯观察记录）。
> - `records/2026-12-01-v53-offline-bench.json` 为 **V5.3 阶段本地协议 763 离线闭环基准归档**；下方 V6.1 自动化测试矩阵为当前 V6.1 主干在本地自动化与协议 763 离线仿真环境下的实测结果。
> - **V6.1 版本的 MC 1.20.1 原版局域网真服实机复测已执行首轮（端口 `9142`）**，本文档严格区分真服实测数据与离线仿真结果。

---

## 一、归档原始数据与真服记录清单

原始 JSON 快照存放在 [`docs/benchmarks/records/`](records/)，真服问题复盘存放在本目录：

| 归档文件 | 采集日期（UTC / 本地） | 版本阶段 | 环境与场景 | 复现解析 / 查阅方式 |
| :--- | :--- | :--- | :--- | :--- |
| [`2026-11-27-v5-post-overhaul-live.json`](records/2026-11-27-v5-post-overhaul-live.json) | `2026-11-27 02:29` | V5 重构首测 | MC 1.20.1 真服局域网，20m16s 综合生存与容器/采掘实测 | `npm run metrics -- -f docs/benchmarks/records/2026-11-27-v5-post-overhaul-live.json` |
| [`2026-11-27-v5-iron64-final-baseline.json`](records/2026-11-27-v5-iron64-final-baseline.json) | `2026-11-27 11:47` | V5 挖铁基线 | MC 1.20.1 真服局域网，42m06s 挖铁 64 块基线测试 | `npm run metrics -- -f docs/benchmarks/records/2026-11-27-v5-iron64-final-baseline.json` |
| [`2026-11-29-v5-mining-run-10512.json`](records/2026-11-29-v5-mining-run-10512.json) | `2026-11-29 08:09` | V5.1 / V5.2 | MC 1.20.1 真服局域网（端口 `10512`），1h22m 铁/金/钻石矿长时开采 | `npm run metrics -- -f docs/benchmarks/records/2026-11-29-v5-mining-run-10512.json` |
| [`2026-11-29-v52-home-smelt-combat-4744.json`](records/2026-11-29-v52-home-smelt-combat-4744.json) | `2026-11-29 15:54` | V5.2（V5.3 改造前） | MC 1.20.1 真服局域网（端口 `4744`），18m17s 回家烧矿与多怪遭遇实测 | `npm run metrics -- -f docs/benchmarks/records/2026-11-29-v52-home-smelt-combat-4744.json` |
| [`2026-12-01-v53-offline-bench.json`](records/2026-12-01-v53-offline-bench.json) | `2026-12-01` | V5.3 离线基线 | 本地协议 763 端到端离线闭环基准（9 项生存目标 + 流水线） | `npm run bench:offline` |
| [`2026-12-01-v6-lan-live-issues-7556.md`](2026-12-01-v6-lan-live-issues-7556.md) | `2026-12-01 03:53–04:24` | V6 首轮真服实测 | MC 1.20.1 真服局域网（端口 `7556`），31m15s 农耕/制装/下矿/捞遗物实测与 9 类根因记录 | 直接阅读问题单（已在 V6.1 全部修复） |
| [`2026-12-01-v61-lan-live-issues-9142.md`](2026-12-01-v61-lan-live-issues-9142.md) | `2026-12-01 06:38–07:11` | V6.1 真服复测 | MC 1.20.1 真服局域网（端口 `9142`），33m18s 矿洞挖铁/挖金与脚本排队实测及 5 类问题记录 | 直接阅读问题单（暂未修复） |

---

## 二、真实局域网联机实测横向对比（5 轮真服数据）

前 4 列数值直接提取自 `scripts/metrics-report.mjs` 对原始 JSON 的解析输出；第 5 列提取自 [`2026-12-01-v6-lan-live-issues-7556.md`](2026-12-01-v6-lan-live-issues-7556.md) 中 `npm run metrics` 的实测总览（未单列细项以 `—` 标出）：

| 指标项 | V5 首测 (`11-27 02:29`) | V5 挖铁 64 (`11-27 11:47`) | V5.1/V5.2 挖矿 `10512` (`11-29 08:09`) | V5.2 回家烧矿遇怪 `4744` (`11-29 15:54`) | V6 首轮真服 `7556` (`12-01 03:53`) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| 运行时长 (`uptime`) | 20m16.3s | 42m6.1s | 1h22m | 18m16.7s | 31m14.6s |
| 连接代际 (`epoch`) | 1 | 10 | 1 | 9（含 4 次阵亡重生） | 4（含 1 次阵亡重生） |
| 总作业数 (`sync / async / err`) | 29 (21 / 8 / 0) | 42 (30 / 12 / 2) | 59 (30 / 29 / 10) | 14 (8 / 6 / 0) | 87 (74 / 13 / 17) |
| 首窗内完成占比 (`<=25s`) | 72.4% | 71.4% | 50.8% | 57.1% | **85.1%** |
| 作业分布 (`playbook / inline`) | 21 / 8 | 29 / 13 | 4 / 55 | 4 / 10 | — |
| 估算总 Token (`均摊/作业`) | 20,781 (716.6) | 63,953 (1,522.7) | 135,200 (2,291.5) | 27,869 (1,990.6) | 46,399 (**533.3**) |
| 状态增量压缩节省 | 66.6% | 50.6% | 59.6% | 36.3% | 46.0% |
| 写确认率 (`confirmed / partial / unknown`) | 94.5% (222 / 12 / 1) | 87.7% (407 / 52 / 5) | **97.8%** (3,442 / 68 / 8) | 91.9% (68 / 5 / 1) | 93.4% (398 / 17 / 11) |
| `mc.move` 调用 / 异常情况 | 76 / 27 阻 12 偏 | 250 / 120 阻 51 偏 | 1,476 / 187 阻 65 偏 | 42 / 13 阻 5 偏 | 294 / 异常率 33% |
| `mc.move` 耗时 Avg / P95 | 3,419 / 16,777 ms | 1,762 / 10,000 ms | **388.6 / 978.9 ms** | 6,000 / 25,001 ms | — |
| `mc.dig` 调用 / 阻塞 | 56 / 13 | 291 / 43 | 2,475 / 555 | 15 / 9 | —（`obtained=11, uncollected=42`） |
| 实得矿石 / 拾取掉落物 | 3 / 186 | 57 / 889 | **1,390 / 3,946** | 1 / 152 | — |
| `fork_to_ready_ms` Avg / P95 | 4.42 / 53.85 ms | 17.34 / 64.50 ms | 6.27 / 56.77 ms | 24.29 / 78.18 ms | — |
| `action_gap_ms` Avg / P95 | 0.54 / 0.92 ms | 0.51 / 1.36 ms | 0.57 / 1.94 ms | 0.78 / 2.62 ms | — |
| `lease_to_first_input_ms` Avg / P95 | 91.52 / 244.06 ms | 353.00 / 2,537.12 ms | **42.41 / 149.78 ms** | 169.42 / 881.80 ms | — |
| 反射触发 (`total / ok / fail / threw`) | 69 / 68 / 1 / 1 | 46 / 17 / 29 / 9 | 129 / 89 / 40 / 5 | 76 / 62 / 9 / 3 | 108 / 28 / 76 / 3（含 `tier_40` 反复失败） |
| 主要阻塞原因 Top 3 | `out_of_reach`(13), `no_path`(10), `target_missing`(8) | `search_budget`(73), `out_of_reach`(34), `no_path`(20) | `out_of_reach`(446), `air`(133), `no_stance`(80) | `out_of_reach`(13), `paused_by_reflex`(7), `trip_deadline`(5) | `no_path`(47), `search_budget`(17), `move_timeout`(15) |

---

## 三、V6.1 自动化测试矩阵与离线 763 基准结果

### 1. 全量验证门禁（当前 V6.1 主干实测结果）

| 测试套件 / 门禁 | 执行命令 | 文件数 / 用例数 | 结果 | 覆盖重点 |
| :--- | :--- | :--- | :--- | :--- |
| 生成文档一致性 | `npm run check:api` | 7 份生成文档 | PASS | `api.md`、`api-index.md`、`playbooks-index.md` 与 `sense/move/act/items.md` 单源同步 |
| 插件完整性与预算 | `npm run check:plugin` | 清单 + 规则 + 技能 | PASS | `playbooks-index` 3,695 B (`<=4096`), `api-index` 12,086 B (`<=12288`), `companion` 1,346 B (`<=2048`), `rules` 2,671 B (`<=4096`), `SKILL` 3,811 B (`<=4096`) |
| 快速单元测试 | `npm run test:fast`（`--test-concurrency=2`） | 39 文件 / **1,163 用例** | **1,163 PASS / 0 FAIL** | 6 层架构边界（118 模块 / 431 边、8 工具 / 13 原语）、零 LLM/TTS 守卫、V6 全部能力及 V6.1 B1/B2/B3 回归（复活选槽与饮品实证、FIFO 排队与回合态、安全开门/防踩耕地/农耕/配方/开箱/拼大箱等） |
| 进程联调集成测试 | `npm run test:integration` | 1 文件 / **9 用例** | **9 PASS / 0 FAIL** | Bridge + Daemon + Runner 真实跨进程 HTTP/Stdio/ShadowRealm 联调（8 MCP 工具） |
| 协议 763 离线闭环仿真 | `npm run test:offline`（`--test-concurrency=2`） | 9 文件 / **102 用例** | **102 PASS / 0 FAIL** | 物理闭环、复杂导航、自适应挖矿、战斗原型、生存剧本、包重放复现、对抗故障注入、9/9 MCP 基准 |
| 端到端离线基准 | `npm run bench:offline` | 9 项综合目标 | **9 / 9 PASS** | `travel`、`produce`、`gather`、`farm`、`respawn-wade`、`owner-chat`、`stderr-stress`、`cave-home-smelt`、`drop-recovery`（V6.1 离线基准估算总 Token `6,512` / 均摊 `500.9`，`lease_to_first_input_p95_ms = 190.6 ms`） |
| 重载不退服冒烟 | `node scripts/demo-smoke.mjs --offline-only --isolated` | Bridge #1 -> #2 重附着 | PASS | Bridge 重启后复用同一 `daemon_instance_id`，游戏会话不掉线（8 工具校验通过） |

### 2. V5.3 端到端离线 763 基准关键数值（`2026-12-01-v53-offline-bench.json`）

| 指标 | V5.3 离线实测值 | 说明 |
| :--- | ---: | :--- |
| 综合目标达成 (`objectives_completed`) | **9 / 9** | `playbook_failures: []`（0 失败） |
| 估算总 Token / 均摊每作业 | **6,486** / **498.9** | `actual_flushed_utf8_bytes = 26,576 B`，`mcp_calls = 27`，`recovery_lookups = 0` |
| 起手延迟 P95 (`lease_to_first_input_ms`) | **195.81 ms** | 暖 Worker 复用 + 去冗余起手校验 |
| `gather` 挖掘密度 | 216 digs / 297 APIs | 挖掘动作占总调用 72.7% |
| 误判取消 / 误抢占 | **0** 溺水误取消 / **0** tier30 误抢占 | `false_drowning_cancellations = 0`, `false_tier30_preemptions = 0` |
| 主人闲聊与实况快答 | **0** 阻塞延期 / **2.62 ms** P95 | `owner_chat_deferrals = 0`, `tier1_factual_count = 2`, 0 原始错误码泄露, 0 重复回复 |
| V5.3 关键纯 Playbook 旅程 (`v53_journeys`) | **0 内联 JS** / 2 条 `pipeline` | 深层 `y = -56` 出洞回家熔炼 `smelted = 3`，重生后同维找回 `recovered = 3`，边界态（`missing_home` / `cached_stale` / `drop_vanished` / `collected_by_other` / `break_budget_exhausted`）全部命中预期 |

---

## 四、各阶段问题诊断与迭代优化成果

### 阶段 1：V5 架构重构与挖铁 64 基线（`2026-11-27`）
- **实测痛点**：
  - `lease_to_first_input_ms` P95 高达 `2,537.12 ms`，单次动作前查验与冷启动开销明显；
  - `mc.move` 异常率达 `48.4%`（`search_budget` 73 次、`out_of_reach` 34 次、`no_path` 20 次、`write_fence` 10 次）；
  - 作业均摊 Token `1,522.7`，`mc.dig` 写确认率 `87.7%`。
- **关键优化**：
  - 引入暖 Worker 子进程池与 `desktopCompact` 状态增量压缩；
  - 梳理 8 个通用 Playbook 与按需拆分的 5 组 Helper（`core`/`box`/`mining`/`container`/`craft`）；
  - 引入 `RegionGraph` 区域图提示与滚动加权 A*。

### 阶段 2：V5.1 / V5.2 长时挖矿与流水线演进（`10512` -> `4744`，`2026-11-29`）
- **10512 实测成效**：
  - 连续 1h22m 无掉线（`epoch = 1`），完成 3,442 次服务端确认写入，写确认率提升至 **97.8%**；
  - `mc.move` 平均耗时从 `1,762 ms` 降至 **`388.6 ms`**（P95 从 `10,000 ms` 降至 **`978.9 ms`**）；
  - `lease_to_first_input_ms` P95 从 `2,537.12 ms` 降至 **`149.78 ms`**，`action_gap_ms` P95 稳定在 **`1.94 ms`**；
  - 累计真实掘获 1,390 块、拾取 3,946 个掉落物。
- **10512 与 4744 暴露出的深层根因**：
  1. **Playbook 复用不足与高内联 JS 依赖**：10512 中 55/59 作业仍写内联 JS（4744 中 10/14），触发 446 次 `out_of_reach` 与 1,796 个垃圾重复拾取；
  2. **4744 战斗与遇怪生存脆弱**：18m17s 内发生 4 次阵亡（9 epoch），空手或遭遇苦力怕/骷髅/围殴时决策与撤退/格挡联动不足；
  3. **寻路与工作面几何脱节**：4744 中 `mc.move` 异常率回升至 `38.1%`（P95 `25,000.6 ms`，5 次 `trip_deadline`），`mc.dig` 15 次调用有 9 次 `out_of_reach`；
  4. **过度防御与阻塞链条**：非指令闲聊/鼓励会阻塞或推迟前台作业；写围栏未区分“只读几何不确定”与“排他写锁”；多个 Playbook 预算预留过紧导致提前切段。

### 阶段 3：V5.3 根因攻坚与去过度防御收敛
围绕 4744 实测暴露的 4 类根因完成系统级改造，并在独立 Review 后针对性剔除了过度防御性代码：

1. **启动与回执链路降噪（`daemon-core` / `protocol` / `script-runner` / `owner-chat`）**
   - `PlacementVerifier` 解耦只读几何不确定性与排他写锁，破块入站确认后立即放行；
   - `classifyReceipt` 精确区分干态未发包 `write_fence` 与真实发包未知写入；修复 `script-runner.js` 对干态 `write_fence` 误标 `effects: unknown` 的缺陷；
   - `OwnerChat` 将鼓励、闲聊与非指令问话彻底从作业准入阻塞中剥离，仅新指令/纠偏触发软让渡，实况有证据时本地快答；
   - `waiting_for_body` 在不可抢占反射期间保留作业 ID 与原请求，清场后本机自动发放租约续作，免去外脑重复重提；
   - 强化 `run_script.pipeline` 本地多步编排与 `$ref` 实证传递，支持无内联 JS 完成出洞回家烧矿与重生遗物核验找回。

2. **寻路与工作面几何根因修复（`navigation/` / `mineflayer-driver`）**
   - 统一工作面几何（`work-geometry.js`）修正边界方块（含草/矮方块）可够判定；
   - 修复单格 `PillarUp` 顶替草/雪及 `1x1 DigAndPillar` 顶板约束，同时保留多格垫高必有落脚出口（`pillarOutlet`）的真实安全不变量；
   - 调优 `approachBlock` 牵引半径（`5 -> 8`）与超时上限（`2500 -> 5000 ms`），减少远距临近掘进的假性 `out_of_reach`。

3. **战斗与防御反射重塑（`combat/` / `autonomy-stack` / `mineflayer-driver`）**
   - 新增 `defense-adapter.js` 统一 `Encounter`（近战/远程/自动）与 `AutonomyStack` 的威胁评估：能打则接战、远程弹道解算与举盾格挡、空手/围殴或低血优先 `take_cover` / `break_contact` 安全脱离并进食恢复后再战；
   - 修复 `_applyDefensePlan` 丢弃 `shield_block` 派发与 `awayFrom` 纯退避路径问题，并补齐远程弹药扣减回执与 `collectedByOther` 拾取归因。

4. **去过度防御收敛（Review 后定向精简）**
   - 放宽 `travel` 野外默认编辑预算（`16/16 -> 32/32`）与 `core-helpers` 临近放置额度（统一为 `16`），严格保留 `route: "safe"` 零编辑与显式 `0` 预算尊重；
   - 精简 `gather` 冗余安全余量（`nearLimit` 由 `(8,16)/(5,8)/(4,8)` 收敛至 `(2,4)`，并对齐 `sweepDrops` 边界防偷跑）、野外接近超时由 `8s` 提至 `15s`、微漂移批中断阈值由 `0.25` 放宽至 `1.0`；
   - 放宽 `foregroundCalmGate` 视线范围（近战 `4.5 -> 6`，远程 `12 -> 16`），减少战斗中的无效卡顿。

### 阶段 4：V6 记忆、自主唤醒、泛化操控与水域/社交闭环（含 7556 首轮真服实测）
在守住六层单向依赖、13 原语不扩容与服务端实证底线的前提下，落地 B1–B3 三批里程碑（完整设计规格已归档至 [`docs/archive/v6-plan.md`](../archive/v6-plan.md)）：
1. **双层记忆与自主唤醒（B1）**：新增第 8 个 MCP 工具 `memory`、原子双层持久化 `MemoryStore`（`worldKey` 隔离 + tombstone 防复活）、20 张 MC 1.20.1 生存知识卡、`ProjectManager` 里程碑与 `decision_needed`/`wait_triggered` 边沿唤醒，以及 `MissionSupervisor` 3 次停滞指纹避让（`stall_deferred`）。
2. **精细物品、窗口泛化与原子连招（B2）**：引入带代际/附魔/耐久校验的 `itemRef`；`mc.window` 补齐 `inspect_slots` / `slot_options` 与手工摆槽 `place_recipe`；`mc.attack` / `mc.use` 支持单写租约检查点 `prep` 连招。
3. **水下换气、划船渡水与三档社交（B3）**：扩展 `breath-plan` 识别水下门/气泡柱/岩浆块潜行，落地 `water-and-boat.js` 与 `travel(boat/swim)` 船只渡水回收闭环；引入 `friends` 白名单三档信任（`owner` / `friend` / `stranger`）、多人聊天去重缓冲与物资承诺实证核销。
4. **7556 首轮真服实测暴露问题**：`2026-12-01` 在 MC 1.20.1 局域网（端口 `7556`）实机运行 31m15s、87 作业，均摊 Token 降至 `533.3`、首窗完成率升至 `85.1%`，同时暴露出复活选槽致吃喝失效与 `tier_40` 反射循环、火把绕烧木炭、麦田漏收踩坏、关门寻路 `no_path`、快答误吞换装指令等 9 类根因（详录见 [`2026-12-01-v6-lan-live-issues-7556.md`](2026-12-01-v6-lan-live-issues-7556.md)）。

### 阶段 5：V6.1 真服根因修复、前台 FIFO 排队与回合状态机（现行版本）
针对 7556 真服问题单全部 9 类根因与前台调度痛点，分三批落地修复并新增 3 份专项回归测试套（完整规格已归档至 [`docs/archive/v6.1-root-cause-and-queue-turn-plan.md`](../archive/v6.1-root-cause-and-queue-turn-plan.md)）：
1. **吃喝同步、开门与反射根治（B1）**：复活进服前强制下发 `held_item_slot` 绕开 Mineflayer 同值早退；将 `potion`、`milk_bucket`、`honey_bottle`（加入 `ALWAYS_EDIBLE_FOODS`）纳入 `actionTxn` 槽位消耗实证；`tier_40` 进食反射携 `prep` 装备并增加连续失败指数退避（8s -> 20s -> 45s）与残血安全补食水位；同块传 `want.block + want.props` 自动归入门类原位交互；水下逃生优先近岸侧移、洞穴战斗提前举盾回血；收紧 `owner-chat` 装备查询边界防止误吞副手切换指令。
2. **前台有界 FIFO 排队、流水线热更新与回合状态机（B2）**：前台忙时新 `run_script` 入队 FIFO（上限 6、`state: "queued"`），异常/`unknown`/主人新指令自动置 `queue_paused` 支持排查后 `queue: "resume" | "clear"`；运行中/排队中 `pipeline` 均支持带 `expected_rev` 乐观锁与 `activeIndex`/`finishing` 竞态防护的 `append`/`revise`；`run_script` 可附带每回合 `intent`/`reason`，`<runtime_state>.turn` 与异步 `decision_needed` 解耦；放块/种植优先核对 `activeSlot` 消除背包增量滞后一帧。
3. **跨模块自然移动与农耕/制作/勘查/契约收敛（B3）**：`route: "safe"` 默认允许开关木门/栅栏门（仍守零破放块），导航与跑酷全局禁止跳落踩踏 `farmland`；`tend` 解除 `radius <= 7` 截断、自动兼容作物/耕地层并跳过水格与非耕地；`produce` 优先直用现成煤炭并经 `mc.window(craft)` 透传 `recipe` 过滤；`survey(inspect: true)` 可达凑近开箱并报 `inspectReason`；`place` 并排箱子自动对齐朝向拼大箱；`travel` 长途动态放大超时；`gather(recoverDrops)` 支持 `deathPos`/`anchor` 及受阻前扫尾掉落物；`mc.look` 支持单轴转头，文档契约冲突清零。

---

## 五、后续实机验证与对比指引

在本地启动 Minecraft Java 1.20.1 局域网世界完成 V6.1 实机复测后，可直接运行以下命令生成与 `4744` 基线的全指标对比，并将新快照归档到 `docs/benchmarks/records/`：

```bash
npm run metrics -- -c docs/benchmarks/records/2026-11-29-v52-home-smelt-combat-4744.json
```
