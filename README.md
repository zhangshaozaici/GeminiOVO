<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="GeminiOVO：面向 Antigravity 桌面端的 Minecraft Java 1.20.1 原版纯生存 AI 伙伴系统，零外部 Key、服务端零 Mod、协议 763 服务端回执核验">
</p>

<p align="center">
  <a href="#快速上手">快速上手</a> ·
  <a href="#实测证据与验证状态">实测证据</a> ·
  <a href="#系统架构与接口">系统架构</a> ·
  <a href="#能力清单">能力清单</a> ·
  <a href="./docs/00.%20顶层：项目文档索引与阅读协议.md">完整文档</a>
</p>

GeminiOVO 让 **Antigravity 桌面端** 直接扮演 **Minecraft Java 1.20.1** 纯生存伙伴的高层决策大脑，把高频移动、分段寻路、采矿拾取、战斗求生与协议确认留给本机 Node.js 常驻 Daemon 执行。系统不接外部模型 Key、不包含 TTS，也不要求客户端或服务端安装任何 Mod。

---

## 实测证据与验证状态

<p align="center">
  <img src="./assets/readme/proof-board.svg" width="100%" alt="GeminiOVO 真实 MC 1.20.1 局域网实测数据（12670 单局 1h46m 挖齐 64 粗铁、66 粗金、64 钻石）与 v0.7.1 预发布严格 TypeScript 13 项静态门禁（233 模块 / 1,232 边零环、显式 any 0/0、零结构债、113 条真实边界单测）">
</p>

| 验证层级 | 命令 | 当前结果（`v0.7.1` 预发布 / 含 4 波架构收口与去伪存真 CI/CD） |
| :--- | :--- | :--- |
| 静态门禁（13 项合一） | `npm run verify:static` | **13 / 13 PASS**（严格 TS + `allowUnreachableCode: false` + Playbook `checkJs`、233 模块 / 1,232 边零环、显式 `any` **`0/0`**、`as unknown as = 0`、永久零债 `orphans=0 / write-only-#fields=0 / dead-exports=0 / Reflect=0 / silentCatch=0 / bodyInterval=0`、架构内聚 `outAll <= 15` 与 27 个存量大文件只减不增、反测试作假门禁、7 份文档同步、默认与 `--portable` 双真装校验、全 8 剧本预算） |
| 领域与跨边界不变量单测 | `npm run test:unit` | **113 / 113** 通过（17 个业务域与真实生产者→中间件→消费者跨边界不变量测试文件，耗时 ~7.4s；已彻底移除伪造 763 协议仿真服、假 E2E 与注水覆盖率棘轮） |
| 完整 CI 门禁 | `npm run ci` | 本机全绿，全程约 **17s**（13 项静态门禁含 `--ci-installed` 临时目录双真装 + 113 单测；GitHub Actions `2×2` 双平台双 Node 矩阵） |

> **版本与验证范围说明**：本项目在真服长期实测流畅且无明显缺陷前统一采用 `0.x` 预发布版本号（正式稳定版再切入 `1.x`）。历史已完成 7 轮 MC 1.20.1 原版局域网真服实测（留存 5 份原始 JSON 与 `7556` / `9142` / `12670` 对照数据）。当前版本已完成 `blueprint` 建筑蓝图工具、4076 战斗/反射/热路径/挖矿根因修复、4 波高内聚低耦合架构收口（全部 12 个超大枢纽拆降至 `<= 850L` & `outAll <= 15`、四类结构债归零）以及 13 项防 AI 偷懒与假测试静态门禁；上述结果为**本机静态门禁与 113 条离线单测实测通过**，**MC 1.20.1 局域网真服实机复测待执行**，离线数据不替代真服实测。

<details>
<summary>展开查看历代真服局域网实测横向对比（v0.5 → v0.7.1）</summary>

| 阶段 / 记录 | 环境 | 时长 / 作业 | 写确认率 | `mc.move` 异常率 / 耗时 | 关键观察 |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `v0.5` 首测 (`2026-11-27`) | 真服局域网 | 20m16s / 29 作业 | 94.5% | 40.8% / P95 16.8s | 跑通原语与状态压缩（66.6%） |
| `v0.5` 挖铁 64 (`2026-11-27`) | 真服局域网 | 42m06s / 42 作业 | 87.7% | 48.4% / P95 10.0s | 实收 889 掉落物，暴露 `search_budget`(73) |
| `v0.5.1` / `v0.5.2` (`10512`) | 真服局域网 | 1h22m / 59 作业 | **97.8%** | 12.7% / P95 978.9ms | 实得 1,390 矿、拾取 3,946 掉落；内联 JS 偏多 |
| `v0.5.2` (`4744`) | 真服局域网 | 18m17s / 14 作业 | 91.9% | 38.1% / P95 25.0s | 4 次阵亡与闲聊卡滞，催生 `v0.5.3` 战斗与围栏重构 |
| `v0.6.0` (`7556`) | 真服局域网 | 31m15s / 87 作业 | 93.4% | 33.0%（294 次） | 均摊 Token 降至 **533.3**、85.1% 首窗完成 |
| `v0.6.1` (`9142`) | 真服局域网 | 33m18s / 46 作业 | 60.0% | 70.9%（172 次） | 0 内联 JS + FIFO 排队生效；暴露溺水占锁 |
| `v0.6.2` (`12670`) | 真服局域网 | 1h46m / 78 作业 | 65.9% | 68.8%（`search_ms` 1.84s） | 挖齐 64 铁/66 金/64 钻并熔炼；暴露 28 项缺陷催生 `v0.7.0` |
| `v0.7.1`（当前预发布 / 4 波架构收口） | 本地 CI（13 静态 + 113 单测） | 17s 完整门禁全绿 | 跨边界不变量闭环 | 移除伪造 763 仿真服与假 E2E | 严格 TS 零 `any`、233 模块 / 0 环 / 零结构债、4076 战斗与热路径根因修复、`blueprint` 工具落地，待真服复测 |

完整档案与原始 JSON 复现方式见 [21. 报告：测试矩阵与历代真服对比](docs/21.%20报告：测试矩阵与历代真服对比.md)。

</details>

---

## 核心机制

- **证据先于进度**：所有方块、槽位、窗口与丢弃操作必须等待 MC 1.20.1 服务端入站包核验。确定性受阻返回 `OBJECTIVE_BLOCKED` 与结构化诊断，真实存疑如实上报 `effects: unknown`，不靠本地预测伪报成功。
- **确定性执行与自主求生**：`mc.move` 内置轻量 `JourneyOrchestrator` 自动拆解垂直与水平分段、$O(N)$ 三维 Amanatides-Woo DDA 射线检测与 `BoundedFrontierTracker` 增量前缘追踪；战斗与反射共用单源 `COMBAT_THRESHOLDS`，支持应急工具反击、无食物残血绝境反击与真实拉距逃跑判定，水下硬禁止进食反射并优先 1 格破空换气。
- **沙箱隔离与三档信任**：脚本在 `--permission` + `ShadowRealm` 暖子进程中运行，宿主侧用 `acorn` AST 拦截未授权导入与校验本地覆写；游戏聊天和告示牌恒作不可信数据，主人与好友权限仅由本机 `profiles.json` 绑定，斜杠命令经 `CommandPolicy` 审计。
- **全自主外接大脑对话与连续排队**：本机不再发送固定模板回复；主人发言、好友/陌生人定向搭话以及 14 类服务端核实的环境/进展情境（`world_moment`）按冷却与时效推送给大脑自由作答；支持 `sync_wait_ms: 0` 预排、`queue_low_water` 在途补货与单条/队头/整尾实时改写，抹平多段任务间空档。

---

## 系统架构与接口

<p align="center">
  <img src="./assets/readme/architecture-flow.svg" width="100%" alt="GeminiOVO 进程拓扑图与严格 TypeScript 六层单向依赖图：contracts <- policy <- body & runner <- daemon <- bridge，共 233 模块 1,232 条边零环，全六层显式 any 0/0 与永久零债">
</p>

`src/` 由 [`scripts/verify-static.mjs`](scripts/verify-static.mjs) 与 [`scripts/lib/agent-guards.mjs`](scripts/lib/agent-guards.mjs) 静态守卫 13 项硬门禁：无环六层单向依赖与零外部 LLM/TTS、Playbook `checkJs`、`daemon -> body/index.ts` 单入口、`_client`/`.metadata[N]` 协议隔离、全六层显式 `any` 与 `as unknown as` 归零（`0/0`）、永久零债（死导出/孤儿文件/只写 `#field`/`Reflect`/静默空 `catch`/`body` 轮询定时器全为 `0`）、架构内聚（非 `index.ts` `outAll <= 15`、新改文件 `<= 900L` 与 27 个存量大文件只减不增）、反测试作假规范，以及 8 个 Playbook 预载字节预算与 Acorn AST 按需覆写组装。

---

## 快速上手

**环境要求**：Windows · Node.js `>= 22.13.0` · Minecraft Java Edition `1.20.1` 原版（开启局域网或原版服）

### 1. 安装、编译并跑通日常门禁

```bash
npm install
npm run build
npm run install:plugin
npm test
```

需要安装到全局 Antigravity 插件目录时执行 `npm run install:plugin -- --global`，便携分发可执行 `npm run install:plugin -- --portable`（经 `bin/gemini-ovo-bridge.mjs` 统一启动）。

### 2. 运行完整 CI、日志排查与指标对比

```bash
# 完整 CI 门禁（13 项静态检查含临时目录双真装 + 113 条领域与跨边界不变量单测，约 17s）
npm run ci

# 局部单测快跑
npm run test:unit -- <关键词>

# 查看常驻 Daemon 结构化因果日志（支持 -f / --errors / --job <id> / --request <id> / --plan <id> / --export-incident）
npm run logs -- --tail 50

# 查看当前会话指标，或与 v0.6.2 (12670) 真实局域网基线对比
npm run metrics
npm run metrics -- -c docs/assets/records/2026-12-03-v62-live-12670.json
```

---

## 能力清单

单次作业或整条流水线共享 `400` 写 / `1600` 读 / `20` 分钟配额；显式设置 `GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES=1` 时支持 `~/.gemini-ovo/playbooks/` 本地有界热覆写。

| 9 个 MCP 工具 | 用途 | 8 个通用 Playbook | 覆盖任务 |
| :--- | :--- | :--- | :--- |
| `status` | 查连接状态、队列回合、计划进度与指标 | `survey` | 选址、矿脉扫描、掉落物与箱子实况 |
| `connect` / `disconnect` | 按本机档案幂等连服 / 显式退服 | `gather` | 脚边优先采矿、隔墙剥岩与重生捡遗物 |
| `run_script` | 跑 Playbook、本地 `pipeline`、FIFO 排队或沙箱 JS | `travel` | 远行、跟随、回家、出洞、划船与水下换气 |
| `get_events` | 唯一游标事件与 `attention` 等待入口 | `transfer` | 存取箱子、玩家交付、按槽清包与窄矿道封坑 |
| `say` | 主人优先单行聊天（拒绝 `/` 指令与换行） | `sustain` | 食物、工具、盾牌、火把整备与床头入睡 |
| `stop` | 取消指定任务或锁 `StopLatch` 全面停手不断线 | `produce` | 带依赖链合成（3D 摆工作台）与炉内余料熔炼 |
| `memory` | 本档/跨档记忆、地标、里程碑与实战教训（`character.lessons`） | `place` | 建筑开挖、蓝图分片施工、流体与传送门构建 |
| `blueprint` | 编译/检查/核料/清理建筑蓝图（模板或自定义层） | `tend` | 农牧养护与三段式猪灵以物易物 |

完整参数与 13 个 `mc.*` 原语签名均由 `src/contracts/` 自动生成（禁止手改）：[`playbooks-index.md`](plugin/skills/play-minecraft/references/playbooks-index.md) · [`api-index.md`](plugin/skills/play-minecraft/references/api-index.md)

---

## 文档导航与目录结构

- 项目文档总入口：[00. 顶层：项目文档索引与阅读协议](docs/00.%20顶层：项目文档索引与阅读协议.md)
- 系统拓扑与内核机制：[11. 架构：系统拓扑与内核机制](docs/11.%20架构：系统拓扑与内核机制.md)
- MCP 工具与脚本契约：[12. Spec：MCP 工具与脚本契约](docs/12.%20Spec：MCP%20工具与脚本契约.md)
- 测试矩阵与历代真服对比：[21. 报告：测试矩阵与历代真服对比](docs/21.%20报告：测试矩阵与历代真服对比.md)
- 研发治理规范与测试门禁：[AGENTS.md](AGENTS.md)

<details>
<summary>展开查看仓库目录结构</summary>

```text
GeminiOVO/
├── README.md                    # 项目主页与快速上手（本文件）
├── AGENTS.md                    # 研发治理规范、路由表与测试门禁
├── bin/                         # 便携桥接入口（gemini-ovo-bridge.mjs）
├── assets/readme/               # README 专属纯 SVG 视觉资产
├── docs/                        # 7 篇现行单源文档与 assets/records/ 实测 JSON
├── dist/                        # TypeScript 编译产物与同步的 Playbook/Helper（含 manifest.json）
├── plugin/                      # Antigravity 插件源码（rules、SKILL、自动生成参考）
├── scripts/                     # 13 项静态与反偷懒门禁、单测运行器、因果日志排查、契约生成与指标报告
├── src/                         # 严格 TS 六层源码（233 模块 / 1,232 边 / 0 环，显式 any 0/0，永久零债）
├── .github/workflows/           # GitHub Actions 流水线（ci.yml 2×2 双平台双 Node 矩阵）
└── test/                        # 领域与跨边界不变量单测（unit 17 / helpers 1，无伪造 763 仿真服）
```

</details>
