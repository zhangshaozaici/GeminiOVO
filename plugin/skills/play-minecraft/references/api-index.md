<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Minecraft companion API index

Protocol `1.0.0`, Script API `2.0.0`: max `400` calls/script, `20` min wall, `6` s sync window (`get_events` continues), max `5` `mc.say`/script.

## All 13 `mc.*` Primitives

### `mc.observe` (read)
`mc.observe(opts?: { what?: "state"|"blocks"|"scan"|"window"|"box"|"containers"; positions?: Pos[]; radius?: number; origin?: Point; min?: Pos; max?: Pos; includeProps?: boolean }): Promise<ObserveResult>` — Inspect own state, blocks, scan or containers. Window playerSlots use canonical slot numbers and expose windowSlot for clicks in the current window. Returns `Snapshot | BlocksResult | BoxResult | ScanAroundResult | WindowSnapshot | ContainersResult`.

### `mc.find` (read)
`mc.find(opts: { kind: "blocks"|"entities"|"drops"|"recipes"; name?: string; names?: string[]; radius?: number; limit?: number; exposedOnly?: boolean|"open_face"|"open_air"; useTable?: boolean; yMin?: number; yMax?: number; origin?: Point; props?: Record<string, string|number|boolean>; cluster?: boolean; category?: "hostile"|"passive"|"player"; username?: string }): Promise<FindResult>` — Search loaded chunks for blocks (single, multi-name, #tags, property filter, or clustered veins), nearby entities, ground drops, or craftable recipes without moving. Returns `Array<Match> | { recipes: Array<RecipeSummary> }`.

### `mc.wait` (read)
`mc.wait(opts?: { durationMs?: number; until?: "block"|"inventory"|"window"|"drop" }): Promise<WaitResult>` — Wait without sending game packets for a bounded duration or until the next server event. Returns `{ status, waitedMs, event, effects }`.

### `mc.look` (write)
`mc.look(opts: { to?: Point; yaw?: number; pitch?: number; entityId?: number; instant?: boolean }): Promise<LookResult>` — Turn head/camera toward coordinates, angles, or a loaded entity without walking (instant work-aim by default). Returns `{ status, yaw, pitch, effects }`.

### `mc.control` (write)
`mc.control(opts: { action: "forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"; active?: boolean; durationMs?: number }): Promise<ControlResult>` — Hold a movement/posture control, dismount a vehicle, or wake from bed. Returns `{ status, action?, active?, dismounted?, woke?, effects }`.

### `mc.move` (write)
`mc.move(opts: { to?: Point; near?: Pos; entityId?: number; awayFrom?: Point; work?: { op: "dig"|"use"|"place"; targets: Point[]; reach?: number; specs?: ({ block?: string; props?: object }|null)[]; jump?: boolean }; surface?: boolean|{ minY?: number; skyClearance?: number }; level?: { y: number; near?: { x: number; y?: number; z: number }; range?: number }; overland?: { x: number; y?: number; z: number; range?: number }; distance?: number; range?: number; route?: "safe"|"wilderness"; maxBreak?: number; maxPlace?: number; allowParkour?: boolean; allowLongParkour?: boolean; allowBridge?: boolean; allowPillar?: boolean; leash?: { pos: Point; radius: number }; timeoutMs?: number }): Promise<MoveResult>` — Navigate to a point, reach band, work face or journey goal, or retreat. Safe allows natural clearance and a shore foothold; wilderness adds budgeted digs, bridges and pillars. Returns `{ status, reached, pos, distance, edits, effects, reason?, diagnosis?, frontier?, retryOn?, selected?, coveredIds? }`.

### `mc.equip` (write)
`mc.equip(opts: { item?: string; slot?: number; itemRef?: ItemRef; destination?: "hand"|"off-hand"|"head"|"torso"|"legs"|"feet" }): Promise<EquipResult>` — Select a hotbar slot or move an item (or exact itemRef) into hand, off-hand, or armor slot with server confirmation. Returns `{ status, item, destination, equipped, effects, dispatch?, reason? }`.

### `mc.use` (write)
`mc.use(opts: { via: "held"|"block"|"entity"; hand?: "main"|"off"; held?: string; itemRef?: ItemRef; prep?: PrepStep[]; posture?: "stand"|"sneak"; gesture?: "tap"|"hold"|"release"|"cancel"|"fire"; holdMs?: number; aim?: object; want?: object; autoApproach?: boolean; timeoutMs?: number }): Promise<UseResult>` — Unified right-click / item-use across held items, blocks, and entities, with optional itemRef check and atomic prep. Returns `{ status, dispatch, effects, confirmed, observed, missingEvidence, fencedCells, window?, portal? }`.

### `mc.dig` (write)
`mc.dig(opts: { pos: Pos; expectedBlock?: string; requireDrops?: boolean; collect?: boolean; autoApproach?: boolean; timeoutMs?: number }): Promise<DigResult>` — Break one authorized block within reach using the best server-backed tool and await server confirmation (opt-in drop pickup). Returns `{ status, pos, block, dug, broken, obtained, effects, dispatch?, reason? }`.

### `mc.attack` (write)
`mc.attack(opts?: { entityId?: number; target?: string; radius?: number; maxHits?: number; timeoutMs?: number; mode?: "melee"|"ranged"|"auto"; itemRef?: ItemRef; prep?: PrepStep[] }): Promise<AttackResult>` — Approach/aim and attack a legal non-player entity via melee/ranged/auto with optional itemRef weapon and atomic prep. Returns `{ status, target, hits, confirmedHits, killed, killCredit, effects }`.

### `mc.drop` (write)
`mc.drop(opts: { slot?: number; item?: string; count?: number; toPlayer?: string; toEntityId?: number; auto?: boolean; stepAway?: boolean; allowKeepItem?: boolean; keepItems?: string[]; avoidHeading?: { x: number; z: number } }): Promise<DropResult>` — Drop items by slot/item (or auto=true drops a full non-keep junk stack to free a slot, optionally stepping away). Returns `{ status, slot, item, count, entityId, entityIds?, stepAwayPos?, steppedAway?, effects }`.

### `mc.window` (write)
`mc.window(opts: { action: "click"|"quickMove"|"move"|"craft"|"close"|"inspect_slots"|"slot_options"|"place_recipe"; slot?: number; from?: number; to?: number; count?: number; button?: "left"|"right"; item?: string; itemRef?: ItemRef; useTable?: boolean; recipe?: (string|null)[]; windowId?: number; generation?: number }): Promise<WindowResult>` — Cursor-safe slot ops, transfers, crafting/manual place_recipe, slot inspection, or closing on active window. Returns `{ status, action?, changedSlots?, cursor?, closed?, crafted?, slots?, zones?, accepts?, effects, reason? }`.

### `mc.say` (read)
`mc.say(opts: { text: string }): Promise<SayResult>` — Send a single-line plain chat message during a running script without acquiring the physical write lease (rate-limited, max 5/script, "/" disallowed). Returns `{ status, sent, text, effects, reason? }`.

## Inline Nested Schemas

- **Receipt**: `{ status: "ok"|"blocked"|"partial"|"unconfirmed"|"unknown", effects: "confirmed"|"partial"|"unknown", dispatch?: "notSent"|"sent"|"inDoubt", reason? }`. Use `lib.helpers.classifyReceipt(receipt)`; retry safe unsent writes, reconcile unknown effects before continuing.
- **Coords**: `Pos` = `{ x, y, z }` (int); `Point` = `{ x, y, z }` (float).
- **`Snapshot` (`observe({ what: "state" })`)**: `{ epoch, dimension, ultrawarm, levelId?, pos, yaw, pitch, health, food, onGround, oxygen?, isInWater?, inWater?, breathState?, activeReflex?, isInLava?, env: { dayPhase, weather, biome, light }, time: { timeOfDay, isDay }, inventory, emptySlots, equipment: { hand, offhand, head, torso, legs, feet }, potionEffects, effects, hotbar, nearby: [{ id, name, type, distance, pos, related? }], loadedChunkRadius, activeJob }`.
- **`BlocksResult` (`observe({ what: "blocks", positions, includeProps? })`)**: `{ epoch, dimension, blocks: [{ pos, state: "known"|"unloaded"|"uncertain", block?, properties? }] }` (`1..128` cells <=48m).
- **`BoxResult` (`observe({ what: "box", min, max, includeProps? })`)**: `{ min, max, size, palette, rle, complete }` (3D RLE, `1..4096` cells).
- **`ScanAroundResult` (`observe({ what: "scan", radius? })`)**: `{ center, dimension, yaw, sampledAt, radius, grid: string[], legend }` (`radius` `4..48`; `@` self `.` level `^` up `,` down `v` drop `#` wall `~` water `!` lava `x` buffer `T` tree `?` unloaded).
- **`WindowSnapshot` (`observe({ what: "window" })`)**: `{ epoch, windowGeneration, isPlayerInventory, id, type, title, slotCount, inventoryStart, inventoryStateStale, properties, containerSlots, playerSlots, craftingSlots, armorSlots, cursor }`. Use a player stack's `windowSlot` for window actions; verify transfers with `changedSlots`.
- **`FindResult` (`find({ kind, ... })`)** (`radius` `1..96`, `limit` `1..128`): `blocks` (`name`/`names`, `#ores|#logs|#fluids|#stations|#beds`, `props`, `cluster`, `exposedOnly: true|"open_face"`) -> `[{ block, pos: { x, y, z }, distance }]` (or cluster `{ center, samplePos, count, minY, maxY, distance, block }`); `entities` (`category`, `username`) -> `[{ id, name, username?, type, category?, pos, distance, health? }]`; `drops` -> `[{ id, item, count, pos, distance? }]`; `recipes` -> `{ recipes: [{ item, yield, requiresTable, ingredients }] }`.
- **`mc.use` `aim` / `want`**: `aim` (`pos`, `normal?`, `cursor?`, `fluidSource?`, `point?`, `entityId?`, `localPoint?`); `want` (`block`, `props`, `portalFrame`, `window`, `targetProps`); held eat/bow/shield uses `via: "held", gesture: "hold"|"release"|"cancel"|"fire", holdMs` (`fire` shoots bow/crossbow with ballistic lead).

## Canonical JS Examples

```js
// 1. Ignite a Nether portal frame
await mc.use({ via: "block", held: "flint_and_steel", aim: { pos: baseObsidian, normal: { x: 0, y: 1, z: 0 } }, want: { portalFrame } });
// 2. Pour water or scoop a fluid source
await mc.use({ via: "held", held: "water_bucket", aim: { pos: pourCell } });
await mc.use({ via: "held", held: "bucket", aim: { fluidSource: sourcePos } });
// 3. Open furnace and move ore into input slot 0
const opened = await mc.use({ via: "block", aim: { pos: furnacePos }, want: { window: true } });
const win = await mc.observe({ what: "window" });
const ore = win.playerSlots.find(slot => slot.name === "raw_iron");
if (ore && !win.isPlayerInventory && win.id === opened.window?.id) {
  await mc.window({ action: "move", from: ore.windowSlot, to: 0, count: Math.min(8, ore.count), windowId: win.id, generation: win.windowGeneration });
}
// 4. Search clustered ore veins across loaded chunks
const veins = await mc.find({ kind: "blocks", names: ["#ores"], radius: 48, cluster: true });
// 5. Read a 3D RLE volume (<= 4096 cells)
const box = await mc.observe({ what: "box", min: { x: 0, y: 63, z: 0 }, max: { x: 7, y: 68, z: 7 } });
// 6. Narrate live progress inside a multi-minute script (max 5/script, no "/")
await mc.say({ text: "发现铁矿脉，正在顺着矿道往下挖。" });
```

## Domain References

| Domain | Capabilities (13) | Example |
| --- | --- | --- |
| [Observe state, blocks, entities, drops, recipes, and chat](sense.md) | `mc.observe`, `mc.find`, `mc.wait`, `mc.say` | `mc.observe({what:"state"})` |
| [Camera aim, keyboard controls, and movement](move.md) | `mc.look`, `mc.control`, `mc.move` | `mc.move({to:{x:4,y:64,z:2},route:"safe"})` |
| [Right-click use, block digging, and melee/ranged attack](act.md) | `mc.use`, `mc.dig`, `mc.attack` | `mc.use({via:"held",held:"water_bucket"})` |
| [Equipment, window slots/crafting, and item drops](items.md) | `mc.equip`, `mc.drop`, `mc.window` | `mc.window({action:"craft",item:"oak_planks",count:2})` |

[Full API reference (13)](api.md)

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

## Error Codes

`NOT_CONNECTED`, `EPOCH_STALE`, `VERSION_MISMATCH`, `AUTH_FAILED`, `BAD_ARGUMENT`, `REQUEST_CONFLICT`, `API_UNKNOWN`, `POLICY_DENIED`, `CHEAT_DISABLED`, `PROTECTED_REGION`, `OUT_OF_REACH`, `NO_PATH`, `NO_PLACEMENT_POSE`, `OBJECTIVE_BLOCKED`, `UNCONFIRMED_EFFECT`, `INTERRUPTED`, `LIMIT_EXCEEDED`, `TIMEOUT`, `BODY_BUSY`, `BODY_DIRTY`, `INTERNAL_ERROR`
