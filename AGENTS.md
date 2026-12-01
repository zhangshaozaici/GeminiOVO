# GeminiOVO 开发与治理入口

GeminiOVO 是面向 **Antigravity 桌面端** 的本地 Minecraft Java 1.20.1 纯生存 AI 伙伴项目：Antigravity 担任外接大脑，本机 Node.js Daemon 驱动身体、寻路、策略护栏与服务端确认。**零外部模型 SDK/Key、零 TTS、服务端零 Mod。**

> 区分两份入口：本文件约束**研发代码与文档**；[plugin/rules/AGENTS.md](plugin/rules/AGENTS.md) 是已生效的**游戏驾驶运行规则**，不得混写。

## 核心目录与按任务路由

`src/` 严格分为六层单向依赖：`contracts`（契约/目录/词表真源）<- `policy` <- `body`（Mineflayer 驱动、763 键鼠、导航、事务）与 `runner`（宿主侧 `acorn` AST 门控 + `ShadowRealm` 子进程 + 按需拆分 Helper）<- `daemon` <- `bridge`。改前先只读对应单源文档：

| 任务类型 | 先读文档 | 覆盖内容 |
| :--- | :--- | :--- |
| V6.1 架构、目录分工与内核机制 | [docs/architecture.md](docs/architecture.md) | 拓扑、六层依赖、双层记忆、FIFO 排队与回合态、区域图、水域/战斗与验证状态 |
| 8 大生存 Playbook 索引 | [plugin/skills/play-minecraft/references/playbooks-index.md](plugin/skills/play-minecraft/references/playbooks-index.md) | 自动生成索引（400 写 / 1600 读配额、`boat`/`swim` 与 `~/.gemini-ovo/playbooks/` 热修） |
| Bridge / Daemon / Runner / 契约 | [docs/mcp-and-script-contracts.md](docs/mcp-and-script-contracts.md) | 8 MCP 工具（含 `memory`）、FIFO 排队、`pipeline.append`/`revise`、回合态与 20 错误码 |
| 13 个 `mc.*` 原语签名索引 | [plugin/skills/play-minecraft/references/api-index.md](plugin/skills/play-minecraft/references/api-index.md) | 自动生成单页精简索引（`<= 12 KB`，含 `itemRef`、通用窗口与 `prep` 连招签名） |
| 实测记录、问题单与离线基准 | [docs/benchmarks/README.md](docs/benchmarks/README.md) | 真服局域网对比（含 V6 7556 问题单）、V6.1 自动化测试矩阵与历代演进档案 |
| 游戏内驾驶与对话规范 | [plugin/skills/play-minecraft/SKILL.md](plugin/skills/play-minecraft/SKILL.md) | 三层渐进加载、Playbook/排队/记忆优先、语气参考（含 [plugin/rules/AGENTS.md](plugin/rules/AGENTS.md)） |

## 架构红线

1. **零外部 LLM/TTS 与六层单向依赖**：`test/fast/architecture-boundaries.test.js` 静态守护无环、无逆向导入（仅允许 `runner` 在宿主侧使用 `acorn`）；Bridge `stdout` 只走 MCP 协议，重载不退服。
2. **沙箱与不可信输入隔离**：脚本在独立 `--permission` + `ShadowRealm` 子进程执行，宿主侧统一跑 `acorn` AST 静态导入门控；游戏聊天与告示牌恒作不可信数据，主人仅由本机配置绑定。
3. **纯生存与服务端确认**：斜杠命令由 `CommandPolicy` 裁决；块/槽/窗写操作以服务端入站包核验，存疑报 `effects: unknown`，禁仅凭本地预测报成功。
4. **单源契约防漂移**：MCP 工具、13 原语与 7 份衍生手册由 `src/contracts/` 经 `npm run gen:api` 生成，禁止手改。
5. **如实标注验证范围**：插件验收依赖 `check:plugin` 与桌面端实测；不将离线单测/仿真推演当成真服实测结果。

## 当前状态与常用入口

V6.1 保持 **13 原语、8 MCP 工具、8 大通用 Playbook**。在 V6（双层持久化 `memory`、20 张 1.20.1 知识卡、`itemRef`、通用窗口/`place_recipe`、战斗 `prep` 连招、水下气穴与划船闭环、三档信任社交）完成首次 MC 1.20.1 局域网实测（端口 `7556`）后，V6.1 落地了三批根因修复与调度升级：复活快捷栏强制同步与药水/蜂蜜瓶消耗实证、`tier_40` 进食退避与同块开关门交互、前台有界 FIFO 排队（上限 6、`queue_paused` 暂停恢复）与运行/排队中 `pipeline.append`/`revise`、内存回合状态机（`<runtime_state>.turn` 与异步 `decision_needed` 解耦），以及默认安全开门、防踩耕地、农耕/配方/开箱/拼大箱/拾取/单轴转头等根因修复。**V6.1 MC 1.20.1 局域网真服复测待执行**。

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
