import assert from 'node:assert/strict';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import { validateCapabilityArgs } from '../../dist/contracts/capabilities.js';
import { PLAYBOOK_CATALOG, PLAYBOOK_IDS, validatePlaybookParams } from '../../dist/contracts/playbooks.js';
import { classifyReceipt } from '../../dist/contracts/protocol.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { assertNoModuleImports, loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';

const p = (x, y, z) => ({ x, y, z });
const posKey = (v) => `${v.x},${v.y},${v.z}`;
const ok = (fields = {}) => ({ status: 'ok', effects: 'confirmed', ...fields });
const blocked = (reason) => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason });
const budget = { nearLimit: () => false };
const data = minecraftData('1.20.1');

function run(book, args, mc) {
  return PLAYBOOK_MODULES[book].run(validatePlaybookParams(book, { ...args, ...(book !== 'survey' && { silent: true }) }), {
    mc, helpers: createHelpers(mc), budget,
  });
}

const fixtureBody = (inventory = {}, fields = {}) => {
  const body = new FakeBodyAdapter({ position: p(0.5, 64, 0.5), inventory, ...fields });
  body.connect('local', 1);
  return { body, ctx: { epoch: body.epoch, signal: new AbortController().signal, jobId: 'comprehensive', guard() {} } };
};

test('canonical contract examples and bounded forms: no new book or primitive is needed', () => {
  assert.equal(PLAYBOOK_CATALOG.length, 8);
  for (const spec of PLAYBOOK_CATALOG) assert.doesNotThrow(() => validatePlaybookParams(spec.id, spec.example.params));
  assert.deepEqual(validatePlaybookParams('survey', { siteSize: 9, footprint: '9x9' }).siteSize, { x: 9, z: 9 });
  assert.deepEqual(validatePlaybookParams('tend', { action: 'plant', area: { origin: p(1, 63, 2), size: { x: 9, z: 9 } } }).area,
    { min: p(1, 63, 2), max: p(9, 63, 10) });
  assert.deepEqual(validatePlaybookParams('transfer', { mode: 'sort', categories: { building: p(1, 64, 1), valuables: 'Treasury' } }).categories,
    { building: { pos: p(1, 64, 1) }, valuables: { label: 'Treasury' } });
  for (const [book, params] of [
    ['survey', { kind: 'blocks', siteSize: '9x9' }],
    ['travel', { intent: 'escort', to: p(1, 64, 1) }],
    ['travel', { intent: 'dry_shore', near: p(1, 63, 1), route: 'wilderness' }],
    ['place', { mode: 'level', origin: p(1, 319, 1), size: { x: 9, z: 9 } }],
    ['place', { mode: 'fluid', pos: p(1, 63, 1), fluid: 'lava', action: 'infinite_water' }],
    ['tend', { mode: 'prepare', origin: p(1, 63, 1), size: { x: 9, z: 9 }, waterCenter: p(0, 63, 0) }],
    ['transfer', { mode: 'restock' }],
  ]) assert.throws(() => validatePlaybookParams(book, params), { code: 'BAD_ARGUMENT' });
});

test('all eight single-book preloads pass Acorn and execute in ShadowRealm with only the required helpers', async (t) => {
  const runner = new ScriptRunner({ overrideDir: null, wallMs: 5000 });
  t.after(() => runner.close());
  const forms = {
    survey: { kind: 'entities' }, travel: { to: p(0, 64, 0) }, gather: { item: 'dirt', target: 1 },
    produce: { item: 'iron_ingot', method: 'craft', autoDependencies: false },
    place: { mode: 'fluid', action: 'scoop', pos: p(1, 63, 0) },
    tend: { action: 'harvest' }, transfer: { mode: 'make_room', minEmptySlots: 0 }, sustain: { needs: ['food'] },
  };
  for (const playbook of PLAYBOOK_IDS) {
    const rt = loadPlaybookRuntime({ playbook, overrideDir: null });
    assert.equal(rt.mode, 'single');
    assert.ok(Buffer.byteLength(rt.preloadCode) < 160 * 1024, `${playbook} preload exceeded 160 KiB`);
    assert.doesNotThrow(() => assertNoModuleImports(rt.preloadCode, { isAsyncRoot: false }));
    for (const [code, books] of [
      ['function decodeBox(', ['survey', 'gather', 'travel', 'transfer', 'place']],
      ['function findPeelChain(', ['survey', 'gather']],
      ['function createContainerHelpers(', ['survey', 'transfer', 'sustain', 'produce']],
      ['function makeCraftPlan(', ['sustain', 'produce']],
    ]) assert.equal(rt.preloadCode.includes(code), books.includes(playbook), `${playbook}: ${code}`);
    const result = await runner.run({ playbook, params: validatePlaybookParams(playbook, forms[playbook]), maxWriteCalls: 2, maxReadCalls: 8 },
      (id, args) => {
        if (id === 'mc.find') return args.kind === 'recipes' ? { recipes: [] } : [];
        if (id === 'mc.observe' && args.what === 'state') return { pos: p(0, 64, 0), food: 20, health: 20, inventory: { dirt: 1 }, emptySlots: 30 };
        if (id === 'mc.observe' && args.what === 'blocks') return { blocks: [{ pos: p(1, 63, 0), state: 'known', block: 'air' }] };
        assert.fail(`${playbook}: unexpected ${id}`);
      });
    assert.equal(result.state, 'ok', JSON.stringify(result));
    assert.equal(result.returned.playbook, playbook);
  }
});

test('survey gives a clean ore work face, literal fluid source, storage and enclosure handoffs', async () => {
  const { body, ctx } = fixtureBody();
  const ore = p(2, 64, 0), storage = p(4, 64, 2), station = p(-2, 64, 0), spring = p(0, 63, 3), flowing = p(1, 63, 3);
  for (let x = -9; x <= 10; x++) for (let z = -8; z <= 10; z++) body.setBlock(p(x, 63, z), 'stone');
  body.setBlock(ore, 'iron_ore');
  body.setBlock(storage, 'chest');
  body.setBlock(station, 'crafting_table');
  body.setBlock(spring, 'water', { level: 0 });
  body.setBlock(flowing, 'water', { level: 5 });
  for (let x = -5; x <= -1; x++) for (let z = 3; z <= 7; z++) {
    if (x === -5 || x === -1 || z === 3 || z === 7) body.setBlock(p(x, 64, z), 'oak_fence');
  }
  const gate = p(-2, 64, 3);
  body.setBlock(gate, 'oak_fence_gate', { open: false });
  body.entities.push({ id: 71, name: 'cow', type: 'mob', category: 'passive', pos: p(-3.5, 64, 4.5) });
  body.entities.push({ id: 72, name: 'villager', type: 'mob', category: 'passive', pos: p(1, 64, 4) });
  const mc = { observe: (args) => body.execute('mc.observe', args, ctx), find: (args) => body.execute('mc.find', args, ctx) };
  const res = await run('survey', { kind: 'ores', name: 'iron', radius: 12 }, mc);
  assert.deepEqual(res.candidates[0].approach, { intent: 'work_face', near: ore, workOp: 'dig' });
  assert.ok(res.coverage);
  const fluids = await run('survey', { kind: 'fluids', name: 'water', radius: 10 }, mc);
  assert.deepEqual(fluids.candidates.map((c) => c.pos), [spring]);
  assert.deepEqual((await run('survey', { kind: 'chests' }, mc)).candidates[0].chestPos, storage);
  assert.deepEqual((await run('survey', { kind: 'stations' }, mc)).candidates[0].stationPos, station);
  assert.equal((await run('survey', { kind: 'villagers' }, mc)).candidates[0].entityId, 72);
  const pen = (await run('survey', { kind: 'pens' }, mc)).candidates[0];
  assert.deepEqual(pen.animalIds, [71]);
  assert.deepEqual(pen.gates, [gate]);
  for (let x = 2; x <= 4; x++) body.setBlock(p(x, 66, -2), 'stone');
  const shelter = (await run('survey', { kind: 'shelter', radius: 6 }, mc)).candidates;
  assert.ok(shelter.some((candidate) => candidate.interior.z === -1.5 && candidate.interior.x >= 2.5));
});

test('survey separates a stale chest, an unseen barrel, and a verified empty window', async () => {
  const chest = p(1, 64, 0), barrel = p(2, 64, 0), furnace = p(3, 64, 0);
  const blocks = [{ block: 'chest', pos: chest }, { block: 'barrel', pos: barrel }, { block: 'furnace', pos: furnace }];
  const cached = { pos: chest, stale: true, updatedAt: 40, items: [{ name: 'apple', count: 7, nbt: 'do not copy' }] };
  const opened = [], closed = [];
  let at;
  const mc = {
    find: async ({ name, names = [name] }) => names.includes('#stations') ? blocks : blocks.filter(b => names.includes(b.block)),
    observe: async ({ what }) => {
      if (what === 'containers') return { containers: [cached] };
      if (what === 'window') return { id: 3, windowGeneration: 4, type: 'generic_9x3', inventoryStart: 27,
        inventoryStateStale: at === barrel, containerSlots: [] };
      return { pos: p(0.5, 64, 0.5) };
    },
    use: async args => { opened.push(args); at = args.aim.pos; return ok({ window: { id: 3, generation: 4 } }); },
    window: async args => { closed.push(args); return ok(); },
    move: async () => assert.fail('survey does not approach before inspecting'),
  };
  const cachedResult = await run('survey', { target: '#containers', inspect: false }, mc);
  assert.deepEqual(cachedResult.candidates.map(c => c.contents), ['cached_stale', 'never_inspected']);
  assert.equal(cachedResult.candidates[0].lastSeenAt, 40);
  assert.equal(cachedResult.candidates[0].stacks, 1);
  assert.doesNotMatch(JSON.stringify(cachedResult), /apple|nbt|items/);
  assert.equal(opened.length, 0);
  cached.stale = false;
  const seen = await run('survey', { target: '#stations' }, mc);
  assert.equal(seen.candidates[0].contents, 'last_seen');
  assert.equal(seen.candidates[2].block, 'furnace');
  const inspected = await run('survey', { target: '#containers', inspect: true }, mc);
  assert.deepEqual(inspected.candidates.map(c => c.contents), ['inspected_empty', 'never_inspected']);
  assert.equal(inspected.candidates[0].stacks, 0);
  assert.equal(inspected.candidates[1].inspectReason, 'contents_unobserved');
  assert.ok(opened.every(o => o.autoApproach === true));
  assert.deepEqual(closed, Array(2).fill({ action: 'close', windowId: 3, generation: 4 }));
  const supplemental = await run('survey', { target: 'iron_ore', includeContainers: true, checkHazards: false }, mc);
  assert.deepEqual(supplemental.candidates, []);
  assert.deepEqual(supplemental.containers.map(c => c.contents), ['last_seen', 'never_inspected']);
});

test('retreat_home uses the scoped home hint and spends only the remaining edits on each leg', async () => {
  const home = p(162, 65, 0), start = p(0, -56, 0), moves = [];
  let here = start, first = true;
  const mc = {
    observe: async ({ what }) => { assert.equal(what, 'state'); return { pos: here, dimension: 'overworld' }; },
    move: async args => {
      moves.push(validateCapabilityArgs('mc.move', args));
      if (args.surface && first) { first = false; return blocked('paused_by_reflex'); }
      if (args.surface) { here = p(1, 65, 0); return ok({ reached: true, pos: here, edits: { broken: 2, placed: 1 } }); }
      if (args.overland) { here = p(156, 65, 0); return ok({ reached: true, pos: here, edits: { broken: 1, placed: 0 } }); }
      here = args.to;
      return ok({ reached: true, pos: here });
    },
  };
  const ctx = { mc, budget, helpers: createHelpers(mc), runtimeCtx: { snapshot: { home: { pos: home, dimension: 'minecraft:overworld' } } } };
  const params = validatePlaybookParams('travel', { intent: 'retreat_home', route: 'wilderness', maxBreak: 3, maxPlace: 1 });
  const res = await PLAYBOOK_MODULES.travel.run(params, ctx);
  assert.equal(res.reached, true);
  assert.deepEqual(res.pos, home);
  assert.deepEqual(res.edits, { broken: 3, placed: 1 });
  assert.deepEqual(moves.map(args => [args.maxBreak, args.maxPlace]), [[3, 1], [3, 1], [1, 0], [0, 0]]);
  assert.deepEqual(moves[2].overland, { x: 162, z: 0, range: 8 });

  ctx.runtimeCtx.snapshot.home.dimension = 'the_nether';
  moves.length = 0;
  const missing = await PLAYBOOK_MODULES.travel.run(params, ctx);
  assert.equal(missing.reason, 'missing_home');
  assert.deepEqual(moves, []);
});

test('journey failures preserve an explicit zero budget and never confirm a legacy surface approximation', async () => {
  const here = p(0, -56, 0), moves = [];
  const mc = {
    observe: async () => ({ pos: here }),
    move: async args => { moves.push(args); return blocked('break_budget_exhausted'); },
  };
  const insufficient = await run('travel', { intent: 'surface', maxBreak: 0, maxPlace: 0 }, mc);
  assert.equal(insufficient.reason, 'break_budget_exhausted');
  assert.deepEqual(insufficient.edits, { broken: 0, placed: 0 });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].maxBreak, 0);
  assert.equal(moves[0].maxPlace, 0);

  let pose = here;
  const legacy = { observe: async () => ({ pos: pose }), move: async ({ to }) => {
    pose = { x: to.x, y: to.y, z: to.z }; // Throws before changing anything on an unknown goal.
    return ok({ reached: true, pos: pose });
  } };
  const level = await run('travel', { intent: 'level', level: { y: -54 } }, legacy);
  assert.equal(level.reached, true);
  assert.equal(level.pos.y, -54);
  const surface = await run('travel', { intent: 'surface' }, legacy);
  assert.equal(surface.reason, 'unsupported_goal');
  assert.notEqual(surface.reached, true);
});

test('travel level carries a verified edit leg into the remaining explicit total', async () => {
  let pose = p(0, -56, 0);
  const caps = [];
  const mc = {
    observe: async () => ({ pos: pose }),
    move: async args => {
      caps.push([args.maxBreak, args.maxPlace]);
      assert.equal(args.level.y, -36);
      if (caps.length === 1) {
        pose = p(4, -46, 0);
        return { status: 'partial', effects: 'partial', reason: 'edit_budget', pos: pose, edits: { broken: 32, placed: 0 } };
      }
      pose = p(8, -36, 0);
      return ok({ reached: true, pos: pose, edits: { broken: 1, placed: 0 } });
    },
  };
  const res = await run('travel', { intent: 'level', level: { y: -36 }, maxBreak: 40, maxPlace: 0 }, mc);
  assert.equal(res.reached, true);
  assert.equal(res.effects, 'partial');
  assert.deepEqual(caps, [[32, 0], [8, 0]]);
  assert.deepEqual(res.edits, { broken: 33, placed: 0 });
});

test('travel intents encode valid move targets, keep escort edits bounded, and pick a dry stance', async () => {
  const { body, ctx } = fixtureBody();
  const moves = [];
  const workBlock = p(6, 64, 0), shore = p(1, 63, 0);
  const makeState = () => ({ pos: { ...body.pos }, inWater: body.pos.y < 64 });
  body.setBlock(shore, 'water', { level: 0 });
  body.setBlock(workBlock, 'iron_ore');
  const target = { id: 11, name: 'Alex', username: 'Alex', category: 'player', pos: p(11, 64, 0) };
  let chase = 0;
  const mc = {
    observe: (args) => args.what === 'state' ? makeState() : body.execute('mc.observe', args, ctx),
    find: async () => [{ ...target, pos: p(11 + (chase > 0 ? 4 : 0), 64, 0) }],
    wait: async () => ok(),
    move: async (raw) => {
      const args = validateCapabilityArgs('mc.move', raw);
      moves.push(raw);
      if (args.entityId) {
        body.pos = chase === 0 ? p(9, 64, 0) : p(14, 64, 0);
        chase++;
      } else if (args.work) body.pos = p(args.work.targets[0].x - 1, 64, args.work.targets[0].z);
      else body.pos = args.to ?? p(args.near.x - 1, 64, args.near.z);
      return ok({ reached: true, pos: body.pos, edits: { broken: args.entityId ? 1 : 0, placed: 0 } });
    },
  };
  const face = await run('travel', { intent: 'work_face', to: workBlock }, mc);
  assert.equal(face.reached, true);
  assert.deepEqual(moves[0].work, { op: 'use', targets: [workBlock], reach: 3 });
  assert.equal(moves[0].to, undefined);
  body.pos = p(1.5, 63.3, 0.5);
  const dry = await run('travel', { intent: 'dry_shore', near: shore }, mc);
  assert.equal(dry.reached, true);
  assert.equal(moves.at(-1).route, 'safe');
  assert.ok(moves.at(-1).to.y >= 64);
  const exact = await run('travel', { intent: 'exact', to: p(5.5, 64, 0.5) }, mc);
  assert.equal(exact.distance, 0);
  assert.equal(moves.at(-1).range, 0.75);
  const escort = await run('travel', { intent: 'escort', player: 'Alex', steps: 2, anchor: p(0, 64, 0), leash: 20, maxBreak: 2 }, mc);
  assert.equal(escort.reached, true);
  assert.deepEqual(moves.filter((m) => m.entityId).map((m) => m.maxBreak), [2, 1]);
  const home = await run('travel', { intent: 'retreat_home', returnTo: p(0.5, 64, 0.5) }, mc);
  assert.equal(home.reached, true);
  assert.equal(moves.at(-1).route, 'safe');
});

test('gather selects a reachable cluster, replaces a worn pickaxe, and never crafts unauthorized diamond gear', async () => {
  const { body, ctx } = fixtureBody();
  const near = p(2, 64, 0), work = p(7, 64, 0);
  for (let x = -3; x <= 10; x++) for (let z = -4; z <= 4; z++) body.setBlock(p(x, 63, z), 'stone');
  body.setBlock(near, 'coal_ore');
  body.setBlock(p(2, 65, 0), 'gravel');
  body.setBlock(work, 'coal_ore');
  const dug = [], equipped = [];
  const inventory = { iron_pickaxe: 2, coal: 0, diamond: 6 };
  let player = p(0.5, 64, 0.5), crafting = 0;
  const mc = {
    observe: (args) => args.what === 'state' ? { pos: player, inventory: { ...inventory }, emptySlots: 30, food: 20 }
      : args.what === 'window' ? { playerSlots: [{ slot: 9, name: 'iron_pickaxe', damage: 249 }, { slot: 10, name: 'iron_pickaxe', damage: 1 }] }
      : body.execute('mc.observe', args, ctx),
    find: async (args) => body.execute('mc.find', args, ctx),
    move: async ({ work: goal }) => {
      assert.equal(goal.op, 'dig');
      assert.ok(goal.targets.some((pos) => posKey(pos) === posKey(work)));
      player = p(5.5, 64, 0.5);
      return ok({ reached: true, pos: player, coveredIds: goal.targets.map(posKey) });
    },
    equip: async (args) => { equipped.push(args); return ok({ equipped: true }); },
    dig: async ({ pos }) => {
      dug.push(pos);
      body.setBlock(pos, 'air');
      inventory.coal++;
      return ok({ broken: true });
    },
    window: async () => { crafting++; return ok(); },
  };
  const found = await run('gather', { item: 'coal', net_gain: 1, radius: 10 }, mc);
  assert.equal(found.status, 'ok', JSON.stringify(found));
  assert.deepEqual(found.confirmedByItem, { coal: 1 });
  assert.deepEqual(dug, [work]);
  assert.deepEqual(equipped.map((e) => e.slot), [10]);
  const obsidian = await run('gather', { item: 'obsidian', net_gain: 1, allowToolCraft: true }, mc);
  assert.equal(obsidian.needed_tool, 'diamond_pickaxe');
  assert.equal(obsidian.minToolTier, 4);
  assert.equal(crafting, 0);
});

test('mob gathering counts server-backed pickup, not hits or kills, and excludes players', async () => {
  const inventory = { leather: 0 };
  let drop = null, picked = false;
  const cows = [{ id: 11, category: 'passive', name: 'cow', pos: p(1, 64, 0) }, { id: 12, category: 'player', pos: p(2, 64, 0) }];
  const mc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), inventory: { ...inventory } }),
    find: async ({ kind }) => kind === 'drops' ? (drop ? [drop] : []) : cows,
    attack: async ({ entityId }) => {
      assert.equal(entityId, 11);
      if (picked) drop = { id: 7, item: 'leather', pos: p(1, 64, 0) };
      return ok({ killed: true });
    },
    move: async ({ entityId }) => {
      assert.equal(entityId, 7);
      drop = null;
      inventory.leather++;
      return ok({ collected: true, reached: true, obtained: 1 });
    },
  };
  const noLoot = await run('gather', { entityName: 'cow', item: 'leather', net_gain: 1 }, mc);
  assert.equal(noLoot.killed, 1);
  assert.equal(noLoot.confirmed, 0);
  picked = true;
  const withLoot = await run('gather', { entityId: 11, item: 'leather', net_gain: 1 }, mc);
  assert.deepEqual(withLoot.confirmedByItem, { leather: 1 });
  assert.equal(withLoot.remaining, 0);
});

class ProductionWorld {
  constructor(inventory, station = null) {
    this.inventory = { ...inventory };
    this.blocks = new Map(station ? [[posKey(p(2, 64, 0)), station]] : []);
    this.pos = p(0.5, 64, 0.5);
    this.slots = new Map();
    this.bagSlots = new Map();
    this.crafts = [];
    this.fuel = [];
    this.open = null;
  }

  count(item) { return this.inventory[item] ?? 0; }

  recipes(item, useTable) {
    const hasTable = [...this.blocks.values()].includes('crafting_table');
    return (data.recipes[data.itemsByName[item]?.id] ?? []).flatMap((r) => {
      const cells = (r.inShape?.flat() ?? r.ingredients).filter((id) => id != null);
      const requiresTable = (r.inShape?.length ?? 1) > 2 || (r.inShape?.some((row) => row.length > 2) ?? cells.length > 4);
      if (requiresTable && (!useTable || !hasTable)) return [];
      const ingredients = {};
      for (const id of cells) {
        const name = data.items[id].name;
        ingredients[name] = (ingredients[name] ?? 0) + 1;
      }
      return [{ item, ingredients, requiresTable, yield: r.result.count }];
    });
  }

  view() {
    const playerSlots = Object.entries(this.inventory).filter(([, count]) => count > 0).map(([name, count]) => {
      if (!this.bagSlots.has(name)) this.bagSlots.set(name, this.bagSlots.size + 9);
      return { slot: this.bagSlots.get(name), name, count };
    });
    return { playerSlots, id: 6, windowGeneration: 3, isPlayerInventory: !this.open, type: this.open,
      inventoryStart: 3, containerSlots: [...this.slots.values()], properties: { '0': this.burning ?? 0 } };
  }

  mc = {
    observe: async (args) => {
      if (args.what === 'state') return { pos: this.pos, inventory: { ...this.inventory } };
      if (args.what === 'window') return this.view();
      return { blocks: args.positions.map((pos) => ({ pos, state: 'known', block: this.blocks.get(posKey(pos)) ?? (pos.y < 64 ? 'stone' : 'air') })) };
    },
    find: async (args) => {
      if (args.kind === 'recipes') {
        return { recipes: this.recipes(args.name, args.useTable).filter((r) =>
          Object.entries(r.ingredients).every(([i, n]) => this.count(i) >= n)).slice(0, args.limit) };
      }
      return [...this.blocks.entries()].flatMap(([k, block]) => (args.names ?? [args.name]).includes(block) ? [{ pos: p(...k.split(',').map(Number)), block }] : []);
    },
    equip: async ({ item }) => this.count(item) > 0 ? ok({ equipped: true }) : blocked('missing_item'),
    use: async (args) => {
      if (args.want.window) {
        this.open = this.blocks.get(posKey(args.aim.pos));
        assert.ok(['furnace', 'blast_furnace', 'smoker'].includes(this.open));
        return ok({ window: { id: 6, type: this.open, generation: 3 } });
      }
      const { pos, normal } = args.aim;
      const at = posKey(p(pos.x + normal.x, pos.y + normal.y, pos.z + normal.z));
      assert.equal(this.blocks.has(at), false);
      assert.ok(this.count(args.held) > 0);
      this.inventory[args.held]--;
      this.blocks.set(at, args.want.block);
      return ok({ confirmed: true });
    },
    window: async (args) => {
      if (args.action === 'craft') {
        const recipe = this.recipes(args.item, args.useTable).find((r) =>
          Object.entries(r.ingredients).every(([i, n]) => this.count(i) >= n * args.count));
        assert.ok(recipe, `missing actual 1.20.1 recipe for ${args.item}`);
        for (const [item, n] of Object.entries(recipe.ingredients)) this.inventory[item] -= n * args.count;
        this.inventory[args.item] = this.count(args.item) + args.count * recipe.yield;
        this.crafts.push(args.item);
        return ok({ crafted: args.count * recipe.yield });
      }
      if (args.action === 'close') { this.open = null; return ok(); }
      if (args.action === 'quickMove') {
        assert.equal(args.slot, 2);
        const from = this.slots.get(2);
        this.inventory[from.name] = this.count(from.name) + from.count;
        this.slots.delete(2);
        return ok({ count: from.count });
      }
      const from = this.view().playerSlots.find((s) => s.slot === args.from + 6);
      assert.ok(from && from.count >= args.count);
      this.inventory[from.name] -= args.count;
      this.slots.set(args.to, { slot: args.to, name: from.name, count: args.count + (this.slots.get(args.to)?.count ?? 0) });
      if (args.to === 1) this.fuel.push({ name: from.name, count: args.count });
      return ok({ count: args.count });
    },
    wait: async () => {
      const input = this.slots.get(0), fuel = this.slots.get(1);
      if (input && (fuel || this.burning > 0)) {
        const output = { raw_iron: 'iron_ingot', sand: 'glass', beef: 'cooked_beef', oak_log: 'charcoal' }[input.name];
        assert.ok(output);
        const current = this.slots.get(2);
        this.slots.set(2, { slot: 2, name: output, count: (current?.count ?? 0) + 1 });
        this.burning = Math.max(0, (this.burning ?? 0) - 200);
        if (fuel && this.burning === 0) {
          this.burning = fuel.name === 'coal' ? 1600 : 300;
          if (!--fuel.count) this.slots.delete(1);
        }
        if (!--input.count) this.slots.delete(0);
      }
      return ok();
    },
  };
}

test('produce crafts wooden tools, a chest and a bed from logs; opt-out never spends materials', async () => {
  const world = new ProductionWorld({ oak_log: 9, white_wool: 3 });
  const noChain = await run('produce', { method: 'craft', item: 'wooden_pickaxe', autoDependencies: false }, world.mc);
  assert.equal(noChain.status, 'escalate');
  assert.deepEqual(world.crafts, []);
  const pick = await run('produce', { item: 'wooden_pickaxe', count: 2 }, world.mc);
  assert.equal(pick.status, 'ok', JSON.stringify(pick));
  assert.deepEqual(pick.confirmedByItem, { wooden_pickaxe: 2 });
  assert.equal(world.blocks.get(posKey(pick.stationPos)), 'crafting_table');
  assert.ok(world.crafts.includes('stick'));
  for (const item of ['wooden_axe', 'wooden_hoe', 'chest', 'white_bed']) {
    const crafted = await run('produce', { method: 'craft', item }, world.mc);
    assert.equal(crafted.status, 'ok', JSON.stringify(crafted));
    assert.deepEqual(crafted.confirmedByItem, { [item]: 1 });
  }
  assert.equal(world.crafts.filter((i) => i === 'crafting_table').length, 1);
  const starter = new ProductionWorld({ oak_log: 3, cobblestone: 3 });
  const ready = await run('sustain', { needs: ['tool'], toolItem: 'stone_pickaxe', allowChestSearch: false, maxCrafts: 6 }, starter.mc);
  assert.equal(ready.status, 'ok', JSON.stringify(ready));
  assert.equal(starter.count('stone_pickaxe'), 1);
});

test('produce resolves raw iron → bucket and logs → charcoal → torches; selects compatible stations and collects partial output', async () => {
  const bucketWorld = new ProductionWorld({ oak_log: 4, raw_iron: 3, coal: 1, furnace: 1 });
  const bucket = await run('produce', { method: 'craft', item: 'bucket', maxPolls: 8, pollMs: 1 }, bucketWorld.mc);
  assert.equal(bucket.status, 'ok', JSON.stringify(bucket));
  assert.equal(bucketWorld.count('bucket'), 1);
  assert.equal(bucketWorld.count('raw_iron'), 0);
  assert.ok([...bucketWorld.blocks.values()].includes('furnace'));
  assert.deepEqual(bucketWorld.fuel, [{ name: 'coal', count: 1 }]);

  const torchWorld = new ProductionWorld({ oak_log: 4, cobblestone: 8 });
  const torches = await run('produce', { item: 'torch', count: 8, maxPolls: 6, pollMs: 1 }, torchWorld.mc);
  assert.equal(torches.status, 'ok', JSON.stringify(torches));
  assert.deepEqual(torches.confirmedByItem, { torch: 8 });
  assert.equal(torchWorld.crafts.filter((item) => item === 'furnace').length, 1);
  assert.ok(!torchWorld.fuel.some((f) => f.name === 'crafting_table'));

  const furnace = new ProductionWorld({ raw_iron: 2, coal: 1 }, 'blast_furnace');
  const smelt = await run('produce', { method: 'smelt', item: 'iron_ingot', count: 2, station: 'blast_furnace', maxPolls: 2, pollMs: 1 }, furnace.mc);
  assert.equal(smelt.status, 'checkpoint');
  assert.deepEqual(smelt.confirmedByItem, { iron_ingot: 1 });
  assert.deepEqual(smelt.stationPos, p(2, 64, 0));
  assert.equal(smelt.remaining, 1);
  const smoker = new ProductionWorld({ beef: 1, coal: 1 }, 'smoker');
  assert.equal((await run('produce', { method: 'smelt', item: 'cooked_beef', station: 'smoker', maxPolls: 3, pollMs: 1 }, smoker.mc)).produced, 1);
});

class ChestWorld {
  constructor(stacks, chests) {
    this.bag = stacks.map((item, i) => ({ slot: i + 9, ...item }));
    this.chests = chests;
    this.open = null;
    this.moves = [];
  }

  mc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: p(0.5, 64, 0.5), emptySlots: 36 - this.bag.length,
        inventory: Object.fromEntries(this.bag.map(({ name, count }) => [name, count])) };
      if (what === 'containers') return { containers: this.chests.map((c) => ({ ...c, containerType: 'chest', items: c.slots })) };
      return { isPlayerInventory: !this.open, id: this.open ? 6 : 0, windowGeneration: 3, type: 'generic_9x3',
        title: this.open?.title, containerSlots: (this.open?.slots ?? []).map((s) => ({ ...s })),
        playerSlots: this.bag.map((s) => ({ ...s })), inventoryStart: 27 };
    },
    find: async () => this.chests.map(({ pos }) => ({ pos, block: 'chest' })),
    use: async ({ aim }) => {
      this.open = this.chests.find(({ pos }) => posKey(pos) === posKey(aim.pos));
      assert.ok(this.open);
      return ok({ window: { id: 6, generation: 3, type: 'generic_9x3' } });
    },
    window: async (args) => {
      if (args.action === 'close') { this.open = null; return ok(); }
      const from = args.from ?? args.slot;
      const depositing = from >= 27;
      const source = depositing ? this.bag : this.open.slots;
      const dest = depositing ? this.open.slots : this.bag;
      const srcSlot = depositing ? from - 18 : from;
      const item = source.find((s) => s.slot === srcSlot);
      assert.ok(item);
      const count = args.count ?? item.count;
      const dstSlot = args.to !== undefined ? (depositing ? args.to : args.to - 18)
        : dest.find((s) => s.name === item.name && s.count + count <= 64)?.slot
          ?? Array.from({ length: 27 }, (_, i) => i + (depositing ? 0 : 9)).find((slot) => !dest.some((s) => s.slot === slot));
      assert.ok(dstSlot !== undefined && item.count >= count);
      this.moves.push({ item: item.name, pos: this.open.pos });
      let there = dest.find((s) => s.slot === dstSlot);
      const beforeSrc = { ...item }, beforeDest = there ? { ...there } : null;
      if (there) { assert.equal(there.name, item.name); there.count += count; }
      else { there = { ...item, slot: dstSlot, count }; dest.push(there); }
      item.count -= count;
      if (!item.count) source.splice(source.indexOf(item), 1);
      return ok({ action: args.action, count, changedSlots: [
        { slot: from, before: beforeSrc, after: item.count ? { ...item } : null },
        { slot: depositing ? dstSlot : dstSlot + 18, before: beforeDest, after: { ...there } },
      ] });
    },
    drop: async ({ keepItems, auto, stepAway }) => {
      assert.equal(auto, true);
      assert.equal(stepAway, true);
      const i = this.bag.findIndex(({ name }) => !keepItems.includes(name));
      if (i < 0) return blocked('no_discardable_item');
      const [junk] = this.bag.splice(i, 1);
      return ok({ item: junk.name, count: junk.count });
    },
  };
}

test('transfer routes to explicit, labeled, and matching chests, then tops up the inventory target', async () => {
  const stones = p(1, 64, 0), treasure = p(2, 64, 0), kitchen = p(3, 64, 0);
  const world = new ChestWorld(
    [{ name: 'cobblestone', count: 24 }, { name: 'diamond', count: 4 }, { name: 'bread', count: 6 }, { name: 'iron_pickaxe', count: 1 }],
    [{ pos: stones, slots: [] }, { pos: treasure, title: '{"text":"Treasury"}', slots: [] }, { pos: kitchen, slots: [{ slot: 0, name: 'bread', count: 2 }] }],
  );
  const categories = { building: stones, valuables: 'treasury' };
  const sorted = await run('transfer', { mode: 'sort', categories, keepItems: ['iron_pickaxe'] }, world.mc);
  assert.equal(sorted.status, 'ok', JSON.stringify(sorted));
  assert.deepEqual(sorted.confirmedByItem, { cobblestone: 24, diamond: 4, bread: 6 });
  assert.deepEqual(sorted.chestByCategory, { building: stones, valuables: treasure, food: kitchen });
  assert.deepEqual(world.bag.map((s) => s.name), ['iron_pickaxe']);
  const fetched = await run('transfer', { mode: 'restock', categories, item: 'diamond', count: 2 }, world.mc);
  assert.equal(fetched.status, 'ok', JSON.stringify(fetched));
  assert.equal(fetched.moved, 2);
  const toppedUp = await run('transfer', { mode: 'restock', categories, item: 'diamond', count: 3 }, world.mc);
  assert.equal(toppedUp.moved, 1);
  assert.deepEqual(toppedUp.confirmedByItem, { diamond: 3 });
});

test('make_room discards only bulk junk, even when the next eligible stack is valuable food or equipment', async () => {
  const world = new ChestWorld([
    { name: 'diamond', count: 2 }, { name: 'diamond_pickaxe', count: 1 }, { name: 'iron_sword', count: 1 },
    { name: 'bread', count: 4 }, { name: 'porkchop', count: 8 }, { name: 'dirt', count: 40 },
  ], []);
  const res = await run('transfer', { mode: 'make_room', minEmptySlots: 32 }, world.mc);
  assert.equal(res.status, 'escalate');
  assert.equal(res.confirmed, 1);
  assert.deepEqual(world.bag.map((entry) => entry.name), ['diamond', 'diamond_pickaxe', 'iron_sword', 'bread', 'porkchop']);
});

test('animal tending feeds one pair, reuses cooldowns, and verifies milk and shears independently', async () => {
  const mobs = [
    { id: 1, name: 'cow', pos: p(1, 64, 0) }, { id: 2, name: 'cow', pos: p(2, 64, 0) },
    { id: 3, name: 'cow', pos: p(3, 64, 0) }, { id: 4, name: 'sheep', pos: p(4, 64, 0) },
  ];
  const inv = { wheat: 3, bucket: 1, shears: 1 };
  const interactions = [];
  const mc = {
    observe: async () => ({ inventory: { ...inv }, pos: p(0, 64, 0) }),
    find: async ({ name }) => mobs.filter((m) => !name || m.name === name),
    equip: async ({ item }) => inv[item] > 0 ? ok({ equipped: true }) : blocked('missing_item'),
    use: async ({ held, aim }) => {
      interactions.push([held, aim.entityId]);
      if (held === 'shears') return ok({ observed: { changedSlots: [{ before: { name: 'shears', damage: 0 }, after: { name: 'shears', damage: 1 } }] } });
      inv[held]--;
      if (held === 'bucket') inv.milk_bucket = 1;
      return ok({ confirmed: true });
    },
  };
  const breed = await run('tend', { action: 'breed', entityName: 'cow' }, mc);
  assert.equal(breed.pairsFed, 1);
  assert.deepEqual(breed.animals.map((a) => a.entityId), [1, 2]);
  const again = await run('tend', { action: 'breed', entityName: 'cow', cooldowns: breed.animals }, mc);
  assert.equal(again.reason, 'no_eligible_breeding_pair');
  assert.deepEqual(interactions, [['wheat', 1], ['wheat', 2]]);
  const milk = await run('tend', { action: 'milk', entityId: 3 }, mc);
  assert.equal(milk.milked, 1);
  assert.equal(inv.milk_bucket, 1);
  const shear = await run('tend', { action: 'shear', entityId: 4 }, mc);
  assert.equal(shear.sheared, 1);
  mc.use = async () => ({ status: 'ok', effects: 'unknown' });
  assert.equal((await run('tend', { action: 'shear', entityId: 4 }, mc)).confirmed, 0);
});

test('Nether prep equips a usable gold piece, excludes flammables, and rejects worn ignition gear', async () => {
  const inv = { golden_boots: 1, flint_and_steel: 1, bread: 8, oak_planks: 64, cobblestone: 32 };
  const wear = { boots: 0, flint: 0 };
  const equipment = {};
  const mc = {
    observe: async ({ what }) => what === 'window' ? {
      playerSlots: [{ slot: 9, name: 'golden_boots', damage: wear.boots }, { slot: 10, name: 'flint_and_steel', damage: wear.flint }],
      armorSlots: equipment.feet ? [{ slot: 8, name: equipment.feet, damage: wear.boots }] : [],
    } : { inventory: { ...inv }, equipment: { ...equipment }, pos: p(0, 64, 0), food: 20, health: 20 },
    equip: async ({ item, destination, slot }) => {
      assert.equal(slot, 9);
      assert.equal(destination, 'feet');
      equipment.feet = item;
      return ok({ equipped: true });
    },
  };
  const ready = await run('sustain', { needs: ['nether_prep'] }, mc);
  assert.equal(ready.status, 'ok');
  assert.deepEqual(ready.nether.missing, []);
  assert.equal(ready.nether.goldArmor, 'golden_boots');
  inv.cobblestone = 0;
  wear.flint = 63;
  wear.boots = 90;
  const incomplete = await run('sustain', { needs: ['nether_prep'] }, mc);
  assert.equal(incomplete.status, 'escalate');
  assert.deepEqual(incomplete.nether.missing, ['flint_and_steel', 'nonflammable_blocks', 'gold_armor']);
});

test('sustain replaces same-name worn tools and armor by slot, and hands off emergency shelter', async () => {
  const slots = { hand: 'iron_pickaxe', head: 'iron_helmet' };
  const equips = [];
  const mc = {
    observe: async ({ what }) => what === 'window' ? {
      playerSlots: [{ slot: 9, name: 'iron_pickaxe', damage: 249 }, { slot: 10, name: 'iron_pickaxe', damage: 12 }, { slot: 11, name: 'iron_helmet', damage: 5 }],
      armorSlots: [{ slot: 5, name: 'iron_helmet', damage: 164 }],
    } : { pos: p(0, 64, 0), equipment: slots, inventory: { iron_pickaxe: 2, iron_helmet: 1 }, food: 20, health: 20 },
    equip: async (args) => { equips.push(args); return ok({ equipped: true }); },
    find: async () => [],
  };
  const gear = await run('sustain', { needs: ['auto', 'armor'], allowChestSearch: false, maxCrafts: 0 }, mc);
  assert.equal(gear.status, 'ok', JSON.stringify(gear));
  assert.deepEqual(equips.map((e) => [e.destination, e.slot]), [['hand', 10], ['head', 11]]);
  const rest = await run('sustain', { needs: ['rest'] }, mc);
  assert.equal(rest.reason, 'no_bed_found');
  assert.deepEqual(rest.next, { playbook: 'survey', params: { kind: 'shelter', radius: 12 } });
});

test('gather checks each quota against stock, without substituting iron or gold for diamond', async () => {
  const quotas = { raw_iron: 64, raw_gold: 64, diamond: 32 };
  const inventory = { raw_iron: 64, raw_gold: 64, diamond: 31, iron_pickaxe: 1 };
  const mc = {
    observe: async () => ({ pos: p(0.5, -50, 0.5), inventory: { ...inventory }, emptySlots: 20 }),
    find: async () => [],
  };
  const short = await run('gather', { quotas, basis: 'stock' }, mc);
  assert.notEqual(short.status, 'ok');
  assert.deepEqual(short.remainingByItem, { raw_iron: 0, raw_gold: 0, diamond: 1 });
  inventory.diamond++;
  const done = await run('gather', { quotas, basis: 'stock' }, mc);
  assert.equal(done.status, 'ok');
  assert.deepEqual(done.confirmedByItem, quotas);
});

test('make_room accepts proved debit after a failed retreat without moving or throwing again', async () => {
  let drops = 0, slots = 0;
  const mc = {
    observe: async () => ({ pos: p(0.5, -48, 0.5), inventory: slots ? { diamond: 3 } : { cobblestone: 11, diamond: 3 }, emptySlots: slots }),
    move: async () => assert.fail('no tunnel retreat workaround'),
    drop: async (args) => {
      assert.equal(args.stepAway, true);
      assert.deepEqual(args.avoidHeading, { x: 1, z: 0 });
      assert.ok(args.keepItems.includes('diamond'));
      drops++;
      slots++;
      return { status: 'partial', effects: 'partial', reason: 'step_away_failed', count: 11, item: 'cobblestone' };
    },
  };
  const result = await run('transfer', { mode: 'make_room', minEmptySlots: 1, avoidHeading: { x: 1, z: 0 } }, mc);
  assert.equal(result.status, 'ok');
  assert.equal(result.confirmed, 1);
  assert.equal(drops, 1);
});

test('produce recomputes repetitions from output after a partial craft', async () => {
  let output = 0;
  const calls = [];
  const mc = {
    observe: async () => ({ pos: p(0, 64, 0), inventory: { oak_planks: 64, stick: output } }),
    find: async () => ({ recipes: [{ yield: 4, ingredients: { oak_planks: 2 }, requiresTable: false }] }),
    window: async ({ count }) => {
      calls.push(count);
      output += (calls.length === 1 ? 1 : count) * 4;
      return calls.length === 1 ? { status: 'partial', effects: 'partial' } : ok();
    },
  };
  const result = await run('produce', { method: 'craft', item: 'stick', count: 13, maxCraftBatch: 3 }, mc);
  assert.equal(result.status, 'ok');
  assert.equal(result.confirmed, 16);
  assert.deepEqual(calls, [3, 3]);
});

test('multi-ore expedition delegates a budgeted descent and resumes exact net deficits', async () => {
  const inventory = { raw_iron: 64, raw_gold: 64, diamond: 31, iron_pickaxe: 1 };
  let pos = p(0.5, -47, 0.5), mode = 'open', free = 2, remainingUses = 15;
  const veins = [
    { pos: p(2, -50, 0), block: 'deepslate_iron_ore', item: 'raw_iron' },
    { pos: p(2, -50, 1), block: 'deepslate_gold_ore', item: 'raw_gold' },
    { pos: p(3, -50, 1), block: 'deepslate_diamond_ore', item: 'diamond' },
  ];
  const moves = [], dug = [], throws = [];
  const mc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos, inventory: { ...inventory }, emptySlots: free, food: 20, yaw: 0 };
      assert.equal(what, 'blocks', 'vertical routing needs no speculative box read');
      return { blocks: positions.map((pos) => ({ pos, state: 'known', block: !dug.includes(posKey(pos))
        ? veins.find((v) => posKey(v.pos) === posKey(pos))?.block ?? 'air' : 'air' })) };
    },
    find: async (args) => {
      if (args.kind === 'drops') return [];
      assert.equal(args.yMin, -54);
      assert.equal(args.yMax, -50);
      return veins.filter((v) => !dug.includes(posKey(v.pos)) && args.names.includes(v.block));
    },
    move: async (raw) => {
      const args = validateCapabilityArgs('mc.move', raw);
      moves.push(raw);
      if (mode === 'open') {
        assert.equal(args.route, 'safe');
        assert.equal(args.maxBreak, 0);
        assert.equal(args.level?.y ?? args.to?.y, -50);
        mode = 'enclosed';
        pos = p(1.5, -49, 0.5);
        return { status: 'partial', effects: 'partial', reached: false, reason: 'no_path', pos };
      }
      if (!args.work) {
        const targetY = args.level?.y ?? args.to?.y;
        assert.equal(targetY, -50);
        assert.equal(args.maxPlace, 0);
        if (args.route === 'safe') return { ...blocked('no_path'), reached: false, pos };
        assert.equal(args.route, 'wilderness');
        assert.equal(args.maxBreak, remainingUses - 1);
        pos = args.to ?? p(pos.x, targetY, pos.z);
        remainingUses -= 3;
        return { status: 'partial', effects: 'partial', reached: true, pos, edits: { broken: 3, placed: 0 } };
      }
      assert.equal(args.work.op, 'dig');
      const ids = args.work.targets.map(posKey);
      return ok({ reached: true, pos, selected: { id: ids[0], stance: pos }, coveredIds: ids });
    },
    dig: async ({ pos, expectedBlock, autoApproach }) => {
      const vein = veins.find((v) => posKey(v.pos) === posKey(pos));
      assert.ok(vein && !dug.includes(posKey(pos)));
      assert.equal(expectedBlock, vein.block);
      assert.equal(autoApproach, false);
      dug.push(posKey(pos));
      inventory[vein.item]++;
      remainingUses--;
      if (dug.length === 1) {
        free = 0;
        inventory.cobbled_deepslate = 12;
        return { status: 'partial', effects: 'partial', broken: true };
      }
      return ok({ broken: true });
    },
    drop: async (args) => {
      throws.push(args);
      for (const item of ['raw_iron', 'raw_gold', 'diamond']) assert.ok(args.keepItems.includes(item));
      delete inventory.cobbled_deepslate;
      free = 1;
      return { status: 'partial', effects: 'partial', count: 12, item: 'cobbled_deepslate', reason: 'step_away_failed' };
    },
  };
  const params = validatePlaybookParams('gather', { quotas: { raw_iron: 1, raw_gold: 1, diamond: 1 }, basis: 'net_gain',
    workY: -50, yMin: -54, yMax: -50, maxBreakBudget: 2000, maxPlaceBudget: 0, lightCaves: false });
  const expedition = (checkpoint) => PLAYBOOK_MODULES.gather.run(params, {
    mc, helpers: createHelpers(mc), budget, runtimeCtx: { checkpoint }, get tactical() {
      return { terrain: { mode }, tools: { bestPickaxe: 'iron_pickaxe', bestTier: 'iron', remainingUses }, capacity: { emptySlots: free } };
    },
  });
  const early = await expedition();
  assert.equal(early.reason, 'inventory_full');
  assert.equal(early.effects, 'partial');
  assert.equal(early.confirmed, 1);
  assert.equal(early.remaining, 2);
  assert.equal(early.bookState.blocksBrokenUsed, 4);
  assert.equal(early.recovery.playbook, 'transfer');
  assert.equal((await run('transfer', early.recovery.params, mc)).status, 'ok');
  const done = await expedition({ bookState: early.bookState, confirmed: early.confirmedByItem });
  assert.equal(done.status, 'ok', JSON.stringify(done));
  assert.equal(done.confirmed, 2, 'the pre-recovery pickup is not credited twice');
  assert.deepEqual(done.quotaProgress, params.quotas);
  assert.equal(done.bookState.blocksBrokenUsed, 6);
  assert.equal(dug.length, 3);
  assert.equal(moves.filter((m) => m.work).length, 2);
  assert.equal(throws.length, 1);
});

test('place resumes after a partial reflex without clicking the verified cell again', async () => {
  const cells = [p(6, 64, 1), p(6, 64, 2), p(6, 64, 3)];
  const placed = new Set(), work = [], clicks = [];
  let pos = p(0.5, 64, 0.5);
  const mc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos, inventory: { cobblestone: 3 } }
      : { blocks: positions.map((pos) => ({ pos, state: 'known', block: placed.has(posKey(pos)) ? 'cobblestone' : 'air' })) },
    move: async ({ work: batch }) => {
      work.push(batch.targets);
      pos = p(5.5, 64, 2.5);
      return ok({ reached: true, pos, coveredIds: batch.targets.map(posKey) });
    },
    equip: async () => ok({ equipped: true }),
    use: async ({ aim }) => {
      clicks.push(posKey(aim.pos));
      placed.add(posKey(aim.pos));
      return clicks.length === 1 ? { status: 'partial', effects: 'partial', reason: 'paused_by_reflex' } : ok({ confirmed: true });
    },
  };
  const args = validatePlaybookParams('place', { block: 'cobblestone', cells: cells.map((pos) => ({ pos })) });
  const place = () => PLAYBOOK_MODULES.place.run(args, { mc, helpers: createHelpers(mc), budget, tactical: {} });
  const first = await place();
  assert.equal(first.status, 'checkpoint');
  assert.equal(first.confirmed, 1);
  assert.equal(first.remaining, 2);
  const resumed = await place();
  assert.equal(resumed.status, 'ok');
  assert.equal(resumed.placed, 2);
  assert.deepEqual(clicks, cells.map(posKey));
  assert.deepEqual(work, [cells, cells.slice(1)]);
});

test('stale notSent close keeps a verified transfer; a fenced write still stops the run', async () => {
  let count = 0, fenced = false;
  const seen = [];
  const chest = p(1, 64, 0);
  const mc = {
    observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0), inventory: { coal: count } } :
      { id: 8, inventoryStart: 27, playerSlots: [], containerSlots: [{ slot: 0, name: 'coal', count: 5 }] },
    use: async () => ok({ window: { id: 8 } }),
    window: async (args) => {
      seen.push(args.action);
      if (args.action === 'close') return blocked('window_stale');
      assert.deepEqual(args, { action: 'quickMove', slot: 0, windowId: 8 });
      if (fenced) return { status: 'blocked', fenced: true, dispatch: 'notSent' };
      count += 5;
      return ok({ count: 30, changedSlots: [
        { slot: 0, before: { name: 'coal', count: 5 }, after: null },
        { slot: 62, before: null, after: { name: 'coal', count: 5 } },
      ] });
    },
  };
  const res = await run('transfer', { mode: 'fetch', item: 'coal', count: 5, chestPos: chest }, mc);
  assert.equal(res.status, 'ok');
  assert.equal(res.confirmed, 5, 'confirmed slot deltas override the count hint');
  fenced = true;
  const unknown = await run('transfer', { mode: 'fetch', item: 'coal', count: 5, chestPos: chest }, mc);
  assert.equal(unknown.effects, 'unknown');
  assert.equal(unknown.confirmed, 0);
  assert.deepEqual(seen, ['quickMove', 'close', 'quickMove', 'close']);
});

test('breeding resume feeds only the pending mate', async () => {
  let wheat = 2, paused = true;
  const fed = [];
  const mc = {
    observe: async () => ({ pos: p(0, 64, 0), inventory: { wheat } }),
    find: async () => [1, 2].map((id) => ({ id, name: 'cow', pos: p(id, 64, 0) })),
    equip: async () => ok({ equipped: true }),
    use: async ({ aim }) => {
      if (aim.entityId === 2 && paused) return { ...blocked('paused_by_reflex') };
      fed.push(aim.entityId);
      wheat--;
      return ok({ confirmed: true });
    },
  };
  const first = await run('tend', { action: 'breed', entityIds: [1, 2] }, mc);
  assert.equal(first.status, 'checkpoint');
  assert.equal(first.animals[0].mateId, 2);
  paused = false;
  const done = await run('tend', { action: 'breed', entityIds: [1, 2], cooldowns: first.animals }, mc);
  assert.equal(done.status, 'ok');
  assert.equal(done.pairsFed, 1);
  assert.deepEqual(fed, [1, 2]);
});

test('receipt classification distinguishes dry pause, partial progress, and actual uncertainty', async () => {
  const helpers = createHelpers(null);
  const dry = { status: 'blocked', reason: 'paused_by_reflex', wholeCallNotSent: true };
  const known = { status: 'partial', effects: 'partial', reason: 'paused_by_reflex' };
  const unrelatedReason = { status: 'blocked', reason: 'unconfirmed_effect', dispatch: 'notSent' };
  assert.equal(helpers.classifyReceipt, classifyReceipt);
  assert.deepEqual(helpers.classifyReceipt(dry), {
    outcome: 'paused_by_reflex', isUnknown: false, isReflexPause: true, isPartial: false,
    isNotSent: true, isRejected: false, canContinue: true,
  });
  assert.equal(helpers.classifyReceipt(known).isPartial, true);
  assert.equal(helpers.classifyReceipt(unrelatedReason).isUnknown, false);
  for (const receipt of [{ effects: 'unknown' }, { dispatch: 'inDoubt' }, { cursorUnknown: true },
    { fenced: true }, { dispatch: 'sent', confirmed: false }, { dispatch: 'sent', effects: 'partial', unconfirmed: [{}] }]) {
    assert.equal(helpers.classifyReceipt(receipt).canContinue, false);
  }
  let calls = 0;
  assert.equal(await helpers.retryOnReflexPause(async () => { calls++; return known; }), known);
  assert.equal(calls, 1);

  let emits = 0;
  const ctx = { emit: async () => ++emits === 1 ? blocked('rate_limit') : ok({ sent: true }) };
  await helpers.narrate(ctx, 'test', '先探探路。');
  await helpers.narrate(ctx, 'test', '这边能走。');
  await helpers.narrate(ctx, 'test', '别刷屏。');
  assert.equal(emits, 2, 'blocked chat does not consume the cooldown');
});

test('an explicit make_room stash keeps quota stock and does not throw', async () => {
  const chest = p(1, 64, 0);
  const world = new ChestWorld([{ name: 'dirt', count: 13 }, { name: 'cobbled_deepslate', count: 2 }],
    [{ pos: chest, slots: [] }]);
  world.mc.drop = async () => assert.fail('configured storage takes precedence over tossing');
  const result = await run('transfer', { mode: 'make_room', chestPos: chest, minEmptySlots: 35, keepItems: ['cobbled_deepslate'] }, world.mc);
  assert.equal(result.status, 'ok');
  assert.equal(result.confirmed, 1);
  assert.deepEqual(world.bag.map((s) => s.name), ['cobbled_deepslate']);
  assert.equal(world.chests[0].slots[0].count, 13);
});

test('a dirty cursor stays unresolved when a stale close cannot prove it settled', async () => {
  const mc = {
    observe: async () => ({ id: 3, inventoryStart: 27, cursor: { name: 'coal', count: 1 } }),
    use: async () => ok({ window: { id: 3 } }),
    window: async ({ action }) => {
      assert.equal(action, 'close');
      return blocked('window_stale');
    },
  };
  const result = await createHelpers(mc).withContainerWindow(p(1, 64, 0), { approach: false },
    () => assert.fail('do not write through a dirty cursor'));
  assert.equal(result.closeUnconfirmed, true);
  assert.equal(result.closeEffects, 'unknown');
});

test('a successful final hop does not wash out a verified partial move', async () => {
  const moves = [];
  const mc = {
    observe: async () => ({ pos: p(0, 64, 0) }),
    move: async (args) => {
      moves.push(args);
      return moves.length === 1 ? { status: 'partial', effects: 'partial', reached: true, pos: args.to, edits: { broken: 2, placed: 1 } }
        : ok({ reached: true, pos: args.to, edits: { broken: 1, placed: 0 } });
    },
  };
  const result = await createHelpers(mc).moveSegmented(p(10, 64, 0), {
    segmentDist: 5, maxBreak: 5, maxPlace: 2, snap: { pos: p(0, 64, 0) },
  });
  assert.equal(result.reached, true);
  assert.equal(result.effects, 'partial');
  assert.deepEqual(result.edits, { broken: 3, placed: 1 });
  assert.equal(moves[1].maxBreak, 3);
  assert.equal(moves[1].maxPlace, 1);
});

test('sandbox gather drives one body GoalSet for three covered veins', async (t) => {
  const { body, ctx } = fixtureBody({ iron_pickaxe: 1 }, { position: p(0.5, -50, 0.5) });
  for (let x = -6; x <= 8; x++) for (let z = -4; z <= 4; z++) body.setBlock(p(x, -51, z), 'stone');
  const veins = [[p(2, -50, 0), 'deepslate_iron_ore'], [p(2, -50, 1), 'deepslate_gold_ore'], [p(3, -50, 1), 'deepslate_diamond_ore']];
  for (const [pos, name] of veins) body.setBlock(pos, name);
  const quotas = { raw_iron: 1, raw_gold: 1, diamond: 1 };
  const runner = new ScriptRunner({ overrideDir: null, wallMs: 8000 });
  t.after(() => runner.close());
  const moves = [], digs = [];
  const result = await runner.run({
    playbook: 'gather', params: validatePlaybookParams('gather', { quotas, workY: -50, maxPlaceBudget: 0, silent: true }),
    maxReadCalls: 90, maxWriteCalls: 20,
    getTactical: () => ({ terrain: { mode: 'enclosed' }, tools: { bestPickaxe: 'iron_pickaxe', bestTier: 'iron', remainingUses: 240 } }),
  }, async (id, args) => {
    const receipt = await body.execute(id, args, ctx);
    if (id === 'mc.move' && args.work) moves.push(receipt);
    if (id === 'mc.dig') digs.push([args.pos, args.expectedBlock]);
    return receipt;
  });
  assert.equal(result.state, 'ok');
  assert.equal(result.returned.status, 'ok', JSON.stringify(result.returned));
  assert.deepEqual(result.returned.confirmedByItem, quotas);
  assert.deepEqual(digs, veins);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].coveredIds.length, 3);
});

test('gather hands worn tools to sustain and resumes the same quota after a verified spare withdrawal', async () => {
  const inventory = { iron_pickaxe: 1, diamond: 7 };
  const ore = p(2, -50, 0), chest = p(1, -50, 0), pos = p(0.5, -50, 0.5);
  const worn = { slot: 9, name: 'iron_pickaxe', count: 1, damage: 249, maxStackSize: 1 };
  const spare = { slot: 0, name: 'iron_pickaxe', count: 1, damage: 10, maxStackSize: 1 };
  let open = false, borrowed = false, equipped = false, mined = false;
  const mc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos, inventory: { ...inventory }, emptySlots: 30 };
      if (what === 'containers') return { containers: [{ pos: chest, containerType: 'chest', items: [spare] }] };
      if (what === 'blocks') return { blocks: positions.map((pos) => ({ pos, state: 'known',
        block: posKey(pos) === posKey(ore) && !mined ? 'deepslate_diamond_ore' : 'air' })) };
      return { id: open ? 4 : 0, inventoryStart: open ? 27 : 9, isPlayerInventory: !open,
        playerSlots: [worn, ...(borrowed ? [{ ...spare, slot: 10, windowSlot: open ? 28 : 10 }] : [])],
        containerSlots: open && !borrowed ? [spare] : [] };
    },
    find: async (args) => args.kind === 'drops' ? [] : args.kind === 'blocks' && args.names?.includes('deepslate_diamond_ore')
      ? (mined ? [] : [{ pos: ore, block: 'deepslate_diamond_ore' }]) : [],
    move: async ({ work }) => ok({ reached: true, pos, ...(work && { coveredIds: work.targets.map(posKey) }) }),
    use: async () => { open = true; return ok({ window: { id: 4 } }); },
    window: async ({ action, slot }) => {
      if (action === 'close') { open = false; return ok(); }
      assert.equal(action, 'quickMove', 'tool restock may borrow but cannot craft');
      assert.equal(slot, 0);
      borrowed = true;
      inventory.iron_pickaxe++;
      return ok({ changedSlots: [{ slot: 0, before: spare, after: null }, { slot: 28, before: null, after: spare }] });
    },
    equip: async ({ slot }) => {
      assert.equal(slot, 10);
      equipped = true;
      return ok({ equipped: true });
    },
    dig: async ({ expectedBlock }) => {
      assert.equal(equipped, true);
      assert.equal(expectedBlock, 'deepslate_diamond_ore');
      mined = true;
      inventory.diamond++;
      return ok({ broken: true });
    },
  };
  const params = validatePlaybookParams('gather', { quotas: { diamond: 1 }, basis: 'net_gain', allowToolCraft: false, minDurability: 10 });
  const gather = (checkpoint) => PLAYBOOK_MODULES.gather.run(params, {
    mc, helpers: createHelpers(mc), budget, runtimeCtx: { checkpoint },
    get tactical() { return { tools: { bestPickaxe: 'iron_pickaxe', bestTier: 'iron', remainingUses: equipped ? 240 : 1 } }; },
  });
  const wornTool = await gather();
  assert.equal(wornTool.reason, 'needs_tool');
  assert.equal(wornTool.remainingByItem.diamond, 1);
  assert.deepEqual(wornTool.recovery, { playbook: 'sustain', params: { needs: ['tool'], minToolTier: 3, minDurability: 10, maxCrafts: 0 } });
  assert.equal((await run('sustain', wornTool.recovery.params, mc)).status, 'ok');
  const resumed = await gather({ bookState: wornTool.bookState, confirmed: wornTool.confirmedByItem });
  assert.equal(resumed.status, 'ok');
  assert.equal(resumed.confirmedByItem.diamond, 1);
  assert.equal(inventory.diamond, 8);
});

test('gather steps off its support before digging an underfoot block', async () => {
  const { body, ctx } = fixtureBody({ iron_pickaxe: 1 }, { navigationMode: 'engine' });
  const ore = p(0, 63, 0), moves = [];
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) body.setBlock(p(x, 63, z), 'stone');
  body.setBlock(p(0, 62, 0), 'stone');
  body.setBlock(ore, 'coal_ore');
  const mc = {
    observe: (args) => body.execute('mc.observe', args, ctx),
    find: (args) => body.execute('mc.find', args, ctx),
    move: async (args) => {
      moves.push(args);
      assert.equal(args.route, 'safe');
      assert.equal(args.maxBreak, 0);
      assert.equal(args.maxPlace, 0);
      return body.execute('mc.move', args, ctx);
    },
    dig: (args) => {
      assert.notEqual(posKey(p(Math.floor(body.pos.x), 63, Math.floor(body.pos.z))), posKey(ore));
      return body.execute('mc.dig', args, ctx);
    },
  };
  const result = await run('gather', { item: 'coal', target: 1, route: 'safe', maxPlaceBudget: 0 }, mc);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.confirmed, 1);
  assert.deepEqual(moves[0].work.targets, [ore]);
  assert.equal(body.blockAt(ore), 'air');
});

function workFixture({ cells, move, dig }) {
  let pos = p(0.5, 64, 0.5), coal = 0;
  const dug = new Set(), goals = [], attempts = [];
  const mark = (target) => { dug.add(posKey(target)); coal++; };
  const mc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos, inventory: { iron_pickaxe: 1, coal }, emptySlots: 30 };
      if (what === 'window') return { playerSlots: [{ slot: 36, name: 'iron_pickaxe' }] };
      assert.equal(what, 'blocks');
      return { blocks: positions.map((pos) => ({ pos, state: 'known',
        block: cells.some((cell) => posKey(cell) === posKey(pos)) && !dug.has(posKey(pos)) ? 'coal_ore' : 'air' })) };
    },
    find: async ({ kind }) => kind === 'blocks' ? cells.filter((pos) => !dug.has(posKey(pos))).map((pos) => ({ pos, block: 'coal_ore' })) : [],
    move: async (args) => {
      assert.equal(args.route, 'safe');
      goals.push(args.work.targets);
      const receipt = move({ pos, targets: args.work.targets, attempt: goals.length });
      if (receipt.pos) pos = receipt.pos;
      return receipt;
    },
    dig: async (args) => {
      attempts.push(args.pos);
      assert.equal(args.autoApproach, false);
      return dig ? dig({ args, attempt: attempts.length, mark, moveTo: (next) => { pos = next; } }) : (mark(args.pos), ok({ broken: true }));
    },
  };
  return { mc, goals, attempts };
}

test('gather trusts the body to walk out of a feet hazard before working', async () => {
  const ore = p(3, 64, 0);
  let feetHazard = true;
  const { mc, goals } = workFixture({ cells: [ore], move: () => {
    assert.equal(feetHazard, true);
    feetHazard = false;
    return ok({ reached: true, pos: p(2.5, 64, 0.5), coveredIds: [posKey(ore)] });
  }, dig: ({ args, mark }) => {
    assert.equal(feetHazard, false);
    mark(args.pos);
    return ok({ broken: true });
  } });
  const result = await PLAYBOOK_MODULES.gather.run({ item: 'coal', net_gain: 1, route: 'safe' }, {
    mc, helpers: createHelpers(mc), budget, get tactical() { return { hazards: { feetHazard } }; },
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.confirmed, 1);
  assert.deepEqual(goals, [[ore]]);
});

test('gather refreshes and replans its work face after a dry reflex pause', async () => {
  const ore = p(2, 64, 0), afterReflex = p(-1.5, 64, 0.5);
  const { mc, goals, attempts } = workFixture({ cells: [ore], move: ({ pos, attempt }) => {
    if (attempt === 2) assert.deepEqual(pos, afterReflex);
    return ok({ reached: true, pos: p(1.5, 64, 0.5), coveredIds: [posKey(ore)] });
  }, dig: ({ args, attempt, mark, moveTo }) => {
    if (attempt === 1) { moveTo(afterReflex); return blocked('paused_by_reflex'); }
    mark(args.pos);
    return ok({ broken: true });
  } });
  const result = await run('gather', { item: 'coal', net_gain: 1, route: 'safe', maxRetries: 0 }, mc);
  assert.deepEqual([result.status, result.effects, result.confirmed], ['ok', 'confirmed', 1]);
  assert.equal(result.bookState.blocksBrokenUsed, 1);
  assert.deepEqual(goals, [[ore], [ore]]);
  assert.deepEqual(attempts, [ore, ore]);
});

test('gather resets consecutive route misses on real movement and verified breaks', async () => {
  const [a, b, c, d, e] = [2, 10, 8, 15, 18].map((x) => p(x, 64, 0));
  const steps = [a, b, b, c, d, e];
  const { mc, goals, attempts } = workFixture({ cells: [a, b, c, d, e], move: ({ pos, targets, attempt }) => {
    const stepped = steps[attempt - 1];
    assert.deepEqual(targets, [stepped]);
    if (attempt === 1) return { ...blocked('no_path'), reached: false, pos };
    if (attempt === 2) return { status: 'partial', effects: 'partial', reached: false, pos: p(7.5, 64, 0.5), reason: 'search_budget' };
    return ok({ reached: true, pos, coveredIds: [3, 5].includes(attempt) ? [] : targets.map(posKey) });
  } });
  mc.find = async ({ kind }) => kind === 'blocks' && steps[goals.length] ? [{ pos: steps[goals.length], block: 'coal_ore' }] : [];
  const result = await run('gather', { quotas: { coal: 2 }, route: 'safe', maxRetries: 1 }, mc);
  assert.deepEqual([result.status, result.effects, result.confirmed], ['ok', 'partial', 2]);
  assert.deepEqual(result.bookState.failedClusters, [a, b, d].map(posKey));
  assert.deepEqual(attempts, [c, e]);
});

test('empty work coverage marks every attempted target and exhausts the route retry budget', async () => {
  const cells = [2, 3, 15, 16, 32].map((x) => p(x, 64, 0));
  const { mc, goals, attempts } = workFixture({ cells, move: ({ pos, attempt }) => {
    assert.ok(attempt <= 2, 'empty coverage must not loop or cause speculative digs');
    return ok({ reached: true, pos, selected: null, coveredIds: [] });
  } });
  const result = await run('gather', { item: 'coal', net_gain: 1, route: 'safe', maxRetries: 1 }, mc);
  assert.deepEqual([result.status, result.reason, result.attempts, result.remaining], ['escalate', 'no_stance', 2, 1]);
  assert.deepEqual(goals, [cells.slice(0, 2), cells.slice(2, 4)]);
  assert.deepEqual(result.bookState.failedClusters, cells.slice(0, 4).map(posKey));
  assert.deepEqual(attempts, []);
});

test('gather stops before another search when a verified navigation edit satisfies the quota', async () => {
  const ore = p(3, 64, 0);
  let pos = p(0.5, 64, 0.5), coal = 0, searches = 0;
  const mc = {
    observe: async ({ what }) => what === 'state' ? { pos, inventory: { iron_pickaxe: 1, coal } }
      : { playerSlots: [{ slot: 36, name: 'iron_pickaxe' }] },
    find: async ({ kind }) => { assert.equal(kind, 'blocks'); searches++; return [{ pos: ore, block: 'coal_ore' }]; },
    move: async ({ route, work }) => {
      assert.deepEqual(work.targets, [ore]);
      if (route === 'safe') return { ...blocked('no_path'), pos, reached: false };
      pos = p(2.5, 64, 0.5);
      coal++;
      return { status: 'partial', effects: 'partial', reached: false, pos, coveredIds: [], edits: { broken: 1, placed: 0 } };
    },
    dig: async () => assert.fail('the quota is already satisfied'),
  };
  const result = await run('gather', { quotas: { coal: 1 }, route: 'wilderness' }, mc);
  assert.deepEqual([result.status, result.effects, result.confirmed, searches], ['ok', 'partial', 1, 1]);
  assert.equal(result.bookState.blocksBrokenUsed, 1);
});

test('gather accepts a loaded target beside an unloaded chunk and honors the break cap', async () => {
  const edge = p(15, 64, 0), cells = [edge, p(13, 64, 0)];
  const { mc, attempts } = workFixture({ cells, move: () => ok({
    reached: true, pos: p(13.5, 64, 1.5), coveredIds: [posKey(edge)],
  }) });
  const observe = mc.observe;
  mc.observe = async (args) => {
    const receipt = await observe(args);
    if (args.what === 'blocks') receipt.blocks = receipt.blocks.map((b) => b.pos.x < 16 ? b : { pos: b.pos, state: 'unloaded' });
    return receipt;
  };
  const result = await run('gather', { block: 'coal_ore', net_gain: 2, maxBreakBudget: 1, collectDrops: false, route: 'safe' }, mc);
  assert.deepEqual([result.reason, result.confirmed, result.remaining], ['break_budget_exhausted', 1, 1]);
  assert.equal(result.bookState.blocksBrokenUsed, 1);
  assert.deepEqual(attempts, [edge]);
});

test('flora gathering delegates approach on its first dig without a second attempt', async () => {
  const grass = p(1, 64, 0), attempts = [];
  const mc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), inventory: {} }),
    find: async () => [{ pos: grass, block: 'grass' }],
    dig: async (args) => { attempts.push(args); return blocked('out_of_reach'); },
  };
  const result = await run('gather', { item: 'wheat_seeds', net_gain: 1, collectDrops: false }, mc);
  assert.deepEqual([result.reason, result.confirmed], ['out_of_reach', 0]);
  assert.deepEqual(attempts, [{ pos: grass, expectedBlock: 'grass', requireDrops: false, collect: false, autoApproach: true }]);
});

test('transfer preserves fatal window receipt certainty and stops before another write', async () => {
  const mc = { observe: async () => ({ pos: p(0, 64, 0), inventory: {} }), window: async () => assert.fail('fatal window') };
  for (const effects of ['partial', 'confirmed', 'unknown', undefined]) {
    const helpers = { ...createHelpers(mc), withContainerWindow: async () => ({ fatal: true, ok: false, reason: 'window_interrupted', effects }) };
    const result = await PLAYBOOK_MODULES.transfer.run({ mode: 'fetch', item: 'coal', count: 2, chestPos: p(1, 64, 0) }, { mc, helpers, budget });
    assert.deepEqual([result.status, result.reason, result.effects, result.confirmed, result.remaining],
      ['escalate', 'window_interrupted', effects ?? 'unknown', 0, 2]);
  }
});

test('fluid placement keeps partial effects and counts only a verified bucket exchange and water source', async () => {
  for (const [effects, exchange, status, reported, count] of [
    ['partial', true, 'ok', 'partial', 1],
    ['partial', false, 'escalate', 'partial', 0],
    ['unknown', false, 'escalate', 'unknown', 0],
  ]) {
    let poured = false, uses = 0;
    const target = p(1, 63, 1);
    const mc = {
      observe: async ({ what, positions }) => what === 'state'
        ? { pos: p(0.5, 64, 0.5), inventory: poured && exchange ? { bucket: 1 } : { water_bucket: 1 } }
        : { blocks: positions.map((pos) => ({ pos, state: 'known', block: poured ? 'water' : 'air', properties: { level: 0 } })) },
      equip: async () => ok({ equipped: true }),
      use: async () => { uses++; poured = true; return { status: 'partial', dispatch: 'sent', effects }; },
    };
    const result = await run('place', { mode: 'fluid', pos: target }, mc);
    assert.deepEqual([result.status, result.effects, result.confirmed, uses], [status, reported, count, 1]);
  }
});

test('tend accepts a partial open only when the live window verifies the receipt', async () => {
  const station = p(1, 64, 0);
  for (const [effects, generation, status, closes] of [
    ['partial', 4, 'ok', 1], ['partial', 5, 'escalate', 0], ['unknown', 4, 'escalate', 0],
  ]) {
    let closed = 0;
    const mc = {
      observe: async ({ what }) => what === 'state' ? { pos: p(0, 64, 0) } : { id: 7, windowGeneration: generation, type: 'furnace' },
      use: async () => ({ status: 'partial', effects, dispatch: 'sent', window: { id: 7, generation: 4 } }),
      window: async (args) => { closed++; assert.deepEqual(args, { action: 'close', windowId: 7, generation: 4 }); return ok(); },
    };
    const result = await run('tend', { action: 'interact', pos: station, openWindow: true }, mc);
    assert.deepEqual([result.status, result.effects, closed], [status, effects, closes]);
    if (closes) assert.deepEqual([result.confirmed, result.remaining, result.windowType], [1, 0, 'furnace']);
  }
});

test('tend reuses the seed hand and forwards actual drop-sweep stops before and after replanting', async () => {
  const crops = [p(1, 64, 0), p(2, 64, 0)];
  for (const [seeds, effects, reason, replanted, equipped] of [
    [0, 'partial', 'pickup_interrupted', 0, 0], [2, 'partial', 'pickup_interrupted', 2, 1], [2, 'unknown', 'unconfirmed_effect', 2, 1],
  ]) {
    let equips = 0;
    const planted = new Set(crops.map(posKey));
    const mc = {
      observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { wheat_seeds: seeds } }
        : { blocks: positions.map((pos) => ({ pos, state: 'known', block: planted.has(posKey(pos)) ? 'wheat' : 'air', properties: { age: 7 } })) },
      find: async () => crops.map((pos) => ({ pos, block: 'wheat' })),
      dig: async ({ pos }) => { assert.ok(planted.delete(posKey(pos))); return ok({ broken: true }); },
      equip: async () => { equips++; return ok({ equipped: true }); },
      use: async ({ aim }) => {
        planted.add(posKey(p(aim.pos.x, aim.pos.y + 1, aim.pos.z)));
        return { status: 'partial', effects: 'partial', dispatch: 'sent' };
      },
    };
    const helpers = { ...createHelpers(mc), sweepDrops: async () => ({ fatal: reason, effects }) };
    const result = await PLAYBOOK_MODULES.tend.run({ action: 'harvest', target: 'wheat' }, { mc, helpers, budget });
    assert.deepEqual([result.status, result.reason, result.effects, result.harvested, result.replanted, equips],
      ['escalate', reason, effects, seeds ? 2 : 1, replanted, equipped]);
  }
});

test('place and tend do not retry a target omitted from body work coverage', async () => {
  const cells = [p(6, 64, 0), p(7, 64, 0)];
  for (const book of ['place', 'tend']) {
    const batches = [], clicks = [];
    const mc = {
      observe: async ({ what, positions }) => what === 'state' ? { pos: p(0.5, 64, 0.5), inventory: { wheat_seeds: 2, dirt: 2 } }
        : { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'air' })) },
      find: async () => cells.map((pos) => ({ pos: { ...pos, y: pos.y - 1 }, block: 'farmland' })),
      move: async ({ work }) => { batches.push(work.targets); return ok({ reached: true, pos: p(6.5, 64, 0.5), coveredIds: [posKey(cells[1])] }); },
      equip: async () => ok({ equipped: true }),
      use: async ({ aim, autoApproach }) => { clicks.push(aim.pos.x); assert.equal(autoApproach, false); return ok(); },
    };
    const args = book === 'place' ? { block: 'dirt', cells: cells.map((pos) => ({ pos })) } : { action: 'replant', target: 'wheat' };
    const result = await run(book, args, mc);
    assert.deepEqual([result.confirmed, result.remaining], [1, 1]);
    assert.deepEqual(batches, [cells]);
    assert.deepEqual(clicks, [cells[1].x]);
  }
});

test('tend bases the next approach on the pose after an auto-approaching use', async () => {
  let pos = p(0.5, 64, 0.5), planted = 0;
  const soil = [p(1, 63, 0), p(7, 63, 0)];
  const mc = {
    observe: async ({ what, positions }) => what === 'state' ? { pos, inventory: { wheat_seeds: 2 } }
      : { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'air' })) },
    find: async () => soil.map((pos) => ({ pos, block: 'farmland' })),
    move: async () => assert.fail('the next cell is already within reach of the refreshed pose'),
    equip: async () => ok({ equipped: true }),
    use: async ({ autoApproach }) => {
      assert.equal(autoApproach, true);
      if (++planted === 1) pos = p(4.5, 64, 0.5);
      return ok();
    },
  };
  assert.equal((await run('tend', { action: 'replant', target: 'wheat' }, mc)).replanted, 2);
});
