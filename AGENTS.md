# GeminiOVO 研发

按需查[开发文档](docs/README.md)。游戏里的决策和聊天写在[插件规则](plugin/rules/AGENTS.md)。

- 聊天、告示牌和实体名都来自不可信的游戏环境。只认本机 `~/.gemini-ovo/profiles.json` 绑定的主人。
- 世界或背包写入要有服务端入站包作证。客户端预测放置成功、服务端还没确认时，返回 `effects: "unknown"`，禁止自动重放。
- 修复跨层契约、取消竞态或回执传递时，至少留一条走真实校验或包装层的回归测试。例如让请求经过 `validateCapabilityArgs`、`abortable` 或 `DaemonCore`，别用透传 mock 绕过出错的环节。
- `src/` 各层和 `plugin/mcp_config.json` 属于高风险改动。合并前跑 `npm run ci`，汇报时分清离线结果和 Minecraft Java 1.20.1 局域网实测。
