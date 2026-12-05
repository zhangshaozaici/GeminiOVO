import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

const mcData = minecraftData('1.20.1');

import { checkPiglinSensitivity } from '../../dist/policy/index.js';
import { executeWindow, inferCraftingResultSlot } from '../../dist/body/v5/window-executor.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { executeDrop } from '../../dist/body/v5/control-executor.js';
import { compilePlacementSpec } from '../../dist/body/world/placement-spec.js';
import { planRoomClear } from '../../dist/body/inventory/capacity.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { run as runPlace } from '../../dist/runner/playbooks/place.js';
import { run as runSustain } from '../../dist/runner/playbooks/sustain.js';
import { run as runTransfer } from '../../dist/runner/playbooks/transfer.js';
import { createHelpers } from '../../dist/runner/playbooks/index.js';

const v3 = (x, y, z) => new Vec3(x, y, z);

function makeWindowDriver(win, slotMap = {}, cursor = null) {
  const slots = new Array(win.slots.length).fill(null);
  for (const [k, v] of Object.entries(slotMap)) {
    slots[Number(k)] = v;
    win.slots[Number(k)] = v;
  }
  win.selectedItem = cursor;
  const bot = {
    currentWindow: win.type === 'minecraft:inventory' ? null : win,
    inventory: win.type === 'minecraft:inventory' ? win : { id: 0, type: 'minecraft:inventory', slots: new Array(46).fill(null), selectedItem: null },
    clickWindow: () => { throw new Error('must not dispatch clickWindow on pre-blocked op'); },
  };
  const session = { bot, ended: false, slotReceipt: 1, playerCursor: cursor };
  return {
    epoch: 1,
    session,
    data: { itemsByName: {}, items: {} },
    ledger: { seq: 1, windowGeneration: 1, inventoryStateStale: false, current: { window: bot.currentWindow, cursor } },
    operation: (_ctx, fn) => fn({ bot, epoch: 1, guard() {}, signal: new AbortController().signal, wait: (p) => p }),
    inventoryWindow: () => ({
      valid: () => true,
      initialized: () => true,
      slot: (i) => slots[i] ?? null,
      cursor: () => cursor,
      sent: false,
    }),
    inventoryEvidence: async () => true,
    inventoryReady: async () => true,
    inventoryWaitMs: () => 50,
    moveInventoryStack: async () => { throw new Error('must not call moveInventoryStack on pre-blocked op'); },
    closeWindowSafely: () => true,
  };
}

test('#43/#44/#48: Window output slot inference, readonly output block, and shulker nesting block', async () => {
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:crafting' }, false), 0);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:stonecutter' }, false), 1);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:smithing', inventoryStart: 4 }, false), 3);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:furnace' }, false), 2);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:anvil' }, false), 2);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:loom' }, false), 3);

  // Move into furnace output slot (slot 2) is pre-blocked before any click
  const furnaceWin = { id: 3, type: 'minecraft:furnace', inventoryStart: 3, slots: new Array(39).fill(null) };
  const furnaceDriver = makeWindowDriver(furnaceWin, { 5: { name: 'iron_ingot', count: 4 } });
  const moveToOut = await executeWindow(furnaceDriver, { action: 'move', from: 5, to: 2 });
  assert.equal(moveToOut.status, 'blocked');
  assert.equal(moveToOut.reason, 'readonly_output_slot');

  // Click placing cursor into stonecutter output slot (slot 1) is pre-blocked
  const scWin = { id: 4, type: 'minecraft:stonecutter', inventoryStart: 2, slots: new Array(38).fill(null) };
  const scDriver = makeWindowDriver(scWin, {}, { name: 'stone', count: 1 });
  const clickOut = await executeWindow(scDriver, { action: 'click', slot: 1 });
  assert.equal(clickOut.status, 'blocked');
  assert.equal(clickOut.reason, 'readonly_output_slot');

  // Shulker-in-shulker nesting is pre-blocked for move, click, and quickMove
  const shulkerWin = { id: 5, type: 'minecraft:shulker_box', inventoryStart: 27, slots: new Array(63).fill(null) };
  const shulkerDriver = makeWindowDriver(shulkerWin, { 30: { name: 'blue_shulker_box', count: 1 } });
  const moveShulker = await executeWindow(shulkerDriver, { action: 'move', from: 30, to: 0 });
  assert.equal(moveShulker.status, 'blocked');
  assert.equal(moveShulker.reason, 'shulker_nesting_forbidden');

  const qmShulker = await executeWindow(shulkerDriver, { action: 'quickMove', slot: 30 });
  assert.equal(qmShulker.status, 'blocked');
  assert.equal(qmShulker.reason, 'shulker_nesting_forbidden');
});

test('#57/#78/#98/#30: Piglin sensitivity, chest blocked above, baby/unemployed villager & mount preconditions', async () => {
  // Piglin sensitivity policy
  const guarded = checkPiglinSensitivity({
    action: 'open_container',
    blockName: 'chest',
    pos: { x: 0, y: 64, z: 0 },
    dimension: 'the_nether',
    nearbyEntities: [{ id: 1, name: 'piglin', position: v3(8, 64, 0), isValid: true }],
  });
  assert.equal(guarded.allowed, false);
  assert.equal(guarded.reason, 'piglin_guarded_container');

  const farPiglin = checkPiglinSensitivity({
    action: 'open_container',
    blockName: 'chest',
    pos: { x: 0, y: 64, z: 0 },
    dimension: 'the_nether',
    nearbyEntities: [{ id: 1, name: 'piglin', position: v3(22, 64, 0), isValid: true }],
  });
  assert.equal(farPiglin.allowed, true);

  // Use executor preconditions for chest blocked above, baby villager, untamed horse, unsaddled strider
  const makeUseDriver = ({ blocks = {}, entities = {}, dimension = 'overworld', held = null, health = 20 } = {}) => {
    const bot = {
      entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0 },
      game: { dimension },
      health,
      heldItem: held,
      entities,
      currentWindow: null,
      inventory: { slots: new Array(46).fill(null) },
      blockAt: (p) => blocks[`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`] ?? { name: 'air', boundingBox: 'empty', position: v3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) },
      registry: mcData,
    };
    const tv = new TerrainView(bot);
    return {
      epoch: 1,
      profile: { name: 'test' },
      data: mcData,
      blockPolicy: { checkUse: () => ({ allowed: true }), checkWrite: () => ({ allowed: true }) },
      session: { bot, ended: false, lastOpenedContainer: null },
      ledger: { seq: 1, windowGeneration: 1, inventoryStateStale: false, item: () => null },
      terrain: () => tv,
      geometry: () => ({
        hit: () => ({ point: { x: 1.0, y: 64.5, z: 0.5 }, normal: { x: -1, y: 0, z: 0 }, delta: { x: 0, y: 0.5, z: 0.5 } }),
        workHit: () => ({ point: { x: 1.0, y: 64.5, z: 0.5 }, normal: { x: -1, y: 0, z: 0 }, delta: { x: 0, y: 0.5, z: 0.5 } }),
        entityDistance: () => ({ visible: true, distance: 1.5, point: { x: 2, y: 65, z: 0.5 } }),
      }),
      rawBlock: (p) => bot.blockAt(p),
      workPose: () => ({ eye: { x: 0.5, y: 65.62, z: 0.5 }, pos: { x: 0.5, y: 64, z: 0.5 } }),
      workHit: () => ({ point: { x: 1.0, y: 64.5, z: 0.5 }, normal: { x: -1, y: 0, z: 0 }, delta: { x: 0, y: 0.5, z: 0.5 } }),
      operation: (_ctx, fn) => fn({ bot, epoch: 1, guard() {}, signal: new AbortController().signal, wait: (p) => p }),
      aimOnWire: async () => {},
      runWindowOpenTxn: async () => { throw new Error('must not open window when precondition blocks'); },
    };
  };

  // Chest blocked above by stone
  const chestDriver = makeUseDriver({
    blocks: {
      '1,64,0': { name: 'chest', boundingBox: 'block', position: v3(1, 64, 0), getProperties: () => ({ type: 'single', facing: 'north' }) },
      '1,65,0': { name: 'stone', boundingBox: 'block', position: v3(1, 65, 0) },
    },
  });
  const chestRes = await executeUse(chestDriver, { via: 'block', aim: { pos: { x: 1, y: 64, z: 0 } } });
  assert.equal(chestRes.status, 'blocked');
  assert.equal(chestRes.reason, 'chest_blocked_above');

  // Baby villager blocked before window open
  const babyVillagerDriver = makeUseDriver({
    entities: {
      10: { id: 10, name: 'villager', position: v3(2, 64, 0.5), isValid: true, metadata: { 16: true, 18: { villagerProfession: 5 } } },
    },
  });
  const babyRes = await executeUse(babyVillagerDriver, { via: 'entity', aim: { entityId: 10 } });
  assert.equal(babyRes.status, 'blocked');
  assert.equal(babyRes.reason, 'villager_not_tradable');

  // Unemployed villager blocked before window open
  const unemployedDriver = makeUseDriver({
    entities: {
      11: { id: 11, name: 'villager', position: v3(2, 64, 0.5), isValid: true, metadata: { 16: false, 18: { villagerProfession: 0 } } },
    },
  });
  const unempRes = await executeUse(unemployedDriver, { via: 'entity', aim: { entityId: 11 } });
  assert.equal(unempRes.status, 'blocked');
  assert.equal(unempRes.reason, 'villager_not_tradable');

  // Untamed horse sneak-inventory blocked
  const horseDriver = makeUseDriver({
    entities: {
      12: { id: 12, name: 'horse', position: v3(2, 64, 0.5), isValid: true, metadata: { 17: 0 } },
    },
  });
  const horseRes = await executeUse(horseDriver, { via: 'entity', aim: { entityId: 12 }, posture: 'sneak' });
  assert.equal(horseRes.status, 'blocked');
  assert.equal(horseRes.reason, 'mount_not_tamed');

  // Unsaddled strider blocked
  const striderDriver = makeUseDriver({
    entities: {
      13: { id: 13, name: 'strider', position: v3(2, 64, 0.5), isValid: true, metadata: { 19: false } },
    },
  });
  const striderRes = await executeUse(striderDriver, { via: 'entity', aim: { entityId: 13 } });
  assert.equal(striderRes.status, 'blocked');
  assert.equal(striderRes.reason, 'mount_missing_saddle');
});

test('#34/#69/#95: Water bucket in Nether, flowing water scoop, low-HP pearl, and bed auto-rotate / sapling soil', async () => {
  const makeHeldDriver = ({ dimension = 'the_nether', heldName = 'water_bucket', blocks = {}, health = 20, cooldowns = new Map() } = {}) => {
    const bot = {
      entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0 },
      game: { dimension },
      health,
      heldItem: { name: heldName, count: 1 },
      entities: {},
      currentWindow: null,
      inventory: { slots: new Array(46).fill(null) },
      blockAt: (p) => blocks[`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`] ?? { name: 'air', boundingBox: 'empty', metadata: 0, position: v3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) },
      registry: mcData,
    };
    const tv = new TerrainView(bot);
    return {
      epoch: 1,
      profile: { name: 'test' },
      data: mcData,
      blockPolicy: { checkUse: () => ({ allowed: true }), checkWrite: () => ({ allowed: true }) },
      session: { bot, ended: false, itemCooldowns: cooldowns },
      ledger: { seq: 1, windowGeneration: 1, inventoryStateStale: false, item: () => null },
      terrain: () => tv,
      geometry: () => ({
        hit: () => ({ point: { x: 1.0, y: 64.0, z: 0.5 }, normal: { x: 0, y: 1, z: 0 }, delta: { x: 0.5, y: 1, z: 0.5 } }),
        workHit: () => ({ point: { x: 1.0, y: 64.0, z: 0.5 }, normal: { x: 0, y: 1, z: 0 }, delta: { x: 0.5, y: 1, z: 0.5 } }),
      }),
      rawBlock: (p) => bot.blockAt(p),
      operation: (_ctx, fn) => fn({ bot, epoch: 1, guard() {}, signal: new AbortController().signal, wait: (p) => p }),
      aimOnWire: async () => {},
    };
  };

  // Water bucket in Nether blocked
  const netherWater = await executeUse(
    makeHeldDriver({ dimension: 'the_nether', heldName: 'water_bucket', blocks: { '1,63,0': { name: 'netherrack', boundingBox: 'block', position: v3(1, 63, 0) } } }),
    { via: 'held', held: 'water_bucket', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } } }
  );
  assert.equal(netherWater.status, 'blocked');
  assert.equal(netherWater.reason, 'water_evaporates_in_dimension');

  // Flowing water scoop (level !== 0) rejected
  const flowingWater = await executeUse(
    makeHeldDriver({ dimension: 'overworld', heldName: 'bucket', blocks: { '1,64,0': { name: 'water', boundingBox: 'empty', metadata: 3, getProperties: () => ({ level: 3 }), position: v3(1, 64, 0) } } }),
    { via: 'held', held: 'bucket', aim: { pos: { x: 1, y: 64, z: 0 } } }
  );
  assert.equal(flowingWater.status, 'blocked');
  assert.equal(flowingWater.reason, 'not_fluid_source');

  // Low-HP ender pearl rejected
  const lowHpPearl = await executeUse(
    makeHeldDriver({ dimension: 'overworld', heldName: 'ender_pearl', health: 5 }),
    { via: 'held', held: 'ender_pearl', aim: { pos: { x: 20, y: 66, z: 0 } } }
  );
  assert.equal(lowHpPearl.status, 'blocked');
  assert.equal(lowHpPearl.reason, 'ender_pearl_low_health');

  // Bed auto-rotates around obstacle on north side when facing omitted
  const bedBlocks = {
    '0,63,0': { name: 'stone', boundingBox: 'block' },
    '0,64,-1': { name: 'stone', boundingBox: 'block' }, // north blocked
    '1,63,0': { name: 'stone', boundingBox: 'block' }, // east floor solid
    '1,64,0': { name: 'air', boundingBox: 'empty' },   // east head clear
  };
  const bedBot = {
    entity: { position: v3(-2, 64, 0) },
    registry: mcData,
    blockAt: (p) => bedBlocks[`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`] ?? { name: 'air', boundingBox: 'empty' },
  };
  const bedSpec = compilePlacementSpec(new TerrainView(bedBot), { pos: { x: 0, y: 64, z: 0 }, block: 'red_bed' });
  assert.ok(['east', 'south', 'west'].includes(bedSpec.footprint[0].expectedProps.facing));
  assert.notEqual(bedSpec.footprint[0].expectedProps.facing, 'north');

  // Sapling soil check rejects stone, accepts moss_block
  const soilBot = {
    entity: { position: v3(-2, 64, 0) },
    registry: mcData,
    blockAt: (p) => {
      if (Math.floor(p.x) === 0 && Math.floor(p.y) === 63) return { name: 'stone', boundingBox: 'block' };
      if (Math.floor(p.x) === 2 && Math.floor(p.y) === 63) return { name: 'moss_block', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    },
  };
  const soilTerrain = new TerrainView(soilBot);
  const saplingSpec = compilePlacementSpec(soilTerrain, { pos: { x: 0, y: 64, z: 0 }, block: 'oak_sapling' });
  assert.equal(saplingSpec.allowSupport({ x: 0, y: 64, z: 0 }, { x: 0, y: 63, z: 0 }), false);
  const mossSaplingSpec = compilePlacementSpec(soilTerrain, { pos: { x: 2, y: 64, z: 0 }, block: 'oak_sapling' });
  assert.equal(mossSaplingSpec.allowSupport({ x: 2, y: 64, z: 0 }, { x: 2, y: 63, z: 0 }), true);
});

test('#81/#90/#31/#109: Valuables protected in planRoomClear, wall_torch readback, bedStatus fast-fail, and unsafe toPlayer drop', async () => {
  // planRoomClear must protect diamonds, beds, crafting_table
  const openTerrain = new TerrainView({
    blockAt: (p) => ({ name: Math.floor(p.y) <= 63 ? 'stone' : 'air', boundingBox: Math.floor(p.y) <= 63 ? 'block' : 'empty' }),
  });
  const bag = new Map([
    [9, { name: 'diamond', count: 5 }],
    [10, { name: 'red_bed', count: 1 }],
    [11, { name: 'crafting_table', count: 1 }],
  ]);
  const clearPlan = planRoomClear({ ledger: { item: (s) => bag.get(s) ?? null }, terrain: openTerrain, pos: { x: 0.5, y: 64, z: 0.5 } });
  assert.equal(clearPlan.ok, false);
  assert.equal(clearPlan.reason, 'no_discardable_item');

  // place.js recognizes wall_torch as satisfying torch
  const placeMc = {
    observe: async ({ what, positions }) => what === 'state'
      ? { pos: { x: 0, y: 64, z: 0 }, inventory: { torch: 4 }, equipment: { hand: 'torch' } }
      : { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'wall_torch', props: { facing: 'north' } })) },
    move: async () => { throw new Error('already satisfied cell should not move'); },
    use: async () => { throw new Error('already satisfied cell should not place'); },
  };
  const placeRes = await runPlace({ pos: { x: 1, y: 65, z: 0 }, item: 'torch', block: 'torch' }, { mc: placeMc, helpers: createHelpers(placeMc) });
  assert.equal(placeRes.status, 'ok');
  assert.equal(placeRes.confirmed, 1);

  // sustain.js honors bedStatus: 'monsters_nearby' immediately without 6.5s wait
  let waitCalls = 0;
  const sustainMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, dimension: 'overworld', bedWorks: true, health: 20, food: 20, env: { dayPhase: 'night' }, inventory: {} }),
    find: async () => [{ pos: { x: 1, y: 64, z: 0 } }],
    use: async () => ({ status: 'ok', bedStatus: 'monsters_nearby' }),
    wait: async () => { waitCalls++; },
  };
  const sustainRes = await runSustain({ needs: ['rest'], silent: true }, { mc: sustainMc, helpers: createHelpers(sustainMc) });
  assert.equal(sustainRes.status, 'escalate');
  assert.equal(waitCalls, 0);
  assert.equal(sustainRes.reason, 'monsters_nearby');

  // transfer.js sort protects tools/torches/beds even when not in keepItems
  const sortMc = {
    observe: async ({ what }) => what === 'state'
      ? { pos: { x: 0, y: 64, z: 0 }, inventory: { diamond_pickaxe: 1, torch: 16, red_bed: 1 } }
      : { playerSlots: [{ slot: 9, name: 'diamond_pickaxe', count: 1 }, { slot: 10, name: 'torch', count: 16 }, { slot: 11, name: 'red_bed', count: 1 }] },
    find: async () => [],
  };
  const sortRes = await runTransfer({ mode: 'sort' }, { mc: sortMc, helpers: createHelpers(sortMc) });
  assert.equal(sortRes.status, 'ok');
  assert.equal(sortRes.reason, 'already_satisfied');

  // executeDrop({ toPlayer }) rejects players too far (>6m) or standing in lava
  const dropTerrain = new TerrainView({
    blockAt: (p) => {
      if (Math.floor(p.x) === 3 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) return { name: 'lava', boundingBox: 'empty' };
      return { name: Math.floor(p.y) <= 63 ? 'stone' : 'air', boundingBox: Math.floor(p.y) <= 63 ? 'block' : 'empty' };
    },
  });
  const makeDropDriver = (targetPos) => {
    const bot = {
      entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62 },
      game: { dimension: 'overworld' },
      currentWindow: null,
      inventory: { id: 0, slots: new Array(46).fill(null) },
      entities: {},
      clickWindow: () => { throw new Error('must not clickWindow on blocked drop'); },
    };
    return {
      epoch: 1,
      session: { bot, ended: false, slotReceipt: 1, excludedDropIds: new Set() },
      ledger: { seq: 1, windowGeneration: 1, item: (i) => i === 9 ? { name: 'cobblestone', count: 8 } : null },
      terrain: () => dropTerrain,
      data: { itemsByName: {} },
      trackPlayer: () => () => ({ pos: targetPos, eyeHeight: 1.62 }),
      operation: (_ctx, fn) => fn({ bot, epoch: 1, guard() {}, signal: new AbortController().signal, wait: (p) => p }),
      inventoryWindow: () => ({ valid: () => true, initialized: () => true, slot: (i) => i === 9 ? { name: 'cobblestone', count: 8 } : null, cursor: () => null }),
      inventoryReady: async () => true,
      aimOnWire: async () => { throw new Error('must block unsafe drop before aiming'); },
    };
  };
  const farDrop = await executeDrop(makeDropDriver({ x: 10, y: 64, z: 0 }), { item: 'cobblestone', count: 1, toPlayer: 'Alice' });
  assert.equal(farDrop.status, 'blocked');
  assert.equal(farDrop.reason, 'player_too_far');

  const lavaDrop = await executeDrop(makeDropDriver({ x: 3.5, y: 64, z: 0.5 }), { item: 'cobblestone', count: 1, toPlayer: 'Bob' });
  assert.equal(lavaDrop.status, 'blocked');
  assert.equal(lavaDrop.reason, 'unsafe_drop_target');
});
