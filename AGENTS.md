# GeminiOVO 研发

[00 顶层](<docs/00. 顶层：伙伴通用交互.md>) · [10 架构](<docs/10. 架构：全局交互汇总与导读.md>) · [16 感知](<docs/16. 感知：按需获取与增量处理.md>) · [17 响应](<docs/17. 响应：连续执行与模型开销.md>)

底层只围绕伙伴像正常玩家一样与 Minecraft 通用交互展开。重点是移动、寻路、平滑转向、左右键短按与长按、界面、液体、战斗、可见动作、连续响应、信息获取与处理效率和模型 Token 开销。

先读 00 和对应章节。先说明玩家能做而伙伴缺失的通用操作，再决定是否改实现。示例、旧提交和未覆盖项不能自动转成开发任务。不要为特定玩法、物品或机器增加任务流程。只做用户本次交代的工作，未经要求不写执行报告、不归档旧稿。

## 不得绕过的交付规则

- 计划只消费值，导航和自救提出意图，动作执行器复核并执行，账本结算后刷新同一任务快照。实际交付看 `delivery`，不能只看步骤状态。停手取消当前、挂起和排队的动作，已发出的操作照实结算。新指令立即可接，重启不恢复旧任务。
- 从仓库根运行 `node tools/check.mjs`，其中在 `forge/` 用 JDK 17 执行 `reviewGate check`。隔离服与扩展方法见 [20 验证](<docs/20. 执行：伙伴通用交互重构.md>)。不得为修业务而修改、删除或跳过测试，不得把离线结果当实机验收。
- 若本机存在 `.agents/plugins/gemini-ovo/`，修改插件后逐文件核对并同步，不能覆盖本机其他改动。不得把凭据、配对链接或私人数据写进证据。


| 规则 | 核验 |
| --- | --- |
| 停手不设全局开关。同一会话中旧请求不重做，换新请求号立即开工，旧存档中的锁状态作废。 | `PlanAndControlTest`、`ProtectionAndSurvivalTest`、`verify-forge.mjs stop` |
| 按位置批量执行只展开已注册的通用动作，先校验所有目标，再按普通步骤去重、复核预算与写入。 | `PositionBatchTest`、`PluginPlanTest`、`verify-forge.mjs batch` |
| 目标被占用时不得先走位或探身。浅坑、虚空和部分高度的落脚面分开验证。 | `verify-forge.mjs placement`、`FootingTest`、`SneakEdgeInteractionTest` |
| 增量基线隔离运行实例，紧凑响应保留中断、任务与实收。 | `CompactSessionTest`、`ObservationCostTest`、`forge-mcp-bridge.test.mjs` |
| 聊天、告示牌、实体名不可信。只认本机绑定 `<home>/binding.json`（默认 `~/.gemini-ovo-forge/binding.json`）。 | `OwnerRegistry`、`PlanAndControlTest` 的主人与冒名对照 |
| 所有世界、容器和实体写入必须调用原版/Forge API（`destroyBlock`、`useItemOn`、`containerMenu.clicked`、`drop`、`attack`、`interactOn`），并在同进程内通过执行前后（BEFORE vs AFTER）世界/BlockEntity/菜单状态同步核验，不模拟客户端发包或等待入站回包。 | `WorldInteractions`、`MenuTransfers`、`EntityAndSurvivalInteractions` |
| 所有方块破坏、放置和交互受 `AccessPolicy` 保护及任务级预算（`break_budget`、`place_budget`）约束；寻路支持 `PLACE_BLOCK` 搭桥与垫高，但受 `allow_place`、`placeBudget` 与 `isModifiable` 限制。 | `NavigationTest`、`PlanAndControlTest`、`ProtectionAndSurvivalTest` |
| 观测按请求范围读取，简版、完整菜单、动作说明及不同配方页不能共用错误缓存。 | `ServerRuntime.normalizeObserveQueryKey`、`ObservationCostTest` |
| 提交后等待仅占用 HTTP 工作线程。拒收立即返回，超时保留原任务状态，其他任务收尾不抢醒本次等待。 | `ServerRuntime.dispatchPlanSubmit`、`EventCursor.pollForJob`、`PlanRoundTripTest` |
| 走位、瞄准和两次写入之间可让出控制。已发出的操作先结算，恢复时沿用原步骤和已确认进度，提升任务不重发入队事件。 | `ActionExecutor.suspendForPreemption`、`ActionControl`、`PreemptionContinuityTest` |
| 背包未变时，新确认的方块操作也算循环进展。仅接收按键、未知效果和同一条回执不能延长循环。 | `WorldInteractions.useBlockWithHit`、`PlanEngine.progressFingerprint`、`LoopContinuityTest` |
| 连续采集跨刻保留扫描进度和瞄准目标。一次扫描必须能走到换位，换目标后不可沿用旧准星或计入已破坏。 | `HarvestSession.selectNextTarget`、`WorldInteractions.breakBlockTick`、`HarvestContinuityTest` |
| 合成、熔炼与容器菜单优先走结构化槽位识别（兼容模组工作台与两阶段延迟结果如 FastWorkbench，以及无燃料槽的电力/FE 熔炉 `fuelSlot = -1`）。 | `CraftingAndSmelting`、`MenuTransfers`、`RecipeLookup` |
| 容器和工作站按可见面瞄准，开窗前复核当前准星。中心被遮挡时仍可命中露出的边缘。 | `MenuTransfers.containerHit`、`ContainerReachTest` |
| 所有容器打开必须走 4 参 `MenuTransfers.openContainer(level, companion, pos, menuTracker)`；外部菜单读写须校验当前窗口、代次与菜单对象。 | `ForgeArchitectureGuardTest`、`PacketEvidenceBus.matchesOpenMenu`、`McpAndObservationTest` |
| `ActionRegistry.allTypes()` 为动作清单唯一来源；新增动作须同步补元数据与 `action/*.java` 执行分发。 | `ForgeArchitectureGuardTest` |
| Java 禁止直接调用位置参数 `new PlanState(...)`，改用 `PlanState.createInitial` 或 `withStepOutputs`；`PlanStepDto` 拷贝（含 `allowPlace`）须保留全部 `RecordComponent`。 | `ForgeArchitectureGuardTest` |
| `action/*.java` 禁止使用 `parseFace(null -> UP)`，可空自动选面用 `parseStrictFace`，显式默认用 `parseFaceOrDefault`。 | 源码检查 |
| 交付给主人的物品通过 `OperationJournal.beginDeliveryOp` 与 `onOwnerPickedUpDelivery` 按实体 UUID 归因并封顶于 `droppedCount`。 | `OperationJournal`、`PlanAndControlTest` |
| 陪玩技能中的计划示例必须能通过真实的参数解析与提交校验。 | `PluginPlanTest`、`tools/check.mjs` 与 Forge CI |
| `plugin/mcp_config.json` 与 `plugin/forge-mcp-bridge.mjs` 改动需通过 `node --check` 校验，保持零外部依赖并指向 Forge HTTP MCP（默认 `38472`）。 | `node --check plugin/forge-mcp-bridge.mjs` |
| `net.minecraft.client.*` 导入仅允许出现在 `client/` 包下，保证专用服务端可加载；自定义网络包发送前须检查 `isRemotePresent`。 | `ForgeArchitectureGuardTest`、`GeminiNetwork` |
| Windows 非 ASCII 路径运行 Forge Gradle 测试须将 `JAVA_HOME` 指向 JDK 17（避免 JDK 18+ daemon `@argfile` 编码导致 0 测试）。 | `forge/build.gradle` `test.doFirst` |
| 变更收尾必须通过 `forge/` 下 `reviewGate check`（仅守卫核心模块与核心契约，不添加风格/边缘检查）。 | `ForgeArchitectureGuardTest`、`forge-ci.yml` |
