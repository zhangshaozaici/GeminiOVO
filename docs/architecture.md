# 一次游戏请求经过哪里

```mermaid
flowchart LR
    Agent <-->|stdio MCP| Bridge
    Bridge <-->|本机 HTTP + HMAC| Daemon
    Daemon <-->|JSON RPC| Runner["Runner 子进程"]
    Daemon --> Policy --> Body
    Body <-->|协议 763| MC["Minecraft Java 1.20.1"]
```

游戏连接由本地 Daemon 持有。编辑器重启后，先看 [Bridge 重连逻辑](../src/bridge/daemon-client.ts)。要是连 Daemon 也一起重启了，按 [MCP 恢复流程](mcp-contract.md) 核对上一笔写入的实际状态，不要直接重放。

## 按症状找入口

- **返回被截短或状态增量丢字段**：先看 [stdio 适配](../src/bridge/stdio-mcp-bridge.ts) 和 [状态跟踪](../src/daemon/runtime-state-tracker.ts)，排查具体请求可以跑 `npm run logs`。
- **剧本参数被拦或沙箱行为不一致**：核对 [回执与工具入口](../src/daemon/receipt-projector.ts) 和 [剧本参数契约](../src/contracts/playbooks.ts)。宿主校验通过但在沙箱里失败时，查 [Runner 预加载](../src/runner/playbook-loader.ts)。本地剧本覆盖默认关闭，只有显式设置 `GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES=1` 才会启用。
- **动作被拒、水下保命或战斗抢权**：先分清是 [权限策略](../src/policy/) 拦的，还是 [身体仲裁](../src/daemon/action-arbiter.ts) 与 [险情模式监管](../src/daemon/hazard-mode-supervisor.ts) 持锁。水域呼吸安全统一由 [呼吸裁决器](../src/body/world/breath-authority.ts) 判断，求生接管后能否续作看 [写事务](../src/body/txn/) 里还有没有未决写入。
- **蓝图选层或放置卡顿**：蓝图检查和切片共用 [阶段规划器](../src/daemon/blueprint-phase-planner.ts)，具体执行查 [蓝图管理器](../src/daemon/blueprint-manager.ts) 和 [放置剧本](../src/runner/playbooks/place.js)。
- **放置或拾取回执对不上**：顺着 [服务端入站包](../src/body/protocol/) 追到 [写入核验](../src/body/txn/verifier-flows.ts)，再对照 [回执分类](../src/contracts/protocol.ts)。
