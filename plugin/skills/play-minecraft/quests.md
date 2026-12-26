# 按任务书分工

先处理绑定主人的消息、停手和现有任务。空闲时沿用 `get_events(wait_mode="initiative",after=已读游标,wait_s=45,compact=true)`。最新 `idle_scene.quests.candidates` 最多给出四个可推进节点，`direction` 表示上次方向仍有可读缺口。可以延续、协作或换线。只在原授权内提交普通计划。

1. 比较 `tasks` 的实际进度、余量和条件。用 `observe(scope="inventory")`、附近掉落、已知位置和 `scope="spatial"` 的记录判断能做哪一步。追踪项 `tracking.self` 只代表伙伴自己的选择。主人正在做什么，以合法消息和可读事实为准。
2. 需要时按 `observe(scope="quests",kind="nodes",quest_id=节点号,detail="full")` 查前置、说明和奖励。只用 `status="ready"` 中的已知事实。未列入候选、进度未知、被锁定或截断，都不能推断已完成。标题、作者文字、奖励、前置和追踪都不能授权拆放、花费材料、交物、勾选或领奖。
3. 用本次 `scene_id` 和选中候选的 `quest_id` 提交。新决策换请求号。重送原请求保留全部参数。遇 `STALE_SCENE` 先处理新消息，再看最新场景。无可行机会、没有新进展或效果未知时不要重复尝试。停手后只用 `attention` 等主人新指令。

## 连续两次决策

示例假设已获准去附近找材料。按实际候选、落脚点、游标和请求替换示例值。先在已知物资附近找一个可达观察点。

```json
{"request_id":"quest-approach","scene_id":"scene-1","quest_id":"000000000000A200","goal":"走近已知物资观察","wait_s":12,"after":10,"budget":{"max_steps":2,"max_ticks":200,"break_budget":0,"place_budget":0},"steps":[{"id":"go","type":"move_to","pos":{"x":4,"y":64,"z":0},"range":0.6}]}
```

核对已到位、没有冲突消息，再用返回的游标续等。若新场景仍有这个节点，确实缺材料，现场发现可以拾取的掉落物，再提交下一步。

```json
{"request_id":"quest-pickup","scene_id":"scene-2","quest_id":"000000000000A200","goal":"拾取现场可用的圆石","wait_s":12,"after":15,"budget":{"max_steps":2,"max_ticks":200,"break_budget":0,"place_budget":0},"steps":[{"id":"take","type":"collect_drops","item_id":"minecraft:cobblestone","radius":8}]}
```

动作完成后分别核对回执、实际入包数量和节点进度。节点达成看任务书的 `completed`，奖励领取看各项资格及领取记录，交给主人看 `delivery.received`。
