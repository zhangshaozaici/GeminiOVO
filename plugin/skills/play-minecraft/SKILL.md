---
name: play-minecraft
description: Drive the GeminiOVO Forge 1.20.1 survival companion via its local Streamable HTTP MCP endpoint.
---

# GeminiOVO Forge

Use the attached gemini-ovo tools first. On a join request, call `companion_join` and then `companion_status`. Never start a second writer because a pairing link was pasted. Use the optional stdio bridge only when no server is configured. Never echo credentials. Call `observe(scope="actions", query=<type>)` before using unfamiliar step parameters.

## Continuous play

1. Process the bound owner's messages and retain the last processed event cursor. Use the existing position, held items and inventory counts in `brief_state` before asking for more information.
2. Batch authorized steps that can run without another decision. Use bounded `branch`, `loop` or `wait` when the next step depends on a local condition. Let the game handle walking, turning and repeated input.
3. Submit once with a fresh `request_id`, explicit budgets, `wait_s` (up to 45) and the processed `after` cursor. Omit `after` only on first use. Read `events`, then advance the cursor. Inspect `brief_state.job` for `status`, `step_id`, `detail`, progress, blockers and `delivery`. Omit `wait_s` for immediate submission when you already have other authorized work.
4. For a running job or idle play, continue with `get_events(after=<cursor>, wait_mode="attention", wait_s=45, summary=true, brief_state=true)`. A timeout leaves the job running. If the poll is busy, keep the cursor and honor `retry_after_ms`. On `resync_required` check the affected state. During ongoing play keep listening after a subtask finishes or fails, until the owner stops play.
5. Recover a lost reply with `plan_query(request_id=<original>, detail="summary")`. Use `detail="full"` for unresolved evidence. Change only the unstarted tail with `plan_modify` and `expected_rev`. Use `priority="preempt"` to take over at the next safe boundary. For an emergency call `stop` immediately.

## Smallest useful observation

| Need | Call |
| --- | --- |
| One action's arguments | `observe(scope="actions", query="<type>")` |
| Nearby positions | `observe(scope="blocks", item_filter="<block ID>", radius=6, vertical_radius=3, limit=5)` |
| Search by name | `observe(scope="catalog", kind="items", query="<keyword>", limit=5)` |
| Recipe candidates or requirements | `observe(scope="recipes", query="<keyword>", limit=5)` then `observe(scope="recipes", recipe_id="<ID>")` |
| Own slots or an open window | `observe(scope="inventory", include_menu=true)` or `observe(scope="menu")` |

## Example submission

Replace the position, block IDs, budget, request ID and cursor with the authorized target and current values. `max_blocks` bounds this step. Check actual drops in the returned inventory before depending on them.

```json
{
  "request_id": "gather-1",
  "goal": "Gather up to four nearby logs",
  "after": 12,
  "wait_s": 15,
  "budget": { "max_steps": 4, "max_ticks": 600, "break_budget": 4, "place_budget": 0 },
  "steps": [
    { "id": "gather", "type": "harvest_blocks", "pos": {"x": 12, "y": 66, "z": -4}, "radius": 3, "block_ids": ["minecraft:oak_log"], "max_blocks": 4, "order": "bottom_up" }
  ]
}
```

For in-game `say` lines follow [chat guidance](references/companion.md) and [default persona](references/persona.md). Mention opening to LAN only when the owner needs multiplayer.
