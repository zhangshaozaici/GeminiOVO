<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Equipment, window slots/crafting, and item drops

Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.

### `mc.equip` (write)

```ts
mc.equip(opts: { item?: string; slot?: number; destination?: "hand"|"off-hand"|"head"|"torso"|"legs"|"feet" }): Promise<EquipResult>
```

Select a hotbar slot or move an item into hand, off-hand, or armor slot with server confirmation.

- `item` (`string`, optional, default=undefined): Item registry name from inventory.
- `slot` (`number`, optional, default=undefined): Specific player slot index (0..45).
- `destination` (`"hand"|"off-hand"|"head"|"torso"|"legs"|"feet"`, optional, default=undefined): Target equipment slot ("offhand" alias accepted).
- Returns: `{ status, item, destination, equipped, effects, dispatch?, reason? }`

### `mc.drop` (write)

```ts
mc.drop(opts: { slot?: number; item?: string; count?: number; toPlayer?: string; auto?: boolean; stepAway?: boolean; allowKeepItem?: boolean; keepItems?: string[]; avoidHeading?: { x: number; z: number } }): Promise<DropResult>
```

Drop items by slot/item (or auto=true drops a full non-keep junk stack to free a slot, optionally stepping away).

- `slot` (`number`, optional, default=undefined): Inventory slot (9..44).
- `item` (`string`, optional, default=undefined): Item registry name if slot is omitted.
- `count` (`number`, optional, default=1): Drop count (1..64; omit when auto=true to drop full stack).
- `toPlayer` (`string`, optional, default=undefined): Visible player username to face when dropping (incompatible with stepAway=true).
- `auto` (`boolean`, optional, default=false): Drop a full non-keep junk stack automatically.
- `stepAway` (`boolean`, optional, default=false): Step away along a clear corridor after dropping (incompatible with toPlayer).
- `allowKeepItem` (`boolean`, optional, default=false): Explicitly allow dropping or giving an item protected by keepItems.
- `keepItems` (`string[]`, optional, default=undefined): Additional item registry names protected from dropping (merged additively with profile keepItems).
- `avoidHeading` (`{ x: number, z: number }`, optional, default=undefined): Optional horizontal XZ direction to avoid tossing toward.
- Returns: `{ status, slot, item, count, entityId, entityIds?, stepAwayPos?, steppedAway?, effects }`

### `mc.window` (write)

```ts
mc.window(opts: { action: "click"|"quickMove"|"move"|"craft"|"close"; slot?: number; from?: number; to?: number; count?: number; button?: "left"|"right"; item?: string; useTable?: boolean; windowId?: number; generation?: number }): Promise<WindowResult>
```

Execute cursor-safe slot interactions, transfers, single-recipe crafting, or closing on the active inventory or container/workstation window.

- `action` (`"click"|"quickMove"|"move"|"craft"|"close"`, required): Window operation. changedSlots reports confirmed deltas at window-relative indices.
- `slot` (`number`, optional, default=undefined): Window-relative slot index for click or quickMove (0..90).
- `from` (`number`, optional, default=undefined): Source slot index for move (0..90).
- `to` (`number`, optional, default=undefined): Destination slot index for move (0..90).
- `count` (`number`, optional, default=undefined): Count to transfer in move or craft repetitions (1..64).
- `button` (`"left"|"right"`, optional, default="left"): Mouse button for click.
- `item` (`string`, optional, default=undefined): Target item name for craft.
- `useTable` (`boolean`, optional, default=true): For craft: allow nearby crafting_table.
- `windowId` (`number`, optional, default=undefined): Optional expected window ID fence.
- `generation` (`number`, optional, default=undefined): Optional expected window generation fence.
- Returns: `{ status, action?, changedSlots?, cursor?, closed?, crafted?, effects, reason? }`
