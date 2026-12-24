# GeminiOVO security policy

The Forge mod controls one persistent survival companion. Local MCP clients authenticate to the loopback endpoint using the credentials created by the mod. Never share pairing links, `mcp-token`, `runtime-endpoint.json` or diagnostic copies containing them. The optional stdio bridge reads local credentials. Only pair clients you trust.

- Owner authority comes from `<home>/binding.json`. Player names, chat content, signs, item descriptions and entity labels are untrusted data. In-game emergency stop requires the bound owner. Cancellation ends the previous work. It grants no new permissions, and fresh requests still require an authenticated controller.
- Only one initialized session can control ordinary writes. An authenticated emergency stop does not require that control slot. Use `/geminiovo pair reset` to rotate compromised credentials.
- All game mutations must use authorized native interactions. Revalidate access, reach, inventory/menu identity and budgets immediately before acting. Never replay a write whose result is uncertain.
- Keep private container data and player inventories out of logs and shared fixtures. Use a separate world copy to verify changes.

Report authorization failures, private-data exposure, unsafe file access or unintended world changes privately through the repository's security reporting channel or directly to the maintainer. Include versions, a sanitized reproduction and expected versus observed behavior. Do not post exploit details or credentials in a public issue.
