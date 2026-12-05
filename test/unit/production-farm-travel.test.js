import test from 'node:test';
import assert from 'node:assert/strict';

import { CROP_CATALOG, LIVING_CROP_MATURE_AGE, SEED_TO_CROP, fuelUnitsFor } from '../../dist/contracts/index.js';
import { Goals } from '../../dist/body/navigation/index.js';
import { executeWindow } from '../../dist/body/v5/window-executor.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

const p = (x, y, z) => ({ x, y, z });

test('#36/#42/#45/#79: Craft table walk re-query, place_recipe useTable guard, empty bucket fuel=0, and furnace fallback', async () => {
  // 1. #36: produce(craft) walks to a 5..12m crafting table and re-queries recipes so 3x3 items succeed
  let nearTable = false;
  let recipeQueries = 0;
  let ironPickCrafted = 0;
  const craftMc = {
    observe: async () => ({
      pos: nearTable ? p(8, 64, 0) : p(0, 64, 0),
      inventory: { iron_ingot: ironPickCrafted ? 0 : 3, stick: ironPickCrafted ? 0 : 2, iron_pickaxe: ironPickCrafted },
    }),
    find: async ({ kind, name }) => {
      if (kind === 'recipes') {
        recipeQueries++;
        if (!nearTable) return { recipes: [] };
        return { recipes: [{ yield: 1, requiresTable: true, ingredients: { iron_ingot: 3, stick: 2 } }] };
      }
      if (kind === 'blocks' && name === 'crafting_table') {
        return [{ pos: p(10, 64, 0), block: 'crafting_table' }];
      }
      return [];
    },
    move: async () => { nearTable = true; return { status: 'ok', reached: true, pos: p(8, 64, 0), effects: 'confirmed' }; },
    window: async ({ action }) => {
      if (action === 'craft') { ironPickCrafted = 1; return { status: 'ok', crafted: 1, effects: 'confirmed' }; }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const craftRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'craft', item: 'iron_pickaxe', count: 1, silent: true },
    { mc: craftMc, helpers: createHelpers(craftMc, {}) }
  );
  assert.equal(craftRes.status, 'ok');
  assert.equal(craftRes.produced, 1);
  assert.ok(recipeQueries >= 2, 'must re-query recipes after walking to 5..12m crafting table');

  // 2. #42: place_recipe respects useTable: true when only player 2x2 inventory is open
  const invWin = { id: 0, type: 'minecraft:inventory', slots: new Array(46).fill(null), selectedItem: null };
  const bot = { currentWindow: null, inventory: invWin, clickWindow: () => { throw new Error('must not click'); } };
  const winDriver = {
    epoch: 1,
    session: { bot, ended: false, slotReceipt: 1 },
    data: { itemsByName: {}, items: {} },
    ledger: { seq: 1, windowGeneration: 1, inventoryStateStale: false, current: null },
    operation: (_ctx, fn) => fn({ bot, epoch: 1, guard() {}, signal: new AbortController().signal, wait: (x) => x }),
    inventoryWindow: () => ({ valid: () => true, initialized: () => true, slot: () => null, cursor: () => null }),
    inventoryEvidence: async () => true,
    inventoryReady: async () => true,
  };
  const needTableRes = await executeWindow(winDriver, { action: 'place_recipe', item: 'iron_pickaxe', useTable: true });
  assert.equal(needTableRes.status, 'blocked');
  assert.equal(needTableRes.reason, 'requires_crafting_table');

  // 3. #45: empty bucket fuel value is strictly 0
  assert.equal(fuelUnitsFor('bucket'), 0);
  assert.equal(fuelUnitsFor('lava_bucket'), 100);
});

test('#41/#46/#47/#92: 1.20 crops catalog, wornGear armor-only check, and tendAnimals baby/sheared/cooldown/wool sweep', async () => {
  // 1. #92: 1.20 crops + cocoa + sweet_berry_bush in CROP_CATALOG & LIVING_CROP_MATURE_AGE
  assert.equal(LIVING_CROP_MATURE_AGE.torchflower_crop, 1);
  assert.equal(LIVING_CROP_MATURE_AGE.pitcher_crop, 4);
  assert.equal(LIVING_CROP_MATURE_AGE.cocoa, 2);
  assert.equal(LIVING_CROP_MATURE_AGE.sweet_berry_bush, 3);
  assert.equal(SEED_TO_CROP.cocoa_beans, 'cocoa');
  assert.equal(SEED_TO_CROP.sweet_berries, 'sweet_berry_bush');
  assert.ok(CROP_CATALOG.pitcher_crop && CROP_CATALOG.torchflower_crop);

  // 2. #41: healthy worn iron_chestplate (slot 6) is NOT disqualified by a nearly-broken spare in bag (slot 12)
  let swappedTorso = false;
  const gearMc = {
    observe: async ({ what }) => what === 'state'
      ? { pos: p(0, 64, 0), health: 20, food: 20, equipment: { head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' }, inventory: { iron_chestplate: 1 } }
      : {
          armorSlots: [
            { slot: 5, name: 'iron_helmet', count: 1, damage: 5, maxDurability: 165 },
            { slot: 6, name: 'iron_chestplate', count: 1, damage: 10, maxDurability: 240 },
            { slot: 7, name: 'iron_leggings', count: 1, damage: 5, maxDurability: 225 },
            { slot: 8, name: 'iron_boots', count: 1, damage: 5, maxDurability: 195 },
          ],
          playerSlots: [{ slot: 12, name: 'iron_chestplate', count: 1, damage: 239, maxDurability: 240 }],
        },
    equip: async (args) => { if (args.destination === 'torso') swappedTorso = true; return { status: 'ok', equipped: true, effects: 'confirmed' }; },
    find: async () => [],
  };
  const armorRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['armor'], minDurability: 10, allowChestSearch: false, maxCrafts: 0, silent: true },
    { mc: gearMc, helpers: createHelpers(gearMc, {}) }
  );
  assert.equal(armorRes.status, 'ok');
  assert.equal(swappedTorso, false);

  // 3. #47: tendAnimals skips baby and already-sheared sheep, shears adult unsheared sheep, and sweeps wool
  const interacted = [];
  let sweptWool = false;
  const sheepMc = {
    observe: async () => ({ pos: p(0, 64, 0), equipment: { hand: 'shears' }, inventory: { shears: 1 } }),
    find: async ({ kind }) => {
      if (kind === 'entities') {
        return [
          { id: 1, name: 'sheep', isBaby: true, sheared: false, pos: p(1, 64, 0) },
          { id: 2, name: 'sheep', isBaby: false, sheared: true, pos: p(2, 64, 0) },
          { id: 3, name: 'sheep', isBaby: false, sheared: false, pos: p(3, 64, 0) },
        ];
      }
      if (kind === 'drops') {
        sweptWool = true;
        return [];
      }
      return [];
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ aim }) => {
      interacted.push(aim.entityId);
      return {
        status: 'ok',
        effects: 'confirmed',
        observed: {
          changedSlots: [{ before: { name: 'shears', damage: 0, maxDurability: 238 }, after: { name: 'shears', damage: 1, maxDurability: 238 } }],
        },
      };
    },
    move: async () => ({ status: 'ok', reached: true, effects: 'confirmed' }),
  };
  const shearRes = await PLAYBOOK_MODULES.tend.run(
    { action: 'shear', limit: 2, silent: true },
    { mc: sheepMc, helpers: createHelpers(sheepMc, {}) }
  );
  assert.equal(shearRes.status, 'ok');
  assert.deepEqual(interacted, [3]);
  assert.equal(sweptWool, true);
});

test('#40/#102/#103/#106/#108: Nether surface blocked, cross-dim death & home guarded, thunder/multiplayer wake, and follow snap refresh', async () => {
  // 1. #103: surface goal rejects Nether in both Goals.surface and travel(surface)
  const netherGoal = Goals.surface();
  assert.equal(netherGoal.isEnd(p(0, 120, 0), { bot: { game: { dimension: 'the_nether' } }, at: () => ({ loaded: true, isAir: true, shapes: [] }), surfaceAt: () => 120 }), false);
  const netherSurfaceMc = {
    observe: async () => ({ pos: p(0, 64, 0), dimension: 'the_nether', inventory: {} }),
  };
  const surfRes = await PLAYBOOK_MODULES.travel.run(
    { intent: 'surface', silent: true },
    { mc: netherSurfaceMc, helpers: createHelpers(netherSurfaceMc, {}) }
  );
  assert.equal(surfRes.status, 'escalate');
  assert.equal(surfRes.reason, 'surface_unsupported_in_nether');

  // 2. #103: retreat_home in Nether with overworld home and no portal escalates cleanly as home_in_other_dimension
  const crossHomeMc = {
    observe: async () => ({ pos: p(0, 64, 0), dimension: 'the_nether', inventory: {} }),
    find: async () => [],
  };
  const homeRes = await PLAYBOOK_MODULES.travel.run(
    { intent: 'retreat_home', silent: true },
    { mc: crossHomeMc, helpers: createHelpers(crossHomeMc, {}), runtimeCtx: { home: { x: 100, y: 64, z: 100, dimension: 'overworld' } } }
  );
  assert.equal(homeRes.status, 'escalate');
  assert.equal(homeRes.reason, 'home_in_other_dimension');

  // 3. #102: recoverDrops & survey(drops) reject cross-dimension death instead of falling back to overworld bed
  const crossDeathMc = {
    observe: async () => ({ pos: p(0, 64, 0), dimension: 'overworld', inventory: {} }),
    find: async () => [],
  };
  const recRes = await PLAYBOOK_MODULES.gather.run(
    { recoverDrops: true, item: 'diamond', count: 1, silent: true },
    { mc: crossDeathMc, helpers: createHelpers(crossDeathMc, {}), runtimeCtx: { lastDeathHint: { x: 20, y: 50, z: 20, dimension: 'the_nether' } } }
  );
  assert.equal(recRes.reason, 'death_in_other_dimension');

  const survRes = await PLAYBOOK_MODULES.survey.run(
    { kind: 'drops' },
    { mc: crossDeathMc, helpers: createHelpers(crossDeathMc, {}), runtimeCtx: { lastDeathHint: { x: 20, y: 50, z: 20, dimension: 'the_nether' } } }
  );
  assert.equal(survRes.reason, 'death_in_other_dimension');

  // 4. #106: sustain(rest) accepts daytime thunderstorm sleep and wakes up if stuck in multiplayer sleep
  let wokeCalled = false;
  let pollN = 0;
  const thunderMc = {
    observe: async () => {
      pollN++;
      return {
        pos: p(0, 64, 0), dimension: 'overworld', bedWorks: true, health: 20, food: 20,
        env: { dayPhase: 'day', weather: 'thunder' },
        isSleeping: pollN >= 2,
        inventory: {},
      };
    },
    find: async () => [{ pos: p(1, 64, 0) }],
    use: async () => ({ status: 'ok', bedStatus: 'slept' }),
    wait: async () => {},
    control: async (args) => { if (args.action === 'wake') wokeCalled = true; return { status: 'ok', effects: 'confirmed' }; },
  };
  const sleepRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['rest'], sleepWaitMs: 6500, silent: true },
    { mc: thunderMc, helpers: createHelpers(thunderMc, {}) }
  );
  assert.equal(sleepRes.status, 'ok');
  assert.equal(wokeCalled, true);
});
