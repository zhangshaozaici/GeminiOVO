---
name: verify-geminiovo
description: Verify GeminiOVO 1.20.1 through a disposable Forge server and the authenticated loopback MCP interface after gameplay, planning, observation, stop, or transport changes.
---

# Verify GeminiOVO

Run from the repository root. Read [the feature map](features/README.md) first. The primary path is the same HTTP MCP controller a player pairs with. The optional stdio bridge, in-game commands and a spectator client have separate proof requirements.

## Launch

Use Node 24 and JDK 17. On Windows set `$env:JAVA_HOME="$HOME\.jdks\jdk-17"` when installed there. Require explicit Minecraft EULA consent for this environment before setting `GEMINI_OVO_ACCEPT_EULA=true`. Do not infer consent from a previous run. Without consent run `node tools/check.mjs` and mark the server unverified.

```powershell
$env:GEMINI_OVO_ACCEPT_EULA = "true"
node tools/verify-forge.mjs all
```

Each invocation starts its own Gradle `runServer` on loopback, with a temporary flat world, a fresh mod home, a synthetic local binding, random game and MCP ports, and a single controller. It omits the client asset download. The first build needs Gradle dependencies. Append `--offline` for a warm cache. Wait for `PASS authenticated clean world and tools`. The helper drives the selected journey and closes the server automatically. Never point it at an existing endpoint or share a controller. Run one build at a time per checkout.

## Doctor

Run `node tools/verify-forge.mjs doctor` to launch, perform read-only checks and tear down. Every feature runs the same checks against its own instance. Verify the new endpoint file, loopback port, expected Forge and mod versions, authenticated initialize, tools/list, instance match, world readiness, local binding and absence of stale tasks before the first write. A listening socket alone is insufficient.

## Drive

Use the exact commands in [features](features/README.md). The helper uses standard JSON-RPC over HTTP and the returned MCP session. Commands on server stdin prepare disposable fixtures and shut down the process. All tested player actions go through production MCP tools. Missing seed data or a missing action is a failure. For stdio changes run `node tools/check.mjs` too. It exercises the real bridge against controlled transport failures.

## Evidence

Read the final JSON path printed relative to `forge/`, under `forge/build/verification/`. Require exit code 0, `passed=true`, the selected checks and `PASS proof survives cleanup`. Check each action against an independent observation such as plan_query, inventory, blocks or a reopened world. The fixture names, counts, distances and byte sizes are safe to retain. Never retain raw endpoint files, URLs with secrets, chat, identities, inventories or server logs. Only the explicit observer mode opens a development client. It can capture the mouse and requires an available desktop. No modpack or model host is launched. Do not infer visible animation quality, hosted token costs or modded behavior from this run.

## Cleanup

The helper sends the dedicated server console command `stop`, waits for process exit, verifies MCP closure and removes only the run's temporary directory. During the stop journey it reopens that same save once before cleanup. On a stalled shutdown the fallback targets only the launched child tree. A forced shutdown fails verification. Verify that the evidence survived even on failure. Never stop Java by name or clear a player's home. If interrupted, terminate only the recorded run and verify its port has closed before removing its own scratch directory.

## Helpers

- `node tools/verify-forge.mjs all` runs every headless HTTP journey. Individual modes are listed below.
- `node tools/check.mjs --live` runs the full local CI entry point with the server. Set the consent variable first.
- Use `/maintain-verification-skill` when the user-facing path, expected state or harness changes. Keep the map and assertions together.
