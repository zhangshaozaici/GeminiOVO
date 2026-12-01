# GeminiOVO V6 局域网真服实测问题记录（2026-12-01，端口 7556）

- **测试时间**：`2026-12-01 03:53` – `04:24`（`UTC+8` / 本地时间；`metrics.json` 更新时间戳 `2026-12-01T12:24:54.495Z`）
- **测试环境**：Minecraft Java `1.20.1` 原版局域网真服（本机 `auto-lan` 发现，端口 `7556`），主玩家 `ZSHqwert`，角色 `GeminiOVO`（`local` 档案）
- **测试约束**：全程只观察并记录问题，**未对仓库代码与文档契约做任何修复或改动**
- **后续处置状态**：本问题单暴露的全部 9 类问题已按根因拆分为 B1 / B2 / B3 三批在 **V6.1** 落地修复并补齐回归测试（对应归档规格见 [v6.1-root-cause-and-queue-turn-plan.md](../archive/v6.1-root-cause-and-queue-turn-plan.md)），待再次在 MC 1.20.1 局域网真服复测验收
- **实际游玩内容**：连入游戏 → 收割并补种基地旁 9×9 小麦田 → 砍木制作 2 个箱子并在田边拼成大箱子存入作物 → 取家里箱子钻石制作全套钻石工具与剑 → 补齐最后一格踩泥与草地格 → 屋里睡觉过夜 → 补充面包与火把 → 远离基地前往矿洞挖铁 → 阵亡后协同主人捞回装备与金胡萝卜/药水/盾牌 → 排查进食与喝药失败问题 → 依主人指示安全下线

---

## 一、实测总览指标（摘自 `npm run metrics`）

| 指标项 | 实测值 | 明细 |
| :--- | :--- | :--- |
| 运行时长 (`Uptime`) | `31m14.6s` | 结束状态 `offline (epoch 4)`，含 1 次阵亡重生（`epoch 1 -> 3`）与 1 次显式退服 |
| 总作业数 (`Jobs`) | `87`（`85.1% <= 25s`） | `sync=74, async=13, errors=17, P95=54555ms, avg_caps=14.33` |
| Token 估算 | `46,399`（`533.3/job`） | `req=8779, resp=37620, mcp_calls=181` |
| 状态增量压缩 | 节省 `46%` | `renders=130, full=47640, emitted=25716, dedup_saved=29328c` |
| 写操作确认率 | `93.4%` | `sent_ok=398, partial=17, unknown/indoubt=11, not_sent=156` |
| 告警 (`Alerts`) | 2 条 `CRITICAL`、1 条 `WARN` | `unknown_effects=11`、`fenced_write_cells=1`、`mc.move issue rate 33% (294 calls)` |
| 反射统计 (`Reflex`) | 共 `108` 次 | `ok=28, failed=76, threw=3, preempted=2 (physical_failed=74)` |
| 高频阻塞原因 Top 5 | — | `no_path: 47`、`search_budget: 17`、`move_timeout: 15`、`paused_by_reflex: 14`、`companion_pacing: 10` |
| 缺失回执统计 | — | `food_consume_receipt=6`、`food_vitals_receipt=6` |

---

## 二、高优先级与关键功能问题

### 1. 残血状态下吃金胡萝卜与喝药水失效，且触发 `tier_40` 反射每 5 秒死循环

- **严重程度**：严重（直接阻塞生存回血与后续 `gather` 任务）
- **发生上下文**：角色在水下险些溺亡游回岸边后，`health: 3.166667938232422`、`food: 17`（低于自然回血线 18）、背包内有 `golden_carrot x30` 与主人投喂的 `potion x1`。
- **实测现象**：
  1. **进食反射持续失败并抢占控制权**：`tier_40` 进食反射约每 `5.0s–5.2s` 触发一次（如 `seq 219, 220, 221, 223, 224, 233–239, 252–254, 261–268`，`metrics` 记录每次耗时 `1801–1816ms`），结果全部为 `outcome: "unconfirmed"`，`food` 始终停在 `17`、`golden_carrot` 始终为 `30`。
  2. **`sustain` 吃金胡萝卜同样失败**：调用 `sustain({ needs: ["food"], minFood: 20 })`（`job_id: 6aa9030f-af2f-4d62-a20b-9287f5be9ad6`）耗时 `1849ms` 后返回 `status: "unconfirmed", reason: "food_consume_receipt", effects: "unknown"`。
  3. **显式 `mc.use` 手动长按吃金胡萝卜同样失败**：在未被反射打断的间隙调用 `mc.use({ via: "held", held: "golden_carrot", gesture: "hold", holdMs: 1850 })`（`job_id: 26933693-2a43-4658-aa0b-7a5003c55c0b`），完整执行 `1898ms` 后仍返回 `status: "unconfirmed", reason: "food_consume_receipt", missing: ["food_consume_receipt", "food_vitals_receipt"]`；其余多次长按（`2000ms` / `2200ms` / `2400ms`）均被 `tier_40` 反射以 `paused_by_reflex` 抢断。
  4. **连带阻断 `gather` Playbook**：调用 `gather` 挖铁（`job_id: 26b42eff-18fa-4cf3-ab76-52bf85594c68`）时，因 `hp: 3.2 < 12` 内部自动前置调用 `sustain`（`checkpoint: { book: "sustain", step: 1 }`），再次触发 `food_consume_receipt` 后直接升级报错退出，导致残血状态下无法通过 `gather` 继续采矿。
  5. **喝药水虚假返回成功但实际未消耗**：装备 `potion` 到主手调用 `mc.use({ via: "held", held: "potion", gesture: "hold", holdMs: 2000 })`（`job_id: bf2dbbe9-b2ec-49bd-af91-7aaf92a4a2a8`，耗时 `2023ms`），返回 `status: "ok", effects: "confirmed"`，但实测 `potion` 仍为 `1`（无空瓶产生）、`health` 仍为 `3.166667938232422`、`potionEffects` 为空；`mc.use` 对药水缺少类似食物的真实消耗校验。
  6. **初始自动进食阈值偏低**：在 `hp: 3.2, food: 17` 无法自然回血时，系统虽将 `golden_carrot` 切到了主手（`eq.h = golden_carrot`），但此前未在安全状态自动吃满以触发自然回血（而此前 `food: 14` 时吃 `bread` 曾成功过两次）。

---

### 2. `produce` 制作火把时，在已有 20 块煤炭的情况下仍把全部 7 根原木烧成木炭

- **严重程度**：高（资源严重浪费、额外消耗圆石与耗时）
- **发生上下文**：背包已有 `coal: 20`、`oak_log: 7`、`cobblestone: 11`、`stick: 7`，调用 `produce({ item: "torch", count: 24, autoDependencies: true })`（`plan_id: 1312180e-f4f2-490a-bb2c-2396fdff01d2`）。
- **实测现象**：`produce` 的 `autoDependencies` 在执行过程中消耗了 `-4` 圆石（从 `11` 变为剩余后含熔炉逻辑）并把背包内**全部 `7` 根 `oak_log` 消耗殆尽**，合成出 `charcoal: +6(6)`，随后再用 `coal: -6(14)` 和 `stick: -6(1)` 合成了 `24` 根 `torch`（`rev=68` → `rev=70`）。也就是说明明有 `20` 块现成煤炭，依赖规划仍走了造熔炉烧木炭的路径，白白烧光全部原木。

---

### 3. `tend` 收割遗漏东半边 24 株成熟小麦、踩坏耕地且漏报 `remaining: 0`

- **严重程度**：高（核心农耕行为结果不完整且自报已完成）
- **发生上下文**：基地旁 `9×9` 麦田（`x: 151..159, y: 89..90, z: -107..-99`，共 80 格农田 + 1 格中心水）。
- **实测现象**：
  1. **缺漏大片成熟作物并误报 `remaining: 0`**：调用 `tend({ action: "harvest", crop: "wheat", radius: 24, replant: true })`（`job_id: 261c8c4e-9a4c-4b59-b882-2b962008464c`）收割 `11` 株后返回 `status: "ok", remaining: 0`。随即用 `mc.observe({ what: "box" })` 全格扫描，发现东半边 `x: 156..159` 实际仍有 **21–24 株** `age: 7` 的成熟小麦完全未被收割。
  2. **区域参数高度语义隐晦且误报 `already_satisfied`**：使用 `origin: {x: 151, y: 90, z: -107}, size: {x: 9, y: 1, z: 9}`（作物层 `y=90`）调用 `tend`（`job_id: e1615387-4afb-4ca4-b178-0701a57562ae`）时，仅用 `15ms` 即返回 `harvested: 0, remaining: 0, reason: "already_satisfied"`；只有改为传入耕地层 `y=89`（`size.y = 1`）时才会收割 `y=90` 的作物。而传入 `size.y = 2`（想同时包进耕地与作物）时又报 `BAD_ARGUMENT: Farm area must be one ground layer of up to 256 cells (side <= 32).`。
  3. **踩踏耕地与末格补种失败**：`tend` 收割过程中将 `(154, 89, -100)` 的 `farmland` 踩变回 `dirt`，最后剩 `(157, 90, -104)` 1 格未补种时因 `reason: "no_stance"` 升级中断（`job_id: 386b6837-0b7a-427d-962b-1461b3d8b8dc`）。
  4. **`action: "plant"` 把田内水格与未耕草地当成错支撑方块报错**：对已存在 `water`（`155, 89, -103`）和 `grass_block`（`151, 89, -99`）的 `9×9` 区域执行 `tend({ action: "plant", crop: "wheat" })`（`plan_id: df908968-79d6-443e-a36e-603f2d033673`）时，实际种上唯一空耕地后，仍因那 2 格非耕地返回 `remaining: 2, reason: "wrong_crop_support"` 并触发 `needs_attention` 错误。

---

### 4. `survey({ kind: "containers", inspect: true })` 未实际开箱探测

- **严重程度**：中（功能与文档承诺不符）
- **发生上下文**：站在屋内距离多个可达木箱 `4.1–4.7` 格处，调用 `survey({ kind: "containers", includeContainers: true, inspect: true, radius: 10 })`（`job_id: 1188dedf-a8e7-4c43-b27f-c84d4a3a008f`）。
- **实测现象**：文档注明 `Set inspect: true for live container contents`，但该次调用仅耗时 `27ms`、`api_calls: 3`，返回的全部 7 个箱子 `contents` 仍全部为 `"never_inspected"`，并未实际打开任何一个可达箱子读取物品。改用脚本逐一 `mc.use(want: { window: true })` + `mc.observe({ what: "window" })` 才正常读出箱内物品。

---

### 5. `mc.use` 交互已有方块（开门）被防覆盖策略误拦

- **严重程度**：中（导致直接按文档常见写法开门失败）
- **发生上下文**：屋内 `oak_door`（`144, 91, -97`）处于关闭状态，调用 `mc.use({ via: "block", aim: { pos: {x: 144, y: 91, z: -97} }, want: { block: "oak_door", props: { open: true } } })`（`job_id: 05b91872-09f5-450f-9215-df0f4840996b`）。
- **实测现象**：尽管目标方块本身就是 `oak_door` 且目的只是切换门扇开关状态，仍被策略拦截并报错 `policy_denied: "Target cell (144,91,-97) is occupied and overwrite is forbidden."`；改用 `want: { targetProps: { open: true } }` 后才能正常开门。

---

### 6. 寻路与移动类问题（关门不出屋、`place` 假堵路、长途超时、水下逃生）

- **严重程度**：中–高（`metrics` 显示 `mc.move` 异常率高达 `33%`，`no_path: 47`、`move_timeout: 15`）
- **实测现象**：
  1. **闭门无法自动开门出门**：在屋内关门状态执行 `tend`（`job_id: aa9bd2d9-5623-4a0b-acba-b84ae10ac76b`）时，`mc.move` 未能打开门口 `(144, 91, -97)` 的 `oak_door`，而是向右撞到东墙 `(148, 92, -98)` 报 `no_path`。手动推开门后同一任务立刻走通。
  2. **`place` 内部寻路报 `no_path` 而同路径 `travel` 秒通**：站在 `(144.5, 91, -96.4)` 调用 `place` 放箱子到 `(151, 91, -98)` 时，`mc.move` 在 `(147, 90, -98)` 报 `no_path`（`plan_id: 04946e0f-f902-4ed1-9bc6-b9bb4b9a35f1`）；随后紧接着用 `travel({ to: {x: 150, y: 90, z: -98}, route: "safe" })`（`job_id: 64ec5c1d-b390-4011-b0cc-c6e60ad2d445`）仅 `1.7s`、零改块即顺畅走过同一位置。
  3. **长距离 `travel(retreat_home)` 单段易超时**：从约 110 格外的树林 `(161, 93, -208)` 触发 `retreat_home` 回基地 `(143, 91, -99)` 时，走到半路 `(154.7, 87, -164.7)` 触发 `move_timeout` 中断（`seq 75`），需外部手动修订加 `timeoutMs: 60000` 并 `resume` 才走回家。
  4. **砍树高处原木报 `no_stance` 并遗留掉落物**：砍北侧橡树时（`job_id: eb458e9a-fb98-4952-8af5-0c3bb20a6625`），经历 `move_timeout` 后因高处原木缺站位报 `no_stance`，且地上遗留 `oak_log` 未捡；切换 `route: "wilderness", maxBreakBudget: 6` 清理树叶后才砍完。
  5. **挖矿挖煤 `search_budget` 中断且遗漏已挖出的掉落物**：挖煤时（`job_id: 44577d06-7279-4c13-94a9-d9a7caaecf61`）在 `(228.4, 75, -161.5)` 因 `search_budget` 停下，旁边 4–6 格处留着 9 块已挖落地的煤未被捡起。
  6. **指定 `workY: 16` 下矿初始 `mc.move` 超时存疑**：在地表 `y=75` 调用 `gather(quotas: { raw_iron: 64 }, workY: 16)`（`job_id: abfa852f-96d0-4e40-9ea9-b5633d8f1a8e`），向下挖掘到 `y=59` 时触发 `move_timeout` 并返回 `effects: "unknown"` / `unconfirmed_effect`。
  7. **水下溺水反射原地挣扎未及时侧移到近处气穴**：在 `(197.5, 31.1, -140.5)` 触发 `tier_10` 溺水逃生反射期间，持续垂直挣扎导致血量跌至 `3.2`；而水平相距约 4–5 格的 `(201.4, 37, -138.5)` 即为可站立透气岸边，显式调用 `travel` 后 7.5s 即安全游上岸。
  8. **遗留 1 处未释放写围栏告警**：`npm run metrics` 结束统计出现 `CRITICAL fenced_write_cells: 1 call(s) left active write fence lock(s)` 与 `unknown_effects: 11`。

---

## 三、机制、文档与参数契约问题

### 7. `recoverDrops` 文档示例与后端校验直接冲突

- **实测现象**：
  - `plugin/skills/play-minecraft/SKILL.md` 的遗物拾取示例明确传 `"anchor":{"x":36,"y":64,"z":8}`（且未传 `deathPos`）；
  - 但实际调用 `gather({ recoverDrops: true, anchor: ..., item: ... })` 时报错：`BAD_ARGUMENT: "Use deathPos instead of anchor with recoverDrops."`；
  - 若不传 `deathPos`（想原地拾取附近树下掉落的原木），`gather({ recoverDrops: true, item: "oak_log" })` 也会直接报 `reason: "missing_death_pos"` 拒绝执行。

---

### 8. 局部观察与交互参数细节问题（6 项）

| 编号 | 模块 / 参数 | 实测问题 |
| :--- | :--- | :--- |
| 8.1 | `tend` 坐标参数 | 仅传 `origin` 不传 `size` 时报 `BAD_ARGUMENT: "Provide area or origin + size."`，`playbooks-index.md` 未说明两者必须成对出现 |
| 8.2 | `place` 的 `cells[]` 格式 | 按常规 `{ x, y, z }` 数组传入 `cells` 报 `BAD_ARGUMENT: "Unexpected parameter \"x\" in cells[]."`，索引未标明内部对象结构 |
| 8.3 | `place` 并排箱子朝向 | 同一侧站位连续在东西相邻两格放箱子时，两个箱子均为 `facing: "west", type: "single"` 未能自动识别需沿南北轴或调整朝向拼成大箱子 |
| 8.4 | `sustain` 的 `minToolTier` | 传入 `"stone"` 报 `BAD_ARGUMENT: "Param \"minToolTier\" must be an integer."`，索引未注明需传数字等级 |
| 8.5 | `travel` 的 `overland` 意图 | 只传 `overland: {x, z}` 未同步传 `intent: "overland"` 时报 `BAD_ARGUMENT: "Supply only the target for the matching journey intent."` |
| 8.6 | `mc.look` 角度参数 | 仅传 `pitch` 调整俯仰角时报 `BAD_ARGUMENT: "Params \"yaw\" and \"pitch\" must be provided together."`，而 `api-index.md` 签名为 `yaw?: number; pitch?: number` |

---

### 9. 状态推送、快答识别与战斗生存细节（3 项）

1. **`runtime_state` 背包增量滞后一帧**：多次观察到（如 `rev=21` 放第一个箱子后未立即吐出 `chest: -1(1)`，到 `rev=22` 才反映上一动消耗；`rev=53` 取走并种下 1 颗种子后仍显示 `wheat_seeds: +1(1)`，到 `rev=54` 才更新为 `-1(0)`），单步刚结束时的增量视图可能短暂滞后一个快照周期。
2. **玩家指令被本地快答误拦截为状态查询**：当主人 `ZSHqwert` 在聊天发指令 `"你副手放火把吧有怪就瞬间切盾牌"`（`seq 218`）时，本地对话分类将其判为 `local_answered: true` 并自动回复了当前主副手与护甲状态（`"我主手拿着金胡萝卜，副手拿着盾牌，身上没穿护甲。"`），而未执行副手切换意图。
3. **洞穴战斗未及时拉盾或提前进食导致阵亡**：第 1 轮下矿（`seq 152–167`）面对骷髅与僵尸时，连续近战挥剑后直到 `low_health: 2` 才尝试触发 `mc.use` 吃食物，3 秒后阵亡在 `(196, 37, -139)`；同时部分远程/高处掉落物拾取与背包确认存在未捡全现象（`metrics`：`dig_obtained=11, dig_uncollected=42`）。

---

## 四、已确认工作正常的亮点（对照参考）

- `auto-lan` 端口自动发现（`7556`）、重连代际管理、死亡重生（`epoch 1 -> 3`）及 `disconnect` 显式退服全程稳定。
- `memory(mark_landmark)`（`home` 与 `farm_chest`）、`produce` 自动化依赖制作 5 件钻石工具与面包、`transfer(stash / fetch)` 精准核销数量均运行可靠。
- `sustain(needs: ["rest"])` 夜间入睡跳过黑夜、`travel(overland)` 百格长途零破块跑图、`pipeline` 运行中动态 `revise` + `resume` 均在真服实机验证通过。
