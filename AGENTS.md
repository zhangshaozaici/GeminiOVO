# GeminiOVO 研发

[开发文档](docs/README.md) · [游戏决策与聊天](plugin/rules/AGENTS.md)

| 规则 | 核验 |
| --- | --- |
| 聊天、告示牌、实体名不可信。只认本机绑定。旧 Node 版使用 `~/.gemini-ovo/profiles.json`，Forge 单独使用 `<home>/binding.json`。 | `OwnerRegistry`、Forge 隔离服的绑定与停手对照 |
| Forge 业务改动先复现再修复。按行为补回归，不跳过失败或为测试放宽生产逻辑。 | [Forge CI](forge-acceptance/README.md) 的 `check`。涉及游戏行为加跑 `liveCheck`，发布前加跑 `dualEnvCheck`。 |
| 世界和背包写入须有服务端入站包作证。仅客户端预测成功时返回 `effects: "unknown"`，禁止自动重放。 | `PlacementVerifier`、`classifyReceipt` |
| Forge 放置、方块右键和寻路开门共用 `BlockWriteRunner.recordInteractionResult`。已调用原生交互后不能按未发出退款，迟到取消不得擦除未决回执。 | `OperationJournal.cancelOpBeforeClick`、`WaveDBlockAndBudgetTest`、隔离服 `W-place` |
| 跨层契约、取消竞态和回执修复至少留一条经过真实校验或包装层的回归测试。 | 评审调用链，见 `journey.test.js` |
| Forge 迟到回执只结算原任务、原步骤正在等待的那笔操作。缺少操作号或匹配证据时，禁止推进、重发或发布步骤输出。 | `OperationJournal.buildJobReceiptForPlanning`、`PlanState.confirmsAwaitedWrite`、`PlanSafetyTest` |
| 采集目标由 `HarvestSession` 按指定顺序筛选后限量。选点失败只记一次，换装失败由外层步骤结算后清理。 | `ActionExecutorCompositeTest`、`HarvestLoopPlannerTest` |
| 换装、采集、分批取放和熔炼的单笔回包只能续接原阶段，不能代表整步完成。采集续接保留原目标，不重新扫描。 | `ActionExecutor.ReceiptContinuation`、隔离服 `W-C2-late`、`F4`、`F5` |
| `src/` 和 `plugin/mcp_config.json` 属高风险，合并前跑 `npm run ci`。 | 分报离线结果与 Minecraft Java 1.20.1 局域网实测 |
| 所有容器打开必须走带 `evidenceBus` 和 `contextTag` 的 5 参 `MenuTransfers.openContainer`，禁止无归因开箱。 | 5 参唯一签名 + `ForgeArchitectureGuardTest` |
| 外部菜单的读取、点击和步骤引用须匹配仍然打开的窗口、代次和菜单对象。自身背包视图不得返回外部光标物品。 | `PacketEvidenceBus.matchesOpenMenu`、`MenuSession`、`ObservationMemoryTest`、`ActionControlTest` 的 R10 |
| 动作结果依赖步骤状态时，先构造回执再清理。关闭菜单前也要保留拒绝原因。 | `ActionExecutor.finishStep`、`denyMenuAccess`、`ForgeArchitectureGuardTest`、隔离服熔炼中途撤权用例 |
| Java 禁止直接调用位置参数 `new PlanState(...)`，改用 `PlanState.createInitial` 或 `withStepOutputs`；`PlanStepDto` 拷贝须保留全部记录字段。 | `ForgeArchitectureGuardTest` |
| `ActionExecutor` 禁止使用 `parseFace(null -> UP)`，可空自动选面用 `parseStrictFace`，显式默认用 `parseFaceOrDefault`。 | 删除 `parseFace` + `ForgeArchitectureGuardTest` |
| `ActionRegistry.allTypes()` 为动作清单唯一来源；新增动作须同步补元数据、执行器分发和写前未决守卫，禁止测试硬编码列表。 | `ForgeArchitectureGuardTest`、`ActionControlTest` |
| Windows 非 ASCII 路径运行 Forge Gradle 测试须将 `JAVA_HOME` 指向 JDK 17（避免 JDK 18+ daemon `@argfile` 编码导致 0 测试）。 | `forge/build.gradle` `test.doFirst` |
| 并行/Swarm 分支收尾必须通过 `reviewGate` + `check`（Forge）与 `npm run ci`（Node）；以后审查与 CI 守卫仅改或拓展最核心模块与核心业务逻辑，不加外观/风格/边缘检查。 | `ForgeArchitectureGuardTest`、`forge-ci.yml` `review` job |
