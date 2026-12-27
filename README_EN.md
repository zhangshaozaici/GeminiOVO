# GeminiOVO

GeminiOVO is a Forge mod that lets your AI join your Minecraft world as a survival companion.

**[Download the 2.4.0 mod](https://github.com/zhangshaozaici/GeminiOVO/releases/download/v2.4.0/geminiovo-1.20.1-2.4.0.jar)** · [Release notes](https://github.com/zhangshaozaici/GeminiOVO/releases/tag/v2.4.0) · [简体中文](README.md)

> I'll chop the trees. Can you pick up the logs, make a crafting table and put the rest in the chest by the door?

Your companion has its own inventory. Ask in game chat and you can watch it collect the logs and put them away. Changed your mind? Type `/geminiovo stop` and give it a new job.

**New in 2.4** · Ask your companion to take 32 of the 33 iron ingots in a furnace and leave one in the output slot. In strict mode, it checks that it can move the exact amount before the first click. If you interrupt the transfer, your AI can check how many items reached the inventory and how many remain on the cursor.

Your companion can also turn pages on a lectern and filter and select stonecutter recipes and loom patterns. If you reconnect during the same game session, your AI can check the original job's progress before deciding what to do next.

With a compatible version of FTB Teams, invite your companion to your team and explicitly ask it to accept. Joining may merge quest progress or affect claim limits. With FTB Quests, your companion can check visible quests and team progress and pick a branch to work on while idle. It won't turn in items or claim rewards for you. Both mods are optional.

Your companion also remembers the blocks it changed. When you build a platform together, it can check the spots you've already filled and choose a detour, clear a path or bridge a gap within the permissions and limits you set.

## Your first game together

**Game setup** · Minecraft Java Edition 1.20.1 · Forge 47.4.10 · Java 17

Use an AI client that supports local **Streamable HTTP MCP** on the computer running Minecraft. Install just the release JAR in the game. Direct connections need no Node.js, Python or client-specific plugin. You don't need to give the mod a model key, usage export or logs. Keep your AI client online so it can run the model, read new messages and give the companion new instructions.

**1. Install the mod**

Close Minecraft. Put `geminiovo-1.20.1-2.4.0.jar` in the `mods` folder of the instance you play. Playing a modpack? Your launcher can open the game directory for that specific pack. Remove older GeminiOVO JARs.

**2. Open a singleplayer world**

GeminiOVO automatically registers the host as the owner on first use. Press `T` to open chat. If you missed the pairing message, type `/geminiovo pair` to see it again.

| Your AI client | Which button to click in chat |
| --- | --- |
| Imports MCP configurations | Click **复制配置JSON** and import the JSON. Once the tools are available, click **复制给Agent** and send the prompt to your AI. |
| Can call local Streamable HTTP MCP directly | Click **复制首次接入** and share the full prompt only with a trusted local client. |
| Already has the GeminiOVO tools | Click **复制给Agent** and send the copied prompt to your AI. |

> [!WARNING]
> The first connection prompt and configuration JSON contain a secret, so keep both out of screenshots and public issues. Shared one by mistake? Run `/geminiovo pair reset` and pair again.

**3. Say hello in chat**

Once your companion joins the world, try asking it to come along.

> Follow me for a bit and tell me what you see nearby.

Can't see your companion? Run `/geminiovo status` and look for `CompanionPresent=true` to confirm it joined your world. Ask your AI to check the tools and action descriptions available in this world. After reconnecting or switching clients, have it check the current job and the previous request's result before repeating any action.

## Commands

| What you want to do | In-game command |
| --- | --- |
| Stop current work and cancel queued jobs | `/geminiovo stop` |
| Check the owner, companion and connection | `/geminiovo status` |
| Show the pairing buttons again | `/geminiovo pair` |
| Make a chest private, including both halves of a double chest | `/geminiovo private <x> <y> <z>` |
| Remove chest protection | `/geminiovo unprivate <x> <y> <z>` |

## Other setups and troubleshooting

<details>
<summary>Connection problems or a new Minecraft account</summary>

Open the world first. If another program is using port `38472` when the world starts, GeminiOVO picks a temporary port. Copy the current configuration with `/geminiovo pair`. Use one controller at a time.

If you switched accounts and `/geminiovo status` still lists the previous owner, run `/geminiovo bind` as the singleplayer host. If you're upgrading from 1.x, disable the old Node service and MCP entry before pairing.

</details>

<details>
<summary>My client only supports stdio</summary>

Direct Streamable HTTP connections need no extra software.

For stdio, install Node.js 24 and save the [bridge script](plugin/forge-mcp-bridge.mjs) on the same computer as the game. Replace `${PLUGIN_ROOT}` in the [configuration template](plugin/mcp_config.json) with the absolute path to the directory containing the script. On Windows, the resulting path might be `C:/Minecraft/forge-mcp-bridge.mjs`.

The bridge reads `~/.gemini-ovo-forge/runtime-endpoint.json`. If you move that directory, set `GEMINI_OVO_FORGE_HOME` to the same location for the mod and the bridge.

</details>

<details>
<summary>Dedicated servers</summary>

Install the mod on the server. The MCP endpoint only accepts local connections, so run your AI client on the server machine too.

Before you start the server, create `~/.gemini-ovo-forge/binding.json` under the account that runs it and replace the placeholder below with the owner's player UUID on that server.

```json
{ "owner_uuid": "<player UUID>" }
```

Start the server. Have the designated player join and run `/geminiovo pair` in chat to get the connection details. Server operators can't reassign the owner with `/geminiovo bind`.

</details>

<details>
<summary>Custom skins</summary>

Save your PNG on the computer hosting the world and load it in game with `/geminiovo skin set <path> [model]`. Only players with the mod can see it.

| Action | Command |
| --- | --- |
| Check the current skin | `/geminiovo skin status` |
| Reload the file | `/geminiovo skin reload` |
| Restore the default | `/geminiovo skin reset` |

</details>

## More resources

[Agent examples](plugin/skills/play-minecraft/SKILL.md) · [Build and test](CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [MIT license](LICENSE)
