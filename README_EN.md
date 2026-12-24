<div align="center">

# GeminiOVO 2.0 · Forge

[**English**](README_EN.md) · [简体中文](README.md)

![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Forge](https://img.shields.io/badge/Forge-47.4.10-E27D44?style=flat-square)
![Java](https://img.shields.io/badge/Java-17-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

GeminiOVO is an in-process **Minecraft Java 1.20.1 (Forge 47.4.10)** survival companion mod. The companion persists inside your world save as a real `ServerPlayer`, executes bounded multi-step plans via its embedded Kotlin `PlanEngine`, and exposes a loopback-only Streamable HTTP MCP endpoint (default `http://127.0.0.1:38472/mcp`) for MCP-capable AI clients.

## Install 2.0

[Download the Forge JAR](https://github.com/zhangshaozaici/GeminiOVO/releases/download/v2.0.0/geminiovo-1.20.1-2.0.0.jar) · [Release notes and SHA-256 checksums](https://github.com/zhangshaozaici/GeminiOVO/releases/tag/v2.0.0)

1. Close the game or dedicated server. Remove older GeminiOVO JARs from the active instance's `mods` directory and put `geminiovo-1.20.1-2.0.0.jar` there. Modpacks usually have their own instance directory.
2. Launch Minecraft 1.20.1 with Java 17 and Forge 47.4.10. Enter the world and run `/geminiovo bind` on first use, then `/geminiovo pair`. Keep the pairing link private.
3. Import the pairing configuration into a trusted local Streamable HTTP MCP client. Call `companion_join` and `companion_status` to verify the companion is online. Use `/geminiovo stop` to interrupt work in-game.

When upgrading from 1.x, disable the previous launch command and MCP entry, then pair again from the game. Forge runs both the companion and the MCP service. Direct connections require no Node.js installation. Forge preview users can keep their world and `~/.gemini-ovo-forge/` settings.

## Build from source

- **Required**: JDK 17 (on Windows with non-ASCII paths, point `JAVA_HOME` to JDK 17), Minecraft Java 1.20.1, Forge 47.4.10.
- **Node.js (optional)**: only needed when using `plugin/forge-mcp-bridge.mjs` to bridge stdio MCP clients to the Forge HTTP endpoint (zero dependencies, uses built-in `fetch`).

```powershell
Set-Location forge
$env:JAVA_HOME = "C:\path\to\jdk-17"
.\gradlew.bat --no-daemon build
```

Place the reobfuscated JAR from `forge/build/libs/` (without the `-slim` classifier) into `.minecraft/mods/`.

## Connecting an MCP Client

When a world starts, the mod writes the live endpoint URL and token to `~/.gemini-ovo-forge/runtime-endpoint.json` (override the home directory with `-Dgeminiovo.home` or `GEMINI_OVO_FORGE_HOME`; the token is also persisted in `mcp-token`).

- **Streamable HTTP clients**: run `/geminiovo pair` in-game to copy the pairing URL or `mcpServers` JSON snippet.
- **Stdio-only MCP clients**: point your client at [`plugin/mcp_config.json`](plugin/mcp_config.json) and the zero-dependency bridge [`plugin/forge-mcp-bridge.mjs`](plugin/forge-mcp-bridge.mjs), which forwards JSON-RPC requests to `http://127.0.0.1:38472/mcp`.

## In-Game Commands

| Command | Purpose |
| --- | --- |
| `/geminiovo pair` / `pair reset` | Display pairing links & config JSON, or rotate the MCP token (bound owner only) |
| `/geminiovo bind` | Bind the current player as the local owner in `<home>/binding.json` |
| `/geminiovo status` | Show owner binding, companion presence and MCP URL |
| `/geminiovo stop` | Cancel active, suspended and queued work, and halt speech. New requests can start immediately |
| `/geminiovo private <x y z>` / `unprivate <x y z>` | Protect or unprotect a chest (enforced symmetrically for double chests) |
| `/geminiovo skin status\|reload\|reset\|set <path> [model]` | Inspect, reload, reset, or set a custom companion skin PNG |
| `/geminiovo tts status\|on\|off\|voice <id>\|volume <val>\|test <text>\|stop\|restart` | Control optional client-side AnifLive-TTS playback |

## Skin Sync & Optional TTS

- **Skin Sync**: the server validates and syncs custom PNGs (`<home>/skin.png` and `<home>/skin.model`), falling back to the bundled `default_skin.png`. Custom packets are only sent to clients with the mod installed so vanilla LAN clients stay unaffected.
- **Optional Client TTS**: connects to a local AnifLive-TTS HTTP service (default `http://127.0.0.1:9880`) configured in `<home>/tts.json`. Defaults contain no machine-specific paths or voice names: `autoStart` defaults to `true` only when `ANIFLIVE_TTS_DIR` is non-blank, otherwise degrades silently while preserving any existing `tts.json` on disk.

## MCP Tools (11)

`companion_join`, `companion_leave`, `companion_status`, `observe`, `plan_submit`, `plan_query`, `plan_modify`, `stop`, `get_events`, `say`, and `protection`. Query action types and parameters dynamically with `observe(scope="actions")`. Operating rules live in [`plugin/rules/AGENTS.md`](plugin/rules/AGENTS.md) and [`plugin/skills/play-minecraft/SKILL.md`](plugin/skills/play-minecraft/SKILL.md).

## Continuous play and verification

Submit known positional actions with `for_each_pos`. Use `compact=true` for JSON text only and `wait_s=15` to receive the task result in the same call. Observe with `want_delta=true`, then pass the latest `snapshot_id` as `base_id` for the same query. A stop cancels outstanding work. A fresh request can start immediately, including after a restart.

From the repository root, use Node 24 and JDK 17 to run `node tools/check.mjs`. The [verification skill](.cursor/skills/verify-geminiovo/SKILL.md) describes the optional dedicated server run, required EULA consent, observable results and cleanup. See [contributing](CONTRIBUTING.md) to extend the tests.

## License

Released under the [MIT](LICENSE) license.
