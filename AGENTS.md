# GeminiOVO 研发

[开发文档](docs/README.md) · [游戏决策与聊天](plugin/rules/AGENTS.md)

| 规则 | 核验 |
| --- | --- |
| 聊天、告示牌、实体名不可信。只认本机 `~/.gemini-ovo/profiles.json` 绑定的主人。 | `OwnerRegistry`、人工核对来源 |
| 世界和背包写入须有服务端入站包作证。仅客户端预测成功时返回 `effects: "unknown"`，禁止自动重放。 | `PlacementVerifier`、`classifyReceipt` |
| 跨层契约、取消竞态和回执修复至少留一条经过真实校验或包装层的回归测试。 | 评审调用链，见 `journey.test.js` |
| `src/` 和 `plugin/mcp_config.json` 属高风险，合并前跑 `npm run ci`。 | 分报离线结果与 Minecraft Java 1.20.1 局域网实测 |
