<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# GeminiOVO Script & MCP API Reference

- Protocol version: `1.0.0`
- Script API version: `2.0.0`
- Limits: max `400` API calls/script, `20` min wall clock, `6` s sync return window, `5` `mc.say`/script, `5000` ms server block confirm.

## MCP Tools

| Tool | Read-only | Purpose |
| :--- | :---: | :--- |
| `status` | yes | Inspect state, job or plan. |
| `connect` | no | Connect a configured profile. |
| `disconnect` | no | Disconnect and stop work & reconnects. |
| `say` | no | Send one plain line per request_id. |
| `get_events` | yes | Wait for events or only attention. |
| `run_script` | no | Playbook/pipeline first. Await via get_events. |
| `stop` | no | Stop a plan, a job, or globally. |
| `memory` | no | Memory, milestones, waits & MC 1.20.1 guide. |
| `blueprint` | no | Compile, inspect, BOM-check, clean up, or manage build blueprints. |

## Whitelisted `mc.*` Script Capabilities

Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.

### `mc.observe` (read)

```ts
mc.observe(opts?: { what?: "state"|"blocks"|"scan"|"window"|"box"|"containers"; positions?: Pos[]; radius?: number; origin?: Point; min?: Pos; max?: Pos; includeProps?: boolean }): Promise<ObserveResult>
```

Inspect own state, blocks, scan or containers. Window playerSlots use canonical slot numbers and expose windowSlot for clicks in the current window.

- `what` (`"state"|"blocks"|"scan"|"window"|"box"|"containers"`, optional, default="state"): Observation view to read.
- `positions` (`Pos[]`, optional, default=undefined): Required when what is "blocks" (1..128 distinct integer coords within 48m).
- `radius` (`number`, optional, default=16): Grid/container radius when what is "scan" (4..48) or "containers" (1..64).
- `origin` (`Point`, optional, default=undefined): Optional search center for remembered containers.
- `min` (`Pos`, optional, default=undefined): Minimum integer corner when what is "box".
- `max` (`Pos`, optional, default=undefined): Maximum integer corner when what is "box" (volume <= 4096 cells).
- `includeProps` (`boolean`, optional, default=false): Include raw block properties (blocks) or palette entries (box).
- Returns: `Snapshot | BlocksResult | BoxResult | ScanAroundResult | WindowSnapshot | ContainersResult`

### `mc.find` (read)

```ts
mc.find(opts: { kind: "blocks"|"entities"|"drops"|"recipes"; name?: string; names?: string[]; radius?: number; limit?: number; exposedOnly?: boolean|"open_face"; useTable?: boolean; yMin?: number; yMax?: number; origin?: Point; props?: Record<string, string|number|boolean>; cluster?: boolean; category?: "hostile"|"passive"|"player"; username?: string }): Promise<FindResult>
```

Search loaded chunks for blocks (single, multi-name, #tags, property filter, or clustered veins), nearby entities, ground drops, or craftable recipes without moving.

- `kind` (`"blocks"|"entities"|"drops"|"recipes"`, required): What kind of world/recipe object to search.
- `name` (`string`, optional, default=undefined): Target registry name or #tag (#ores, #logs, #fluids, #stations, #beds).
- `names` (`string[]`, optional, default=undefined): List of 1..16 block names or #tags (#ores, #logs, #fluids, #stations, #beds; mutually exclusive with name).
- `radius` (`number`, optional, default=24): Search radius within loaded chunks (1..96).
- `limit` (`number`, optional, default=16): Maximum matches (1..128).
- `exposedOnly` (`boolean|"open_face"`, optional, default=false): For blocks: true keeps legacy check (>=1 exposed non-opaque face); "open_face" selects blocks with >=1 neighbor cell whose collision face is open (water/kelp/seagrass do not block a work face; lava/unknown cells are excluded).
- `useTable` (`boolean`, optional, default=true): For recipes: include recipes needing nearby crafting_table.
- `yMin` (`number`, optional, default=undefined): Optional minimum Y bound for block search (-64..320).
- `yMax` (`number`, optional, default=undefined): Optional maximum Y bound for block search (-64..320).
- `origin` (`Point`, optional, default=undefined): Optional origin point for radius and sorting.
- `props` (`object`, optional, default=undefined): Optional block state property filter (e.g. { level: 0 } for source fluids).
- `cluster` (`boolean`, optional, default=false): Group adjacent matching blocks into clustered veins/pools.
- `category` (`"hostile"|"passive"|"player"`, optional, default=undefined): Optional entity category filter when kind="entities".
- `username` (`string`, optional, default=undefined): Exact username (1..64 characters) when kind="entities". Filters tracked entities before the result limit.
- Returns: `Array<Match> | { recipes: Array<RecipeSummary> }`

### `mc.wait` (read)

```ts
mc.wait(opts?: { durationMs?: number; until?: "block"|"inventory"|"window"|"drop" }): Promise<WaitResult>
```

Wait without sending game packets for a bounded duration or until the next server event.

- `durationMs` (`number`, optional, default=500): Wait duration in ms (0..15000).
- `until` (`"block"|"inventory"|"window"|"drop"`, optional, default=undefined): Optional event type to wake early on.
- Returns: `{ status, waitedMs, event, effects }`

### `mc.look` (write)

```ts
mc.look(opts: { to?: Point; yaw?: number; pitch?: number; entityId?: number; instant?: boolean }): Promise<LookResult>
```

Turn head/camera toward coordinates, angles, or a loaded entity without walking (instant work-aim by default).

- `to` (`Point`, optional, default=undefined): World point to look at.
- `yaw` (`number`, optional, default=undefined): Target yaw in radians.
- `pitch` (`number`, optional, default=undefined): Target pitch in radians.
- `entityId` (`number`, optional, default=undefined): Entity ID to face.
- `instant` (`boolean`, optional, default=true): Use immediate wire aim (<5ms) vs smooth camera turn (false).
- Returns: `{ status, yaw, pitch, effects }`

### `mc.control` (write)

```ts
mc.control(opts: { action: "forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"; active?: boolean; durationMs?: number }): Promise<ControlResult>
```

Hold a movement/posture control, dismount a vehicle, or wake from bed.

- `action` (`"forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"`, required): Control action.
- `active` (`boolean`, optional, default=true): Whether control is pressed (released automatically after durationMs).
- `durationMs` (`number`, optional, default=250): Hold duration in ms (0..5000).
- Returns: `{ status, action?, active?, dismounted?, woke?, effects }`

### `mc.move` (write)

```ts
mc.move(opts: { to?: Point; near?: Pos; entityId?: number; awayFrom?: Point; work?: { op: "dig"|"use"|"place"; targets: Point[]; reach?: number; specs?: ({ block?: string; props?: object }|null)[]; jump?: boolean }; surface?: boolean|{ minY?: number; skyClearance?: number }; level?: { y: number; near?: { x: number; y?: number; z: number }; range?: number }; overland?: { x: number; y?: number; z: number; range?: number }; distance?: number; range?: number; route?: "safe"|"wilderness"; maxBreak?: number; maxPlace?: number; allowParkour?: boolean; allowLongParkour?: boolean; allowBridge?: boolean; allowPillar?: boolean; leash?: { pos: Point; radius: number }; timeoutMs?: number }): Promise<MoveResult>
```

Navigate to a point, reach band, work face or journey goal, or retreat. Safe allows natural clearance and a shore foothold; wilderness adds budgeted digs, bridges and pillars.

- `to` (`Point`, optional, default=undefined): Destination coordinates.
- `near` (`Pos`, optional, default=undefined): Block cell to move within interaction reach of.
- `entityId` (`number`, optional, default=undefined): Entity ID to approach.
- `awayFrom` (`Point`, optional, default=undefined): Threat/origin point to move away from.
- `distance` (`number`, optional, default=8): Retreat distance when using awayFrom (1..32).
- `range` (`number`, optional, default=1.5): Arrival tolerance radius (0..8; defaults to 3 for near, 1.5 otherwise).
- `work` (`{ op: "dig"|"use"|"place"; targets: Point[]; reach?: number }`, optional, default=undefined): Alternative to to/near/entityId/awayFrom. Approach a stance covering nearby work faces (1..32 distinct cells); place targets are destination cells. IDs use "x,y,z".
- `surface` (`boolean|{ minY?: number; skyClearance?: number }`, optional, default=undefined): Reach dry ground under open sky, optionally at or above minY.
- `level` (`{ y: number; near?: { x: number; y?: number; z: number }; range?: number }`, optional, default=undefined): Reach dry footing at feet Y; near and range limit the horizontal search.
- `overland` (`{ x: number; y?: number; z: number; range?: number }`, optional, default=undefined): Reach dry ground under open sky within a horizontal range of X/Z; optional Y constrains feet height.
- `route` (`"safe"|"wilderness"`, optional, default="wilderness"): safe=natural clearance/shore foothold; wilderness=budgeted dig/bridge/pillar.
- `maxBreak` (`number`, optional, default=undefined): Break budget: safe 0..2 (default 0); wilderness 0..128 (default 16).
- `maxPlace` (`number`, optional, default=undefined): Place budget: safe 0..1 (default 0); wilderness 0..64 (default 16).
- `allowParkour` (`boolean`, optional, default=true): Allow jumping 1-2 block gaps.
- `allowLongParkour` (`boolean`, optional, default=true): Allow 3-block and vertical gap jumps.
- `allowBridge` (`boolean`, optional, default=undefined): Allow sneak-bridging across air/water/lava gaps (wilderness only).
- `allowPillar` (`boolean`, optional, default=undefined): Allow upward pillaring with scaffold blocks (wilderness only).
- `leash` (`{ pos: Point, radius: number }`, optional, default=undefined): Optional anchor leash sphere { pos, radius } constraining movement within radius (0.5..256).
- `timeoutMs` (`number`, optional, default=undefined): Optional navigation timeout in ms (1000..120000); omit for distance-based estimate / 30s default.
- Returns: `{ status, reached, pos, distance, edits, effects, reason?, diagnosis?, frontier?, retryOn?, selected?, coveredIds? }`

### `mc.equip` (write)

```ts
mc.equip(opts: { item?: string; slot?: number; itemRef?: ItemRef; destination?: "hand"|"off-hand"|"head"|"torso"|"legs"|"feet" }): Promise<EquipResult>
```

Select a hotbar slot or move an item (or exact itemRef) into hand, off-hand, or armor slot with server confirmation.

- `item` (`string`, optional, default=undefined): Item registry name from inventory.
- `slot` (`number`, optional, default=undefined): Specific player slot index (0..45).
- `itemRef` (`ItemRef`, optional, default=undefined): Generation-bound exact item handle from observe.
- `destination` (`"hand"|"off-hand"|"head"|"torso"|"legs"|"feet"`, optional, default=undefined): Target equipment slot ("offhand" alias accepted).
- Returns: `{ status, item, destination, equipped, effects, dispatch?, reason? }`

### `mc.use` (write)

```ts
mc.use(opts: { via: "held"|"block"|"entity"; hand?: "main"|"off"; held?: string; itemRef?: ItemRef; prep?: PrepStep[]; posture?: "stand"|"sneak"; gesture?: "tap"|"hold"|"release"|"cancel"|"fire"; holdMs?: number; aim?: object; want?: object; autoApproach?: boolean; timeoutMs?: number }): Promise<UseResult>
```

Unified right-click / item-use across held items, blocks, and entities, with optional itemRef check and atomic prep.

- `via` (`"held"|"block"|"entity"`, required): Interaction receiver channel.
- `hand` (`"main"|"off"`, optional, default="main"): Hand used for the gesture.
- `held` (`string`, optional, default=undefined): Optional assertion on held item name before dispatch.
- `itemRef` (`ItemRef`, optional, default=undefined): Optional exact held item handle fence.
- `prep` (`PrepStep[]`, optional, default=undefined): Single-lease checkpointed prep steps (equip/offhand/shield/aim) before use.
- `posture` (`"stand"|"sneak"`, optional, default=undefined): Optional posture override (defaults to stand when non-interactive; auto-sneaks on interactive block placement when omitted).
- `gesture` (`"tap"|"hold"|"release"|"cancel"|"fire"`, optional, default="tap"): Mouse gesture (hold/release/cancel/fire require via="held"; "fire" aims with ballistic lead and shoots bow or crossbow).
- `holdMs` (`number`, optional, default=0): Hold duration ms (0..15000) for via="held", gesture="hold": 0 stays active until release/cancel; >0 releases after delay.
- `aim` (`object`, optional, default=undefined): Target aim details: { pos } is the target placement cell (with want.block) or clicked/fluid cell; { pos, normal, cursor? } selects an exact block/ignition face or adjacent pour cell on full blocks; fluidSource overrides bucket scoop/pour cell; point overrides look target; entityId/localPoint target an entity.
- `want` (`object`, optional, default=undefined): Expected verification evidence (block, props, portalFrame, window, targetProps).
- `autoApproach` (`boolean`, optional, default=false): If true, allow bounded zero-edit approach before returning out_of_reach.
- `timeoutMs` (`number`, optional, default=1500): Server confirmation timeout in ms (100..15000).
- Returns: `{ status, dispatch, effects, confirmed, observed, missingEvidence, fencedCells, window?, portal? }`

### `mc.dig` (write)

```ts
mc.dig(opts: { pos: Pos; expectedBlock?: string; requireDrops?: boolean; collect?: boolean; autoApproach?: boolean; timeoutMs?: number }): Promise<DigResult>
```

Break one authorized block within reach using the best server-backed tool and await server confirmation (opt-in drop pickup).

- `pos` (`Pos`, required): Target block coordinates.
- `expectedBlock` (`string`, optional, default=undefined): Expected live block name. Unloaded, air, and changed blocks are refused before digging.
- `requireDrops` (`boolean`, optional, default=false): Refuse breaking if equipped/owned tools cannot harvest loot.
- `collect` (`boolean`, optional, default=false): If true, run post-break pickup sweep (default false skips mandatory wait).
- `autoApproach` (`boolean`, optional, default=true): Whether to auto-approach if target is initially out of reach.
- `timeoutMs` (`number`, optional, default=30000): Dig timeout in ms (1000..60000).
- Returns: `{ status, pos, block, dug, broken, obtained, effects, dispatch?, reason? }`

### `mc.attack` (write)

```ts
mc.attack(opts?: { entityId?: number; target?: string; radius?: number; maxHits?: number; timeoutMs?: number; mode?: "melee"|"ranged"|"auto"; itemRef?: ItemRef; prep?: PrepStep[] }): Promise<AttackResult>
```

Approach/aim and attack a legal non-player entity via melee/ranged/auto with optional itemRef weapon and atomic prep.

- `entityId` (`number`, optional, default=undefined): Optional specific entity ID.
- `target` (`string`, optional, default=undefined): Optional entity name, e.g. "zombie".
- `radius` (`number`, optional, default=12): Search radius (1..32).
- `maxHits` (`number`, optional, default=4): Maximum melee swings or shots (1..12).
- `timeoutMs` (`number`, optional, default=15000): Attack timeout in ms (1000..30000).
- `mode` (`"melee"|"ranged"|"auto"`, optional, default="melee"): Combat mode: melee, ranged (bow/crossbow), or auto.
- `itemRef` (`ItemRef`, optional, default=undefined): Optional exact weapon handle to equip/verify before attacking.
- `prep` (`PrepStep[]`, optional, default=undefined): Single-lease checkpointed prep steps (equip/offhand/shield/aim) before attacking.
- Returns: `{ status, target, hits, confirmedHits, killed, killCredit, effects }`

### `mc.drop` (write)

```ts
mc.drop(opts: { slot?: number; item?: string; count?: number; toPlayer?: string; toEntityId?: number; auto?: boolean; stepAway?: boolean; allowKeepItem?: boolean; keepItems?: string[]; avoidHeading?: { x: number; z: number } }): Promise<DropResult>
```

Drop items by slot/item (or auto=true drops a full non-keep junk stack to free a slot, optionally stepping away).

- `slot` (`number`, optional, default=undefined): Inventory slot (9..44).
- `item` (`string`, optional, default=undefined): Item registry name if slot is omitted.
- `count` (`number`, optional, default=1): Drop count (1..64; omit when auto=true to drop full stack).
- `toPlayer` (`string`, optional, default=undefined): Visible player username to face when dropping (incompatible with stepAway=true).
- `toEntityId` (`number`, optional, default=undefined): Visible target entity ID to aim drop toward directly (e.g. piglin barter; incompatible with toPlayer/stepAway).
- `auto` (`boolean`, optional, default=false): Drop a full non-keep junk stack automatically.
- `stepAway` (`boolean`, optional, default=false): Step away along a clear corridor after dropping (incompatible with toPlayer).
- `allowKeepItem` (`boolean`, optional, default=false): Explicitly allow dropping or giving an item protected by keepItems.
- `keepItems` (`string[]`, optional, default=undefined): Additional item registry names protected from dropping (merged additively with profile keepItems).
- `avoidHeading` (`{ x: number, z: number }`, optional, default=undefined): Optional horizontal XZ direction to avoid tossing toward.
- Returns: `{ status, slot, item, count, entityId, entityIds?, stepAwayPos?, steppedAway?, effects }`

### `mc.window` (write)

```ts
mc.window(opts: { action: "click"|"quickMove"|"move"|"craft"|"close"|"inspect_slots"|"slot_options"|"place_recipe"; slot?: number; from?: number; to?: number; count?: number; button?: "left"|"right"; item?: string; itemRef?: ItemRef; useTable?: boolean; recipe?: (string|null)[]; windowId?: number; generation?: number }): Promise<WindowResult>
```

Cursor-safe slot ops, transfers, crafting/manual place_recipe, slot inspection, or closing on active window.

- `action` (`"click"|"quickMove"|"move"|"craft"|"close"|"inspect_slots"|"slot_options"|"place_recipe"`, required): Window operation. changedSlots reports confirmed deltas at window-relative indices.
- `slot` (`number`, optional, default=undefined): Window-relative slot index for click, quickMove, or slot_options (0..90).
- `from` (`number`, optional, default=undefined): Source slot index for move (0..90).
- `to` (`number`, optional, default=undefined): Destination slot index for move (0..90).
- `count` (`number`, optional, default=undefined): Count to transfer in move or craft/place_recipe repetitions (1..64).
- `button` (`"left"|"right"`, optional, default="left"): Mouse button for click.
- `item` (`string`, optional, default=undefined): Target item name for craft, place_recipe, or slot_options.
- `itemRef` (`ItemRef`, optional, default=undefined): Optional generation-bound itemRef fence for click/quickMove/move/slot_options.
- `useTable` (`boolean`, optional, default=true): For craft/place_recipe: allow nearby crafting_table.
- `recipe` (`(string|null)[]|{yield,cost}`, optional, default=undefined): Grid for place_recipe or {yield,cost} filter for craft.
- `windowId` (`number`, optional, default=undefined): Optional expected window ID fence.
- `generation` (`number`, optional, default=undefined): Optional expected window generation fence.
- Returns: `{ status, action?, changedSlots?, cursor?, closed?, crafted?, slots?, zones?, accepts?, effects, reason? }`

### `mc.say` (read)

```ts
mc.say(opts: { text: string }): Promise<SayResult>
```

Send a single-line plain chat message during a running script without acquiring the physical write lease (rate-limited, max 5/script, "/" disallowed).

- `text` (`string`, required): Single-line plain text message (1..200 chars, no "/" prefix).
- Returns: `{ status, sent, text, effects, reason? }`

## Error Codes

`NOT_CONNECTED`, `EPOCH_STALE`, `VERSION_MISMATCH`, `AUTH_FAILED`, `BAD_ARGUMENT`, `REQUEST_CONFLICT`, `API_UNKNOWN`, `POLICY_DENIED`, `CHEAT_DISABLED`, `PROTECTED_REGION`, `OUT_OF_REACH`, `NO_PATH`, `NO_PLACEMENT_POSE`, `OBJECTIVE_BLOCKED`, `UNCONFIRMED_EFFECT`, `INTERRUPTED`, `LIMIT_EXCEEDED`, `TIMEOUT`, `BODY_BUSY`, `BODY_DIRTY`, `INTERNAL_ERROR`
