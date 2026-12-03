import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCapabilityArgs } from '../../dist/contracts/capabilities.js';
import { validatePlaybookParams } from '../../dist/contracts/playbooks.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
import { NavigationMovements, routeSpec } from '../../dist/body/navigation/index.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { parkourCandidates } from '../../dist/body/navigation/parkour.js';
import { executeLook } from '../../dist/body/v5/control-executor.js';
import { executeWindow } from '../../dist/body/v5/window-executor.js';
import { compilePlacementSpec } from '../../dist/body/world/placement-spec.js';
import { BlockWritePolicy } from '../../dist/policy/index.js';

const p = (x, y, z) => ({ x, y, z });
const ok = (fields = {}) => ({ status: 'ok', effects: 'confirmed', ...fields });
const blocked = (reason, extra = {}) => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason, ...extra });
const budget = { nearLimit: () => false };

function runPlaybook(book, args, mc) {
  return PLAYBOOK_MODULES[book].run(
    validatePlaybookParams(book, { ...args, ...(book !== 'survey' && { silent: true }) }),
    { mc, helpers: createHelpers(mc), budget },
  );
}

function makeSimpleTerrain(blocks = new Map()) {
  const source = {
    rawBlock(pos) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const entry = blocks.get(key);
      if (entry === undefined) {
        return { name: Math.floor(pos.y) < 64 ? 'stone' : 'air', position: pos, properties: {} };
      }
      if (typeof entry === 'string') return { name: entry, position: pos, properties: {} };
      return { name: entry.name, position: pos, properties: entry.properties ?? {} };
    },
  };
  return new TerrainView(source);
}

function encodeBox(min, max, blockAt) {
  const palette = [];
  const idx = new Map();
  const cells = [];
  const props = {};
  for (let y = min.y; y <= max.y; y++) {
    for (let z = min.z; z <= max.z; z++) {
      for (let x = min.x; x <= max.x; x++) {
        const raw = blockAt(x, y, z);
        const name = typeof raw === 'string' ? raw : raw.name;
        let id = idx.get(name);
        if (id === undefined) { id = palette.length; idx.set(name, id); palette.push(name); }
        cells.push(id);
        if (raw && typeof raw === 'object' && raw.props) {
          props[`${x},${y},${z}`] = raw.props;
        }
      }
    }
  }
  return { min, max, palette, cells, props };
}

test('V6.1 B3-1: safe route allows wooden doors (not trapdoors) and blocks jump/drop/parkour onto farmland', () => {
  const safe = routeSpec('safe');
  assert.equal(safe.allowOpenDoors, true);
  assert.equal(safe.maxBreak, 0);
  assert.equal(safe.maxPlace, 0);
  assert.equal(routeSpec({ mode: 'safe', allowOpenDoors: false }).allowOpenDoors, false);

  const policy = new BlockWritePolicy();
  // 1a. Jump up onto farmland (64 -> 64.9375) and drop down onto farmland (65 -> 63.9375) must be forbidden;
  // flat walk at same height onto farmland remains allowed.
  const farmBlocks = new Map([
    ['0,63,0', 'stone'],
    ['1,64,0', 'farmland'], // step-up / jump onto farmland at y=64.9375
    ['0,64,1', 'farmland'], // flat walk from (0,64,0) -> (0,64.9375,1)? No: put farmland at y=63 so surface is 63.9375 (drop from 64)
    ['-1,63,0', 'farmland'],
    ['0,63,-1', 'stone'],
    ['1,63,1', 'stone'],
    ['1,64,1', 'farmland'], // diagonal jump onto farmland
  ]);
  const terrain = makeSimpleTerrain(farmBlocks);
  const mv = new NavigationMovements({ terrain, spec: safe, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld' });

  const fromGround = mv.graph.identify({ x: 0, y: 64, z: 0 });
  const edgesFromGround = [...mv.neighbors(fromGround)].filter(Boolean);
  assert.equal(edgesFromGround.some((e) => e.x === 1 && e.z === 0 && e.motion === 'jump'), false, 'must not jump onto farmland');
  assert.equal(edgesFromGround.some((e) => e.x === 1 && e.z === 1 && e.motion === 'jump'), false, 'must not diagonal-jump onto farmland');

  // Drop from y=65 onto farmland at (1,63,0) (surface 63.9375, dy < -1 -> drop)
  const dropBlocks = new Map([
    ['0,64,0', 'stone'],
    ['1,63,0', 'farmland'],
    ['2,63,0', 'farmland'],
    ['0,63,0', 'stone'],
  ]);
  const dropTerrain = makeSimpleTerrain(dropBlocks);
  const dropMv = new NavigationMovements({ terrain: dropTerrain, spec: safe, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld' });
  const fromHigh = dropMv.graph.identify({ x: 0, y: 65, z: 0 });
  const dropEdges = [...dropMv.neighbors(fromHigh)].filter(Boolean);
  assert.equal(dropEdges.some((e) => e.x === 1 && e.z === 0 && (e.motion === 'drop' || e.motion === 'jump')), false, 'must not drop onto farmland');

  // Flat walking across adjacent farmland at identical surface height (63.9375 -> 63.9375) IS allowed
  const flatFarm = new Map([
    ['0,63,0', 'farmland'],
    ['1,63,0', 'farmland'],
  ]);
  const flatTerrain = makeSimpleTerrain(flatFarm);
  const flatMv = new NavigationMovements({ terrain: flatTerrain, spec: safe, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld' });
  const fromFarm = flatMv.graph.identify({ x: 0, y: 63.9375, z: 0 });
  const flatEdges = [...flatMv.neighbors(fromFarm)].filter(Boolean);
  assert.equal(flatEdges.some((e) => e.x === 1 && e.z === 0 && e.motion === 'walk'), true, 'flat walk across farmland must stay legal');

  // Parkour landing onto farmland must be forbidden
  const parkourBlocks = new Map([
    ['0,63,0', 'stone'],
    ['1,63,0', 'air'],
    ['2,63,0', 'farmland'],
    ['3,63,0', 'stone'],
  ]);
  const parkourTerrain = makeSimpleTerrain(parkourBlocks);
  const cands = [...parkourCandidates(parkourTerrain, { x: 0, y: 64, z: 0, medium: 'ground' }, safe)].filter(Boolean);
  assert.equal(cands.some((c) => c.landing.x === 2 && c.landing.z === 0), false, 'parkour must not land on farmland');

  // Safe mode opens closed oak_door, does NOT open closed oak_trapdoor
  const doorAndTrap = new Map([
    ['1,64,0', { name: 'oak_door', properties: { half: 'lower', open: false, facing: 'east' } }],
    ['1,65,0', { name: 'oak_door', properties: { half: 'upper', open: false, facing: 'east' } }],
    ['0,65,1', { name: 'oak_trapdoor', properties: { half: 'bottom', open: false } }],
  ]);
  const dtTerrain = makeSimpleTerrain(doorAndTrap);
  const dtMv = new NavigationMovements({ terrain: dtTerrain, spec: safe, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld' });
  const dtEdges = [...dtMv.neighbors(dtMv.graph.identify({ x: 0, y: 64, z: 0 }))].filter(Boolean);
  assert.equal(dtEdges.some((e) => e.x === 1 && e.z === 0 && e.toUse.length > 0), true, 'safe route opens wooden door');
  assert.equal(dtEdges.some((e) => e.x === 0 && e.z === 1), false, 'safe route does not flip oak_trapdoor');
});

test('V6.1 B3-2: tend supports large-radius harvest (>32 mature crops) and plant auto-normalizes crop-layer Y & skips water/grass', async () => {
  // 2a. Large 9x9 farm (80 mature wheat around water center) with radius: 24 and default maxActions
  const mature = [];
  for (let x = -4; x <= 4; x++) {
    for (let z = -4; z <= 4; z++) {
      if (x === 0 && z === 0) continue;
      mature.push({ pos: p(x, 65, z), block: 'wheat', props: { age: 7 } });
    }
  }
  const dug = [];
  const harvestMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: p(0.5, 65, 0.5), inventory: {} };
      if (what === 'blocks') {
        return { blocks: (positions ?? []).map((pos) => ({ state: 'known', pos, block: 'wheat', properties: { age: 7 } })) };
      }
      return {};
    },
    find: async ({ kind, name, names, limit }) => {
      assert.equal(kind, 'blocks');
      const list = names ?? (name ? [name] : []);
      if (list.includes('wheat')) return mature.slice(0, limit ?? 64);
      return [];
    },
    move: async () => ok({ reached: true }),
    dig: async ({ pos }) => { dug.push(pos); return ok({ broken: true }); },
    use: async () => ok(),
  };
  const hRes = await runPlaybook('tend', { action: 'harvest', radius: 24, replant: false }, harvestMc);
  assert.equal(hRes.status, 'ok', JSON.stringify(hRes));
  assert.equal(dug.length, 80, 'default harvest must not truncate an 80-cell 9x9 plot at 16 or 32');

  // 2b. Plant with origin at crop layer y=65 (farmland at y=64), center water & corner grass_block
  const planted = [];
  const gridBlock = (x, y, z) => {
    if (y === 64) {
      if (x === 1 && z === 1) return 'water';
      if (x === 2 && z === 2) return 'grass_block';
      return 'farmland';
    }
    return 'air';
  };
  const plantMc = {
    observe: async ({ what, min, max, positions }) => {
      if (what === 'state') return { pos: p(0.5, 65, 0.5), inventory: { wheat_seeds: 32 } };
      if (what === 'box') return encodeBox(min, max, gridBlock);
      if (what === 'blocks') {
        return { blocks: (positions ?? []).map((pos) => ({ state: 'known', pos, block: gridBlock(pos.x, pos.y, pos.z), properties: {} })) };
      }
      return {};
    },
    find: async ({ kind, name, names }) => {
      if (kind === 'blocks' && (name === 'water' || names?.includes('water'))) {
        return [{ pos: p(1, 64, 1), block: 'water', props: { level: 0 } }];
      }
      return [];
    },
    move: async () => ok({ reached: true }),
    equip: async () => ok(),
    use: async ({ aim }) => { planted.push(aim.pos); return ok(); },
  };
  const pRes = await runPlaybook('tend', { action: 'plant', origin: p(0, 65, 0), size: { x: 3, z: 3 }, crop: 'wheat' }, plantMc);
  assert.equal(pRes.status, 'ok', JSON.stringify(pRes));
  assert.equal(planted.length, 7, 'should plant all 7 farmland cells after auto-shifting crop-layer origin down 1');
  assert.equal(pRes.skipped, 2, 'water center and grass_block corner should be skipped cleanly');
});

test('V6.1 B3-3: produce picks in-bag coal recipe over charcoal for torch and passes recipe to mc.window(craft) -> driver.craft', async () => {
  const windowCalls = [];
  const inv = { coal: 8, stick: 8, oak_log: 16 };
  const mc = {
    observe: async ({ what }) => what === 'state'
      ? { pos: p(0.5, 64, 0.5), inventory: { ...inv } }
      : {},
    find: async ({ kind, name }) => {
      if (kind === 'recipes' && name === 'torch') {
        // Mirror MC 1.20.1 minecraft-data ordering: charcoal recipe FIRST, coal recipe SECOND.
        return [
          { yield: 4, requiresTable: false, cost: { charcoal: 1, stick: 1 } },
          { yield: 4, requiresTable: false, cost: { coal: 1, stick: 1 } },
        ];
      }
      return [];
    },
    window: async (args) => {
      windowCalls.push(args);
      inv.coal -= 1;
      inv.stick -= 1;
      inv.torch = (inv.torch ?? 0) + 4;
      return ok({ crafted: 4 });
    },
  };
  const res = await runPlaybook('produce', { method: 'craft', item: 'torch', count: 4 }, mc);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal(windowCalls.length, 1);
  assert.equal(windowCalls[0].action, 'craft');
  assert.deepEqual(windowCalls[0].recipe, { yield: 4, cost: { coal: 1, stick: 1 } }, 'must pick coal recipe from bag and pass it to mc.window');

  // Also verify window-executor forwards args.recipe to driver.craft(ctx)
  let forwardedCtx = null;
  const fakeDriver = {
    session: { bot: { currentWindow: null, inventory: { slots: [] } } },
    operation: async (_ctx, fn) => fn({ bot: { currentWindow: null, inventory: { slots: [] } }, epoch: 1 }),
    craft: async (_spec, ctx) => { forwardedCtx = ctx; return ok({ crafted: 4 }); },
  };
  const validated = validateCapabilityArgs('mc.window', { action: 'craft', item: 'torch', count: 4, recipe: { yield: 4, cost: { coal: 1, stick: 1 } } });
  const winRes = await executeWindow(fakeDriver, validated, { jobId: 'test' });
  assert.equal(winRes.status, 'ok');
  assert.deepEqual(forwardedCtx.recipe, { yield: 4, cost: { coal: 1, stick: 1 } });
});

test('V6.1 B3-4: survey(containers, inspect:true) approaches reachable chest within radius and records inspectReason on skipped ones', async () => {
  const moves = [];
  const nearChest = p(10, 64, 0);
  const farChest = p(40, 64, 0);
  let pos = p(0.5, 64, 0.5);
  const mc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos };
      if (what === 'containers') return { containers: [] };
      if (what === 'window') {
        return { id: 5, windowGeneration: 1, type: 'generic_9x3', inventoryStart: 27, inventoryStateStale: false, containerSlots: [{ slot: 0, name: 'coal', count: 12 }] };
      }
      return {};
    },
    find: async () => [
      { block: 'chest', pos: nearChest },
      { block: 'chest', pos: farChest },
    ],
    move: async (args) => {
      moves.push(args);
      pos = p(9.5, 64, 0.5);
      return ok({ reached: true, pos });
    },
    use: async () => ok({ window: { id: 5, generation: 1 } }),
    window: async () => ok(),
  };
  const res = await runPlaybook('survey', { kind: 'containers', radius: 16, inspect: true }, mc);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.ok(moves.length >= 1, 'should approach reachable container > 4.4 blocks away');
  assert.equal(moves[0].route, 'safe');
  const nearEntry = res.candidates.find((c) => c.pos.x === 10);
  const farEntry = res.candidates.find((c) => c.pos.x === 40);
  assert.equal(nearEntry.contents, 'inspected_nonempty');
  assert.equal(farEntry.inspectReason, 'out_of_radius');
});

test('V6.1 B3-5: placement-spec and place align side-by-side chests to perpendicular facing for double-chest merge', async () => {
  // 5a. placement-spec adopts adjacent single chest's perpendicular facing
  const blocks = new Map([
    ['0,64,0', { name: 'chest', properties: { facing: 'north', type: 'single' } }],
  ]);
  const terrain = makeSimpleTerrain(blocks);
  const compiled = compilePlacementSpec(terrain, { pos: p(1, 64, 0), block: 'chest' });
  assert.equal(compiled.footprint[0].expectedProps.facing, 'north', 'placing chest east of north-facing single chest adopts facing=north');

  // 5b. place cells batch aligns two adjacent chests to a shared perpendicular facing
  const placedUses = [];
  const placeMc = {
    observe: async ({ what, min, max, positions }) => {
      if (what === 'state') return { pos: p(0.5, 64, 2.5), inventory: { chest: 2 } };
      if (what === 'box') return encodeBox(min, max, (_x, y) => (y < 64 ? 'stone' : 'air'));
      if (what === 'blocks') {
        return { blocks: (positions ?? []).map((pos) => ({ state: 'known', pos, block: pos.y < 64 ? 'stone' : 'air', properties: {} })) };
      }
      return {};
    },
    find: async () => [],
    move: async () => ok({ reached: true }),
    equip: async () => ok(),
    use: async (args) => { placedUses.push(args); return ok(); },
  };
  const res = await runPlaybook('place', {
    cells: [
      { pos: p(0, 64, 0), item: 'chest' },
      { pos: p(1, 64, 0), item: 'chest' },
    ],
  }, placeMc);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal(placedUses.length, 2);
  const f0 = placedUses[0].want?.props?.facing;
  const f1 = placedUses[1].want?.props?.facing;
  assert.ok(f0 === 'north' || f0 === 'south', `expected perpendicular facing north/south, got ${f0}`);
  assert.equal(f1, f0, 'adjacent chests in batch must share identical perpendicular facing');
});

test('V6.1 B3-6: travel scales default timeoutMs proportionally to distance (25s..90s)', async () => {
  const moveCalls = [];
  let pos = p(0, 64, 0);
  const mc = {
    observe: async () => ({ pos, dimension: 'overworld' }),
    move: async (args) => { moveCalls.push(args); pos = p(110, 64, 0); return ok({ reached: true, pos }); },
  };
  const res = await runPlaybook('travel', { mode: 'return', intent: 'retreat_home', home: p(110, 64, 0) }, mc);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal(moveCalls.length, 1);
  assert.ok(moveCalls[0].timeoutMs >= 45_000 && moveCalls[0].timeoutMs <= 90_000,
    `expected distance-scaled timeoutMs (~49500ms), got ${moveCalls[0].timeoutMs}`);
});

test('V6.1 B3-7: gather(recoverDrops) accepts anchor/current-pos and performs final 6-block drop sweep on search_budget', async () => {
  // 7a. Contract allows anchor or omitted deathPos (with exact item name(s)) and recovers drops at current pos
  assert.doesNotThrow(() => validatePlaybookParams('gather', { recoverDrops: true, items: ['diamond_pickaxe'] }));
  assert.doesNotThrow(() => validatePlaybookParams('gather', { recoverDrops: true, items: ['diamond_pickaxe'], anchor: p(5, 64, 5) }));
  assert.throws(() => validatePlaybookParams('gather', { recoverDrops: true, items: ['diamond_pickaxe'], deathPos: p(1, 64, 1), anchor: p(5, 64, 5) }), { code: 'BAD_ARGUMENT' });

  let recoveredPick = false;
  const recMc = {
    observe: async () => ({ pos: p(0.5, 64, 0.5), dimension: 'overworld', inventory: recoveredPick ? { diamond_pickaxe: 1 } : {} }),
    find: async ({ kind }) => kind === 'drops' ? [{ id: 77, item: 'diamond_pickaxe', count: 1, pos: p(2, 64, 0), spawnSeq: 1 }] : [],
    move: async (args) => {
      if (args.entityId === 77) { recoveredPick = true; return ok({ reached: true, collected: true, obtained: 1, pos: p(2, 64, 0) }); }
      return blocked('no_stance');
    },
  };
  const recRes = await runPlaybook('gather', { recoverDrops: true, items: ['diamond_pickaxe'] }, recMc);
  assert.equal(recRes.status, 'ok', JSON.stringify(recRes));
  assert.equal(recRes.confirmedByItem.diamond_pickaxe, 1);

  // 7b. Regular gather performs final <=6-block drop sweep before exiting on search_budget
  const moveArgs = [];
  let swept = false;
  const gatherMc = {
    observe: async () => ({
      pos: p(0.5, 64, 0.5),
      dimension: 'overworld',
      inventory: swept ? { raw_iron: 2, stone_pickaxe: 1 } : { stone_pickaxe: 1 },
      equipment: { hand: { name: 'stone_pickaxe', durability: 100, maxDurability: 131 } },
    }),
    find: async ({ kind, radius }) => {
      if (kind === 'drops') {
        if (radius <= 14) return [{ id: 99, item: 'raw_iron', count: 2, pos: p(3, 64, 0), spawnSeq: 1 }];
        return [];
      }
      if (kind === 'blocks') return [{ block: 'iron_ore', pos: p(12, 64, 0), samplePos: p(12, 64, 0), count: 1 }];
      return [];
    },
    equip: async () => ok(),
    move: async (args) => {
      moveArgs.push(args);
      if (args.entityId === 99) { swept = true; return ok({ reached: true, collected: true, pos: p(3, 64, 0) }); }
      return blocked('search_budget');
    },
  };
  const res = await runPlaybook('gather', { item: 'raw_iron', count: 2 }, gatherMc);
  assert.ok(moveArgs.some((a) => a.entityId === 99), `must attempt final 6-block drop sweep before exiting, moves=${JSON.stringify(moveArgs)}`);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal(res.confirmed, 2);
});

test('V6.1 B3-8: executeLook supports single-axis yaw or pitch while preserving the other angle', async () => {
  const lookCalls = [];
  const fakeDriver = {
    operation: async (_ctx, fn) => fn({
      bot: {
        entity: { yaw: 1.5, pitch: -0.25 },
        look: async (yaw, pitch, instant) => { lookCalls.push({ yaw, pitch, instant }); },
      },
      guard: () => {},
      signal: new AbortController().signal,
      wait: async () => {},
    }),
  };
  const rYaw = await executeLook(fakeDriver, { yaw: 0.75 });
  assert.equal(rYaw.status, 'ok');
  const rPitch = await executeLook(fakeDriver, { pitch: 0.4 });
  assert.equal(rPitch.status, 'ok');
  assert.equal(lookCalls.length, 2);
  assert.deepEqual(lookCalls[0], { yaw: 0.75, pitch: -0.25, instant: true });
  assert.deepEqual(lookCalls[1], { yaw: 1.5, pitch: 0.4, instant: true });
});
