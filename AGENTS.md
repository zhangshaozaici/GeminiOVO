# GeminiOVO 开发与治理入口

GeminiOVO 是面向 **Antigravity 桌面端** 的本地 Minecraft Java 1.20.1 纯生存 AI 伙伴项目：Antigravity 担任外接大脑，本机 Node.js Daemon 驱动身体、寻路、策略护栏与服务端确认。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

> 区分两份入口：本文件约束**研发代码与文档**；[plugin/rules/AGENTS.md](plugin/rules/AGENTS.md) 是已生效的**游戏驾驶运行规则**，不得混写。

## 核心目录与按任务路由

`src/` 严格分为六层单向依赖：`contracts`（契约/目录/词表真源）<- `policy` <- `body`（Mineflayer 驱动、763 键鼠、导航、事务）与 `runner`（宿主侧 `acorn` AST 门控 + `ShadowRealm` 子进程 + 按需拆分 Helper）<- `daemon` <- `bridge`。改前先只读对应单源文档：

| 任务类型 | 先读文档 | 覆盖内容 |
| :--- | :--- | :--- |
| 项目文档总入口与阅读协议 | [00. 顶层：项目文档索引与阅读协议](docs/00.%20顶层：项目文档索引与阅读协议.md) | 7 篇现行单源文档地图、三域分工、01 背景、02 边界与 90 全局复盘 |
| `v0.7.1` 架构、目录分工与内核机制 | [11. 架构：系统拓扑与内核机制](docs/11.%20架构：系统拓扑与内核机制.md) | 进程拓扑、严格 TS 六层 191 模块依赖、显式组合架构、ProtocolAdapter、寻路/跑酷与记忆机制 |
| 8 大生存 Playbook 索引 | [plugin/skills/play-minecraft/references/playbooks-index.md](plugin/skills/play-minecraft/references/playbooks-index.md) | 自动生成索引（400 写 / 1600 读配额、`boat`/`swim`/`barter` 与 `~/.gemini-ovo/playbooks/` 热修） |
| Bridge / Daemon / Runner / 契约 | [12. Spec：MCP 工具与脚本契约](docs/12.%20Spec：MCP%20工具与脚本契约.md) | 8 MCP 工具（含 `memory`）、FIFO 排队、`pipeline.append`/`revise`、回合态与 21 错误码（含 `OBJECTIVE_BLOCKED`） |
| 13 个 `mc.*` 原语签名索引 | [plugin/skills/play-minecraft/references/api-index.md](plugin/skills/play-minecraft/references/api-index.md) | 自动生成单页精简索引（`<= 12 KB`，含 `itemRef`、通用窗口与 `prep` 连招签名） |
| 实测记录、问题单与离线基准 | [21. 报告：测试矩阵与历代真服对比](docs/21.%20报告：测试矩阵与历代真服对比.md) | 真服局域网对比（含 7556 / 9142 / 12670 问题单）、自动化测试矩阵与 `docs/assets/records/` 原始 JSON |
| 游戏内驾驶与对话规范 | [plugin/skills/play-minecraft/SKILL.md](plugin/skills/play-minecraft/SKILL.md) | 三层渐进加载、Playbook/排队/记忆优先、语气参考（含 [plugin/rules/AGENTS.md](plugin/rules/AGENTS.md)） |

## 架构红线

1. **零外部 LLM/TTS 与六层单向依赖**：`scripts/verify-static.mjs`（`npm run verify:static`）静态守护无环、无逆向导入（仅允许 `runner` 在宿主侧使用 `acorn`，`daemon` 仅经 `body/index.ts` 访问驱动）、`_client`/`.metadata[N]` 协议隔离、Playbook `checkJs` 与全 8 剧本字节预算、显式 `any` 全层归零（`0 / 0` 且 `as unknown as = 0`）与测试目录规范；Bridge `stdout` 只走 MCP 协议，重载不退服。
2. **沙箱与不可信输入隔离**：脚本在独立 `--permission` + `ShadowRealm` 子进程执行，宿主侧统一跑 `acorn` AST 静态导入门控；游戏聊天与告示牌恒作不可信数据，主人仅由本机配置绑定。
3. **纯生存与服务端确认**：斜杠命令由 `CommandPolicy` 裁决；块/槽/窗写操作以服务端入站包核验，存疑报 `effects: unknown`，禁仅凭本地预测报成功。
4. **单源契约防漂移**：MCP 工具、13 原语与 7 份衍生手册由 `src/contracts/` 经 `npm run gen:api` 生成，禁止手改。
5. **如实标注验证范围与真包装闭环测试**：插件验收依赖 `verify:static`（含 `--ci-installed` 临时目录真装校验）与桌面端实测；不将离线单测/仿真推演当成真服实测结果；修复跨层契约、取消竞态或回执传递缺陷时，至少保留 1 条经真实校验/包装层（`validateCapabilityArgs`、`abortable`、`DaemonCore`）的端到端回归测试，不得以直调内部方法或透传 mock 替代闭环验证。

## 当前状态与常用入口

`v0.7.1`（预发布版；未通过长期真服流畅验收前统一使用 `0.x` 版本号，稳定后再切 `1.x` 正式版）保持 **13 原语、8 MCP 工具、8 个通用 Playbook**，全仓严格 TypeScript（`allowJs: false`、`strict: true`、`strictNullChecks: true`，14 个零导入 Playbook/Helper 开启 `checkJs: true` 并与 `acquire-helpers.ts` 经 `manifest.json` 同步至 `dist/runner/playbooks/`），现有 **191 个模块、926 条内部依赖边、零环**，全六层显式 `any` 与 `as unknown as` 均已清零（**`0 / 0`**）。在 `v0.7.0`（12670 全量 28 项缺陷修复）、`v0.7.1` 寻路 4 波与 Wave 0–6 MC 1.20.1 生存逻辑全链路治理基础上，已完成 6 阶段系统架构重构与全自主外接大脑对话改造（详录见 [11. 架构](docs/11.%20架构：系统拓扑与内核机制.md) 与 [21. 报告](docs/21.%20报告：测试矩阵与历代真服对比.md)）：彻底消除 `DaemonCore` 与 `MineflayerDriver` 原型 Mixin 改为显式组合与 5 桶会话、通过 `ProtocolAdapter` 与 `entity-metadata-1201.ts` 隔离全部裸 `_client`/元数据访问、实现单通 IPC JSON/子区块修订缓存与全链路 `request_id` 追踪、借 TS Project References 隔离 `test/helpers/fake-body-adapter.ts` 并清零全仓 7,112 处显式 `any`、建立声明式 `PLAYBOOK_DESCRIPTORS` + 8 剧本预算 + AST 覆写组装 + 双端回环与 `--portable` 插件安装，并彻底移除本地机械模板回复改为实证 `world_moment` 与定向社交搭话唤醒大脑自由作答。统一 9 项静态门禁（`verify:static`，含默认与 `--portable` 双真装校验）、`FlightRecorder` 因果日志、2×2 CI 矩阵与覆盖率下限棘轮（含 `worker-entry.js` 与 Playbook V8 覆盖率合并）及标准三层测试（`unit` 31 文件 / 267 用例、`integration` 4 套件 / 118 用例、`e2e` 9/9 生存目标 + 6 项基线微基准）均已通过本机门禁，**`v0.7.1` MC 1.20.1 局域网真服复测待执行**。

- 构建与校验：`npm run typecheck`、`npm run build`、`npm run install:plugin`（全局加 `-- --global`，便携加 `-- --portable`）、`npm run gen:api`、`npm run verify:static`
- 服务与诊断：`npm run daemon`、`npm run bridge`、`npm run logs`（`--tail` / `--errors` / `--job` / `--request` / `--plan` / `--export-incident`）、`npm run metrics`、`npm run metrics -- -c <baseline.json>`
- 测试与门禁：`npm run test:unit -- <filter>`、`npm run test:unit`、`npm run test:integration`、`npm run test:e2e`、`npm test`（静态+单测）、`npm run ci`（完整 CI 门禁）

> 控频约定：改源码途中跑 `npm run typecheck` 或 `npm run test:unit -- <关键词>`；改完一模块跑 `npm test`；整批收尾前统一跑一次 `npm run ci`。

## 开发约定（oil-dev）

- 快测：`npm run test:unit -- {target}`（或 `node --test test/unit/{target}`）
- 重测：`npm run test:integration`、`npm run test:e2e`
- 门禁：`npm run ci`（日常快捷：`npm test`）
- 高风险：`src/daemon/**`、`src/policy/**`、`src/runner/**`、`src/bridge/**`、`src/contracts/**`、`src/body/**`、`plugin/mcp_config.json`
- 禁改：`plugin/skills/play-minecraft/references/api*.md`、`plugin/skills/play-minecraft/references/{sense,move,act,items,playbooks-index}.md`、`.agents/plugins/**`
