# GeminiOVO V6 里程碑技术规格（记忆、自主意图、泛化操控与水下/社交闭环）

> 本规格面向 **Minecraft Java 1.20.1** 原版纯生存（零外部 LLM SDK/Key、零 TTS、服务端零 Mod），在不破坏既有六层单向依赖（`contracts <- policy <- body & runner <- daemon <- bridge`）与服务端回执实证底线的前提下，分 **B1 / B2 / B3** 三个独立可验收批次落地。

---

## 一、目标与外部可见变化

改完后，用户与 Antigravity 驱动 GeminiOVO 时的实际体验会发生五项直观变化：

1. **跨会话不忘事，且能按需查生存常识（B1）**
   - 重启 Daemon 或新开 Antigravity 对话后，伙伴仍记得本档的家址、据点、熔炉/高炉工位、箱子“上次看到”摘要、主线里程碑和已答应的承诺，不再反复出现 `missing_home` 或重复翻箱；跨档沉淀的通用教训可跨世界复用，手动遗忘的条目带防复活标记（tombstone），不会在后续同步中回流。
   - 新增第 8 个 MCP 工具 `memory`，同时提供 20 张面向 **MC 1.20.1 原版** 的本地“生存知识卡”（开局、矿层 Y 分布、战斗、农牧/村民交易、附魔炼药、下界/要塞/末地龙等），按关键词或场景按需查询，不挤占常驻 `SKILL.md` 与 `rules` 的字节预算。
2. **全程统一单模式：始终有当前打算与唤醒等待，且卡死会自动避让（B1）**
   - 不区分“助手模式/自主模式”。主人即时指令与喊停（`StopLatch`）保持最高优先；同时 Daemon 本地持久化“当前打算 + 主线/支线里程碑（最多 4 步可验收库存/探索目标）+ 等待唤醒条件（等天亮、等材料入包、等指定玩家靠近或说话）”。
   - 当一个任务/流水线结束、受阻或唤醒条件满足时，Daemon 主动通过 `get_events({ wait_mode: "attention" })` 推送 `decision_needed` 唤醒事件（附当前里程碑、已确认进度、受阻指纹与推荐选项），由 Antigravity 给出下一个短目标和一句理由，不会做完一份计划就陷入断档静默。
   - `MissionSupervisor` 与本地 `pipeline` 引入“停滞指纹避让”：同一目标在背包与周边实证未变化时连续失败/阻塞达到阈值（默认 3 次），立即标记为停滞延期并返回明确避让原因，不再在 `out_of_reach` / `search_budget` 上反复空转。
3. **13 原语不扩容，精准操控附魔物品、未知窗口与战斗原子连招（B2）**
   - `mc.observe` 与 `mc.window` 为物品附带带代际、槽位与附魔/耐久签名的 `itemRef`；`mc.equip` / `mc.window` / `mc.use` 支持按 `itemRef` 精准引用，物品变化或跨代立即失效报错，彻底避免多把同类型不同附魔工具拿错。
   - `mc.window` 补齐通用槽位探测（`inspect_slots` / `slot_options`）与动态配方摆放核验（依据 `minecraft-data` 配方布局手动摆槽并核验产出槽与耗材净变化），无需为每一种工作方块硬编码特例。
   - `mc.attack` / `mc.use` 与防御反射内部支持单写租约内“切装/举盾 -> 瞄准 -> 出手/右键”带检查点原子连招，前一步未确认立即止步，压缩战斗换手空窗。
4. **水下长距换气与划船跨水（B3）**
   - 在现有 `breath-plan.js` 上补齐长距离游泳分阶段上浮换气、水面疾跑、水下气穴（门、气泡柱）识别与岩浆块潜行防烫。
   - `travel` 与导航层支持船只渡水闭环（确认背包有船或岸边有船 -> 放船 -> 上船 -> 划船过河海 -> 靠岸下船 -> 回收船只确认入包）。
5. **多人分层信任社交与承诺实证核对（B3）**
   - 聊天支持双人在线默认自然接话、3+ 人公聊择机礼貌插话、私聊对口答复，消息排队去重；
   - “答应交付物资或协助”的承诺按分层信任执行：仅对绑定主人（`owners`）及本机配置显式加入 `friends` 白名单的玩家登记承诺，且交付必须通过背包减少或箱子净增实证核销；陌生玩家仅友好闲聊并礼貌婉拒要物资/要操控的请求。

---

## 二、分批改动范围、复用基建与明确不做边界

### 公共红线与禁改约定（全三批共用）
- **六层单向依赖不变**：`contracts <- policy <- body & runner <- daemon <- bridge`；仅 `test/fast/architecture-boundaries.test.js` 将 MCP 工具上限由 **7** 升级为 **8**（新增 `memory`），`mc.*` 原语总数严格维持 **13**。
- **禁手改生成物与安装副本**：禁止手工编辑 `plugin/skills/play-minecraft/references/{api,api-index,playbooks-index,sense,move,act,items}.md` 与 `.agents/plugins/**`；修改 `src/contracts/` 后统一通过 `npm run gen:api` 与 `npm run install:plugin -- --no-profiles` 同步，并守住全部字节上限（`playbooks-index <= 4096 B`、`api-index <= 12288 B`、`companion <= 2048 B`、`plugin/rules/AGENTS.md <= 4096 B`、`sustain` preload `<= 115000 B`）。
- **本期明确不做**：
  - 不接入任何外部 LLM API Key / HTTP 模型调用，不加 TTS；
  - 不做客户端 Mod 或游戏画面截图像素点击（`menu_view` / `menu_click`）；
  - 不做冰道飙船刹停、鞘翅飞行与烟花经济、1.21 试炼密室或 26.3 长矛等非 MC 1.20.1 内容；
  - 不修改既有 7 个 MCP 工具的向后兼容参数签名。

---

### Batch 1（B1）：双层持久化 `memory` + 生存知识卡 + 停滞指纹避让 + 里程碑与唤醒循环

- **必须直接复用**：
  - `src/daemon/profile-store.js`（原子文件读写风格、profile 绑定与 `baseAnchor`/`home` 读取）；
  - `src/body/inventory/container-memory.js`（箱子“上次看到”结构与 stale 语义）；
  - `src/daemon/event-log.js`（`EventLog` 游标与 `attention` 唤醒过滤）；
  - `src/daemon/mission-supervisor.js` 既有 `buildSegmentLoopSignature`、`extractObjectiveConfirmed`；
  - `src/daemon/daemon-core.js` 既有 `status` / `_runPlan` / `_observePlaybookAnchor` / `StopLatch`。
- **允许修改 / 新建的文件**：
  - `src/contracts/seed-knowledge.js`（新建）：内置 20 张 MC 1.20.1 原版生存知识卡及零依赖中英文关键词/场景检索函数（开局 5、采矿与 Y 层分布 4、战斗与环境脱险 3、农牧/村民/附魔炼药 3、下界/要塞/末地龙/深暗之域 5）。
  - `src/contracts/tools.js`、`src/contracts/index.js`、`src/contracts/protocol.js`：注册第 8 个 MCP 工具 `memory`（动作覆盖 `recall` / `world_get` / `remember` / `forget` / `mark_landmark` / `project_set` / `project_status` / `set_wait` / `commitments` / `knowledge_search`），补充新事件类型 `decision_needed` 与 `wait_triggered` 契约常量。
  - `src/daemon/memory-store.js`（新建）：双层零依赖原子 JSON 持久化存储（`<dataDir>/worlds/<worldKey>.json` 存本档地标、家址、工位、箱子“上次看到”、当前打算、里程碑、停滞指纹与承诺；`<dataDir>/character/<profile>.json` 存跨档教训/习惯与 `forgottenIds` tombstone 集合）。**`worldKey` 规则**：本地回环局域网档案（端口每次随机变化）按 `profile` 绑定（支持档案显式指定 `worldKey`），非回环固定服务器按 `profile@host:port` 绑定，避免重开局域网端口导致失忆；落盘按文件维护内存串行写队列 + 唯一临时名（`${file}.${pid}.${seq}.tmp -> rename`），暴露 `flush()` 供测试和关服收口。
  - `src/daemon/project-manager.js`（新建）：管理统一单模式下的“当前打算 + 1–4 步可验收里程碑 + 等待唤醒条件（`dawn` / `inventory_delta` / `player_near` / `player_chat` / `timer`）”，按**状态修订号边沿触发**（同一修订只发一次，绝不定时刷屏），向 `EventLog` 写入 `attention` 事件；当作业/流水线完成且无未处理主人指令、未锁 `StopLatch` 时自动触发 `decision_needed`。
  - `src/daemon/event-log.js`：将 `decision_needed` 与 `wait_triggered` 加入 `attentionTypes` 集合，确保 `get_events({ wait_mode: "attention" })` 能准确唤醒。
  - `src/daemon/mission-supervisor.js`、`src/daemon/daemon-core.js`：接入 `MemoryStore`（启动加载、同步已核验家址/箱子快照、写回里程碑进度）、接入停滞指纹 `(targetKey, inventorySignature, worldRevBucket)` 连续 3 次停滞自动延期；通过既有 `DaemonCore.call()` 统一派发 `memory` 工具（复用 `src/daemon/http-server.js` 现有统一 `/call` 路由，无需改 HTTP 路由）。
  - `src/bridge/stdio-mcp-bridge.js`、`src/bridge/daemon-client.js`：转发第 8 个工具 `memory`（支持离线可读查询与增量状态同步）。
  - `plugin/rules/AGENTS.md`、`plugin/skills/play-minecraft/SKILL.md`、`scripts/gen-api-docs.mjs`、`scripts/check-plugin.mjs`：同步 `memory` 工具说明与托管唤醒工作流（注意当前 `api-index.md` 仅余 ~404 B、`playbooks-index.md` 仅余 ~421 B 空间，需精简生成文案严守既有上限）。
  - `test/fast/architecture-boundaries.test.js`、`test/fast/memory-store.test.js`（新建）、`test/fast/project-manager.test.js`（新建）、`test/fast/seed-knowledge.test.js`（新建）、`test/fast/mission-supervisor.test.js`、`test/fast/daemon.test.js`、`test/fast/bridge.test.js`：更新 8 工具守卫并覆盖 B1 全部行为与故障隔离测试。

---

### Batch 2（B2）：精细物品句柄（`itemRef`）+ 通用窗口/动态配方泛化 + 战斗/交互原子连招

- **必须直接复用**：
  - `src/body/v5/window-executor.js`（窗口句柄核验与 `changedSlots` 槽位差分）；
  - `src/body/v5/use-executor.js`（右键交互、盾牌、弓弩弹道与写围栏）；
  - `src/body/combat/defense-adapter.js` 与 `src/body/combat/encounter.js`（战备评估与接战循环）；
  - `src/body/action-txn.js`（`createMutationRecord` 与悲观写合并）。
- **允许修改 / 新建的文件**：
  - `src/body/inventory/item-ref.js`（新建）：生成并核验带 `epoch + containerRev + slot + itemId + durability + enchantSig + nbtHash` 的稳定 `itemRef`，背包/窗口变动或跨代自动失效，提供按附魔/耐久挑选与精确比对工具。
  - `src/contracts/capabilities.js`、`src/contracts/validators.js`：在 `mc.observe` / `mc.equip` / `mc.window` / `mc.use` / `mc.attack` 既有参数契约上扩展可选 `itemRef`、通用窗口操作 `inspect_slots` / `slot_options` / `place_recipe`、以及 `mc.use` / `mc.attack` 的 `prep`（单租约检查点准备步：`equip` / `offhand` / `shield` / `aim`）。
  - `src/body/v5/window-executor.js`、`src/body/mineflayer-driver.js`：输出 `itemRef`、落地 `inspect_slots` / `slot_options`（探测容器槽位分区与可放入规则）与 `place_recipe`（支持未解锁配方按 `minecraft-data` 布局手工摆槽，并以输出槽和原料净消耗双边核验）。
  - `src/body/v5/use-executor.js`、`src/body/combat/encounter.js`、`src/body/combat/defense-adapter.js`：支持 `itemRef` 精准切换，落地单写租约内带检查点的原子连招（前步 `equip`/`aim` 未经服务端/状态确认则立即中止，不发盲目出手包），消除举盾/切武器与攻击之间的租约空窗。
  - `src/runner/playbooks/produce.js`、`src/runner/playbooks/sustain.js`、`src/runner/playbooks/craft-helpers.js`：优先使用 `itemRef` 保护高附魔工具，并在标准配方书缺失时回退至 `place_recipe`（严格遵守零 `import/require`、禁用笼统 `effects !== 'confirmed'` 判定，且 `sustain` preload 仅余 ~1,190 B 空间，需保持实现精简守住 `<= 115,000 B` 上限）。
  - `test/fast/item-ref.test.js`（新建）、`test/fast/v5-primitives-core.test.js`、`test/fast/combat.test.js`、`test/fast/playbooks.test.js`、`test/offline-sim/combat-archetypes.test.js`：补齐 `itemRef` 失效防误拿、动态手动摆配方与原子连招检查点测试。

---

### Batch 3（B3）：水下分阶段换气 + 划船跨水 + 多人分层信任社交与承诺核对

- **必须直接复用**：
  - `src/body/reflex/breath-plan.js`（水下气穴搜索与紧急上浮逃生）；
  - `src/body/navigation/dismount-physics.js`、`src/body/navigation/executor.js`、`src/body/navigation/planner.js`（移动执行器与下坐骑物理修复）；
  - `src/runner/playbooks/travel.js`（行程意图路由）；
  - `src/daemon/owner-chat.js`、`src/policy/owner-registry.js`、`src/daemon/profile-store.js`（主人绑定、聊天分类、600ms/18s 限频）；
  - B1 新建的 `src/daemon/memory-store.js`（承诺持久化与核销）。
- **允许修改 / 新建的文件**：
  - `src/body/navigation/water-and-boat.js`（新建）：① 规划长距离水下分阶段行程（水面疾跑 -> 中途上浮/找水下门或气泡柱换气 -> 岩浆块潜行防烫 -> 终段下潜）；② 船只渡水控制器（放船到水面核验实体生成 -> 上船核验 `vehicle` -> 朝向与转向划行 -> 靠岸下船并回收船只核验入包）。
  - `src/contracts/playbooks.js`、`src/body/reflex/breath-plan.js`、`src/body/navigation/executor.js`、`src/body/mineflayer-driver.js`、`src/runner/playbooks/travel.js`：接入气泡柱/水下门/岩浆块潜行识别，并在 `PLAYBOOK_SPECS.travel` 同步声明船只/游泳参数（满足 `playbook-contract-sync` AST 校验与 `playbooks-index.md <= 4096 B`），为 `travel` 支持水域自动选船或显式 `mode: "boat"` / `"swim"` 行程。
  - `src/daemon/profile-store.js`、`src/policy/owner-registry.js`：在 profile 配置增加可选 `friends: string[]`（默认空数组，向后兼容旧 `profiles.json`），区分 `owner` / `friend` / `stranger` 三档身份。
  - `src/daemon/owner-chat.js`、`src/daemon/daemon-core.js`：扩展多人聊天缓冲（最多 8 条排队去重、双人局默认对话、3+ 人公聊上下文择机搭话、私聊对口回复）；对 `owner`/`friend` 产生的物资或协作承诺写入 `MemoryStore`，仅在监测到对应背包净减少或箱子净增加实证后才核销承诺并回复完成；对 `stranger` 的索取/指挥保持礼貌拒绝。
  - `test/fast/water-and-boat.test.js`（新建）、`test/fast/owner-chat-refactor.test.js`、`test/fast/profile-store.test.js`、`test/offline-sim/complex-navigation.test.js`、`test/offline-sim/batch2-survival.test.js`：覆盖气泡柱/门换气、船只放上划下收全链路及多人三档信任与承诺实证核销。

---

## 三、关键异常、并发、安全与兼容边界

1. **存储隔离与防损坏**：
   - `MemoryStore` 默认目录受环境变量 `GEMINI_OVO_MEMORY_DIR` 控制，所有单测和仿真测试强制注入 `os.tmpdir()` 下的独立临时目录，严禁读写用户真实 `~/.gemini-ovo/`。
   - 所有落盘按文件串行排队（防 Windows 并发 `rename` 竞争），采用“同目录唯一临时文件 -> 原子重命名”并带 `schemaVersion: 1`；若读取到损坏 JSON，记录诊断警告并安全降级为空内存态，**绝不静默覆盖毁坏原文件**。
   - 记忆写入按 `worldKey`（局域网回环档案按 `profile` 稳定绑定，不受每次重开局域网随机端口影响；固定远端服按 `profile@host:port`）与 `dimension` 隔离，切服、切维度、跨 `epoch` 绝不串用旧坐标；容器记忆入库仍强制标明 `last_seen` 与时间戳，开窗实查前绝不宣称“现在有货”。
2. **自主唤醒与防失控安全门**：
   - `StopLatch`（主人喊停或显式 `stop()`）高于一切：锁住后既禁止发起新作业，也暂停自动推送 `decision_needed`，直到主人显式发新指令或 `run_script` 才解锁。
   - `decision_needed` 与 `wait_triggered` 采用状态修订号**边沿触发**（同一状态只发一次，不定时重复刷屏），同时加入 `EventLog` 的 `attentionTypes`，既能即时唤醒在线 Antigravity，又不会在无人监听时挤爆 200 条事件队列。
   - 主人指令与危急保命反射始终优先于里程碑与等待活动。
3. **不可信聊天输入隔离**：
   - 多人聊天内容（无论来自主人、好友还是陌生人）恒为不可信文本：永远禁止自动触发斜杠命令、修改本机配置文件或读写磁盘路径；只有 `owner` 拥有控制权与 `StopLatch` 解锁权，`friend` 仅允许被登记低风险物资/协作承诺，`stranger` 零执行权限。
4. **回执诚实与旧配置兼容**：
   - `itemRef` 失效、窗口代际变更、船只放置/回收未收到服务端入站实体或槽位变化、连招中间检查点未确认时，必须明确返回 `blocked` 或 `effects: unknown`，不回退到猜槽位或假成功。
   - 旧版 `profiles.json`（无 `friends` 字段）与既有 7 个 MCP 工具调用参数保持 100% 向前兼容。
5. **打包与插件运行安全**：
   - `seed-knowledge.js` 作为纯 JS 模块随 `src/contracts/` 加载，不依赖当前工作目录（`process.cwd()`）的相对文件读取，确保从任意工作区通过 `plugin/mcp_config.json` 启动 Bridge/Daemon 时稳定可用。

---

## 四、分层验证标准

编码期间遵循控频约定：改语法用 `node --check`，每批改完先跑该批局部快测，全部合拢后再跑全量门禁。

- **Batch 1 局部快测**：
  - `npm run gen:api && npm run check:api && npm run check:plugin`
  - `node --test test/fast/architecture-boundaries.test.js test/fast/memory-store.test.js test/fast/project-manager.test.js test/fast/seed-knowledge.test.js test/fast/mission-supervisor.test.js test/fast/daemon.test.js test/fast/bridge.test.js`
- **Batch 2 局部快测**：
  - `npm run gen:api && npm run check:api`
  - `node --test test/fast/item-ref.test.js test/fast/v5-primitives-core.test.js test/fast/combat.test.js test/fast/playbooks.test.js test/offline-sim/combat-archetypes.test.js`
- **Batch 3 局部快测**：
  - `node --test test/fast/water-and-boat.test.js test/fast/owner-chat-refactor.test.js test/fast/profile-store.test.js test/offline-sim/complex-navigation.test.js test/offline-sim/batch2-survival.test.js`
- **全量合并门禁（每批收尾或最终合并前跑一次）**：
  - `npm run check`（`check:api` + `check:plugin` + `test:fast` + `test:integration`）
  - `npm run test:offline`
  - `npm run bench:offline`
  - `node scripts/demo-smoke.mjs --offline-only --isolated`
  - `npm run install:plugin -- --no-profiles && npm run check:plugin`
- **真服验证边界声明**：以上门禁全部通过代表本地自动化与协议 763 离线闭环达标；最终游戏体验仍需在本地 **MC 1.20.1 原版局域网真服** 实机联调并通过 `npm run metrics -- -c docs/benchmarks/records/2026-11-29-v52-home-smelt-combat-4744.json` 对比验收。
