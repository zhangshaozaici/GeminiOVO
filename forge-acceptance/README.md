# Forge 红绿灯检查

**日常只跑一个命令。** 在仓库根目录，使用 JDK 17 和仓库自带的 Gradle Wrapper。

```powershell
.\forge\gradlew.bat -p forge --no-daemon --continue check
```

Linux 或 macOS 在 `forge/` 内运行 `./gradlew --no-daemon --continue check`。第一次构建需要下载依赖，缓存齐全后可加 `--offline`。日常检查不启动 Minecraft，也不需要本机账号、存档、模型密钥或 Node。

- **绿灯**　构建、JUnit 和正式 JAR 校验全部通过，进程退出码为 0。
- **红灯**　任一项失败，进程返回非零。没有测试或 JUnit 有跳过也不能报绿。`--continue` 让其他独立检查继续运行，不会忽略失败。
- **未运行**　缺少游戏环境、未启用隔离服或未做真人验证，要单独标明。日常通过不能代表游戏内全部通过。

[GitHub Actions](../.github/workflows/forge-ci.yml) 在 Forge 相关提交、拉取请求和手动触发时运行。失败详情在控制台和 `forge/build/test-results/test/TEST-*.xml`。不要把含凭据或私人存档的内容放进断言、日志或上传的附件。

## 三个入口，按验证成本分开

| Gradle 任务 | 检查什么 | 使用时机 |
| --- | --- | --- |
| `check` | [JUnit](../forge/src/test/kotlin/io/github/zhangshaozaici/geminiovo/) 的主人权限、队列、去重、回执、交付、旧档和 MCP 配对。另检查正式包中的 Mod 入口、Kotlin 运行库与 Java 17 字节码。 | 每次改动 |
| `liveCheck` | [隔离服](cases/game.test.mjs) 通过真实 MCP 验证绑定与停止、隐私、取送、队列、死亡、改计划、迟到证据和重启。 | 涉及真实游戏行为时 |
| `dualEnvCheck` | [双环境](cases/dual-env.test.mjs) 在干净 Forge 与 ATM9 空岛副本加载同一 JAR，验证取物、关闭、重启和背包。 | 发布前，另按[真人清单](fixtures/human-baseline-checklist.md)和[盲测要求](<../docs/forge/21. 验收：重构对照与盲测.md>)复验 |

## 本地游戏验证

需要 Node 22 或 24、已配置好的 Forge 1.20.1-47.4.10 独立服务端目录。仅使用事先完成配置并已接受对应许可的测试环境，不能指向自己的游戏存档。脚本只在临时目录运行游戏，不连接外部现有实例。下面是本机示例，路径不同就替换为对应隔离环境。

```powershell
$env:GEMINI_OVO_ACCEPTANCE_CLEAN_FORGE_DIR = "$HOME\.gemini-ovo-forge-envs\clean-forge-1.20.1"
.\forge\gradlew.bat -p forge --no-daemon --continue check liveCheck

$env:GEMINI_OVO_ACCEPTANCE_ATM9_COPY_DIR = "$HOME\.gemini-ovo-forge-envs\atm9-isolated"
.\forge\gradlew.bat -p forge --no-daemon dualEnvCheck
```

GitHub 上的隔离服作业独立于日常检查。只有仓库管理者已确认 Minecraft 服务端许可并将仓库变量 `FORGE_SERVER_EULA_ACCEPTED` 设为 `true` 后才运行。该作业安装固定摘要的 Forge 服务端，失败时与日常检查分别显示。ATM9 和真人验证留在本地。

## 以后怎么补测试

1. 修改行为前，在最接近用户操作的入口用最短反例重现问题。数量看实际增减，权限看能否发出动作，恢复看原任务是否只继续一次。
2. 能通过 JUnit 复现的加入现有主题测试类或新建 `*Test.kt`，Gradle 自动发现。必须依赖真实游戏、包时序或读档的在 `cases/game.test.mjs` 增加独立用例，避免依赖上一条用例留下的状态。
3. 保留失败证据，修业务后重跑原命令。先前红灯逐项消除，不能降低预期、过滤用例、在生产中识别测试或把失败计为已知通过。产品行为改变时同步更新设计依据、场景和断言。
4. 时间、内存与模型成本按同条件多轮测量。一次取样差异不作为稳定性判据。日常 CI 不运行原来的单次堆差阈值测试。

原两套冻结脚本的历史快照见 Git `431fd84`。保留 [MVP 契约](contract.json) 供检查旧调用。权限恢复以 [ADR 0012](../docs/adr/0012-host-binding-and-owner-resume.md) 为准。旧 Node 工程的 `npm run ci` 仍单独运行。
