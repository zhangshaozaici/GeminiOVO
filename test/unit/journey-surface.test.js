import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { driverOperation } from '#dist/body/driver/driver-actions.js';
import { runDriverNavigation } from '#dist/body/driver/driver-nav-host.js';
import { executeMove } from '#dist/body/v5/move-executor.js';
import { Goals, NavigationEngine, TerrainView, estimateJourneyTimeoutMs } from '#dist/body/navigation/index.js';
import { ActionArbiter } from '#dist/daemon/action-arbiter.js';
import {
  ContractError,
  ERROR_CODES as E,
  validateCapabilityArgs,
  validatePlaybookParams,
} from '#dist/contracts/index.js';
import { ScriptRunner } from '#dist/runner/index.js';

const data = minecraftData('1.20.1');
const start = { x: 0.5, y: 32, z: 0.5 };

function makeBlock(name, p) {
  const solid = name !== 'air' && name !== 'water' && name !== 'lava';
  return {
    name,
    position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
    stateId: data.blocksByName[name].defaultState,
    diggable: solid,
    boundingBox: solid ? 'block' : 'empty',
    shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [],
    properties: {},
  };
}

function surfaceRig({
  startPos = start,
  dimension = 'overworld',
  blockNameAt = null,
  defaultTimeoutMs = 1000,
  runNavigationOverride = null,
} = {}) {
  const legs = [];
  const legEntries = [];
  let inputs = 0;
  const blockAt = (p) => makeBlock(blockNameAt ? blockNameAt(p) : (p.y < startPos.y ? 'stone' : 'air'), p);
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: { ...startPos }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension },
    health: 20,
    entities: {},
    clearControlStates() {},
    setControlState(_key, on) { if (on) inputs++; },
    async look() {},
  });
  const driver = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => dimension,
    blockAt,
    observedBlock: blockAt,
    snapshot: () => ({
      pos: { ...bot.entity.position },
      dimension,
      health: 20,
      food: 20,
      oxygen: 20,
      onGround: true,
      inventory: {},
      nearby: [],
    }),
    isFullBlock: (name) => name === 'stone' || name === 'magma_block',
    toolSnapshot: () => ({ usableTools: [] }),
    authoritativeCount: () => 0,
    verifier: { isWriteLocked: () => false, isUncertain: () => false },
    bot,
    session: { bot, writeGeneration: 0, tactical: {} },
    controls: new AbortController(),
    ledger: { item: () => null },
    _cancelSmoothGaze() {},
    track: (p) => p,
    _navigationTimingCtx: () => ({}),
    terrain: () => terrain,
    _navigationHost: () => host,
    operation: (...args) => driverOperation(driver, ...args),
    v5Move: (...args) => executeMove(driver, ...args),
    runNavigation(goal, spec, op) {
      legs.push(goal.kind);
      legEntries.push({
        kind: goal.kind,
        journeySpec: goal.journeySpec,
        spec: { mode: spec.mode, maxBreak: spec.maxBreak, maxPlace: spec.maxPlace },
        timeoutMs: op.timeoutMs,
      });
      if (runNavigationOverride) return runNavigationOverride({ goal, spec, op, legIndex: legs.length - 1, bot });
      return runDriverNavigation(driver, goal, spec, op);
    },
  });
  const terrain = new TerrainView(driver);
  const host = {
    ...driver,
    body: driver,
    bot,
    terrain,
    now: () => performance.now(),
    controls: { control() {}, clear() {} },
    worldQuery: { sectionRev: 1 },
    data,
  };
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  adapter.driver = driver;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire('journey-surface', 1);
  const move = (args) => arbiter.execute(lease, true, (ctx) => adapter.execute(
    'mc.move',
    { route: 'safe', ...(defaultTimeoutMs != null ? { timeoutMs: defaultTimeoutMs } : {}), ...args },
    ctx,
  ));
  return { move, adapter, arbiter, lease, legs, legEntries, terrain, host, bot, getStats: () => ({ inputs }) };
}

test('overworld Y=32 open dry ground completes default, empty, and minY===32 surface goals with zero search or edits', async () => {
  for (const route of ['safe', 'wilderness']) {
    const { move, legs, getStats } = surfaceRig();
    for (const surface of [true, {}, { minY: start.y }]) {
      const result = await move({ surface, route });
      assert.equal(result.reached, true, `${route}:${JSON.stringify(surface)}`);
      assert.equal(result.dispatch, 'notSent');
      assert.equal(result.effects, 'confirmed');
      assert.equal(result.timing.expanded, 0);
      assert.equal(result.timing.searches, 0);
      assert.deepEqual(result.edits, { broken: 0, placed: 0, opened: 0 });
    }
    assert.deepEqual(legs, ['surface', 'surface', 'surface']);
    assert.equal(getStats().inputs, 0);
  }
});

test('explicit higher minY plans valid relays and preserves route="safe" and explicit zero edit budgets', async () => {
  for (const moveOpts of [
    { surface: { minY: 64 }, route: 'safe' },
    { surface: { minY: 64 }, route: 'wilderness', maxBreak: 0, maxPlace: 0 },
  ]) {
    const rig = surfaceRig({
      runNavigationOverride: async ({ goal, bot }) => {
        const y = goal.kind === 'level' ? goal.journeySpec.y : 64;
        bot.entity.position = { x: 0.5, y, z: 0.5 };
        return { reached: true, pos: { ...bot.entity.position }, effects: 'confirmed', edits: { broken: 0, placed: 0, opened: 0 } };
      },
    });
    const res = await rig.move({ ...moveOpts, timeoutMs: 20_000 });
    assert.equal(res.reached, true, JSON.stringify(moveOpts));
    assert.deepEqual(rig.legEntries.map((e) => e.kind), ['level', 'level', 'surface']);
    assert.deepEqual(rig.legEntries.slice(0, 2).map((e) => e.journeySpec.y), [46, 60]);
    assert.equal(rig.legEntries[2].journeySpec.minY, 64);
    for (const leg of rig.legEntries) {
      assert.equal(leg.spec.mode, moveOpts.route);
      assert.deepEqual([leg.spec.maxBreak, leg.spec.maxPlace], [0, 0]);
    }
  }
});

test('travel playbook intent="surface" preserves low-altitude completion and explicit zero edit budgets', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  for (const rawParams of [
    { intent: 'surface', route: 'safe' },
    { intent: 'surface', surface: {}, route: 'wilderness', maxBreak: 0, maxPlace: 0 },
    { intent: 'surface', surface: { minY: start.y }, route: 'wilderness', maxBreak: 0, maxPlace: 0 },
  ]) {
    const rig = surfaceRig();
    const seenMoveArgs = [];
    const params = validatePlaybookParams('travel', rawParams);
    const res = await runner.run(
      { playbook: 'travel', params },
      (id, args) => {
        if (id === 'mc.move') seenMoveArgs.push(args);
        return rig.arbiter.execute(rig.lease, id === 'mc.move', (ctx) => rig.adapter.execute(id, args, ctx));
      },
      { allowWrite: true, maxWriteCalls: 20, maxReadCalls: 40 },
    );
    assert.equal(res.state, 'ok', JSON.stringify(res));
    assert.equal(res.returned.status, 'ok');
    assert.equal(res.returned.reached, true);
    assert.equal(res.returned.attempts, 1);
    assert.deepEqual(res.returned.edits, { broken: 0, placed: 0 });
    assert.equal(seenMoveArgs.length, 1);
    assert.equal(seenMoveArgs[0].route, rawParams.route);
    assert.deepEqual([seenMoveArgs[0].maxBreak, seenMoveArgs[0].maxPlace], [0, 0]);
    assert.deepEqual(rig.legs, ['surface']);
  }
});

test('surface rejects roofed space, hazardous footing, and the nether', async () => {
  // 1. Sealed roofed chamber at Y=32 does not satisfy surface and searches without editing.
  const roofRig = surfaceRig({
    blockNameAt: (p) => {
      if (p.y < 32 || p.y >= 35) return 'stone';
      if (Math.abs(Math.floor(p.x)) >= 2 || Math.abs(Math.floor(p.z)) >= 2) return 'stone';
      return 'air';
    },
  });
  assert.equal(Goals.surface(true).isEnd({ x: 0, y: 32, z: 0 }, roofRig.terrain), false);
  const roofRes = await roofRig.move({ surface: true, route: 'safe', timeoutMs: 1000 });
  assert.equal(roofRes.reached, false);
  assert.equal(roofRes.reason, 'no_path');
  assert.ok((roofRes.timing.expanded ?? 0) > 0, 'roofed space must search instead of falsely completing');
  assert.deepEqual(roofRes.edits, { broken: 0, placed: 0, opened: 0 });

  // 2. Hazardous / non-dry footing under open sky (magma_block floor, water, lava) does not satisfy surface.
  for (const [label, blockNameAt] of [
    ['magma_block floor', (p) => {
      if (p.y === 31 && Math.abs(Math.floor(p.x)) <= 1 && Math.abs(Math.floor(p.z)) <= 1) return 'magma_block';
      if (p.y < 32) return 'stone';
      if (Math.abs(Math.floor(p.x)) >= 2 || Math.abs(Math.floor(p.z)) >= 2) return 'stone';
      return 'air';
    }],
    ['water pool', (p) => {
      if (p.y < 31) return 'stone';
      if (Math.abs(Math.floor(p.x)) >= 2 || Math.abs(Math.floor(p.z)) >= 2) return 'stone';
      return p.y === 31 || p.y === 32 ? 'water' : 'air';
    }],
    ['lava pool', (p) => {
      if (p.y < 31) return 'stone';
      if (Math.abs(Math.floor(p.x)) >= 2 || Math.abs(Math.floor(p.z)) >= 2) return 'stone';
      return p.y === 31 || p.y === 32 ? 'lava' : 'air';
    }],
  ]) {
    const hazardRig = surfaceRig({ blockNameAt });
    assert.equal(Goals.surface(true).isEnd({ x: 0, y: 32, z: 0 }, hazardRig.terrain), false, label);
    const res = await hazardRig.move({ surface: true, route: 'safe', timeoutMs: 1000 });
    assert.equal(res.reached, false, label);
    assert.deepEqual(res.edits, { broken: 0, placed: 0, opened: 0 }, label);
  }

  // 3. The Nether (unprefixed and namespaced) rejects surface at goal check, engine, and move executor without planning relays.
  for (const dimension of ['the_nether', 'minecraft:the_nether']) {
    const netherRig = surfaceRig({
      dimension,
      blockNameAt: (p) => {
        if (p.y < 32) return 'stone';
        if (Math.abs(Math.floor(p.x)) >= 2 || Math.abs(Math.floor(p.z)) >= 2) return 'stone';
        return 'air';
      },
    });
    assert.equal(Goals.surface(true).isEnd({ x: 0, y: 32, z: 0 }, netherRig.terrain), false, dimension);
    const direct = await new NavigationEngine(netherRig.host).run(
      Goals.surface(true),
      { mode: 'safe', maxBreak: 0, maxPlace: 0 },
      { epoch: 1, timeoutMs: 500 },
    );
    assert.equal(direct.reached, false, `direct engine in ${dimension}`);
    for (const surface of [true, { minY: 64 }]) {
      const res = await netherRig.move({ surface, route: 'safe', timeoutMs: 1000 });
      assert.equal(res.reached, false, `${dimension}:${JSON.stringify(surface)}`);
      assert.equal(res.reason, 'surface_unsupported_in_nether', `${dimension}:${JSON.stringify(surface)}`);
      assert.equal(res.dispatch, 'notSent');
      assert.deepEqual(res.edits, { broken: 0, placed: 0, opened: 0 });
    }
    assert.equal(netherRig.legs.length, 0, `no relays or nav attempts in ${dimension}`);
  }
});

test('deep-underground surface return preserves estimated ascent time budget without treating 56 as a hard floor', async () => {
  for (const [label, roofTopY, expectedGuideY] of [
    ['deep underground below Y=64 terrain', 63, 64],
    ['deep underground below Y=20 canyon roof', 20, 56],
  ]) {
    const deepStart = { x: 0.5, y: -40, z: 0.5 };
    const deepRig = surfaceRig({
      startPos: deepStart,
      defaultTimeoutMs: null,
      blockNameAt: (p) => (p.y < -40 || (p.y >= -37 && p.y <= roofTopY) ? 'stone' : 'air'),
      runNavigationOverride: async () => ({
        reached: false,
        reason: 'no_path',
        pos: deepStart,
        edits: { broken: 0, placed: 0, opened: 0 },
      }),
    });
    await deepRig.move({ surface: true, route: 'safe' });
    assert.deepEqual(deepRig.legs, ['surface'], `${label}: should not force level relays to 56`);
    assert.equal(
      deepRig.legEntries[0].timeoutMs,
      estimateJourneyTimeoutMs(0, Math.abs(expectedGuideY - deepStart.y)),
      `${label}: time budget must reflect estimated vertical ascent`,
    );
  }

  // Open dry ground at Y=20 outside a low cave roof satisfies surface:true even though guideY is 56.
  const caveStart = { x: 0.5, y: 20, z: 0.5 };
  const caveRig = surfaceRig({
    startPos: caveStart,
    blockNameAt: (p) => {
      if (p.y < 20) return 'stone';
      if (p.y === 23 && Math.floor(p.x) <= 0) return 'stone';
      return 'air';
    },
  });
  const surfaceGoal = Goals.surface(true);
  assert.equal(surfaceGoal.guideY(caveStart, caveRig.terrain), 56);
  assert.equal(surfaceGoal.isEnd({ x: 0, y: 20, z: 0 }, caveRig.terrain), false);
  assert.equal(surfaceGoal.isEnd({ x: 2, y: 20, z: 0 }, caveRig.terrain), true);
  const probe = await new NavigationEngine(caveRig.host).probe(
    surfaceGoal,
    { mode: 'safe', maxBreak: 0, maxPlace: 0 },
    { epoch: 1, timeoutMs: 1000 },
  );
  assert.equal(probe.diagnosis.code, 'route_available');
  assert.equal(probe.selected?.stance?.y, 20);
  assert.ok((probe.selected?.stance?.x ?? 0) >= 1);
});

test('surface.skyClearance remains validated in contract and is currently unread by goal evaluation', async () => {
  for (const skyClearance of [0, 1, 384]) {
    const validated = validateCapabilityArgs('mc.move', { surface: { skyClearance }, route: 'safe' });
    assert.equal(validated.surface.skyClearance, skyClearance);
    const readKeys = [];
    const proxied = new Proxy(validated.surface, {
      get(target, prop, receiver) {
        if (typeof prop === 'string') readKeys.push(prop);
        return Reflect.get(target, prop, receiver);
      },
    });
    const rig = surfaceRig();
    const goal = Goals.surface(proxied);
    assert.equal(goal.isEnd({ x: 0, y: start.y, z: 0 }, rig.terrain), true);
    assert.equal(goal.guideY(start, rig.terrain), 56);
    assert.equal(goal.distanceTo(start), 0);
    assert.equal(readKeys.includes('skyClearance'), false);
    const res = await rig.move({ surface: { skyClearance }, route: 'safe' });
    assert.equal(res.reached, true);
    assert.equal(res.timing.expanded, 0);
  }
  for (const badVal of [-1, 385]) {
    assert.throws(
      () => validateCapabilityArgs('mc.move', { surface: { skyClearance: badVal }, route: 'safe' }),
      (err) => err instanceof ContractError && err.code === E.BAD_ARGUMENT,
      `skyClearance=${badVal} must be rejected`,
    );
  }
});
