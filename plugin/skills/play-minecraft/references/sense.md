<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Observe state, blocks, entities, drops, recipes, and chat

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

### `mc.say` (read)

```ts
mc.say(opts: { text: string }): Promise<SayResult>
```

Send a single-line plain chat message during a running script without acquiring the physical write lease (rate-limited, max 5/script, "/" disallowed).

- `text` (`string`, required): Single-line plain text message (1..200 chars, no "/" prefix).
- Returns: `{ status, sent, text, effects, reason? }`
