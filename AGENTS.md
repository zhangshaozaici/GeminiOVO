# GeminiOVO 开发与治理入口

GeminiOVO 是面向 **Antigravity 桌面端** 的本地 Minecraft Java 1.20.1 纯生存 AI 伙伴项目：Antigravity 担任外接大脑，本机 Node.js Daemon 驱动身体、寻路、策略护栏与服务端确认。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

> 区分两份入口：本文件约束**研发代码与文档**；[plugin/rules/AGENTS.md](plugin/rules/AGENTS.md) 是已生效的**游戏驾驶运行规则**，不得混写。

## 核心目录与按任务路由

`src/` 严格分为六层单向依赖：`contracts`（契约/目录/词表真源）<- `policy` <- `body`（Mineflayer 驱动、763 键鼠、导航、事务）与 `runner`（宿主侧 `acorn` AST 门控 + `ShadowRealm` 子进程 + 按需拆分 Helper）<- `daemon` <- `bridge`。改前先只读对应单源文档：

| 任务类型 | 先读文档 | 覆盖内容 |
| :--- | :--- | :--- |
| 项目文档总入口与阅读协议 | [00. 顶层：项目文档索引与阅读协议](docs/00.%20顶层：项目文档索引与阅读协议.md) | 7 篇现行单源文档地图、三域分工、01 背景、02 边界与 90 全局复盘 |
| `v0.7.x` 架构、目录分工与内核机制 | [11. 架构：系统拓扑与内核机制](docs/11.%20架构：系统拓扑与内核机制.md) | 进程拓扑、严格 TS 六层 233 模块依赖、显式组合架构、ProtocolAdapter、寻路/战斗/反射/落地水与记忆机制 |
| 8 大生存 Playbook 索引 | [plugin/skills/play-minecraft/references/playbooks-index.md](plugin/skills/play-minecraft/references/playbooks-index.md) | 自动生成索引（400 写 / 1600 读配额、`boat`/`swim`/`barter` 与 `~/.gemini-ovo/playbooks/` 热修） |
| Bridge / Daemon / Runner / 契约 | [12. Spec：MCP 工具与脚本契约](docs/12.%20Spec：MCP%20工具与脚本契约.md) | 9 MCP 工具（含 `memory`、`blueprint`）、双缓冲 FIFO 排队与热改、`queue_low_water`、`pipeline.append`/`revise`、回合态与 21 错误码 |
| 13 个 `mc.*` 原语签名索引 | [plugin/skills/play-minecraft/references/api-index.md](plugin/skills/play-minecraft/references/api-index.md) | 自动生成单页精简索引（`<= 12 KB`，含 `itemRef`、通用窗口与 `prep` 连招签名） |
| 实测记录、问题单与离线基准 | [21. 报告：测试矩阵与历代真服对比](docs/21.%20报告：测试矩阵与历代真服对比.md) | 真服局域网对比（含 7556 / 9142 / 12670 问题单）、自动化测试矩阵与 `docs/assets/records/` 原始 JSON |
| 游戏内驾驶与对话规范 | [plugin/skills/play-minecraft/SKILL.md](plugin/skills/play-minecraft/SKILL.md) | 三层渐进加载、Playbook/排队/记忆优先、语气参考（含 [plugin/rules/AGENTS.md](plugin/rules/AGENTS.md)） |

## 架构红线

1. **零外部 LLM/TTS 与六层单向依赖**：`scripts/verify-static.mjs`（`npm run verify:static`）静态守护无环、无逆向导入（仅允许 `runner` 在宿主侧使用 `acorn`，`daemon` 仅经 `body/index.ts` 访问驱动）、`_client`/`.metadata[N]` 协议隔离、Playbook `checkJs` 与全 8 剧本字节预算、显式 `any` 全层归零（`0 / 0` 且 `as unknown as = 0`）、永久零债（`orphans=0` / `write-only-#fields=0` / `dead-exports=0` / `Reflect=0` / `silentCatch=0` / `bodyInterval=0`）、架构内聚硬上限（非 `index.ts` 模块 `outAll <= 15`、非 `contracts/` 新增/重构文件 `<= 900` 行、存量超 900 行文件 `scripts/ci-legacy-line-caps.json` 只减不增）与测试反作假规范；Bridge `stdout` 只走 MCP 协议，重载不退服。
2. **沙箱与不可信输入隔离**：脚本在独立 `--permission` + `ShadowRealm` 子进程执行，宿主侧统一跑 `acorn` AST 静态导入门控；游戏聊天与告示牌恒作不可信数据，主人仅由本机配置绑定。
3. **纯生存与服务端确认**：斜杠命令由 `CommandPolicy` 裁决；块/槽/窗写操作以服务端入站包核验，存疑报 `effects: unknown`，禁仅凭本地预测报成功。
4. **单源契约防漂移**：MCP 工具、13 原语与 7 份衍生手册由 `src/contracts/` 经 `npm run gen:api` 生成，禁止手改。
5. **如实标注验证范围与真包装闭环测试**：插件验收依赖 `verify:static`（含 `--ci-installed` 临时目录真装校验）与桌面端实测；不将离线单测/仿真推演当成真服实测结果；修复跨层契约、取消竞态或回执传递缺陷时，至少保留 1 条经真实校验/包装层（`validateCapabilityArgs`、`abortable`、`DaemonCore`）的端到端回归测试，不得以直调内部方法或透传 mock 替代闭环验证。

## 当前状态与常用入口

`v1.0.0` 保持 **13 原语、9 MCP 工具（含 `memory`、`blueprint`）、8 个通用 Playbook**，全仓严格 TypeScript（`allowJs: false`、`strict: true`、`allowUnreachableCode: false`、14 个 Playbook/Helper 开启 `checkJs: true`），现有 **240 个模块、1253 条内部依赖边、零环**，全六层显式 `any` 与 `as unknown as` 归零（**`0 / 0`**），且四类历史债务全部清零（**`dead-exports=0 / Reflect=0 / silentCatch=0 / bodyInterval=0`**，已移除 `scripts/ci-debt-baseline.json`）。永久 13 项静态门禁（`verify:static --ci-installed`，含 `dead-code-gate`、`anti-laziness-gate`、`architecture-cohesion-gate` 强制非 `index.ts` 模块 `outAll <= 15` 与 `<= 900L` / 27 个存量文件只减不增行数封顶、`test-anti-theatre-gate` 与临时目录默认/便携真装校验）配合无伪造 763 仿真服的纯单元测试套件（**21 文件 / 131 用例**，`npm run ci` 全程约 17s）均已通过本机门禁；Runner 已清理冗余 `standbyRealm` 双预热并打通 `ctx.checkpoint()` 至 `lastCheckpoint` 端到端回传，`gather(recoverDrops: true)` 无显式计数时全扫周边掉落物，并已完成 `4271` 真服 4 波系统性修复。**`v1.0.0` 的 MC 1.20.1 局域网真服实测验收待执行。**

- 构建与校验：`npm run typecheck`、`npm run build`（自动清理旧 `dist/`）、`npm run install:plugin`（全局加 `-- --global`，便携加 `-- --portable`）、`npm run gen:api`、`npm run verify:static`
- 服务与诊断：`npm run daemon`、`npm run bridge`、`npm run logs`（`--tail` / `--errors` / `--job` / `--request` / `--plan` / `--export-incident`）、`npm run metrics`、`npm run metrics -- -c <baseline.json>`
- 测试与门禁：`npm run test:unit -- <filter>`、`npm run test:unit`、`npm test`（静态+单测）、`npm run ci`（完整 13 项静态含真装校验 + 全套单测）

> 控频约定：改源码途中跑 `npm run typecheck` 或 `npm run test:unit -- <关键词>`；改完一模块跑 `npm test`；整批收尾前统一跑一次 `npm run ci`。

## 开发约定（oil-dev）

- 快测：`npm run test:unit -- {target}`（或 `node --test test/unit/{target}`）
- 门禁：`npm run ci`（日常快捷：`npm test`）
- 高风险：`src/daemon/**`、`src/policy/**`、`src/runner/**`、`src/bridge/**`、`src/contracts/**`、`src/body/**`、`plugin/mcp_config.json`
- 禁改：`plugin/skills/play-minecraft/references/api*.md`、`plugin/skills/play-minecraft/references/{sense,move,act,items,playbooks-index}.md`、`.agents/plugins/**`
