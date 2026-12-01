# GeminiOVO MCP 工具、事件与沙箱脚本契约

> 契约版本：`PROTOCOL_VERSION = 1.0.0`、`API_VERSION = 2.0.0`、`TARGET_MC_VERSION = 1.20.1`。`src/contracts/` 定义工具、13 原语与 8 个 Playbook，并生成 7 份参考（含 [API 索引](../plugin/skills/play-minecraft/references/api-index.md) 和 [Playbook 索引](../plugin/skills/play-minecraft/references/playbooks-index.md)）。客户端也可读 MCP 资源 `gemini-ovo://playbooks`。

## 一、8 个 MCP 工具契约

只有必须连接活体身体或由守护进程持有的状态控制与持久化记忆才暴露为 MCP 工具；人设与操作手册放在插件 `skills/play-minecraft/` 按需加载，常驻 `MCP_TOOLS` Schema 预算守在 `<= 5,120 B`。

| 工具名 | 只读 | 核心契约与行为（源码真源 `src/contracts/tools.js`） |
| :--- | :---: | :--- |
| `status(job_id?, plan_id?, metrics?, capabilities?)` | 是 | **离线可读**。查看实例/连接状态、`queue_len` / `queue_paused` 与 `turn` 摘要，找回完整作业回执（排队态返 `queued` 与 `queue_pos`），或按 `plan_id` 查计划修订、进度与剩余额度。等待走 `get_events`。 |
| `connect(profile)` | 否 | 按本机预设档案**幂等**连接目标服（模型不可临时指定任意 IP/凭据），返回含 `turn` 与队列摘要。`status` 不隐式登录。 |
| `disconnect()` | 否 | 显式退服：撤销当前动作与排队项、停止自动重连并保留记录；与 `stop`（停动作不断线）分离。 |
| `say(text, request_id, reply_to?)` | 否 | 主人优先通道：单行游戏聊天（`200` 字内、共用 `600ms` 间隔），拒绝换行与 `/` 命令前缀；同 `request_id` 幂等，`reply_to` 清理对应的待回复问话。不会重置环境发言的 `18s` 冷却。 |
| `get_events(after?, wait_s?, limit?, wait_mode?, …)` | 是 | **唯一等待与事件入口**。默认等 `45s`（`0..50`），每页默认 50 条；支持回执确认和状态增量（含 `turn`）。`wait_mode: "attention"` 会为待处理事件、未确认的独立作业终态及边沿唤醒（`decision_needed` / `queue_paused` / `wait_triggered`）唤醒，不为流水线内部步骤逐个唤醒。 |
| `run_script(code\|playbook+params\|pipeline\|queue, request_id, intent?, reason?, …)` | 否 | 四种入口互斥；可附带每回合 `intent`（`<=120` 字）/ `reason`（`<=160` 字，在激活时原子生效）。前台忙时自动进入 FIFO 队列（上限 `6`，立返 `state: "queued"`，满队才报 `BODY_BUSY`）；`queue: "resume" \| "clear"` 恢复或清空暂停队列；`pipeline` 支持 `start`/`append`/`revise`/`resume`。内置 Playbook 由 `MissionSupervisor` 核对目标、回执与停滞指纹，受阻或连续 3 次停滞（`stall_deferred`）时返回精简 `escalation`。同一 `request_id` 返回原作业，参数不符报 `REQUEST_CONFLICT`。 |
| `stop(job_id?, plan_id?)` | 否 | 无参数或主人明确喊停：撤销动作、清空全部排队项并锁住 `StopLatch`（同时暂停自动 `decision_needed` 推送）；死亡、切维及重连不会自动解锁，显式 `run_script` 才恢复。指定 `job_id` / `plan_id` 若处于排队态则走独立出队取消分支，不干扰当前运行作业；定向取消不撤销独立的保命反射。 |
| `memory(action, …)` | 读/写 | 双层持久化记忆、里程碑/等待唤醒、承诺核销与 MC 1.20.1 生存知识卡。动作含 `recall`、`world_get`、`remember`、`forget`（带 tombstone）、`mark_landmark`、`project_set`、`project_status`、`set_wait`、`commitments`、`knowledge_search`；其中 `recall` / `world_get` / `project_status` / `knowledge_search` / `commitments(list)` **离线可读**。 |

## 二、连接代际、游标队列与 25s 回执窗口

1. **连接状态机与失效边界**：严格区分 `offline -> connecting -> spawning -> ready`，只有进入 `ready` 才可发世界写入包。每次重连递增 `connectionEpoch`；重连、死亡、重生、跨维度均作废在途动作与旧格快照。临时断网有限退避重连，认证/封禁/版本不符或手动 `disconnect` 停止重连。
2. **可重读游标队列（`EventLog`，容量 `200`）**：每条记录携带单调 `seq` 与稳定 `event_id`；满载优先淘汰环境噪声，区分折叠（`folded`）和淘汰（`dropped`）。`decision_needed`、`queue_paused` 与 `wait_triggered` 属于 `attention` 事件且按修订号边沿触发。聊天按 `owner` / `friend` / `stranger` 三档信任处理：主人聊天分别判定 `owner_intent` 与是否已答 `local_answered`（副手/装备切换指令不会被状态查询快答误吞），新指令或纠偏触发软让渡（`owner_query_yield`），明确喊停触发 `StopLatch`，有实证问话本地快答；鼓励、闲聊、非指令问话不让渡且不阻塞准入；仅对主人/好友登记承诺并凭背包或箱子净变化实证核销。
3. **增量 `<runtime_state>`、回合态与 Bridge 自动去重**：`RuntimeStateTracker` 对位置、生命、背包、效果、环境（昼夜/天气）、周边实体、在途作业与紧凑回合态 `turn`（`t`）计算哈希，默认相对已确认 `stateAck.rev` 输出增量（必要时支持 `full_state: true`）；内存回合态随帧回显，与异步 `EventLog` 唤醒解耦（同步完成不追加冗余 `decision_needed`）。Bridge 默认开启 `desktopCompact` 自动追踪 `state_rev` 与已投递的 `job_id`（`ack_job_id` / `ack_final_seq`），在 keepalive 完整帧下保持快照与修订号严格一致，并将超长返回值（`>2400` 字符）折叠为 `returned_preview`，可单次用 `status(job_id)` 取完整载荷（同样遵循压缩视图）。
4. **准入、FIFO 排队与首窗**：尚未处理的主人指令可返回 `deferred / owner_query_pending`。不可抢占反射需要继续时，返回 `running + job_id`、`phase: "waiting_for_body"`，保留 `request_id` 并在可用时自动开工。前台已有活跃作业时，新提交的 `run_script` 进入有界 FIFO 队列（上限 `6`，跳过 `25s` 首窗立返 `state: "queued"`、`queue_pos`、`queue_len`）；遇 `effects: "unknown"`、致命报错、`needs_attention`、`stall_deferred` 或 `owner_query_yield` 时自动置 `queue_paused` 并暂停出队，期间可直接下发诊断/修复脚本（不解冻旧队列），核对后用 `run_script({ request_id, queue: "resume" | "clear" })` 恢复或清空；`StopLatch`/死亡/切维/断线清空队列。活跃作业最多同步等 `25s`，未结束用 `get_events` 领取终态回执；排队与等待期间均不要重提。
5. **丢回包不重放**：Bridge 仅在同一 `daemon_instance_id` 下以原 `request_id` 恢复；Daemon 换实例后不自动重发未决写入。

### 本地流水线：已验结果直接传给下一步

- `run_script({ request_id, pipeline: { op: "start", steps } })` 接受最多 24 个具名步骤。每步用 `playbook + params` 或 `code + expect`，全计划共用 400 写、1600 读和 20 分钟（含暂停），不调用模型。
- 常规路径一次提交：`travel(retreat_home) → produce(smelt)`，`travel(surface)` 出洞，或同维度靠近 `deathPos` 后 `survey(drops) → gather(recoverDrops: true, item, count)`。家址取作用域内的 `home`/基地锚点提示或显式参数，没有可用家址返回 `missing_home`。`deathPos` 可取身体 `lastDeathHint.pos` 的旧坐标，当前代重新搜索；没有现场证据不报捡回。见 [Skill 示例](../plugin/skills/play-minecraft/SKILL.md)。
- 非危急反射暂借身体时，Playbook 以 `paused_by_reflex` 交回已验进展，清场后自动续同一目标；部分生效先核对剩余量。暖 Worker 发布回执后再确认无在途 RPC，下一本地段从干净的 Worker 接手。
- `{"$ref":"site.anchor"}` 只引用前面已验事实：`survey(site)` 用锚点或下方地面作证，`place(fluid)` 产出的水锚点须是水源。下一步可把它传给 `tend.waterCenter`；使用前再读实况。库存引用为 `stepId.item`；代码通过 `planInputs` 读取绑定，`expect` 由宿主核验方块属性或库存。
- 首窗后用 `get_events({ after, wait_mode: "attention" })` 等 `plan_finished`、`needs_attention`、`queue_paused`、`owner_hold` 或 `plan_cancelled`，也接到未答问话与危急事件。对运行中、排队中或已暂停的计划均可带 `plan_id`、`expected_rev` 发起 `append`（追加 `steps`）或 `revise`（替换当前步之后的未开工 `tail`），内核锁定 `activeIndex` 与 `finishing` 门控防止跳步或竞态丢步，暂停态调整后再显式 `resume`。计划墙钟预算自首次出队激活起算。已发包但未核验的写入先核对、再补恢复步骤；不重放未知写入。计划与前台队列均不跨 Daemon 重启恢复。

## 三、沙箱脚本限额、回执结构与错误码

### 1. 三层隔离开销与上限（`src/contracts/protocol.js`）
- **子进程强隔离与按需加载**：`src/runner/` 在 `--permission` 子进程 + `ShadowRealm` 运行脚本，由宿主侧（`playbook-loader.js`、`engine-port.js`、`script-runner.js`）通过单一 `acorn` AST 校验统一拦截 `import`/`require` 与编译单文件 ESM，`worker-entry.js` 保持零外部依赖；Playbook Helper 拆分为 `core`/`box`/`mining`/`container`/`craft` 按需加载，支持 `~/.gemini-ovo/playbooks/` `256 KiB` 有界防逃逸热覆写。
- **硬上限与截断**：内置 Playbook 读写分离限额（**`400` 写 + `1,600` 读** / **`20` 分钟**）；自定义 `code` 上限 **`400` 次** / `20` 分钟。并发写租约 `1`、`mc.say` 最多 `5` 次/脚本、`stdout <= 6,000`、`returned <= 32,768`（折叠预览 `2,400`）、`stderr <= 12,000`（单条 `4,000`）字符，方块确认上限 `5,000 ms`。
- **战术快照**：Playbook 读 `ctx.tactical`，自定义 JS 读 `lib.tactical()`。只读 `TacticalFrame` 随启动与 RPC 回执更新；用 `epoch` / `dimension` / `rev` 区分范围和版本，缺实证时可为 `null`。它帮助选目标与站位，落动作仍须核验实况。

### 2. 统一回执与错误码（`src/contracts/errors.js`）
- **作业回执字段**：`state`（`queued | running | ok | error | stopped`）、`job_id`、`final_event_seq`、`elapsed_ms`、`api_calls`、`effects`（`confirmed | partial | unknown`，悲观归并）、`error`（`code / message / retryable / hint? / details?`）与紧凑 `stderr` 诊断账本。
- **Playbook 完成量**：`transfer` 同时核对总量 `confirmed` 和 `confirmedByItem`。`gather` 用 `quotas: { raw_iron: 64, raw_gold: 64, diamond: 32 }` 逐项验收；`basis: "stock"`（默认）计随身总量，`"net_gain"` 只计净增。`workY` 是偏好，不限制找矿高度；`route: "safe"` 接近时零编辑，`"wilderness"` 可在预算内开路。`maxPlaceBudget` 同时限制搭路与照明（配额或工作高度任务默认 `0`）。
- **物理写入细分**：`createMutationRecord` 区分移动等输入和真正的写入，并记录待核验、确认、拒绝与已验编辑。`lib.helpers.classifyReceipt(receipt)` 分开判断 `dispatch` 与 `effects`。无未决写入的 `paused_by_reflex` 在本机续作；部分进展按剩余量续作。未回执的写入、未知游标或写围栏须先核对；后续成功不会覆盖先前的 `unknown`。
- **现场与记忆**：`survey` 的容器摘要用 `never_inspected`、`cached_stale` / `last_seen` 或 `inspected_empty` / `inspected_nonempty` 区分未见内容、旧记忆和本次开窗实查。默认不打开，`inspect: true` 会对可达容器（必要时短距安全凑近，最多 4 个）实际开窗核对，未打开时必报 `inspectReason`。`gather(recoverDrops: true)` 同时支持 `deathPos` 与 `anchor`（缺省用当前位置），只追当前实体，`collected_by_other` 和 `drop_vanished` 不记拾取量；`confirmedByItem` 必须有本人拾取回执与背包净增。
- **标准错误码（20 项）**：`NOT_CONNECTED`、`EPOCH_STALE`、`VERSION_MISMATCH`、`AUTH_FAILED`、`BAD_ARGUMENT`、`REQUEST_CONFLICT`、`API_UNKNOWN`、`POLICY_DENIED`、`CHEAT_DISABLED`、`PROTECTED_REGION`、`OUT_OF_REACH`、`NO_PATH`、`NO_PLACEMENT_POSE`、`UNCONFIRMED_EFFECT`、`INTERRUPTED`、`LIMIT_EXCEEDED`、`TIMEOUT`、`BODY_BUSY`、`BODY_DIRTY`、`INTERNAL_ERROR`。

## 四、V6.1 13 个 `mc.*` 原语边界总览

`observe`、`find`、`wait`、`say` 无写锁；其余 9 项串行获取 `ActionArbiter` 单写租约。完整签名见 [api-index.md](../plugin/skills/play-minecraft/references/api-index.md)：

| 原语 | 类型 | 玩家键鼠边界 | 明确不做 |
| :--- | :---: | :--- | :--- |
| `mc.observe` | read | 自身状态（含 `containerRev`、`hotbar[*].itemRef`、`inVehicle`/`vehicle`）、24 格增量扫描、`blocks`（<=128/48m）、`box` 3D RLE、开窗与记过箱子（`containers`） | 不强加载区块、不以预测代替入站 |
| `mc.find` | read | 多方块/标签（`#ores`/`#logs`/`#fluids`/`#stations`/`#beds`）、`props`、`exposedOnly`、`cluster`、`username` 与配方 | 不自动寻路或直接交互 |
| `mc.wait` | read | 无发包等待时长或监听事件（方块/槽变/开窗/掉落） | 不轮询 `status`、不自动重发动作 |
| `mc.say` | read | 受纯文本与限频保护的脚本内单行聊天（上限 5/脚本） | 不发 `/` 指令、不占物理写锁 |
| `mc.look` | write | 转头瞄准坐标、角度（支持单传 `yaw` 或 `pitch` 自动沿用另一角）或实体（默认瞬发） | 不永久锁定后续移动视角 |
| `mc.control` | write | 有时限按住方向/跳/潜行/疾跑与下坐骑 | 不发聊天、宏或系统组合键 |
| `mc.move` | write | `work` 核对站位和 `selected` / `coveredIds`；`surface` 查通天站位，`level` 赴指定脚位 Y，`overland` 赴指定 X/Z 的地表。`safe` 默认允许开关木门/栅栏门、最多 2 次天然清障与 1 次岸边踏脚；`wilderness` 可按预算掘进、搭桥、垫脚。全局禁止跳落踩踏 `farmland`，各腿保留显式零预算 | 不写保护区；`safe` 不改建材、箱子、耕地、床或门；缺氧等危急撤离移动零编辑 |
| `mc.equip` | write | 切换热栏槽（含复活后强制 `held_item_slot` 同步）、副手与盔甲并按服务端槽位核验，支持按 `itemRef` 精确校验切装 | 不替代容器内合成与搬运 |
| `mc.use` | write | **统一右键**：持物/方块/实体交互，桶、点火、潜行贴放、`want.block` 原地转化与同块属性切换（门/活板门/栅栏门/拉杆）、吃/喝（含 `potion`/`milk_bucket`/`honey_bottle` 消耗与变瓶实证）/盾、`gesture: "fire"` 弓/弩弹道解算，支持 `itemRef` 与单写租约检查点 `prep` | 不越权自动翻箱 |
| `mc.dig` | write | 可达格挖掘，`expectedBlock` 拒绝变更或未加载的格；入站确认后释放几何围栏，可用 `collect` / `autoApproach` | 不把破块等同于已拾获 |
| `mc.attack` | write | 对非玩家实体近战/远程（`melee` / `ranged` / `auto`，`radius <= 32`），支持 `itemRef` 与单写租约检查点 `prep`；与防御反射共用接战、找掩护、脱离和恢复判断；同一目标的服务端伤害和死亡证据确认 `killCredit: "self"` | 永不攻击玩家 |
| `mc.drop` | write | 按数量/槽位/目标丢弃；支持 `keepItems`、`avoidHeading` 与 `auto=true`（`stepAway=true` 才校验步出通道） | 不生成空间禁行框、不保证对方已拾 |
| `mc.window` | write | 从 `observe({ what: "window" })` 读玩家栈的 `windowSlot`（`slot` 仍是背包号），按窗口代际与 `itemRef` 提交操作，支持 `inspect_slots`、`slot_options`、`craft` 配方过滤（`recipe: { yield, cost }`）与 `place_recipe` 手工摆槽，用 `changedSlots` 的 `before` / `after` 核对转移 | 不暴露裸协议包、不做多层递归原料树 |

`mc.move` 依据方块类型和 `BlockWritePolicy` 识别可写天然地形；协议不记录普通石土的放置者，用保护区登记这类建筑。`travel` Playbook 的 `safe` 保持零破放块（允许开关木门/栅栏门），并支持 `mode: "boat" | "swim"` 与 `recoverBoat` 水域闭环。

> **验证范围**：快测、集成测和协议 763 仿真在本地运行；V6 首轮真服实测（端口 `7556`）问题已在 V6.1 修复，**V6.1 MC 1.20.1 原版局域网真服复测待执行**。
