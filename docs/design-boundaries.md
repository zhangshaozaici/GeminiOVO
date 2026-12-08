# 设计边界与工程约束

这份文档写明 GeminiOVO 负责什么、明确不做什么，以及仓库里由静态检查守卫的依赖和测试规则。

## 功能边界

| 维度 | 承担范围 | 不做范围 |
|---|---|---|
| 运行形态 | 本地 MCP 客户端 + 常驻 Node.js Daemon + 原版 Minecraft Java 1.20.1（局域网或原版服） | 不做客户端/服务端 Mod 或整合包适配，不内置外部 LLM SDK/Key 或 TTS，不做单进程多 Bot |
| 操作能力 | 9 个 MCP 工具（含 `memory`、`blueprint`）、8 个内置 Playbook、13 个玩家级键鼠原语（`mc.*`） | 不绕过原版协议 763 作弊，不放行未经 `CommandPolicy` 校验的斜杠命令 |
| 状态确认 | 方块、槽位、窗口、拾取和击杀都等待服务端入站包核验，存疑时返回 `effects: unknown` | 不凭本地预测谎报成功，不把状态未知的写入自动重放 |
| 持久化 | `MemoryStore` 保存世界与角色两层记忆（家址、地标、箱子记录、教训、里程碑、承诺，支持版本迁移） | 不跨 Daemon 重启恢复前台排队队列或中途脚本现场 |
| 信任与安全 | 本机 `~/.gemini-ovo/profiles.json` 绑定 `owners` 与可选 `friends`，游戏聊天和告示牌一律视作不可信输入 | 不根据游戏聊天内容写本地文件、改配置或听从陌生人指挥 |

## 五条架构约束

1. **六层单向依赖与严格类型检查。** `src/` 全部采用严格 TypeScript（`allowJs: false`、`strict: true`、`strictNullChecks: true`、`allowUnreachableCode: false`），14 个零导入 Playbook 和 Helper 开启 `checkJs: true`。依赖方向锁死为 `contracts <- policy <- body & runner <- daemon <- bridge`，由 `npm run verify:static` 守卫（当前 241 个模块、1,255 条内部依赖边、零环）。只有 `runner` 宿主侧允许依赖 `acorn`，`daemon` 只能通过 `src/body/index.ts` 访问驱动层。静态检查同时禁止 `src/body/**/*.ts` 对操作对象做 `{ ...op }` 浅拷贝，将裸 `_client` 隔离在 `src/body/protocol/`、将 `.metadata[N]` 隔离在 `src/contracts/entity-metadata-1201.ts`，并把显式 `any`、`as unknown as`、死导出、`Reflect` 绕过、静默 `catch` 和驱动层轮询定时器全部压在零，非 `index.ts` 模块扇出上限为 `15`，新增或重构的非 `contracts/` 文件不超过 `900` 行，存量大文件由 `scripts/ci-legacy-line-caps.json` 只减不增地管控。测试替身 `FakeBodyAdapter` 经 TS Project References 隔离在 `test/helpers/fake-body-adapter.ts`，不进入生产构建产物 `dist/`。
2. **脚本沙箱与进程隔离。** 脚本运行在独立的 Node `--permission` + `ShadowRealm` 子进程里，宿主侧经 `acorn` AST 拦截未授权导入。本地 `~/.gemini-ovo/playbooks/` 热覆写默认关闭，只有显式设置 `GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES=1` 才启用。`worker-entry.ts` 不依赖运行期外部模块，`bootstrap.toString()` 自包含。Bridge 的 `stdout` 只输出 MCP 协议帧，重载客户端不断开游戏连接。
3. **契约单源生成。** 9 个 MCP 工具、13 个 `mc.*` 原语、8 个 `PLAYBOOK_DESCRIPTORS`、7 份插件参考手册和 `globals.d.ts` 都从 `src/contracts/` 经 `npm run gen:api` 生成，并由 `npm run verify:static`（包含默认和 `--portable` 两种临时目录安装校验）核对一致性。生成文件和 `.agents/plugins/**` 禁止手改。
4. **文档与剧本字节预算。** 常驻 `MCP_TOOLS` Schema、`plugin/rules/AGENTS.md`（不超过 `4,096 B`）和 `api-index.md`（不超过 `12,288 B`）都受静态大小上限约束。8 个 Playbook 各自对应 `PLAYBOOK_DESCRIPTORS[id].budgetBytes` 预算，词表和 Helper 按需注入，不塞进无条件预载。
5. **如实区分测试范围。** 离线静态检查和纯单元测试用来守护跨层契约和不变量，不替代真实 Minecraft Java 1.20.1 局域网长跑实测，仓库里不维护伪造 763 协议仿真服。修复跨层契约、取消竞态或回执传递问题时，至少保留一条走真实校验或包装层（`validateCapabilityArgs`、`abortable`、`DaemonCore`）的回归测试。

## 测试规范

`npm run verify:static` 直接检查下面五项规则：

- 不建立 `test/integration/` 或 `test/e2e/` 伪仿真目录，单测文件按业务域和不变量命名，不使用 `v\d+`、`part\d+`、`regressions`、`refactor` 等碎片词。
- 静态拦截 `.tick =` 劫持时钟和无断言的空 `test()`，新增单测文件不超过 `450` 行。
- 跨层数据流（如 `stampReflex`、`ProfileStore`、`normalizePipelineInvocation`、`MemoryStore`、Playbook Helper 注入与 `ctx.checkpoint()`）走真实生产者到消费者链路，不用透传 mock 自证。
- 全六层显式 `any`、`as unknown as` 和 `Reflect.(apply|get|set)` 上限为零。
- 单测默认把 `tracePath`、`metricsPath`、`memoryDir` 设为 `null` 或隔离临时目录，绝不读写用户真实的 `~/.gemini-ovo/`。

## 后续演进约束

如果未来真机压测证明纯 JS 算力碰到瓶颈，按以下边界演进：

- `src/` 下不新增第 7 个顶层目录。若引入 Rust N-API 原生寻路核心，放在仓库根目录 `native/nav-core/`，只迁移体素寻路热路径，不迁移 Mineflayer 协议层和闭包目标。Windows 中文路径构建 Rust 需显式指定纯 ASCII 的 `CARGO_TARGET_DIR`。
- `src/contracts/` 下的目录词表与中文语言文件（`item-catalog`、`item-catalog-extra`、`smelt-catalog`、`block-classes`、`entity-metadata-1201`、`food-catalog`、`mission-defaults`、`locale/zh-CN`）编译后保持零运行期外部导入，`classifyReceipt` 保持 `export function` 形式供沙箱提取源码。
- 若评估 QuickJS 或 WASM 沙箱，必须隔离在 `worker_threads` 并支持 `SharedArrayBuffer` / `Atomics` 原子中断，不能跑在 Daemon 主线程，同时保持 `GEMINI_OVO_PREWARM` 和 `ScriptRunner` 的取消与回执契约不变。

## 两份规则文件的分工

- **研发约定**：根目录的 [AGENTS.md](../AGENTS.md) 面向代码修改、文档组织和门禁流程。
- **游戏驾驶规则**：[plugin/rules/AGENTS.md](../plugin/rules/AGENTS.md) 和 [plugin/skills/play-minecraft/SKILL.md](../plugin/skills/play-minecraft/SKILL.md) 面向运行期 AI 操控游戏时的决策和聊天方式，两份内容分开维护，不混写。
