# 系统架构与内部机制

GeminiOVO 把决策和执行拆在两端。你的 AI 客户端（Antigravity、Claude Code、Codex、Cursor、Claude Desktop 等）通过标准 MCP 下达高层意图，本机常驻的 Node.js Daemon 管着游戏连接、寻路、战斗求生、脚本沙箱和服务端确认回执。接口定义与错误码见 [mcp-contract.md](mcp-contract.md)，设计边界与静态约束见 [design-boundaries.md](design-boundaries.md)。

## 进程拓扑

```mermaid
flowchart LR
    AGY["AI Agent\n(Antigravity / Claude / Cursor / Codex)"]
    BRG["Stdio MCP Bridge\n(轻量进程, stdout 只走 MCP)"]
    DMN["Bot Daemon\n(127.0.0.1 私有 HTTP 常驻)"]
    RUN["Runner 子进程\n(Acorn 宿主校验 + ShadowRealm)"]
    POL["Policy 层\n(CommandPolicy + BlockWritePolicy)"]
    BODY["Body 层\n(763 原语 + ActionTxn + 导航 + 反射)"]
    MC["Minecraft 1.20.1\n(局域网 / 原版服)"]

    AGY <-->|Stdio MCP| BRG
    BRG <-->|127.0.0.1 HTTP + HMAC| DMN
    DMN <-->|JSON 白名单 RPC| RUN
    DMN --> POL --> BODY
    BODY <-->|MC 1.20.1 协议 763| MC
```

Daemon 绑定在本机回环地址（统一归一化 `127.0.0.1`、`::1` 与 `localhost`，默认 `127.0.0.1:38471`，使用随机端口 `0` 时自动避开 Fetch 禁用端口），通过共享随机密钥和 HMAC 校验客户端身份，并在 HTTP 监听前预热 `ScriptRunner` 子进程。Bridge 随时可以关闭或重载，游戏连接留在 Daemon 里不会断线。

## 仓库目录

Minecraft 协议与 Mineflayer 依赖全部隔离在 `src/body/` 内部：

```text
GeminiOVO/
├── AGENTS.md                         # 研发约定与门禁入口
├── README.md / README_EN.md          # 中英文项目主页
├── bin/                              # 统一 CLI（gemini-ovo.mjs：setup / doctor / bridge / daemon）
├── docs/                             # 架构、契约与设计边界文档
├── .github/workflows/                # ci.yml（Windows / Ubuntu × Node 22 / 24）
├── src/
│   ├── contracts/                    # 9 工具 Schema、13 原语、Playbook 描述符、21 错误码、物品与生存常量
│   ├── policy/                       # 主人/好友三档信任、CommandPolicy、BlockWritePolicy
│   ├── body/                         # Mineflayer 驱动、driver/、txn/、protocol/、v5/、combat/、reflex/、inventory/、world/、world-query/、navigation/
│   ├── runner/                       # 宿主侧 Acorn AST 校验、子进程池、8 个 Playbook、Helper 与 SHA-256 清单
│   ├── daemon/                       # daemon-core、core/（7 个子服务与 SessionGuard）、ActionArbiter、FlightRecorder、MissionSupervisor、JobQueueManager、MemoryStore、ProjectManager、OwnerChat、EventLog、PrivateHttpServer
│   └── bridge/                       # Stdio MCP 转发、Daemon 拉起与心跳附着、离线 memory 转发、guide/playbooks 资源与增量状态压缩
├── plugin/                           # Antigravity 插件与通用 play-minecraft Skill
├── scripts/                          # verify-static（13 项门禁）、setup-agent、doctor、run-tests、logs-inspect、gen-api-docs、check-plugin、install-plugin、copy-playbooks、metrics-report
└── test/
    ├── helpers/                      # FakeBodyAdapter（隔离至 dist-test/，不进生产产物）
    └── unit/                         # 22 组领域与跨边界单元测试（135 用例）
```

## 六层单向依赖

`src/` 共有 241 个严格 TypeScript 模块，由 `npm run verify:static` 保证零环、零逆向导入，且零 LLM SDK / TTS 依赖：

| 层级 | 职责 | 允许依赖 |
|---|---|---|
| `src/contracts/` | MCP 工具与原语 Schema、错误码、日志轮转工具、物品与生存规则常量（`survival-rules`、`COMBAT_THRESHOLDS`） | 无内部依赖 |
| `src/policy/` | 主人/好友三档信任、`CommandPolicy`、`BlockWritePolicy` | `contracts` |
| `src/body/` | `BodyPort`、Mineflayer 适配、763 键鼠原语、`itemRef`、写确认事务、水下与划船、导航、战斗与反射 | `contracts`、`policy` |
| `src/runner/` | 宿主侧 `acorn` AST 门控、子进程池、`JsEnginePort` 与 Playbook 运行时 | `contracts`（及外部 `acorn`） |
| `src/daemon/` | 状态机、`ActionArbiter`、`FlightRecorder`、`MissionSupervisor`、`MemoryStore`、`ProjectManager`、流水线、`OwnerChat`、事件队列与私有 HTTP | `contracts`、`policy`、`runner`、`body` |
| `src/bridge/` | Stdio MCP 协议适配、心跳重附着、离线 `memory` 转发、状态增量跟踪与内置指南 | `contracts` |

## 核心运行机制

### 1. 玩家键鼠原语、协议适配与通用窗口

位置在 `src/body/protocol/`、`src/body/v5/`、`src/body/world/` 和 `src/body/inventory/`。

- **键鼠与挖掘**：`mc.say` 不占写锁，`mc.look` 默认瞬发并支持只传 `yaw` 或 `pitch` 保留另一角。挖掘用 `expectedBlock` 防止误挖已变更的方块，`quoteDig` 在动手前核对工具、水中呼吸和站位，`dig-763.ts` 匹配服务端确认包。复活后会在进入 `ready` 前强制发一次 `held_item_slot` 同步快捷栏。消耗品（食物、药水、牛奶桶、蜂蜜瓶）纳入 `actionTxn` 槽位扣减与空瓶核验。
- **物品句柄与窗口**：`mc.observe` 和 `mc.window` 返回带 `epoch`、`containerRev`、`slot`、`itemId`、`durability`、`enchantSig` 和 `nbtHash` 的 `itemRef`（普通可堆叠物品做 SHA-256 缓存）。协议层统一处理 1.20.1 的 40 槽锻造台布局、复活清窗、盾牌冷却和低 TPS 挖掘补偿。`window-executor.ts` 支持 `inspect_slots`、`slot_options`、按配方过滤的 `craft` 与手工摆槽 `place_recipe`，并在写前拦截 7 类工作站只读输出槽、潜影盒嵌套和误消耗附魔工具。
- **交互与拾取门控**：开箱会校验箱顶遮挡和 16 格内的猪灵守卫敏感度（`checkPiglinSensitivity`），拦截非交易村民、未驯服或无鞍坐骑、下界倒水和低血末影珍珠。挖掘前自动守卫刷怪笼、紫水晶母岩、虫蚀块、含水块、猪灵金块以及低耐久附魔工具。`PickupController` 处理 2 格内合并掉落物的重绑，`executeDrop` 核对距离、视线和脚下灾害。

### 2. 写围栏与统一事务核

位置在 `src/body/txn/`（由 9 个子模块构成，`placement-verifier.ts` 和 `action-txn.ts` 作为薄门面导出）。

- 每次写租约内的 RPC 都通过 `createMutationRecord` 和 `deriveOperationContext` 登记输入、待核验写入、已确认写入、被拒写入和编辑量。只读几何不确定性（`isGeometryUncertain`）与排他写锁（`isWriteLocked`）分开维护，跨代、卸载区块或死亡时自动清理。
- 全局共享最多 `128` 格写围栏（`2500ms` TTL）和库存令牌池。宿主与沙箱共用 `classifyReceipt` 区分未发包、已验部分进展、服务端回滚（`rejected_by_server`）和状态未知（`unknown`）。反射层临时借走身体时，无未决写入可直接续作，已有部分确认进展则按剩余量续作，存在未决写入或本事务写围栏时如实报 `unknown`。

### 3. 地形缓存、DDA 射线与寻路执行器

位置在 `src/body/world-query/` 和 `src/body/navigation/`。

- **体素缓存与视线**：`SubchunkCache` 用 53 位安全整数子区块键配合 `(cx, secY, cz)` 子区块修订号增量失效，连接态直读 `prismarine-world` 状态 ID 并跨规划复用，区块卸载即刻失效。热路径使用 `atXYZ` / `surfaceAtXYZ` 与空围栏 `O(1)` 快路径减少对象分配。视线检测走 $O(N)$ 三维 Amanatides-Woo DDA，`nearSculkSensor` 在 `Y > 16` 跳过扫描，站位预筛放行楼梯、半砖与耕地。
- **规划与执行**：滚动加权 A*（`w = 1.35`）采用干/编辑双桶前缘 `BoundedFrontierTracker`（各 16 项）、荒野模式 35ms 零编辑快通与 `1.8×` 绕路优先两阶段搜索，以及 `MiningCache` 工具掩码缓存。长距离行程经 `JourneyOrchestrator` 按垂直（`dy > 12`）与水平（`dh > 68`）中继分段，执行器做 4 边前瞻和 30ms 局部修补（`tryLocalRepair`）。`route: "safe"` 默认零破放块（允许开关木门和栅栏门），全程禁踩耕地，水下缺氧优先 1 格破空换气或侧移靠岸，支持划船与收船闭环。

### 4. 沙箱、战斗反射、控制面与日志

位置在 `src/runner/`、`src/body/{combat,reflex}/`、`src/daemon/` 和 `src/bridge/`。

- **脚本沙箱与 Playbook**：Playbook 和 Helper 通过 `PLAYBOOK_DESCRIPTORS` 与 `PLAYBOOK_HELPER_REGISTRY` 声明依赖和字节预算，打包时生成 `dist/runner/playbooks/manifest.json` 核验 SHA-256。子进程走单通 JSON IPC，带 `25s` 失活看门狗和 `160 / 144 / 192 MiB` 内存档位，并把沙箱内的 `ctx.checkpoint()` 端到端传回 `lastCheckpoint`。
- **战斗与求生反射**：阈值统一来自 `src/contracts/survival-rules.ts` 的 `COMBAT_THRESHOLDS`。`melee.ts` 把高伤害工具（石、铁、钻、下界合金镐与铲）作为次于剑斧三叉戟的应急武器，`defense-planner.ts` 在无食物残血被逼角时触发 `corneredSelfDefense` 反击，`encounter/` 按相对最近敌怪的真实拉距（`>= 2.5m`）判定撤退是否停滞。反射层端到端传递 `lifeSaving` 标记，不抢占前台主动逃生（`escape` / `surface` / `retreat_home`），落地水在接地或水中直接短路零读取。
- **Daemon 控制面与热刷新**：`daemon-core.ts` 组合 7 个核心子服务，由 `SessionGuard` 统一持有 `epoch`、`stopLatch` 与 `cleanupChain`。`MissionSupervisor` 负责多步计划、蓝图切片与停滞记账，`JobQueueManager` 管着上限 6 的有界 FIFO 队列和热改，`MemoryStore` 负责世界与角色双层记忆（带版本号 Schema 迁移、世界指纹隔离和 `forgottenIds` 墓碑）。Daemon 通过 HMAC 鉴权的 `POST /reload-profiles` 支持在线热刷新配置和主人名单，无需重启进程。
- **因果日志与健壮通信**：`FlightRecorder` 将 `lease`、`http`、`runner`、`fence`、`nav` 等追踪写入 `~/.gemini-ovo/trace.ndjson`（可用 `GEMINI_OVO_TRACE_PATH` 覆盖），采用 `200ms` / `64` 条微批落盘与 `5 MiB × 3` 轮转，异常退出时同步刷盘，可用 `npm run logs` 跨轮转文件按 `--request` / `--plan` 排查。`PrivateHttpServer` 限制并发和请求体超时（`15s`）并按心跳剔除失联附着端，`StdioMcpBridge` 控制并发背压并优雅处理管道关闭。
