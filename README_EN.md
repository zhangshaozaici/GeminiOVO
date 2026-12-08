<p align="center">
  <img src="./assets/readme/hero-banner.jpg" width="100%" alt="GeminiOVO — Minecraft Java 1.20.1 voxel survival panorama showing a torchlit oak cabin, glowing furnace, crafting table, wheat plot, explorer companion, and hillside mine entrance">
</p>

<h1 align="center">GeminiOVO</h1>

<p align="center">
  <strong>Turn your AI Agent into an embodied, pure-survival Minecraft Java 1.20.1 companion</strong>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="#5-minute-quick-start">Quick Start</a> ·
  <a href="#multi-agent-mcp-setup">Multi-Agent Setup</a> ·
  <a href="#capabilities">Capabilities</a> ·
  <a href="#architecture--security">Architecture & Security</a> ·
  <a href="#configuration--faq">Config & FAQ</a>
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-v1.0.0-38D39F?style=flat-square">
  <img alt="Minecraft" src="https://img.shields.io/badge/Minecraft-Java%201.20.1%20Vanilla-F2A65A?style=flat-square">
  <img alt="Node" src="https://img.shields.io/badge/Node.js-%3E%3D22.13.0-56CCF2?style=flat-square">
  <img alt="Protocol" src="https://img.shields.io/badge/MCP-Tools%20%7C%20Resources%20%7C%20Prompts-7C8FA6?style=flat-square">
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MIT-blue?style=flat-square"></a>
</p>

---

**GeminiOVO** lets **Antigravity, Claude Code, Cursor, Codex, Claude Desktop**, or any standard MCP agent act as the high-level decision brain for a Minecraft Java 1.20.1 companion, while a persistent local Node.js Daemon handles pathfinding, mining, blueprint building, combat/vital reflexes, and server-confirmed transaction receipts.

- **Zero External API Keys**: No third-party LLM SDKs and no TTS—runs purely on the AI agent you already use.
- **Zero Server or Client Mods**: Joins vanilla Minecraft Java 1.20.1 directly (Singleplayer **Open to LAN** or vanilla servers).
- **Self-Contained MCP Integration**: Automatically injects driving instructions on MCP `initialize`, serves offline guides via `gemini-ovo://guide` and `gemini-ovo://playbooks`, and exposes native MCP prompts (`play-minecraft`, `mine-and-craft`, `build-base`).
- **Evidence Before Progress**: Every dig, placement, container transfer, and drop is verified against inbound Minecraft Protocol 763 server packets rather than optimistic local guesses.

---

## 5-Minute Quick Start

### Requirements

- **Node.js `>= 22.13.0`** (required for `--permission` worker sandboxing)
- **Minecraft Java Edition `1.20.1`** vanilla (Singleplayer **Open to LAN** or a vanilla 1.20.1 server)
- **Platforms**: Windows / Linux / macOS (verified with live Windows local LAN runs and GitHub Actions CI on both Windows and Ubuntu across Node 22 & 24; macOS shares the POSIX code path)

### 1. Clone and Build

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm install
npm run build
```

### 2. Run the Setup Wizard

Run the interactive wizard to detect installed AI clients, bind your Minecraft username (`owners`), and safely write MCP configuration (creates a `.bak` backup before editing any existing config file):

```bash
npm run setup
```

Or run non-interactively in one command:

```bash
# Antigravity Desktop (global plugin + owner binding)
npm run setup -- --owner YourMCName --client antigravity --global

# Claude Code (merges ~/.claude.json + installs play-minecraft Skill)
npm run setup -- --owner YourMCName --client claude-code --apply

# Preview a client snippet without writing any files
npm run setup -- --client codex --print
```

### 3. Verify Your Environment

Launch Minecraft Java 1.20.1, open a Singleplayer world, click **Open to LAN**, and run:

```bash
npm run doctor
```

`doctor` checks your Node.js version, build outputs, `~/.gemini-ovo/profiles.json` and owner bindings, secret permissions, Daemon health, and actively probes whether your local MC 1.20.1 LAN world is discoverable.

### 4. Start Playing

Ask your AI agent directly (or pick `/play-minecraft` in MCP hosts that surface prompts):

> "Connect to my local Minecraft 1.20.1 world, say hi, survey the surroundings and inventory, then gather wood to craft a crafting table and wooden pickaxe."

---

## Multi-Agent MCP Setup

Every client connects over standard Stdio MCP to `dist/bridge/cli.js` (the bridge auto-starts the persistent local Daemon on demand, so restarting your AI client never disconnects the bot from Minecraft).

<details>
<summary><strong>Antigravity Desktop</strong> (Full Plugin + Rules + Skill)</summary>

```bash
npm run setup -- --owner YourMCName --client antigravity --global
# Optional portable launcher mode:
npm run setup -- --client antigravity --global --portable
```

</details>

<details>
<summary><strong>Claude Code</strong> (Merges <code>~/.claude.json</code> + Skill)</summary>

```bash
npm run setup -- --owner YourMCName --client claude-code --apply
# Or print a ready-to-run `claude mcp add` command:
npm run setup -- --client claude-code --print
```

</details>

<details>
<summary><strong>Codex CLI</strong> (Merges <code>~/.codex/config.toml</code> + Skill)</summary>

```bash
npm run setup -- --owner YourMCName --client codex --apply
# Or print TOML + `codex mcp add` command:
npm run setup -- --client codex --print
```

</details>

<details>
<summary><strong>Cursor / Claude Desktop / Any MCP Client</strong></summary>

```bash
# Cursor (~/.cursor/mcp.json with .bak backup)
npm run setup -- --owner YourMCName --client cursor --apply

# Claude Desktop (auto-detects Windows / macOS / Linux config path)
npm run setup -- --owner YourMCName --client claude-desktop --apply

# Any other MCP host (prints standard mcpServers JSON)
npm run setup -- --client generic --print
```

Pass `--install-skill <dir>` to copy the complete `play-minecraft` Skill directory (including `references/`) to any custom skills folder.

</details>

---

## Capabilities

<p align="center">
  <img src="./assets/readme/survival-showcase.jpg" width="100%" alt="GeminiOVO voxel cross-section diorama: surface survival cabin, chests, furnace, and wheat field above a torchlit staircase mine shaft, water pool, cobblestone bridge over lava, ore veins, and a companion mining diamonds">
</p>

Each job or multi-step pipeline shares a `400` writes / `1600` reads / `20`-minute budget. Agents use built-in playbooks first to keep execution deterministic and token usage low.

| 9 MCP Tools | Purpose | 8 Built-in Playbooks | Coverage |
| :--- | :--- | :--- | :--- |
| `connect` / `disconnect` | Idempotent login via local profiles / explicit logout | `survey` | Site scouting, ore scans, drops, and container inspection |
| `status` | Connection state, FIFO queue, plan progress, metrics | `gather` | Foot-first mining, wall stripping, drop pickup & recovery |
| `run_script` | Run playbooks, `pipeline`, FIFO queue, or sandbox JS | `travel` | Long-range travel, follow, return home, surface, boat, breath escape |
| `get_events` | Cursor-based event stream with `attention` blocking wait | `transfer` | Chest deposits/withdrawals, player handoff, slot cleanup |
| `say` | Single-line plain chat (blocks `/` commands & newlines) | `sustain` | Food, tools, shield, torch prep, and sleeping |
| `stop` | Cancel a job/plan or lock `StopLatch` without logging out | `produce` | Dependency-chain crafting (3D crafting table) and smelting |
| `memory` | World/cross-world memory, landmarks, milestones, lessons | `place` | Excavation, blueprint building with auto-scaffolding, portals |
| `blueprint` | Compile/inspect/BOM-check parametric or custom blueprints | `tend` | Farming, breeding, and piglin bartering |

The bridge also exposes 4 read-only MCP resources (`gemini-ovo://guide`, `gemini-ovo://playbooks`, `gemini-ovo://metrics`, `gemini-ovo://metrics/report`) and 3 MCP prompts (`play-minecraft`, `mine-and-craft`, `build-base`).

---

## Architecture & Security

```mermaid
flowchart LR
  Agent["AI Agent<br/>Antigravity / Claude / Cursor / Codex"]
  Bridge["Stdio MCP Bridge<br/>Tools · Resources · Prompts"]
  Daemon["Persistent Bot Daemon<br/>127.0.0.1 · HMAC Auth · FIFO Queue · Memory"]
  Runner["Sandboxed Runner<br/>Node --permission · ShadowRealm · Acorn AST"]
  Body["Mineflayer Body<br/>A* Nav · Server Receipts · Combat & Vital Reflex"]
  MC["Minecraft Java 1.20.1<br/>Vanilla LAN / Server (Protocol 763)"]

  Agent <-->|Stdio JSON-RPC| Bridge
  Bridge <-->|Loopback HTTP + HMAC| Daemon
  Daemon <-->|IPC| Runner
  Daemon <--> Body
  Body <-->|Protocol 763| MC
```

- **Six-Layer Acyclic Architecture**: `contracts <- policy <- body & runner <- daemon <- bridge`, enforced by 13 automated static checks (`npm run verify:static`: zero cycles, strict TypeScript with zero explicit `any`, zero dead exports, anti-theatre test checks).
- **Defense in Depth**: Scripts execute inside a Node `--permission` + `ShadowRealm` worker gated by host-side `acorn` AST checks. In-game chat and signs are always treated as untrusted data; only players explicitly bound in `~/.gemini-ovo/profiles.json` (`owners`) can command the bot. See [SECURITY.md](./SECURITY.md).
- **Verification Scope**: `npm run ci` passes all 13 static gates (including temp-dir default & portable plugin installs) and 22 isolated unit test files across Windows & Ubuntu (Node 22/24). Offline unit tests verify cross-layer invariants and do not substitute for live Minecraft 1.20.1 soak testing.

---

## Configuration & FAQ

### Profiles (`~/.gemini-ovo/profiles.json`)

See [`profiles.example.json`](./profiles.example.json) for full local LAN and remote server templates. Running `npm run setup` updates `profiles.json` atomically and **hot-reloads the running Daemon automatically** so owner changes take effect immediately:

```bash
# Bind one or more Minecraft owner usernames
npm run setup -- --owner Steve,Alex

# Add a remote Minecraft 1.20.1 server profile
npm run setup -- --profile survival --host play.example.com --port 25565 --auth microsoft --owner Steve
```

### FAQ

<details>
<summary><strong>1. The bot joined my world, but ignores my in-game chat commands?</strong></summary>

By default `owners` starts empty (`[]`) so no hardcoded player ID is trusted. MCP control still works, while in-game messages are treated as stranger chat. Run `npm run setup -- --owner YourMCName` to bind your Minecraft username (hot-reloads live).

</details>

<details>
<summary><strong>2. A second AI client receives <code>BODY_BUSY</code>?</strong></summary>

Only one MCP client holds write control per Daemon port (`38471` by default) to prevent conflicting orders. To run a second independent bot instance, set a distinct `GEMINI_OVO_DAEMON_PORT` (e.g. `38472`) in the second client's MCP `env`.

</details>

<details>
<summary><strong>3. My agent lost track of incremental state after context compaction?</strong></summary>

Ask the agent to call `status({ full_state: true })` or `get_events({ full_state: true })` to recover the full `<runtime_state>` snapshot (already documented inside MCP `initialize.instructions`).

</details>

<details>
<summary><strong>4. Permission error on <code>~/.gemini-ovo/daemon.key</code> on Linux / macOS?</strong></summary>

POSIX hosts enforce `0600` regular-file permissions on `~/.gemini-ovo/daemon.key`. Run `chmod 600 ~/.gemini-ovo/daemon.key` and verify with `npm run doctor`.

</details>

---

## Diagnostics, Docs & License

```bash
npm run doctor              # Environment, profile, daemon & MC 1.20.1 LAN self-check (--json / --no-lan)
npm run logs -- --tail 50   # Inspect Daemon flight-recorder logs (--errors / --job / --plan)
npm run metrics             # Print current session metrics summary
npm run ci                  # Full 13-check static gate + unit test suite
```

- Architecture & Contracts (Chinese): [Docs Index](docs/00.%20顶层：项目文档索引与阅读协议.md) · [Architecture](docs/11.%20架构：系统拓扑与内核机制.md) · [MCP & Script Spec](docs/12.%20Spec：MCP%20工具与脚本契约.md)
- Generated Reference Sheets: [Playbooks Index](plugin/skills/play-minecraft/references/playbooks-index.md) · [API Index](plugin/skills/play-minecraft/references/api-index.md)
- Community: [Contributing](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md) · [MIT License](./LICENSE)
