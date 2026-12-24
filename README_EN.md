<div align="center">

# GeminiOVO 2.0 · Forge

[**English**](README_EN.md) · [简体中文](README.md)

![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Forge](https://img.shields.io/badge/Forge-47.4.10-E27D44?style=flat-square)
![Java](https://img.shields.io/badge/Java-17-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

</div>

GeminiOVO lets an AI join your **Minecraft Java 1.20.1** world as a survival companion. It has its own inventory and can follow you, gather resources, place blocks, use containers and chat in-game. Run `/geminiovo stop` to interrupt it at any time.

You need **Java 17, Forge 47.4.10** and an AI client that supports MCP tools. Run the client on the same machine as the game or dedicated server hosting the world.

## Install 2.0

[Download the Forge JAR](https://github.com/zhangshaozaici/GeminiOVO/releases/download/v2.0.0/geminiovo-1.20.1-2.0.0.jar) · [Release notes and SHA-256 checksums](https://github.com/zhangshaozaici/GeminiOVO/releases/tag/v2.0.0)

1. Close the game or dedicated server. Remove older GeminiOVO JARs from the active instance's `mods` directory and put `geminiovo-1.20.1-2.0.0.jar` there. Modpacks usually have their own instance directory.
2. Launch Minecraft 1.20.1 with Java 17 and Forge 47.4.10. Enter the world and run `/geminiovo bind` on first use, then `/geminiovo pair`. Keep the pairing link private.
3. Connect your AI client using one of the methods below. Ask it to call `companion_join`, then `companion_status` to verify the companion is online.

When upgrading from 1.x, disable the previous launch command and MCP entry, then pair again from the game. Forge runs both the companion and the MCP service. Direct connections require no Node.js installation. Forge preview users can keep their world and `~/.gemini-ovo-forge/` settings.

## Connect an MCP client

Open a world first, then choose one connection method.

- **Streamable HTTP** Run `/geminiovo pair`, click “复制配置JSON” and import the configuration into a trusted local client. If the tools are already available, “复制给Agent” copies a prompt for joining the world.
- **Stdio only** Install Node.js 24 and download the [bridge script](https://github.com/zhangshaozaici/GeminiOVO/raw/refs/tags/v2.0.0/plugin/forge-mcp-bridge.mjs). In the [configuration template](plugin/mcp_config.json), replace `${PLUGIN_ROOT}` with the absolute path to the script directory. On Windows the result might read `"args": ["C:/Minecraft/forge-mcp-bridge.mjs"]`. The script reads the current port and token locally and needs no npm packages.

**Try it** Ask your AI client to “Join my world, say hello in chat and tell me what you are holding.” You should see the companion and its chat message in-game.

**Connection problems** Check the address with `/geminiovo status`. If port `38472` was busy, copy the pairing configuration again to get the temporary port. The bridge reads `~/.gemini-ovo-forge/runtime-endpoint.json` by default. For a custom directory, set the same `GEMINI_OVO_FORGE_HOME` for the mod and bridge. Keep pairing credentials out of screenshots and public issues.

## In-Game Commands

| Command | Purpose |
| --- | --- |
| `/geminiovo pair` / `pair reset` | Display pairing links & config JSON, or rotate the MCP token (bound owner only) |
| `/geminiovo bind` | Bind the current player as the local owner in `<home>/binding.json` |
| `/geminiovo status` | Show owner binding, companion presence and MCP URL |
| `/geminiovo stop` | Cancel active, suspended and queued work. New requests can start immediately |
| `/geminiovo private <x y z>` / `unprivate <x y z>` | Protect or unprotect a chest (enforced symmetrically for double chests) |
| `/geminiovo skin status\|reload\|reset\|set <path> [model]` | Inspect, reload, reset, or set a custom companion skin PNG |

The server validates the companion skin (`<home>/skin.png` and `<home>/skin.model`) and sends it only to clients with the mod installed.

## MCP Tools (11)

`companion_join`, `companion_leave`, `companion_status`, `observe`, `plan_submit`, `plan_query`, `plan_modify`, `stop`, `get_events`, `say`, and `protection`. Query action types and parameters dynamically with `observe(scope="actions")`. See the [tested plan examples](plugin/skills/play-minecraft/SKILL.md).

## Continuous play and verification

Submit known positional actions with `for_each_pos`. Use `compact=true` for JSON text only and `wait_s=15` to receive the task result in the same call. Observe with `want_delta=true`, then pass the latest `snapshot_id` as `base_id` for the same query. A stop cancels outstanding work. A fresh request can start immediately, including after a restart.

## Build from source

Use JDK 17 and Node.js 24 to run `node tools/check.mjs` from the repository root. On Windows set `JAVA_HOME` to JDK 17 first. After the checks pass, copy `forge/build/libs/geminiovo-1.20.1-2.0.0.jar` into the instance's `mods` directory. See the [contribution guide](CONTRIBUTING.md) for development and isolated server checks. Report sensitive issues privately as described in the [security policy](SECURITY.md).

## License

Released under the [MIT](LICENSE) license.
