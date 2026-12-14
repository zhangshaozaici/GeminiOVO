<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Minecraft companion API index

Short navigation index for custom JS scripts and local playbook overrides. Open a domain doc below for full signatures, parameter defaults, nested types, and examples.

- **Budgets**: Protocol `1.0.0`, Script API `2.0.0`; max `400` calls/script, `20` min wall, `6` s sync window (`get_events` continues), max `5` `mc.say`/script, `5000` ms server block confirm.
- **Concurrency**: Read primitives may run concurrently (`Promise.all`); write primitives acquire the single body write lease serially.

## Core Conventions

- **Coords**: `Pos` = `{ x, y, z }` (int); `Point` = `{ x, y, z }` (float).
- **Receipt**: `{ status: "ok"|"blocked"|"partial"|"unconfirmed"|"unknown", effects: "confirmed"|"partial"|"unknown", dispatch?: "notSent"|"sent"|"inDoubt", reason? }`. Classify with `lib.helpers.classifyReceipt(receipt)`: retry safe unsent writes (`dispatch: "notSent"` / `isNotSent`); on `effects: "unknown"` (or `isUnknown`), inspect live world/inventory state before continuing and never auto-replay.

## Domain References

| Domain | Capabilities (13) | Quick Example |
| --- | --- | --- |
| [Observe state, blocks, entities, drops, recipes, and chat](sense.md) | [`mc.observe`](sense.md#mcobserve-read), [`mc.find`](sense.md#mcfind-read), [`mc.wait`](sense.md#mcwait-read), [`mc.say`](sense.md#mcsay-read) | `mc.observe({ what: "state" })` |
| [Camera aim, keyboard controls, and movement](move.md) | [`mc.look`](move.md#mclook-write), [`mc.control`](move.md#mccontrol-write), [`mc.move`](move.md#mcmove-write) | `mc.move({ to: { x: 4, y: 64, z: 2 }, route: "safe" })` |
| [Right-click use, block digging, and melee/ranged attack](act.md) | [`mc.use`](act.md#mcuse-write), [`mc.dig`](act.md#mcdig-write), [`mc.attack`](act.md#mcattack-write) | `mc.use({ via: "held", held: "water_bucket", aim: { pos: { x: 2, y: 64, z: 0 } } })` |
| [Equipment, window slots/crafting, and item drops](items.md) | [`mc.equip`](items.md#mcequip-write), [`mc.drop`](items.md#mcdrop-write), [`mc.window`](items.md#mcwindow-write) | `mc.window({ action: "craft", item: "oak_planks", count: 2 })` |

## Full Reference & Lookup

- [Full API reference (13)](api.md) — all signatures, parameters, and return types in one file
- [Nested schemas](api.md#nested-schemas) — `Snapshot`, `BlocksResult`, `BoxResult`, `ScanAroundResult`, `WindowSnapshot`, `ContainersResult`, `FindResult`, `ItemRef`, `PrepStep`, `mc.use` `aim`/`want`
- [Canonical JS examples](api.md#canonical-js-examples) — portal ignition, fluids, furnace window, ore clusters, 3D box, live narration
- [MCP tools (9)](api.md#mcp-tools) · [Error codes & meanings (21)](api.md#error-codes)
