import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { diffSlotSnapshots, PlayerSlots } from '../../dist/body/inventory/player-slots.js';
import {
  canInventoryFitItem,
  itemVariantKey,
  normalizeSlots,
  planDiscardCorridor,
  planRoomClear,
  resolveMaxStackSize,
  simulateCraft,
} from '../../dist/body/inventory/capacity.js';
import { planMinimalDropClicks, planMinimalMoveClicks } from '../../dist/body/inventory/window-clicks.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { key, TerrainView } from '../../dist/body/navigation/terrain.js';

const require = createRequire(import.meta.url);
const Item = require('prismarine-item')('1.20.1');
const mcData = require('minecraft-data')('1.20.1');

function makeFullStorage(fillItem = { name: 'stone', count: 64 }, overrides = {}) {
  const slots = new Map();
  for (let s = 9; s <= 44; s++) {
    if (Object.prototype.hasOwnProperty.call(overrides, s)) {
      if (overrides[s] !== null) slots.set(s, { ...overrides[s] });
    } else if (fillItem) {
      slots.set(s, { ...fillItem });
    }
  }
  return slots;
}

test('itemVariantKey distinguishes NBT, enchants, potions, durability and ignores empty NBT', () => {
  assert.equal(itemVariantKey(null), null);
  assert.equal(itemVariantKey({ name: 'cobblestone', count: 16 }), 'cobblestone');
  assert.equal(
    itemVariantKey({ name: 'cobblestone', count: 16, nbt: null }),
    itemVariantKey({ name: 'cobblestone', count: 5, nbt: { type: 'compound', value: {} } }),
  );

  const keyA = itemVariantKey({ name: 'potion', nbt: { Potion: 'minecraft:healing', Custom: 1 } });
  const keyB = itemVariantKey({ name: 'potion', nbt: { Custom: 1, Potion: 'minecraft:healing' } });
  const keyC = itemVariantKey({ name: 'potion', nbt: { Potion: 'minecraft:swiftness', Custom: 1 } });
  assert.equal(keyA, keyB);
  assert.notEqual(keyA, keyC);

  assert.notEqual(
    itemVariantKey({ name: 'iron_pickaxe', durability: 250 }),
    itemVariantKey({ name: 'iron_pickaxe', durability: 100 }),
  );
  assert.notEqual(
    itemVariantKey({ name: 'enchanted_book', enchants: [{ name: 'sharpness', lvl: 5 }] }),
    itemVariantKey({ name: 'enchanted_book', enchants: [{ name: 'efficiency', lvl: 5 }] }),
  );
  assert.notEqual(
    itemVariantKey({ name: 'iron_pickaxe', durabilityUsed: 12 }),
    itemVariantKey({ name: 'iron_pickaxe', durabilityUsed: 24 }),
  );
  assert.notEqual(
    itemVariantKey({ name: 'oak_planks', customName: 'Trim' }),
    itemVariantKey({ name: 'oak_planks' }),
  );
});

test('itemVariantKey matches between real prismarine-item instances and plain { name, count, nbt } objects', () => {
  const sword = new Item(mcData.itemsByName.diamond_sword.id, 1);
  sword.enchants = [{ name: 'sharpness', lvl: 5 }, { name: 'unbreaking', lvl: 3 }];
  sword.durabilityUsed = 25;
  sword.customName = '{"text":"Excalibur"}';

  const decodedSword = { name: sword.name, count: sword.count, nbt: sword.nbt };
  assert.equal(itemVariantKey(sword), itemVariantKey(decodedSword));

  const normSword = normalizeSlots([{ ...decodedSword, slot: 9 }], mcData).storage.get(9);
  const normReal = normalizeSlots([{ slot: 9, name: sword.name, count: sword.count, nbt: sword.nbt, enchants: sword.enchants, durabilityUsed: sword.durabilityUsed, customName: sword.customName }], mcData).storage.get(9);
  assert.equal(normReal.variantKey, itemVariantKey(sword));
  assert.equal(normSword.variantKey, itemVariantKey(sword));

  const book = new Item(mcData.itemsByName.enchanted_book.id, 1);
  book.enchants = [{ name: 'mending', lvl: 1 }];
  assert.equal(itemVariantKey(book), itemVariantKey({ name: book.name, count: book.count, nbt: book.nbt }));

  const plainCobble = new Item(mcData.itemsByName.cobblestone.id, 16);
  assert.equal(itemVariantKey(plainCobble), 'cobblestone');
  assert.equal(itemVariantKey(plainCobble), itemVariantKey({ name: 'cobblestone', count: 16, nbt: plainCobble.nbt }));
});

test('PlayerSlots, resolveMaxStackSize, and diffSlotSnapshots handle storage boundaries, stack limits, and damage deltas', () => {
  const ps = new PlayerSlots();
  ps.armorSlots.set(5, { name: 'iron_helmet', count: 1, nbt: null });
  ps.slots.set(45, { name: 'shield', count: 1, nbt: null });
  ps.slots.set(36, { name: 'oak_log', count: 10, nbt: null });
  ps.slots.set(9, { name: 'cobblestone', count: 32, nbt: null });

  const norm = normalizeSlots(ps, mcData);
  assert.equal(norm.storage.size, 2);
  assert.equal(norm.armor.size, 1);
  assert.equal(norm.offhand?.name, 'shield');
  assert.equal(resolveMaxStackSize('iron_pickaxe', mcData), 1);
  assert.equal(resolveMaxStackSize('potion', mcData), 1);
  assert.equal(resolveMaxStackSize('bucket', mcData), 16);
  assert.equal(resolveMaxStackSize('cobblestone', mcData), 64);

  const before = new Map([[36, { name: 'iron_pickaxe', count: 1, damage: null, nbt: null }]]);
  const after = new Map([[36, { name: 'iron_pickaxe', count: 1, damage: 1, nbt: { Damage: 1 } }]]);
  const diffs = diffSlotSnapshots(before, after);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].damageDelta, 1);
  assert.equal(diffs[0].countDelta, 0);
  assert.equal(diffs[0].transformed, false);
});

test('simulateCraft allows 0-empty-slot craft when ingredient consumption frees a slot', () => {
  const slots = makeFullStorage({ name: 'stone', count: 64 }, {
    9: { name: 'oak_log', count: 1 },
  });
  assert.equal(normalizeSlots(slots).storage.size, 36);

  const sim = simulateCraft(slots, {
    cost: { oak_log: 1 },
    item: 'oak_planks',
    yield: 4,
    count: 1,
  });
  assert.equal(sim.ok, true);
  assert.equal(sim.craftableCount, 1);
  assert.equal(sim.producedCount, 4);
  assert.equal(sim.emptyBefore, 0);
  assert.equal(sim.emptyAfter, 0);
  assert.equal(sim.afterSlots.storage.get(9)?.name, 'oak_planks');
  assert.equal(sim.afterSlots.storage.get(9)?.count, 4);
});

test('simulateCraft stops before batch 2 when 1 empty slot overflows on multi-batch or container returns', () => {
  // Case A: 1 empty slot, crafting non-stackable item (wooden_sword) for 2 batches overflows at batch 2.
  const slotsA = makeFullStorage({ name: 'stone', count: 64 }, {
    9: { name: 'oak_planks', count: 32 },
    10: { name: 'stick', count: 32 },
    44: null,
  });
  assert.equal(normalizeSlots(slotsA).storage.size, 35);

  const simA = simulateCraft(slotsA, {
    cost: { oak_planks: 2, stick: 1 },
    item: 'wooden_sword',
    yield: 1,
    count: 3,
  });
  assert.equal(simA.ok, false);
  assert.equal(simA.partial, true);
  assert.equal(simA.craftableCount, 1);
  assert.equal(simA.stoppedAtBatch, 2);
  assert.equal(simA.reason, 'inventory_full');
  assert.equal(simA.afterSlots.storage.get(9)?.count, 30);
  assert.equal(simA.afterSlots.storage.get(44)?.name, 'wooden_sword');

  // Case B: 1 empty slot with container returns (bucket maxStackSize 16).
  // Batch 1 outputs honey_block onto existing partial stack (1 -> 2) and fills slot 44 with 16 buckets;
  // Batch 2 overflows because slot 44 is full (16) and honey_bottle stack still has 4 left.
  const slotsB = makeFullStorage({ name: 'stone', count: 64 }, {
    9: { name: 'honey_bottle', count: 12 },
    10: { name: 'honey_block', count: 1 },
    11: { name: 'bucket', count: 16 },
    44: null,
  });
  const simB = simulateCraft(slotsB, {
    cost: { honey_bottle: 4 },
    item: 'honey_block',
    yield: 1,
    returns: { bucket: 16 },
    count: 2,
  });
  assert.equal(simB.ok, false);
  assert.equal(simB.partial, true);
  assert.equal(simB.craftableCount, 1);
  assert.equal(simB.stoppedAtBatch, 2);
  assert.equal(simB.reason, 'inventory_full');
  assert.equal(simB.afterSlots.storage.get(10)?.count, 2);
  assert.equal(simB.afterSlots.storage.get(44)?.name, 'bucket');
  assert.equal(simB.afterSlots.storage.get(44)?.count, 16);
});

function createCorridorTerrain(overrides = {}, floorY = 63) {
  const voxels = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    voxels.set(k, typeof v === 'string' ? { name: v } : v);
  }
  const source = {
    blockAt(pos) {
      const k = key({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) });
      if (voxels.has(k)) return voxels.get(k);
      return Math.floor(pos.y) <= floorY ? { name: 'stone' } : { name: 'air' };
    },
    rawBlock(pos) {
      return this.blockAt(pos);
    },
  };
  return new TerrainView(source);
}

test('M1-A: planDiscardCorridor ranks rear/lateral above avoidHeading, aims level/upward without ceiling deflection, and enforces ±1.3m pickup clearance', () => {
  // 1. Crossroad open in all 4 directions, working east (+x): throw direction must be west (-x), never east (+x)
  const openTerrain = createCorridorTerrain();
  const pos = { x: 0.5, y: 64, z: 0.5 };
  const rearPlan = planDiscardCorridor(openTerrain, pos, { avoidHeading: { x: 1, z: 0 } });
  assert.ok(rearPlan);
  assert.deepEqual(rearPlan.throwDir, { dx: -1, dz: 0 });
  assert.equal(rearPlan.throwAim.y, 64 + 1.62, '2-block clear throwAim must be level eyeY, never downward');

  // 2. Through planRoomClear with workHeading: rear blocked -> picks lateral over forward
  const rearBlocked = createCorridorTerrain({
    '-1,64,0': 'stone',
    '-1,65,0': 'stone',
  });
  const slots = makeFullStorage({ name: 'cobblestone', count: 64 });
  const lateralClear = planRoomClear({
    ledger: slots,
    terrain: rearBlocked,
    pos,
    workHeading: { x: 1, z: 0 },
    requireStepAway: true,
  });
  assert.equal(lateralClear.ok, true);
  assert.equal(lateralClear.throwDir.dx, 0, 'should pick lateral direction when rear is blocked');
  assert.notEqual(lateralClear.throwDir.dz, 0);

  // 3. 1-block clear with open sky -> slight upward aim (eyeY + 0.35); 1-block clear with low 2-block ceiling -> level eyeY
  const blockedExcept1EastSky = {};
  for (const [dx, dz] of [[-1, 0], [0, 1], [0, -1]]) {
    blockedExcept1EastSky[`${dx},64,${dz}`] = 'stone';
    blockedExcept1EastSky[`${dx},65,${dz}`] = 'stone';
  }
  blockedExcept1EastSky['2,64,0'] = 'stone';
  blockedExcept1EastSky['2,65,0'] = 'stone';
  const openSky1 = createCorridorTerrain(blockedExcept1EastSky);
  const skyCorridor = planDiscardCorridor(openSky1, pos);
  assert.ok(skyCorridor);
  assert.equal(skyCorridor.throwAim.y, 64 + 1.62 + 0.35);

  const lowCeiling1 = createCorridorTerrain({
    ...blockedExcept1EastSky,
    '0,66,0': 'stone',
    '1,66,0': 'stone',
  });
  const ceilCorridor = planDiscardCorridor(lowCeiling1, pos);
  assert.ok(ceilCorridor);
  assert.equal(ceilCorridor.throwAim.y, 64 + 1.62);

  // 4. 1-block perpendicular alcove (d=1 sideways) is inside ±1.3m pickup box -> rejected (stepAwayPos null -> no_step_away_exit)
  const enclosed = {};
  for (let x = -4; x <= 4; x++) {
    for (let z = -4; z <= 4; z++) {
      for (let y = 64; y <= 67; y++) enclosed[`${x},${y},${z}`] = 'stone';
    }
  }
  for (const [x, z] of [[0, 0], [1, 0], [0, 1]]) {
    enclosed[`${x},64,${z}`] = 'air';
    enclosed[`${x},65,${z}`] = 'air';
  }
  const oneWidePerp = createCorridorTerrain(enclosed);
  const alcoveCorridor = planDiscardCorridor(oneWidePerp, pos);
  assert.ok(alcoveCorridor);
  assert.equal(alcoveCorridor.stepAwayPos, null, '1-block perpendicular step is within ±1.3m pickup zone and must not qualify');
  const refused = planRoomClear({
    ledger: slots,
    terrain: oneWidePerp,
    pos,
    requireStepAway: true,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'no_step_away_exit');

  // 5. planRoomClear merges keepItems and honors avoidHeading to avoid dropping protected blocks
  const mixedSlots = makeFullStorage({ name: 'dirt', count: 32 }, {
    9: { name: 'cobblestone', count: 64 },
    10: { name: 'dirt', count: 32 },
  });
  const keepPlan = planRoomClear({
    ledger: mixedSlots,
    terrain: openTerrain,
    pos,
    keepItems: ['cobblestone'],
    avoidHeading: { x: 1, z: 0 },
  });
  assert.equal(keepPlan.ok, true);
  assert.equal(keepPlan.item, 'dirt');
  assert.deepEqual(keepPlan.throwDir, { dx: -1, dz: 0 });
});

test('W2A-3: planMinimalMoveClicks and planMinimalDropClicks achieve exact counts in <=10 clicks across 1..64', () => {
  function simClicks(srcStart, dstStart, maxStack, steps, isDrop = false) {
    let src = srcStart;
    let dst = dstStart;
    let dropped = 0;
    let cursor = 0;
    for (const step of steps) {
      if (step.slot === -999 && isDrop) {
        if (step.mode === 0 && cursor > 0) {
          if (step.button === 0) { dropped += cursor; cursor = 0; }
          else if (step.button === 1) { dropped += 1; cursor -= 1; }
        }
        continue;
      }
      if (step.mode === 4) {
        if (src > 0) {
          if (step.button === 0) { dropped += 1; src -= 1; }
          else if (step.button === 1) { dropped += src; src = 0; }
        }
        continue;
      }
      const isSource = step.target === 'source';
      let cur = isSource ? src : dst;
      if (step.mode === 0 && step.button === 0) {
        if (cursor === 0) { cursor = cur; cur = 0; }
        else if (cur === 0) { cur = cursor; cursor = 0; }
        else { const add = Math.min(cursor, maxStack - cur); cur += add; cursor -= add; }
      } else if (step.mode === 0 && step.button === 1) {
        if (cursor === 0 && cur > 0) {
          const take = Math.ceil(cur / 2);
          cursor = take;
          cur -= take;
        } else if (cursor > 0 && cur < maxStack) {
          cursor -= 1;
          cur += 1;
        }
      }
      if (isSource) src = cur;
      else dst = cur;
    }
    return { src, dst, dropped, cursor };
  }

  for (let move = 1; move <= 64; move++) {
    const plan = planMinimalMoveClicks(64, 0, move, 64);
    assert.ok(plan.length <= 10, `move=${move} took ${plan.length} clicks`);
    const out = simClicks(64, 0, 64, plan, false);
    assert.equal(out.cursor, 0, `cursor leftover move=${move}`);
    assert.equal(out.dst, move, `dst mismatch move=${move}`);
    assert.equal(out.src, 64 - move, `src mismatch move=${move}`);
  }
  for (let drop = 1; drop <= 64; drop++) {
    const plan = planMinimalDropClicks(64, drop);
    assert.ok(plan.length <= 17, `drop=${drop} took ${plan.length} clicks`);
    if ([1, 2, 31, 32, 48, 63, 64].includes(drop)) {
      assert.ok(plan.length <= 4, `drop=${drop} expected <=4 clicks, got ${plan.length}`);
    }
    const out = simClicks(64, 0, 64, plan, true);
    assert.equal(out.cursor, 0, `cursor leftover drop=${drop}`);
    assert.equal(out.dropped, drop, `dropped mismatch drop=${drop}`);
    assert.equal(out.src, 64 - drop, `src mismatch drop=${drop}`);
  }
});

test('W2A-3: executeWindow 3-state move failures and executeDrop raw minimal clicks + selfClearingThrow', async () => {
  const { executeWindow } = await import('../../dist/body/v5/window-executor.js');
  const { executeDrop } = await import('../../dist/body/v5/control-executor.js');
  const { EventEmitter } = await import('node:events');

  const slots = new Map([[9, { name: 'cobblestone', count: 64 }]]);
  const makeWinDriver = (moveErr) => {
    const win = { id: 0, slots: [], selectedItem: null };
    const session = { bot: { currentWindow: null, inventory: win, clickWindow: () => {} }, slotReceipt: 1, ended: false };
    const scope = {
      initialized: () => true,
      valid: () => true,
      sent: true,
      cursor: () => null,
      slot: (i) => slots.get(i) ?? null,
    };
    return {
      epoch: 1,
      session,
      data: mcData,
      ledger: { current: null, slots, craftingSlots: new Map(), armorSlots: new Map(), windowGeneration: 1, item: (s) => slots.get(s) ?? null },
      operation: (_ctx, fn) => fn({ bot: session.bot, guard: () => {}, signal: new AbortController().signal, epoch: 1 }),
      inventoryWindow: () => scope,
      inventoryEvidence: async (_scope, pred) => pred(),
      inventoryReady: async () => true,
      inventoryScope: () => scope,
      moveInventoryStack: async () => { throw moveErr; },
    };
  };

  const errEmpty = Object.assign(new Error('timeout'), { details: { cursorKnownEmpty: true, reason: 'window_move_unconfirmed' } });
  const rEmpty = await executeWindow(makeWinDriver(errEmpty), { action: 'move', from: 9, to: 10, count: 16 });
  assert.equal(rEmpty.status, 'unconfirmed');
  assert.equal(rEmpty.cursorUnknown, false);

  const errUnknown = new Error('lost click');
  const rUnknown = await executeWindow(makeWinDriver(errUnknown), { action: 'move', from: 9, to: 10, count: 16 });
  assert.equal(rUnknown.status, 'unconfirmed');
  assert.equal(rUnknown.cursorUnknown, true);

  // executeDrop with _dispatchRawWindowClick minimal clicks (drop 31 from 64 -> 3 clicks) & selfClearingThrow
  const blocks = {};
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (let y = 64; y <= 66; y++) blocks[`${x},${y},${z}`] = 'stone';
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [3, 0]]) { blocks[`${x},64,${z}`] = 'air'; blocks[`${x},65,${z}`] = 'air'; }
  const tunnelTerrain = new TerrainView({
    blockAt: (p) => {
      const k = key({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
      return Object.hasOwn(blocks, k) ? { name: blocks[k] } : (Math.floor(p.y) <= 63 ? { name: 'stone' } : { name: 'air' });
    },
  });
  const dropSlots = new Map([[9, { name: 'cobblestone', count: 64 }]]);
  const rawClicks = [];
  let totalCobble = 64;
  const dropScope = { valid: () => true, cursor: () => null, slot: (i) => dropSlots.get(i) ?? null };
  const dropDriver = Object.assign(new EventEmitter(), {
    epoch: 1,
    data: mcData,
    session: {
      ended: false,
      slotReceipt: 1,
      excludedDropIds: new Set(),
      bot: {
        entity: { position: { x: 0.5, y: 64, z: 0.5 } },
        entities: {},
        inventory: {},
        clickWindow: () => {},
        game: { dimension: 'overworld' },
        lookAt: async () => {},
      },
    },
    ledger: { slots: dropSlots, item: (i) => dropSlots.get(i) ?? null },
    terrain: () => tunnelTerrain,
    authoritativeCount: () => totalCobble,
    inventoryWindow: () => dropScope,
    inventoryReady: async () => true,
    inventoryScope: () => dropScope,
    inventoryWaitMs: (_op, ms) => ms,
    aimOnWire: async () => {},
    _dispatchRawWindowClick: async (_scope, slotIdx, btn, mode) => {
      rawClicks.push({ slotIdx, btn, mode });
      if (rawClicks.length === 3) {
        dropSlots.set(9, { name: 'cobblestone', count: 33 });
        totalCobble = 33;
        dropDriver.session.slotReceipt++;
        setTimeout(() => dropDriver.emit('drop', {
          epoch: 1, type: 'spawn',
          drop: { id: 999, item: 'cobblestone', count: 31, pos: { x: 3.0, y: 64, z: 0.5 } },
        }), 5);
      }
    },
    inventoryEvidence: async (_scope, pred) => pred(),
    waitForCondition: async (_op, pred, timeoutMs) => {
      const end = Date.now() + timeoutMs;
      while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
      return pred();
    },
    operation: (_ctx, fn) => fn({ bot: dropDriver.session.bot, guard: () => {}, signal: new AbortController().signal, epoch: 1 }),
  });
  const dropRes = await executeDrop(dropDriver, { item: 'cobblestone', count: 31, selfClearingThrow: true });
  assert.equal(dropRes.status, 'ok');
  assert.equal(dropRes.selfClearingThrow, true);
  assert.equal(rawClicks.length, 3);
});

test('W2A-3: canInventoryFitItem, 8-dir & depth-3 BFS discard corridor, selfClearingThrow, and ContainerMemory', () => {
  const full = makeFullStorage({ name: 'stone', count: 64 });
  assert.equal(canInventoryFitItem(full, { name: 'dirt', count: 1 }, mcData), false);
  const withPartial = makeFullStorage({ name: 'stone', count: 64 }, { 12: { name: 'cobblestone', count: 50 } });
  assert.equal(canInventoryFitItem(withPartial, { name: 'cobblestone', count: 10 }, mcData), true);
  assert.equal(canInventoryFitItem(withPartial, { name: 'cobblestone', count: 15 }, mcData), false);
  assert.equal(canInventoryFitItem(withPartial, { name: 'stone_pickaxe', count: 1 }, mcData), false);

  // Diagonal corridor + corner checks + selfClearingThrow on 3-block straight tunnel
  const blocks = {};
  for (let x = -5; x <= 5; x++) {
    for (let z = -5; z <= 5; z++) {
      for (let y = 64; y <= 66; y++) blocks[`${x},${y},${z}`] = 'stone';
    }
  }
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [3, 0]]) {
    blocks[`${x},64,${z}`] = 'air';
    blocks[`${x},65,${z}`] = 'air';
  }
  const longTunnel = new TerrainView({
    blockAt: (p) => {
      const k = key({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
      if (Object.hasOwn(blocks, k)) return { name: blocks[k] };
      return Math.floor(p.y) <= 63 ? { name: 'stone' } : { name: 'air' };
    },
  });
  const tunnelPlan = planDiscardCorridor(longTunnel, { x: 0.5, y: 64, z: 0.5 });
  assert.equal(tunnelPlan.selfClearingThrow, true);
  const tunnelClear = planRoomClear({
    ledger: makeFullStorage({ name: 'cobblestone', count: 64 }),
    terrain: longTunnel,
    pos: { x: 0.5, y: 64, z: 0.5 },
    requireStepAway: true,
  });
  assert.equal(tunnelClear.ok, true);
  assert.equal(tunnelClear.selfClearingThrow, true);

  // ContainerMemory LRU + canonical double-chest + epoch/chunk invalidation
  const mem = new ContainerMemory({ maxEntries: 64 });
  mem.recordSnapshot({
    epoch: 1,
    dimension: 'overworld',
    pos: { x: 10, y: 64, z: 10 },
    partnerPos: { x: 11, y: 64, z: 10 },
    title: 'Large Chest',
    slots: [{ slot: 0, name: 'iron_ingot', count: 16 }],
  });
  assert.equal(mem.get({ epoch: 1, dimension: 'overworld', pos: { x: 11, y: 64, z: 10 } })?.slots[0].count, 16);
  assert.equal(mem.get({ epoch: 2, dimension: 'overworld', pos: { x: 10, y: 64, z: 10 } }), null);
  mem.markStaleByChunk(Math.floor(10 / 16), Math.floor(10 / 16), 1, 'overworld');
  assert.equal(mem.get({ epoch: 1, dimension: 'overworld', pos: { x: 10, y: 64, z: 10 } })?.stale, true);
  for (let i = 0; i < 70; i++) {
    mem.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: i * 3, y: 64, z: 0 }, title: 'Chest', slots: [] });
  }
  assert.equal(mem.size, 64);
});

test('W2-X RED/GREEN: PlayerSlots slotRevision & heldToolSnapshot block stale pre-break metadata after 1-durability break', async () => {
  const playerSlotsMod = await import('../../dist/body/inventory/player-slots.js');
  assert.equal(typeof playerSlotsMod.heldToolSnapshot, 'function');
  assert.equal(typeof playerSlotsMod.isCompatibleHeldTool, 'function');

  const ps = new PlayerSlots();
  const bot = {
    quickBarSlot: 0,
    heldItem: { name: 'iron_pickaxe', type: 20, count: 1, slot: 36, enchants: [{ name: 'efficiency', lvl: 2 }] },
    inventory: { slots: Array(46).fill(null) },
    registry: {
      items: {
        20: { name: 'iron_pickaxe' },
        21: { name: 'diamond_pickaxe' },
      },
    },
  };
  bot.inventory.slots[36] = bot.heldItem;

  ps.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 20, itemCount: 1, nbtData: { Damage: 249 } } }, false);
  const beforeSnap = playerSlotsMod.heldToolSnapshot(bot, ps);
  assert.equal(beforeSnap.present, true);
  assert.equal(beforeSnap.name, 'iron_pickaxe');
  assert.equal(beforeSnap.damage, 249);
  assert.equal(beforeSnap.slot, 36);
  assert.ok(beforeSnap.slotRev >= 1);

  // Server breaks the 1-durability pickaxe via set_slot, while bot.heldItem still lags with stale metadata!
  ps.apply(bot, { windowId: 0, slot: 36, item: { present: false } }, false);
  const afterSnap = playerSlotsMod.heldToolSnapshot(bot, ps);
  assert.equal(afterSnap.present, false);
  assert.equal(afterSnap.name, null);
  assert.equal(afterSnap.staleBotMismatch, true);
  assert.ok(afterSnap.slotRev > beforeSnap.slotRev);
  assert.equal(playerSlotsMod.isCompatibleHeldTool(beforeSnap, afterSnap), false);
});

test('W2-X RED/GREEN: PickupController & projectDropTarget separate reached/collected/obtained, handle merge/reuse/nudge, and never blind-sleep', async () => {
  const { EventEmitter } = await import('node:events');
  const { createPickupController, projectDropTarget } = await import('../../dist/body/inventory/pickup.js');
  const { TerrainView } = await import('../../dist/body/navigation/terrain.js');

  // 1. projectDropTarget projects falling drop onto loaded floor (<=3m) and leaves grounded drop unchanged.
  const terrain = createCorridorTerrain({}, 63);
  assert.deepEqual(projectDropTarget({ isValid: true, onGround: false, position: { x: 1.5, y: 66.2, z: 0.5 }, velocity: { y: -0.2 } }, terrain), { x: 1.5, y: 64, z: 0.5 });
  assert.deepEqual(projectDropTarget({ isValid: true, onGround: true, position: { x: 1.5, y: 64, z: 0.5 }, velocity: { y: 0 } }, terrain), { x: 1.5, y: 64, z: 0.5 });

  const makePickupRig = () => {
    const ledger = new PlayerSlots();
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 },
      entities: {},
      game: { dimension: 'overworld' },
      registry: {
        items: { 1: { name: 'stone' }, 4: { name: 'cobblestone' }, 5: { name: 'oak_log' } },
        supportFeature: () => 8,
      },
    });
    let epoch = 1;
    let navCalls = [];
    let navImpl = async () => ({ reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } });
    const emitter = new EventEmitter();
    const ctrl = createPickupController({
      getBot: () => bot,
      getLedger: () => ledger,
      getData: () => mcData,
      getTerrain: () => terrain,
      getEpoch: () => epoch,
      getDimension: () => bot.game.dimension,
      eventEmitter: emitter,
      runNavigation: async (goal, spec, op) => {
        navCalls.push({ goal, spec });
        return navImpl(goal, spec, op);
      },
      pickupDelayMs: 30,
      nudgeAfterMs: 40,
    });
    const setSlot = (slotIdx, itemName, count) => {
      const itemId = itemName === 'stone' ? 1 : itemName === 'cobblestone' ? 4 : 5;
      ledger.apply(bot, { windowId: 0, slot: slotIdx, item: itemName ? { present: true, itemId, itemCount: count } : { present: false } }, false);
      emitter.emit('serverInventory', { epoch, seq: ledger.seq, dimension: bot.game.dimension });
    };
    return {
      bot,
      ledger,
      ctrl,
      navCalls,
      setNavImpl: (fn) => { navImpl = fn; },
      setEpoch: (e) => { epoch = e; emitter.emit('epoch', e); },
      setSlot,
    };
  };

  // 2. Missing or blocked target returns immediately without blind 250ms sleep.
  {
    const { ctrl } = makePickupRig();
    const t0 = performance.now();
    const missing = await ctrl.pickup({ entityId: 999 }, { signal: new AbortController().signal, guard: () => {} });
    const elapsed = performance.now() - t0;
    assert.equal(missing.status, 'blocked');
    assert.equal(missing.reason, 'target_missing');
    assert.equal(missing.reached, false);
    assert.equal(missing.collected, false);
    assert.equal(missing.obtained, 0);
    assert.ok(elapsed < 80, `missing target must not sleep 250ms, took ${elapsed.toFixed(1)}ms`);
  }

  // 3. Reached pickup box does NOT imply collected or obtained; self collect without inventory credit stays unconfirmed!
  {
    const { bot, ctrl } = makePickupRig();
    bot.entities[50] = { id: 50, uuid: 'u50', name: 'item', metadata: { 8: 1 }, position: { x: 0.7, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'oak_log', count: 1 }) };
    const reachedOnly = await ctrl.pickup({ entityId: 50, maxInBoxWaitMs: 50 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(reachedOnly.reached, true);
    assert.equal(reachedOnly.collected, false);
    assert.equal(reachedOnly.obtained, 0);
    assert.equal(reachedOnly.status, 'blocked');

    bot._client.emit('collect', { collectedEntityId: 50, collectorEntityId: 1, pickupItemCount: 1 });
    delete bot.entities[50];
    // Re-spawn 50 with different UUID? No, first test self collect with 0 obtained:
    bot.entities[51] = { id: 51, uuid: 'u51', name: 'item', metadata: { 8: 1 }, position: { x: 0.7, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'oak_log', count: 1 }) };
    setTimeout(() => {
      bot._client.emit('collect', { collectedEntityId: 51, collectorEntityId: 1, pickupItemCount: 1 });
      delete bot.entities[51];
    }, 5);
    const collectNoCredit = await ctrl.pickup({ entityId: 51, collectInventoryGraceMs: 30 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(collectNoCredit.reached, true);
    assert.equal(collectNoCredit.collected, true);
    assert.equal(collectNoCredit.obtained, 0);
    assert.equal(collectNoCredit.status, 'unconfirmed');
  }

  // 4. Merged/vanished entity + authoritative matching inventory gain -> status: 'ok' with obtained > 0 (NOT drop_vanished)!
  {
    const { bot, ctrl, setNavImpl, setSlot } = makePickupRig();
    setSlot(36, 'oak_log', 1);
    bot.entities[60] = { id: 60, uuid: 'u60', name: 'item', metadata: { 8: 1 }, position: { x: 2.0, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'oak_log', count: 2 }) };
    setNavImpl(async () => {
      bot.entity.position = { x: 2.0, y: 64, z: 0.5 };
      return { reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } };
    });
    setTimeout(() => {
      // Simulates drop merging on ground + player gaining the 2 logs without a collect packet for id 60.
      delete bot.entities[60];
      setSlot(36, 'oak_log', 3);
    }, 10);
    const mergedRes = await ctrl.pickup({ entityId: 60, collectInventoryGraceMs: 40 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(mergedRes.status, 'ok');
    assert.equal(mergedRes.obtained, 2);
    assert.equal(mergedRes.collected, false);
  }

  // 5. Collected by another entity with 0 gain -> collected_by_other and obtained: 0; entity ID reuse ignored!
  {
    const { bot, ctrl } = makePickupRig();
    bot.entities[70] = { id: 70, uuid: 'u70-old', name: 'item', metadata: { 8: 1 }, position: { x: 0.8, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
    setTimeout(() => {
      bot._client.emit('collect', { collectedEntityId: 70, collectorEntityId: 99, pickupItemCount: 1 });
      bot._client.emit('entity_destroy', { entityIds: [70] });
      delete bot.entities[70];
      // Reused entity ID 70 with different UUID and self-collect must NOT taint first run!
      bot.entities[70] = { id: 70, uuid: 'u70-new', name: 'item', metadata: { 8: 1 }, position: { x: 0.8, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
      bot.emit('entitySpawn', bot.entities[70]);
      bot._client.emit('collect', { collectedEntityId: 70, collectorEntityId: 1, pickupItemCount: 1 });
    }, 10);
    const otherRes = await ctrl.pickup({ entityId: 70 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(otherRes.status, 'blocked');
    assert.equal(otherRes.collectedByOther, true);
    assert.equal(otherRes.collected, false);
    assert.equal(otherRes.obtained, 0);
    assert.equal(otherRes.reason, 'collected_by_other');
  }

  // 6. Edge nudge triggers Goals.within(0.3) when sitting on pickup box edge (>0.35m) without converging; sweep collects all drops once.
  {
    const { bot, ctrl, navCalls, setNavImpl, setSlot } = makePickupRig();
    bot.entities[80] = { id: 80, uuid: 'u80', name: 'item', metadata: { 8: 1 }, position: { x: 1.6, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 3 }) };
    let nudged = false;
    setNavImpl(async (goal) => {
      if (goal.kind === 'point' && goal.radius === 0.3) {
        nudged = true;
        bot.entity.position = { x: 1.5, y: 64, z: 0.5 };
        bot._client.emit('collect', { collectedEntityId: 80, collectorEntityId: 1, pickupItemCount: 3 });
        delete bot.entities[80];
        setSlot(36, 'cobblestone', 3);
      }
      return { reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } };
    });
    const sweepRes = await ctrl.pickup({ origin: { x: 1, y: 64, z: 0 }, radius: 4.5, items: new Set(['cobblestone']), timeoutMs: 400 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(nudged, true);
    assert.equal(sweepRes.status, 'ok');
    assert.equal(sweepRes.obtained, 3);
    assert.deepEqual(sweepRes.remaining, []);
    assert.ok(navCalls.some((c) => c.goal.kind === 'point' && c.goal.radius === 0.3));
  }

  // 7. Slot rearrangement (slot 36 -> slot 9) & duplicate serverInventory events count net obtained strictly once!
  {
    const { bot, ledger, ctrl, setSlot } = makePickupRig();
    setSlot(36, 'cobblestone', 2);
    bot.entities[85] = { id: 85, uuid: 'u85', name: 'item', metadata: { 8: 1 }, position: { x: 1.5, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
    setTimeout(() => {
      // Move existing 2 from slot 36 -> slot 9 (net 0) and gain 1 in slot 36 -> total 3 (net +1).
      setSlot(36, null, 0);
      setSlot(9, 'cobblestone', 2);
      setSlot(36, 'cobblestone', 1);
      bot._client.emit('collect', { collectedEntityId: 85, collectorEntityId: 1, pickupItemCount: 1 });
      delete bot.entities[85];
    }, 10);
    const dedupRes = await ctrl.pickup({ entityId: 85 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(dedupRes.status, 'ok');
    assert.equal(dedupRes.collected, true);
    assert.equal(dedupRes.obtained, 1);
    assert.equal(ledger.count('cobblestone'), 3);
  }

  // 8. Single-entity pickup uses remaining timeout > 1200ms and continues across search_budget legs with >0.5m progress.
  {
    const { EventEmitter } = await import('node:events');
    const { createPickupController } = await import('../../dist/body/inventory/pickup.js');
    const { TerrainView } = await import('../../dist/body/navigation/terrain.js');
    const terrain = createCorridorTerrain({}, 63);
    const ledger = new PlayerSlots();
    const emitter = new EventEmitter();
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 },
      entities: {
        90: { id: 90, uuid: 'u90', name: 'item', metadata: { 8: 1 }, position: { x: 8.5, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) },
      },
      game: { dimension: 'overworld' },
      registry: { items: { 4: { name: 'cobblestone' } }, supportFeature: () => 8 },
    });
    const opTimeouts = [];
    let leg = 0;
    const ctrl = createPickupController({
      getBot: () => bot,
      getLedger: () => ledger,
      getData: () => mcData,
      getTerrain: () => terrain,
      getEpoch: () => 1,
      getDimension: () => 'overworld',
      eventEmitter: emitter,
      runNavigation: async (_goal, _spec, navOp) => {
        opTimeouts.push(navOp.timeoutMs);
        leg++;
        if (leg === 1) {
          bot.entity.position = { x: 4.5, y: 64, z: 0.5 };
          return { reached: false, reason: 'search_budget', pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } };
        }
        bot.entity.position = { x: 8.5, y: 64, z: 0.5 };
        bot._client.emit('collect', { collectedEntityId: 90, collectorEntityId: 1, pickupItemCount: 1 });
        delete bot.entities[90];
        ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 1 } }, false);
        emitter.emit('serverInventory', { epoch: 1, seq: ledger.seq, dimension: 'overworld' });
        return { reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } };
      },
    });
    const multiLegRes = await ctrl.pickup({ entityId: 90, timeoutMs: 6000 }, { signal: new AbortController().signal, guard: () => {} });
    assert.equal(multiLegRes.status, 'ok');
    assert.equal(multiLegRes.obtained, 1);
    assert.equal(leg, 2, 'Must continue to second leg instead of blacklisting after forward progress');
    assert.ok(opTimeouts[0] > 1200, `Expected step timeout > 1200ms for single-entity pickup, got ${opTimeouts[0]}`);
  }
});

