<div align="center">

# GeminiOVO

[**English**](README_EN.md) · [简体中文](README.md)

![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Forge](https://img.shields.io/badge/Forge-47.4.10-E27D44?style=flat-square)
![Java](https://img.shields.io/badge/Java-17-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

GeminiOVO is an in-process **Minecraft Java 1.20.1 (Forge 47.4.10)** survival companion mod. The companion persists inside your world save as a real `ServerPlayer`, executes bounded multi-step plans via its embedded Kotlin `PlanEngine`, and exposes a loopback-only Streamable HTTP MCP endpoint (default `http://127.0.0.1:38472/mcp`) for MCP-capable AI clients.

## Requirements & Build

- **Required**: JDK 17 (on Windows with non-ASCII paths, point `JAVA_HOME` to JDK 17), Minecraft Java 1.20.1, Forge 47.4.10.
- **Node.js (optional)**: only needed when using `plugin/forge-mcp-bridge.mjs` to bridge stdio MCP clients to the Forge HTTP endpoint (zero dependencies, uses built-in `fetch`).

```powershell
cd forge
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
| `/geminiovo status` | Show owner binding, companion presence, stop lock, and MCP URL |
| `/geminiovo stop` / `resume` | Emergency stop (also broadcasts TTS stop) or explicit owner unlock |
| `/geminiovo private <x y z>` / `unprivate <x y z>` | Protect or unprotect a chest (enforced symmetrically for double chests) |
| `/geminiovo skin status\|reload\|reset\|set <path> [model]` | Inspect, reload, reset, or set a custom companion skin PNG |
| `/geminiovo tts status\|on\|off\|voice <id>\|volume <val>\|test <text>\|stop\|restart` | Control optional client-side AnifLive-TTS playback |

## Skin Sync & Optional TTS

- **Skin Sync**: the server validates and syncs custom PNGs (`<home>/skin.png` and `<home>/skin.model`), falling back to the bundled `default_skin.png`. Custom packets are only sent to clients with the mod installed so vanilla LAN clients stay unaffected.
- **Optional Client TTS**: connects to a local AnifLive-TTS HTTP service (default `http://127.0.0.1:9880`) configured in `<home>/tts.json`. Defaults contain no machine-specific paths or voice names: `autoStart` defaults to `true` only when `ANIFLIVE_TTS_DIR` is non-blank, otherwise degrades silently while preserving any existing `tts.json` on disk.

## MCP Tools (12)

`companion_join`, `companion_leave`, `companion_status`, `observe`, `plan_submit`, `plan_query`, `plan_modify`, `stop`, `resume`, `get_events`, `say`, and `protection`. Query action types and parameters dynamically with `observe(scope="actions")`. Operating rules live in [`plugin/rules/AGENTS.md`](plugin/rules/AGENTS.md) and [`plugin/skills/play-minecraft/SKILL.md`](plugin/skills/play-minecraft/SKILL.md).

## Checks & Tests

Forge builds and checks use JDK 17. Node.js is only needed for the optional stdio bridge.

```powershell
node --check plugin/forge-mcp-bridge.mjs
cd forge
$env:JAVA_HOME = "C:\path\to\jdk-17"
.\gradlew.bat --no-daemon reviewGate check
```

See [AGENTS.md](AGENTS.md) and the [player interaction architecture](<docs/00. 顶层：伙伴通用交互.md>).

## License

Released under the [MIT](LICENSE) license.
