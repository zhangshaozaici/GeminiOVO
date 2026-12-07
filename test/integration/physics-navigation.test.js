import assert from 'node:assert/strict';
import test from 'node:test';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { AUTONOMY_TIERS, AutonomyStack } from '../../dist/body/autonomy-stack.js';
import { planTacticalDefense } from '../../dist/body/combat/defense-planner.js';
import { assessReflexThreat, assessSurvivalMargin } from '../../dist/body/combat/targeting.js';
import { footprintSupports, sweptBodyClear } from '../../dist/body/navigation/corridor.js';
import { Goals, navigationGoal } from '../../dist/body/navigation/goals.js';
import { routeSpec, startMove, NavigationMovements } from '../../dist/body/navigation/movements.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { createHelpers } from '../../dist/runner/playbooks/helpers.js';
import { PLAYBOOK_MODULES } from '../../dist/runner/playbooks/index.js';
import {
  DeepWaterWorld,
  ForestObstacleWorld,
  OWNER,
  ProtocolWorld,
  ciScale,
  data,
  point as p,
  protocolStack,
  until,
  withFailureTimeline,
} from './fixtures/protocol-763-server.js';
import { replayPosition, shallowPool } from './fixtures/replay-scenarios.js';

async function connectWorld(t, world, options = {}) {
  const s = await protocolStack(world, options);
  t.after(() => s.close());
  assert.equal((await s.core.call('connect', { profile: 'local' })).state, 'ready');
  let seq = 0;
  return {
    ...s,
    run: async (args) => {
      const result = await s.core.call('run_script', {
        ...(typeof args === 'string' ? { code: args } : args),
        request_id: `nav-${++seq}`,
      });
      return result.state === 'running' ? s.core.jobs.get(result.job_id).done : result;
    },
    async move(args) {
      const r = await s.core.call('run_script', {
        code: `return await mc.move(${JSON.stringify({ route: 'safe', timeoutMs: ciScale(7000), ...args })});`,
        request_id: `move-${++seq}`,
      });
      const done = r.state === 'running' ? await s.core.jobs.get(r.job_id).done : r;
      assert.equal(done.state, 'ok', JSON.stringify(done));
      return done.returned;
    },
  };
}

function createTickObserver(stack) {
  const { bot } = stack.driver;
  const frames = [];
  const t0 = performance.now();
  const keys = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
  const onTick = () => {
    if (!bot?.entity?.position) return;
    const controls = {};
    for (const k of keys) controls[k] = Boolean(bot.getControlState?.(k));
    frames.push({
      ms: Number((performance.now() - t0).toFixed(2)),
      pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
      onGround: bot.entity.onGround !== false,
      controls,
    });
  };
  bot.on('physicsTick', onTick);
  return { frames, stop() { bot.off('physicsTick', onTick); } };
}

function summarizeSeries(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = (pct) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * pct) - 1))] : 0);
  return {
    n: sorted.length,
    p50: Number(pick(0.5).toFixed(3)),
    p95: Number(pick(0.95).toFixed(3)),
    p99: Number(pick(0.99).toFixed(3)),
    max: Number((sorted.at(-1) ?? 0).toFixed(3)),
  };
}

// --- Closed-loop physics (from closed-loop-physics.test.js) ---

test('closed loop: travel reads chunks and real movement stays on the bank beside a deep bay', { timeout: ciScale(30_000) }, async (t) => {
  const world = new ProtocolWorld();
  for (let x = 2; x < 9; x++) for (let z = 1; z < 10; z++) for (let y = 58; y <= 63; y++) world.setBlock(p(x, y, z), 'water');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const to = p(11.5, 64, 0.5);
    const job = await s.run({ playbook: 'travel', params: { to, route: 'wilderness', range: 1, timeoutMs: ciScale(12000), silent: true } });
    assert.equal(job.returned?.status, 'ok', JSON.stringify(job));
    assert.ok(Math.hypot(world.pose.x - to.x, world.pose.z - to.z) <= 1.2, JSON.stringify(world.pose));
    assert.ok(world.path.filter((q) => q.x > 2 && q.x < 9).length > 10, 'oracle received real movement packets');
    assert.equal(world.path.some((q) => q.submerged), false, 'bank route stays breathable');
    assert.equal(world.path.some((q) => world.block(q) === 'water'), false, 'feet stay on the dry bank');
  });
});

test('closed loop: a named player at 84.4m is found ahead of the entity result limit', { timeout: ciScale(10_000) }, async (t) => {
  const world = new ProtocolWorld({ columns: [-1, 6, -1, 1] });
  for (let n = 0; n < 16; n++) world.player(`Decoy${n}`, p(4 + n * 4, 64, 3.5));
  const tracked = world.player('ZSHqwert', p(84.9, 64, 0.5));
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    await until(() => s.driver.bot.entities[tracked.id], 'distant player tracked');
    const result = await s.run(`return {
      broad:await mc.find({kind:'entities',category:'player',radius:96,limit:16}),
      named:await mc.find({kind:'entities',username:'ZSHqwert',radius:96,limit:1}),
      bounded:await mc.find({kind:'entities',username:'ZSHqwert',radius:48,limit:1}),
    };`);
    assert.equal(result.returned?.broad.length, 16);
    assert.equal(result.returned.broad.some((e) => e.id === tracked.id), false);
    assert.deepEqual(result.returned.named.map((e) => [e.id, e.distance]), [[tracked.id, 84.4]]);
    assert.deepEqual(result.returned.bounded, []);
  });
});

test('closed loop: equip and gather an ore drop; place a table, craft two hoes and open/close a chest', { timeout: ciScale(35_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { wooden_pickaxe: 1, oak_planks: 6, cobblestone: 16, stick: 4, crafting_table: 1 } });
  const ore = p(0, 64, 1), chest = p(-2, 64, 0);
  world.setBlock(ore, 'coal_ore');
  world.setBlock(chest, 'chest');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const gather = await s.run({ playbook: 'gather', params: { item: 'coal', net_gain: 1, radius: 6, silent: true } });
    assert.equal(gather.returned?.status, 'ok', JSON.stringify(gather));
    assert.equal(world.block(ore), 'air');
    assert.equal(world.count('coal'), 1);
    assert.ok(world.trace.some((e) => e.name === 'collect' && e.collectorEntityId === world.selfId));

    const produce = await s.run({ playbook: 'produce', params: { item: 'stone_hoe', count: 2, silent: true } });
    assert.equal(produce.returned?.produced, 2, JSON.stringify(produce));
    assert.deepEqual(produce.returned?.confirmedByItem, { stone_hoe: 2 }, JSON.stringify(produce));
    assert.equal(world.count('stone_hoe'), 2);
    assert.equal(world.count('cobblestone'), 12);
    assert.ok(world.trace.some((e) => e.name === 'window_click' && e.windowId > 0 && e.slot === 0));

    const container = await s.run(`const opened=await mc.use({via:'block',aim:{pos:${JSON.stringify(chest)}},want:{window:true},autoApproach:true});
      if(opened.status!=='ok')return opened;
      return {opened, closed:await mc.window({action:'close'})};`);
    assert.equal(container.returned?.opened?.status, 'ok', JSON.stringify(container));
    assert.equal(container.returned?.closed?.status, 'ok', JSON.stringify(container));
    assert.equal(world.window, null);
  });
});

test('closed loop: produce crafts two stone hoes from zero sticks with the owner blocking the east table cell', { timeout: ciScale(20_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { oak_planks: 6, cobblestone: 16, crafting_table: 1 } });
  const owner = world.player(OWNER, p(1.5, 64, 0.5));
  const east = p(1, 64, 0);
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    await until(() => s.driver.bot.entities[owner.id]?.username === OWNER, 'owner standing in east placement cell');
    assert.equal(world.count('stick'), 0);
    const receipt = await s.run({ playbook: 'produce', params: { item: 'stone_hoe', count: 2, silent: true } });
    assert.equal(receipt.effects, 'confirmed', JSON.stringify(receipt));
    assert.equal(receipt.returned?.status, 'ok', JSON.stringify(receipt));
    assert.equal(receipt.returned?.produced, 2, JSON.stringify(receipt));
    assert.deepEqual(receipt.returned?.confirmedByItem, { stone_hoe: 2 }, JSON.stringify(receipt));
    assert.equal(world.count('stone_hoe'), 2);
    assert.equal(world.count('cobblestone'), 12);
    assert.equal(world.block(east), 'air', 'must not place a crafting table inside the owner');
    assert.ok(world.trace.some((e) => e.name === 'block_change' && e.type === data.blocksByName.crafting_table.defaultState));
  });
});

test('closed loop: grass seed drop and wheat harvest/replant have slot and block receipts', { timeout: ciScale(35_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { wheat_seeds: 3 } });
  const grass = p(1, 64, 0), mature = p(0, 64, 2), immature = p(1, 64, 2);
  world.setBlock(grass, 'grass');
  world.loot.set('1,64,0', 'wheat_seeds');
  for (const crop of [mature, immature]) world.setBlock(p(crop.x, 63, crop.z), 'farmland');
  world.setWheat(immature, 3);
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const gather = await s.run({ playbook: 'gather', params: { item: 'wheat_seeds', blocks: ['grass'], net_gain: 1, radius: 6, maxRetries: 0, silent: true } });
    if (world.count('wheat_seeds') === 3) {
      t.diagnostic(`grass gather fallback: ${gather.returned?.reason ?? gather.returned?.status ?? gather.state}`);
      const dig = await s.run(`return await mc.dig({pos:${JSON.stringify(grass)},collect:true});`);
      assert.equal(dig.returned?.broken, true, JSON.stringify(dig));
      assert.equal(dig.returned?.obtained, 1, JSON.stringify(dig));
    }
    assert.equal(world.count('wheat_seeds'), 4);

    const plant = await s.run({ playbook: 'tend', params: { target: 'wheat', action: 'replant', limit: 1, silent: true } });
    assert.equal(plant.returned?.replanted, 1, JSON.stringify(plant));
    assert.equal(world.stateAt(mature), data.blocksByName.wheat.minStateId);
    const packet = world.stateAt(immature);
    world.setWheat(mature, 7);
    await until(() => s.driver.rawBlock(mature)?.metadata === 7, 'mature crop packet');
    const harvest = await s.run({ playbook: 'tend', params: { target: 'wheat', action: 'harvest', limit: 1, silent: true } });
    assert.equal(harvest.returned?.harvested, 1, JSON.stringify(harvest));
    assert.equal(harvest.returned?.replanted, 1, JSON.stringify(harvest));
    assert.equal(world.stateAt(mature), data.blocksByName.wheat.minStateId);
    assert.equal(world.stateAt(immature), packet);
  });
});

test('closed loop: real water controls reach breathable air before the drowning damage deadline', { timeout: ciScale(16_000) }, async (t) => {
  const world = new ProtocolWorld();
  const pool = shallowPool(world);
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    let attempts = 0;
    s.body.on('reflex', (q) => { if ((q.proposal ?? q).hazard === 'drowning') attempts++; });
    await replayPosition(s, pool.submerged);
    assert.equal(world.submerged(), true);
    const start = world.clockTicks;
    const air = 42;
    world.setAir(air);
    await until(() => attempts > 0, 'real low air produced an escape intent');
    await until(() => world.path.some((q) => q.tick > start && !q.submerged), 'physics reached breathable water surface', 5000);
    const surface = world.path.find((q) => q.tick > start && !q.submerged);
    assert.ok(surface.tick - start < air, `needed ${surface.tick - start} ticks, budget ${air}`);
    assert.equal(world.health, 20);
  });
});

test('closed loop: raw dirt tilled by stone_hoe with explicit want.block farmland then planted with wheat_seeds', { timeout: ciScale(15_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { stone_hoe: 1, wheat_seeds: 2 } });
  const soil = p(1, 63, 0), above = p(1, 64, 0);
  world.setBlock(soil, 'dirt');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const res = await s.run(`
      await mc.equip({ item: 'stone_hoe' });
      const till = await mc.use({ via: 'block', held: 'stone_hoe', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'farmland' } });
      if (till.status !== 'ok') return { stage: 'till', till };
      await mc.equip({ item: 'wheat_seeds' });
      const plant = await mc.use({ via: 'block', held: 'wheat_seeds', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'wheat' } });
      return { stage: 'done', till, plant };
    `);
    assert.equal(res.state, 'ok', JSON.stringify(res));
    assert.equal(res.effects, 'confirmed');
    assert.equal(res.returned?.stage, 'done', JSON.stringify(res));
    assert.equal(world.block(soil), 'farmland');
    assert.equal(world.block(above), 'wheat');
    assert.equal(world.count('wheat_seeds'), 1);
  });
});

// --- Complex 3D Navigation (from complex-navigation.test.js) ---

for (const direction of [1, -1]) {
  test(`763 navigation: coastal exit and hill, direction ${direction}`, { timeout: ciScale(12_000) }, async (t) => {
    const x = direction === 1 ? 158 : 162, z = -126;
    const world = new ProtocolWorld({ floor: 60, spawn: p(x + 0.5, 62, z + 0.5), columns: [8, 11, -10, -7] });
    for (let lane = -2; lane <= 2; lane++) {
      world.setBlock(p(x, 61, z + lane), 'stone');
      world.setBlock(p(x, 62, z + lane), 'water');
      for (let step = 1; step <= 4; step++) for (let y = 61; y <= 61 + step; y++) {
        world.setBlock(p(x + step * direction, y, z + lane), 'stone');
      }
    }
    const s = await connectWorld(t, world);
    await withFailureTimeline(t, s, async () => {
      const to = p(x + 4 * direction + 0.5, 66, z + 0.5);
      const r = await s.move({ to, range: 0.6 });
      assert.equal(r.reached, true, JSON.stringify(r));
      assert.equal(world.pose.y, 66);
      assert.equal(r.edits.placed + r.edits.broken, 0);
      const firstDry = world.path.findIndex((q) => direction * (q.x - (x + 0.5)) >= 1 && q.y >= 63);
      assert.ok(firstDry >= 0);
      assert.equal(world.path.slice(firstDry).some((q) => q.y < 62.9), false, 'no return into the failed entrance');
    });
  });
}

test('763 navigation: cave and bridge deck have independent support layers', { timeout: ciScale(12_000) }, async (t) => {
  const world = new ProtocolWorld();
  for (let x = 0; x <= 8; x++) for (const z of [-1, 0, 1]) world.setBlock(p(x, 67, z), 'stone');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const travel = (to) => s.move({ to, range: 0.55 });
    assert.equal((await travel(p(7.5, 64, 0.5))).reached, true);
    assert.ok(world.path.every((q) => q.y < 66));
    await replayPosition(s, p(0.5, 68, 0.5));
    const deck = world.path.length;
    assert.equal((await travel(p(7.5, 68, 0.5))).reached, true);
    assert.ok(world.path.slice(deck).every((q) => q.y >= 67.9));
  });
});

test('763 navigation: near finds the face of reachable hill grass, not the cell centre', { timeout: ciScale(12_000) }, async (t) => {
  const world = new ProtocolWorld();
  const grass = p(4, 66, 0);
  for (let x = 2; x <= 4; x++) for (let y = 64; y < 64 + Math.min(2, x - 1); y++) world.setBlock(p(x, y, 0), 'dirt');
  world.setBlock(grass, 'grass');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    await until(() => s.driver.rawBlock(grass)?.name === 'grass', 'loaded work face');
    const r = await s.move({ near: grass, range: 2, maxBreak: 0, maxPlace: 0 });
    assert.equal(r.reached, true, JSON.stringify(r));
    assert.equal(world.block(grass), 'grass');
  });
});

test('763 navigation: sealed room terminates within one second and sends no edits', { timeout: ciScale(10_000) }, async (t) => {
  const world = new ProtocolWorld();
  for (let x = -1; x <= 3; x++) for (let z = -1; z <= 1; z++) {
    world.setBlock(p(x, 66, z), 'bedrock');
    if (x === -1 || x === 1 || x === 3 || z !== 0) for (const y of [64, 65]) world.setBlock(p(x, y, z), 'bedrock');
  }
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const before = performance.now();
    const r = await s.move({ to: p(2.5, 64, 0.5), range: 0.5 });
    const elapsed = performance.now() - before;
    assert.equal(r.reached, false, JSON.stringify(r));
    assert.ok(['no_path', 'no_stance'].includes(r.reason), JSON.stringify(r));
    assert.equal(r.edits.placed + r.edits.broken, 0);
    assert.ok(elapsed <= ciScale(1000), String(elapsed));
  });
});

test('763 navigation: wet short-step reuses real placement transaction and lands dry', { timeout: ciScale(15_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { cobblestone: 1 } });
  world.setBlock(p(0, 64, 0), 'water');
  world.setBlock(p(1, 63, 0), 'air');
  for (let x = -1; x <= 3; x++) for (let y = 64; y <= 68; y++) {
    for (const z of [-1, 1]) world.setBlock(p(x, y, z), 'bedrock');
    if (x === -1) world.setBlock(p(x, y, 0), 'bedrock');
    if (x >= 2 && y <= 65) world.setBlock(p(x, y, 0), 'stone');
  }
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const r = await s.driver.navigateShortStep(Goals.dryShore(p(1, 65, 0)), { maxPlace: 1, maxDropDown: 0 }, { guard() {}, timeoutMs: ciScale(6000) });
    assert.equal(r.reached, true, JSON.stringify(r));
    assert.equal(r.effects, 'confirmed');
    assert.equal(r.edits.placed, 1);
    assert.equal(world.block(p(0, 64, 0)), 'water');
    assert.equal(world.block(p(1, 64, 0)), 'cobblestone');
    assert.equal(world.count('cobblestone'), 0);
  });
});

test('763 safe move: natural shore foothold respects zero budget and protected cells', { timeout: ciScale(20_000) }, async (t) => {
  for (const protectedCell of [false, true]) {
    await t.test(protectedCell ? 'protected bank' : 'open bank', async (sub) => {
      const world = new ProtocolWorld({ inventory: { cobblestone: 1 } });
      const foothold = p(1, 64, 0);
      world.setBlock(p(0, 64, 0), 'water');
      world.setBlock(p(1, 63, 0), 'air');
      for (let x = -1; x <= 3; x++) for (let y = 64; y <= 68; y++) {
        for (const z of [-1, 1]) world.setBlock(p(x, y, z), 'bedrock');
        if (x === -1) world.setBlock(p(x, y, 0), 'bedrock');
        if (x >= 2 && y <= 65) world.setBlock(p(x, y, 0), 'tuff');
      }
      const s = await connectWorld(sub, world);
      await withFailureTimeline(sub, s, async () => {
        if (protectedCell) s.body.blockPolicy.addProtectedRegion({ id: 'shore', worldProfile: 'local', dimension: 'overworld', min: foothold, max: foothold });
        const to = p(1.5, 65, 0.5), opts = { to, range: 0.35, timeoutMs: ciScale(3500) };
        const defaultSafe = await s.move(opts);
        assert.equal(defaultSafe.reached, false);
        assert.equal(world.block(foothold), 'air');
        const zero = await s.move({ ...opts, maxBreak: 0, maxPlace: 0 });
        assert.equal(zero.reached, false);
        assert.equal(world.block(foothold), 'air');
        const adapted = await s.move({ ...opts, maxPlace: 1 });
        assert.equal(adapted.reached, !protectedCell, JSON.stringify(adapted));
        assert.deepEqual(adapted.edits, { broken: 0, placed: protectedCell ? 0 : 1, opened: 0 });
        assert.equal(world.block(foothold), protectedCell ? 'air' : 'cobblestone');
        assert.equal(world.trace.filter((e) => e.dir === 'out' && e.name === 'block_place').length, protectedCell ? 0 : 1);
      });
    });
  }
});

test('763 navigation: ravine links parkour, bridge and an engineered ascent', { timeout: ciScale(30_000) }, async (t) => {
  const world = new ProtocolWorld({ spawn: p(-2.5, 64, 0.5), floor: 61, inventory: { cobblestone: 9 } });
  for (let x = -5; x <= 14; x++) {
    if (x <= 0 || [3, 4, 11, 12, 13, 14].includes(x)) world.setBlock(p(x, 63, 0), 'stone');
    for (const z of [-1, 1]) for (let y = 62; y <= 69; y++) world.setBlock(p(x, y, z), 'bedrock');
  }
  for (const x of [12, 13, 14]) for (const y of [64, 65]) world.setBlock(p(x, y, 0), 'stone');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const r = await s.driver.navigate(Goals.dryShore(p(13, 66, 0)), { mode: 'wilderness', maxBreak: 0, maxPlace: 9, maxDropDown: 0 }, { guard() {}, timeoutMs: ciScale(25_000) });
    assert.equal(r.reached, true, JSON.stringify(r));
    assert.equal(r.effects, 'confirmed');
    assert.equal(world.block(p(1, 63, 0)), 'air', 'the first gap was jumped');
    assert.equal(world.block(p(8, 63, 0)), 'cobblestone', 'the wide crossing was bridged');
    assert.equal(world.block(p(11, 64, 0)), 'cobblestone', 'the exit needed an engineered step');
  });
});

test('763 navigation: eight-block cliff verifies full ascent before first placement', { timeout: ciScale(22_000) }, async (t) => {
  for (const stock of [4, 8]) {
    await t.test(`${stock} scaffold blocks`, async (fixture) => {
      const world = new ProtocolWorld({ spawn: p(0.5, 80, 0.5), floor: 79, inventory: { cobblestone: stock } });
      for (let x = -1; x <= 3; x++) for (let y = 80; y <= 90; y++) {
        for (const z of [-1, 1]) world.setBlock(p(x, y, z), 'bedrock');
        if (x === -1 || (x > 0 && y < 88)) world.setBlock(p(x, y, 0), 'stone');
      }
      const s = await connectWorld(fixture, world);
      await withFailureTimeline(fixture, s, async () => {
        const r = await s.driver.navigate(Goals.dryShore(p(2, 88, 0)), { mode: 'wilderness', maxPlace: 8, maxBreak: 0, allowBridge: false }, { guard() {}, timeoutMs: ciScale(12_000) });
        const writes = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_place').length;
        assert.equal(r.reached, stock === 8, JSON.stringify({ r, writes }));
        if (stock === 4) assert.equal(writes, 0);
        else {
          assert.equal(r.effects, 'confirmed');
          assert.ok(writes >= 7 && writes <= 8);
          assert.equal(world.count('cobblestone'), 8 - writes);
          assert.equal(world.pose.y, 88);
        }
      });
    });
  }
});

test('763 journey: overland follows the hill, while surface leaves the cave for verified sky', { timeout: ciScale(22_000) }, async (t) => {
  const world = new ProtocolWorld();
  for (let x = -2; x <= 7; x++) for (let z = -2; z <= 2; z++) {
    world.setBlock(p(x, 67, z), 'stone');
    if (x >= 5) for (let y = 68; y < 68 + (x - 4); y++) world.setBlock(p(x, y, z), 'stone');
  }
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const exterior = await s.move({ surface: { minY: 64, skyClearance: 12 }, maxBreak: 0, maxPlace: 0 });
    assert.equal(exterior.reached, true, JSON.stringify(exterior));
    assert.notDeepEqual([Math.floor(exterior.pos.x), Math.floor(exterior.pos.z)], [0, 0]);
    await replayPosition(s, p(3.5, 68, 0.5));
    const start = world.path.length;
    const overland = await s.move({ overland: { x: 7.5, z: 0.5, range: 0.55 }, maxBreak: 0, maxPlace: 0 });
    assert.equal(overland.reached, true, JSON.stringify(overland));
    assert.equal(world.pose.y, 71);
    assert.ok(world.path.slice(start).every((q) => q.y >= 67.99), 'route must not take cave underneath hill');
    assert.deepEqual(overland.edits, { broken: 0, placed: 0, opened: 0 });
  });
});

test('763 journey: excavated stairs reach depths two and five without skipping a tread', { timeout: ciScale(32_000) }, async (t) => {
  for (const depth of [2, 5]) {
    await t.test(`${depth} levels`, async (fixture) => {
      const world = new ProtocolWorld({ floor: 53, inventory: { iron_pickaxe: 1 } });
      for (let x = -1; x <= depth + 1; x++) for (let y = 55; y <= 69; y++) {
        world.setBlock(p(x, y, -1), 'bedrock');
        world.setBlock(p(x, y, 1), 'bedrock');
        const tread = 64 - x;
        if (x === 0 && (y === 64 || y === 65)) continue;
        world.setBlock(p(x, y, 0), x >= 1 && x <= depth && y >= tread && y < tread + 3 ? 'stone' : 'bedrock');
      }
      const s = await connectWorld(fixture, world);
      await withFailureTimeline(fixture, s, async () => {
        const r = await s.move({
          level: { y: 64 - depth, near: { x: depth + 0.5, z: 0.5 }, range: 0.6 },
          route: 'wilderness', maxBreak: depth * 3, maxPlace: 0, timeoutMs: ciScale(12_000),
        });
        assert.equal(r.reached, true, JSON.stringify(r));
        assert.deepEqual(r.edits, { broken: depth * 3, placed: 0, opened: 0 });
        assert.equal(world.pose.y, 64 - depth);
        assert.ok(r.timing.firstInputMs >= 0 && r.timing.firstInputMs < r.timing.totalMs, JSON.stringify(r.timing));
        for (let n = 1; n <= depth; n++) {
          assert.equal(world.block(p(n, 63 - n, 0)), 'bedrock');
          assert.ok(world.path.some((q) => Math.floor(q.x) === n && Math.abs(q.y - (64 - n)) < 0.01));
        }
        assert.equal(world.trace.filter((e) => e.dir === 'out' && e.name === 'block_place').length, 0);
      });
    });
  }
});

test('763 journey: one-block shaft lowers by gravity onto a proved floor', { timeout: ciScale(14_000) }, async (t) => {
  const world = new ProtocolWorld({ floor: 53, inventory: { iron_pickaxe: 1 } });
  for (const x of [-1, 0, 1, 2]) for (const z of [-1, 0, 1]) for (let y = 60; y <= 67; y++) {
    if (z === 0 && ((x === 0 && [64, 65].includes(y)) || (x === 1 && [63, 64, 65].includes(y)))) continue;
    world.setBlock(p(x, y, z), x === 0 && z === 0 && y === 63 ? 'stone' : 'bedrock');
  }
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const r = await s.move({ level: { y: 63, near: { x: 0.5, z: 0.5 }, range: 0.3 }, route: 'wilderness', maxBreak: 1, maxPlace: 0 });
    assert.equal(r.reached, true, JSON.stringify(r));
    assert.deepEqual(r.edits, { broken: 1, placed: 0, opened: 0 });
    assert.equal(world.pose.y, 63);
    assert.equal(world.block(p(0, 62, 0)), 'bedrock');
    assert.equal(world.block(p(0, 63, 0)), 'air');
    assert.ok(world.path.every((q) => Math.abs(q.x - 0.5) < 0.2), 'verified shaft did not steer out past the lip');
  });
});

test('763 move deadline during a sent cut is move_timeout with unknown effects', { timeout: ciScale(10_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { iron_pickaxe: 1 } });
  for (let x = -1; x <= 3; x++) for (let y = 64; y <= 66; y++) {
    world.setBlock(p(x, y, -1), 'bedrock');
    world.setBlock(p(x, y, 1), 'bedrock');
    if (x === -1 || x === 3 || y === 66) world.setBlock(p(x, y, 0), 'bedrock');
  }
  world.setBlock(p(1, 64, 0), 'stone');
  world.setBlock(p(1, 65, 0), 'stone');
  world.omitBreakReceipt.add('1,65,0');
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const r = await s.move({ to: p(2.5, 64, 0.5), range: 0.4, route: 'wilderness', maxBreak: 2, maxPlace: 0, timeoutMs: 1000 });
    assert.equal(r.reason, 'move_timeout', JSON.stringify(r));
    assert.equal(r.effects, 'unknown');
    assert.equal(r.edits.broken, 0);
    assert.ok(world.trace.some((e) => e.dir === 'out' && e.name === 'block_dig' && e.status === 0));
    assert.ok(world.pose.x < 1);
  });
});

// --- 12670 3D LOS occlusion & complex cave rollback ---

test('763 3D LOS occlusion: server enforces 3D visibility, occluded dig is blocked without wire violation, side approach succeeds', { timeout: ciScale(20_000) }, async (t) => {
  const world = new ProtocolWorld({
    spawn: p(0.5, 64, 0.5),
    inventory: { iron_pickaxe: 1 },
    enforceLineOfSight: true,
  });
  const ore = p(3, 64, 0);
  world.setBlock(ore, 'coal_ore', undefined, false);
  // Solid 2-high stone screen between spawn (0.5,64,0.5) and ore (3,64,0), with open side lane at z=1
  for (const y of [64, 65]) {
    world.setBlock(p(2, y, 0), 'stone', undefined, false);
    world.setBlock(p(2, y, -1), 'stone', undefined, false);
  }
  assert.equal(world.isOccluded3D(ore), true, 'fixture 3D LOS check confirms ore is occluded from spawn');

  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    // 1. Direct dig with autoApproach:false from behind the stone wall must be blocked before sending wire dig
    const blocked = await s.run(`return await mc.dig({ pos: ${JSON.stringify(ore)}, autoApproach: false, collect: false });`);
    assert.equal(blocked.returned?.status, 'blocked', JSON.stringify(blocked));
    assert.equal(world.block(ore), 'coal_ore');
    assert.equal(world.rejectedOccluded, 0, 'client LOS gate must stop occluded dig before wire send');

    // 2. With autoApproach:true, bot navigates around the stone screen to an unoccluded face and breaks ore cleanly
    const mined = await s.run(`return await mc.dig({ pos: ${JSON.stringify(ore)}, autoApproach: true, collect: true });`);
    assert.equal(mined.returned?.broken, true, JSON.stringify(mined));
    assert.equal(world.block(ore), 'air');
    assert.equal(world.count('coal'), 1);
  });
});

// --- Survival navigation & geometry fixtures (from batch2-survival.test.js) ---

test('irrigated farm seams (farmland/dirt_path beside water) + quantization residual + geometry negative twins', { timeout: ciScale(30_000) }, async (t) => {
  const farmGeom = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y < 63) return 'stone';
      if (y === 63) {
        if (z === 1 && x >= 1 && x <= 10) return 'water';
        if (x === 0 && z === 1) return { name: 'stone_slab', properties: { type: 'bottom', waterlogged: true } };
        return x % 3 === 1 ? 'farmland' : x % 3 === 2 ? 'dirt_path' : 'grass_block';
      }
      if (x === -1 && y === 64 && z === 0) return 'stone';
      if (x === 0 && y === 64 && z === 2) return 'water';
      return 'air';
    },
  });
  assert.equal(footprintSupports(farmGeom, { x: 1.5, y: 63.9375, z: 0.5 }).length, 1);
  assert.equal(footprintSupports(farmGeom, { x: 1.5, y: 63.937499, z: 0.5 }).length, 1);
  assert.equal(footprintSupports(farmGeom, { x: 0.295, y: 64, z: 0.5 }).length, 0);
  assert.equal(footprintSupports(farmGeom, { x: 1.30, y: 64, z: 2.5 }).length, 1);
  const cliffGeom = new TerrainView({ rawBlock: ({ x, y, z }) => (x === 0 && y === 63 && z === 0 ? 'stone' : 'air') });
  assert.equal(footprintSupports(cliffGeom, { x: 1.30, y: 64, z: 0.5 }).length, 0);
  assert.equal(footprintSupports(cliffGeom, { x: 1.29, y: 64, z: 0.5 }).length, 1);
  assert.equal(sweptBodyClear(farmGeom, { x: 1.5, y: 63.9375, z: 0.72 }, { x: 1.5, y: 63.9375, z: 0.72 }, { dry: true }), true);
  assert.equal(sweptBodyClear(farmGeom, { x: 0.5, y: 63.9375, z: 1.72 }, { x: 0.5, y: 63.9375, z: 1.72 }, { dry: true }), false);
  assert.equal(sweptBodyClear(farmGeom, { x: 0.5, y: 63.5, z: 1.5 }, { x: 0.5, y: 63.5, z: 1.5 }, { dry: true }), false);

  const runRoute = async (mixed) => {
    const world = new ProtocolWorld({ spawn: p(0.5, 64, 0.5), columns: [-1, 2, -1, 1] });
    for (let x = 0; x <= 14; x++) {
      world.setBlock(p(x, 62, 0), 'stone', undefined, false);
      world.setBlock(p(x, 62, 1), 'stone', undefined, false);
      if (mixed) {
        if (x >= 1 && x <= 12) world.setBlock(p(x, 63, 1), 'water', undefined, false);
        const surf = x === 0 ? 'grass_block' : (x % 3 === 1 ? 'farmland' : x % 3 === 2 ? 'dirt_path' : 'grass_block');
        world.setBlock(p(x, 63, 0), surf, undefined, false);
      }
    }
    const s = await protocolStack(world);
    let observer;
    try {
      assert.equal((await s.core.call('connect', { profile: 'local' })).state, 'ready');
      observer = createTickObserver(s);
      const job = await s.core.call('run_script', {
        code: `return await mc.move({ to: { x: 13.5, y: 64, z: 0.5 }, range: 0.8, route: 'safe', timeoutMs: ${ciScale(12000)} });`,
        request_id: `f1-${mixed ? 'mixed' : 'flat'}`,
      });
      const done = job.state === 'running' ? await s.core.jobs.get(job.job_id).done : job;
      return { returned: done.returned, sneakTicks: observer.frames.filter((f) => f.controls.sneak).length };
    } finally {
      observer?.stop();
      await s.close();
    }
  };
  const flat = await runRoute(false);
  const mixed = await runRoute(true);
  assert.equal(flat.returned?.reached, true, JSON.stringify(flat));
  assert.equal(mixed.returned?.reached, true, JSON.stringify(mixed));
  assert.notEqual(mixed.returned?.reason, 'no_stance');
  assert.equal(mixed.sneakTicks, 0);
});

test('U-cove with blind arm, shortcut invalidation, sealed fast-fail & 30-run warmed planner benchmark', { timeout: ciScale(45_000) }, async (t) => {
  const makeCoveTerrain = ({ shortcutOpen = false, sealed = false } = {}) => new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x < 0 || x > 31 || z < 0 || z > 15 || y < 60 || y > 70) return 'bedrock';
      if (y === 63) return 'stone';
      if (y >= 64 && y <= 67) {
        if (sealed && x >= 0 && x <= 5 && z >= 3 && z <= 9 && (x === 0 || x === 5 || z === 3 || z === 9)) return 'stone';
        const isWallRight = x === 19 && z >= 3 && z <= 9;
        const isWallTop = z === 3 && x >= 4 && x <= 19;
        const isWallBot = z === 9 && x >= 4 && x <= 19;
        if (isWallRight && !(shortcutOpen && z === 6)) return 'stone';
        if (isWallTop || isWallBot) return 'stone';
        if (x === 18 && z === 6 && y <= 65 && !shortcutOpen) return 'stone';
      }
      if (y === 64 && x >= 21 && x <= 26 && z >= 11 && z <= 13) return x === 21 ? 'stone_slab' : 'stone';
      return 'air';
    },
  });

  const coveTerrain = makeCoveTerrain().cached();
  const blockPolicy = new BlockWritePolicy();
  const safeSpec = routeSpec({ mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: false });
  const targetGoal = navigationGoal(Goals.stand({ x: 24, y: 64, z: 6 }), coveTerrain);
  const makeMoves = (terr) => new NavigationMovements({
    terrain: terr, spec: safeSpec, blockPolicy, worldProfile: 'local', dimension: 'overworld', goal: targetGoal, sprintAvailable: true,
  });

  for (let w = 0; w < 2; w++) {
    const pWarm = new TripPlanner({ spec: safeSpec, timing: { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 }, now: () => performance.now(), guard() {} });
    await pWarm.plan(startMove({ x: 8, y: 64, z: 6, medium: 'ground' }, 0, 0), makeMoves(coveTerrain), targetGoal, { prefix: true });
  }

  const wallSamples = [], sliceSamples = [];
  let goalKinds = 0, prefixKinds = 0, backtrackPrefixes = 0;
  for (let i = 0; i < 30; i++) {
    const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 };
    const planner = new TripPlanner({ spec: safeSpec, timing, now: () => performance.now(), guard() {} });
    const t0 = performance.now();
    const res = await planner.plan(startMove({ x: 8, y: 64, z: 6, medium: 'ground' }, 0, 0), makeMoves(coveTerrain), targetGoal, { prefix: true });
    wallSamples.push(performance.now() - t0);
    sliceSamples.push(timing.maxSliceMs);
    if (res.kind === 'goal') goalKinds++;
    else if (res.kind === 'prefix') {
      prefixKinds++;
      const tail = res.path?.at(-1);
      if (tail && tail.x > 8 && tail.z >= 4 && tail.z <= 8) backtrackPrefixes++;
    }
  }
  const wallSummary = summarizeSeries(wallSamples);
  const sliceSummary = summarizeSeries(sliceSamples);
  if (process.env.CI === 'true') {
    assert.ok(wallSummary.p95 <= 500, `Expected <=500ms p95 on CI, got ${wallSummary.p95}ms`);
    assert.ok(sliceSummary.p50 <= 50, `Expected <=50ms p50 slice on CI, got ${sliceSummary.p50}ms`);
  } else {
    assert.ok(wallSummary.p95 <= 100, `Expected <=100ms p95, got ${wallSummary.p95}ms`);
    assert.ok(sliceSummary.p99 <= 8, `Expected <=8ms p99 slice, got ${sliceSummary.p99}ms`);
  }
  assert.equal(backtrackPrefixes, 0);
  assert.equal(goalKinds + prefixKinds, 30);

  const world = new ProtocolWorld({ spawn: p(8.5, 64, 6.5), columns: [0, 1, 0, 1] });
  for (let x = 0; x <= 26; x++) for (let z = 0; z <= 14; z++) world.setBlock(p(x, 63, z), 'stone', undefined, false);
  for (let y = 64; y <= 66; y++) {
    for (let z = 3; z <= 9; z++) world.setBlock(p(19, y, z), 'stone', undefined, false);
    for (let x = 4; x <= 19; x++) {
      world.setBlock(p(x, y, 3), 'stone', undefined, false);
      world.setBlock(p(x, y, 9), 'stone', undefined, false);
    }
  }
  world.setBlock(p(1, 63, 17), 'farmland', undefined, false);
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const nav1 = await s.run(`return await mc.move({ to: { x: 23.5, y: 64, z: 6.5 }, range: 1, route: 'safe', timeoutMs: ${ciScale(12000)} });`);
    assert.equal(nav1.returned?.reached, true, JSON.stringify(nav1));
    const regions = s.driver.session.navigationMemory.regions;
    const approach = { ...p(8, 64, 6), medium: 'ground' };
    const patch = regions.node(approach);
    assert.ok(patch);

    world.teleport(p(8.5, 64, 6.5));
    await until(() => Math.abs(s.driver.bot.entity.position.x - 8.5) < 0.1, 'reset inside cove');
    world.setWheat(p(1, 64, 17), 2);
    await until(() => s.driver.rawBlock(p(1, 64, 17))?.metadata === 2, 'unrelated crop update');
    assert.equal(regions.node(approach), patch);

    for (let y = 64; y <= 65; y++) world.setBlock(p(19, y, 6), 'air', undefined, true);
    await until(() => s.driver.rawBlock(p(19, 64, 6))?.name === 'air', 'shortcut block update');
    assert.equal(regions.node({ ...p(19, 64, 9), medium: 'ground' }), null);
    const startPathLen = world.path.length;
    const navShortcut = await s.run(`return await mc.move({ to: { x: 23.5, y: 64, z: 6.5 }, range: 1, route: 'safe', timeoutMs: ${ciScale(12000)} });`);
    assert.equal(navShortcut.returned?.reached, true, JSON.stringify(navShortcut));
    assert.ok(world.path.slice(startPathLen).filter((q) => Math.floor(q.x) === 19 && Math.floor(q.z) === 6).length > 0);

    world.teleport(p(8.5, 64, 6.5));
    await until(() => Math.abs(s.driver.bot.entity.position.x - 8.5) < 0.1, 'reset before sealed room');
    for (let y = 64; y <= 66; y++) for (let z = 4; z <= 8; z++) {
      world.setBlock(p(4, y, z), 'stone', undefined, true);
      world.setBlock(p(11, y, z), 'stone', undefined, true);
    }
    await until(() => s.driver.rawBlock(p(4, 64, 6))?.name === 'stone' && s.driver.rawBlock(p(11, 64, 6))?.name === 'stone', 'seal wall packets');
    const tSeal = performance.now();
    const sealedRes = await s.run(`return await mc.move({ to: { x: 23.5, y: 64, z: 6.5 }, range: 1, route: 'safe', timeoutMs: ${ciScale(12000)} });`);
    assert.equal(sealedRes.returned?.reached, false);
    assert.ok(performance.now() - tSeal < ciScale(1000));
  });
});

test('near -> work face -> dig (open face, walled side opening, sealed negative, missing break receipt)', { timeout: ciScale(30_000) }, async (t) => {
  const world = new ProtocolWorld({ spawn: p(0.5, 64, 0.5), inventory: { iron_pickaxe: 1 } });
  const oreOpen = p(5, 64, 0), oreWalled = p(5, 64, 5), oreSealed = p(12, 64, 0), oreUnconfirmed = p(4, 64, 0);
  world.setBlock(oreOpen, 'coal_ore', undefined, false);
  world.setBlock(oreWalled, 'coal_ore', undefined, false);
  for (let y = 64; y <= 65; y++) {
    world.setBlock(p(4, y, 5), 'stone', undefined, false);
    world.setBlock(p(4, y, 6), 'stone', undefined, false);
    world.setBlock(p(5, y, 6), 'stone', undefined, false);
    world.setBlock(p(6, y, 5), 'stone', undefined, false);
  }
  world.setBlock(oreSealed, 'coal_ore', undefined, false);
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    world.setBlock(p(oreSealed.x + dx, oreSealed.y + dy, oreSealed.z + dz), 'stone', undefined, false);
    if (dx !== 0 || dy + 1 !== 0 || dz !== 0) {
      world.setBlock(p(oreSealed.x + dx, oreSealed.y + dy + 1, oreSealed.z + dz), 'stone', undefined, false);
    }
  }
  world.setBlock(oreUnconfirmed, 'coal_ore', undefined, false);
  world.omitBreakReceipt.add(`${oreUnconfirmed.x},${oreUnconfirmed.y},${oreUnconfirmed.z}`);

  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    assert.equal(s.driver.rawBlock(oreSealed)?.name, 'coal_ore');
    const rOpen = await s.run(`const d = await mc.dig({ pos: ${JSON.stringify(oreOpen)}, collect: true }); return { d, coal: (await mc.observe({ what: 'state' })).inventory.coal ?? 0 };`);
    assert.equal(rOpen.returned?.d?.broken, true, JSON.stringify(rOpen));
    assert.equal(rOpen.returned?.coal, 1);

    const rWalled = await s.run(`
      const mv = await mc.move({ near: ${JSON.stringify(oreWalled)}, range: 2.0, route: 'safe', timeoutMs: 8000 });
      const d = await mc.dig({ pos: ${JSON.stringify(oreWalled)}, autoApproach: true, collect: true });
      return { mv, d, coal: (await mc.observe({ what: 'state' })).inventory.coal ?? 0 };
    `);
    assert.equal(rWalled.returned?.d?.broken, true, JSON.stringify(rWalled));
    assert.equal(rWalled.returned?.coal, 2);

    const beforeSealedOut = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length;
    const rSealed = await s.run(`return await mc.dig({ pos: ${JSON.stringify(oreSealed)}, collect: false });`);
    assert.equal(rSealed.returned?.status, 'blocked');
    assert.equal(world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length, beforeSealedOut);

    const rUnconf = await s.run(`
      const mv = await mc.move({ near: ${JSON.stringify(oreUnconfirmed)}, range: 3.0, route: 'safe', timeoutMs: 8000 });
      const d1 = await mc.dig({ pos: ${JSON.stringify(oreUnconfirmed)}, autoApproach: true, timeoutMs: 1200 });
      return { mv, d1 };
    `);
    assert.equal(rUnconf.returned?.d1?.effects, 'unknown', JSON.stringify(rUnconf));
    const outDigAfterD1 = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length;
    const rNextWrite = await s.run(`return await mc.dig({ pos: ${JSON.stringify(oreUnconfirmed)}, timeoutMs: 1000 });`);
    assert.equal(rNextWrite.returned?.status, 'unconfirmed');
    assert.equal(rNextWrite.returned?.reason, 'write_fence');
    assert.equal(rNextWrite.returned?.effects, 'unknown');
    assert.equal(world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length, outDigAfterD1);
  });
});

test('threat decisions: calm control vs attacker, ranged rush, pillager cover, leash & unreachable cache', { timeout: ciScale(25_000) }, async (t) => {
  const stack = new AutonomyStack({ leashMargin: 0 });
  stack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 12, epoch: 1, stopGeneration: 0, dimension: 'overworld', worldProfile: 'local' });
  stack.registerRule({
    id: 'retreat_rule', tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: (obs) => (obs.retreat ? { id: 'mc.move', args: { awayFrom: obs.retreatFrom, distance: obs.distance, route: 'safe' }, safeOnly: true } : null),
  });
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: { pos: { x: 0, y: 64, z: 0 }, retreat: true, retreatFrom: { x: 10, y: 64, z: 0 }, distance: 16, dimension: 'overworld', profile: 'local' } }).accepted, true);
  const outwardNeg = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1100, obs: { pos: { x: 10, y: 64, z: 0 }, retreat: true, retreatFrom: { x: 6, y: 64, z: 0 }, distance: 10, dimension: 'overworld', profile: 'local' } });
  assert.equal(outwardNeg.accepted, false);
  assert.equal(outwardNeg.reason, 'leash_exceeded');

  const defender = p(0.5, 64, 0.5);
  const skeletonThreat = [{ id: 10, name: 'skeleton', dist: 9, isRanged: true, hasLineOfSight: true, rangedLos: true, position: { x: 9.5, y: 64, z: 0.5 } }];
  assert.equal(planTacticalDefense({ pos: defender, threats: skeletonThreat, projectiles: [], health: 20, shieldEquipped: true, shieldRaised: false, hasShieldInBag: true }).action, 'engage');
  const withProjPlan = planTacticalDefense({
    pos: defender, threats: skeletonThreat,
    projectiles: [{ id: 99, name: 'arrow', pos: p(4.5, 64.9, 0.5), velocity: p(-1, 0, 0), blockable: true, shooterId: 10 }],
    health: 20, shieldEquipped: true, shieldRaised: false, hasShieldInBag: true,
  });
  assert.equal(withProjPlan.action, 'engage');
  assert.equal(withProjPlan.reason, 'ranged_rush');
  assert.ok(withProjPlan.decision.impacts.some((i) => i.kind === 'projectile'));
  assert.equal(withProjPlan.decision.shield, true);

  const pillagers = [12, 13, 14, 15].map((x, i) => ({ id: 20 + i, name: 'pillager', type: 'hostile', pos: { x, y: 64, z: 0.5 }, hasLineOfSight: true, rangedLos: true }));
  assert.equal(assessSurvivalMargin({ pos: defender, hp: 20, armor: 0, toughness: 0, threats: pillagers }).shouldRetreat, true);
  assert.equal(assessSurvivalMargin({ pos: defender, hp: 20, armor: 15, toughness: 0, threats: pillagers }).shouldRetreat, false);

  const world = new ProtocolWorld({
    spawn: p(0.5, 64, 0.5),
    inventory: { iron_sword: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, iron_helmet: 1 },
  });
  const calmZombie = world.mob('zombie', p(10.5, 64, 0.5));
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    await until(() => s.driver.bot.entities[calmZombie.id], 'calm distant zombie tracked');
    const waitJob = await s.run(`await mc.wait({ durationMs: 450 }); return { ok: true };`);
    assert.equal(waitJob.state, 'ok');
    assert.equal(waitJob.returned?.ok, true);

    world.removeEntity(calmZombie);
    await until(
      () => !s.driver.bot.entities[calmZombie.id] && !s.driver.session?.combat,
      'calm zombie cleared before close creeper check',
    );

    let sawThreatProposal = false;
    let fight;
    const onReflex = (ev) => {
      const prop = ev?.survival ?? ev?.proposal ?? ev;
      if (prop?.tier <= AUTONOMY_TIERS.THREAT_RESPONSE) sawThreatProposal = true;
      if (prop?.tier === AUTONOMY_TIERS.COMBAT_DEFENSE && prop.target === 'creeper') fight = prop;
    };
    s.body.on('reflex', onReflex);
    try {
      const botPos = s.driver.bot.entity.position;
      world.mob('creeper', p(Math.floor(botPos.x) + 3.5, 64, 0.5));
      await until(() => fight, 'close creeper starts COMBAT_DEFENSE');
    } finally {
      s.body.off('reflex', onReflex);
    }
    assert.equal(sawThreatProposal, false);
    assert.deepEqual([fight.id, fight.args.maxHits], ['mc.attack', 12]);

    const farCreeper = { id: 91, name: 'creeper', type: 'hostile', pos: p(22, 64, 0), metadata: { 16: 1 } };
    assert.equal(assessReflexThreat({ pos: p(0, 64, 0), hp: 20, armor: 0, threats: [farCreeper] }).imminentCreeper, false);
    const noOpStack = new AutonomyStack();
    noOpStack.registerRule({ id: 'retreat_noop', tier: AUTONOMY_TIERS.THREAT_RESPONSE, evaluate: () => ({ id: 'mc.move', args: { awayFrom: p(22, 64, 0), distance: 20, route: 'safe' }, safeOnly: true }) });
    const noOpEval = noOpStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 2000, obs: { pos: p(0, 64, 0), threats: [farCreeper], dimension: 'overworld', profile: 'local' } });
    assert.equal(noOpEval.accepted, false);
    assert.equal(noOpEval.rejected.some((r) => r.reason === 'retreat_already_satisfied'), true);

    const pillagerStack = new AutonomyStack();
    pillagerStack.registerRule({ id: 'pillager_engage', tier: AUTONOMY_TIERS.COMBAT_DEFENSE, evaluate: () => ({ id: 'mc.attack', args: { entityId: 20, target: 'pillager', mode: 'auto', radius: 16 }, targetId: 20, target: 'pillager' }) });
    const pillagerEval = pillagerStack.evaluate({
      epoch: 1, stopGeneration: 0, sampleAt: 2100,
      obs: {
        pos: defender, hp: 20, armor: 0, threats: pillagers, damageWindow: { totalLoss: 0 },
        threatSample: { pos: defender, hp: 20, armor: 0, sampleAt: 2100, scope: { sectionRev: 1, localSectionRev: 1 }, threats: pillagers, damageWindow: { totalLoss: 0 } },
        dimension: 'overworld', profile: 'local',
      },
    });
    assert.equal(pillagerEval.accepted, true);
    assert.equal(pillagerEval.proposal.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
    assert.equal(pillagerEval.proposal.action, 'mc.attack');
    assert.equal(pillagerEval.proposal.reason, 'undergeared');

    const stamped = s.driver.stampReflex(
      s.driver.session,
      { id: 'mc.move', tier: AUTONOMY_TIERS.THREAT_RESPONSE, args: { awayFrom: pillagers[0].pos, route: 'safe', maxBreak: 0, maxPlace: 0, distance: 16 }, rangedOrigins: pillagers.map((e) => e.pos), epoch: s.driver.epoch, stopGeneration: s.driver.stopGeneration, sampleAt: Date.now() },
      { pos: defender, dimension: 'overworld', profile: 'local', sectionRev: 0 },
    );
    assert.equal(stamped.rangedOrigins?.length, 4);
    const capturedGoals = [];
    const origRunNavigation = s.driver.runNavigation;
    s.driver.runNavigation = async (goal) => {
      capturedGoals.push(goal);
      return { reached: true, pos: p(-10, 64, 0.5), edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    };
    try {
      await s.driver.v5Move(stamped.args, { isReflex: true, epoch: s.driver.epoch, stopGeneration: s.driver.stopGeneration, rangedOrigins: stamped.rangedOrigins, guard() {}, signal: new AbortController().signal });
    } finally {
      s.driver.runNavigation = origRunNavigation;
    }
    assert.equal(capturedGoals.length, 1);
    assert.equal(capturedGoals[0].prefersCover?.(), true);

    const cacheStack = new AutonomyStack();
    const cachedZombie = { id: 77, name: 'zombie', type: 'hostile', pos: p(7.5, 64, 0.5), hasLineOfSight: true, rangedLos: true };
    cacheStack.unreachableCache.record({ target: cachedZombie, defenderPos: defender, sectionRev: 1, epoch: 1, reason: 'no_path', now: 1000 });
    let advertiseRanged = false;
    cacheStack.registerRule({ id: 'combat_def', tier: AUTONOMY_TIERS.COMBAT_DEFENSE, evaluate: () => ({ id: 'mc.attack', args: { entityId: 77, target: 'zombie', mode: 'auto', radius: 9 }, targetId: 77, target: 'zombie', ...(advertiseRanged && { rangedCapable: true }) }) });
    const cacheObs = (sampleAt) => ({
      pos: defender, hp: 20, armor: 15, sectionRev: 1, threats: [cachedZombie], damageWindow: { totalLoss: 0 },
      threatSample: { pos: defender, hp: 20, armor: 15, sampleAt, scope: { sectionRev: 1, localSectionRev: 1 }, threats: [cachedZombie], damageWindow: { totalLoss: 0 } },
      dimension: 'overworld', profile: 'local',
    });
    assert.equal(cacheStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1100, obs: cacheObs(1100) }).accepted, false);
    advertiseRanged = true;
    assert.equal(cacheStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1150, obs: cacheObs(1150) }).accepted, true);
  });
});

test('cliff flora suppression, same-bin sibling preservation, and drop sweep precision', { timeout: ciScale(25_000) }, async (t) => {
  let cliffProbes = 0, movedSameY = 0, collected2 = false;
  const cliffCloser = Array.from({ length: 6 }, (_, i) => ({ pos: { x: 1 + (i % 3), y: 74, z: Math.floor(i / 3) }, block: 'grass' }));
  const farReachable = { pos: { x: 6, y: 64, z: 0 }, block: 'grass' };
  const cliffPriorityMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { wheat_seeds: collected2 ? 1 : 0 }, emptySlots: 30 }),
    find: async ({ kind }) => (kind === 'blocks' ? [...cliffCloser, ...(!collected2 ? [farReachable] : [])] : []),
    move: async (args) => {
      assert.equal(collected2, false);
      if (args.near?.y >= 72) { cliffProbes++; return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' }; }
      movedSameY++;
      return { status: 'ok', reached: true, pos: { x: 5.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
    dig: async ({ pos }) => {
      if (pos.x === farReachable.pos.x) { collected2 = true; return { status: 'ok', broken: true, effects: 'confirmed' }; }
      throw new Error(`Must not dig cliff blade at ${JSON.stringify(pos)}`);
    },
  };
  const gRes = await PLAYBOOK_MODULES.gather.run({ item: 'wheat_seeds', net_gain: 1, radius: 16, collectDrops: false, silent: true }, { mc: cliffPriorityMc, helpers: createHelpers(cliffPriorityMc), budget: { nearLimit: () => false } });
  assert.equal(gRes.status, 'ok');
  assert.ok(cliffProbes <= 1 && movedSameY >= 1);

  await t.test('cliff-first', async () => {
    const start = p(0.5, 64, 0.5), reachable = p(32, 64, 0), probes = [];
    let collected = false;
    const mc = {
      observe: async () => ({ pos: start, food: 20, inventory: { wheat_seeds: collected ? 1 : 0 }, emptySlots: 30 }),
      find: async ({ kind }) => (kind === 'blocks' ? [...cliffCloser, { pos: reachable, block: 'grass' }] : []),
      move: async ({ near }) => {
        probes.push(near);
        if (near.y === 74) return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: start, effects: 'confirmed' };
        assert.deepEqual(near, reachable);
        return { status: 'ok', reached: true, pos: p(31.5, 64, 0.5), effects: 'confirmed' };
      },
      dig: async ({ pos }) => { assert.deepEqual(pos, reachable); collected = true; return { status: 'ok', broken: true, effects: 'confirmed' }; },
    };
    const result = await PLAYBOOK_MODULES.gather.run({ item: 'wheat_seeds', net_gain: 1, radius: 40, collectDrops: false, silent: true }, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } });
    assert.equal(probes[0]?.y, 74);
    assert.equal(probes.filter(({ y }) => y === 74).length, 1);
    assert.equal(result.status, 'ok');
    assert.equal(result.confirmed, 1);
  });

  let siblingDone = false;
  const siblingMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { wheat_seeds: siblingDone ? 1 : 0 }, emptySlots: 30 }),
    find: async ({ kind }) => (kind === 'blocks' && !siblingDone ? [{ pos: { x: 8, y: 64, z: 0 }, block: 'grass' }, { pos: { x: 9, y: 64, z: 0 }, block: 'grass' }] : []),
    move: async ({ near }) => (near.x === 8 ? { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' } : { status: 'ok', reached: true, pos: { x: 8.5, y: 64, z: 0.5 }, effects: 'confirmed' }),
    dig: async ({ pos }) => { assert.equal(pos.x, 9); siblingDone = true; return { status: 'ok', broken: true, effects: 'confirmed' }; },
  };
  assert.equal((await PLAYBOOK_MODULES.gather.run({ item: 'wheat_seeds', net_gain: 1, radius: 16, collectDrops: false, silent: true }, { mc: siblingMc, helpers: createHelpers(siblingMc), budget: { nearLimit: () => false } })).status, 'ok');

  const dropMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { coal: 0 } }),
    find: async () => [{ id: 88, item: 'coal', spawnSeq: 1, pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }],
    move: async () => ({ status: 'ok', reached: true, collected: false, pos: { x: 2.5, y: 64, z: 0.5 }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  assert.equal((await createHelpers(dropMc).sweepDrops({ origin: { x: 0.5, y: 64, z: 0.5 }, match: 'coal', maxAttemptsPerDrop: 1 })).swept, 0);

  const sharedFailed = new Set(['88:coal:1']);
  let sameItemSeq2Moves = 0, seq2Done = false;
  const seq2Mc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { coal: seq2Done ? 1 : 0 } }),
    find: async () => (seq2Done ? [] : [{ id: 88, item: 'coal', spawnSeq: 2, pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }]),
    move: async () => { sameItemSeq2Moves++; seq2Done = true; return { status: 'ok', reached: true, collected: true, pos: { x: 2.5, y: 64, z: 0.5 }, effects: 'confirmed' }; },
  };
  const seq2Sweep = await createHelpers(seq2Mc).sweepDrops({ origin: { x: 0.5, y: 64, z: 0.5 }, match: 'coal', failedDropIds: sharedFailed });
  assert.equal(sameItemSeq2Moves, 1);
  assert.equal(seq2Sweep.swept, 1);

  for (const transientReason of ['write_fence', 'search_budget']) {
    let blockedReadsLeft = 2, transientMoves = 0, transientPicked = false;
    const sharedFailedTransient = new Set(), sharedAttemptCounts = new Map();
    const transientMc = {
      observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: transientPicked ? 1 : 0 } }),
      find: async () => (transientPicked ? [] : [{ id: 99, item: 'wheat_seeds', spawnSeq: 5, pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }]),
      move: async () => {
        transientMoves++;
        if (blockedReadsLeft > 0) { blockedReadsLeft--; return { status: 'blocked', dispatch: 'notSent', reached: false, reason: transientReason, pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' }; }
        transientPicked = true;
        return { status: 'ok', reached: true, collected: true, pos: { x: 2.5, y: 64, z: 0.5 }, effects: 'confirmed' };
      },
    };
    const transientHelpers = createHelpers(transientMc);
    const sweptSeries = [];
    for (let i = 0; i < 3; i++) {
      sweptSeries.push((await transientHelpers.sweepDrops({ origin: { x: 0.5, y: 64, z: 0.5 }, match: 'wheat_seeds', failedDropIds: sharedFailedTransient, attemptCounts: sharedAttemptCounts, maxAttemptsPerDrop: 2 })).swept);
    }
    assert.deepEqual(sweptSeries, [0, 0, 1]);
    assert.equal(transientMoves, 3);
    assert.equal(sharedFailedTransient.size, 0);
  }
});

test('763 wave 3A: open deep water real buoyancy + Tier 10 drowning direct float stays breathable without resinking', { timeout: ciScale(25_000) }, async (t) => {
  const world = new DeepWaterWorld({ seabedY: 51, surfaceY: 62, spawn: p(0.5, 60.5, 0.5) });
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    assert.equal(s.driver.bot.physicsEnabled, true, 'real physics must be enabled');
    let drowningProposals = 0;
    const onReflex = (ev) => {
      const prop = ev?.survival ?? ev?.proposal ?? ev;
      if (prop?.tier === AUTONOMY_TIERS.VITAL_ESCAPE && prop?.hazard === 'drowning') drowningProposals++;
    };
    s.body.on('reflex', onReflex);
    try {
      await replayPosition(s, p(0.5, 60.5, 0.5));
      assert.equal(world.submerged(), true, 'spawn at y=60.5 in y=52..62 deep water must be submerged');
      const startTick = world.clockTicks;
      world.setAir(60);
      await until(() => drowningProposals > 0, 'Tier 10 drowning escape proposal emitted', 4000);
      const surfaced = await until(
        () => world.path.find((q) => q.tick > startTick && !q.submerged),
        'Tier 10 drowning direct float reached breathable water surface',
        5000,
      );
      const ticksToSurface = surfaced.tick - startTick;
      assert.ok(ticksToSurface <= 60, `must surface within 60 ticks, took ${ticksToSurface}`);

      // Stay afloat after surfacing without resinking back underwater
      const sustainTargetTick = world.clockTicks + 25;
      await until(() => world.clockTicks >= sustainTargetTick, 'sustained surface buoyancy window', 4000);
      const afterSurface = world.path.filter((q) => q.tick >= surfaced.tick + 10);
      assert.ok(afterSurface.length > 0, 'oracle kept receiving movement ticks while floating');
      assert.equal(afterSurface.some((q) => q.submerged), false, 'must stay breathable at surface without resinking');
      assert.equal(world.health, 20, 'zero drowning damage taken');
      const vitalTimeouts = s.core.events.rows
        .map((r) => r.event)
        .filter((e) => e.type === 'reflex' && e.hazard === 'drowning' && (e.outcome === 'timeout' || e.reason === 'timeout'));
      assert.equal(vitalTimeouts.length, 0, `expected 0 vital timeouts, got ${JSON.stringify(vitalTimeouts)}`);
    } finally {
      s.body.off('reflex', onReflex);
    }
  });
});

test('763 wave 3A: 20m undulating woodland obstacles prevent circling and enforce reach constraints', { timeout: ciScale(35_000) }, async (t) => {
  const world = new ForestObstacleWorld();
  const s = await connectWorld(t, world);
  await withFailureTimeline(t, s, async () => {
    const startIdx = world.path.length;
    const res = await s.move({
      to: world.goal,
      range: 1.5,
      route: 'safe',
      maxBreak: 0,
      maxPlace: 0,
      timeoutMs: ciScale(25_000),
    });
    assert.equal(res.reached, true, JSON.stringify(res));
    const segs = world.path.slice(startIdx);
    let traveled = 0;
    for (let i = 1; i < segs.length; i++) {
      traveled += Math.hypot(segs[i].x - segs[i - 1].x, segs[i].y - segs[i - 1].y, segs[i].z - segs[i - 1].z);
    }
    const straight = Math.hypot(world.goal.x - world.spawn.x, world.goal.y - world.spawn.y, world.goal.z - world.spawn.z);
    assert.ok(straight >= 20, `expected >= 20m straight distance, got ${straight}`);
    assert.ok(traveled >= straight * 0.85, `expected real path traversal >= ${straight * 0.85}, got ${traveled}`);
    assert.ok(traveled / straight <= 2.5, `path ratio ${(traveled / straight).toFixed(2)} exceeded 2.5 (traveled=${traveled.toFixed(2)}, straight=${straight.toFixed(2)})`);
    const snap = s.core.metricsSnapshot();
    assert.equal(snap.v5_breakdown.block_reasons.stuck ?? 0, 0, JSON.stringify(snap.v5_breakdown.block_reasons));
    assert.equal(snap.v5_breakdown.navigation_issues.move_timeout ?? 0, 0, JSON.stringify(snap.v5_breakdown.navigation_issues));
    assert.ok((snap.v5_breakdown.block_reasons.out_of_reach ?? 0) <= 2, JSON.stringify(snap.v5_breakdown.block_reasons));
  });
});
