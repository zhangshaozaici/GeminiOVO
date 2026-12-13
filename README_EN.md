<div align="center">

# GeminiOVO

[**English**](README_EN.md) · [简体中文](README.md)

![Version](https://img.shields.io/badge/version-v1.0.1-38D39F?style=flat-square)
![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-22.17%2B%20%7C%2024.4%2B-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[**Installation**](#installation) · [**Getting Started**](#getting-started) · [**What It Can Do**](#what-it-can-do) · [**Benchmarks**](#benchmarks) · [**How It Works**](#how-it-works) · [**FAQ**](#faq)

<img src="https://raw.githubusercontent.com/zhangshaozaici/GeminiOVO/main/assets/readme/hero-banner.jpg" alt="GeminiOVO" width="100%">

</div>

GeminiOVO lets your AI client join **Minecraft Java 1.20.1** as a second player. It can mine alongside you, craft tools, build a shelter and respond in game chat. It works with vanilla clients and servers. Model usage counts toward your existing AI plan, with no separate API key for GeminiOVO.

## Installation

### Send this to your agent

Use an agent that can run commands on the computer running Minecraft and launch a local stdio MCP server. A chat-only or remote HTTP-only client cannot start the bridge directly.

> Install the main branch of https://github.com/zhangshaozaici/GeminiOVO for me. Confirm my MCP client and Minecraft username first. Use a permanent local directory. Check the Node.js requirements, run `npm ci` and `npm run build`, then use only my client's non-interactive command from the README. Preserve existing owners and other MCP servers. Run `npm run doctor -- --client CLIENT_ID --no-lan`. After reloading MCP, actually call GeminiOVO's `status`. Tell me if I need to restart the client. Report configuration, tool availability and world connection separately. Wait for my go-ahead before joining a world.

### Install the prebuilt release

With Node.js and npm installed, you can use the compiled package from [GitHub Releases](https://github.com/zhangshaozaici/GeminiOVO/releases). We recommend the latest Node.js 24 patch. This example uses Codex. Replace `MC_NAME` with your player name.

```bash
npm install --global https://github.com/zhangshaozaici/GeminiOVO/releases/download/v1.0.1/gemini-ovo-1.0.1.tgz
gemini-ovo setup --owner MC_NAME --client codex --apply
gemini-ovo doctor --client codex --no-lan
```

Continue with [verification](#verify-each-step). For other clients, use the flags in the table below, replacing `npm run setup --` with `gemini-ovo setup`. Use the full release URL for installation.

### Install from source

- Install Git, Node.js and npm. We recommend the latest Node.js 24 patch. Supported versions are 22.x starting at 22.17.0, and 24.4.0 or later. Older Windows runtimes can build the project but fail when a task starts.
- Use Minecraft Java 1.20.1 with a single-player world open to LAN or a compatible server. You can complete the offline checks before starting the game.

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm ci
npm run build
```

## Getting Started

Run `npm run setup` in an interactive terminal, or choose **one** command for your agent. Replace `MC_NAME` with your actual player name.

| Client | Installation command |
| --- | --- |
| Codex | `npm run setup -- --owner MC_NAME --client codex --apply` |
| Claude Code | `npm run setup -- --owner MC_NAME --client claude-code --apply` |
| Cursor | `npm run setup -- --owner MC_NAME --client cursor --apply` |
| Claude Desktop | `npm run setup -- --owner MC_NAME --client claude-desktop --apply` |
| Antigravity | `npm run setup -- --owner MC_NAME --client antigravity --global` |

For other local stdio MCP hosts, bind your player with `npm run setup -- --owner MC_NAME`. Run `npm run --silent setup -- --client generic --print` and register the JSON in your host. Preview mode (`--print`) writes no files. Omitting `--global` for Antigravity installs the plugin only in this workspace.

### Verify each step

1. **Configuration** — Run `npm run doctor -- --client codex --no-lan`, substituting the client ID from the table. Check the owner profile and registered command. Verify generic clients manually.
2. **Tool access** — Reload MCP or restart the client. In a new chat, ask your agent to call GeminiOVO's `status`. An `offline` response confirms tool access before joining a world. If the tools are missing, check that `gemini-ovo` is enabled. Repeat setup if you move the checkout or change the Node executable path.
3. **World connection** — Open a single-player Java 1.20.1 world to LAN. Run `npm run doctor` (or `gemini-ovo doctor` for the prebuilt package) and check `minecraft_server`. Ask the agent to call `connect` with `{"profile":"local"}`. Wait for `ready` before assigning work.

> Join my local world, say hello, then gather wood and make a crafting table and a wooden pickaxe.

<details>
<summary>Existing settings, backups and multiple owners</summary>

Owner bindings live in `~/.gemini-ovo/profiles.json`. Reinstalling preserves existing owners. To replace the list, first review the current profile, then run `npm run setup -- --owner Alex,Sam --replace-owners` with every name you intend to keep. Edit UUID-bound identities in the file directly to retain their UUIDs.

Setup saves a sibling `.bak` when changing an existing profile file or MCP configuration. Plugin and skill files are refreshed during installation. Keep persona changes in the local override below. To use another profile file, pass `--profiles-path "absolute path"` during setup. When switching paths, restart the corresponding daemon or choose a separate port with `--daemon-port`.

</details>

### Customize in-game chat

By default, GeminiOVO speaks like a courteous maid with a dry sense of humor. To change her voice in Minecraft chat, copy the [default persona](plugin/skills/play-minecraft/references/persona.md) to `~/.gemini-ovo/persona.md` and write your preferred tone, forms of address, and a few sample lines. Restart the GeminiOVO MCP connection and open a new conversation. Delete the local file to restore the default.

The file replaces the whole persona across all worlds. Use UTF-8 text up to 4096 bytes. Empty or unreadable files fall back to the default. Your AI client receives this text, so keep secrets out of it. Owner bindings, permissions, and action verification stay the same.

### Connecting to a Remote Server

To join a remote 1.20.1 server, add a profile with one command (check [`profiles.example.json`](profiles.example.json) if you want to edit the file by hand):

```bash
npm run setup -- --profile survival --host play.example.com --port 25565 --auth microsoft --owner YourMCName
```

This updates the named profile only. Pass `{"profile":"survival"}` to `connect` to select it.

## What It Can Do

<img src="https://raw.githubusercontent.com/zhangshaozaici/GeminiOVO/main/assets/readme/survival-showcase.jpg" alt="GeminiOVO survival scene" width="100%">

It handles the everyday chores of a survival run.

- **Mining and crafting**: chops trees, scans for ore veins, places crafting tables, chains intermediate recipes on its own, and loads ores into furnaces.
- **Building from blueprints**: ships with cabin, villa, and warehouse templates alongside custom layer plans. Before placing a block, it checks what materials are missing, builds temporary scaffolding as it goes, and tears the scaffolding back down when finished.
- **Travel and survival**: crosses long terrain, follows you, walks home, climbs back out of caves, and rows across water. When air runs low underwater or mobs attack, it backs off and stays alive before resuming the job.
- **Chests and farming**: deposits or grabs items from chests, tosses supplies to you, harvests crops, breeds animals, and barters with piglins in the Nether.
- **Memory and chat**: remembers home coordinates, mine entrances, and past mistakes across sessions. Talk to it in game chat and it replies based on what is happening around it.

## Benchmarks

These numbers come from local vanilla Minecraft Java 1.20.1 LAN soak runs (driven by **Gemini 4 Hydrogen High** through Antigravity MCP) and same-machine offline pathfinding microbenchmarks.

<details>
<summary>Historical measurements and methodology</summary>

### Live Survival Runs & Token Usage

| Session | Duration | Workload Completed | Server Write Confirm Rate | Est. MCP Payload Tokens |
|---|---|---|---|---|
| Deep mining & smelting (`4271`) | 95.3 min | 100% built-in playbooks (50 jobs, 0 inline scripts), 4,589 primitive calls, 578 digs, 896 moves, 137 craft/smelt window ops, 2,003 drops collected | 91.0% (1,177 / 1,294) | ~134k (45.4% state delta savings) |
| Full stack iron/gold/diamond (`12670`) | 107 min | Mined 64 iron, 66 gold, and 64 diamond, returned home to smelt, collected 3,268 drops | 65.9% (earlier build, fixed since) | ~107k (47.0% state delta savings) |
| Mixed gather, build & combat (`6704`) | 80.4 min | 429 digs, 603 block/item interactions, 19 fights, 73 container/craft ops, 1,815 drops collected | 95.6% (1,388 / 1,452) | ~395k (included 30 inline scripts) |
| Stronghold & End portal (`5577`) | 46.7 min | Located stronghold underground, fought mobs (31 weapon swaps), lit the End portal, placed respawn bed | 93.2% (414 / 444) | ~217k (60.2% state delta savings) |

Token counts are estimated from MCP JSON payloads (1 token per CJK char, 0.25 per ASCII char) and exclude host-side system prompts or internal model reasoning tokens. Comparing `4271` against `6704` shows why built-in playbooks matter. Keeping multi-step survival loops local keeps a 95-minute run around 134k payload tokens.

### Latency & Pathfinding Gains

| Metric | Measured Result | Scope |
|---|---|---|
| Local MCP bridge flush (P50) | `0.09 ms` | Live LAN runs, Stdio framing and flush |
| Queued job handoff (P50) | `0.96 - 2.20 ms` | Live LAN runs, double-buffered FIFO queue transition |
| Sandbox prewarm & first RPC | `100%` prewarm hit, `8.9 - 25.0 ms` P50 to first RPC | Live LAN runs, zero worker cold starts |
| Surroundings observe / block scan (P50) | `0.09 - 0.33 ms` / `0.17 - 0.54 ms` | Live LAN runs (`mc.observe` and `mc.find`) |
| Block placement server confirm (P50) | `32.6 ms` | Live LAN run (`4271`), confirmed within 1 game tick |
| 24-block cave wilderness pathing (P50) | `73.0 ms -> 4.90 ms` (>90% faster) | Offline microbenchmark, `14,200 - 17,000 nodes/s` |
| 10-round warm replanning (P50) | `66.1 ms -> 4.80 ms` | Offline microbenchmark, `16,500 - 18,400 nodes/s` |
| 40-block deep cave climb to surface (P50) | `451.2 ms -> 68.5 ms` (84% faster) | Offline microbenchmark |

</details>

## How It Works

```mermaid
flowchart LR
  Agent["Your AI Client"] <-->|"MCP"| Daemon["Local Background Daemon"]
  Daemon <-->|"Game Protocol"| MC["Minecraft 1.20.1"]
```

Your AI client picks the goal. Below it, a background Node.js daemon holds the game connection, queues jobs, remembers locations, and runs scripts inside an isolated worker. At the bottom, the bot talks straight to Minecraft 1.20.1 and waits for server confirmation on every dig, block placement, and chest move.

For the full architecture, MCP tool specs, and built-in playbooks, read the [project documentation](https://github.com/zhangshaozaici/GeminiOVO/blob/main/docs/README.md) (Chinese).

## FAQ

**Do I need any mods or an extra API key?**
No. GeminiOVO joins vanilla Minecraft 1.20.1 directly and runs through whatever AI client plan you already pay for.

**The bot joined my world. Why does it ignore my in-game chat?**
By default, no player ID is trusted for commands. Messages from unbound usernames are treated as stranger chat. For the first binding, run `npm run setup -- --owner YourMCName`. Check the reload message and ask the agent to continue listening for in-game events.

**Will restarting my editor disconnect the bot?**
No. Because the game connection lives in the background daemon, restarting your AI client or opening a fresh chat window leaves the bot standing right where it was. Run `npm run doctor` or `npm run logs -- --tail 50` whenever you want to inspect what happened.

**Can two AI clients control the bot at the same time?**
Port `38471` accepts one controlling client at a time so orders never collide. To run a second bot alongside the first, set a different `GEMINI_OVO_DAEMON_PORT` (such as `38472`) in the second client's environment settings.

## License

Released under the [MIT](LICENSE) license. See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute and [SECURITY.md](SECURITY.md) for the security model.
