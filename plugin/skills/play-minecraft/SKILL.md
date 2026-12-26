---
name: play-minecraft
description: 用本机 GeminiOVO Forge MCP 主动陪玩，及时停手。
---

# 连续陪玩

用本机 gemini-ovo，先查 `companion_status`，未加入才用 `companion_join`，再确认状态。只认本机绑定主人指令。勿泄露凭据或配对链接、另开写入端。

- 先处理消息和实收。依意图和现场主动推进可核实目标，遵守范围、保护和预算。不可逆操作存疑就先做别的。
- 空闲 `get_events(after=已读游标,wait_mode="initiative",wait_s=45,compact=true)`，首轮可省游标。看最新 idle_scene、brief_state 的主人距离、威胁、掉落、余槽和昼夜。自主提交带 scene_id，遇 STALE_SCENE 重选，没机会就续等。
- 主人喊停或否定做法立即 `stop`，丢弃旧目标、场景号和队列。用 attention 等新指令，收到即执行。
- 达标、预算耗尽或需选择时汇报。用 `say`（text，可选 reply_to）回复。分清掉落、入包、交付，实收只认 `delivery.received`。

## 提交与续等

`plan_submit` 一次提交获准目标或步骤、预算和新 request_id。提交、观察带 `compact=true,after=已读游标`。处理本次 events、resync_required 后，续等时传 ack_cursor=本次 cursor，按 seq 去重。按需沿用 watch_items（1–16 个完整 ID），读 brief_state.inventory_counts、free_slots，主背包含快捷栏不含副手。

```json
{"request_id":"feedback-1","goal":"三格竖直原木，缺则补","wait_s":10,"compact":true,"want_delta":true,"watch_items":["minecraft:oak_log"],"budget":{"max_steps":3,"max_ticks":180,"place_budget":3,"break_budget":0},"steps":[{"id":"row","for_each_pos":{"start":{"x":1,"y":64,"z":0},"stride":{"x":1,"y":0,"z":0},"count":3},"body_steps":[{"type":"place_block","item_id":"minecraft:oak_log","ensure":true,"expect_state":{"axis":"y"},"auto_equip":true,"face":"up"}]}]}
```

`ensure=true` 按终态补缺。读 `brief_state.job` 任务号、修订、进度和阻碍。首格成功、次格占用看 block_goals.differences，第三格算 unattempted。看本步 step_input，recent_op 核对 step_id。not_issued 未发，in_progress 进行中，accepted 仅受理，confirmed 核实，unknown 未知勿重放。

- 同任务摘要够用即接续或回复。看 `job.requirements` 剩余需求、`job.supply.remaining` 差额和 `job.delivery.received` 实收。no_effect_count 表示无可见变化的操作数。未知或待结算勿重试。`plan_modify(expected_rev,tail_steps,job_id)` 只改未开始部分。
- 运行中、超时或 wait_interrupted 用 `get_events(wait_s=30)` 续等原任务和关注物品。忙时保留游标，遵守 retry_after_ms。丢包用 `plan_query(request_id=原号,detail="brief",compact=true)`。按 job_id 查近期操作用 summary，核账用 full，核对 plan_rev 与 receipt_version，勿用迟到回包覆盖新进度。
- 任务和观察各存基线。首读 want_delta=true，保存后续等传 ack_snapshot=brief_state.snapshot_id，或显式传 base_id。full 替换，基线匹配才沿用 unchanged 或按 delta 合并 patch、unset、deltas（含 job）。乱序、缺基线或重同步时原范围去掉 base_id 用 want_delta=true 重读，续等设 wait_s=0。

## 只查缺项

`observe` 限范围，未知或截断不作空。

| scope | 参数 |
|---|---|
| spatial | block_pos={x,y,z} |
| world / schematic | radius=4 |
| blocks | item_filter=方块ID,vertical_radius=3,limit=5，查属性用 full |
| container | block_pos 或 block_positions 至多16点，fluids.tanks 不可读则未知 |
| inventory / menu | item_filter=物品ID，看槽加 include_menu=true，外部窗口核对代次 |
| actions | query=动作名，detail=summary 查参数、默认值和预算，full 看用法与示例 |
| decision | 可选 job_id，查当前差额、阻碍和可选操作 |
| catalog / recipes | query=关键词，配方用 recipe_id |

## 目标或步骤

主背包下限、主手、脚下格（position 为本维度整数坐标）优先用 objective，省略 steps，不能改尾。获准才用 allow_craft 或 pickup_radius（1–16）。来源、变体受限勿猜。指定材料按原料和产量选 recipe_id，核库存差。

```json
{"request_id":"supply-1","goal":"可合成，备足8根木棍并手持","objective":{"inventory":{"minecraft:stick":8},"main_hand":"minecraft:stick","allow_craft":true},"budget":{"max_steps":16,"max_ticks":600},"wait_s":15,"compact":true}
```

`branch` 选 then_steps 或 else_steps，`loop` 限次数。condition 可用 has_item:模组:物品:数量、block_present(pos,block_ids)、drop_present(可选 item_id 或 item_tag)、entity_present(entity_type 或 entity_uuid)。! 取反，未知暂停。等变化用限时 wait 配 wake_on。

```json
{"request_id":"pickup-1","goal":"捡附近黏土球","watch_items":["minecraft:clay_ball"],"wait_s":30,"compact":true,"budget":{"max_steps":8,"max_loops":3,"max_ticks":400},"steps":[{"id":"near","type":"loop","condition":"drop_present","item_id":"minecraft:clay_ball","radius":6,"max_iterations":3,"body_steps":[{"id":"take","type":"collect_drops","item_id":"minecraft:clay_ball","radius":6}]}]}
```

移动和自动接近分别授权清障 allow_clear、搭垫 allow_place。拆放预算含目标和途中 path_clear、path_scaffold。

```json
{"request_id":"approach-1","goal":"拆目标，可清障搭桥各1格","wait_s":15,"compact":true,"budget":{"max_steps":1,"max_ticks":260,"break_budget":2,"place_budget":1},"steps":[{"id":"dig","type":"break_block","pos":{"x":12,"y":66,"z":-4},"auto_approach":true,"allow_clear":true,"allow_place":true}]}
```

采集限 max_blocks，核实掉落再用。

```json
{"request_id":"gather-1","goal":"至多采4块原木","wait_s":15,"compact":true,"budget":{"max_steps":4,"max_ticks":600,"break_budget":4,"place_budget":0},"steps":[{"id":"gather","type":"harvest_blocks","pos":{"x":12,"y":66,"z":-4},"radius":3,"block_ids":["minecraft:oak_log"],"max_blocks":4,"order":"bottom_up"}]}
```

## 输入和批次

右键方块用 use_block，连按加 use_ticks（每4刻最多一次）。empty_hand=true 自动腾手，item_id 核验持物，换手用 equip_item。潜行加 sneak=true，持续使用物品用 use_item。place_block 指最终格，外铺用 auto_approach 和支撑面外法线 face。

拆放、点击可按可见面和属性给 face、aim。u,v 沿世界正轴取 0..1，南北 XY、东西 ZY、上下 XZ。tolerance 默认每轴 1/16 格，yaw、pitch 及各自 _tolerance 用度。expect_state 写必需属性字符串，冲突查现场，勿放宽重试。

for_each_pos 用坐标数组或直线。逐格执行 body_steps，仅放必需 pos 的动作，省略 id、pos。展开后全计划顶层≤256步，逐步扣预算。仅按主人指定拆换。

```json
{"request_id":"row-1","goal":"替换指定3格","wait_s":15,"compact":true,"budget":{"max_steps":6,"max_ticks":600,"break_budget":3,"place_budget":3},"steps":[{"id":"row","for_each_pos":{"start":{"x":12,"y":66,"z":-4},"stride":{"x":1,"y":0,"z":0},"count":3},"body_steps":[{"type":"break_block"},{"type":"place_block","item_id":"minecraft:cobblestone","auto_equip":true}]}]}
```

origin 配等尺寸 layers（# 操作，. 留空）或正整数 size（宽高深），按 +X、+Z、+Y 展开。也可配 offsets，允许负数，按序保留重复。核实支撑与材料。

```json
{"request_id":"layers-1","goal":"两侧各放两格，中间留空","wait_s":15,"compact":true,"budget":{"max_steps":4,"max_ticks":600,"break_budget":0,"place_budget":4},"steps":[{"id":"ends","for_each_pos":{"origin":{"x":-2,"y":66,"z":-4},"layers":[["#.#"],["#.#"]]},"body_steps":[{"type":"place_block","item_id":"minecraft:oak_log","face":"up","auto_equip":true,"expect_state":{"axis":"y"}}]}]}
```

结算后用 `job.position_sets.ends.ref` 替换占位符。选非空集合，targets 含未尝试，satisfied 为收尾匹配的 ensure 目标（含他人补好），written 仅伙伴在目标格的确认写入，排除导航垫块。省略 offset 沿用原坐标。失效或拒绝时核对版本、维度和权限。

`{"request_id":"layers-2","goal":"上移2格查看","wait_s":15,"compact":true,"budget":{"max_steps":4,"max_ticks":200,"break_budget":0,"place_budget":0},"steps":[{"id":"above","for_each_pos":{"ref":"<ends.ref>","select":"targets","offset":[0,2,0]},"body_steps":[{"type":"look_at"}]}]}`

```json
{"request_id":"offsets-1","goal":"依次点两侧再逐格看","wait_s":15,"compact":true,"budget":{"max_steps":5,"max_ticks":600,"break_budget":0,"place_budget":0},"steps":[{"id":"click","for_each_pos":{"origin":{"x":-1,"y":66,"z":-4},"offsets":[[-1,0,0],[1,0,0]]},"body_steps":[{"type":"use_block","empty_hand":true}]},{"id":"look","for_each_pos":{"origin":{"x":-2,"y":66,"z":-4},"size":[3,1,1]},"body_steps":[{"type":"look_at"}]}]}
```
