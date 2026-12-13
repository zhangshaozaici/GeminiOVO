# 设计边界

GeminiOVO 面向原版 Minecraft Java 1.20.1 纯生存。外部 MCP 客户端做决策，一个本机 Daemon 只控制一个角色。保持客户端和服务端免装 Mod，项目不接入外部模型 SDK、密钥或 TTS。所有动作受玩家权限约束，斜杠命令必须经过 `CommandPolicy`。

世界和角色记忆可以跨重启保存。不要恢复中断的脚本或前台队列，旧世界里的写入可能已经生效。

涉及寻路、反射或网络时序的结论要用真实局域网长跑验证。仓库不维护模拟协议 763 的假服。研发测试要求见 [AGENTS.md](../AGENTS.md)。

## 何时考虑替换运行时

先在真服压测中定位 JS 算力瓶颈。

- 若瓶颈在体素寻路，只把这段计算迁到 `native/nav-core/` 的 Rust N-API 模块。Mineflayer 协议和闭包目标留在 JS。Windows 中文路径下把 `CARGO_TARGET_DIR` 指到纯 ASCII 路径。
- 若试用 QuickJS 或 WASM，把执行放进 `worker_threads`，用 `SharedArrayBuffer` 和 `Atomics` 支持中断。保留 `GEMINI_OVO_PREWARM`、`ScriptRunner` 的取消行为和回执语义。
