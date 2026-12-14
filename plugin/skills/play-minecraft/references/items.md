<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Equipment, window slots/crafting, and item drops

[API index](api-index.md) · [Full reference](api.md) · [Error codes](api.md#error-codes)

Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.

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

## Nested Schemas

- **`ItemRef`**: `{ epoch, containerRev, slot, itemId, windowId?, durability?, enchantSig?, nbtHash? }` (generation-bound exact item handle from `observe`).
- **`WindowSnapshot` (`observe({ what: "window" })`)**: `{ epoch, windowGeneration, isPlayerInventory, id, type, title, slotCount, inventoryStart, inventoryStateStale, properties, containerSlots, playerSlots, craftingSlots, armorSlots, cursor }`. Use a player stack's `windowSlot` for window actions; verify transfers with `changedSlots`.

## Examples

```js
// 1. Open furnace and move ore into input slot 0
const opened = await mc.use({ via: "block", aim: { pos: { x: 1, y: 64, z: 2 } }, want: { window: true } });
const win = await mc.observe({ what: "window" });
const ore = win.playerSlots.find((slot) => slot.name === "raw_iron");
if (ore && !win.isPlayerInventory && win.id === opened.window?.id) {
  await mc.window({ action: "move", from: ore.windowSlot, to: 0, count: Math.min(8, ore.count), windowId: win.id, generation: win.windowGeneration });
}
// 2. Craft planks, equip a shield, and drop junk safely
await mc.window({ action: "craft", item: "oak_planks", count: 2 });
await mc.equip({ item: "shield", destination: "off-hand" });
await mc.drop({ auto: true, stepAway: true, keepItems: ["torch"] });
```
