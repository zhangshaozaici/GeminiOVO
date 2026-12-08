# MCP 工具、事件流与脚本契约

这份文档写明 GeminiOVO 的 9 个 MCP 工具、4 个资源、3 个 Prompt、事件与排队机制、沙箱配额、21 个错误码，以及 13 个 `mc.*` 底层原语的行为边界。内部协议版本为 `PROTOCOL_VERSION = 1.0.0`、`API_VERSION = 2.0.0`、`TARGET_MC_VERSION = 1.20.1`，对外版本 `v1.0.0`。

所有工具与原语的真源都在 `src/contracts/`，自动生成的完整签名索引见 [api-index.md](../plugin/skills/play-minecraft/references/api-index.md) 和 [playbooks-index.md](../plugin/skills/play-minecraft/references/playbooks-index.md)。

## MCP 工具（9 个）

只有需要操作游戏身体、管理蓝图或读写持久记忆的能力才暴露成 MCP 工具。客户端握手时，Bridge 会通过 `initialize.instructions` 自动注入驾驶规则，同时提供 4 个只读资源（`gemini-ovo://guide`、`gemini-ovo://playbooks`、`gemini-ovo://metrics`、`gemini-ovo://metrics/report`）和 3 个快捷 Prompt（`play-minecraft`、`mine-and-craft`、`build-base`）。

| 工具 | 只读 | 行为与契约（源码 `src/contracts/tools.ts`） |
|---|---|---|
| `status(job_id?, plan_id?, metrics?, capabilities?)` | 是 | **离线可读**。查看连接状态、`queue_len`、`queue_paused`、`queued_jobs` 与 `turn` 摘要，按 `job_id` 取完整作业回执，或按 `plan_id` 查计划修订号、`retry_step`、进度和剩余配额。等待事件走 `get_events`，不轮询 `status`。 |
| `connect(profile)` | 否 | 按本机 `~/.gemini-ovo/profiles.json` 中的预设档案幂等连服（模型不能临时指定任意地址或凭据），返回 `turn` 与队列摘要。`owners` 为空时返回非阻断的 `setup_hint`。 |
| `disconnect()` | 否 | 显式退服。撤销在途动作和排队项、停止自动重连、清理死亡和维度缓存。与 `stop`（停动作不断线）职责分开。 |
| `say(text, request_id, reply_to?)` | 否 | 发送单行游戏聊天（上限 `200` 字，共用 `600ms` 间隔），拒绝换行和 `/` 斜杠命令。同 `request_id` 幂等，`reply_to` 用于核销对应的待回复 `query` 或定向 `chat`。 |
| `get_events(after?, wait_s?, limit?, wait_mode?, …)` | 是 | 唯一的阻塞等待与事件拉取入口。默认等 `45s`（范围 `0..50`），每页默认 50 条。`wait_mode: "attention"` 会在主人发言（`query`）、定向搭话（`chat` 且 `attention: true`）、未过期情境信号（`world_moment`）、队列见底提示（`queue_low_water`）、未确认末位作业终态及边沿事件（`decision_needed`、`queue_paused`、`wait_triggered`）出现时唤醒。队中正常完成的作业不提前打断等待，而在下次唤醒时一并带回。 |
| `run_script(code\|playbook+params\|pipeline\|queue, request_id, sync_wait_ms?, queue_mode?, replace_job_id?, intent?, reason?, …)` | 否 | 四种调用方式互斥。`sync_wait_ms` 范围 `0..6000`（传 `0` 立即返回 `running`，方便马上预排后续任务）。前台忙时自动进入上限 `6` 的 FIFO 队列并返回 `state: "queued"`。支持 `queue_mode: "append" \| "front" \| "replace"` 和按 `replace_job_id` 原位替换，支持 `queue: "resume" \| "clear"` 恢复或清空暂停队列，也支持 `pipeline` 的 `start`、`append`、`revise`、`resume`。同 `request_id` 幂等返回原作业，参数不一致报 `REQUEST_CONFLICT`。 |
| `stop(job_id?, plan_id?)` | 否 | 不传参数或主人喊停时，取消在途动作、清空队列并锁住 `StopLatch`（死亡、切维和重连都不会自动解锁，需要显式 `run_script` 恢复）。指定排队中的 `job_id` 或 `plan_id` 时仅出队取消，不打扰正在执行的作业，也不打断独立保命反射。 |
| `memory(action, …)` | 读/写 | 双层持久记忆、里程碑、等待条件、承诺核销和实战教训查询。动作包括 `recall`、`world_get`、`remember`、`forget`（带墓碑）、`mark_landmark`、`project_set`、`project_status`、`set_wait`、`commitments`、`knowledge_search`。其中只读查询支持离线调用。 |
| `blueprint(action, …)` | 读/写 | 蓝图编译、材料清单（BOM）与缺料核算、脚手架清理及管理。支持 `create`（内置 `cabin`、`villa`、`warehouse` 模板或自定义 `palette + layers`）、`list`、`inspect`、`materials`、`cleanup`、`delete`，配合 `place({ blueprintId })` 分片施工。 |

## 连接状态、事件游标与排队

1. **连接状态机**：严格区分 `offline -> connecting -> spawning -> ready`，进入 `ready` 后才允许发世界写入包。每次重连递增 `connectionEpoch`，重连、死亡、重生、切维度都会作废在途动作和旧方块快照。临时断网按有限退避重连，认证失败、封禁、版本不符或手动 `disconnect` 停止重连。
2. **游标事件队列（`EventLog`，容量 200）**：每条事件带单调递增的 `seq` 和稳定 `event_id`。满载时先淘汰过期临时情境和环境噪声，区分折叠（`folded`）和淘汰（`dropped`）。游戏内聊天按 `owner`、`friend`、`stranger` 三档信任处理，本机不生成固定模板回复。主人发言以 `query` 唤醒大脑，新指令或纠偏触发软让渡（`owner_query_yield`），喊停立刻锁 `StopLatch`，普通闲聊和鼓励不打断当前作业。好友或陌生人私聊、点名或两人房搭话以 `chat`（`attention: true`）唤醒大脑礼貌回应，绝不听令操作。
3. **增量 `<runtime_state>` 与压缩去重**：`RuntimeStateTracker` 对位置、血量、背包、效果、昼夜天气、周边实体、在途作业和回合号 `turn` 计算哈希，默认相对已确认的 `stateAck.rev` 只发增量，传 `full_state: true` 可随时取全量快照。Bridge 默认开启 `desktopCompact` 自动跟踪游标与已投递作业，超长返回值（`> 2400` 字符）折叠成 `returned_preview`，需要完整内容时可调 `status(job_id)`。
4. **双缓冲 FIFO 排队与暂停恢复**：前台有活跃作业时，新提交的 `run_script` 进 FIFO 队列（上限 `6`）。出队进入最后一条时发 `queue_low_water` 提前提醒大脑补货。遇到 `effects: "unknown"`、致命报错、`needs_attention`、`stall_deferred` 或 `owner_query_yield` 时，队列自动置为 `queue_paused` 暂停出队，期间允许改写排队项或跑只读诊断，确认后再用 `queue: "resume"` 恢复或 `queue: "clear"` 清空。`StopLatch`、死亡、切维或断线会清空队列。
5. **丢回包恢复边界**：Bridge 只在同一个 `daemon_instance_id` 下用原 `request_id` 找回未收到回包的作业结果。Daemon 换实例后，不自动重发状态未知的写入。

## 本地流水线（`pipeline`）

- `run_script({ request_id, pipeline: { op: "start", steps } })` 支持最多 24 个具名步骤，每步传 `playbook + params` 或 `code + expect`。整条流水线共享 `400` 写、`1600` 读和 `20` 分钟（含暂停），步骤之间在本地直接流转，不额外消耗模型回合。
- 常见连续流程可以一次提交，例如 `travel(retreat_home) -> produce(smelt)`、`travel(surface)` 出洞，或先靠近 `deathPos` 再跑 `survey(drops) -> gather(recoverDrops: true)`。
- 步骤之间可用 `{"$ref": "site.anchor"}` 引用前序已验证的锚点或库存输出（`stepId.item`），自定义 `code` 通过 `planInputs` 读取绑定值，`expect` 由宿主在步骤结束后核验方块属性或库存变化。
- 运行中、排队中或暂停中的计划，都可以带 `plan_id` 和 `expected_rev` 发起 `append`（尾部加步）或 `revise`（替换未开工的 `tail`，校验所有 `$ref` 指向已验输出，并禁止对排队计划提交空 `tail`）。

## 沙箱限额、回执与错误码

### 执行配额（`src/contracts/protocol.ts`）

- 内置 Playbook 读写分开计费：**`400` 次写 + `1,600` 次读 / `20` 分钟**。自定义 `code` 上限为 **`400` 次调用 / `20` 分钟**。
- 并发写租约固定为 `1`，单个脚本最多调用 `mc.say` 5 次，`stdout <= 6,000` 字符，`returned <= 32,768` 字符（预览折叠 `2,400`），`stderr <= 12,000` 字符，单次方块确认最长等 `5,000 ms`。
- Playbook 可读 `ctx.tactical`，自定义 JS 可读 `lib.tactical()`。只读战术帧随启动和 RPC 回执更新，带 `epoch`、`dimension` 和 `rev`，动作落地前仍以实况核验为准。

### 回执结构与 21 个标准错误码（`src/contracts/errors.ts`）

作业回执包含 `state`（`queued | running | ok | error | stopped`）、`job_id`、`final_event_seq`、`elapsed_ms`、`api_calls`、`effects`（`confirmed | partial | unknown`，按悲观规则归并，后续成功不覆盖先前的 `unknown`）、`lastCheckpoint`、`error`（`code / message / retryable / hint? / details?`）和紧凑 `stderr` 记录。

Playbook 验收一律看实证。`transfer` 核对总量 `confirmed` 和分项 `confirmedByItem`。`gather` 按 `quotas` 逐项核对随身总量（`stock`）或净增（`net_gain`）。`survey` 明确区分从未打开过的箱子（`never_inspected`）、旧记忆（`cached_stale` / `last_seen`）和本次开窗实查（`inspected_empty` / `inspected_nonempty`）。`gather(recoverDrops: true)` 只把本人拾取回执与背包净增算作捡回，不把死亡点、被别人捡走或已消失的物品记成成功。

21 个标准错误码：
`NOT_CONNECTED`、`EPOCH_STALE`、`VERSION_MISMATCH`、`AUTH_FAILED`、`BAD_ARGUMENT`、`REQUEST_CONFLICT`、`API_UNKNOWN`、`POLICY_DENIED`、`CHEAT_DISABLED`、`PROTECTED_REGION`、`OUT_OF_REACH`、`NO_PATH`、`NO_PLACEMENT_POSE`、`OBJECTIVE_BLOCKED`、`UNCONFIRMED_EFFECT`、`INTERRUPTED`、`LIMIT_EXCEEDED`、`TIMEOUT`、`BODY_BUSY`、`BODY_DIRTY`、`INTERNAL_ERROR`。

## 13 个 `mc.*` 原语边界

`observe`、`find`、`wait`、`say` 为只读调用，不占写锁。其余 9 个写原语串行获取 `ActionArbiter` 单写租约。

| 原语 | 类型 | 能力范围 | 明确不做 |
|---|---|---|---|
| `mc.observe` | read | 读取自身状态（含 `containerRev`、`hotbar[*].itemRef`、载具态）、24 格增量扫描、方块列表、`box` 3D RLE、当前窗口和记过的箱子 | 不强制加载区块，不拿本地预测冒充入站数据 |
| `mc.find` | read | 按方块名、标签（`#ores`、`#logs`、`#fluids`、`#stations`、`#beds`）、方块属性、暴露面、矿脉聚类、玩家名或配方检索 | 不自动寻路或交互 |
| `mc.wait` | read | 无发包等待指定时长或监听方块、槽位、窗口、掉落事件 | 不轮询 `status`，不自动重发动作 |
| `mc.say` | read | 脚本内受限频与纯文本保护的单行聊天（上限 5 次/脚本） | 不发 `/` 命令，不占物理写锁 |
| `mc.look` | write | 转向坐标、角度（支持单传 `yaw` 或 `pitch`）或实体，默认瞬发 | 不永久锁死后续移动视角 |
| `mc.control` | write | 限时按住移动/跳跃/潜行/疾跑键、安全下坐骑（校验岩浆与虚空）与起床 | 不发聊天、宏或系统组合键 |
| `mc.move` | write | 支持 `work`（核对作业站位）、`surface`（上地表，下界拦截）、`level`（到指定高度）、`overland`（到地表坐标）。`safe` 模式默认零破放块（允许开关木门和栅栏门），`wilderness` 模式可在预算内开路搭桥。全程禁踩耕地 | 不破坏保护区，`safe` 模式不改动建材、箱子、耕地、床和门，缺氧撤离零编辑 |
| `mc.equip` | write | 切快捷栏、副手与盔甲并按服务端槽位核验，支持按 `itemRef` 精确切装，下界保留金甲并防卸绑定诅咒 | 不替代容器内合成和搬运 |
| `mc.use` | write | 统一右键动作：持物/方块/实体交互、用桶（拦下界倒水与误舀流动水）、点火、潜行贴放、开门与开关切换、入睡、吃喝与举盾、弓弩射击（`gesture: "fire"`）。写前拦截箱顶遮挡、猪灵守卫箱、非交易村民与未驯服坐骑，支持 `itemRef` 与 `prep` 连招 | 不越权自动翻箱 |
| `mc.dig` | write | 挖掘可达方块，`expectedBlock` 拦截变更或未加载目标，前置守卫刷怪笼、紫水晶母岩、虫蚀块、含水块与猪灵金块，支持 `collect` 和 `autoApproach` | 不把敲掉方块等同于已经拾获 |
| `mc.attack` | write | 对非玩家实体近战或远程攻击（`radius <= 32`，含弹反恶魂火球与防误伤驯服宠物），支持 `itemRef` 与 `prep`，按服务端伤害和死亡证据判定本人击杀 | 永不攻击玩家 |
| `mc.drop` | write | 按数量、槽位或目标玩家/实体丢弃（校验 `<= 6m`、视线和脚下灾害），支持 `keepItems`、`avoidHeading` 与自动退步 | 不保证对方已拾取 |
| `mc.window` | write | 按窗口代际、`windowSlot` 和 `itemRef` 操作容器与工作站，统一 1.20.1 40 槽锻造台，拦截只读输出槽和潜影盒嵌套，支持 `inspect_slots`、`slot_options`、配方过滤 `craft`、手工摆槽 `place_recipe` 与副产物清理，用 `changedSlots` 核对前后变化 | 不暴露裸协议包，不做多层递归原料树 |
