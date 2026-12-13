<div align="center">

# GeminiOVO

[**English**](README_EN.md) · [简体中文](README.md)

![Version](https://img.shields.io/badge/version-v1.0.0-38D39F?style=flat-square)
![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.20.1-62B47A?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-56CCF2?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[**Installation**](#installation) · [**Getting Started**](#getting-started) · [**What It Can Do**](#what-it-can-do) · [**Benchmarks**](#benchmarks) · [**How It Works**](#how-it-works) · [**FAQ**](#faq)

<img src="assets/readme/hero-banner.jpg" alt="GeminiOVO" width="100%">

</div>

GeminiOVO is a local **Minecraft Java 1.20.1 survival companion**. It joins a vanilla world directly and lets the AI client you already use (Antigravity, Claude Code, Codex, Cursor, Claude Desktop, or any MCP host) drive the bot, with no separate API key. No mods needed.

## Installation

You need two things on your machine:

| Requirement | Version |
|---|---|
| Minecraft | Java Edition 1.20.1 vanilla (LAN world or server) |
| Node.js | 22.13.0 or newer (Windows, Linux, macOS) |

Clone the repository and build it:

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm install
npm run build
```

## Getting Started

1. **Run the setup wizard.** Run `npm run setup` inside the project folder. It detects your installed AI clients, binds your Minecraft username, and saves a `.bak` backup before touching any config file.
2. **Open a world to LAN.** Launch Minecraft Java 1.20.1, open a singleplayer save, click **Open to LAN**, and run `npm run doctor` to confirm the local room shows up.
3. **Start playing.** Open your AI client and talk normally. Ask it to join your local world, chop some wood for a crafting table and pickaxe, or follow you down into a cave.

If you prefer a single command instead of the interactive prompts:

```bash
# Antigravity Desktop
npm run setup -- --owner YourMCName --client antigravity --global

# Claude Code / Codex / Cursor / Claude Desktop (swap the client name)
npm run setup -- --owner YourMCName --client claude-code --apply
```

### Customize in-game chat

By default, GeminiOVO speaks like a courteous maid with a dry sense of humor. To change her voice in Minecraft chat, copy the [default persona](plugin/skills/play-minecraft/references/persona.md) to `~/.gemini-ovo/persona.md` and write your preferred tone, forms of address, and a few sample lines. Restart the GeminiOVO MCP connection and open a new conversation. Delete the local file to restore the default.

The file replaces the whole persona across all worlds. Use UTF-8 text up to 4096 bytes. Empty or unreadable files fall back to the default. Your AI client receives this text, so keep secrets out of it. Owner bindings, permissions, and action verification stay the same.

### Connecting to a Remote Server

To join a remote 1.20.1 server, add a profile with one command (check [`profiles.example.json`](profiles.example.json) if you want to edit the file by hand):

```bash
npm run setup -- --profile survival --host play.example.com --port 25565 --auth microsoft --owner YourMCName
```

## What It Can Do

<img src="assets/readme/survival-showcase.jpg" alt="GeminiOVO survival scene" width="100%">

It handles the everyday chores of a survival run.

- **Mining and crafting**: chops trees, scans for ore veins, places crafting tables, chains intermediate recipes on its own, and loads ores into furnaces.
- **Building from blueprints**: ships with cabin, villa, and warehouse templates alongside custom layer plans. Before placing a block, it checks what materials are missing, builds temporary scaffolding as it goes, and tears the scaffolding back down when finished.
- **Travel and survival**: crosses long terrain, follows you, walks home, climbs back out of caves, and rows across water. When air runs low underwater or mobs attack, it backs off and stays alive before resuming the job.
- **Chests and farming**: deposits or grabs items from chests, tosses supplies to you, harvests crops, breeds animals, and barters with piglins in the Nether.
- **Memory and chat**: remembers home coordinates, mine entrances, and past mistakes across sessions. Talk to it in game chat and it replies based on what is happening around it.

## Benchmarks

These numbers come from local vanilla Minecraft Java 1.20.1 LAN soak runs (driven by **Gemini 4 Hydrogen High** through Antigravity MCP) and same-machine offline pathfinding microbenchmarks.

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

## How It Works

```mermaid
flowchart LR
  Agent["Your AI Client"] <-->|"MCP"| Daemon["Local Background Daemon"]
  Daemon <-->|"Game Protocol"| MC["Minecraft 1.20.1"]
```

Your AI client picks the goal. Below it, a background Node.js daemon holds the game connection, queues jobs, remembers locations, and runs scripts inside an isolated worker. At the bottom, the bot talks straight to Minecraft 1.20.1 and waits for server confirmation on every dig, block placement, and chest move.

For the full architecture, MCP tool specs, and built-in playbooks, read the [project documentation](docs/README.md) (Chinese).

## FAQ

**Do I need any mods or an extra API key?**
No. GeminiOVO joins vanilla Minecraft 1.20.1 directly and runs through whatever AI client plan you already pay for.

**The bot joined my world. Why does it ignore my in-game chat?**
By default, no player ID is trusted for commands. Messages from unbound usernames are treated as stranger chat. Run `npm run setup -- --owner YourMCName` once and the running daemon picks up the change live, with no restart needed.

**Will restarting my editor disconnect the bot?**
No. Because the game connection lives in the background daemon, restarting your AI client or opening a fresh chat window leaves the bot standing right where it was. Run `npm run doctor` or `npm run logs -- --tail 50` whenever you want to inspect what happened.

**Can two AI clients control the bot at the same time?**
Port `38471` accepts one controlling client at a time so orders never collide. To run a second bot alongside the first, set a different `GEMINI_OVO_DAEMON_PORT` (such as `38472`) in the second client's environment settings.

## License

Released under the [MIT](LICENSE) license. See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute and [SECURITY.md](SECURITY.md) for the security model.
