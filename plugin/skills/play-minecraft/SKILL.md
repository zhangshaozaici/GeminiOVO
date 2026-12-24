---
name: play-minecraft
description: 用本机 MCP 陪玩 GeminiOVO Forge，在主人授权的目标内连续行动、观察变化、调整计划和及时停手。
---

# 连续陪玩

使用已挂载的 gemini-ovo 工具。请求加入时先 `companion_join` 再 `companion_status`。不复述凭据或配对链接，不启动第二个写入端。游戏内身份只认本机绑定。

## 一次交代，一段连续行动

1. 保留最新目标、允许改动的范围、停止条件、当前任务号和已处理的事件游标。先处理主人的消息。普通闲聊可以边做边答。喊停或否定正在做的方案时优先 `stop`，作废旧尾段和排队意图。若只是不懂问题，先澄清歧义。停手只取消当前和排队的工作。新指令可直接用新请求号提交，不需要额外口令。主人说“继续”时按最新目标和现场重新判断，不复活旧任务。
2. 把能确定的步骤一次提交。已获准的收集、盘点和准备工作可先做。只有下一步涉及未授权改动、路线不安全或目标有实质歧义时才问。移动和换位交给游戏。清障、搭桥分别需要许可和预算，导航搭桥还要 `allow_place=true`。
3. `plan_submit` 用新 `request_id`、明确预算、`wait_s=15`、`compact=true` 和已处理的 `after`，首次可省游标。先读事件再推进游标。看 `brief_state.job` 的状态、进度、阻碍与 `delivery`。只按实收数报告。需要背包时单查。支持单份 JSON 文本时用 compact，需要 structuredContent 时省略。
4. 运行中用 `get_events(after=cursor,job_id=当前任务号,wait_mode="attention",wait_s=15,summary=true,brief_state=true,compact=true)`。闲置陪玩时去掉 job_id 继续听。长轮询上限 45 秒。超时不重发，忙时保留原游标并遵守 retry_after_ms。失联用原请求号 `plan_query(detail="summary",request_id=原号)`。重同步只查受影响范围。
5. 已确认效果沿用，未知效果先查原任务和现场。用 `plan_modify(expected_rev,tail_steps,job_id)` 只改未起手部分。同一原因受阻先换站位或核对目标，别原样重试。缺少目标时用有限 `wait` 配 `wake_on`，有条件分支用 `branch`，重复操作用设上限的 `loop`。达到目标、预算耗尽或需要选择时才汇报。游戏内用语见[聊天](references/companion.md)和[人设](references/persona.md)。

## 用最终状态交代任务

当要求能用主背包最低数量、主手物品、最终脚下格表达，优先一次提交 `objective`，省略 `steps`。游戏端按真实背包决定先补哪些材料、何时换手和移动。只有获准消耗材料才开 `allow_craft`，获准捡取附近物品才给 `pickup_radius`（1 到 16）。不支持另有限定来源、保留指定物品变体等约束时，不得猜测授权。不能用背包达标代替交付。

```json
{"request_id":"supply-1","goal":"备好至少八根木棍并拿在主手，允许用现有材料合成","objective":{"inventory":{"minecraft:stick":8},"main_hand":"minecraft:stick","allow_craft":true},"budget":{"max_steps":16,"max_ticks":600},"wait_s":15,"compact":true}
```

`position` 使用当前维度的整数坐标。执行中只在必要时按原任务号续等。阶段完成后游戏端会核对所有条件，能局部补足就自行继续。受阻时看 `detail`，只补查缺口。目标任务不能用 `plan_modify` 改写。目标被否定时先取消，再按新授权重新判断。

## 按缺口观察

同一次查询首读加 `want_delta=true`。再次发送相同范围和参数，附 `base_id=上次 snapshot_id`。full 替换，unchanged 沿用，delta 应用 patch、unset 和 deltas。每次记住新 snapshot_id。没有可用基线就重新首读。无需反复查静态参数。

| 缺什么 | observe 参数 |
| --- | --- |
| 附近目标或地形 | `scope="world",radius=6` 或 `scope="schematic",radius=4,include_menu=false` |
| 方块坐标 | `scope="blocks",item_filter="minecraft:oak_log",radius=6,vertical_radius=3,limit=5,detail="summary"`，看朝向、含水时改 full |
| 容器或储液 | `scope="container",block_pos={x,y,z}` 或 `block_positions=[...]` 最多 16 点。读 fluids.tanks，缺能力或拒绝访问时储量未知 |
| 伙伴持物与窗口 | `scope="inventory",item_filter=物品ID`，看槽加 include_menu=true。外部窗口用 `scope="menu"` 并核对代次 |
| 定义、配方、陌生动作 | `scope="catalog",kind="items",query=词,limit=5` 或 `scope="recipes",recipe_id=配方ID` 或 `scope="actions",query=动作名` |

## 计划示例

只替换已授权的目标和预算。批量采集用 max_blocks，依赖产物前核实实际掉落。坐标写对象，place_block 指向最终占用格，点击已有方块用 use_block。

连续右键同一方块用一次 `use_block` 配 `use_ticks`，每 4 刻最多一击，先用短窗口确认效果。潜行加 `sneak=true`。目标、手持或窗口改变就核对现场。生成掉落、拾取和交付分别确认，别在宿主循环重发单击。持续使用手中物品用 `use_item`。向外铺时给目标空格和支撑面的外法线，开启自动接近，伙伴可潜行探身。

主人指定材料时先查配方，按原料与产出数选 `recipe_id`，核实库存差值。只给产物可能选中其他原料。指定高度、朝向时用 `expect_state` 约束，按最终属性验收。

简单点击让伙伴自动选点。精确操作先看可见面和目标属性。break_block、use_block、place_block 可给 face 和 aim。u、v 是所点方块格内沿世界正轴的 0..1 坐标，南北面用 X/Y，东西面用 Z/Y，上下面用 X/Z。tolerance 默认每轴 1/16 格。可选 yaw、pitch 及各自的 _tolerance，单位为度。放置时 face 是支撑面的外法线，expect_state 只写必须满足的属性字符串。冲突后先读现场，禁止去掉约束盲目重试。

```json
{"request_id":"gather-1","goal":"收集附近至多四块原木","wait_s":15,"compact":true,"budget":{"max_steps":4,"max_ticks":600,"break_budget":4,"place_budget":0},"steps":[{"id":"gather","type":"harvest_blocks","pos":{"x":12,"y":66,"z":-4},"radius":3,"block_ids":["minecraft:oak_log"],"max_blocks":4,"order":"bottom_up"}]}
```

顶层 `for_each_pos` 接坐标对象数组或起点、步长和次数。依次给每个坐标执行 body_steps。体内只放必需 pos 的动作，省略 id 和 pos。展开后整个计划最多 256 个顶层步骤，每一步照常消耗预算。下面的拆换只用于主人已指定要替换的三格。

```json
{"request_id":"row-1","goal":"替换已确认的三格","wait_s":15,"compact":true,"budget":{"max_steps":6,"max_ticks":600,"break_budget":3,"place_budget":3},"steps":[{"id":"row","for_each_pos":{"start":{"x":12,"y":66,"z":-4},"stride":{"x":1,"y":0,"z":0},"count":3},"body_steps":[{"type":"break_block"},{"type":"place_block","item_id":"minecraft:cobblestone","auto_equip":true}]}]}
```
