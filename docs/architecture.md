# GeminiOVO 技术架构（V6）

> 本仓库面向 Windows 本地 **Antigravity 桌面端** + 原版 **Minecraft Java 1.20.1**，免服务端 Mod、零外部 LLM Key、零 TTS。

## 一、定位、重构收敛与当前阶段

V6 延续**“玩家物理身体 + 策略护栏 + 服务端回执核验”**的宿主边界，将双层记忆与里程碑唤醒、行程选路、水下/划船通行、等候身体与非危急中断续作留在本机：

- **接口**：13 个通用键鼠原语（不扩容）、8 个 MCP 工具（新增 `memory`）和 `gemini-ovo://playbooks`。8 个通用 Playbook 覆盖选址与找资源（`survey`、`gather`）、移动与补给（`travel` 含 `boat`/`swim`、`transfer`、`sustain`）、依赖生产与建设养护（`produce`、`place`、`tend`）；支持整地、流体、灌溉和分区播种，不绑定单个农场方案。Helper 按 `core`/`box`/`mining`/`container`/`craft` 加载，保留本地热覆写。
- **验证入口**：`check:api` 核对 7 份生成参考，`check:plugin` 检查插件，`check` 运行快测与集成测，`test:offline` 和 `bench:offline` 运行本地 763 仿真。**V6 MC 1.20.1 原版局域网实机验证待执行**。

## 二、进程拓扑与仓库目录

```mermaid
flowchart LR
    AGY["Antigravity 桌面端\n(Plugin: rules + SKILL.md)"]
    BRG["Stdio MCP Bridge\n(轻量进程, stdout 仅走 MCP)"]
    DMN["Bot Daemon\n(127.0.0.1 私有 HTTP 常驻)"]
    RUN["Runner 子进程\n(Acorn 宿主校验 + ShadowRealm)"]
    POL["Policy 层\n(CommandPolicy + BlockWritePolicy)"]
    BODY["Body 层\n(763 原语 + ActionTxn + 导航 + 反射)"]
    MC["Minecraft 1.20.1\n(局域网 / 原版服)"]

    AGY <-->|Stdio MCP| BRG
    BRG <-->|127.0.0.1 HTTP + 握手校验| DMN
    DMN <-->|JSON 白名单 RPC| RUN
    DMN --> POL --> BODY
    BODY <-->|MC 1.20.1 协议 763| MC
```

- **守护连接与重连**：Daemon 独占绑定 `127.0.0.1:38471` 并校验随机密钥与协议/API 版本；关闭或重载 Bridge 时游戏连接不断线（见 [mcp-and-script-contracts.md](mcp-and-script-contracts.md)）。
- **目录结构**（MC 依赖隔离在 `src/body/`）：

```text
GeminiOVO/
├── AGENTS.md                         # 研发治理入口与按任务路由
├── docs/
│   ├── architecture.md               # 现行架构（本文档）
│   ├── mcp-and-script-contracts.md   # 8 MCP 工具、游标队列、沙箱与 13 原语边界
│   ├── benchmarks/                   # 测试矩阵、真服记录与离线基准档案
│   └── archive/                      # 已落地阶段规格归档
├── src/
│   ├── contracts/                    # 8 工具 Schema、13 原语、错误码、限额、item-catalog / item-nlp 与 20 张 1.20.1 知识卡
│   ├── policy/                       # 主人/好友三档信任、CommandPolicy、BlockWritePolicy
│   ├── body/                         # Mineflayer 驱动、protocol/、v5/、ActionTxn、combat/、inventory/（含 item-ref）、world/、world-query/、navigation/（含 water-and-boat）、reflex/
│   ├── runner/                       # 宿主侧 acorn AST 校验、子进程池（ShadowRealm）、8 Playbook 与按需 Helper
│   ├── daemon/                       # 状态机、ActionArbiter、MissionSupervisor、MemoryStore、ProjectManager、流水线、OwnerChat、EventLog、HTTP
│   └── bridge/                       # Stdio MCP 转发、Daemon 拉起附着、memory 离线可读转发、Playbook 资源与状态压缩
├── plugin/                           # Antigravity 插件源码（install:plugin 同步至 .agents/plugins/）
├── scripts/                          # gen-api-docs、check-plugin、install-plugin、metrics-report、demo-smoke、offline-bench
└── test/
    ├── fast/                         # 快测
    ├── integration/                  # Bridge + Daemon + Runner 联调
    └── offline-sim/                  # 离线 763 物理闭环、重放与基准
```

## 三、六层单向依赖约束

由 `test/fast/architecture-boundaries.test.js` 静态校验无环、无逆向导入及零 TTS/LLM 依赖：

| 层级 | 内聚职责 | 允许依赖 |
| :--- | :--- | :--- |
| `src/contracts/` | 8 MCP 工具、13 原语、错误码、协议、物品目录与 20 张 1.20.1 生存知识卡 | 零内部依赖 |
| `src/policy/` | 主人/好友三档信任、`CommandPolicy`、`BlockWritePolicy.checkUse` | `contracts` |
| `src/body/` | `BodyPort`、Mineflayer 适配、`input-763`、`v5/` 原语、`itemRef`、事务、水下/划船与导航 | `contracts`、`policy` |
| `src/runner/` | 宿主侧 `acorn` AST 门控、子进程池、`JsEnginePort` 与 Playbook 运行时 | `contracts`（及外部 `acorn`） |
| `src/daemon/` | 状态机、`ActionArbiter`、`MissionSupervisor`、`MemoryStore`、`ProjectManager`、本地流水线、`OwnerChat`、事件与 HTTP | `contracts`、`policy`、`runner`、`body` |
| `src/bridge/` | Stdio MCP 转发、心跳重附着、`memory` 离线可读转发、`desktopCompact` 增量跟踪 | `contracts` |

## 四、V6 通用键鼠、记忆与生存内核机制

1. **统一键鼠、763 协议挖矿、`itemRef` 与通用窗口（`src/body/protocol/`、`src/body/v5/`、`src/body/world/`、`src/body/inventory/`）**
   - `mc.say` 不持有写锁；`mc.look` 默认 `instant: true`。挖掘用 `expectedBlock` 防止误挖已变化的格，`quoteDig` 核对工具、呼吸和站位，`dig-763.js` 匹配服务端回执。
   - **精细物品句柄（`item-ref.js`）**：`mc.observe` 与 `mc.window` 输出携带 `epoch + containerRev + slot + itemId + durability + enchantSig + nbtHash` 的 `itemRef`；`mc.equip` / `mc.window` / `mc.use` / `mc.attack` 支持按 `itemRef` 精确引用，背包/窗口变动或跨代立即失效报错，避免多把同类不同附魔工具拿错。
   - **通用窗口与动态摆配方（`v5/window-executor.js`）**：支持 `inspect_slots` / `slot_options` 探测容器槽位分区与可放入规则，以及 `place_recipe` 依据 `minecraft-data` 配方布局手工摆槽并双边核验产出槽与原料净消耗；`produce`/`sustain`/`craft-helpers` 在配方书缺失时自动回退至 `place_recipe`。
   - **分拆围栏与拾取**：`PlacementVerifier` 解耦只读几何不确定性（`isGeometryUncertain` 在入站 `block_change` 确认破块后即清）与排他写锁（`isWriteLocked`），跨代/卸载/死亡自动清理；`PickupController` 统一拾取与槽位增量归因。
   - `mc.use` 覆盖桶、点火、潜行贴放、`want.block` 原地转化、吃/盾与显式 `gesture: 'fire'` 弓/弩弹道解算，容器开窗校验匹配并清理无效双箱状态；`mc.drop` 在通道内允许 `auto: true` 默认丢弃（仅 `stepAway: true` 要求前方通畅）。

2. **共享写围栏与统一事务核（`src/body/action-txn.js`、`src/body/placement-verifier.js`）**
   - 每次写租约内的 RPC 由 `createMutationRecord` 分开登记输入、待核验/已确认/被拒绝的写入、观测到的脚位和编辑量。发过移动输入并不等同于写了块或槽。反射接手时，无未决或已确认写入的暂停可续；已验进展按剩余目标续；仍有未决写入或本事务写围栏则报 `unknown`。
   - 共用最多 `128` 格写围栏（`2500ms` TTL）与 `#unclaimedInvTokens` 库存令牌池。宿主与沙箱共用 `classifyReceipt`，区分未发包、已验部分进展、拒绝和未知写入；服务端回滚即判 `rejected_by_server`。开窗时按 `windowSlot` 落操作，用 `changedSlots` 核对实际转移。

3. **区域图、滚动寻路与统一执行器**（`src/body/world-query/`、`src/body/navigation/`）
   - `WorldQuery` 与 `scanAround` 共享区块读取；`RegionGraph` 从已核验的边记住区块内连通面和跨区入口，按代际与区块变化失效，用作姿态图滚动加权 A*（`w = 1.35`）的提示。统一 `Executor` 执行步行、跳跃、游泳和预算内的编辑，复查实时几何、写围栏与服务端回执。
   - `surface` 目标要求有支撑、上方通天的干燥站位；`level` 要求指定脚位 Y，可约束水平搜索区；`overland` 要求到达指定 X/Z 附近的地表，可限定 Y。行程可有预算内的编辑段，多个移动腿共用编辑额度。普通坐标远行用有界中途点，不因未找到地形站位改投远处的埋地坐标。
   - `verifyNavigationStep` 用同一碰撞几何核验战斗的脚位、刹车空间和活动半径。普通 `mc.move` 的 `safe` 路线只允许天然清障和一块岸边踏脚；缺氧等危急移动保持零编辑，由 `planBreathEscape` 校验出口（含水下门、气泡柱与岩浆块潜行防烫）。
   - **水域通行与划船渡水（`src/body/navigation/water-and-boat.js`、`src/runner/playbooks/travel.js`）**：支持长距离水下分阶段换气规划（水面疾跑 -> 中途上浮或借水下门/气泡柱换气 -> 岩浆块潜行防烫 -> 终段下潜），以及船只渡水全闭环（放船确认实体 -> 上船确认 `vehicle` -> 划行 -> 靠岸下船并按 `recoverBoat` 回收确认入包）。
   - **`TacticalFrame`** 在作业启动与 RPC 回执边界把有界地形、危害、目标和库存证据送入沙箱（`ctx.tactical` / `lib.tactical()`）。`mc.move({ work })` 的 `selected` / `coveredIds` 表示当前站位可够到的工作面。配额版 `gather` 据此在封闭岩层按预算掘进、入洞后优先走通道，并按 `quotas` / `basis` 核对各项库存；`workY` 是作业高度偏好，`maxPlaceBudget` 限制搭路与照明。

4. **接战、双层记忆、自主唤醒与多人社交**（`src/body/combat/`、`src/body/autonomy-stack.js`、`src/daemon/`）
   - `Encounter`（`melee` / `ranged` / `auto`）与防御反射共用生存判断：接战 `fight`、掩护 `take_cover`、脱离 `break_contact`、恢复 `recover`。`mc.attack` / `mc.use` 支持单写租约内带检查点的原子 `prep` 连招（`equip` / `offhand` / `shield` / `aim`），前步未确认即中止，压缩换手空窗；综合真实伤害与威胁窗口、装备耐久与附魔、站位和撤离路线。危急撤离优先于普通工作。
   - **双层记忆与知识卡（`memory-store.js`、`seed-knowledge.js`）**：`<memoryDir>/worlds/<worldKey>.json` 按世界（局域网回环按 `profile` 稳定绑定，远端按 `profile@host:port`）与维度隔离存储家址、地标、箱子“上次看到”、当前打算、里程碑、停滞指纹与承诺；`<memoryDir>/character/<profile>.json` 存储跨档教训与 `forgottenIds` tombstone 防复活集合；串行写队列 + 原子重命名防并发损坏。内置 20 张 MC 1.20.1 生存知识卡按需检索。
   - **统一单模式里程碑唤醒与停滞避让（`project-manager.js`、`mission-supervisor.js`）**：按状态修订号边沿触发 `decision_needed` 与 `wait_triggered`（`dawn` / `inventory_delta` / `player_near` / `player_chat` / `timer`）并进入 `EventLog` 的 `attention` 集合；`StopLatch` 锁住后暂停自动推送。`MissionSupervisor` 跟踪 `(targetKey, inventorySignature, worldRevBucket)` 停滞指纹，无实证进展连续 3 次自动返回 `stall_deferred`。
   - **多人三档信任与承诺实证核销（`owner-registry.js`、`owner-chat.js`）**：本机 `profiles.json` 支持可选 `friends: string[]`，区分 `owner` / `friend` / `stranger`。`OwnerChat` 维护最多 8 条去重缓冲并分开处理动作意图与答话：新指令或纠偏触发 `owner_query_yield`，鼓励、闲聊与非指令问话不阻塞准入；仅对 `owner`/`friend` 登记低风险物资或协作承诺，且必须凭背包净减少或箱子净增加实证核销；陌生人仅友好闲聊，拒绝索取与指挥。主人回复、Playbook 进度和环境短句共用 `600ms` 间隔，只有环境短句消耗 `18s` 冷却。
   - 身体正被不可抢占反射占用时，Daemon 用 `waiting_for_body` 保留作业 ID 和原请求，清场后自动发放租约。客户端沿游标等回执，无需重试提交。
   - `run_script.pipeline` 在同一作业租约内共享限额并复查类型化引用。非危急 `paused_by_reflex` 后以已验进展续同一目标，不重放未知写入。回执先发布，本机步骤交接再等暖 Worker 确认静止（quiescence），干净后才复用。
   - `travel(retreat_home)` 使用当前作用域的 `home`/基地锚点提示或明确给出的点，没有可用家址时返回 `missing_home`。死亡和重生淘汰旧实体和作业证据；身体保留 `lastDeathHint`，其中旧坐标只帮助新代际找路，现场搜索、本人拾取回执和背包净增才证实捡回的物品。

## 五、不做的边界与后续收口

- **明确不做**：不做客户端/服务端 Mod、整合包或 Polymer 兼容，不内置 LLM 或 TTS，不放行未审计斜杠命令。
- **待实机验证**：离线仿真与快测覆盖 V6 全部新增机制、无内联 JS 回家熔炼与重生拾取；仍需在本地 MC **1.20.1** 原版局域网真服完成全流程实测。
- **后续演进**：按需将 `src/runner/` 切换为 QuickJS/WASM 运行时。
