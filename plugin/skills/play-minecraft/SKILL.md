---
name: play-minecraft
description: Drive GeminiOVO, the local Minecraft Java 1.20.1 survival companion, with MCP playbooks and pipelines.
---

# GeminiOVO v1.0.0

Your AI agent chooses the goal. The local body finds routes, handles interruptions, persists world/character memory, and verifies results with server receipts.

## Load just what you need

1. **Drive:** Use the recipes below. Look up unfamiliar playbook parameters in [the playbook index](references/playbooks-index.md); use [the companion guide](references/companion.md) for game chat.
2. **Remember & Learn:** Use `memory` for world home/landmarks/containers (`world_get`, `mark_landmark`), cross-world lessons (`remember`/`recall`/`forget`), active project milestones & waits (`project_set`/`project_status`/`set_wait`), commitments, and MC 1.20.1 survival cards (`knowledge_search`).
3. **Chain, Double-Buffer & Live-Rewrite:** Submit `run_script` with optional `intent`/`reason` per turn. Pipelines take up to 24 steps (400 writes, 1600 reads, 20 min) and support live `append`/`revise` (for paused plans with `retry_step`, `append` preserves retry while `revise` replaces from `retry_step`). For dynamic multi-step sequences, pass `sync_wait_ms: 0` on the first long job to get `state: "running"` immediately, then pre-queue 2–3 follow-ups FIFO (up to 6, `state: "queued"`) to eliminate idle gaps. Inspect queued work via `status().queued_jobs`; adapt queued work live without stopping the active job using `queue_mode: "front"` (urgent next), `queue_mode: "replace"` (swap pending tail), or `replace_job_id` (edit one queued job in-place). On `queue_paused`, inspect `queued_jobs`, fix/replace, then send `queue: "resume"` or `"clear"`.
4. **Build & Smelt Fast Paths:** For full buildings (cabins, 2-story windowed villas, warehouses, or custom layered designs), never write long JS placement scripts—call `blueprint({ action: "create", template: "cabin"|"villa"|"warehouse" | palette+layers, origin, ... })` to compile, persist, and check exact `missingMaterials` BOM immediately, then run `place({ blueprintId })` to build/resume slice by slice with automatic stepped temporary scaffolds that are dug back on completion (`blueprint({ action: "cleanup", id })` / `place({ blueprintId, mode: "clear" })` removes scaffolds anytime). For quick walls/floors, use `place({ shapes })`. For smelting when you have other work to do, pass `produce({ method: "smelt", ..., wait: false })` to load input + fuel and return immediately without blocking; auto-placed wilderness stations are reclaimed automatically unless `keepStation: true` or the next step is `produce`.
5. **Customize:** Read [the API index](references/api-index.md) only for custom `code` or a local hotfix. Common survival tasks need neither inline JS nor helper source.

## Three ready-to-run paths

**Go home and smelt.** Use the configured home or pass a known `home` point. If travel reports `missing_home`, ask for that one location; don't guess. The default route edits no blocks.

```json
{"request_id":"home-smelt-1","pipeline":{"op":"start","steps":[{"id":"home","playbook":"travel","params":{"intent":"retreat_home"}},{"id":"smelt","playbook":"produce","params":{"method":"smelt","item":"iron_ingot","count":4}}]}}
```

**Get out of a cave.** Submit `{"request_id":"surface-1","playbook":"travel","params":{"intent":"surface","route":"safe","maxBreak":0,"maxPlace":0}}`. `surface` seeks dry footing under open sky. If natural routes fail, only use an authorized wilderness edit budget. Use `level:{y}` for a working elevation or `overland:{x,z}` for a surface destination, with the matching intent.

**Recover drops after respawn.** Use a same-dimension `deathPos` as a search hint. Stop outside pickup range, survey current drops, then sweep only the requested items. Replace the example point and item/count with the known loss:

```json
{"request_id":"recover-1","pipeline":{"op":"start","steps":[{"id":"approach","playbook":"travel","params":{"to":{"x":36,"y":64,"z":8},"range":4,"route":"safe"}},{"id":"look","playbook":"survey","params":{"kind":"drops","deathPos":{"x":36,"y":64,"z":8}}},{"id":"pickup","playbook":"gather","params":{"recoverDrops":true,"deathPos":{"x":36,"y":64,"z":8},"item":"iron_pickaxe","count":1}}]}}
```

Report recovery only when the bot picked up the tracked drop and its inventory increased. Report no sighting, a vanished drop or another player's pickup separately. Neither a death point nor a sighting proves ownership.

## Wait for the body, not for another prompt

- Connect if offline. For `running`/`queued` jobs or wakeups (`decision_needed` / `queue_low_water` / `queue_paused` / `wait_triggered` / `world_moment` / addressed `chat`), wait once with `get_events({ after, wait_s: 45, wait_mode: "attention" })` and read `turn` in `<runtime_state>`. On `queue_low_water`, the body just entered its last buffered job/step and is still acting—submit the next queued follow-up or `pipeline.append` immediately while it runs to hide thinking latency. Don't resubmit; queued work and dry reflex pauses advance locally.
- All game chat comes from you via `say` (playbooks emit zero local templates). Encouragement, factual questions, addressed social chat, and `world_moment` cues (`dimension_enter`, `respawn_after_death`, `boss_sighting`, `low_hp_clutch`, `combat_kill`, `escape`, `biome`, `weather`, `day_phase`, `owner_near`, `gift`, `pickup`, `sighting`, `commitment_fulfilled`) don't pause or defer work; reply promptly with `say({ reply_to })`, and keep situational remarks brief, natural, and selective (skip minor/repetitive moments instead of spamming). When `run_script` returns `state: "running"` with `pending_queries` (`owner_intent: "chat" | "social"`), the background job is still running—reply immediately with `say({ reply_to })` and then wait via `get_events` without stopping the job. A new directive can hold work; an explicit stop halts locally first.
- On `needs_attention` or `stall_deferred`, repair the blocker or switch strategy. Reconcile unknown writes before resuming or revising the remaining steps. Don't replay unresolved writes.
