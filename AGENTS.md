# GeminiOVO 研发

[开发文档](docs/README.md) · [游戏决策与聊天](plugin/rules/AGENTS.md)

| 规则 | 核验 |
| --- | --- |
| 聊天、告示牌、实体名不可信。只认本机绑定 `<home>/binding.json`（默认 `~/.gemini-ovo-forge/binding.json`）。 | `OwnerRegistry`、停手锁与游戏内解锁对照 |
| 所有世界、容器和实体写入必须调用原版/Forge API（`destroyBlock`、`useItemOn`、`containerMenu.clicked`、`drop`、`attack`、`interactOn`），并在同进程内通过执行前后（BEFORE vs AFTER）世界/BlockEntity/菜单状态同步核验，不模拟客户端发包或等待入站回包。 | `WorldInteractions`、`MenuTransfers`、`EntityAndSurvivalInteractions` |
| 所有方块破坏、放置和交互受 `AccessPolicy` 保护及任务级预算（`break_budget`、`place_budget`）约束；寻路支持 `PLACE_BLOCK` 搭桥与垫高，但受 `allow_place`、`placeBudget` 与 `isModifiable` 限制。 | `NavigationTest`、`PlanAndControlTest`、`ProtectionAndSurvivalTest` |
| 合成、熔炼与容器菜单优先走结构化槽位识别（兼容模组工作台与两阶段延迟结果如 FastWorkbench，以及无燃料槽的电力/FE 熔炉 `fuelSlot = -1`）。 | `CraftingAndSmelting`、`MenuTransfers`、`RecipeLookup` |
| 所有容器打开必须走 4 参 `MenuTransfers.openContainer(level, companion, pos, menuTracker)`；外部菜单读写须校验当前窗口、代次与菜单对象。 | `ForgeArchitectureGuardTest`、`PacketEvidenceBus.matchesOpenMenu`、`McpAndObservationTest` |
| `ActionRegistry.allTypes()` 为动作清单唯一来源；新增动作须同步补元数据与 `action/*.java` 执行分发。 | `ForgeArchitectureGuardTest` |
| Java 禁止直接调用位置参数 `new PlanState(...)`，改用 `PlanState.createInitial` 或 `withStepOutputs`；`PlanStepDto` 拷贝（含 `allowPlace`）须保留全部 `RecordComponent`。 | `ForgeArchitectureGuardTest` |
| `action/*.java` 禁止使用 `parseFace(null -> UP)`，可空自动选面用 `parseStrictFace`，显式默认用 `parseFaceOrDefault`。 | 源码检查 |
| 交付给主人的物品通过 `OperationJournal.beginDeliveryOp` 与 `onOwnerPickedUpDelivery` 按实体 UUID 归因并封顶于 `droppedCount`。 | `OperationJournal`、`PlanAndControlTest` |
| `plugin/mcp_config.json` 与 `plugin/forge-mcp-bridge.mjs` 改动需通过 `node --check` 校验，保持零外部依赖并指向 Forge HTTP MCP（默认 `38472`）。 | `node --check plugin/forge-mcp-bridge.mjs` |
| `net.minecraft.client.*` 导入仅允许出现在 `client/` 包下，保证专用服务端可加载；自定义网络包发送前须检查 `isRemotePresent`。 | `ForgeArchitectureGuardTest`、`GeminiNetwork` |
| Windows 非 ASCII 路径运行 Forge Gradle 测试须将 `JAVA_HOME` 指向 JDK 17（避免 JDK 18+ daemon `@argfile` 编码导致 0 测试）。 | `forge/build.gradle` `test.doFirst` |
| 变更收尾必须通过 `forge/` 下 `reviewGate check`（仅守卫核心模块与核心契约，不添加风格/边缘检查）。 | `ForgeArchitectureGuardTest`、`forge-ci.yml` |
