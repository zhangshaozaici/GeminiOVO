# 一次游戏请求经过哪里

```mermaid
flowchart LR
    Agent <-->|stdio MCP| Bridge
    Bridge <-->|本机 HTTP + HMAC| Daemon
    Daemon <-->|JSON RPC| Runner["Runner 子进程"]
    Daemon --> Policy --> Body
    Body <-->|协议 763| MC["Minecraft Java 1.20.1"]
```

游戏连接归 Daemon。编辑器重启时，先查 [Bridge 如何重连](../src/bridge/daemon-client.ts)。如果同时重启了 Daemon，按[丢回包流程](mcp-contract.md)核对上一次写入。

## 按症状找入口

- MCP 返回被截短或状态增量缺失，查 [stdio 适配](../src/bridge/stdio-mcp-bridge.ts) 和 [状态跟踪](../src/daemon/runtime-state-tracker.ts)。用 `npm run logs` 按请求或计划追踪。
- 剧本参数被拒，先看 [工具入口](../src/daemon/receipt-projector.ts) 和 [参数契约](../src/contracts/playbooks.ts)。宿主通过、沙箱失败时，再查 [Runner 预加载](../src/runner/playbook-loader.ts)。本地剧本覆盖只在显式设置 `GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES=1` 后启用。
- 动作被拒，先区分[权限策略](../src/policy/)和[身体仲裁](../src/daemon/action-arbiter.ts)。求生反射接管身体后，能否续作取决于[写事务](../src/body/txn/)还有没有未决写入。已确认一部分时只补余量。
- 排查放置或拾取误报，沿[服务端入站包](../src/body/protocol/)追到[写入核验](../src/body/txn/verifier-flows.ts)，再对照[回执分类](../src/contracts/protocol.ts)。
