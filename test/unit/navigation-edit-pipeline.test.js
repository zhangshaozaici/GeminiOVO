import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import {
  Executor,
  Goals,
  NavigationEngine,
  TerrainView,
  routeSpec,
} from '../../dist/body/navigation/index.js';
import { PersistentEditMap, key } from '../../dist/body/navigation/terrain.js';
import { computeLocalEditSignature, routeDominates, StanceGraph } from '../../dist/body/navigation/stance-graph.js';
import { RegionGraph } from '../../dist/body/navigation/region-graph.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';
import { NavigationMovements } from '../../dist/body/navigation/movements.js';
import { startMove } from '../../dist/body/navigation/route-policy.js';
import { TripMemory } from '../../dist/body/navigation/stuck-watchdog.js';
import { BlockWritePolicy } from '../../dist/policy/index.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

const p3 = (x, y = 64, z = 0) => ({ x, y, z });
const v = (x, y = 64, z = 0) => new Vec3(x, y, z);

function makeFlatTerrain(overrides = new Map()) {
  return new TerrainView({
    rawBlock: ({ x, y, z }) => {
      const k = `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
      if (overrides.has(k)) return overrides.get(k);
      if (y <= 63) return 'stone';
      return 'air';
    },
  });
}

test('Executor settledEdits via real dig() absorbs duplicate air packets & grass->dirt while immediately invalidating lava/water inrush, rollbacks, and expiry', async () => {
  const overrides = new Map([['1,63,0', 'grass_block'], ['2,64,0', 'stone'], ['2,65,0', 'stone']]);
  const tv = makeFlatTerrain(overrides);
  let clockMs = 1000;
  const pickId = mcData.itemsByName.iron_pickaxe.id;
  const slots = new Array(46).fill(null);
  slots[36] = { slot: 36, name: 'iron_pickaxe', itemId: pickId, type: pickId };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62, effects: {} },
    entities: {},
    inventory: { slots },
    heldItem: slots[36],
    setControlState() {},
    clearControlStates() {},
    lookAt: async () => {},
  });
  const airSid = mcData.blocksByName.air.defaultState;
  const stoneSid = mcData.blocksByName.stone.defaultState;
  const lavaSid = mcData.blocksByName.lava.defaultState;
  const waterSid = mcData.blocksByName.water.defaultState;
  const ex = new Executor(
    {
      bot,
      terrain: tv,
      body: {
        epoch: 1,
        authoritativeCount: () => 0,
        authoritativeInventorySeq: () => 1,
        coupledDigCells: (_b, pos) => (pos.x === 2 && pos.y === 64 ? [p3(2, 65, 0)] : []),
        toolSnapshot: () => ({ heldSlot: 36, usableTools: [{ slot: 36, name: 'iron_pickaxe', itemId: pickId, type: pickId, maxDurability: 250, durabilityUsed: 5, remaining: 245 }] }),
      },
      blockPolicy: new BlockWritePolicy(),
      worldProfile: 'local',
      dimension: () => 'overworld',
      now: () => clockMs,
      rawBlock: (pos) => ({ ...tv.at(pos), position: pos }),
      useDoor: async () => {},
      miningCost: () => 250,
      cut: async (_b, pos, onSend) => {
        onSend(pos);
        overrides.set('2,64,0', 'air');
        overrides.set('2,65,0', 'air');
        assert.equal(ex.serverBlock({ pos: p3(2, 64, 0), state: 'air', stateId: airSid, dimension: 'overworld', epoch: 1 }), true);
        assert.equal(ex.serverBlock({ pos: p3(2, 65, 0), state: 'air', stateId: airSid, dimension: 'overworld', epoch: 1 }), true);
      },
    },
    routeSpec('wilderness', { maxBreak: 8, maxPlace: 8 }),
    { epoch: 1, dimension: 'overworld', guard() {} },
    { broken: 0, placed: 0, opened: 0 },
  );

  // 1. Real ex.dig() registers BROKEN_REPLACEMENT_BLOCKS predicate (which includes fluids!)
  await ex.dig(p3(2, 64, 0), { name: 'stone' });
  assert.equal(ex.changeSeq, 0);

  // Duplicate 1.20.1 air packet 200ms later is absorbed without bumping changeSeq
  clockMs += 200;
  assert.equal(ex.serverBlock({ pos: p3(2, 64, 0), state: 'air', stateId: airSid, dimension: 'overworld', epoch: 1 }), true);
  assert.equal(ex.changeSeq, 0);

  // CRITICAL: Lava inrush into freshly-dug cell (air -> lava) MUST NOT be absorbed even though lava is in BROKEN_REPLACEMENT_BLOCKS!
  clockMs += 100;
  assert.equal(ex.serverBlock({ pos: p3(2, 64, 0), state: 'lava', stateId: lavaSid, dimension: 'overworld', epoch: 1 }), false);
  assert.equal(ex.changeSeq, 1);

  // CRITICAL: Water inrush on coupled cell (air -> water) MUST immediately invalidate!
  assert.equal(ex.serverBlock({ pos: p3(2, 65, 0), state: 'water', stateId: waterSid, dimension: 'overworld', epoch: 1 }), false);
  assert.equal(ex.changeSeq, 2);

  // Ghost-block rollback (stone returns) MUST also invalidate!
  ex.markWrite('dig', p3(3, 64, 0), [['3,64,0', (pkt) => (pkt.rawName ?? pkt.state) === 'air']], 'overworld');
  assert.equal(ex.serverBlock({ pos: p3(3, 64, 0), state: 'air', stateId: airSid, dimension: 'overworld', epoch: 1 }), true);
  ex.clearWrite();
  assert.equal(ex.serverBlock({ pos: p3(3, 64, 0), state: 'stone', stateId: stoneSid, dimension: 'overworld', epoch: 1 }), false);
  assert.equal(ex.changeSeq, 3);

  // 2. Place over grass_block registers deterministic grass_block -> dirt reaction
  const dirtSid = mcData.blocksByName.dirt.defaultState;
  const cobbleSid = mcData.blocksByName.cobblestone.defaultState;
  ex.markWrite('place', p3(1, 64, 0), [
    ['1,64,0', (pkt) => (pkt.rawName ?? pkt.state) === 'cobblestone'],
  ], 'overworld');
  assert.equal(ex.serverBlock({ pos: p3(1, 64, 0), state: 'cobblestone', stateId: cobbleSid, dimension: 'overworld', epoch: 1 }), true);
  ex.clearWrite();
  assert.equal(ex.changeSeq, 3);
  clockMs += 150;
  assert.equal(ex.serverBlock({ pos: p3(1, 63, 0), state: 'dirt', stateId: dirtSid, dimension: 'overworld', epoch: 1 }), true);
  assert.equal(ex.changeSeq, 3);

  // After TTL expires (>1500ms), subsequent packet is no longer absorbed
  clockMs += 2000;
  assert.equal(ex.serverBlock({ pos: p3(1, 64, 0), state: 'cobblestone', stateId: cobbleSid, dimension: 'overworld', epoch: 1 }), false);
  assert.equal(ex.changeSeq, 4);
});

test('PersistentEditMap maintains exact parity with Map across overwrites, local signatures, routeDominates, and deep chains', () => {
  const tv = makeFlatTerrain();
  const air = tv.describe('air');
  const cobble = tv.describe('cobblestone');
  const dirt = tv.describe('dirt');
  const blocks = [air, cobble, dirt];

  const refMap = new Map();
  let persistent = null;

  // Apply 32 chained steps including same-cell overwrites (dig -> place -> dig)
  for (let i = 0; i < 32; i++) {
    const updates = new Map();
    const x = (i % 5) - 1;
    const y = 64 + (i % 3);
    const z = (i % 4) - 1;
    const blk = blocks[i % blocks.length];
    const k = `${x},${y},${z}`;
    updates.set(k, blk);
    refMap.set(k, blk);
    if (i % 4 === 0) {
      const k2 = `${x + 10},${y},${z - 5}`;
      updates.set(k2, air);
      refMap.set(k2, air);
    }
    persistent = PersistentEditMap.extend(persistent, updates);

    assert.equal(persistent.size, refMap.size, `size mismatch at step ${i}`);
    for (const [rk, rv] of refMap) {
      assert.equal(persistent.get(rk), rv, `get(${rk}) mismatch at step ${i}`);
      const [rx, ry, rz] = rk.split(',').map(Number);
      assert.equal(persistent.getXYZ(rx, ry, rz), rv, `getXYZ(${rk}) mismatch at step ${i}`);
    }
    assert.equal(persistent.getXYZ(999, 64, 999), undefined);

    const stanceRef = { x: 0, y: 64, z: 0, remainingBreak: 5, remainingBlocks: 5, remainingDoors: 2, changes: refMap };
    const stancePer = { x: 0, y: 64, z: 0, remainingBreak: 5, remainingBlocks: 5, remainingDoors: 2, changes: persistent };
    assert.equal(computeLocalEditSignature(stancePer), computeLocalEditSignature(stanceRef), `localEditSig mismatch at step ${i}`);
    assert.equal(routeDominates(stancePer, stanceRef), true);
    assert.equal(routeDominates(stanceRef, stancePer), true);
  }

  // Verify StanceGraph fast column key reuse + withChanges parity
  const overlayRef = tv.withChanges(refMap);
  const overlayPer = tv.withChanges(persistent);
  const gRef = new StanceGraph(overlayRef, null, null, null);
  const gPer = new StanceGraph(overlayPer, null, null, persistent._changedColKeys);
  for (let x = -1; x <= 3; x++) {
    for (let z = -1; z <= 2; z++) {
      for (let y = 63; y <= 66; y++) {
        assert.equal(overlayPer.atXYZ(x, y, z).name, overlayRef.atXYZ(x, y, z).name);
        assert.equal(gPer.layer(x, y, z).block.name, gRef.layer(x, y, z).block.name);
      }
    }
  }
});

test('RegionGraph narrow invalidation preserves sibling chunks & open-sky surface on deep edits, and indexes underground corridors', () => {
  const rg = new RegionGraph();
  // Build a world with surface at y=100 and an underground corridor at y=30 across chunks 0..3
  const tv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y === 99) return 'grass_block';
      if (y >= 100) return 'air';
      if (y === 29) return 'stone';
      if ((y === 30 || y === 31) && z >= 0 && z <= 15 && x >= 0 && x <= 63) return 'air';
      return 'stone';
    },
  });
  tv.columnTopSolidY = () => 99;

  const start = { x: 2, y: 30, z: 8, medium: 'ground' };
  const target = { x: 54, y: 30, z: 8, medium: 'ground' };
  const indexed = rg.indexLoadedSurface(tv, start, target, () => 0, 100);
  assert.ok(indexed > 0, 'should index both surface and underground band chunks');

  // Deep underground single-block edit inside chunk (1,0) must NOT delete surface entry at y=100 or sibling chunk (2,0)
  assert.ok(rg.indexedSurfaceCols.has('1,0'));
  assert.ok(rg.indexedSurfaceCols.has('2,0'));
  rg.invalidate({ x: 24, y: 30, z: 8 });
  assert.ok(rg.indexedSurfaceCols.has('1,0'), 'deep underground edit should preserve open-sky surface entry');
  assert.ok(rg.indexedSurfaceCols.has('2,0'), 'interior chunk edit should preserve sibling chunk');

  // Surface edit inside chunk (1,0) only invalidates chunk (1,0), preserving chunk (2,0)
  rg.invalidate({ x: 24, y: 100, z: 8 });
  assert.equal(rg.indexedSurfaceCols.has('1,0'), false);
  assert.ok(rg.indexedSurfaceCols.has('2,0'), 'interior surface edit should preserve sibling chunk');

  // Multi-hop underground routeHint reaches target and is consumed cleanly by TripPlanner
  const rg2 = new RegionGraph();
  rg2.indexLoadedSurface(tv, start, target, () => 0, 100);
  const hint = rg2.routeHint(start, target, () => 0, 100);
  assert.ok(hint && hint.hops >= 2, `expected multi-hop underground hint, got ${hint?.hops}`);
  const spec = routeSpec('safe');
  const goal = navigationGoal(Goals.within(target, 1), tv);
  const moves = new NavigationMovements({ terrain: tv, spec, goal });
  const planner = new TripPlanner({
    spec,
    timing: { cpuMs: 0, expanded: 0, searches: 0, slices: 0, maxSliceMs: 0, prefixes: 0 },
    now: () => 0,
    guard() {},
    regions: rg2,
  });
  const resPromise = planner.plan(startMove(start, 0, 0, 0), moves, goal);
  return resPromise.then((res) => {
    assert.equal(res.kind, 'goal');
    assert.ok(res.path.length > 0);
  });
});

test('Engine onInventory preserves MiningCache on harmless pickups and invalidates on tool change; followGround fires onApproachingEnd once', async () => {
  const tv = makeFlatTerrain();
  const memory = new TripMemory({ epoch: 1, dimension: 'overworld' });
  let cacheInvalidations = 0;
  const origInv = memory.invalidateMiningCache.bind(memory);
  memory.invalidateMiningCache = () => { cacheInvalidations++; origInv(); };

  let toolDurabilityUsed = 10;
  let toolName = 'iron_pickaxe';
  let cobbleCount = 16;
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    authoritativeCount: (name) => (name === 'cobblestone' ? cobbleCount : 0),
    authoritativeInventorySeq: () => 1,
    toolSnapshot: () => ({
      heldSlot: 36,
      usableTools: [{ slot: 36, name: toolName, maxDurability: 250, durabilityUsed: toolDurabilityUsed, remaining: 250 - toolDurabilityUsed }],
    }),
  });
  const slots = new Array(46).fill(null);
  slots[36] = { slot: 36, name: toolName };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8, effects: {} },
    entities: {},
    inventory: { slots },
    heldItem: slots[36],
    setControlState() {},
    clearControlStates() {},
    lookAt: async () => {},
  });

  const engine = new NavigationEngine({
    bot,
    terrain: tv,
    body,
    memory,
    blockPolicy: new BlockWritePolicy(),
    worldProfile: 'local',
    dimension: () => 'overworld',
    rawBlock: (pos) => tv.at(pos),
    useDoor: async () => {},
    advanceVoxel: (edge) => { bot.entity.position = v(edge.x + 0.5, edge.y, edge.z + 0.5); },
  });

  const navPromise = engine.run(
    Goals.stand(p3(3, 64, 0)),
    { mode: 'wilderness', maxBreak: 4, maxPlace: 4, allowParkour: false },
    { epoch: 1, dimension: 'overworld', timeoutMs: 2000 },
  );

  // Harmless cobblestone pickup / 1 durability tick on healthy pickaxe (240 -> 239) must NOT nuke MiningCache
  toolDurabilityUsed = 11;
  body.emit('serverInventory', { epoch: 1 });
  assert.equal(cacheInvalidations, 0, 'healthy durability tick should not invalidate MiningCache');

  // Actual tool swap MUST invalidate MiningCache
  toolName = 'diamond_pickaxe';
  body.emit('serverInventory', { epoch: 1 });
  assert.equal(cacheInvalidations, 1, 'tool change must invalidate MiningCache');

  const res = await navPromise;
  assert.equal(res.reached, true);

  // Verify followGround invokes onApproachingEnd once when approaching end
  const ex = new Executor(
    { bot, terrain: tv, body, dimension: () => 'overworld', now: () => performance.now() },
    routeSpec('safe'),
    { epoch: 1, dimension: 'overworld', guard() {} },
    { broken: 0, placed: 0, opened: 0 },
  );
  bot.entity.position = v(0.5, 64, 0.5);
  let approachingCalls = 0;
  const origTick = ex.tick.bind(ex);
  let stepTick = 0;
  ex.tick = async () => {
    stepTick++;
    if (stepTick === 1) bot.entity.position = v(1.5, 64, 0.5);
    else bot.entity.position = v(2.5, 64, 0.5);
    return origTick();
  };
  const chain = [
    { x: 1, y: 64, z: 0, medium: 'ground', from: { x: 0, y: 64, z: 0, medium: 'ground' } },
    { x: 2, y: 64, z: 0, medium: 'ground', from: { x: 1, y: 64, z: 0, medium: 'ground' } },
  ];
  await ex.motion.followGround(chain, { x: 0, y: 64, z: 0, medium: 'ground' }, {
    onApproachingEnd: () => { approachingCalls++; },
  });
  assert.equal(approachingCalls, 1, 'onApproachingEnd should fire once when within 2 edges of end');
});

test('Executor.step releases bridgeBrake immediately when transitioning off a bridge chain onto a normal step', async () => {
  const tv = makeFlatTerrain();
  const controls = new Map();
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8 },
    entities: {},
    setControlState(k, val) { controls.set(k, val); },
    clearControlStates() { controls.clear(); },
    lookAt: async () => {},
  });
  const ex = new Executor(
    {
      bot,
      terrain: tv,
      body: { authoritativeCount: () => 0, authoritativeInventorySeq: () => 1 },
      dimension: () => 'overworld',
      rawBlock: (pos) => tv.at(pos),
      useDoor: async () => {},
      advanceVoxel: (edge) => { bot.entity.position = v(edge.x + 0.5, edge.y, edge.z + 0.5); },
    },
    routeSpec('safe'),
    { epoch: 1, dimension: 'overworld', guard() {} },
    { broken: 0, placed: 0, opened: 0 },
  );
  ex.bridgeBrake = true;
  ex.bridgeCarry = true;
  ex.releaseBridgeCarry();
  assert.equal(ex.bridgeCarry, false, 'releaseBridgeCarry clears carry flag');
  assert.equal(ex.bridgeBrake, false, 'releaseBridgeCarry clears bridgeBrake so sneak does not leak on exit');
  assert.equal(controls.get('sneak'), undefined, 'clearControlStates released sneak');

  // Active lip-critical bridgeBrake (bridgeCarry === false) stays protected on clear() until non-bridge step
  ex.bridgeBrake = true;
  ex.clear();
  assert.equal(controls.get('sneak'), true, 'lip-critical bridgeBrake must keep sneak held across clear()');
  await ex.step(
    { x: 1, y: 64, z: 0, medium: 'ground', from: { x: 0, y: 64, z: 0, medium: 'ground' } },
    { x: 0, y: 64, z: 0, medium: 'ground' },
    undefined,
  );
  assert.equal(ex.bridgeBrake, false, 'non-bridge step must release bridgeBrake so sneak does not stick');
});

test('NavigationEngine completes multi-block tunnel digging without spurious snapshot_changed replans on duplicate packets', async () => {
  const overrides = new Map();
  // Enclosed 1x2 tunnel along z=0 (x=0..6, y=64..65), plugged with stone at x=2..4
  const tv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
      const k = `${fx},${fy},${fz}`;
      if (overrides.has(k)) return overrides.get(k);
      if (fy <= 63 || fy >= 66 || fz !== 0 || fx < 0 || fx > 8) return 'stone';
      if (fx >= 2 && fx <= 4) return 'stone';
      return 'air';
    },
  });
  const memory = new TripMemory({ epoch: 1, dimension: 'overworld' });
  const pickId = mcData.itemsByName.iron_pickaxe.id;
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    authoritativeCount: () => 0,
    authoritativeInventorySeq: () => 1,
    toolSnapshot: () => ({
      heldSlot: 36,
      usableTools: [{ slot: 36, name: 'iron_pickaxe', itemId: pickId, type: pickId, maxDurability: 250, durabilityUsed: 5, remaining: 245 }],
    }),
  });
  const slots = new Array(46).fill(null);
  slots[36] = { slot: 36, name: 'iron_pickaxe', itemId: pickId, type: pickId };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62, effects: {} },
    entities: {},
    inventory: { slots },
    heldItem: slots[36],
    setControlState() {},
    clearControlStates() {},
    lookAt: async () => {},
  });
  const traces = [];
  body.on('trace', (ev) => traces.push(ev));

  const airSid = mcData.blocksByName.air.defaultState;
  let dugCount = 0;
  const engine = new NavigationEngine({
    bot,
    terrain: tv,
    body,
    memory,
    blockPolicy: new BlockWritePolicy(),
    worldProfile: 'local',
    dimension: () => 'overworld',
    rawBlock: (pos) => {
      const b = tv.at(pos);
      return { ...b, position: pos };
    },
    useDoor: async () => {},
    miningCost: () => 250,
    cut: async (_b, pos, onSend) => {
      onSend(pos);
      dugCount++;
      const k = key(pos);
      overrides.set(k, 'air');
      // First authoritative block_change packet
      body.emit('serverBlock', { pos, state: 'air', stateId: airSid, epoch: 1, dimension: 'overworld' });
      // Simulate duplicate 1.20.1 packet arriving right after confirmation
      queueMicrotask(() => {
        body.emit('serverBlock', { pos, state: 'air', stateId: airSid, epoch: 1, dimension: 'overworld' });
      });
    },
    advanceVoxel: (edge) => { bot.entity.position = v(edge.x + 0.5, edge.y, edge.z + 0.5); },
  });

  const res = await engine.run(
    Goals.stand(p3(6, 64, 0)),
    { mode: 'wilderness', maxBreak: 12, maxPlace: 0, allowParkour: false, searchTimeoutMs: 2500 },
    { epoch: 1, dimension: 'overworld', timeoutMs: 4000 },
  );
  assert.equal(res.reached, true, `expected tunnel dig to reach target, got ${JSON.stringify(res.diagnosis)}`);
  assert.equal(dugCount, 6, 'should dig all 6 stone blocks in the 3x2 tunnel plug');
  const snapshotReplans = traces.filter((t) => t.event === 'nav.replan_trigger' && t.reason === 'snapshot_changed');
  assert.equal(snapshotReplans.length, 0, `expected 0 spurious snapshot_changed replans on duplicate dig packets, got ${snapshotReplans.length}`);
});
