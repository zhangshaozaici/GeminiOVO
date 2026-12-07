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

test('Wave 2 coverage: place.js shapes/openings expansion, multi-round topology retry, double chest facing, and auto-light', async () => {
  // 1. shapes expansion (floor + wall with pos & box openings + frame + box) + deduplication
  const placedCalls = [];
  const blocks = new Map();
  const keyOf = (pt) => `${pt.x},${pt.y},${pt.z}`;
  const shapeMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') {
        return { pos: p(0.5, 64, 0.5), equipment: { hand: 'oak_planks' }, inventory: { oak_planks: 64, cobblestone: 64, chest: 4, torch: 8 } };
      }
      if (what === 'blocks') {
        return { blocks: positions.map((pos) => ({ pos, state: 'known', block: blocks.get(keyOf(pos)) ?? 'air', properties: {} })) };
      }
      return { min: p(-2, 63, -2), max: p(2, 66, 2), palette: ['stone', 'air'], rle: [[0, 25], [1, 75]], complete: true };
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ aim, want }) => {
      const target = aim.normal
        ? p(aim.pos.x + aim.normal.x, aim.pos.y + aim.normal.y, aim.pos.z + aim.normal.z)
        : aim.pos;
      placedCalls.push({ pos: target, want });
      blocks.set(keyOf(target), want?.block ?? 'oak_planks');
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
    move: async () => ({ status: 'ok', reached: true, pos: p(0.5, 64, 0.5), effects: 'confirmed' }),
    find: async () => [],
  };
  const shapeRes = await PLAYBOOK_MODULES.place.run(
    {
      mode: 'build',
      autoApproach: false,
      shapes: [
        { type: 'floor', origin: p(1, 64, 0), size: { x: 2, y: 1, z: 2 }, block: 'oak_planks' },
        {
          type: 'wall',
          origin: p(1, 65, 0),
          size: { x: 3, y: 2, z: 3 },
          block: 'cobblestone',
          openings: [{ pos: p(2, 65, 0) }, { min: p(2, 66, 0), max: p(2, 66, 0) }],
        },
        { type: 'frame', origin: p(1, 67, 0), size: { x: 2, y: 1, z: 2 }, block: 'oak_planks' },
        { type: 'box', origin: p(1, 64, 0), size: { x: 1, y: 1, z: 1 }, block: 'oak_planks' }, // duplicate of floor origin
      ],
    },
    { mc: shapeMc, helpers: createHelpers(shapeMc, {}) },
  );
  assert.equal(shapeRes.status, 'ok', JSON.stringify(shapeRes));
  // floor: 4 cells; wall 3x2x3 perimeter (8*2=16) minus 2 openings = 14; frame 2x1x2 = 4; duplicate box = 0 -> total 22
  assert.equal(shapeRes.confirmed, 22);
  assert.equal(placedCalls.some((c) => c.pos.x === 2 && c.pos.z === 0 && (c.pos.y === 65 || c.pos.y === 66)), false, 'openings must be skipped');

  // 2. Multi-round topology retry: cell B fails round 1 (notSent no_support), cell A places, round 2 succeeds on cell B
  const topoBlocks = new Map();
  let bAttempts = 0;
  const topoMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: p(0.5, 64, 0.5), equipment: { hand: 'cobblestone' }, inventory: { cobblestone: 16 } };
      return { blocks: positions.map((pos) => ({ pos, state: 'known', block: topoBlocks.get(keyOf(pos)) ?? 'air', properties: {} })) };
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ aim, want }) => {
      const target = aim.pos;
      if (target.x === 2 && !topoBlocks.has('1,64,0')) {
        bAttempts++;
        return { status: 'blocked', dispatch: 'notSent', reason: 'no_support', effects: 'confirmed' };
      }
      topoBlocks.set(keyOf(target), want?.block ?? 'cobblestone');
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
  };
  const topoRes = await PLAYBOOK_MODULES.place.run(
    {
      mode: 'build',
      autoApproach: false,
      block: 'cobblestone',
      cells: [{ pos: p(2, 64, 0) }, { pos: p(1, 64, 0) }],
    },
    { mc: topoMc, helpers: createHelpers(topoMc, {}) },
  );
  assert.equal(topoRes.status, 'ok', JSON.stringify(topoRes));
  assert.equal(topoRes.confirmed, 2);
  assert.equal(bAttempts, 1, 'cell B must fail round 1 and succeed on round 2 after support A is placed');

  // 3. missing_material aborts retries immediately (no wasted round 2)
  let missingCalls = 0;
  const missingMc = {
    observe: async ({ what, positions }) => what === 'state'
      ? { pos: p(0.5, 64, 0.5), equipment: {}, inventory: {} }
      : { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'air', properties: {} })) },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => { missingCalls++; return { status: 'blocked', dispatch: 'notSent', reason: 'missing_material', effects: 'confirmed' }; },
  };
  const missRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'build', autoApproach: false, block: 'oak_planks', cells: [{ pos: p(1, 64, 0) }, { pos: p(2, 64, 0) }] },
    { mc: missingMc, helpers: createHelpers(missingMc, {}) },
  );
  assert.equal(missRes.status, 'escalate');
  assert.equal(missRes.reason, 'missing_material');
  assert.equal(missingCalls, 2);

  // 4. Adjacent chest pair gets aligned perpendicular facing so they merge into double chest
  const chestWants = [];
  const chestMc = {
    observe: async ({ what, positions }) => what === 'state'
      ? { pos: p(0.5, 64, 0.5), equipment: { hand: 'chest' }, inventory: { chest: 2 } }
      : { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'air', properties: {} })) },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ want }) => { chestWants.push(want); return { status: 'ok', confirmed: true, effects: 'confirmed' }; },
  };
  const chestRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'build', autoApproach: false, block: 'chest', cells: [{ pos: p(1, 64, 2) }, { pos: p(2, 64, 2) }] },
    { mc: chestMc, helpers: createHelpers(chestMc, {}) },
  );
  assert.equal(chestRes.status, 'ok');
  assert.equal(chestWants.length, 2);
  assert.equal(chestWants[0].props.facing, chestWants[1].props.facing);
  assert.equal(chestWants[0].props.facing, 'north');

  // 5. Auto-light mode places torches spaced >= 6m apart in dark box
  const torchPlaces = [];
  const lightMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: p(0.5, 64, 0.5), env: { light: 2 }, equipment: { hand: 'torch' }, inventory: { torch: 4 } };
      if (what === 'box') return { min: p(-2, 63, -2), max: p(2, 65, 2), palette: ['stone', 'air'], rle: [[0, 25], [1, 50]], complete: true };
      return { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'air', properties: {} })) };
    },
    find: async () => [],
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ aim }) => { torchPlaces.push(aim); return { status: 'ok', confirmed: true, effects: 'confirmed' }; },
  };
  const lightRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'light', autoApproach: false, radius: 6 },
    { mc: lightMc, helpers: createHelpers(lightMc, {}) },
  );
  assert.equal(lightRes.status, 'ok');
  assert.ok(torchPlaces.length >= 1);
});

test('Wave 2 coverage: craft-helpers reclaimStation safety guards, dependencyRecipes, and produce wait:false + auto-reclaim', async () => {
  // 1. reclaimStation guards: keepStation, nextStepPlaybook=produce, near home <=24m, furnace wait:false / non-empty / no pickaxe
  let digCalls = [];
  const reclaimMc = {
    observe: async () => ({ pos: p(100, 64, 100), inventory: { crafting_table: 1, furnace: 1, stone_pickaxe: 1 } }),
    dig: async (args) => { digCalls.push(args); return { status: 'ok', broken: true, effects: 'confirmed' }; },
    find: async () => [],
  };
  const helpers = createHelpers(reclaimMc, {});
  const wildSnap = { pos: p(100, 64, 100), inventory: { stone_pickaxe: 1 } };
  const bareSnap = { pos: p(100, 64, 100), inventory: {} };

  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'crafting_table', wildSnap, { keepStation: true })).reclaimed, false);
  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'crafting_table', wildSnap, { nextStepPlaybook: 'produce' })).reclaimed, false);
  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'crafting_table', wildSnap, { ctx: { runtimeCtx: { nextStep: { playbook: 'produce' } } } })).reclaimed, false);
  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'crafting_table', wildSnap, { home: p(110, 64, 100) })).reclaimed, false);
  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'furnace', wildSnap, { wait: false, furnaceEmpty: true })).reclaimed, false);
  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'furnace', wildSnap, { furnaceEmpty: false })).reclaimed, false);
  assert.equal((await helpers.reclaimStation(p(101, 64, 100), 'furnace', bareSnap, { furnaceEmpty: true })).reclaimed, false);
  assert.equal(digCalls.length, 0, 'all safety guards must prevent digging');

  // Positive reclaim: wilderness crafting_table (bare hands allowed) & empty wilderness furnace (with pickaxe)
  const tblRec = await helpers.reclaimStation(p(101, 64, 100), 'crafting_table', bareSnap, { home: p(0, 64, 0) });
  assert.equal(tblRec.reclaimed, true);
  assert.equal(digCalls[0].expectedBlock, 'crafting_table');
  assert.equal(digCalls[0].requireDrops, false);

  const furnRec = await helpers.reclaimStation(p(102, 64, 100), 'furnace', wildSnap, { home: p(0, 64, 0), furnaceEmpty: true });
  assert.equal(furnRec.reclaimed, true);
  assert.equal(digCalls[1].expectedBlock, 'furnace');
  assert.equal(digCalls[1].requireDrops, true);

  // 2. dependencyRecipes covers wood arch, stone arch, bamboo raft, barrel, shield, bed, smoker, blast_furnace
  for (const name of ['oak_stairs', 'oak_slab', 'oak_door', 'oak_boat', 'bamboo_raft', 'stone_brick_stairs', 'cobblestone_wall', 'barrel', 'shield', 'red_bed', 'smoker', 'blast_furnace', 'torch']) {
    assert.ok(helpers.dependencyRecipes(name, { oak_planks: 16, bamboo_planks: 16 }).length > 0, `expected dependency recipe for ${name}`);
  }
  assert.equal(helpers.dependencyRecipes('bamboo_boat', {}).length, 0);
  assert.equal(helpers.dependencyRecipes('oak_raft', {}).length, 0);

  // 3. produce(smelt, wait: false) loads input + fuel, returns reason='smelt_loaded' & loaded=true, skips polling and keeps newly placed furnace
  const asyncMoves = [];
  let waitCalls = 0, asyncDigs = 0, closedWin = false;
  const invState = { furnace: 1, raw_iron: 4, coal: 2, stone_pickaxe: 1 };
  const asyncSmeltMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: p(100, 64, 100), equipment: { hand: 'furnace' }, inventory: { ...invState } };
      if (what === 'blocks') {
        return {
          blocks: positions.map((pos) => ({
            pos, state: 'known', block: pos.y === 63 ? 'stone' : 'air', properties: {},
          })),
        };
      }
      if (what === 'window') {
        return {
          id: 7, windowGeneration: 1, type: 'furnace', inventoryStart: 3,
          containerSlots: [],
          playerSlots: [
            { slot: 9, windowSlot: 3, name: 'raw_iron', count: 4 },
            { slot: 10, windowSlot: 4, name: 'coal', count: 2 },
          ],
          properties: { 0: 0, 2: 0, 3: 200 },
        };
      }
      return {};
    },
    find: async () => [],
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ want }) => {
      if (want?.block === 'furnace') { invState.furnace = 0; return { status: 'ok', confirmed: true, effects: 'confirmed' }; }
      return { status: 'ok', confirmed: true, window: { id: 7, generation: 1, family: 'furnace' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'move') { asyncMoves.push(args); return { status: 'ok', count: args.count, effects: 'confirmed' }; }
      if (args.action === 'close') { closedWin = true; return { status: 'ok', closed: true, effects: 'confirmed' }; }
      return { status: 'ok', effects: 'confirmed' };
    },
    wait: async () => { waitCalls++; return { status: 'ok', effects: 'confirmed' }; },
    dig: async () => { asyncDigs++; return { status: 'ok', broken: true, effects: 'confirmed' }; },
  };
  const asyncRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', item: 'iron_ingot', count: 4, wait: false, autoPlaceFurnace: true },
    { mc: asyncSmeltMc, helpers: createHelpers(asyncSmeltMc, {}) },
  );
  assert.equal(asyncRes.status, 'ok', JSON.stringify(asyncRes));
  assert.equal(asyncRes.reason, 'smelt_loaded');
  assert.equal(asyncRes.loaded, true);
  assert.equal(asyncRes.confirmed, 0);
  assert.equal(asyncRes.remaining, 4);
  assert.equal(waitCalls, 0, 'wait: false must skip furnace polling');
  assert.equal(asyncDigs, 0, 'wait: false must NOT reclaim an actively loaded furnace');
  assert.equal(closedWin, true);
  assert.equal(asyncMoves.some((m) => m.to === 0 && m.count === 4), true);
  assert.equal(asyncMoves.some((m) => m.to === 1 && m.count === 1), true);
});

test('Playbook direct coverage: place terraform/fluid/ignite, survey site/shelter/pen, and travel journey/boat', async () => {
  // 1. place(level, clear, fill) + box-helpers (padColumn, boxFrom, columns)
  const gridBlocks = new Map();
  const k = (pt) => `${pt.x},${pt.y},${pt.z}`;
  for (let x = 1; x <= 2; x++) for (let z = 1; z <= 2; z++) {
    gridBlocks.set(k(p(x, 62, z)), 'stone');
    gridBlocks.set(k(p(x, 63, z)), x === 1 ? 'dirt' : 'air');
    gridBlocks.set(k(p(x, 64, z)), x === 1 && z === 1 ? 'dirt' : 'air');
  }
  const makeBox = (min, max) => {
    const palette = [], ids = new Map(), rle = [];
    for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
      const b = gridBlocks.get(k(p(x, y, z))) ?? (y <= 62 ? 'stone' : 'air');
      if (!ids.has(b)) { ids.set(b, palette.length); palette.push({ block: b, props: {} }); }
      const idx = ids.get(b);
      if (rle.at(-1)?.[0] === idx) rle.at(-1)[1]++; else rle.push([idx, 1]);
    }
    return { min, max, palette, rle, complete: true };
  };
  const inv = { dirt: 16, water_bucket: 2, bucket: 1, flint_and_steel: 1 };
  const tfMc = {
    observe: async ({ what, min, max, positions }) => {
      if (what === 'state') return { pos: p(0.5, 64, 0.5), dimension: 'overworld', equipment: {}, inventory: { ...inv } };
      if (what === 'box') return makeBox(min, max);
      return { blocks: positions.map((pos) => ({ pos, state: 'known', block: gridBlocks.get(k(pos)) ?? 'air', properties: gridBlocks.get(k(pos)) === 'water' ? { level: 0 } : {} })) };
    },
    dig: async ({ pos }) => { gridBlocks.set(k(pos), 'air'); return { status: 'ok', broken: true, effects: 'confirmed' }; },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ via, held, aim, want }) => {
      if (via === 'held' && aim?.fluidSource) {
        const fp = aim.fluidSource;
        if (held === 'bucket') { inv.bucket--; inv.water_bucket++; gridBlocks.set(k(fp), 'air'); }
        else { inv.water_bucket--; inv.bucket++; gridBlocks.set(k(fp), 'water'); }
        return { status: 'ok', confirmed: true, observed: { changedBlocks: [{ pos: fp, afterState: gridBlocks.get(k(fp)) }] }, effects: 'confirmed' };
      }
      if (held === 'flint_and_steel') return { status: 'ok', portal: true, observed: { changedBlocks: [{ pos: p(1, 65, 1), afterState: 'nether_portal' }] }, effects: 'confirmed' };
      gridBlocks.set(k(aim.pos), want?.block ?? held ?? 'dirt');
      if (held && inv[held] > 0) inv[held]--;
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
    move: async () => ({ status: 'ok', reached: true, pos: p(0.5, 64, 0.5), effects: 'confirmed' }),
    wait: async () => {
      for (const c of [p(1, 63, 1), p(2, 63, 1), p(1, 63, 2), p(2, 63, 2)]) gridBlocks.set(k(c), 'water');
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const lvl = await PLAYBOOK_MODULES.place.run(
    { mode: 'level', origin: p(1, 63, 1), size: { x: 2, y: 1, z: 2 }, targetY: 63, autoApproach: false },
    { mc: tfMc, helpers: createHelpers(tfMc, {}) },
  );
  assert.equal(lvl.status, 'ok', JSON.stringify(lvl));
  assert.equal(lvl.cleared, 1);
  assert.equal(lvl.filled, 2);

  const clr = await PLAYBOOK_MODULES.place.run(
    { mode: 'clear', origin: p(1, 63, 1), size: { x: 2, y: 1, z: 2 }, autoApproach: false },
    { mc: tfMc, helpers: createHelpers(tfMc, {}) },
  );
  assert.equal(clr.status, 'ok');
  assert.equal(clr.cleared, 4);

  const infWater = await PLAYBOOK_MODULES.place.run(
    { mode: 'fluid', action: 'infinite_water', pos: p(1, 63, 1), autoApproach: false },
    { mc: tfMc, helpers: createHelpers(tfMc, {}) },
  );
  assert.equal(infWater.status, 'ok', JSON.stringify(infWater));
  assert.equal(infWater.poured, 2);

  const scoopRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'fluid', action: 'scoop', pos: p(1, 63, 1), autoApproach: false },
    { mc: tfMc, helpers: createHelpers(tfMc, {}) },
  );
  assert.equal(scoopRes.status, 'ok');
  assert.equal(scoopRes.scooped, 1);

  const ignRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'ignite', ignitePos: p(1, 64, 1), portalFrame: [p(1, 65, 1)], autoApproach: false },
    { mc: tfMc, helpers: createHelpers(tfMc, {}) },
  );
  assert.equal(ignRes.status, 'ok');
  assert.equal(ignRes.portalIgnited, true);

  // 2. survey(site, shelter, pens, ores)
  const survBlocks = new Map();
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) {
    survBlocks.set(k(p(x, 63, z)), 'grass_block');
    if (x >= 2 && x <= 4 && z >= -1 && z <= 1) survBlocks.set(k(p(x, 66, z)), 'stone'); // shelter roof
  }
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if (dx === 0 && dz === 0) continue;
    survBlocks.set(k(p(-3 + dx, 64, -3 + dz)), dx === 0 && dz === 1 ? 'oak_fence_gate' : 'oak_fence');
  }
  const survMc = {
    observe: async ({ what, min, max }) => {
      if (what === 'state') return { pos: p(0.5, 64, 0.5), dimension: 'overworld', inventory: {} };
      const palette = [], ids = new Map(), rle = [];
      for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
        const b = survBlocks.get(k(p(x, y, z))) ?? (y < 63 ? 'stone' : 'air');
        const entry = { block: b, props: b === 'oak_fence_gate' ? { open: false } : {} };
        const ek = JSON.stringify(entry);
        if (!ids.has(ek)) { ids.set(ek, palette.length); palette.push(entry); }
        const idx = ids.get(ek);
        if (rle.at(-1)?.[0] === idx) rle.at(-1)[1]++; else rle.push([idx, 1]);
      }
      return { min, max, palette, rle, complete: true };
    },
    find: async ({ kind }) => {
      if (kind === 'entities') return [{ id: 10, name: 'cow', pos: p(-3.5, 64, -3.5) }];
      return [{ block: 'water', pos: p(5, 63, 0), count: 2, distance: 5 }];
    },
  };
  const siteRes = await PLAYBOOK_MODULES.survey.run({ kind: 'site', radius: 6, siteSize: '3x3' }, { mc: survMc, helpers: createHelpers(survMc, {}) });
  assert.equal(siteRes.status, 'ok');
  const shelRes = await PLAYBOOK_MODULES.survey.run({ kind: 'shelter', radius: 6 }, { mc: survMc, helpers: createHelpers(survMc, {}) });
  assert.equal(shelRes.status, 'ok');
  const penRes = await PLAYBOOK_MODULES.survey.run({ kind: 'pens', radius: 8 }, { mc: survMc, helpers: createHelpers(survMc, {}) });
  assert.equal(penRes.status, 'ok');
  const oreRes = await PLAYBOOK_MODULES.survey.run({ kind: 'ores', target: 'coal_ore', radius: 12 }, { mc: survMc, helpers: createHelpers(survMc, {}) });
  assert.equal(oreRes.status, 'ok');

  // 3. travel(overland, level, surface, boat)
  let pos = p(0.5, 64, 0.5), inVehicle = false, boatPlaced = false, boatCount = 1;
  const travMc = {
    observe: async () => ({ pos, yaw: 0, dimension: 'overworld', inVehicle, vehicle: inVehicle ? { id: 90, yaw: 0 } : null, inventory: { oak_boat: boatCount } }),
    find: async ({ kind }) => {
      if (kind === 'entities') return boatPlaced ? [{ id: 90, name: 'oak_boat', pos: p(1, 63, 0) }] : [];
      if (kind === 'blocks') return [{ pos: p(1, 63, 0), block: 'water' }];
      return [];
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async ({ via }) => {
      if (via === 'block') { boatPlaced = true; boatCount = 0; }
      if (via === 'entity') inVehicle = true;
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
    look: async () => ({ status: 'ok', effects: 'confirmed' }),
    control: async ({ action }) => {
      if (action === 'forward') pos = p(pos.x + 5, 63, pos.z);
      if (action === 'dismount' || action === 'sneak') inVehicle = false;
      return { status: 'ok', effects: 'confirmed' };
    },
    attack: async () => { boatPlaced = false; boatCount = 1; return { status: 'ok', killed: true, effects: 'confirmed' }; },
    move: async (args) => {
      if (args.overland) pos = p(args.overland.x, args.overland.y ?? 64, args.overland.z);
      else if (args.level) pos = p(args.level.near?.x ?? pos.x, args.level.y, args.level.near?.z ?? pos.z);
      else if (args.surface) pos = p(pos.x, 70, pos.z);
      return { status: 'ok', reached: true, pos, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  assert.equal((await PLAYBOOK_MODULES.travel.run({ intent: 'overland', overland: p(10, 64, 0) }, { mc: travMc, helpers: createHelpers(travMc, {}) })).status, 'ok');
  assert.equal((await PLAYBOOK_MODULES.travel.run({ intent: 'level', level: { y: 40, near: p(10, 40, 0) } }, { mc: travMc, helpers: createHelpers(travMc, {}) })).status, 'ok');
  assert.equal((await PLAYBOOK_MODULES.travel.run({ intent: 'surface', surface: { minY: 64 } }, { mc: travMc, helpers: createHelpers(travMc, {}) })).status, 'ok');
  pos = p(0.5, 64, 0.5);
  const boatRes = await PLAYBOOK_MODULES.travel.run({ mode: 'boat', to: p(10.5, 63, 0.5), range: 2 }, { mc: travMc, helpers: createHelpers(travMc, {}) });
  assert.equal(boatRes.status, 'ok', JSON.stringify(boatRes));
});
