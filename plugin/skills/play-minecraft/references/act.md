<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# Right-click use, block digging, and melee/ranged attack

[API index](api-index.md) · [Full reference](api.md) · [Error codes](api.md#error-codes)

Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.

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

## Nested Schemas

- **`mc.use` `aim` / `want`**: `aim` (`pos`, `normal?`, `cursor?`, `fluidSource?`, `point?`, `entityId?`, `localPoint?`); `want` (`block`, `props`, `portalFrame`, `window`, `targetProps`); held eat/bow/shield uses `via: "held", gesture: "hold"|"release"|"cancel"|"fire", holdMs` (`fire` shoots bow/crossbow with ballistic lead).
- **`ItemRef`**: `{ epoch, containerRev, slot, itemId, windowId?, durability?, enchantSig?, nbtHash? }` (generation-bound exact item handle from `observe`).
- **`PrepStep`**: `{ op: "equip"|"offhand"|"shield"|"aim", item?, slot?, itemRef?, destination?, active?, point?, pos?, entityId? }` (single-lease checkpointed prep before `mc.use` / `mc.attack`).

## Examples

```js
// 1. Ignite a Nether portal frame
await mc.use({ via: "block", held: "flint_and_steel", aim: { pos: { x: 0, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { portalFrame: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }] } });
// 2. Pour water or scoop a fluid source
await mc.use({ via: "held", held: "water_bucket", aim: { pos: { x: 2, y: 64, z: 0 } } });
await mc.use({ via: "held", held: "bucket", aim: { fluidSource: { x: 2, y: 64, z: 0 } } });
// 3. Dig an expected block and attack a hostile mob
await mc.dig({ pos: { x: 3, y: 64, z: 0 }, expectedBlock: "iron_ore", requireDrops: true, collect: true });
await mc.attack({ target: "zombie", mode: "auto", radius: 12, maxHits: 4 });
```
