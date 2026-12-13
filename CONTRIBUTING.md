# Contributing to GeminiOVO

Use a Node.js version supported by [package.json](package.json). Install dependencies with `npm ci`. Run a focused suite with `npm run test:unit -- <keyword>`.

For Bridge, Daemon or memory changes, run `npm run verify:mcp` to exercise the [offline MCP scenarios](.cursor/skills/verify-gemini-ovo/features/README.md) in a temporary profile. The command prints the evidence directory. Before opening a PR, run `npm run ci`. It includes the same scenarios after static checks and unit tests.

Keep each PR focused. For changes to security, concurrency, contracts or receipts, include a regression case that crosses the affected boundary. For example, send a malformed request through the daemon so the test exercises the same validator as a live client.

Tell reviewers which checks ran offline. If you also tried the change in Minecraft Java 1.20.1, describe the LAN or server scenario and what you observed.
