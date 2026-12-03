# GeminiOVO 开发与治理入口

GeminiOVO 是面向 **Antigravity 桌面端** 的本地 Minecraft Java 1.20.1 纯生存 AI 伙伴项目：Antigravity 担任外接大脑，本机 Node.js Daemon 驱动身体、寻路、策略护栏与服务端确认。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

> 区分两份入口：本文件约束**研发代码与文档**；[plugin/rules/AGENTS.md](plugin/rules/AGENTS.md) 是已生效的**游戏驾驶运行规则**，不得混写。

## 核心目录与按任务路由

`src/` 严格分为六层单向依赖：`contracts`（契约/目录/词表真源）<- `policy` <- `body`（Mineflayer 驱动、763 键鼠、导航、事务）与 `runner`（宿主侧 `acorn` AST 门控 + `ShadowRealm` 子进程 + 按需拆分 Helper）<- `daemon` <- `bridge`。改前先只读对应单源文档：

| 任务类型 | 先读文档 | 覆盖内容 |
| :--- | :--- | :--- |
| 项目文档总入口与阅读协议 | [00. 顶层：项目文档索引与阅读协议](<docs/00. 顶层：项目文档索引与阅读协议.md>) | `docs/` 00~99 平铺地图、三域分工、01 背景、02 边界与 90 全局复盘 |
| V7.0 架构、目录分工与内核机制 | [11. 架构：系统拓扑与内核机制](<docs/11. 架构：系统拓扑与内核机制.md>) | 拓扑、全仓严格 TS 六层 162 模块依赖、双轨知识卡、单主权自主内核、宏微导航与验证状态 |
| 8 大生存 Playbook 索引 | [plugin/skills/play-minecraft/references/playbooks-index.md](plugin/skills/play-minecraft/references/playbooks-index.md) | 自动生成索引（400 写 / 1600 读配额、`boat`/`swim` 与 `~/.gemini-ovo/playbooks/` 热修） |
| Bridge / Daemon / Runner / 契约 | [12. Spec：MCP 工具与脚本契约](<docs/12. Spec：MCP 工具与脚本契约.md>) | 8 MCP 工具（含 `memory`）、FIFO 排队、`pipeline.append`/`revise`、回合态与 21 错误码（含 `OBJECTIVE_BLOCKED`） |
| 13 个 `mc.*` 原语签名索引 | [plugin/skills/play-minecraft/references/api-index.md](plugin/skills/play-minecraft/references/api-index.md) | 自动生成单页精简索引（`<= 12 KB`，含 `itemRef`、通用窗口与 `prep` 连招签名） |
| 实测记录、问题单与离线基准 | [21. 报告：测试矩阵与历代真服对比](<docs/21. 报告：测试矩阵与历代真服对比.md>) | 真服局域网对比（含 7556 / 9142 / 12670 问题单）、自动化测试矩阵与 `docs/assets/records/` 原始 JSON |
| 游戏内驾驶与对话规范 | [plugin/skills/play-minecraft/SKILL.md](plugin/skills/play-minecraft/SKILL.md) | 三层渐进加载、Playbook/排队/记忆优先、语气参考（含 [plugin/rules/AGENTS.md](plugin/rules/AGENTS.md)） |

## 架构红线

1. **零外部 LLM/TTS 与六层单向依赖**：`test/fast/architecture-boundaries.test.js` 静态守护无环、无逆向导入（仅允许 `runner` 在宿主侧使用 `acorn`）；Bridge `stdout` 只走 MCP 协议，重载不退服。
2. **沙箱与不可信输入隔离**：脚本在独立 `--permission` + `ShadowRealm` 子进程执行，宿主侧统一跑 `acorn` AST 静态导入门控；游戏聊天与告示牌恒作不可信数据，主人仅由本机配置绑定。
3. **纯生存与服务端确认**：斜杠命令由 `CommandPolicy` 裁决；块/槽/窗写操作以服务端入站包核验，存疑报 `effects: unknown`，禁仅凭本地预测报成功。
4. **单源契约防漂移**：MCP 工具、13 原语与 7 份衍生手册由 `src/contracts/` 经 `npm run gen:api` 生成，禁止手改。
5. **如实标注验证范围**：插件验收依赖 `check:plugin` 与桌面端实测；不将离线单测/仿真推演当成真服实测结果。

## 当前状态与常用入口

V7.0 保持 **13 原语、8 MCP 工具、8 大通用 Playbook**，完成全仓严格 TypeScript 迁移（`allowJs: false`、`strict: true`、`strictNullChecks: true`，14 个零导入 Playbook/Helper 原样同步至 `dist/runner/playbooks/`），源码重组至 162 模块 / 660 边（零环）。在 V6（`7556`）、V6.1（`9142`）与 V6.2（`12670`）真服实测基础上，V7.0 分 V7-A~V7-F 6 批完成 12670 全量 28 项缺陷根因治理与架构重组：统一 `OBJECTIVE_BLOCKED` 契约与 `deriveOperationContext` 共享 `MutationTracker`、事件驱动容器记忆防属性翻转误失效、`JourneyOrchestrator` / `BoundedFrontierTracker` / `StallDetector` 宏微两层导航、单源 `exposure` 感知与剥岩采矿/合并掉落拾取闭环、单主权自主决策内核（`vital-policy`/`combat-arbitration`/`maintenance-policy`）、槽位感知多槽丢弃与受控窄矿道 2 格深隔离清包、床头 `part=head` + `actionBar` 协议解析与 `sustain`/`produce` 状态机修复，以及模块化 `OwnerChat` 与 4 条防再犯静态/行为回归守卫。全量自动化门禁已通过（`typecheck` / `build` / `check:api` / `check:plugin --installed` / 快测 1,219 / 集成 9 / 离线仿真 102 / 离线基准 9/9 / 离线冒烟），**V7.0 MC 1.20.1 局域网真服复测待执行**。

- 构建与校验：`npm run typecheck`、`npm run build`、`npm run install:plugin`（全局加 `-- --global`）、`npm run gen:api`、`npm run check:api`、`npm run check:plugin`
- 服务与诊断：`npm run daemon`、`npm run bridge`、`npm run metrics`、`npm run metrics -- -c <baseline.json>`
- 测试与基准：`npm run test:one -- test/fast/<file>.test.js`、`npm run test:fast`、`npm run test:integration`、`npm run test:offline`、`npm run bench:offline`、`node scripts/demo-smoke.mjs --offline-only --isolated`、`npm run check`

> 控频约定：编码途中只跑 `node --check` 查语法；改完一模块跑关联局部快测；整批收尾前统一跑一次 `npm run check`。

## 开发约定（oil-dev）

- 快测：`node --test test/fast/{target}`
- 重测：`npm run test:integration`、`npm run test:offline`
- 门禁：`npm run check`
- 高风险：`src/daemon/**`、`src/policy/**`、`src/runner/**`、`src/bridge/**`、`src/contracts/**`、`src/body/**`、`plugin/mcp_config.json`
- 禁改：`plugin/skills/play-minecraft/references/api*.md`、`plugin/skills/play-minecraft/references/{sense,move,act,items,playbooks-index}.md`、`.agents/plugins/**`
