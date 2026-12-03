import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import {
  EFFECT_CERTAINTY as FX,
  validateCapabilityArgs,
} from '../../dist/contracts/index.js';
import {
  buildEnchantSignature,
  enchantScore,
  isHighValueEnchanted,
  makeItemRef,
  selectBestItemByRef,
  verifyItemRef,
} from '../../dist/body/inventory/item-ref.js';
import { executeWindow, inspectWindow } from '../../dist/body/v5/window-executor.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { runInNewContext } from 'node:vm';
import { buildFullCombatKit } from '../../dist/body/combat/defense-adapter.js';
import { runCombatEncounter } from '../../dist/body/combat/encounter.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';

const mcData = minecraftData('1.20.1');

test('itemRef distinguishes identical tools by enchant/durability and invalidates on epoch/rev/window drift', () => {
  const silkPick = {
    name: 'diamond_pickaxe',
    count: 1,
    slot: 36,
    damage: 10,
    enchants: [{ name: 'silk_touch', lvl: 1 }, { name: 'efficiency', lvl: 4 }],
  };
  const fortunePick = {
    name: 'diamond_pickaxe',
    count: 1,
    slot: 37,
    damage: 10,
    enchants: [{ name: 'fortune', lvl: 3 }, { name: 'efficiency', lvl: 4 }],
  };
  const wornSilkPick = { ...silkPick, damage: 25 };

  const refSilk = makeItemRef(silkPick, { epoch: 2, containerRev: 7, windowId: 0, slot: 36, registryData: mcData });
  const refFortune = makeItemRef(fortunePick, { epoch: 2, containerRev: 7, windowId: 0, slot: 37, registryData: mcData });

  assert.equal(refSilk.enchantSig, 'efficiency:4,silk_touch:1');
  assert.equal(refFortune.enchantSig, 'efficiency:4,fortune:3');
  assert.notEqual(refSilk.nbtHash, refFortune.nbtHash);
  assert.equal(refSilk.durability, 10);

  assert.equal(verifyItemRef(refSilk, silkPick, { epoch: 2, containerRev: 7, windowId: 0, slot: 36, registryData: mcData }).ok, true);
  assert.equal(verifyItemRef(refSilk, silkPick, { epoch: 3, containerRev: 7, windowId: 0, slot: 36 }).reason, 'item_ref_epoch_stale');
  assert.equal(verifyItemRef(refSilk, silkPick, { epoch: 2, containerRev: 8, windowId: 0, slot: 36 }).reason, 'item_ref_rev_stale');
  assert.equal(verifyItemRef(refSilk, silkPick, { epoch: 2, containerRev: 7, windowId: 1, slot: 36 }).reason, 'item_ref_window_stale');
  assert.equal(verifyItemRef(refSilk, null, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }).reason, 'item_ref_slot_empty');
  assert.equal(verifyItemRef(refSilk, fortunePick, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }).reason, 'item_ref_mismatch');
  assert.equal(verifyItemRef(refSilk, wornSilkPick, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }).reason, 'item_ref_mismatch');

  const bestEnch = selectBestItemByRef([
    { slot: 36, item: silkPick },
    { slot: 37, item: fortunePick },
  ], { preferredEnchants: { fortune: 40 }, epoch: 2, containerRev: 7 });
  assert.equal(bestEnch.slot, 37);
  assert.equal(isHighValueEnchanted(silkPick), true);
  assert.equal(buildEnchantSignature({ name: 'stick', count: 4 }), '');
  assert.ok(enchantScore(fortunePick) > 0);
});

test('B2 contracts validate itemRef, inspect_slots, slot_options, place_recipe, and atomic prep', () => {
  const sampleRef = { epoch: 1, containerRev: 3, windowId: 0, slot: 36, itemId: 'diamond_sword', durability: 0, enchantSig: 'sharpness:5', nbtHash: 'abcdef012345' };
  const eq = validateCapabilityArgs('mc.equip', { itemRef: sampleRef, destination: 'hand' });
  assert.equal(eq.itemRef.itemId, 'diamond_sword');

  const ins = validateCapabilityArgs('mc.window', { action: 'inspect_slots' });
  assert.equal(ins.action, 'inspect_slots');

  const opts = validateCapabilityArgs('mc.window', { action: 'slot_options', slot: 1, item: 'coal' });
  assert.equal(opts.slot, 1);

  const pr = validateCapabilityArgs('mc.window', { action: 'place_recipe', item: 'stick', count: 1, recipe: ['oak_planks', null, 'oak_planks', null] });
  assert.equal(pr.recipe.length, 4);

  const useArgs = validateCapabilityArgs('mc.use', {
    via: 'held',
    itemRef: sampleRef,
    prep: [{ op: 'equip', itemRef: sampleRef }, { op: 'aim', point: { x: 1, y: 65, z: 2 } }],
  });
  assert.equal(useArgs.prep.length, 2);

  const atkArgs = validateCapabilityArgs('mc.attack', {
    target: 'zombie',
    itemRef: sampleRef,
    prep: [{ op: 'offhand', item: 'shield' }, { op: 'shield', active: true }],
  });
  assert.equal(atkArgs.prep[0].destination, 'off-hand');
});

function makeWindowDriver({ windowType = null, windowSlots = 46, invStart = 9, playerItems = new Map(), containerItems = new Map() } = {}) {
  const slotsMap = new Map(playerItems);
  const craftingMap = new Map();
  const isPlayer = !windowType;
  const currentWindow = isPlayer
    ? null
    : {
        id: 5,
        type: windowType,
        title: windowType,
        inventoryStart: invStart,
        slots: Array.from({ length: windowSlots }, (_, i) => {
          if (i < invStart) return containerItems.get(i) ?? null;
          const pSlot = 9 + (i - invStart);
          return slotsMap.get(pSlot) ?? null;
        }),
        selectedItem: null,
      };
  const invArray = Array.from({ length: 46 }, (_, i) => {
    if (i <= 4) return craftingMap.get(i) ?? null;
    return slotsMap.get(i) ?? null;
  });
  let slotReceipt = 0;
  const driver = {
    epoch: 4,
    data: mcData,
    session: {
      bot: {
        currentWindow,
        inventory: { slots: invArray, selectedItem: null },
        clickWindow: (slot, button, mode) => {
          driver.clicks.push({ slot, button, mode });
          // Simulate taking crafted output from slot 0 when place_recipe quick-moves slot 0
          if (slot === 0 && mode === 1 && craftingMap.get(0)) {
            const out = craftingMap.get(0);
            craftingMap.delete(0);
            invArray[0] = null;
            // Consume 1 from each occupied grid slot 1..4
            for (let g = 1; g <= 4; g++) {
              const cell = craftingMap.get(g);
              if (cell) {
                if (cell.count <= 1) { craftingMap.delete(g); invArray[g] = null; }
                else { cell.count -= 1; }
              }
            }
            // Add crafted output to first free/matching player storage slot
            let placed = false;
            for (let s = 9; s <= 44; s++) {
              const cur = slotsMap.get(s);
              if (cur && cur.name === out.name) { cur.count += out.count; placed = true; break; }
            }
            if (!placed) {
              for (let s = 9; s <= 44; s++) {
                if (!slotsMap.get(s)) {
                  const stack = { name: out.name, count: out.count, slot: s };
                  slotsMap.set(s, stack);
                  invArray[s] = stack;
                  break;
                }
              }
            }
            driver.ledger.seq++;
            slotReceipt++;
            driver.session.slotReceipt = slotReceipt;
          }
          return true;
        },
      },
      playerCursor: null,
      slotReceipt: 0,
      ended: false,
    },
    clicks: [],
    ledger: {
      seq: 12,
      windowGeneration: 1,
      inventoryStateStale: false,
      slots: slotsMap,
      craftingSlots: craftingMap,
      armorSlots: new Map(),
      current: isPlayer ? null : {
        properties: new Map(),
        containerSlots: Array.from({ length: invStart }, (_, i) => containerItems.get(i) ?? null),
        cursor: null,
      },
      item(s) {
        return s <= 4 ? (craftingMap.get(s) ?? null) : (slotsMap.get(s) ?? null);
      },
    },
    operation(ctx, fn) {
      return fn({
        bot: driver.session.bot,
        epoch: driver.epoch,
        signal: null,
        guard: () => {},
        wait: (p) => Promise.resolve(p),
        markDispatched: () => {},
        markFirstInput: () => {},
        mutationRecord: null,
      });
    },
    inventoryWindow() {
      return {
        initialized: () => true,
        valid: () => true,
        cursor: () => null,
        sent: false,
        slot(i) {
          if (isPlayer) return i <= 4 ? (craftingMap.get(i) ?? null) : (slotsMap.get(i) ?? null);
          if (i < invStart) return containerItems.get(i) ?? null;
          return slotsMap.get(9 + (i - invStart)) ?? null;
        },
      };
    },
    async inventoryEvidence(_scope, pred) {
      return Boolean(pred());
    },
    async inventoryReady() {
      return true;
    },
    inventoryWaitMs() {
      return 200;
    },
    async moveInventoryStack(_scope, from, to, count) {
      const src = slotsMap.get(from);
      if (!src || src.count < count) throw new Error('missing source');
      if (src.count === count) { slotsMap.delete(from); invArray[from] = null; }
      else { src.count -= count; }
      const placed = { name: src.name, count, slot: to };
      craftingMap.set(to, placed);
      invArray[to] = placed;
      // Simulate server populating stick output when 2 oak_planks are vertically aligned in 2x2 grid (slots 1 & 3)
      if (!driver.suppressOutput && craftingMap.get(1)?.name === 'oak_planks' && craftingMap.get(3)?.name === 'oak_planks') {
        const out = { name: 'stick', count: 4, slot: 0 };
        craftingMap.set(0, out);
        invArray[0] = out;
      }
      driver.ledger.seq++;
      slotReceipt++;
      driver.session.slotReceipt = slotReceipt;
    },
    suppressOutput: false,
  };
  return driver;
}

test('executeWindow inspect_slots, slot_options, stale itemRef fence, and place_recipe bilateral verification', async () => {
  // 1. Furnace inspect_slots & slot_options
  const furnaceDriver = makeWindowDriver({
    windowType: 'minecraft:furnace',
    windowSlots: 39,
    invStart: 3,
    playerItems: new Map([
      [9, { name: 'coal', count: 8, slot: 9 }],
      [10, { name: 'cobblestone', count: 16, slot: 10 }],
    ]),
  });
  const inspected = await executeWindow(furnaceDriver, { action: 'inspect_slots' });
  assert.equal(inspected.status, 'ok');
  assert.deepEqual(inspected.zones.input, [0]);
  assert.deepEqual(inspected.zones.fuel, [1]);
  assert.deepEqual(inspected.zones.output, [2]);
  assert.ok(inspected.slots[3].itemRef?.itemId === 'coal');

  const fuelOpts = await executeWindow(furnaceDriver, { action: 'slot_options', slot: 1 });
  assert.equal(fuelOpts.zone, 'fuel');
  assert.equal(fuelOpts.matchingPlayerSlots.length, 1);
  assert.equal(fuelOpts.matchingPlayerSlots[0].name, 'coal');

  const outOpts = await executeWindow(furnaceDriver, { action: 'slot_options', slot: 2 });
  assert.equal(outOpts.takeOnly, true);
  assert.equal(outOpts.matchingPlayerSlots.length, 0);

  // 2. Stale itemRef blocks click without sending clickWindow packet
  const winSnap = inspectWindow(furnaceDriver);
  const coalRef = winSnap.playerSlots.find((s) => s.name === 'coal').itemRef;
  furnaceDriver.ledger.seq += 1; // mutate inventory revision
  const staleClick = await executeWindow(furnaceDriver, { action: 'click', slot: coalRef.slot, itemRef: coalRef });
  assert.equal(staleClick.status, 'blocked');
  assert.equal(staleClick.reason, 'item_ref_rev_stale');
  assert.equal(furnaceDriver.clicks.length, 0);

  // 3. place_recipe succeeds with bilateral output gain + ingredient debit
  const invDriver = makeWindowDriver({
    playerItems: new Map([[9, { name: 'oak_planks', count: 4, slot: 9 }]]),
  });
  const crafted = await executeWindow(invDriver, { action: 'place_recipe', item: 'stick', count: 1, useTable: false });
  assert.equal(crafted.status, 'ok');
  assert.equal(crafted.effects, FX.CONFIRMED);
  assert.equal(crafted.crafted, 4);
  assert.equal(crafted.consumed.oak_planks, 2);
  assert.equal(invDriver.ledger.slots.get(9).count, 2);

  // 4. place_recipe reports blocked/partial honestly if server never populates output slot
  const badDriver = makeWindowDriver({
    playerItems: new Map([[9, { name: 'oak_planks', count: 4, slot: 9 }]]),
  });
  badDriver.suppressOutput = true;
  const failedCraft = await executeWindow(badDriver, { action: 'place_recipe', item: 'stick', count: 1, useTable: false });
  assert.equal(failedCraft.status, 'blocked');
  assert.equal(failedCraft.reason, 'recipe_output_not_confirmed');
  assert.equal(failedCraft.crafted, 0);
});

test('mc.use and CombatEncounter abort immediately when atomic prep checkpoint or itemRef fails', async () => {
  let activated = 0;
  const mockDriver = {
    epoch: 1,
    data: mcData,
    stopGeneration: 0,
    ledger: {
      seq: 5,
      item: (s) => (s === 36 ? { name: 'water_bucket', count: 1, slot: 36 } : null),
      slotRevision: () => 5,
    },
    session: {
      bot: {
        quickBarSlot: 0,
        heldItem: { name: 'water_bucket', count: 1, slot: 36 },
        entity: { position: { x: 0, y: 64, z: 0, distanceTo: () => 3 }, yaw: 0, pitch: 0, attributes: {} },
        entities: {},
        game: { dimension: 'overworld' },
        inventory: { slots: Array.from({ length: 46 }, (_, i) => (i === 36 ? { name: 'water_bucket', count: 1, slot: 36 } : null)) },
        activateItem: () => { activated++; },
      },
    },
    terrain: () => ({}),
    operation: (_ctx, fn) => fn({
      bot: mockDriver.session.bot,
      epoch: 1,
      guard: () => {},
      signal: null,
      wait: (p) => Promise.resolve(p),
      isReflex: false,
    }),
    async executePrepSteps(_op, prep) {
      if (prep[0]?.op === 'shield') {
        return { ok: false, status: 'blocked', reason: 'missing_shield', prepFailedStep: 0, effects: FX.CONFIRMED, dispatch: 'notSent', mutated: false };
      }
      return { ok: false, status: 'blocked', reason: 'item_ref_rev_stale', prepFailedStep: 0, effects: FX.CONFIRMED, dispatch: 'notSent', mutated: false };
    },
    authoritativeItems: () => [],
  };

  // mc.use aborts on failed prep without calling activateItem
  const useRes = await executeUse(mockDriver, {
    via: 'held',
    prep: [{ op: 'shield', active: true }],
  });
  assert.equal(useRes.status, 'blocked');
  assert.equal(useRes.reason, 'missing_shield');
  assert.equal(useRes.prepFailedStep, 0);
  assert.equal(activated, 0);

  // CombatEncounter aborts on stale itemRef without swinging
  const staleSword = { epoch: 1, containerRev: 1, windowId: 0, slot: 36, itemId: 'diamond_sword', durability: 0, enchantSig: '', nbtHash: '1234' };
  const atkRes = await runCombatEncounter(mockDriver, {
    bot: mockDriver.session.bot,
    epoch: 1,
    guard: () => {},
    signal: null,
    isReflex: false,
    stopGeneration: 0,
  }, { target: 'zombie', itemRef: staleSword });
  assert.equal(atkRes.status, 'blocked');
  assert.equal(atkRes.reason, 'item_ref_rev_stale');
  assert.equal(atkRes.hits, 0);
  assert.equal(atkRes.dispatch, 'notSent');

  // defense-adapter prefers healthy backup over nearly broken enchanted sword
  const kit = buildFullCombatKit({
    items: [
      { name: 'diamond_sword', slot: 36, count: 1, durabilityUsed: 1559, maxDurability: 1561, enchants: [{ name: 'sharpness', lvl: 5 }] },
      { name: 'diamond_sword', slot: 37, count: 1, durabilityUsed: 10, maxDurability: 1561 },
    ],
  });
  assert.equal(kit.bestWeapon?.slot, 37);
});

test('craft-helpers falls back from craft to place_recipe when recipe book lacks recipe', async () => {
  const calls = [];
  let sticks = 0;
  let planks = 4;
  const mc = {
    async window(args) {
      calls.push(args.action);
      if (args.action === 'craft') {
        return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'no_recipe' };
      }
      if (args.action === 'place_recipe') {
        planks -= 2;
        sticks += 4;
        return { status: 'ok', effects: FX.CONFIRMED, crafted: 4 };
      }
      return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'unexpected' };
    },
    async observe() {
      return {
        pos: { x: 0, y: 64, z: 0 },
        health: 20,
        food: 20,
        emptySlots: 30,
        inventory: { oak_planks: planks, ...(sticks > 0 ? { stick: sticks } : {}) },
        equipment: {},
        nearby: [],
      };
    },
    async find(args) {
      if (args?.kind === 'recipes') {
        return { recipes: [{ item: 'stick', yield: 4, requiresTable: false, ingredients: { oak_planks: 2 } }] };
      }
      return [];
    },
  };
  const rt = loadPlaybookRuntime({ overrideDir: null, playbook: 'produce' });
  const vmLib = runInNewContext(rt.preloadCode);
  const res = await vmLib.run('produce', { mode: 'craft', item: 'stick', count: 4 }, { mc });
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.deepEqual(calls, ['craft', 'place_recipe']);
});
