# Contributing to GeminiOVO

Describe what a player can do, what the companion misses and how to check the result. Keep the action reusable across targets, items and modded interfaces.

## Run the same checks as CI

Use Node 24 and JDK 17 from the repository root. In PowerShell set `$env:JAVA_HOME="$HOME\.jdks\jdk-17"` if installed there. Run `node tools/check.mjs`. It validates the MCP configuration, discovers Node suites and runs `reviewGate check` inside `forge/`. With a populated Gradle cache you can append `--offline`. The installable mod is in `forge/build/libs/`. Use the JAR without the `-slim` suffix.

To run the optional isolated Forge server after accepting the Minecraft EULA for this run, set `GEMINI_OVO_ACCEPT_EULA=true` in your shell and run `node tools/check.mjs --live`. The default checks cover compilation, contracts, offline replay and packaging. They do not start a Minecraft world.

## Extend a journey

1. Reproduce a past failure before editing the implementation. Check observable effects, denial, interruption and retry behavior.
2. Put JVM behavior tests in `forge/src/test/kotlin`. Use `*.test.mjs` under `plugin` or `tools` for transport and telemetry. Keep source guards limited to core architecture. Do not relax existing expectations to make a fix pass.
3. Implement the user journey in `tools/verify-forge.mjs` and include it in `all`. Use console commands only to seed disposable fixtures. Drive actual MCP tools and verify both outcomes and side effects.
4. Re-run the same checks. Any failed or skipped case blocks the tested layer. Label absent server, spectator, modpack and host measurements as unverified.

Strip tokens, pairing links, private inventories and player identities from all evidence. Never attach the runtime home or raw server logs.
