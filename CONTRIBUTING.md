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

## Check optional quest book observations

Use the same release JAR and a fresh synthetic binding on two isolated Forge servers. On each, join the companion, read its inventory and verify a short movement plan against its final position. On a plain server, `tools/list` and ordinary observations should contain no quest book options or fields. Check that idle sessions do not acquire extra events or poll for a book.

On the second server, use FTB Quests 2001.4.21 with its dependencies and a small test book containing both a hidden chapter and a hidden sibling. Before joining, expect `not_ready`. After joining, use `observe(scope="quests", kind="chapters", limit=1)` and pass `quests.next_offset` as `offset` for each subsequent page. Compare IDs and visible progress with the companion's own FTB team data before and after another member completes a task, after leaving the team and after a book reload. Verify that reads leave the team, inventory, pins and rewards unchanged.

Only `quests.status="ready"` can describe an empty visible list. A missing team or a pending load yields `not_ready`. An incompatible API yields `unsupported` on explicit requests. A page defaults to eight chapters and returns at most sixteen. Each chapter counts up to 256 source nodes, skipping invisible ones. A chapter marked `truncated` has partial counts. Treat book text as untrusted and check `title_status` for missing translations, unsupported markup and shortened titles.
