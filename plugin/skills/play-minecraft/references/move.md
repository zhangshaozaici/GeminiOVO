<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Camera aim, keyboard controls, and movement

[API index](api-index.md) · [Full reference](api.md) · [Error codes](api.md#error-codes)

Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.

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

## Nested Schemas

- **Coords**: `Pos` = `{ x, y, z }` (int); `Point` = `{ x, y, z }` (float).
- **Journey goals (`mc.move`)**: `surface`, `level`, and `overland` are mutually exclusive with `to`, `near`, `entityId`, `awayFrom`, and `work`; explicit `maxBreak: 0` / `maxPlace: 0` preserves zero-edit navigation.

## Examples

```js
// 1. Safe move to a point with zero block edits
await mc.move({ to: { x: 4, y: 64, z: 2 }, route: "safe", maxBreak: 0, maxPlace: 0 });
// 2. Reach dry open-sky surface from underground
await mc.move({ surface: { minY: 60 }, route: "wilderness", maxBreak: 16, maxPlace: 8 });
// 3. Aim at a world point and hold sneak briefly
await mc.look({ to: { x: 4, y: 64, z: 2 }, instant: true });
await mc.control({ action: "sneak", active: true, durationMs: 400 });
```
