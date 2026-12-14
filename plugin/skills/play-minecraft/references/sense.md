<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Observe state, blocks, entities, drops, recipes, and chat

[API index](api-index.md) · [Full reference](api.md) · [Error codes](api.md#error-codes)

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
mc.find(opts: { kind: "blocks"|"entities"|"drops"|"recipes"; name?: string; names?: string[]; radius?: number; limit?: number; exposedOnly?: boolean|"open_face"|"open_air"; useTable?: boolean; yMin?: number; yMax?: number; origin?: Point; props?: Record<string, string|number|boolean>; cluster?: boolean; category?: "hostile"|"passive"|"player"; username?: string }): Promise<FindResult>
```

Search loaded chunks for blocks (single, multi-name, #tags, property filter, or clustered veins), nearby entities, ground drops, or craftable recipes without moving.

- `kind` (`"blocks"|"entities"|"drops"|"recipes"`, required): What kind of world/recipe object to search.
- `name` (`string`, optional, default=undefined): Target registry name or #tag (#ores, #logs, #fluids, #stations, #beds).
- `names` (`string[]`, optional, default=undefined): 1..16 block names or #tags (exclusive with name).
- `radius` (`number`, optional, default=24): Search radius within loaded chunks (1..96).
- `limit` (`number`, optional, default=16): Maximum matches (1..128).
- `exposedOnly` (`boolean|"open_face"|"open_air"`, optional, default=false): true: non-opaque face; "open_face": open face (incl. water); "open_air": open air face (excl. water).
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

### `mc.say` (read)

```ts
mc.say(opts: { text: string }): Promise<SayResult>
```

Send a single-line plain chat message during a running script without acquiring the physical write lease (rate-limited, max 5/script, "/" disallowed).

- `text` (`string`, required): Single-line plain text message (1..200 chars, no "/" prefix).
- Returns: `{ status, sent, text, effects, reason? }`

## Nested Schemas

- **`Snapshot` (`observe({ what: "state" })`)**: `{ epoch, dimension, ultrawarm, levelId?, pos, yaw, pitch, health, food, onGround, oxygen?, isInWater?, inWater?, breathState?, activeReflex?, isInLava?, env: { dayPhase, weather, biome, light }, time: { timeOfDay, isDay }, inventory, emptySlots, equipment: { hand, offhand, head, torso, legs, feet }, potionEffects, effects, hotbar, nearby: [{ id, name, type, distance, pos, related? }], loadedChunkRadius, activeJob }`.
- **`BlocksResult` (`observe({ what: "blocks", positions, includeProps? })`)**: `{ epoch, dimension, blocks: [{ pos, state: "known"|"unloaded"|"uncertain", block?, properties? }] }` (`1..128` cells <=48m).
- **`BoxResult` (`observe({ what: "box", min, max, includeProps? })`)**: `{ min, max, size, palette, rle, complete }` (3D RLE, `1..4096` cells).
- **`ScanAroundResult` (`observe({ what: "scan", radius? })`)**: `{ center, dimension, yaw, sampledAt, radius, grid: string[], legend }` (`radius` `4..48`; `@` self `.` level `^` up `,` down `v` drop `#` wall `~` water `!` lava `x` buffer `T` tree `?` unloaded).
- **`WindowSnapshot` (`observe({ what: "window" })`)**: `{ epoch, windowGeneration, isPlayerInventory, id, type, title, slotCount, inventoryStart, inventoryStateStale, properties, containerSlots, playerSlots, craftingSlots, armorSlots, cursor }`. Use a player stack's `windowSlot` for window actions; verify transfers with `changedSlots`.
- **`ContainersResult` (`observe({ what: "containers", radius?, origin? })`)**: `{ containers: [{ pos, block?, type?, title?, label?, items? }] }`.
- **`FindResult` (`find({ kind, ... })`)** (`radius` `1..96`, `limit` `1..128`): `blocks` (`name`/`names`, `#ores|#logs|#fluids|#stations|#beds`, `props`, `cluster`, `exposedOnly: true|"open_face"|"open_air"`) -> `[{ block, pos: { x, y, z }, distance }]` (or cluster `{ center, samplePos, count, minY, maxY, distance, block }`); `entities` (`category`, `username`) -> `[{ id, name, username?, type, category?, pos, distance, health? }]`; `drops` -> `[{ id, item, count, pos, distance? }]`; `recipes` -> `{ recipes: [{ item, yield, requiresTable, ingredients }] }`.

## Examples

```js
// 1. Search clustered ore veins across loaded chunks
const veins = await mc.find({ kind: "blocks", names: ["#ores"], radius: 48, cluster: true });
// 2. Read a 3D RLE volume (<= 4096 cells)
const box = await mc.observe({ what: "box", min: { x: 0, y: 63, z: 0 }, max: { x: 7, y: 68, z: 7 } });
// 3. Wait for the next drop event and narrate progress (max 5/script, no "/")
await mc.wait({ durationMs: 2000, until: "drop" });
await mc.say({ text: "发现铁矿脉，正在顺着矿道往下挖。" });
```
