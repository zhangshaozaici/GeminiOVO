import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';

import { EFFECT_CERTAINTY as FX, validatePlaybookParams } from '../../dist/contracts/index.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { NavigationEngine } from '../../dist/body/navigation/engine.js';
import { Goals } from '../../dist/body/navigation/goals.js';
import { createPickupController } from '../../dist/body/inventory/pickup.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const mcData = minecraftData('1.20.1');

function makeTerrain(cells) {
  const blockAt = (pos) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const spec = cells.get(k);
    if (spec === null) return null;
    const name = typeof spec === 'string' ? spec : (spec?.name ?? 'stone');
    const def = mcData.blocksByName[name];
    return {
      name,
      position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      stateId: def?.defaultState ?? 1,
      hardness: def?.hardness ?? 1.5,
      diggable: name !== 'air' && name !== 'water' && name !== 'bedrock',
      boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block',
      shapes: name === 'air' || name === 'water' ? [] : [[0, 0, 0, 1, 1, 1]],
      properties: typeof spec === 'object' && spec?.properties ? spec.properties : {},
    };
  };
  const body = {
    epoch: 1,
    dimension: () => 'overworld',
    blockAt,
    observedBlock: (p) => blockAt(p),
    isFullBlock: (n) => n !== 'air' && n !== 'water' && n !== 'torch',
    toolSnapshot: () => ({ usableTools: [] }),
    authoritativeCount: () => 0,
    verifier: { isWriteLocked: () => false, isUncertain: () => false },
  };
  return { terrain: new TerrainView(body), body };
}

test('Wave 3.1a: sealed/unreachable pickup target returns no_path at 0 A* expanded nodes', async () => {
  const cells = new Map();
  for (let x = -4; x <= 10; x++) {
    for (let z = -4; z <= 4; z++) {
      for (let y = 63; y <= 67; y++) {
        cells.set(`${x},${y},${z}`, y === 63 ? 'stone' : 'air');
      }
    }
  }
  // Encase drop at (6, 64, 0) in a solid 3x3x3 stone tomb so zero standable/swimmable pickup cells exist
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -1; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        cells.set(`${6 + dx},${64 + dy},${dz}`, 'stone');
      }
    }
  }
  cells.set('6,64,0', 'stone');
  const { terrain, body } = makeTerrain(cells);
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, isInWater: false, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    health: 20,
    entities: {},
    clearControlStates: () => {},
    setControlState: () => {},
    look: async () => {},
    on: () => {},
    off: () => {},
  };
  const nav = new NavigationEngine({
    ...body,
    body,
    bot,
    terrain,
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    controls: { control: () => {}, clear: () => {} },
    worldQuery: { sectionRev: 1 },
    data: mcData,
  });
  const ac = new AbortController();
  const res = await nav.navigate(
    Goals.pickup(() => ({ position: { x: 6.5, y: 64.2, z: 0.5 }, isValid: true })),
    { mode: 'safe', maxBreak: 0, maxPlace: 0 },
    { epoch: 1, signal: ac.signal, guard: () => {}, timeoutMs: 2000 },
  );
  assert.equal(res.reached, false);
  assert.equal(res.reason, 'no_path', `sealed pickup must fail fast with no_path, got ${res.reason}`);
  assert.equal(res.timing?.expanded, 0, `prescreen must exit at 0 expanded nodes, got ${res.timing?.expanded}`);
});

test('Wave 3.1b: single-entity PickupController enforces navStepTimeoutMs cap and does not loop on zero-progress search_budget', async () => {
  const stepTimeouts = [];
  let navCalls = 0;
  const dropEnt = { id: 701, name: 'item', isValid: true, position: { x: 8.5, y: 64, z: 0.5 }, metadata: [{ itemId: 1, itemCount: 1 }] };
  const bot = {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 },
    entities: { 701: dropEnt },
    on: () => {},
    off: () => {},
  };
  const ctrl = createPickupController({
    bot,
    ledger: null,
    data: mcData,
    navStepTimeoutMs: 3500,
    runNavigation: async (_goal, _spec, op) => {
      navCalls++;
      stepTimeouts.push(op.timeoutMs);
      return { reached: false, reason: 'search_budget', effects: FX.CONFIRMED, dispatched: false, edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  const res = await ctrl.pickup(
    { entityId: 701, timeoutMs: 8000 },
    { epoch: 1, signal: new AbortController().signal, guard: () => {} },
  );
  assert.equal(res.status, 'blocked');
  assert.equal(navCalls, 1, 'zero-progress search_budget must not re-enter navigation repeatedly');
  assert.ok(stepTimeouts[0] <= 3500, `single-entity stepTimeoutMs must respect navStepTimeoutMs cap (<=3500), got ${stepTimeouts[0]}`);

  const defaultTimeouts = [];
  const defaultCtrl = createPickupController({
    bot,
    ledger: null,
    data: mcData,
    runNavigation: async (_goal, _spec, op) => {
      defaultTimeouts.push(op.timeoutMs);
      return { reached: false, reason: 'no_path', effects: FX.CONFIRMED, dispatched: false, edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  await defaultCtrl.pickup(
    { entityId: 701, timeoutMs: 12000 },
    { epoch: 1, signal: new AbortController().signal, guard: () => {} },
  );
  assert.ok(defaultTimeouts[0] <= 6000, `single-entity without explicit navStepTimeoutMs must still cap step timeout (<=6000), got ${defaultTimeouts[0]}`);
});

test('Wave 3.2: sweepDrops does not rollback tries on search_budget and records failedDropIds', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  let moveCalls = 0;
  const res = await runner.run(
    { playbook: 'gather', params: validatePlaybookParams('gather', { item: 'coal', net_gain: 1 }) },
    (id, args) => {
      if (id === 'mc.observe') return { epoch: 1, dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, inventory: { wooden_pickaxe: 1 } };
      if (id === 'mc.find' && args.kind === 'blocks') return [];
      if (id === 'mc.find' && args.kind === 'drops') {
        return [{ id: 901, item: 'coal', count: 1, spawnSeq: 1, pos: { x: 5, y: 64, z: 0 } }];
      }
      if (id === 'mc.move' && args.entityId === 901) {
        moveCalls++;
        return { status: 'blocked', reason: 'search_budget', effects: 'confirmed', dispatch: 'notSent', pos: { x: 0, y: 64, z: 0 } };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(res.state, 'ok', JSON.stringify(res));
  assert.equal(moveCalls, 1, 'zero-displacement search_budget must blacklist drop immediately and not retry');
  assert.ok((res.returned?.bookState?.failedDropIds ?? []).some((k) => String(k).startsWith('901:')), 'must persist failedDropIds');
});

test('Wave 3.3: narrow 1x2 tunnel placeStation backs up or carves safe 1x1 alcove, but refuses digging within <=24m of home or when maxBreak=0', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  // 1. Narrow 1x2 blind tunnel (>24m from home): carves safe 1x1 side alcove and places crafting_table
  const tunnelCells = new Map();
  for (let x = 95; x <= 105; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 63; y <= 67; y++) {
        tunnelCells.set(`${x},${y},${z}`, 'stone');
      }
    }
  }
  // Carve dead-end 1x2 tunnel only at x=99..100, z=0, y=64..65, with torch at (99,64,0) leaving zero free air spots
  for (let x = 99; x <= 100; x++) {
    tunnelCells.set(`${x},64,0`, x === 99 ? 'torch' : 'air');
    tunnelCells.set(`${x},65,0`, 'air');
  }
  let botPos = { x: 100.5, y: 64, z: 0.5 };
  let stoneDigs = 0;
  let placedAt = null;
  const invTunnel = { oak_planks: 8, crafting_table: 1, iron_pickaxe: 1 };
  const alcoveRes = await runner.run(
    {
      playbook: 'produce',
      params: validatePlaybookParams('produce', { item: 'chest', count: 1 }),
      runtimeCtx: { policy: { home: { x: 0, y: 64, z: 0, dimension: 'overworld' } } },
    },
    (id, args) => {
      if (id === 'mc.observe' && args.what === 'state') {
        return { epoch: 1, dimension: 'overworld', pos: { ...botPos }, inventory: { ...invTunnel }, equipment: { hand: 'iron_pickaxe' } };
      }
      if (id === 'mc.observe' && args.what === 'blocks') {
        return {
          blocks: (args.positions ?? []).map((p) => {
            const k = `${p.x},${p.y},${p.z}`;
            return { pos: p, state: 'known', block: tunnelCells.get(k) ?? 'stone' };
          }),
        };
      }
      if (id === 'mc.find' && args.kind === 'recipes') {
        return { recipes: args.name === 'chest' ? [{ name: 'chest', yield: 1, requiresTable: true, ingredients: { oak_planks: 8 } }] : [] };
      }
      if (id === 'mc.find' && args.kind === 'blocks') return [];
      if (id === 'mc.equip') return { status: 'ok', equipped: true, effects: 'confirmed' };
      if (id === 'mc.dig') {
        if (args.expectedBlock !== 'crafting_table') stoneDigs++;
        const k = `${args.pos.x},${args.pos.y},${args.pos.z}`;
        tunnelCells.set(k, 'air');
        return { status: 'ok', broken: true, effects: 'confirmed' };
      }
      if (id === 'mc.use') {
        const spot = { x: args.aim.pos.x, y: args.aim.pos.y + 1, z: args.aim.pos.z };
        placedAt = spot;
        tunnelCells.set(`${spot.x},${spot.y},${spot.z}`, 'crafting_table');
        return { status: 'ok', effects: 'confirmed' };
      }
      if (id === 'mc.window') {
        invTunnel.oak_planks = 0;
        invTunnel.chest = 1;
        return { status: 'ok', effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(alcoveRes.returned?.status, 'ok', JSON.stringify(alcoveRes));
  assert.ok(stoneDigs >= 1, 'narrow blind 1x2 tunnel >24m from home should carve 1x1 stone alcove');
  assert.ok(placedAt, 'crafting_table should be placed inside carved alcove');

  // 2. Within <= 24m of home, placeStation MUST NOT carve alcove
  let homeDigs = 0;
  const homeCells = new Map(tunnelCells);
  botPos = { x: 10.5, y: 64, z: 0.5 };
  for (let x = 8; x <= 12; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 63; y <= 67; y++) homeCells.set(`${x},${y},${z}`, 'stone');
    }
  }
  homeCells.set('10,64,0', 'air');
  homeCells.set('10,65,0', 'air');
  const nearHomeRes = await runner.run(
    {
      playbook: 'produce',
      params: validatePlaybookParams('produce', { item: 'chest', count: 1 }),
      runtimeCtx: { policy: { home: { x: 0, y: 64, z: 0, dimension: 'overworld' } } },
    },
    (id, args) => {
      if (id === 'mc.observe' && args.what === 'state') {
        return { epoch: 1, dimension: 'overworld', pos: { ...botPos }, inventory: { oak_planks: 8, crafting_table: 1, iron_pickaxe: 1 }, equipment: { hand: 'iron_pickaxe' } };
      }
      if (id === 'mc.observe' && args.what === 'blocks') {
        return { blocks: (args.positions ?? []).map((p) => ({ pos: p, state: 'known', block: homeCells.get(`${p.x},${p.y},${p.z}`) ?? 'stone' })) };
      }
      if (id === 'mc.find' && args.kind === 'recipes') {
        return { recipes: [{ name: 'chest', yield: 1, requiresTable: true, ingredients: { oak_planks: 8 } }] };
      }
      if (id === 'mc.find' && args.kind === 'blocks') return [];
      if (id === 'mc.dig') { homeDigs++; return { status: 'ok', broken: true, effects: 'confirmed' }; }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(homeDigs, 0, 'placeStation must NEVER carve alcove within 24m of home');
  assert.equal(nearHomeRes.returned?.reason, 'no_table_spot');
});

test('W1-1: PickupController.onEntityMoved never touches deprecated entity.objectType and still wakes on item drops', async () => {
  const listeners = new Map();
  let deprecatedReads = 0;
  const nonItemMob = {
    id: 801,
    name: 'zombie',
    type: 'mob',
    position: { x: 2, y: 64, z: 0 },
    get objectType() {
      deprecatedReads++;
      return 'Zombie';
    },
  };
  const dropItem = {
    id: 802,
    name: 'item',
    type: 'object',
    isValid: true,
    position: { x: 1.1, y: 64, z: 0.5 },
    metadata: [{ itemId: 1, itemCount: 1 }],
    get objectType() {
      deprecatedReads++;
      return 'Item';
    },
  };
  const bot = {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 },
    entities: { 801: nonItemMob, 802: dropItem },
    on: (ev, fn) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    off: (ev, fn) => {
      const list = listeners.get(ev);
      if (list) listeners.set(ev, list.filter((f) => f !== fn));
    },
  };
  const ctrl = createPickupController({
    bot,
    ledger: null,
    data: mcData,
    runNavigation: async () => {
      // Emit entityMoved for both a non-item mob and an item drop while listeners are bound
      for (const fn of listeners.get('entityMoved') ?? []) {
        fn(nonItemMob);
        fn(dropItem);
      }
      return { reached: false, reason: 'no_path', effects: FX.CONFIRMED, dispatched: false, edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  await ctrl.pickup(
    { entityId: 802, timeoutMs: 1200 },
    { epoch: 1, signal: new AbortController().signal, guard: () => {} },
  );
  assert.equal(deprecatedReads, 0, `onEntityMoved must never read deprecated entity.objectType, read ${deprecatedReads} times`);
});
