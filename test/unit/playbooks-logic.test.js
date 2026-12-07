import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BULK_JUNK_ITEMS, CONTRACT_PARAM_KEYS, CROP_CATALOG, CROP_HARVEST_RESULTS, CROP_HARVEST_SOURCES,
  ERROR_CODES, LIVING_CROP_MATURE_AGE, PLAYBOOK_CATALOG, PLAYBOOK_IDS, PLAYBOOK_SPECS,
  PLAYBOOK_VALIDATORS, PREFERRED_FUELS, SCRIPT_CAPABILITIES, SEED_TO_CROP,
  classifyReceipt, getPlaybookSpec, isFuelItem, normalizeRunScriptInvocation,
  tryNormalizeAvoidHeading, validateCapabilityArgs, validatePlaybookParams,
} from '../../dist/contracts/index.js';
import { planDiscardCorridor } from '../../dist/body/inventory/capacity.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { compilePlacementSpec } from '../../dist/body/world/placement-spec.js';
import {
  PLAYBOOK_MODULES, createHelpers, decodeBox, findPeelChain, findReachableAir, isSafeToBreak,
} from '../../dist/runner/playbooks/index.js';

const p = (x, y, z) => ({ x, y, z });
const posKey = (v) => `${v.x},${v.y},${v.z}`;
const ok = (fields = {}) => ({ status: 'ok', effects: 'confirmed', ...fields });
const blocked = (reason, extra = {}) => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason, ...extra });
const budget = { remainingWrite: () => 200, remainingRead: () => 500, remainingWallMs: () => 60_000, nearLimit: () => false };
const CAP_MAP = new Map(SCRIPT_CAPABILITIES.map((c) => [c.id.replace(/^mc\./, ''), c]));
const validateMc = (method, opts) => {
  const cap = CAP_MAP.get(method);
  assert.ok(cap, `illegal primitive mc.${method}`);
  return cap.validate(opts ?? {});
};
const runPb = (book, args, mc, extraCtx = {}) => PLAYBOOK_MODULES[book].run(
  validatePlaybookParams(book, { ...args, ...(book !== 'survey' && args.silent === undefined && { silent: true }) }),
  { mc, helpers: createHelpers(mc, {}), budget, ...extraCtx },
);

function encodeBox(min, max, blockAt) {
  const palette = [], palIdx = new Map(), rle = [];
  for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
    const name = blockAt(x, y, z) ?? 'stone';
    let idx = palIdx.get(name);
    if (idx === undefined) { idx = palette.length; palIdx.set(name, idx); palette.push(name); }
    if (rle.length && rle.at(-1)[0] === idx) rle.at(-1)[1]++; else rle.push([idx, 1]);
  }
  return { min: { ...min }, max: { ...max }, size: { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 }, complete: true, palette, rle };
}

class ChestWorld {
  constructor(stacks, chests) {
    this.bag = stacks.map((item, i) => ({ slot: i + 9, ...item }));
    this.chests = chests;
    this.open = null;
  }
  mc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: p(0.5, 64, 0.5), emptySlots: 36 - this.bag.length, inventory: Object.fromEntries(this.bag.map(({ name, count }) => [name, count])) };
      if (what === 'containers') return { containers: this.chests.map((c) => ({ ...c, containerType: 'chest', items: c.slots })) };
      return {
        isPlayerInventory: !this.open, id: this.open ? 6 : 0, windowGeneration: 3, type: 'generic_9x3', title: this.open?.title,
        containerSlots: (this.open?.slots ?? []).map((s) => ({ ...s })), playerSlots: this.bag.map((s) => ({ ...s })), inventoryStart: 27,
      };
    },
    find: async () => this.chests.map(({ pos }) => ({ pos, block: 'chest' })),
    use: async ({ aim }) => { this.open = this.chests.find(({ pos }) => posKey(pos) === posKey(aim.pos)); assert.ok(this.open); return ok({ window: { id: 6, generation: 3, type: 'generic_9x3' } }); },
    window: async (args) => {
      if (args.action === 'close') { this.open = null; return ok(); }
      const from = args.from ?? args.slot, depositing = from >= 27;
      const source = depositing ? this.bag : this.open.slots, dest = depositing ? this.open.slots : this.bag;
      const item = source.find((s) => s.slot === (depositing ? from - 18 : from));
      assert.ok(item);
      const count = args.count ?? item.count;
      const dstSlot = args.to !== undefined ? (depositing ? args.to : args.to - 18)
        : dest.find((s) => s.name === item.name && s.count + count <= 64)?.slot
          ?? Array.from({ length: 27 }, (_, i) => i + (depositing ? 0 : 9)).find((slot) => !dest.some((s) => s.slot === slot));
      assert.ok(dstSlot !== undefined && item.count >= count);
      let there = dest.find((s) => s.slot === dstSlot);
      const beforeSrc = { ...item }, beforeDest = there ? { ...there } : null;
      if (there) { assert.equal(there.name, item.name); there.count += count; } else { there = { ...item, slot: dstSlot, count }; dest.push(there); }
      item.count -= count;
      if (!item.count) source.splice(source.indexOf(item), 1);
      return ok({ action: args.action, count, changedSlots: [{ slot: from, before: beforeSrc, after: item.count ? { ...item } : null }, { slot: depositing ? dstSlot : dstSlot + 18, before: beforeDest, after: { ...there } }] });
    },
    drop: async ({ keepItems, auto, stepAway }) => {
      assert.deepEqual([auto, stepAway], [true, true]);
      const idx = this.bag.findIndex(({ name }) => !keepItems.includes(name));
      if (idx < 0) return blocked('no_discardable_item');
      const [junk] = this.bag.splice(idx, 1);
      return ok({ item: junk.name, count: junk.count });
    },
  };
}

test('survival-catalogs: junk, fuel, and crop catalogs are deep-frozen and shared via __SURVIVAL_CATALOGS', () => {
  assert.throws(() => BULK_JUNK_ITEMS.add('diamond'), TypeError);
  assert.throws(() => BULK_JUNK_ITEMS.delete('dirt'), TypeError);
  assert.throws(() => BULK_JUNK_ITEMS.clear(), TypeError);
  assert.ok(['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'rotten_flesh'].every((x) => BULK_JUNK_ITEMS.has(x)));
  assert.equal(BULK_JUNK_ITEMS.has('diamond'), false);

  assert.deepEqual([Object.isFrozen(PREFERRED_FUELS), PREFERRED_FUELS[0], PREFERRED_FUELS.at(-1)], [true, 'coal', 'stick']);
  assert.deepEqual([isFuelItem('coal'), isFuelItem('oak_planks'), isFuelItem('cobblestone')], [true, true, false]);

  assert.ok([CROP_CATALOG, CROP_CATALOG.wheat, CROP_CATALOG.wheat.drops, SEED_TO_CROP, LIVING_CROP_MATURE_AGE, CROP_HARVEST_SOURCES, CROP_HARVEST_RESULTS, CROP_HARVEST_RESULTS.beetroots].every(Object.isFrozen));
  assert.deepEqual([LIVING_CROP_MATURE_AGE.wheat, LIVING_CROP_MATURE_AGE.beetroots, LIVING_CROP_MATURE_AGE.sugar_cane], [7, 3, undefined]);
  assert.deepEqual([SEED_TO_CROP.wheat_seeds, CROP_HARVEST_SOURCES.carrot, CROP_HARVEST_RESULTS.beetroots], ['wheat', 'carrots', ['beetroot', 'beetroot_seeds']]);

  assert.equal(globalThis.__SURVIVAL_CATALOGS.BULK_JUNK_ITEMS, BULK_JUNK_ITEMS);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.PREFERRED_FUELS, PREFERRED_FUELS);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.CROP_CATALOG, CROP_CATALOG);
});

test('contracts/playbooks: schemas, avoidHeading, defaults, aliases, constraints, and canonical invocations', () => {
  assert.deepEqual(PLAYBOOK_IDS, ['survey', 'gather', 'travel', 'transfer', 'sustain', 'produce', 'place', 'tend']);
  assert.ok([PLAYBOOK_SPECS, PLAYBOOK_CATALOG, PLAYBOOK_VALIDATORS, CONTRACT_PARAM_KEYS].every(Object.isFrozen));
  assert.equal(PLAYBOOK_CATALOG.length, 8);
  for (const spec of PLAYBOOK_CATALOG) {
    assert.equal(getPlaybookSpec(spec.id), spec);
    assert.doesNotThrow(() => PLAYBOOK_VALIDATORS[spec.id](spec.example.params));
  }
  for (const bad of ['missing', '__proto__', null, 42]) assert.equal(getPlaybookSpec(bad), null);

  assert.deepEqual(tryNormalizeAvoidHeading(0), { x: 0, z: -1 });
  assert.deepEqual(tryNormalizeAvoidHeading({ yaw: 0 }), { x: 0, z: -1 });
  assert.deepEqual(tryNormalizeAvoidHeading({ x: -0, z: 2 }), { x: 0, z: 2 });
  assert.deepEqual(tryNormalizeAvoidHeading({ dx: 3, dz: -0 }), { x: 3, z: 0 });
  for (const bad of [NaN, Infinity, null, [], 'north', { bad: 1 }, { yaw: 0, x: 1 }, { x: 1, dx: 1 }, { yaw: NaN }, { x: 0, z: 0 }, { x: '1', z: 0 }]) {
    assert.equal(tryNormalizeAvoidHeading(bad), undefined);
  }

  assert.deepEqual(validatePlaybookParams('survey', { siteSize: 9, footprint: '9x9', kind: 'site' }).siteSize, { x: 9, z: 9 });
  assert.equal(validatePlaybookParams('survey', { kind: 'drops', deathPos: p(1, 64, 2) }).radius, 12);
  assert.equal(validatePlaybookParams('survey', { kind: 'fluids', name: 'water', exposedOnly: 'open_face', props: { level: 0 }, limit: 16 }).radius, 48);
  assert.equal(validatePlaybookParams('survey', { kind: 'entities', category: 'hostile', name: 'minecraft:zombie', checkHazards: true }).avoidHazards, true);

  const gRec = validatePlaybookParams('gather', { recoverDrops: true, item: 'diamond_pickaxe', deathPos: p(1, 64, 1) });
  assert.deepEqual([gRec.count, gRec.radius, gRec.allowMakeRoom], [1, 12, false]);
  const gQ = validatePlaybookParams('gather', { quotas: { 'minecraft:raw_iron': 8, coal: 4 }, workY: -50, maxPlaceBudget: 0 });
  assert.deepEqual([gQ.basis, gQ.quotas], ['stock', { raw_iron: 8, coal: 4 }]);
  assert.equal(validatePlaybookParams('gather', { item: 'oak_log' }).net_gain, 16);

  assert.equal(validatePlaybookParams('travel', { intent: 'exact', to: p(1, 64, 1) }).range, 0.75);
  assert.equal(validatePlaybookParams('travel', { intent: 'work_face', near: p(2, 64, 0), workOp: 'dig' }).range, 3);
  assert.equal(validatePlaybookParams('travel', { intent: 'dry_shore', near: p(1, 63, 1) }).route, 'safe');
  assert.equal(validatePlaybookParams('travel', { intent: 'retreat_home', baseAnchor: p(10, 64, 10) }).route, 'safe');
  assert.equal(validatePlaybookParams('travel', { intent: 'surface' }).route, 'wilderness');
  assert.equal(validatePlaybookParams('travel', { intent: 'level', level: { y: 16 } }).intent, 'level');
  assert.equal(validatePlaybookParams('travel', { intent: 'overland', overland: { x: 30, z: -10 } }).intent, 'overland');

  const tr = validatePlaybookParams('transfer', {
    mode: 'sort', categories: { building: p(1, 64, 1), valuables: 'Treasury', food: { pos: p(2, 64, 1), label: 'Food', items: ['bread'] } },
    items: ['coal', { item: 'iron_ingot', count: 16 }], avoidHeading: { dx: 1, dz: 0 },
  });
  assert.deepEqual([tr.categories.building, tr.categories.valuables, tr.categories.food.items], [{ pos: p(1, 64, 1) }, { label: 'Treasury' }, ['bread']]);
  assert.equal(validatePlaybookParams('transfer', { mode: 'give', player: 'Alex', toPlayer: 'Alex', freeSlots: 2, minEmptySlots: 2, pos: p(1, 64, 1), chest: p(1, 64, 1) }).toPlayer, 'Alex');

  assert.equal(validatePlaybookParams('sustain', { needs: ['auto', 'nether_prep'], tool: 'iron_pickaxe', maxCrafts: 0, minDurability: 5 }).toolItem, 'iron_pickaxe');
  assert.equal(validatePlaybookParams('produce', { method: 'smelt', input: 'raw_iron', furnacePos: p(1, 64, 0), fuel: 'coal' }).stationPos.x, 1);

  const pl = validatePlaybookParams('place', {
    cells: [{ pos: p(1, 64, 1), normal: p(0, 1, 0), block: 'obsidian', item: 'obsidian', posture: 'sneak', want: { block: 'obsidian', props: { lit: false }, portalFrame: [p(1, 65, 1)], window: false, targetProps: { open: true } } }],
  });
  assert.equal(pl.cells[0].want.portalFrame.length, 1);
  assert.equal(validatePlaybookParams('place', { mode: 'level', origin: p(0, 64, 0), size: { x: 4, z: 4 }, targetY: 64 }).mode, 'level');
  assert.equal(validatePlaybookParams('place', { mode: 'clear', box: { min: p(0, 64, 0), max: p(2, 65, 2) } }).mode, 'clear');
  assert.equal(validatePlaybookParams('place', { mode: 'fluid', origin: p(1, 63, 1), action: 'infinite_water', fluid: 'water' }).fluid, 'water');

  const tdArea = validatePlaybookParams('tend', { action: 'plant', area: { origin: p(1, 63, 2), size: { x: 5, z: 5 } }, waterCenter: p(3, 63, 4) });
  assert.deepEqual([tdArea.radius, tdArea.area.max], [4, p(5, 63, 6)]);
  assert.equal(validatePlaybookParams('tend', { action: 'breed', entityIds: [1, 2], cooldowns: [{ entityId: 1, readyAfter: 999, mateId: 2 }] }).cooldowns[0].mateId, 2);

  for (const [book, badParams] of [
    ['survey', { kind: 'blocks', siteSize: '9x9' }], ['survey', { kind: 'blocks', deathPos: p(0, 64, 0) }], ['survey', { kind: 'drops', deathPos: p(0, 64, 0), origin: p(0, 64, 0) }],
    ['survey', { kind: 'fluids', name: 'milk' }], ['survey', { yMin: 10, yMax: 0 }], ['survey', { kind: 'blocks', category: 'hostile' }],
    ['survey', { exposedOnly: 'bad' }], ['survey', { siteSize: 9, footprint: '8x8' }], ['survey', { names: [] }],
    ['gather', {}], ['gather', { item: 'coal', items: ['coal'] }], ['gather', { block: 'stone', blocks: ['stone'] }],
    ['gather', { item: 'coal', deathPos: p(0, 64, 0) }], ['gather', { recoverDrops: true, item: 'coal', deathPos: p(0, 64, 0), anchor: p(1, 64, 0) }],
    ['gather', { recoverDrops: true, item: '#ores' }], ['gather', { recoverDrops: true, item: 'coal', route: 'wilderness' }],
    ['gather', { quotas: { coal: 4 }, item: 'coal' }], ['gather', { item: 'coal', basis: 'stock' }], ['gather', { quotas: {} }],
    ['gather', { quotas: { coal: 1, 'minecraft:coal': 2 } }], ['gather', { item: 'leather', entityName: 'cow', workY: 64 }],
    ['gather', { item: 'coal', target: 4, net_gain: 4 }], ['gather', { item: 'coal', yMin: 20, yMax: 10 }],
    ['travel', {}], ['travel', { to: p(1, 64, 0), near: p(2, 64, 0) }], ['travel', { intent: 'level', surface: true }],
    ['travel', { to: p(1, 64, 0), home: p(0, 64, 0) }], ['travel', { intent: 'overland' }], ['travel', { intent: 'escort', to: p(1, 64, 0) }],
    ['travel', { intent: 'exact', player: 'Alex' }], ['travel', { to: p(1, 64, 0), workOp: 'dig' }], ['travel', { intent: 'retreat_home', near: p(0, 64, 0) }],
    ['travel', { intent: 'dry_shore', near: p(0, 63, 0), route: 'wilderness' }], ['travel', { to: p(1, 64, 0), route: 'safe', allowPillar: true }], ['travel', { player: 'bad user!' }],
    ['transfer', {}], ['transfer', { mode: 'give' }], ['transfer', { mode: 'restock' }], ['transfer', { mode: 'give', toPlayer: 'Alex', item: 'coal', items: ['coal'] }],
    ['transfer', { mode: 'give', toPlayer: 'Alex', categories: { food: 'Kitchen' } }], ['transfer', { mode: 'stash', items: [] }],
    ['transfer', { mode: 'make_room', avoidHeading: Infinity }], ['transfer', { mode: 'make_room', avoidHeading: { yaw: 0, x: 1 } }],
    ['transfer', { mode: 'make_room', avoidHeading: { x: 1, dz: 1 } }], ['transfer', { mode: 'make_room', avoidHeading: { yaw: Infinity } }],
    ['transfer', { mode: 'make_room', avoidHeading: { x: 0, z: 0 } }], ['transfer', { mode: 'sort', categories: { food: '' } }],
    ['sustain', { needs: [] }], ['sustain', { maxCrafts: -1 }], ['produce', {}], ['produce', { method: 'craft' }],
    ['place', { mode: 'fluid' }], ['place', { mode: 'fluid', pos: p(0, 63, 0), origin: p(0, 63, 0) }], ['place', { mode: 'fluid', pos: p(0, 63, 0), fluid: 'lava', action: 'infinite_water' }],
    ['place', { mode: 'clear', box: { min: p(0, 64, 0), max: p(1, 64, 1) }, origin: p(0, 64, 0) }], ['place', { mode: 'clear', box: { min: p(0, 64, 0), max: p(20, 80, 20) } }],
    ['place', { mode: 'level', origin: p(0, 319, 0), size: { x: 4, z: 4 } }], ['place', { mode: 'level', box: { min: p(0, 64, 0), max: p(31, 67, 31) }, targetY: 66 }],
    ['place', { cells: [] }], ['place', { cells: [{}] }], ['place', { cells: [{ pos: p(0, 64, 0) }] }], ['place', { mode: 'ignite', portalFrame: [] }],
    ['tend', { target: 'wheat', targets: ['wheat'] }], ['tend', { crop: 'wheat', crops: ['wheat'] }], ['tend', { action: 'plant', origin: p(0, 63, 0) }],
    ['tend', { action: 'breed', origin: p(0, 63, 0), size: { x: 2, z: 2 } }], ['tend', { action: 'plant', origin: p(0, 63, 0), size: { x: 2, z: 2 }, crops: ['wheat', 'carrots'] }],
    ['tend', { action: 'plant', origin: p(1, 63, 1), size: { x: 3, z: 3 }, waterCenter: p(0, 63, 0) }], ['tend', { action: 'plant', area: { min: p(0, 63, 0), max: p(2, 64, 2) } }],
    ['tend', { action: 'harvest', pos: p(1, 64, 0) }], ['tend', { action: 'harvest', openWindow: true }], ['tend', { action: 'breed', entityId: 1, entityIds: [1, 2] }],
    ['tend', { action: 'harvest', entityIds: [1] }], ['tend', { action: 'breed', entityIds: [1, 1] }], ['tend', { action: 'breed', cooldowns: [{ entityId: 1, readyAfter: 10, mateId: 1 }] }],
    ['tend', { action: 'breed', cooldowns: Array.from({ length: 65 }, (_, i) => ({ entityId: i + 1, readyAfter: 0 })) }],
  ]) {
    assert.throws(() => validatePlaybookParams(book, badParams), { code: ERROR_CODES.BAD_ARGUMENT }, `${book}:${JSON.stringify(badParams)}`);
  }
  assert.throws(() => validatePlaybookParams('nope', {}), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validatePlaybookParams('survey', {}, 2), { code: ERROR_CODES.BAD_ARGUMENT });

  for (const badInv of [null, {}, { code: 'x', playbook: 'survey' }, { code: 'x', params: {} }, { code: 'x', version: 1 }, { code: '   ' }]) {
    assert.throws(() => normalizeRunScriptInvocation(badInv), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  assert.deepEqual(normalizeRunScriptInvocation({ code: 'return 1' }), { mode: 'code', code: 'return 1', keyParts: ['code', 'return 1'] });
  const invA = normalizeRunScriptInvocation({ playbook: 'transfer', params: { mode: 'make_room', avoidHeading: { dx: 1, dz: -0 } } });
  const invB = normalizeRunScriptInvocation({ playbook: 'transfer', version: 1, params: { avoidHeading: { x: 1, z: 0 }, mode: 'make_room' } });
  assert.deepEqual(invA, invB);
});

test('core/box/mining/container helpers: decodeBox, peel safety, variant sigs, durability, receipts & moveSegmented', async () => {
  const world = new Map([
    ['2,64,2', 'stone'], ['2,65,2', 'stone'], ['3,64,2', 'stone'], ['3,65,2', 'stone'], ['4,64,2', 'iron_ore'],
    ['4,64,1', 'bedrock'], ['4,64,3', 'bedrock'], ['4,65,2', 'bedrock'], ['3,64,1', 'bedrock'], ['3,64,3', 'bedrock'], ['3,65,1', 'bedrock'], ['3,65,3', 'bedrock'],
    ['1,64,4', 'coal_ore'], ['2,64,4', 'lava'], ['0,64,4', 'coal_ore'], ['0,65,4', 'water'], ['1,64,0', 'coal_ore'], ['1,63,0', 'water'], ['0,64,0', 'coal_ore'], ['0,65,0', 'sand'],
  ]);
  const grid = decodeBox(encodeBox(p(0, 63, 0), p(4, 66, 4), (x, y, z) => world.get(`${x},${y},${z}`) ?? (y === 63 ? 'stone' : 'air')));
  assert.deepEqual(
    [grid.at(4, 64, 2), isSafeToBreak(grid, 4, 64, 2), isSafeToBreak(grid, 1, 64, 4), isSafeToBreak(grid, 0, 64, 4), isSafeToBreak(grid, 1, 64, 0), isSafeToBreak(grid, 0, 64, 0), isSafeToBreak(grid, 4, 65, 2)],
    ['iron_ore', true, false, false, true, false, false],
  );
  const air = findReachableAir(grid, { x: 0.5, y: 64, z: 2.5 });
  assert.deepEqual(findPeelChain(grid, { x: 0.5, y: 64, z: 2.5 }, air, 4, 64, 2), [p(2, 64, 2), p(3, 64, 2), p(4, 64, 2)]);
  assert.deepEqual(findPeelChain(grid, { x: 0.5, y: 64, z: 2.5 }, air, 1, 64, 4), []);

  const core = globalThis.__CORE_HELPERS;
  const sigA = core.itemVariantSig({ name: 'minecraft:iron_pickaxe', enchants: [{ name: 'unbreaking', lvl: 2 }, { name: 'efficiency', lvl: 3 }], damage: 10 });
  const sigB = core.itemVariantSig({ name: 'iron_pickaxe', enchants: [{ id: 'efficiency', level: 3 }, { id: 'unbreaking', level: 2 }], damage: 10 });
  assert.equal(sigA, sigB);
  assert.equal(core.matchesItemVariant({ name: 'iron_pickaxe', damage: 11 }, 'iron_pickaxe', sigA), false);
  assert.deepEqual([core.durabilityLeft({ name: 'iron_pickaxe', damage: 240 }), core.durabilityLeft({ name: 'golden_boots', durabilityUsed: 90 }), core.durabilityLeft({ name: 'flint_and_steel', nbt: { value: { Damage: { value: 60 } } } }), core.durabilityLeft({ name: 'cobblestone' })], [10, 1, 4, Infinity]);
  assert.deepEqual(core.runtimePoint({ runtimeCtx: { snapshot: { home: { pos: p(5, 64, 5), dimension: 'overworld' } } } }, { dimension: 'overworld' }, 'home'), p(5, 64, 5));
  assert.equal(core.runtimePoint({ runtimeCtx: { snapshot: { home: { pos: p(5, 64, 5), dimension: 'the_nether' } } } }, { dimension: 'overworld' }, 'home'), null);

  const helpers = createHelpers(null);
  assert.equal(helpers.classifyReceipt, classifyReceipt);
  assert.equal(helpers.classifyReceipt({ status: 'blocked', reason: 'paused_by_reflex', wholeCallNotSent: true }).canContinue, true);
  for (const r of [{ effects: 'unknown' }, { dispatch: 'inDoubt' }, { cursorUnknown: true }, { fenced: true }, { dispatch: 'sent', confirmed: false }]) {
    assert.equal(helpers.classifyReceipt(r).canContinue, false);
  }
  let calls = 0;
  const partialR = { status: 'partial', effects: 'partial', reason: 'paused_by_reflex' };
  assert.equal(await helpers.retryOnReflexPause(async () => (++calls, partialR)), partialR);
  assert.equal(calls, 1);

  let emits = 0;
  const ctx = { emit: async () => (++emits, ok({ sent: true })) };
  assert.equal(await helpers.narrate(ctx, 'k', '先探路。'), null);
  assert.equal(emits, 0);
  for (const id of ['gather', 'place', 'produce', 'sustain', 'tend', 'transfer', 'travel']) {
    const src = readFileSync(resolve(`src/runner/playbooks/${id}.js`), 'utf8');
    assert.equal(/\bnarrate\s*\(/.test(src), false, `${id}.js must emit zero template narrations`);
  }

  const dirtyMc = {
    observe: async () => ({ id: 3, inventoryStart: 27, cursor: { name: 'coal', count: 1 } }),
    use: async () => ok({ window: { id: 3 } }),
    window: async ({ action }) => (assert.equal(action, 'close'), blocked('window_stale')),
  };
  const winRes = await createHelpers(dirtyMc).withContainerWindow(p(1, 64, 0), { approach: false }, () => assert.fail('dirty cursor'));
  assert.deepEqual([winRes.closeUnconfirmed, winRes.closeEffects], [true, 'unknown']);

  const hops = [];
  const segMc = {
    observe: async () => ({ pos: p(0, 64, 0) }),
    move: async (args) => (hops.push(args), hops.length === 1 ? { status: 'partial', effects: 'partial', reached: true, pos: args.to, edits: { broken: 2, placed: 1 } } : ok({ reached: true, pos: args.to, edits: { broken: 1, placed: 0 } })),
    control: async () => assert.fail('must never call blind mc.control'),
  };
  const segRes = await createHelpers(segMc).moveSegmented(p(10, 64, 0), { segmentDist: 5, maxBreak: 5, maxPlace: 2, snap: { pos: p(0, 64, 0) } });
  assert.deepEqual([segRes.reached, segRes.effects, segRes.edits, hops[1].maxBreak, hops[1].maxPlace], [true, 'partial', { broken: 3, placed: 1 }, 3, 1]);
});

test('craft-helpers: makeCraftPlan resolves multi-step chains, gates ingredients, and reports escalation reasons', () => {
  const { makeCraftPlan } = globalThis.__CRAFT_HELPERS;
  const pickPlan = makeCraftPlan('wooden_pickaxe', 1, { oak_log: 3 }, { allowTable: true, placeTable: true });
  assert.ok(pickPlan.steps?.some((s) => s.place === 'crafting_table') && pickPlan.steps.at(-1).item === 'wooden_pickaxe');
  assert.equal(makeCraftPlan('wooden_pickaxe', 1, { oak_planks: 4, stick: 2 }, { allowTable: false, placeTable: false }).reason, 'needs_crafting_table');
  assert.equal(makeCraftPlan('diamond_pickaxe', 1, { diamond: 3, stick: 2 }, { table: true, isIngredientAllowed: (ing) => ing !== 'diamond' }).steps, undefined);
  assert.equal(makeCraftPlan('iron_ingot', 1, { raw_iron: 1 }, { placeFurnace: false, smelting: (n, d) => n === 'iron_ingot' ? [{ smelt: { input: 'raw_iron' }, ingredients: { raw_iron: d }, yield: 1 }] : [] }).reason, 'no_furnace_found');
  assert.equal(makeCraftPlan('wooden_pickaxe', 1, { oak_log: 3 }, { allowTable: true, placeTable: true, maxSteps: 2 }).reason, 'dependency_budget_exhausted');
  assert.deepEqual(makeCraftPlan('stick', 16, { oak_planks: 16 }, { maxBatch: 2 }).steps.map((s) => s.count), [2, 2]);
});

test('survey: separates container states, approaches inspect targets with safe route, and filters fluids/villagers', async () => {
  const chest = p(1, 64, 0), barrel = p(2, 64, 0), farChest = p(40, 64, 0), furnace = p(3, 64, 0);
  const blocks = [{ block: 'chest', pos: chest }, { block: 'barrel', pos: barrel }, { block: 'furnace', pos: furnace }];
  const cached = { pos: chest, stale: true, updatedAt: 40, items: [{ name: 'apple', count: 7, nbt: 'secret' }] };
  const opened = [], closed = [];
  let at;
  const mc = {
    find: async ({ name, names = [name] }) => names.includes('#stations') ? blocks : blocks.filter((b) => names.includes(b.block)),
    observe: async ({ what }) => what === 'containers' ? { containers: [cached] }
      : what === 'window' ? { id: 3, windowGeneration: 4, type: 'generic_9x3', inventoryStart: 27, inventoryStateStale: at === barrel, containerSlots: [] }
        : { pos: p(0.5, 64, 0.5) },
    use: async (a) => (opened.push(a), at = a.aim.pos, ok({ window: { id: 3, generation: 4 } })),
    window: async (a) => (closed.push(a), ok()),
    move: async () => assert.fail('within reach needs no move'),
  };
  const r1 = await runPb('survey', { target: '#containers', inspect: false }, mc);
  assert.deepEqual([r1.candidates.map((c) => c.contents), opened.length], [['cached_stale', 'never_inspected'], 0]);
  assert.doesNotMatch(JSON.stringify(r1), /apple|secret/);

  cached.stale = false;
  const r2 = await runPb('survey', { target: '#containers', inspect: true }, mc);
  assert.deepEqual([r2.candidates.map((c) => c.contents), r2.candidates[1].inspectReason, closed.length], [['inspected_empty', 'never_inspected'], 'contents_unobserved', 2]);

  const moves = [];
  let pos = p(0.5, 64, 0.5);
  const inspectMc = {
    observe: async ({ what }) => what === 'state' ? { pos } : what === 'containers' ? { containers: [] }
      : { id: 5, windowGeneration: 1, type: 'generic_9x3', inventoryStart: 27, inventoryStateStale: false, containerSlots: [{ slot: 0, name: 'coal', count: 12 }] },
    find: async () => [{ block: 'chest', pos: p(10, 64, 0) }, { block: 'chest', pos: farChest }],
    move: async (a) => (moves.push(a), pos = p(9.5, 64, 0.5), ok({ reached: true, pos })),
    use: async () => ok({ window: { id: 5, generation: 1 } }),
    window: async () => ok(),
  };
  const r3 = await runPb('survey', { kind: 'containers', radius: 16, inspect: true }, inspectMc);
  assert.deepEqual([moves[0].route, r3.candidates.find((c) => c.pos.x === 10).contents, r3.candidates.find((c) => c.pos.x === 40).inspectReason], ['safe', 'inspected_nonempty', 'out_of_radius']);

  const fluidQueries = [];
  const worldMc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5) }),
    find: async (args) => {
      if (args.kind === 'entities') return [{ id: 72, name: 'villager', category: 'passive', pos: p(2, 64, 0) }];
      fluidQueries.push(args);
      const all = [{ pos: p(0, 63, 3), block: 'water', props: { level: 0 } }, { pos: p(1, 63, 3), block: 'water', props: { level: 5 } }];
      return args.props?.level !== undefined ? all.filter((m) => m.props.level === args.props.level) : all;
    },
  };
  const fl = await runPb('survey', { kind: 'fluids', name: 'water', radius: 10 }, worldMc);
  assert.deepEqual([fluidQueries[0].props, fl.candidates.map((c) => c.pos)], [{ level: 0 }, [p(0, 63, 3)]]);
  assert.equal((await runPb('survey', { kind: 'villagers' }, worldMc)).candidates[0].entityId, 72);
});

test('travel: retreat_home, missing_home, journey budgets, swim linearity, timeout scaling & live range check', async () => {
  const home = p(162, 65, 0), moves = [];
  let here = p(0, -56, 0), first = true;
  const mc = {
    observe: async () => ({ pos: here, dimension: 'overworld' }),
    move: async (args) => {
      moves.push(validateCapabilityArgs('mc.move', args));
      if (args.surface && first) { first = false; return blocked('paused_by_reflex'); }
      if (args.surface) { here = p(1, 65, 0); return ok({ reached: true, pos: here, edits: { broken: 2, placed: 1 } }); }
      if (args.overland) { here = p(156, 65, 0); return ok({ reached: true, pos: here, edits: { broken: 1, placed: 0 } }); }
      here = args.to;
      return ok({ reached: true, pos: here });
    },
  };
  const ctx = { runtimeCtx: { snapshot: { home: { pos: home, dimension: 'minecraft:overworld' } } } };
  const ret = await runPb('travel', { intent: 'retreat_home', route: 'wilderness', maxBreak: 3, maxPlace: 1 }, mc, ctx);
  assert.deepEqual([ret.reached, ret.edits, moves.map((m) => [m.maxBreak, m.maxPlace])], [true, { broken: 3, placed: 1 }, [[3, 1], [3, 1], [1, 0], [0, 0]]]);
  ctx.runtimeCtx.snapshot.home.dimension = 'the_nether';
  assert.equal((await runPb('travel', { intent: 'retreat_home' }, mc, ctx)).reason, 'missing_home');

  const zeroMoves = [];
  const zeroMc = { observe: async () => ({ pos: p(0, -56, 0) }), move: async (a) => (zeroMoves.push(a), blocked('break_budget_exhausted')) };
  const zRes = await runPb('travel', { intent: 'surface', maxBreak: 0, maxPlace: 0 }, zeroMc);
  assert.deepEqual([zRes.reason, zeroMoves[0].maxBreak, zeroMoves[0].maxPlace], ['break_budget_exhausted', 0, 0]);
  const legacyMc = { observe: async () => ({ pos: p(0, -56, 0) }), move: async ({ to }) => ok({ reached: true, pos: { x: to.x, y: to.y, z: to.z } }) };
  assert.equal((await runPb('travel', { intent: 'surface' }, legacyMc)).reason, 'unsupported_goal');

  const caps = [];
  let lvlPos = p(0, -56, 0);
  const lvlMc = {
    observe: async () => ({ pos: lvlPos }),
    move: async (a) => {
      caps.push([a.maxBreak, a.maxPlace]);
      if (caps.length === 1) { lvlPos = p(4, -46, 0); return { status: 'partial', effects: 'partial', reason: 'edit_budget', pos: lvlPos, edits: { broken: 32, placed: 0 } }; }
      lvlPos = p(8, -36, 0);
      return ok({ reached: true, pos: lvlPos, edits: { broken: 1, placed: 0 } });
    },
  };
  const lvlRes = await runPb('travel', { intent: 'level', level: { y: -36 }, maxBreak: 40, maxPlace: 0 }, lvlMc);
  assert.deepEqual([lvlRes.reached, lvlRes.effects, caps, lvlRes.edits], [true, 'partial', [[40, 0], [8, 0]], { broken: 33, placed: 0 }]);

  const shortMc = { observe: async () => ({ pos: p(0, 64, 0) }), move: async () => ok({ reached: true, edits: { broken: 0, placed: 0 } }) };
  assert.equal((await runPb('travel', { to: p(3, 64, 0), range: 1.5 }, shortMc)).reason, 'out_of_reach');

  const tCalls = [];
  let tPos = p(0, 64, 0);
  const scaleMc = { observe: async () => ({ pos: tPos, dimension: 'overworld' }), move: async (a) => (tCalls.push(a), tPos = p(110, 64, 0), ok({ reached: true, pos: tPos })) };
  await runPb('travel', { mode: 'return', intent: 'retreat_home', home: p(110, 64, 0) }, scaleMc);
  assert.ok(tCalls[0].timeoutMs >= 45_000 && tCalls[0].timeoutMs <= 90_000);

  // Part4 #23: swim linear <= segmentDist waypoints, budget decrement & safe zero-edit enforcement
  let swimPos = p(0, 62, 0);
  const swimCalls = [];
  const swimMc = {
    observe: async (o) => (validateMc('observe', o), { pos: { ...swimPos }, oxygen: 20, inventory: {} }),
    move: async (o) => { const v = validateMc('move', o); swimCalls.push(v); swimPos = { ...v.to }; return ok({ reached: true, pos: { ...swimPos }, edits: { broken: 1, placed: 1 } }); },
    wait: async () => ok(),
  };
  const swimWild = await runPb('travel', { mode: 'swim', to: p(36, 62, 0), segmentDist: 12, route: 'wilderness', maxBreak: 5, maxPlace: 3 }, swimMc);
  assert.deepEqual([swimWild.status, swimCalls.map((c) => c.to), swimCalls.map((c) => [c.maxBreak, c.maxPlace]), swimWild.edits], ['ok', [p(12, 62, 0), p(24, 62, 0), p(36, 62, 0)], [[5, 3], [4, 2], [3, 1]], { broken: 3, placed: 3 }]);

  const safeSwimCalls = [];
  const safeSwimMc = {
    observe: async () => ({ pos: p(0, 62, 0), oxygen: 20, inventory: {} }),
    move: async (o) => (safeSwimCalls.push(validateMc('move', o)), ok({ reached: true, pos: o.to, edits: { broken: 0, placed: 0 } })),
    wait: async () => ok(),
  };
  await PLAYBOOK_MODULES.travel.run({ mode: 'swim', to: p(8, 62, 0), route: 'safe', maxBreak: 5, maxPlace: 3 }, { mc: safeSwimMc, helpers: createHelpers(safeSwimMc, {}), budget });
  assert.deepEqual([safeSwimCalls[0].maxBreak, safeSwimCalls[0].maxPlace], [0, 0]);
});

test('gather: stock quotas, tool tier guard, drop recovery, mob pickup, flora fast-path & static guards', async () => {
  const inv = { raw_iron: 64, raw_gold: 64, diamond: 31, iron_pickaxe: 1 };
  const qMc = { observe: async () => ({ pos: p(0.5, -50, 0.5), inventory: { ...inv }, emptySlots: 20 }), find: async () => [] };
  assert.deepEqual((await runPb('gather', { quotas: { raw_iron: 64, raw_gold: 64, diamond: 32 }, basis: 'stock' }, qMc)).remainingByItem, { raw_iron: 0, raw_gold: 0, diamond: 1 });
  inv.diamond++;
  assert.equal((await runPb('gather', { quotas: { raw_iron: 64, raw_gold: 64, diamond: 32 }, basis: 'stock' }, qMc)).status, 'ok');

  let crafted = 0;
  const obsMc = {
    observe: async ({ what }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { iron_pickaxe: 1, diamond: 6 }, emptySlots: 20, food: 20 } : { playerSlots: [{ slot: 9, name: 'iron_pickaxe', damage: 10 }] },
    find: async () => [], window: async () => (++crafted, ok()),
  };
  const obs = await runPb('gather', { item: 'obsidian', net_gain: 1, allowToolCraft: true }, obsMc);
  assert.deepEqual([obs.needed_tool, obs.minToolTier, crafted], ['diamond_pickaxe', 4, 0]);

  const worn = { slot: 9, name: 'iron_pickaxe', count: 1, damage: 249, maxStackSize: 1 };
  const spare = { slot: 0, name: 'iron_pickaxe', count: 1, damage: 10, maxStackSize: 1 };
  const gInv = { iron_pickaxe: 1, diamond: 7 };
  let open = false, borrowed = false, equipped = false, mined = false;
  const toolMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: p(0.5, -50, 0.5), inventory: { ...gInv }, emptySlots: 30 };
      if (what === 'containers') return { containers: [{ pos: p(1, -50, 0), containerType: 'chest', items: [spare] }] };
      if (what === 'blocks') return { blocks: positions.map((pos) => ({ pos, state: 'known', block: posKey(pos) === '2,-50,0' && !mined ? 'deepslate_diamond_ore' : 'air' })) };
      return { id: open ? 4 : 0, inventoryStart: open ? 27 : 9, isPlayerInventory: !open, playerSlots: [worn, ...(borrowed ? [{ ...spare, slot: 10, windowSlot: open ? 28 : 10 }] : [])], containerSlots: open && !borrowed ? [spare] : [] };
    },
    find: async (a) => a.kind === 'blocks' && a.names?.includes('deepslate_diamond_ore') && !mined ? [{ pos: p(2, -50, 0), block: 'deepslate_diamond_ore' }] : [],
    move: async ({ work }) => ok({ reached: true, pos: p(0.5, -50, 0.5), ...(work && { coveredIds: work.targets.map(posKey) }) }),
    use: async () => (open = true, ok({ window: { id: 4 } })),
    window: async ({ action }) => action === 'close' ? (open = false, ok()) : (borrowed = true, gInv.iron_pickaxe++, ok({ changedSlots: [{ slot: 0, before: spare, after: null }, { slot: 28, before: null, after: spare }] })),
    equip: async () => (equipped = true, ok({ equipped: true })),
    dig: async () => (mined = true, gInv.diamond++, ok({ broken: true })),
  };
  const gRun = (checkpoint) => runPb('gather', { quotas: { diamond: 1 }, basis: 'net_gain', allowToolCraft: false, minDurability: 10 }, toolMc, {
    runtimeCtx: { checkpoint }, get tactical() { return { tools: { bestPickaxe: 'iron_pickaxe', bestTier: 'iron', remainingUses: equipped ? 240 : 1 } }; },
  });
  const wornRes = await gRun();
  assert.deepEqual([wornRes.reason, wornRes.recovery.playbook, wornRes.recovery.params.maxCrafts], ['needs_tool', 'sustain', 0]);
  assert.equal((await runPb('sustain', wornRes.recovery.params, toolMc)).status, 'ok');
  const resumed = await gRun({ bookState: wornRes.bookState, confirmed: wornRes.confirmedByItem });
  assert.deepEqual([resumed.status, resumed.confirmedByItem.diamond], ['ok', 1]);

  let picked = false, swept = false;
  const recMc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), dimension: 'overworld', inventory: picked ? { diamond_pickaxe: 1 } : {} }),
    find: async ({ kind }) => kind === 'drops' ? [{ id: 77, item: 'diamond_pickaxe', count: 1, pos: p(2, 64, 0), spawnSeq: 1 }] : [],
    move: async ({ entityId }) => entityId === 77 ? (picked = true, ok({ reached: true, collected: true, obtained: 1, pos: p(2, 64, 0) })) : blocked('no_stance'),
  };
  assert.equal((await runPb('gather', { recoverDrops: true, items: ['diamond_pickaxe'] }, recMc)).confirmedByItem.diamond_pickaxe, 1);

  const sweepMoves = [];
  const tailMc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), inventory: swept ? { raw_iron: 2, stone_pickaxe: 1 } : { stone_pickaxe: 1 }, equipment: { hand: { name: 'stone_pickaxe', durability: 100, maxDurability: 131 } } }),
    find: async ({ kind, radius }) => kind === 'drops' ? (radius <= 14 ? [{ id: 99, item: 'raw_iron', count: 2, pos: p(3, 64, 0) }] : []) : [{ block: 'iron_ore', pos: p(12, 64, 0), count: 1 }],
    equip: async () => ok(),
    move: async (a) => (sweepMoves.push(a), a.entityId === 99 ? (swept = true, ok({ reached: true, collected: true, pos: p(3, 64, 0) })) : blocked('search_budget')),
  };
  assert.equal((await runPb('gather', { item: 'raw_iron', count: 2 }, tailMc)).confirmed, 2);
  assert.ok(sweepMoves.some((m) => m.entityId === 99));

  const mobInv = { leather: 0 };
  let drop = null, dropReady = false;
  const mobMc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), inventory: { ...mobInv } }),
    find: async ({ kind }) => kind === 'drops' ? (drop ? [drop] : []) : [{ id: 11, category: 'passive', name: 'cow', pos: p(1, 64, 0) }, { id: 12, category: 'player', pos: p(2, 64, 0) }],
    attack: async ({ entityId }) => (assert.equal(entityId, 11), dropReady && (drop = { id: 7, item: 'leather', pos: p(1, 64, 0) }), ok({ killed: true })),
    move: async () => (drop = null, mobInv.leather++, ok({ collected: true, reached: true, obtained: 1 })),
  };
  assert.equal((await runPb('gather', { entityName: 'cow', item: 'leather', net_gain: 1 }, mobMc)).confirmed, 0);
  dropReady = true;
  assert.equal((await runPb('gather', { entityId: 11, item: 'leather', net_gain: 1 }, mobMc)).confirmedByItem.leather, 1);

  const floraDigs = [];
  const floraMc = { observe: async () => ({ pos: p(0.5, 64, 0.5), inventory: {} }), find: async () => [{ pos: p(1, 64, 0), block: 'grass' }], dig: async (a) => (floraDigs.push(a), blocked('out_of_reach')) };
  assert.equal((await runPb('gather', { item: 'wheat_seeds', net_gain: 1, collectDrops: false }, floraMc)).reason, 'out_of_reach');
  assert.deepEqual([floraDigs.length, floraDigs[0].autoApproach], [1, true]);

  const gatherSrc = readFileSync(resolve('src/runner/playbooks/gather.js'), 'utf8');
  const coreSrc = readFileSync(resolve('src/runner/playbooks/core-helpers.js'), 'utf8');
  assert.ok(!gatherSrc.includes('unstable_dig_stance') && gatherSrc.includes('findPeelChain') && !coreSrc.includes('opts.timeoutMs ?? 3500'));
});

test('gather: wall-occluded peeling, workY/water guard, empty coverage, nav-edit quota & cumulative break cap', async () => {
  const peelWorld = new Map([['0,64,0', 'air'], ['0,65,0', 'air'], ['1,64,0', 'stone'], ['2,64,0', 'stone'], ['3,64,0', 'iron_ore']]);
  const blockAt = (x, y, z) => peelWorld.get(`${x},${y},${z}`) ?? 'stone';
  const peelInv = { stone_pickaxe: 1, raw_iron: 0 }, dugOrder = [];
  const peelMc = {
    observe: async (o) => {
      validateMc('observe', o);
      if (o.what === 'state') return { pos: p(0.5, 64, 0.5), yaw: 0, emptySlots: 20, inventory: { ...peelInv }, heldItem: 'stone_pickaxe' };
      if (o.what === 'window') return { playerSlots: [{ slot: 36, name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: 0 }] };
      if (o.what === 'box') return encodeBox(o.min, o.max, blockAt);
      return { blocks: (o.positions ?? []).map((pos) => ({ pos, state: 'known', block: blockAt(pos.x, pos.y, pos.z) })) };
    },
    find: async ({ kind }) => kind === 'blocks' && peelWorld.get('3,64,0') === 'iron_ore' ? [{ pos: p(3, 64, 0), name: 'iron_ore', block: 'iron_ore', dist: 2.5 }] : [],
    equip: async (o) => (validateMc('equip', o), ok({ equipped: true, item: o.item })),
    move: async (o) => (validateMc('move', o), ok({ reached: true, pos: p(0.5, 64, 0.5), coveredIds: ['3,64,0'] })),
    dig: async (o) => {
      validateMc('dig', o);
      const k = posKey(o.pos), cur = blockAt(o.pos.x, o.pos.y, o.pos.z);
      if (k === '3,64,0' && (blockAt(1, 64, 0) !== 'air' || blockAt(2, 64, 0) !== 'air')) return blocked('occluded', { occluderPos: p(1, 64, 0) });
      dugOrder.push(k); peelWorld.set(k, 'air'); if (cur === 'iron_ore') peelInv.raw_iron++;
      return ok({ dispatch: 'sent', dug: true, broken: true, block: cur, pos: o.pos });
    },
    say: async () => ok(),
  };
  assert.equal((await runPb('gather', { item: 'raw_iron', count: 1, collectDrops: false, maxBreakBudget: 10 }, peelMc)).status, 'ok');
  assert.deepEqual(dugOrder, ['1,64,0', '2,64,0', '3,64,0']);

  const dMoves = [];
  const dSnap = { dimension: 'overworld', pos: p(0.5, 64, 0.5), health: 20, food: 20, emptySlots: 20, inventory: [{ name: 'iron_pickaxe', count: 1, slot: 36 }], equipment: { hand: 'iron_pickaxe' } };
  const dMc = {
    observe: async ({ what, positions }) => what === 'state' ? dSnap : { blocks: (positions ?? []).map((pos) => ({ pos, state: 'known', block: pos.y === 65 ? 'water' : pos.y === 64 ? 'iron_ore' : 'stone' })) },
    find: async () => ({ status: 'ok', effects: 'confirmed', matches: [{ pos: p(2, 64, 0), block: 'iron_ore' }, { pos: p(3, 64, 0), block: 'iron_ore' }] }),
    move: async (a) => (dMoves.push(a), a.level ? (a.route === 'safe' ? blocked('no_path', { reached: false, pos: dSnap.pos }) : (dSnap.pos = p(0.5, a.level.y, 0.5), ok({ reached: true, pos: dSnap.pos }))) : ok({ reached: true, pos: dSnap.pos, coveredIds: ['2,64,0', '3,64,0'] })),
    dig: async () => blocked('insufficient_air', { broken: false }),
  };
  const dRes = await runPb('gather', { block: 'iron_ore', count: 2, workY: 16, maxRetries: 1 }, dMc, { tactical: { terrain: { mode: 'enclosed' }, hazards: { feetHazard: null } } });
  assert.ok(dMoves.some((m) => m.level?.y === 16) && dMoves.some((m) => m.maxPlace > 0));
  assert.ok(dRes.bookState.failedClusters.includes('2,64,0') || ['hazard_or_unreachable_cell', 'insufficient_air'].includes(dRes.reason));

  const emptyCells = [2, 3, 15, 16].map((x) => p(x, 64, 0));
  const emptyMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { iron_pickaxe: 1 }, emptySlots: 30 }
      : what === 'window' ? { playerSlots: [{ slot: 36, name: 'iron_pickaxe' }] }
        : { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'coal_ore' })) },
    find: async ({ kind }) => kind === 'blocks' ? emptyCells.map((pos) => ({ pos, block: 'coal_ore' })) : [],
    move: async () => ok({ reached: true, pos: p(0.5, 64, 0.5), selected: null, coveredIds: [] }),
    dig: async () => assert.fail('must not dig when coveredIds is empty'),
  };
  const emptyRes = await runPb('gather', { item: 'coal', net_gain: 1, route: 'safe', maxRetries: 1 }, emptyMc);
  assert.deepEqual([emptyRes.status, emptyRes.reason, emptyRes.attempts], ['escalate', 'no_stance', 2]);

  let navCoal = 0, searches = 0;
  const navMc = {
    observe: async ({ what }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { iron_pickaxe: 1, coal: navCoal } } : { playerSlots: [{ slot: 36, name: 'iron_pickaxe' }] },
    find: async () => (++searches, [{ pos: p(3, 64, 0), block: 'coal_ore' }]),
    move: async ({ route }) => route === 'safe' ? blocked('no_path', { reached: false, pos: p(0.5, 64, 0.5) })
      : (navCoal++, { status: 'partial', effects: 'partial', reached: false, pos: p(2.5, 64, 0.5), coveredIds: [], edits: { broken: 1, placed: 0 } }),
    dig: async () => assert.fail('quota already met by navigation edit'),
  };
  const navRes = await runPb('gather', { quotas: { coal: 1 }, route: 'wilderness' }, navMc);
  assert.deepEqual([navRes.status, navRes.confirmed, searches, navRes.bookState.blocksBrokenUsed], ['ok', 1, 1, 1]);

  const capInv = { iron_pickaxe: 1, coal: 0 };
  const capMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { ...capInv }, emptySlots: 20 }
      : what === 'window' ? { playerSlots: [{ slot: 36, name: 'iron_pickaxe' }] }
        : { blocks: positions.map((pos) => ({ pos, state: 'known', block: pos.x === 2 ? 'coal_ore' : 'air' })) },
    find: async ({ kind }) => kind === 'blocks' ? [{ pos: p(2, 64, 0), block: 'coal_ore' }] : [],
    move: async ({ work }) => ok({ reached: true, pos: p(1.5, 64, 0.5), coveredIds: work.targets.map(posKey) }),
    dig: async () => (capInv.coal++, ok({ broken: true })),
  };
  const capRes = await runPb('gather', { block: 'coal_ore', net_gain: 2, maxBreakBudget: 2, collectDrops: false, route: 'safe' }, capMc, { runtimeCtx: { checkpoint: { bookState: { blocksBrokenUsed: 1 } } } });
  assert.deepEqual([capRes.reason, capRes.confirmed, capRes.bookState.blocksBrokenUsed], ['break_budget_exhausted', 1, 2]);
});

test('produce: dependency opt-out, coal-over-charcoal recipe, partial craft, in-furnace smelt, no_fuel & hopper/chest guards', async () => {
  const wCalls = [];
  const tInv = { coal: 8, stick: 8, oak_log: 16 };
  const torchMc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), inventory: { ...tInv } }),
    find: async ({ kind }) => kind === 'recipes' ? [{ yield: 4, requiresTable: false, cost: { charcoal: 1, stick: 1 } }, { yield: 4, requiresTable: false, cost: { coal: 1, stick: 1 } }] : [],
    window: async (a) => (wCalls.push(a), tInv.coal--, tInv.stick--, tInv.torch = (tInv.torch ?? 0) + 4, ok({ crafted: 4 })),
  };
  assert.equal((await runPb('produce', { method: 'craft', item: 'torch', count: 4 }, torchMc)).status, 'ok');
  assert.deepEqual(wCalls[0].recipe, { yield: 4, cost: { coal: 1, stick: 1 } });

  const optMc = { observe: async () => ({ pos: p(0, 64, 0), inventory: { oak_log: 4 } }), find: async () => [], window: async () => assert.fail('opt-out must not craft') };
  assert.equal((await runPb('produce', { method: 'craft', item: 'wooden_pickaxe', autoDependencies: false }, optMc)).status, 'escalate');

  let sticks = 0;
  const reps = [];
  const partMc = {
    observe: async () => ({ pos: p(0, 64, 0), inventory: { oak_planks: 64, stick: sticks } }),
    find: async () => ({ recipes: [{ yield: 4, ingredients: { oak_planks: 2 }, requiresTable: false }] }),
    window: async ({ count }) => (reps.push(count), sticks += (reps.length === 1 ? 1 : count) * 4, reps.length === 1 ? { status: 'partial', effects: 'partial' } : ok()),
  };
  const pRes = await runPb('produce', { method: 'craft', item: 'stick', count: 13, maxCraftBatch: 3 }, partMc);
  assert.deepEqual([pRes.status, pRes.confirmed, reps], ['ok', 16, [3, 3]]);

  let pollStep = 0;
  const smeltA = {
    observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0), inventory: {} }
      : what === 'window' ? (++pollStep <= 2
        ? { id: 7, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3, properties: { 0: 1200, 2: 100, 3: 200 }, containerSlots: [{ slot: 0, name: 'mutton', count: 3 }, { slot: 1, name: 'coal', count: 1 }], playerSlots: [] }
        : { id: 7, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3, properties: { 0: 800, 2: 0, 3: 200 }, containerSlots: [{ slot: 2, name: 'cooked_mutton', count: 3 }], playerSlots: [] })
        : { blocks: [{ pos: p(1, 63, 0), state: 'known', block: 'stone' }] },
    find: async ({ kind }) => kind === 'blocks' ? [{ pos: p(1, 64, 0), name: 'furnace', distance: 1 }] : [],
    use: async () => ok({ windowId: 7, windowGeneration: 1 }),
    window: async ({ action }) => action === 'quickMove' ? ok({ changedSlots: [{ slot: 2, before: { count: 3 }, after: { count: 0 } }] }) : ok(),
    wait: async () => ok(),
  };
  assert.equal((await runPb('produce', { method: 'smelt', input: 'mutton', count: 3, pollMs: 1, maxPolls: 5 }, smeltA)).confirmed, 3);

  let waits = 0, extracted = false;
  const smeltB = {
    observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0), inventory: {} }
      : what === 'window' ? { id: 8, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3, properties: { 0: 0, 2: 0, 3: 200 }, containerSlots: [{ slot: 0, name: 'mutton', count: 2 }, ...(!extracted ? [{ slot: 2, name: 'cooked_mutton', count: 1 }] : [])], playerSlots: [] }
        : { blocks: [{ pos: p(1, 63, 0), state: 'known', block: 'stone' }] },
    find: async ({ kind }) => kind === 'blocks' ? [{ pos: p(1, 64, 0), name: 'furnace', distance: 1 }] : [],
    use: async () => ok({ windowId: 8, windowGeneration: 1 }),
    window: async ({ action }) => action === 'quickMove' ? (extracted = true, ok({ changedSlots: [{ slot: 2, before: { count: 1 }, after: { count: 0 } }] })) : ok(),
    wait: async () => (++waits, ok()),
  };
  const noFuel = await runPb('produce', { method: 'smelt', input: 'mutton', count: 3, pollMs: 1, maxPolls: 20 }, smeltB);
  assert.ok(waits <= 3);
  assert.deepEqual([noFuel.confirmed, noFuel.reason], [1, 'no_fuel']);

  const belowMc = (stationBlock, belowState, belowBlock) => ({
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0, 64, 0), inventory: { raw_iron: 2, coal: 1 } }
      : { blocks: (positions ?? []).map((pos) => ({ pos, state: pos.y === 63 ? belowState : 'known', block: pos.y === 63 ? belowBlock : stationBlock })) },
    find: async () => [], use: async () => assert.fail('must reject unsafe/invalid station before opening'),
  });
  assert.equal((await runPb('produce', { method: 'smelt', input: 'raw_iron', stationPos: p(1, 64, 0) }, belowMc('furnace', 'known', 'hopper'))).reason, 'hopper_attached_furnace');
  assert.equal((await runPb('produce', { method: 'smelt', input: 'raw_iron', stationPos: p(1, 64, 0) }, belowMc('furnace', 'unloaded', 'air'))).reason, 'furnace_below_uncertain');
  assert.equal((await runPb('produce', { method: 'smelt', input: 'raw_iron', stationPos: p(1, 64, 0) }, belowMc('smoker', 'known', 'stone'))).reason, 'incompatible_furnace');
  assert.equal((await runPb('produce', { method: 'smelt', input: 'raw_iron', stationPos: p(1, 64, 0) }, belowMc('chest', 'known', 'stone'))).reason, 'invalid_station');
});

test('transfer: category routing, restock, bulk-junk filter, tunnel-seal pocket & window receipt certainty', async () => {
  const stones = p(1, 64, 0), treasure = p(2, 64, 0), kitchen = p(3, 64, 0);
  const cw = new ChestWorld(
    [{ name: 'cobblestone', count: 24 }, { name: 'diamond', count: 4 }, { name: 'bread', count: 6 }, { name: 'iron_pickaxe', count: 1 }],
    [{ pos: stones, slots: [] }, { pos: treasure, title: '{"text":"Treasury"}', slots: [] }, { pos: kitchen, slots: [{ slot: 0, name: 'bread', count: 2 }] }],
  );
  const categories = { building: stones, valuables: 'treasury' };
  const sorted = await runPb('transfer', { mode: 'sort', categories, keepItems: ['iron_pickaxe'] }, cw.mc);
  assert.deepEqual([sorted.status, sorted.confirmedByItem, sorted.chestByCategory], ['ok', { cobblestone: 24, diamond: 4, bread: 6 }, { building: stones, valuables: treasure, food: kitchen }]);
  assert.equal((await runPb('transfer', { mode: 'restock', categories, item: 'diamond', count: 2 }, cw.mc)).moved, 2);
  const topUp = await runPb('transfer', { mode: 'restock', categories, item: 'diamond', count: 3 }, cw.mc);
  assert.deepEqual([topUp.moved, topUp.confirmedByItem], [1, { diamond: 3 }]);

  const junkW = new ChestWorld([{ name: 'diamond', count: 2 }, { name: 'bread', count: 4 }, { name: 'dirt', count: 40 }], []);
  const jRes = await runPb('transfer', { mode: 'make_room', minEmptySlots: 35 }, junkW.mc);
  assert.deepEqual([jRes.status, jRes.confirmed, junkW.bag.map((s) => s.name)], ['escalate', 1, ['diamond', 'bread']]);

  const stashW = new ChestWorld([{ name: 'dirt', count: 13 }, { name: 'cobbled_deepslate', count: 2 }], [{ pos: stones, slots: [] }]);
  stashW.mc.drop = async () => assert.fail('explicit chestPos takes precedence over tossing');
  assert.equal((await runPb('transfer', { mode: 'make_room', chestPos: stones, minEmptySlots: 35, keepItems: ['cobbled_deepslate'] }, stashW.mc)).status, 'ok');
  assert.deepEqual(stashW.bag.map((s) => s.name), ['cobbled_deepslate']);

  let drops = 0, free = 0;
  const debitMc = {
    observe: async () => ({ pos: p(0.5, -48, 0.5), inventory: free ? { diamond: 3 } : { cobblestone: 11, diamond: 3 }, emptySlots: free }),
    move: async () => assert.fail('no tunnel retreat workaround'),
    drop: async () => (++drops, ++free, { status: 'partial', effects: 'partial', reason: 'step_away_failed', count: 11, item: 'cobblestone' }),
  };
  assert.deepEqual([(await runPb('transfer', { mode: 'make_room', minEmptySlots: 1, avoidHeading: { x: 1, z: 0 } }, debitMc)).status, drops], ['ok', 1]);

  // Part4 #16 & #16b: tryTunnelSealDrop picks safe horizontal +Z pocket, seals outer block, and propagates unknown
  const tWorld = new Map([['0,64,0', 'air'], ['0,65,0', 'air']]);
  const tBlock = (x, y, z) => tWorld.get(`${x},${y},${z}`) ?? 'stone';
  const tState = (x, y, z) => x === 2 && y === 66 && z === 0 ? { state: 'unloaded', block: 'unloaded' }
    : x === -2 && y === 65 && z === 1 ? { state: 'known', block: 'lava' }
      : x === 0 && y === 65 && z === -2 ? { state: 'known', block: 'water' } : { state: 'known', block: tBlock(x, y, z) };
  let tEmpty = 0, tDrops = 0;
  const tInv = { cobblestone: 64, dirt: 64, iron_pickaxe: 1 }, tDigs = [], tUses = [];
  const tunnelMc = {
    observe: async (o) => (validateMc('observe', o), o.what === 'state' ? { pos: p(0.5, 64, 0.5), yaw: 0, emptySlots: tEmpty, inventory: { ...tInv } } : { blocks: (o.positions ?? []).map((pos) => ({ pos, ...tState(pos.x, pos.y, pos.z) })) }),
    dig: async (o) => { const v = validateMc('dig', o); assert.ok(v.pos.y >= 64); tDigs.push(v.pos); tWorld.set(posKey(v.pos), 'air'); return ok({ dispatch: 'sent', dug: true, broken: true, block: 'stone', pos: v.pos }); },
    drop: async (o) => {
      const v = validateMc('drop', o);
      if (++tDrops === 1) return blocked('no_step_away_exit');
      const terrain = { at: (pt) => { const n = tBlock(Math.floor(pt.x), Math.floor(pt.y), Math.floor(pt.z)); return { name: n, loaded: true, fenced: false, isAir: n === 'air', isWater: false, isHazard: false, isSolid: n !== 'air', isPassable: n === 'air', isFluid: false }; } };
      assert.deepEqual(planDiscardCorridor(terrain, p(0.5, 64, 0.5), { avoidHeading: v.avoidHeading, requireStepAway: v.stepAway === true })?.throwDir, { dx: 0, dz: 1 });
      tInv.dirt = 0; tEmpty = 1;
      return ok({ dispatch: 'sent', item: 'dirt', count: 64 });
    },
    equip: async (o) => (validateMc('equip', o), ok({ equipped: true, item: o.item })),
    use: async (o) => { const v = validateMc('use', o); tUses.push(v); tWorld.set(posKey(v.aim.pos), v.held); return ok({ confirmed: true }); },
  };
  const mCtx = { runtimeCtx: { mission: { isRecovery: true, playbook: 'gather', params: { route: 'wilderness', maxBreakBudget: 10, maxPlaceBudget: 2, minEmptySlots: 1 } } } };
  const tRes = await runPb('transfer', { mode: 'make_room', minEmptySlots: 1 }, tunnelMc, mCtx);
  assert.deepEqual([tRes.status, tDigs, tUses[0].aim.pos], ['ok', [p(0, 65, 1), p(0, 65, 2)], p(0, 65, 1)]);

  const unkTunnel = {
    ...tunnelMc,
    observe: async (o) => o.what === 'state' ? { pos: p(0.5, 64, 0.5), yaw: 0, emptySlots: 0, inventory: { cobblestone: 64, dirt: 64 } } : { blocks: (o.positions ?? []).map((pos) => ({ pos, state: 'known', block: 'stone' })) },
    dig: async () => ({ status: 'unconfirmed', dispatch: 'inDoubt', effects: 'unknown', reason: 'dig_timeout' }),
    drop: async () => blocked('no_step_away_exit'),
  };
  const uRes = await runPb('transfer', { mode: 'make_room', minEmptySlots: 1 }, unkTunnel, mCtx);
  assert.deepEqual([uRes.status, uRes.effects], ['escalate', 'unknown']);

  let coal = 0, fenced = false;
  const fMc = {
    observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0), inventory: { coal } } : { id: 8, inventoryStart: 27, playerSlots: [], containerSlots: [{ slot: 0, name: 'coal', count: 5 }] },
    use: async () => ok({ window: { id: 8 } }),
    window: async ({ action }) => action === 'close' ? blocked('window_stale')
      : fenced ? { status: 'blocked', fenced: true, dispatch: 'notSent' }
        : (coal += 5, ok({ count: 30, changedSlots: [{ slot: 0, before: { name: 'coal', count: 5 }, after: null }, { slot: 62, before: null, after: { name: 'coal', count: 5 } }] })),
  };
  assert.equal((await runPb('transfer', { mode: 'fetch', item: 'coal', count: 5, chestPos: stones }, fMc)).confirmed, 5);
  fenced = true;
  assert.equal((await runPb('transfer', { mode: 'fetch', item: 'coal', count: 5, chestPos: stones }, fMc)).effects, 'unknown');
});

test('sustain: raw_food_needs_smelt, 3D ledge station, slot swap, shield, nether_prep & Nether rest safety', async () => {
  const rawMc = { observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0), health: 16, food: 6, inventory: { mutton: 4 }, equipment: {} } : { blocks: [], playerSlots: [], armorSlots: [] }, find: async () => [] };
  const rawRes = await runPb('sustain', { needs: ['food'], allowChestSearch: false }, rawMc);
  assert.deepEqual([rawRes.status, rawRes.deficits?.[0]?.reason], ['escalate', 'raw_food_needs_smelt']);

  let placedAim = null;
  const ledgeMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), health: 20, food: 20, inventory: { crafting_table: 1, cobblestone: 3, stick: 2 }, equipment: {} }
      : what === 'blocks' ? { blocks: (positions ?? []).map((pos) => ({ pos, state: 'known', block: pos.x === 1 && pos.y === 64 && pos.z === 0 ? 'furnace' : pos.x === 1 && pos.y === 65 && pos.z === 0 ? 'air' : 'stone' })) }
        : { playerSlots: [], armorSlots: [] },
    find: async ({ kind, name }) => kind === 'recipes' && name === 'stone_pickaxe' ? { recipes: [{ name: 'stone_pickaxe', requiresTable: true, yield: 1, ingredients: { cobblestone: 3, stick: 2 } }] } : [],
    equip: async () => ok({ equipped: true }),
    use: async ({ aim, want }) => (want?.block === 'crafting_table' && (placedAim = aim), ok()),
    window: async () => ok(),
  };
  await runPb('sustain', { needs: ['tool'], minToolTier: 2, allowChestSearch: false }, ledgeMc);
  assert.deepEqual(placedAim?.pos, p(1, 64, 0));

  const equips = [];
  const gearMc = {
    observe: async ({ what }) => what === 'window'
      ? { playerSlots: [{ slot: 9, name: 'iron_pickaxe', damage: 249 }, { slot: 10, name: 'iron_pickaxe', damage: 12 }, { slot: 11, name: 'iron_helmet', damage: 5 }, { slot: 12, name: 'shield', damage: 0 }], armorSlots: [{ slot: 5, name: 'iron_helmet', damage: 164 }] }
      : { pos: p(0, 64, 0), equipment: { hand: 'iron_pickaxe', head: 'iron_helmet' }, inventory: { iron_pickaxe: 2, iron_helmet: 1, shield: 1 }, food: 20, health: 20 },
    equip: async (a) => (equips.push([a.destination, a.slot ?? a.item]), ok({ equipped: true })),
    find: async () => [],
  };
  assert.equal((await runPb('sustain', { needs: ['auto', 'armor'], allowChestSearch: false, maxCrafts: 0 }, gearMc)).status, 'ok');
  assert.ok(equips.some(([d, s]) => d === 'hand' && s === 10) && equips.some(([d, s]) => d === 'head' && s === 11));

  const noBed = await runPb('sustain', { needs: ['rest'] }, gearMc);
  assert.deepEqual([noBed.reason, noBed.next], ['no_bed_found', { playbook: 'survey', params: { kind: 'shelter', radius: 12 } }]);
  const netherRestMc = { observe: async () => ({ pos: p(0, 64, 0), dimension: 'the_nether', bedWorks: false, inventory: {}, equipment: {} }), find: async () => [] };
  assert.equal((await runPb('sustain', { needs: ['rest'] }, netherRestMc)).reason, 'bed_unsafe_dimension');

  const nInv = { golden_boots: 1, flint_and_steel: 1, bread: 8, oak_planks: 64, cobblestone: 32 };
  const wear = { boots: 0, flint: 0 }, eq = {};
  const nMc = {
    observe: async ({ what }) => what === 'window'
      ? { playerSlots: [{ slot: 9, name: 'golden_boots', damage: wear.boots }, { slot: 10, name: 'flint_and_steel', damage: wear.flint }], armorSlots: eq.feet ? [{ slot: 8, name: eq.feet, damage: wear.boots }] : [] }
      : { inventory: { ...nInv }, equipment: { ...eq }, pos: p(0, 64, 0), food: 20, health: 20 },
    equip: async ({ item }) => (eq.feet = item, ok({ equipped: true })),
  };
  assert.deepEqual((await runPb('sustain', { needs: ['nether_prep'] }, nMc)).nether.missing, []);
  nInv.cobblestone = 0; wear.flint = 63; wear.boots = 90;
  assert.deepEqual((await runPb('sustain', { needs: ['nether_prep'] }, nMc)).nether.missing, ['flint_and_steel', 'nonflammable_blocks', 'gold_armor']);
});

test('place & tend: chest facing, reflex resume, fluid witnesses, 9x9 farm, Y-shift plant, window verify & animal cooldowns', async () => {
  const terrain = new TerrainView({
    blockAt: (pt) => posKey(pt) === '0,64,0'
      ? { name: 'chest', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({ facing: 'north', type: 'single' }) }
      : pt.y < 64 ? { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]] } : { name: 'air', boundingBox: 'empty', shapes: [] },
  });
  assert.equal(compilePlacementSpec(terrain, { pos: p(1, 64, 0), block: 'chest' }).footprint[0].expectedProps.facing, 'north');

  const chestUses = [];
  const chestMc = {
    observe: async ({ what, min, max, positions }) => what === 'state' ? { pos: p(0.5, 64, 2.5), inventory: { chest: 2 } }
      : what === 'box' ? encodeBox(min, max, (_x, y) => (y < 64 ? 'stone' : 'air'))
        : { blocks: (positions ?? []).map((pos) => ({ state: 'known', pos, block: pos.y < 64 ? 'stone' : 'air', properties: {} })) },
    find: async () => [], move: async () => ok({ reached: true }), equip: async () => ok(),
    use: async (a) => (chestUses.push(a.want?.props?.facing), ok()),
  };
  await runPb('place', { cells: [{ pos: p(0, 64, 0), item: 'chest' }, { pos: p(1, 64, 0), item: 'chest' }] }, chestMc);
  assert.ok(['north', 'south'].includes(chestUses[0]) && chestUses[0] === chestUses[1]);

  const cells = [p(6, 64, 1), p(6, 64, 2), p(6, 64, 3)];
  const placed = new Set(), clicks = [];
  let pPos = p(0.5, 64, 0.5);
  const pMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: pPos, inventory: { cobblestone: 3 } }
      : { blocks: positions.map((pos) => ({ pos, state: 'known', block: placed.has(posKey(pos)) ? 'cobblestone' : 'air' })) },
    move: async ({ work }) => (pPos = p(5.5, 64, 2.5), ok({ reached: true, pos: pPos, coveredIds: work.targets.map(posKey) })),
    equip: async () => ok({ equipped: true }),
    use: async ({ aim }) => (clicks.push(posKey(aim.pos)), placed.add(posKey(aim.pos)), clicks.length === 1 ? { status: 'partial', effects: 'partial', reason: 'paused_by_reflex' } : ok({ confirmed: true })),
  };
  assert.equal((await runPb('place', { block: 'cobblestone', cells: cells.map((pos) => ({ pos })) }, pMc, { tactical: {} })).status, 'checkpoint');
  assert.equal((await runPb('place', { block: 'cobblestone', cells: cells.map((pos) => ({ pos })) }, pMc, { tactical: {} })).placed, 2);
  assert.deepEqual(clicks, cells.map(posKey));

  for (const [effects, exchange, expectedStatus] of [['partial', true, 'ok'], ['partial', false, 'escalate'], ['unknown', false, 'escalate']]) {
    let poured = false;
    const flMc = {
      observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: poured && exchange ? { bucket: 1 } : { water_bucket: 1 } }
        : { blocks: positions.map((pos) => ({ pos, state: 'known', block: poured ? 'water' : 'air', properties: { level: 0 } })) },
      equip: async () => ok({ equipped: true }),
      use: async () => (poured = true, { status: 'partial', dispatch: 'sent', effects }),
    };
    const r = await runPb('place', { mode: 'fluid', pos: p(1, 63, 1) }, flMc);
    assert.deepEqual([r.status, r.effects], [expectedStatus, effects]);
  }

  const mature = [];
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) if (x || z) mature.push({ pos: p(x, 65, z), block: 'wheat', props: { age: 7 } });
  const dug = [];
  const hMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 65, 0.5), inventory: {} } : { blocks: (positions ?? []).map((pos) => ({ state: 'known', pos, block: 'wheat', properties: { age: 7 } })) },
    find: async ({ limit }) => mature.slice(0, limit ?? 64),
    move: async () => ok({ reached: true }),
    dig: async ({ pos }) => (dug.push(pos), ok({ broken: true })),
  };
  assert.equal((await runPb('tend', { action: 'harvest', radius: 24, replant: false }, hMc)).status, 'ok');
  assert.equal(dug.length, 80);

  const planted = [];
  const gBlock = (x, y, z) => y === 64 ? (x === 1 && z === 1 ? 'water' : x === 2 && z === 2 ? 'grass_block' : 'farmland') : 'air';
  const plMc = {
    observe: async ({ what, min, max, positions }) => what === 'state' ? { pos: p(0.5, 65, 0.5), inventory: { wheat_seeds: 32 } }
      : what === 'box' ? encodeBox(min, max, gBlock) : { blocks: (positions ?? []).map((pos) => ({ state: 'known', pos, block: gBlock(pos.x, pos.y, pos.z), properties: {} })) },
    find: async ({ name, names }) => (name === 'water' || names?.includes('water')) ? [{ pos: p(1, 64, 1), block: 'water', props: { level: 0 } }] : [],
    move: async () => ok({ reached: true }), equip: async () => ok(),
    use: async ({ aim }) => (planted.push(aim.pos), ok()),
  };
  const plRes = await runPb('tend', { action: 'plant', origin: p(0, 65, 0), size: { x: 3, z: 3 }, crop: 'wheat' }, plMc);
  assert.deepEqual([plRes.status, planted.length, plRes.skipped], ['ok', 7, 2]);

  const winMc = (gen, eff) => ({
    observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0) } : { id: 7, windowGeneration: gen, type: 'furnace' },
    use: async () => ({ status: 'partial', effects: eff, dispatch: 'sent', window: { id: 7, generation: 4 } }),
    window: async () => ok(),
  });
  assert.equal((await runPb('tend', { action: 'interact', pos: p(1, 64, 0), openWindow: true }, winMc(4, 'partial'))).status, 'ok');
  assert.equal((await runPb('tend', { action: 'interact', pos: p(1, 64, 0), openWindow: true }, winMc(5, 'partial'))).status, 'escalate');

  const aInv = { wheat: 3, bucket: 1, shears: 1 }, fed = [];
  let pauseMate = true;
  const animalMc = {
    observe: async () => ({ pos: p(0, 64, 0), inventory: { ...aInv } }),
    find: async ({ name }) => [{ id: 1, name: 'cow', pos: p(1, 64, 0) }, { id: 2, name: 'cow', pos: p(2, 64, 0) }, { id: 4, name: 'sheep', pos: p(3, 64, 0) }].filter((m) => !name || m.name === name),
    equip: async () => ok({ equipped: true }),
    use: async ({ held, aim }) => {
      if (held === 'wheat' && aim.entityId === 2 && pauseMate) return blocked('paused_by_reflex');
      if (held === 'shears') return ok({ observed: { changedSlots: [{ before: { name: 'shears', damage: 0 }, after: { name: 'shears', damage: 1 } }] } });
      fed.push(aim.entityId); aInv[held]--;
      if (held === 'bucket') aInv.milk_bucket = 1;
      return ok({ confirmed: true });
    },
  };
  const b1 = await runPb('tend', { action: 'breed', entityIds: [1, 2] }, animalMc);
  assert.deepEqual([b1.status, b1.animals[0].mateId], ['checkpoint', 2]);
  pauseMate = false;
  const b2 = await runPb('tend', { action: 'breed', entityIds: [1, 2], cooldowns: b1.animals }, animalMc);
  assert.deepEqual([b2.status, b2.pairsFed, fed], ['ok', 1, [1, 2]]);
  assert.equal((await runPb('tend', { action: 'breed', entityName: 'cow', cooldowns: b2.animals }, animalMc)).reason, 'no_eligible_breeding_pair');
  assert.equal((await runPb('tend', { action: 'milk', entityId: 1 }, animalMc)).milked, 1);
  assert.equal((await runPb('tend', { action: 'shear', entityId: 4 }, animalMc)).sheared, 1);
  animalMc.use = async () => ({ status: 'ok', effects: 'unknown' });
  assert.equal((await runPb('tend', { action: 'shear', entityId: 4 }, animalMc)).confirmed, 0);
});

test('wave2a: shapes build, smelt wait:false, arch recipes, reclaimStation guardrails, bed fallback & reflex checkpoint', async () => {
  const { REPLACEABLE_BLOCKS } = await import('../../dist/contracts/index.js');
  assert.equal(REPLACEABLE_BLOCKS.has('grass') && !REPLACEABLE_BLOCKS.has('short_grass'), true);
  const { dependencyRecipes } = globalThis.__CRAFT_HELPERS;
  assert.deepEqual([dependencyRecipes('oak_stairs', {})[0]?.yield, dependencyRecipes('glass_pane', {})[0]?.yield, dependencyRecipes('ladder', {})[0]?.yield, dependencyRecipes('stone_brick_slab', {})[0]?.ingredients?.stone_bricks], [4, 16, 3, 3]);

  // place({ shapes }) bottom-to-top with door opening cutout + single-cell want preservation
  const built = [];
  const shapeMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { oak_planks: 64 } }
      : { blocks: (positions ?? []).map((pos) => ({ pos, state: 'known', block: 'air' })) },
    move: async ({ work }) => ok({ reached: true, pos: p(0.5, 64, 0.5), coveredIds: work?.targets?.map(posKey) ?? [] }),
    equip: async () => ok({ equipped: true }),
    use: async ({ aim, want }) => (built.push({ y: aim.pos.y, key: posKey(aim.pos), want }), ok({ confirmed: true })),
  };
  const sRes = await runPb('place', { shapes: [{ type: 'wall', origin: p(2, 64, 0), size: { x: 3, y: 2, z: 1 }, block: 'oak_planks', openings: [{ pos: p(3, 64, 0) }] }] }, shapeMc);
  assert.deepEqual([sRes.status, built.length, built.some((b) => b.key === '3,64,0'), built[0].y <= built.at(-1).y], ['ok', 5, false, true]);
  built.length = 0;
  await runPb('place', { pos: p(2, 64, 0), block: 'chest', want: { block: 'chest', props: { facing: 'north' } } }, shapeMc);
  assert.equal(built[0]?.want?.props?.facing, 'north');

  // produce(smelt, wait:false) loads & returns without calling mc.wait
  const smeltMc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos: p(0, 64, 0), inventory: { raw_iron: 4, coal: 2 } }
      : what === 'window' ? { id: 9, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3, properties: { 0: 0, 2: 0, 3: 200 }, containerSlots: [], playerSlots: [{ slot: 9, name: 'raw_iron', count: 4 }, { slot: 10, name: 'coal', count: 2 }] }
        : { blocks: (positions ?? []).map((pos) => ({ pos, state: 'known', block: pos.y === 63 ? 'stone' : 'furnace' })) },
    find: async () => [{ pos: p(1, 64, 0), block: 'furnace' }],
    use: async () => ok({ window: { id: 9, generation: 1 } }),
    window: async ({ action }) => action === 'close' ? ok() : ok({ count: 2 }),
    wait: async () => assert.fail('wait:false must not call mc.wait'),
  };
  const ldRes = await runPb('produce', { method: 'smelt', input: 'raw_iron', count: 4, wait: false }, smeltMc);
  assert.deepEqual([ldRes.status, ldRes.reason, ldRes.loaded], ['ok', 'smelt_loaded', true]);

  // reclaimStation guardrails: home / keepStation / next produce / no pickaxe / empty furnace with pickaxe
  let digs = 0;
  const recMc = { dig: async () => (++digs, ok({ broken: true })), observe: async () => ({ pos: p(100, 64, 0), inventory: { stone_pickaxe: 1 } }) };
  const h = createHelpers(recMc, {});
  const wildSnap = { pos: p(100, 64, 0), inventory: { stone_pickaxe: 1 } };
  assert.equal((await h.reclaimStation(p(101, 64, 0), 'furnace', wildSnap, { home: p(95, 64, 0), furnaceEmpty: true })).reclaimed, false);
  assert.equal((await h.reclaimStation(p(101, 64, 0), 'furnace', wildSnap, { keepStation: true, furnaceEmpty: true })).reclaimed, false);
  assert.equal((await h.reclaimStation(p(101, 64, 0), 'furnace', wildSnap, { nextStepPlaybook: 'produce', furnaceEmpty: true })).reclaimed, false);
  assert.equal((await h.reclaimStation(p(101, 64, 0), 'furnace', { pos: p(100, 64, 0), inventory: {} }, { furnaceEmpty: true })).reclaimed, false);
  assert.equal((await h.reclaimStation(p(101, 64, 0), 'furnace', wildSnap, { furnaceEmpty: true })).reclaimed, true);
  assert.equal(digs, 1);

  // sustain rest falls back to beds[1] + travel paused_by_reflex checkpoints instead of hard escalating
  let bedCalls = 0, sleeping = false;
  const bedMc = {
    observe: async () => ({ pos: p(0, 64, 0), health: 20, food: 20, isSleeping: sleeping, env: { dayPhase: 'night' }, inventory: {}, equipment: {} }),
    find: async () => [{ pos: p(1, 64, 0), block: 'red_bed' }, { pos: p(3, 64, 0), block: 'red_bed' }],
    use: async ({ aim }) => (++bedCalls === 1 ? blocked('out_of_reach') : (sleeping = true, assert.deepEqual(aim.pos, p(3, 64, 0)), ok())),
    wait: async () => ok(),
  };
  assert.equal((await runPb('sustain', { needs: ['rest'], sleepWaitMs: 0 }, bedMc)).status, 'ok');
  const reflexMc = {
    observe: async () => ({ pos: p(0, 64, 0) }),
    move: async () => ({ status: 'partial', effects: 'partial', dispatch: 'sent', reason: 'paused_by_reflex', pos: p(1, 64, 0) }),
  };
  assert.equal((await runPb('travel', { to: p(10, 64, 0) }, reflexMc)).status, 'checkpoint');
});
