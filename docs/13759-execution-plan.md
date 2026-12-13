# GeminiOVO 13759 根因重构执行计划

> 制定日期：2026-12-13 · 代码基线：`main@0acee4b`（保留当前工作树既有本地改动，不回退）
> 关联证据：[交接报告](../HANDOFF-13759-RCA.md) · [水中保命与全景复盘](13759-rca-and-optimization.md) · [木屋施工与战斗复盘](13759-building-and-combat.md) · [现场证据 JSON](13759-evidence.json)

## 0. 核心重构原则（防补丁化红线）

本计划针对 `13759` 暴露的四类**结构性病灶**一次性收口，而不是按报错清单逐条打补丁：

1. **单一真相源 + 缺数据默认拒放（Fail-Closed）**：呼吸/水域安全全库只保留 1 个权威裁决模块；蓝图“检查”和“切片执行”共用 1 个阶段规划器；区块未加载、氧量缺失/过期、找不到空气出口一律视为不安全，禁止返回 `Infinity` 或默认放行。
2. **模式级监管器替代单次动作租约**：身体控制权按运行模式（`NORMAL` / `VITAL_RECOVERY` / `COMBAT_DEFENSE`）持有，危险未拿到稳定恢复证据前绝不释放模式锁，彻底封死前台任务插队和反向抢占后门。
3. **阶段门禁 + 单调进度检查**：蓝图强制按依赖阶段推进（地基验收完才封墙）；寻路、水下脱险、近战追击统一按固定时间窗检验真实进度，无进展立即切换策略或交出最小阻塞清单，禁止空烧全额超时。
4. **入口硬拦截 + 真实包装层 TDD**：所有跨层契约、取消竞态、回执与仲裁改动必须先写失败回归测试（经过真实 `validateCapabilityArgs` / `abortable` / `DaemonCore` / `ActionArbiter`），每阶段通过 `npm run ci` 再推进下一阶段。

---

## 阶段一：止血、清主线程噪声与补全因果可观测性

**目标**：消除 367 MB 同步废弃日志对主线程的拖累、锁死 `13759` 历史基线、解决 `forcedMove` 毫秒级风暴，并让后续真服测试能直接看清真实死因与性能分桶。

### 1.1 具体改动清单
| 编号 | 目标文件 | 具体改动 |
|---|---|---|
| W1-1 | `src/body/inventory/pickup.ts`（L624–636） | 移除 `onEntityMoved` 中对 Mineflayer 废弃属性 `e.objectType` 的访问，改用 `e.name === 'item' \|\| e.type === 'object'`（或等价受支持字段），彻底消除 43,881 次/场、367 MB 同步堆栈告警。 |
| W1-2 | `src/body/navigation/executor.ts`（L255–262）、`src/body/navigation/engine.ts`（L249–255）、`src/body/protocol/bot-event-bridge.ts` | 1) 在 `forcedMove` 入口记录入站位姿差、监听器数量与物理 tick；同一执行器同 tick 等价位姿纠偏只立即执行首次失效与清输入，合并重复重算与重复日志（保留最终位姿与合并计数），不同位置/危险变化/新写入阶段立即重验。<br>2) 核查 Mineflayer `physics.js:377` 在 `position` 包中将 `bot.entity.height` 强置 `1.8` 对低顶游泳姿态的副作用，在体态采样中不盲信被重置的裸高度。 |
| W1-3 | `src/body/protocol/event-bridge-entities.ts`、`src/body/reflex/reflex-vital-plan.ts`、`src/daemon/core/session-coordinator.ts`（L576–619） | 在本体生命期内保留最近 N 条入站伤害环形记录（伤害类型、来源实体、时间戳、血量变化、epoch），采样时不再清空原始伤害历史；`death` 事件将服务端真实伤害归因与 `lastActionIssue` 分字段独立记录，无证据时显式写 `unknown`，不再用 `paused_by_reflex` / `INTERRUPTED` 冒充死因。 |
| W1-4 | `src/daemon/metrics-tracker.ts`（L662–681）、`src/daemon/receipt-projector.ts`（L272–293）、`scripts/` | 1) 将 `sent_unknown` 与“已发送但明确中断且效果已确认/部分确认”的移动分账，避免污染真实未知回执统计。<br>2) `mc.move` 指标按 `work:place / work:dig / to / entity / swim / escape` 分桶，补齐 `planId / goalHash / expanded / cpuMs / waitMs / subCause`。<br>3) 新增一键归档脚本（如 `npm run metrics:archive -- <tag>`），自动把当前 `~/.gemini-ovo/metrics.json` 归档到 `metrics-history/` 并保留 `13759` 快照。 |
| W1-5 | `src/body/world-query/index.ts`（L1494–1546） | 给半径大扫描（`mc.find:blocks`）补充近到远分段让出与取消检查，记录最大连续同步段时长，避免 1.3s–1.8s 长尾阻塞事件循环。 |

### 1.2 先写失败测试（TDD）
- `test/unit/pickup-nav-prescreen.test.js`：构造带废弃 `objectType` getter（触发计数/告警）的非掉落实体 `entityMoved` 事件，断言零次触发 `objectType` 读取且掉落物拾取唤醒不退化。
- `test/unit/wave1-perf-and-dig-invariants.test.js`：向同一活跃执行器在单 tick 内注入 30 次同位姿 `forcedMove`，断言只触发 1 次等价重规划与 1 条汇总日志，但不同位置包立即触发重验；另测 `death` 事件保留最近入站伤害源而非被 `paused_by_reflex` 覆盖。

### 1.3 阶段验收
- 执行 `npm run ci` 全绿；`13759` 指标已归档至 `metrics-history/`；`daemon.log` 零 `entity.objectType is deprecated` 输出。

---

## 阶段二：单一呼吸真相源 + 模式级保命与战斗仲裁器

**目标**：根治 7 次死亡（3 次洞湖溺亡 + 4 次战斗死亡），消灭 15 处自算氧气分叉、1.2–1.7 秒溺水插队空档、`yieldCombat` 反向抢占、进食尾段被打断和 8 秒空等战斗超时。

### 2.1 具体改动清单
| 编号 | 目标文件 | 具体改动 |
|---|---|---|
| W2-1 | 新建单一权威模块 `src/body/reflex/breath-authority.ts`（或收编进 `src/body/reflex/breath-plan.ts`），并清理 `src/body/world/work-quote.ts`、`src/body/navigation/dig-admission.ts`、`src/body/protocol/dig-763.ts`、`src/body/navigation/locomotion.ts`、`src/body/reflex/driver-reflex-observer.ts`、`src/body/autonomy-stack.ts` | **统一唯一呼吸裁决器**，对外只暴露 `evaluateBreathSafety(ctx) -> { verdict: 'allow' \| 'return' \| 'trapped' \| 'unknown', reason, airTicks, marginMs, firstBreathMs, exitPlan }`：<br>1) 统一使用原始 `air_supply`（tick 换算 `× 50 ms`），彻底删除 `dig-763.ts` 中 `oxygenLevel * 1000` 冲突换算。<br>2) 全面 **Fail-Closed**：`!block.loaded` 不得判为“未浸水”；`airSupply` 与 `oxygenLevel` 缺失不得返回 `Infinity`；找不到空气返回 `no_exit` 而不是让 `airMs - Infinity = -Infinity` 绕过 `Number.isFinite(margin)` 检查；`autonomy-stack.ts:694-695` 删除 `no_op + null air => resolved` 放行分支。<br>3) 拆开“最快无需写入首次换气时间”“完整路线总耗时”“稳定恢复判据”三个量；普通潜水作业（挖、移、放、捡、等）全部走同一准入，余量须扣除接近+作业+写回执尾延迟+返程+接管安全裕度（不再硬写 900ms）。<br>4) 其余 10+ 处调用点全部删除自算阈值，改为消费 `evaluateBreathSafety`。 |
| W2-2 | `src/daemon/action-arbiter.ts`、`src/daemon/reflex-orchestrator.ts`（L523–585）、`src/daemon/job-queue-manager.ts`、`src/daemon/queue-execution.ts`（L46–70） | **建立模式级监管器（Runtime Assurance + 滞回）**：<br>1) 在 Daemon 引入绑定 `epoch + dimension + stopGeneration + incidentId` 的持久危险状态 `activeHazardMode`（不随单次 `mc.move` 超时或释放租约而清除）。<br>2) 前台启动、预留、排队、恢复、只读观察脚本在真正获权前全部经过同一准入检查：只要 `activeHazardMode` 未由 Body 给出**滞回恢复证据**（连续 ≥5 tick 眼部可呼吸 + 氧量回升/满值 + 站稳或稳定漂浮，仍在水中再入水需 ≥270/300 ticks），一律阻止 `Tier 50` 获权（零插队空档）。<br>3) 将“释放身体控制权/按键隔离”与“子进程退出及日志落盘”解耦，消除撤旧任务到保命获权 1.0–1.5 秒尾延迟。<br>4) 删除 `queue-execution.ts:66` 的 `yieldCombat: true` 反向让权后门，统一按优先级与安全交接点仲裁，消灭前台新任务反复抢占 `Tier 30` 战斗。 |
| W2-3 | `src/body/reflex/vital-exit-runner.ts`、`src/body/v5/move-executor.ts`、`src/body/navigation/water-buoyancy.ts`、`src/body/navigation/water-locomotion.ts`、`src/runner/playbooks/travel.js` | 1) 逃生执行器加**单调进度检查**：每 4–6 tick 检查到最近空气点的距离、有效位移与氧量趋势；顶住岩顶即使 `forcedMoves === 0` 也连续两窗无进展即切横游/换出口/受控单格破口，不再傻等到 4–9 秒超时。<br>2) 每次重算和收尾均读取最新姿态与当前活动计划，不再读初始 `plan`；把受限气室（`water_air_pocket`）纳入统一首次换气判据，再由后续阶段引导上岸。<br>3) 将空闲浮力、水中等待、观察、开窗统一纳入当前身体控制者的呼吸维持责任，避免任务结束或观察空档自动下沉；过期 `epoch` 的迟到救援脚本在派发前按 `notSent` 丢弃。 |
| W2-4 | `src/body/combat/defense-planner.ts`、`src/body/combat/encounter.ts`（L396–499）、`src/body/reflex/reflex-defense-plan.ts`、`src/body/autonomy-stack.ts`（L1684–1716） | 1) 进食与战斗统一在一个生存状态机内仲裁：当进食已过半且无即刻致命伤害/失氧时保护进食完成，不再被 `Tier 30` 强行 `aborted_clean`；低血量面对远程风筝（如骷髅）优先撤离/找掩体而非硬追 8 秒。<br>2) 给 `encounter.ts` 加上有效进度检查（距离缩短 / 视线打开 / 确认命中），横向空走不再刷新停滞计时；连续 2 窗（约 1.2–2 秒）无进展立刻撤回安全点或结束接触，并保留原始失败细因而非全部吞成通用 `BLOCKED`。 |

### 2.2 先写失败测试（TDD）
- `test/unit/vital-aquatic-escape.test.js`：
  1. 经 `validateCapabilityArgs -> mc.dig -> abortable`：无空气出口（`Infinity`）、区块未加载、氧量缺失、以及“60 ticks 中途落水 2000ms 挖掘”四类场景必须在发送前全部拒绝（`notSent`）。
  2. 复现第 464 步洞湖剖面（Y23–25 岩顶封堵、横移 1 格即有空气）：在 `forcedMoves === 0` 条件下，不空等到超时即横游换气，且仅在连续可呼吸+回氧证据成立后解除危险模式。
- `test/unit/reflex-preemption-and-drain.test.js` & `test/unit/daemon-queue.test.js`：
  1. 经真实 `DaemonCore` + `ActionArbiter` 复现第 5/6 次死亡时序：第一次保命超时后立刻提交普通观察任务，断言危险解除前普通任务获权次数为 **0**，下轮保命在无在途写时 ≤200ms 内接管；重生后旧 `epoch` 救援脚本返回 `notSent`。
  2. 经真实队列执行路径：战斗进行中提交普通 `run_script`，断言不再触发 `yieldCombat` 反向抢占。
- `test/unit/wave2-combat-reflex-invariants.test.js`：
  1. 进食剩最后 500ms 且非致命伤时不被 `Tier 30` 抢断；
  2. 隔墙/风筝无进展目标在 2 秒内早退并上报原始细因，不卡满 8 秒 `BLOCKED`。

### 2.3 阶段验收
- `npm run ci` 全绿；所有上述回归测试在改代码前均能稳定复现失败（红→绿证明）。

---

## 阶段三：蓝图阶段门禁与施工寻路一体化重构

**目标**：彻底解决“未补地基先封墙”“检查与执行说两套话”“施工 83.9% 时间烧在 `plan_wall`”与“手写屋顶偏离原图”四大建造病根。

### 3.1 具体改动清单
| 编号 | 目标文件 | 具体改动 |
|---|---|---|
| W3-1 | `src/daemon/blueprint-manager.ts`（L116–151, 247–262, 615–655, 787–895）、`src/daemon/mission-blueprint-slicer.ts`（L20–96） | 1) 抽离统一的只读规划函数 `selectNextBlueprintPhase(world, bp, opts)`，让 `blueprint.inspect` 与 `planNextSlice` **共用同一套阶段决策**，彻底消除界面提示 `scaffold_place` 而执行却卡 Y72 的分裂。<br>2) 实施严格**依赖阶段门禁**：`地基验收（Y=origin.y） → 承重/门洞/外墙 → 登高脚手架 → 屋檐/屋脊 → 门与火把装饰 → 拆临时支撑 → 最终验收`。地基存在硬冲突或缺失时，严禁提前封盖其正上方墙体。<br>3) 修复 `mission-blueprint-slicer.ts` 丢失 `replaceMismatched` 的问题，限定替换权限仅作用于用户显式授权的目标格，绝不扩散到临时脚手架、容器、工作台或图外玩家建筑。<br>4) 修复 `blueprint-manager.ts:127` 读 `slotSnapshot().items` 而 `driver-world.ts` 返回 `slots` 的契约错位，统一使用同代次权威槽位账本（区分永久建材、临时脚手架、已回收）。<br>5) 拆分 `needsLevel`、`hardConflicts`、`sliceRemaining`、`blueprintRemaining` 与前 2 个冲突格坐标/实物/期望，不再用单一 `remaining` 或 `lastReason` 误导调用方。 |
| W3-2 | `src/body/navigation/goals.ts`（L409–450, 988–1021, 1247–1364）、`src/body/navigation/planner.ts`、`src/runner/playbooks/place.js`（L225–560） | 1) **先筛可点击面再寻路**：在批量目标（≤32 格）进入 A* 前，先用几何视线、可点击支撑面、门上下半部、实体占位、呼吸安全筛掉无合法站位的格子；无站位直接返回阻塞格和遮挡坐标，不送进 `1500ms` 全局搜索。<br>2) **覆盖优先驱动**：当 `mc.move(work)` 已到达可施工当前批次中任意独立合法格的站位时，先完成该站位覆盖的所有格子，再重算剩余集合，不再死磕原先随机挑中的首格。<br>3) **分级预算 + 区域无进展计时**：近距站位先给 20–40ms，局部修补 80–150ms，有进展才升级全局预算；同一区域跨重试与反射共享 5 秒无进展熔断，并按地形版本短缓存永久遮挡/失败面（方块变化、实体移开、纠偏、换装备、换 epoch 立即失效；`search_budget` 绝不缓存为永久不可达）。<br>4) **蓝图差异导出能力**：允许按层/按区从原蓝图直接导出剩余未完成格与朝向属性，禁止 AI 手抄几十个屋顶坐标偏离原图。 |

### 3.2 先写失败测试（TDD）
- `test/unit/blueprints.test.js`：
  1. 注入第 657 步 `cabin_home` 参数与 49 处地坪占用：断言未清地基前不生成 Y73–75 封墙切片；`inspect` 与 `planNextSlice` 返回同一阶段；显式 `replaceMismatched: true` 正确透传至指定目标格但不动工作台/箱子；`slotSnapshot().slots` 正确计入库存。
  2. 注入第 806 步观测（8 处墙下地基缺口 + 2 处硬冲突）：断言外圈可达时优先施工可达面，不可达时 5 秒内产出精确阻塞格清单与前置条件，不重复 8 次撞满 `plan_wall`。
- `test/unit/cross-boundary-fidelity.test.js`（或新建 `test/unit/place-progress-and-work-goals.test.js`）：
  - 经 `validateCapabilityArgs -> mc.move(work) -> place`：首格被挡、同批另 3 格可放时先完成 3 格再处理阻挡格；相同地形版本下不重复满预算搜索；方块变化后缓存正确失效。

### 3.3 阶段验收
- `npm run ci` 全绿；回放 `13759` 建房同构场景时，单轮 `plan_wall` 从 45 次压至 ≤15 次，原图 235 格属性/朝向零偏离。

---

## 阶段四：高频剧本闭环、契约硬拦截与载荷/交互瘦身

**目标**：把内联手写 JS 占比从 `41.8%`（64/153）压回 `≤15%`（逼近 `4271` 零内联水平），消灭 `inventory_unobserved` 死锁、`held:tap` 100% 未知回执、`quickMove` 空槽连刷、反复 `BAD_ARGUMENT` 与 `stderr` 膨胀。

### 4.1 具体改动清单
| 编号 | 目标文件 | 具体改动 |
|---|---|---|
| W4-1 | `src/daemon/mission-objective-accounting.ts`（L715–755）、`src/body/inventory/player-slots.ts` | 当 `slotSnapshot().stale === true` 且处于同 epoch、无挂起写入、光标安全时，管线入口自动执行一次有界窗口/槽位重同步并等待真实服务端全量包再核算，不再连续 3 次 2ms 秒拒 `inventory_unobserved`；若确实无法同步，报错 `hint` 直接给出恢复动作。 |
| W4-2 | `src/contracts/`（capability 校验层）、`src/body/v5/held-use.ts`（L674–760） | 在参数校验层硬拦截“手持可放置方块 + 对准方块面 + `via: 'held'` 点按”的误用（`notSent`），错误 `hint` 直接指向 `via: 'block'` / `place` 剧本，从根上消灭 `held:tap` 3/3 `missing_server_receipt` 与假 `UNCONFIRMED_EFFECT`；保留合法手持交互（食物、工具、打火石等）。 |
| W4-3 | `src/runner/playbooks/gather.js`（L595–630） | 修复打猎模式：对逃跑的被动生物，按实体 ID 重观测并在安全且距离有改善的前提下有界追击贴近再 `mc.attack`（仍排除玩家、驯服宠物、命名实体，入危险水域/越界/无进展立即退出），以真实击杀与掉落入包核算，替代 10 次手写打猎 JS。 |
| W4-4 | `src/runner/playbooks/produce.js` | 为 `produce` 增加**多炉编组（furnace bank）与安全收取/拆炉回收**步骤：按炉位记录坐标、投入与预计完成时间轮转存取；每次开窗先核验窗口 ID 与真实非空槽位，绝不盲点空槽（消灭 `21/24` `empty_slot`）；确认全部取空且关窗后再按需回收熔炉。 |
| W4-5 | `src/contracts/playbooks.ts`、`src/daemon/core/mcp-tool-router.ts`、`src/daemon/core/state-sync.ts`、`src/daemon/runtime-state-tracker.ts`、`src/daemon/receipt-projector.ts`、`plugin/skills/play-minecraft/references/playbooks-index.md` | 1) **契约前移**：`pipeline.revise` 与 `start/resume` 分支在 MCP schema 阶段即声明互斥字段；`travel` 对 `overland` 与 `intent` 配对校验给明确修正提示；`mc.window:craft` 先核材料与 3×3 工作台距离并返回精确缺项。<br>2) **高频只读投影与回执瘦身**：给 `status / survey / blueprint` 提供轻量字段投影（位置、目标物品数、前 3 候选、阻塞格、精简呼吸状态），替代 22 次纯只读内联 JS；仅在入水/风险等级变化/接管/恢复时附加呼吸状态，不逐 tick 推送；折叠 `stderr` 同类重复行，成功回执省略全零空结构。<br>3) **聊天中断指标与策略校准**：区分“闲聊到达时忙不忙”与“是否真因闲聊让权”，保持闲聊零打断、明确指令安全点让权、主人喊停立即执行。<br>4) **文档最小化同步**：仅把不可通过 schema 表达的高频注意点浓缩进 `playbooks-index.md`，不膨胀常驻 `AGENTS.md`。 |

### 4.2 先写失败测试（TDD）
- `test/unit/wave4-runner-gather-invariants.test.js`：模拟受击后外逃 6 格的牛/羊，断言 `gather` 能有界追击并完成击杀拾取；逃入深水或卡住时安全早退。
- `test/unit/fence-reconcile-and-smoothness.test.js` & `test/unit/contracts-policy.test.js`：
  1. 关窗留脏态后启动管线：断言自动有界同步成功后继续执行，不秒抛 `inventory_unobserved`；存在未决写入时不跳过校验。
  2. `mc.use({ via: 'held', ... })` 放置工作台/熔炉：断言在 `validateCapabilityArgs` 阶段即被 `notSent` 拦下并返回 `place` 指引。
  3. 多炉收取遇到空炉时点击 `quickMove` 次数为 **0**。
- `test/unit/bridge.test.js` / `test/unit/mcp-guide-and-setup.test.js`：`pipeline.revise` 传冲突字段返回清晰分支错误；精简回执可无损还原已确认量、未知写入、游标与恢复原因。

### 4.3 阶段验收
- 执行完整 `npm run ci`（构建、静态校验、插件校验、全量单元测试、MCP 离线验证）全部通过。

---

## 阶段五：Minecraft Java 1.20.1 原版局域网真服验收矩阵

所有代码阶段通过离线 `npm run ci` 后，在原版 Minecraft Java 1.20.1 局域网按固定副本执行对照验收（**不以离线单测替代真服验收**）：

| 验证场景 | 样本量 | 硬性通过门槛 |
|---|---|---|
| A. 浅滩 / 斜岸 / 开阔深水静置（含等待、观察、开窗、持物） | 各 60 秒 | 零无故下沉、零乱跳误触发保命 |
| B. 低顶岩洞水湖（复现 `13759` Y21–28 剖面）+ 险情中提交普通观察任务 + 迟到旧 epoch 救援 | ≥10 次可逃生水域 + ≥30 次高风险边界 | 可达水域 **0 溺亡**、危险期间前台插队 **0 次**、无在途写接管 P95 **≤200 ms**、旧 epoch 写入 **0 次**、未知自动重放 **0 次** |
| C. 同一 `7×7 cabin_home` 蓝图（含初始 49 处地坪占用、白天/夜晚/临水三组） | 每组 ≥5 次 | 地基验收前封墙 **0 次**、235 格最终服务端核验一致、单轮 `plan_wall` 从 45 降至 **≤15**、非紧急施工中断后 **≤2 秒** 恢复有效施工或产出精确阻塞格 |
| D. 60+ 分钟综合生存长跑（砍树+追猎+下洞挖矿+三炉烧炼+建房+高频主人聊天） | ≥2 场 | 内联 JS 作业 **≤20%**（向 0 靠拢）、剧本步骤失败率 **≤20%**（原 34.4%）、Mission 升级率 **≤8%**（原 19.0%）、空槽点击 **0 次**、误用 `held:tap` 放块 **0 次**、相同负载估算 MCP Token 降幅 **≥20%**（≤103k）、主人回复 P95 **≤15 秒** |

---

## 执行边界与交付说明

- **本轮只落盘计划，未修改任何 `src/`、`test/`、`plugin/` 或 `~/.gemini-ovo/` 文件**。
- 实施时严格按 **阶段一 → 阶段二 → 阶段三 → 阶段四 → 阶段五** 顺序推进；每个阶段独立提交、独立跑通 `npm run ci`；阶段一与阶段二未通过前，不开放主动深潜与性能优化放宽。
