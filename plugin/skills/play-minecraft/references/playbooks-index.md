<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->

# GeminiOVO Playbooks Index

Submit `run_script({ playbook, params, request_id })` or one `pipeline: { op: "start", steps }` (`version=1`, `$ref`).

- `400` writes + `1600` reads / 20 min, 6s first window; then `get_events`. Max 5 chat lines/job; custom JS: 400 calls.

## 8 Reusable Playbooks (`*` required)

| Playbook | Params & Defaults | Purpose |
| --- | --- | --- |
| `survey` | `kind`, `siteSize`, `name`, `names`, `target`, `targets`, `radius=48`, `limit`, `cluster`, `avoidHazards`, `exposedOnly`, `origin`, `deathPos`, `yMin`, `yMax`, `props`, `category`, `useTable`, `includeScan`, `includeContainers`, `inspect`, `roam`, `maxHops` | Find sites, drops or containers. |
| `gather` | `item`, `items`, `block`, `blocks`, `quotas`, `basis`, `workY`, `route`, `roam`, `maxHops`, `maxPlaceBudget`, `minEmptySlots`, `target`, `net_gain=16`, `count`, `radius=48`, `yMin`, `yMax`, `anchor`, `deathPos`, `recoverDrops`, `entityName`, `entityId`, `minDurability`, `lightCaves`, `collectDrops=true`, `maxBreakBudget`, `maxRetries`, `requireDrops`, `allowMakeRoom`, `allowToolCraft`, `allowDiamondCraft`, `silent` | Mine, gather or recover drops. |
| `travel` | `mode`, `intent`, `workOp`, `to`, `near`, `returnTo`, `home`, `surface`, `level`, `overland`, `recoverBoat=true`, `entityId`, `player`, `name`, `category`, `anchor`, `follow`, `leash`, `route="wilderness"`, `range=2`, `radius`, `segmentDist`, `steps`, `durationMs`, `maxBreak`, `maxPlace`, `allowBridge`, `allowPillar`, `timeoutMs`, `silent` | Reach a point, home or terrain goal. |
| `transfer` | `mode*`, `categories`, `items`, `item`, `count`, `toPlayer`, `chestPos`, `radius`, `minEmptySlots=4`, `keepItems`, `avoidHeading`, `maxDrops`, `allowKeepItem`, `strictCount`, `silent` | Sort, restock, give or clear room. |
| `sustain` | `needs`, `minFood=14`, `foodMinStock`, `minHealth=12`, `toolItem`, `minToolTier`, `minDurability`, `netherBlocksMin`, `netherFoodMin`, `craftBudget`, `maxCrafts`, `torchMin`, `count`, `bedPos`, `bedRadius`, `sleepWaitMs`, `allowDiamondCraft`, `allowIronCraft`, `allowPlaceTable`, `allowChestSearch`, `chestSearchRadius=16`, `maxChestPeeks=3`, `maxBreak`, `silent` | Ready food, tools, shield and Nether kit. |
| `produce` | `item*`, `count=1`, `method="auto"`, `stationPos`, `furnacePositions`, `recoverFurnaces`, `input`, `output`, `fuelItem`, `useTable=true`, `autoDependencies`, `maxDependencySteps`, `autoPlaceFurnace`, `station`, `radius`, `maxCraftBatch`, `autoPlaceTable`, `keepStation`, `wait`, `collectOnly`, `maxPolls`, `pollMs`, `maxBreak`, `silent` | Craft dependencies or smelt. |
| `place` | `block`, `item`, `pos`, `normal`, `want`, `cells`, `shapes`, `blueprintId`, `scaffold`, `scaffoldBlock`, `maxCells`, `collect`, `mode="build"`, `box`, `origin`, `size`, `targetY`, `fluid`, `action`, `excavate`, `radius`, `clearBeforePlace`, `replaceMismatched`, `autoApproach`, `posture`, `ignite`, `ignitePos`, `igniteNormal`, `portalFrame`, `silent` | Build, terraform and move fluids. |
| `tend` | `target`, `targets`, `action="harvest"`, `area`, `origin`, `size`, `waterCenter`, `pos`, `openWindow`, `radius=12`, `replantItem`, `replant`, `limit`, `entityId`, `entityIds`, `cooldowns`, `entityName`, `item`, `crop`, `crops`, `silent` | Tend plots, animals and stations. |

> `retreat_home` uses a known home; `surface` needs no point. For drops: travel, `survey(drops)`, then `gather` with `recoverDrops` and exact item names (default count 1, radius 12). Set `inspect: true` for live container contents.

## Examples

```json
{"playbook":"gather","params":{"item":"#logs","net_gain":16},"request_id":"pb-1"}
{"playbook":"produce","params":{"item":"bucket","count":1},"request_id":"pb-2"}
```

Reconcile unknown effects before more writes. Read [api-index.md](api-index.md) only for custom JS or local playbook overrides.
