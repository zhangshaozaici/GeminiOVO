# GeminiOVO 开发与治理入口

GeminiOVO 是面向 **Antigravity 桌面端** 的本地 Minecraft Java 1.20.1 纯生存 AI 伙伴项目：Antigravity 担任外接大脑，本机 Node.js Daemon 驱动身体、寻路、策略护栏与服务端确认。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

> 区分两份入口：本文件约束**研发代码与文档**；[plugin/rules/AGENTS.md](plugin/rules/AGENTS.md) 是已生效的**游戏驾驶运行规则**，不得混写。

## 核心目录与按任务路由

`src/` 严格分为六层单向依赖：`contracts`（契约/目录/词表真源）<- `policy` <- `body`（Mineflayer 驱动、763 键鼠、导航、事务）与 `runner`（宿主侧 `acorn` AST 门控 + `ShadowRealm` 子进程 + 按需拆分 Helper）<- `daemon` <- `bridge`。改前先只读对应单源文档：

| 任务类型 | 先读文档 | 覆盖内容 |
| :--- | :--- | :--- |
| 项目文档总入口与阅读协议 | [00. 顶层：项目文档索引与阅读协议](<docs/00. 顶层：项目文档索引与阅读协议.md>) | `docs/` 00~99 平铺地图、三域分工、01 背景、02 边界与 90 全局复盘 |
| V6.2 架构、目录分工与内核机制 | [11. 架构：系统拓扑与内核机制](<docs/11. 架构：系统拓扑与内核机制.md>) | 拓扑、六层 149 模块依赖、双轨知识卡、FIFO 排队与回合态、Baritone 寻路与验证状态 |
| 8 大生存 Playbook 索引 | [plugin/skills/play-minecraft/references/playbooks-index.md](plugin/skills/play-minecraft/references/playbooks-index.md) | 自动生成索引（400 写 / 1600 读配额、`boat`/`swim` 与 `~/.gemini-ovo/playbooks/` 热修） |
| Bridge / Daemon / Runner / 契约 | [12. Spec：MCP 工具与脚本契约](<docs/12. Spec：MCP 工具与脚本契约.md>) | 8 MCP 工具（含 `memory`）、FIFO 排队、`pipeline.append`/`revise`、回合态与 20 错误码 |
| 13 个 `mc.*` 原语签名索引 | [plugin/skills/play-minecraft/references/api-index.md](plugin/skills/play-minecraft/references/api-index.md) | 自动生成单页精简索引（`<= 12 KB`，含 `itemRef`、通用窗口与 `prep` 连招签名） |
| 实测记录、问题单与离线基准 | [21. 报告：测试矩阵与历代真服对比](<docs/21. 报告：测试矩阵与历代真服对比.md>) | 真服局域网对比（含 7556 / 9142 问题单）、V6.2 自动化测试矩阵与 `docs/assets/records/` 原始 JSON |
| 游戏内驾驶与对话规范 | [plugin/skills/play-minecraft/SKILL.md](plugin/skills/play-minecraft/SKILL.md) | 三层渐进加载、Playbook/排队/记忆优先、语气参考（含 [plugin/rules/AGENTS.md](plugin/rules/AGENTS.md)） |

## 架构红线

1. **零外部 LLM/TTS 与六层单向依赖**：`test/fast/architecture-boundaries.test.js` 静态守护无环、无逆向导入（仅允许 `runner` 在宿主侧使用 `acorn`）；Bridge `stdout` 只走 MCP 协议，重载不退服。
2. **沙箱与不可信输入隔离**：脚本在独立 `--permission` + `ShadowRealm` 子进程执行，宿主侧统一跑 `acorn` AST 静态导入门控；游戏聊天与告示牌恒作不可信数据，主人仅由本机配置绑定。
3. **纯生存与服务端确认**：斜杠命令由 `CommandPolicy` 裁决；块/槽/窗写操作以服务端入站包核验，存疑报 `effects: unknown`，禁仅凭本地预测报成功。
4. **单源契约防漂移**：MCP 工具、13 原语与 7 份衍生手册由 `src/contracts/` 经 `npm run gen:api` 生成，禁止手改。
5. **如实标注验证范围**：插件验收依赖 `check:plugin` 与桌面端实测；不将离线单测/仿真推演当成真服实测结果。

## 当前状态与常用入口

V6.2 保持 **13 原语、8 MCP 工具、8 大通用 Playbook**，源码扩至 149 模块 / 602 边（零环）。在 V6（`7556` 真服实测）与 V6.1（`9142` 真服复测）基础上，V6.2 完成了五大巨型源码拆解与 `block-classes.js` 单源词表、知识卡片双轨生效（`survival-rules.js` 执行轨 + `knowledge-advisor.js` 事件边沿 ≤180 B `advisories` 推送轨）、`9142` 溺水/占锁/水下采矿/空指针/队列暂停修复，以及 Baritone/Azalea 风格寻路与掘放重构（`MiningCache`、O(1) 邻格预检、4 桶支配、多系数 `bestSoFar`、安全放块前缀、`GlobalOscillationWatchdog`、400ms 写确认宽限期）。全量门禁已通过（快测 1,186 / 集成 9 / 离线 102 / 基准 9/9 / 冒烟），**V6.2 MC 1.20.1 局域网真服复测待执行**。

- 插件与文档：`npm run install:plugin`（全局加 `-- --global`）、`npm run gen:api`、`npm run check:api`、`npm run check:plugin`
- 服务与诊断：`npm run daemon`、`npm run bridge`、`npm run metrics`、`npm run metrics -- -c <baseline.json>`
- 测试与基准：`node --test test/fast/<file>.test.js`、`npm run test:fast`、`npm run test:integration`、`npm run test:offline`、`npm run bench:offline`、`node scripts/demo-smoke.mjs --offline-only --isolated`、`npm run check`

> 控频约定：编码途中只跑 `node --check` 查语法；改完一模块跑关联局部快测；整批收尾前统一跑一次 `npm run check`。

## 开发约定（oil-dev）

- 快测：`node --test test/fast/{target}`
- 重测：`npm run test:integration`、`npm run test:offline`
- 门禁：`npm run check`
- 高风险：`src/daemon/**`、`src/policy/**`、`src/runner/**`、`src/bridge/**`、`src/contracts/**`、`src/body/**`、`plugin/mcp_config.json`
- 禁改：`plugin/skills/play-minecraft/references/api*.md`、`plugin/skills/play-minecraft/references/{sense,move,act,items,playbooks-index}.md`、`.agents/plugins/**`
