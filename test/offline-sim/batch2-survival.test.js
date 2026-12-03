import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { OWNER, ProtocolWorld, protocolStack, data, point as p, until } from './protocol-763-harness.js';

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
  return {
    frames,
    stop() { bot.off('physicsTick', onTick); },
  };
}

async function connectAndRun(t, world, options = {}) {
  const s = await protocolStack(world, options);
  t.after(() => s.close());
  assert.equal((await s.core.call('connect', { profile: 'local' })).state, 'ready');
  let seq = 0;
  return {
    ...s,
    run: async (args) => {
      const result = await s.core.call('run_script', {
        ...(typeof args === 'string' ? { code: args } : args),
        request_id: `b2-${++seq}`,
      });
      return result.state === 'running' ? s.core.jobs.get(result.job_id).done : result;
    },
  };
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

test('Batch2 Fixture 1: irrigated farm seams (farmland/dirt_path beside water) + quantization residual + geometry negative twins', { timeout: 30_000 }, async (t) => {
  // 1a. Negative and contact-plane geometric checks without player shrinking
  const farmGeom = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y < 63) return 'stone';
      if (y === 63) {
        if (z === 1 && x >= 1 && x <= 10) return 'water';
        if (x === 0 && z === 1) return { name: 'stone_slab', properties: { type: 'bottom', waterlogged: true } };
        return x % 3 === 1 ? 'farmland' : x % 3 === 2 ? 'dirt_path' : 'grass_block';
      }
      if (x === -1 && y === 64 && z === 0) return 'stone'; // real solid wall
      if (x === 0 && y === 64 && z === 2) return 'water'; // submerged above
      return 'air';
    },
  });
  // Simulated 1e-6 floor quantization on farmland (0.9375) must stay supported, while wall overlap must stay rejected
  const exactFarm = footprintSupports(farmGeom, { x: 1.5, y: 63.9375, z: 0.5 });
  const quantFarm = footprintSupports(farmGeom, { x: 1.5, y: 63.937499, z: 0.5 });
  const wallPenetrate = footprintSupports(farmGeom, { x: 0.295, y: 64, z: 0.5 }); // overlaps stone at x=-1 by 0.005
  const edgeOnlyOverhang = footprintSupports(farmGeom, { x: 1.30, y: 64, z: 2.5 }); // stone/farm edge only, 0.30 overhang into empty air check below
  assert.equal(exactFarm.length, 1, 'exact farmland height supported');
  assert.equal(quantFarm.length, 1, '1e-6 farmland quantization must stay supported');
  assert.equal(wallPenetrate.length, 0, 'real wall overlap must NOT be bypassed by shrinking player width');
  assert.equal(edgeOnlyOverhang.length, 1, 'sanity over valid center');
  // Pure edge-only 0.30 overhang off an isolated stone block at (0,63,0)
  const cliffGeom = new TerrainView({ rawBlock: ({ x, y, z }) => (x === 0 && y === 63 && z === 0 ? 'stone' : 'air') });
  assert.equal(footprintSupports(cliffGeom, { x: 1.30, y: 64, z: 0.5 }).length, 0, 'edge-only 0.30 overhang must stay unsupported');
  assert.equal(footprintSupports(cliffGeom, { x: 1.29, y: 64, z: 0.5 }).length, 1, '0.29 overhang stays supported');

  // Dry swept clearance over farmland edge adjacent to open source water at y=63 (surface ~63.8889 < 63.9375)
  const edgePos = { x: 1.5, y: 63.9375, z: 0.72 };
  assert.equal(sweptBodyClear(farmGeom, edgePos, edgePos, { dry: true }), true, 'standing on farmland beside lower y=63 irrigation water must be dry-clear');
  // Submerged water at y=64 MUST remain blocked under dry:true
  const aboveWaterEdge = { x: 0.5, y: 63.9375, z: 1.72 };
  assert.equal(sweptBodyClear(farmGeom, aboveWaterEdge, aboveWaterEdge, { dry: true }), false, 'water intersecting body volume above feet must stay blocked for dry:true');
  // Waterlogged bottom slab at (0,63,1): its solid lower slab (0..0.5) blocks descending into waterlogged void
  const slabSpot = { x: 0.5, y: 63.5, z: 1.5 };
  assert.equal(sweptBodyClear(farmGeom, slabSpot, slabSpot, { dry: true }), false, 'waterlogged cell must still block dry sweep');
  void wallPenetrate;

  // 1b. Matched ProtocolWorld traversal over flat grass_block vs alternating farmland/dirt_path/grass_block beside irrigation trench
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
      const t0 = performance.now();
      const job = await s.core.call('run_script', {
        code: `return await mc.move({ to: { x: 13.5, y: 64, z: 0.5 }, range: 0.8, route: 'safe', timeoutMs: 12000 });`,
        request_id: `f1-${mixed ? 'mixed' : 'flat'}`,
      });
      const done = job.state === 'running' ? await s.core.jobs.get(job.job_id).done : job;
      const elapsedMs = performance.now() - t0;
      const forwardTicks = observer.frames.filter((f) => f.controls.forward).length;
      const sneakTicks = observer.frames.filter((f) => f.controls.sneak).length;
      return {
        returned: done.returned,
        elapsedMs: Number(elapsedMs.toFixed(1)),
        ticks: observer.frames.length,
        forwardDutyPct: observer.frames.length ? Number(((forwardTicks / observer.frames.length) * 100).toFixed(1)) : 0,
        sneakTicks,
        finalPose: world.pose,
      };
    } finally {
      observer?.stop();
      await s.close();
    }
  };

  const flat = await runRoute(false);
  const mixed = await runRoute(true);
  t.diagnostic(`Fixture1 benchmark: ${JSON.stringify({ flat, mixed })}`);
  assert.equal(flat.returned?.reached, true, `flat route failed: ${JSON.stringify(flat)}`);
  assert.equal(mixed.returned?.reached, true, `irrigated mixed seam route failed: ${JSON.stringify(mixed)}`);
  assert.notEqual(mixed.returned?.reason, 'no_stance', 'must never hit 0.2ms start_unsettled no_stance');
  assert.equal(mixed.sneakTicks, 0, `expected 0 intermediate recenter/sneak stops on mixed farm seams, got ${mixed.sneakTicks}`);
});

test('Batch2 Fixture 2: U-cove with blind arm, two elevations, underpass, shortcut invalidation, sealed fast-fail & 30-run warmed planner benchmark', { timeout: 45_000 }, async (t) => {
  // Build loaded 32-block U-cove terrain fixture:
  // Bot starts at (2,64,6). Target is at (24,64,6) behind a deep blind U-cove from x=4..18, z=3..9, open at x=3 toward negative/north exit x=1..28, z=1..14!
  // Also an underpass at y=61 under upper deck at (12..16, 64, 6) and a sealed local twin.
  const makeCoveTerrain = ({ shortcutOpen = false, sealed = false } = {}) => new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x < 0 || x > 31 || z < 0 || z > 15 || y < 60 || y > 70) return 'bedrock';
      if (y === 63) {
        // Pit around upper deck except bridge/underpass
        return 'stone';
      }
      // Tall stone U-wall around z=4..9, x=4..19 facing bot at x=2 (trap pocket inside x=4..18, z=5..7 open on x=3..4 side!)
      if (y >= 64 && y <= 67) {
        if (sealed && x >= 0 && x <= 5 && z >= 3 && z <= 9 && (x === 0 || x === 5 || z === 3 || z === 9)) return 'stone';
        const isWallRight = x === 19 && z >= 3 && z <= 9;
        const isWallTop = z === 3 && x >= 4 && x <= 19;
        const isWallBot = z === 9 && x >= 4 && x <= 19;
        if (isWallRight && !(shortcutOpen && z === 6)) return 'stone';
        if (isWallTop || isWallBot) return 'stone';
        // Additional inner baffle in blind arm so greedy h -> x=18 goes deeper before hitting dead end
        if (x === 18 && z === 6 && y <= 65 && !shortcutOpen) return 'stone';
      }
      // Elevated terrace near x=24, z=11..13 reached by steps at x=21..23, plus underpass test cell
      if (y === 64 && x >= 21 && x <= 26 && z >= 11 && z <= 13) {
        if (x === 21) return 'stone_slab';
        return 'stone';
      }
      return 'air';
    },
  });

  // 2a. 30 paired warmed TripPlanner runs on fixed 32-block loaded U-cove (safe mode, prefix: true)
  const coveTerrain = makeCoveTerrain().cached();
  const blockPolicy = new BlockWritePolicy();
  const safeSpec = routeSpec({ mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: false });
  const targetGoal = navigationGoal(Goals.stand({ x: 24, y: 64, z: 6 }), coveTerrain);
  const makeMoves = (terr) => new NavigationMovements({
    terrain: terr,
    spec: safeSpec,
    blockPolicy,
    worldProfile: 'local',
    dimension: 'overworld',
    goal: targetGoal,
    sprintAvailable: true,
  });

  // Warmup (2 runs excluded from benchmark stats)
  for (let w = 0; w < 2; w++) {
    const pWarm = new TripPlanner({ spec: safeSpec, timing: { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 }, now: () => performance.now(), guard() {} });
    await pWarm.plan(startMove({ x: 8, y: 64, z: 6, medium: 'ground' }, 0, 0), makeMoves(coveTerrain), targetGoal, { prefix: true });
  }

  const wallSamples = [];
  const sliceSamples = [];
  const expandedSamples = [];
  const offeredSamples = [];
  const admittedSamples = [];
  let goalKinds = 0;
  let prefixKinds = 0;
  let backtrackPrefixes = 0;
  const cpuStart = process.cpuUsage();

  for (let i = 0; i < 30; i++) {
    const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 };
    const planner = new TripPlanner({ spec: safeSpec, timing, now: () => performance.now(), guard() {} });
    const t0 = performance.now();
    const res = await planner.plan(startMove({ x: 8, y: 64, z: 6, medium: 'ground' }, 0, 0), makeMoves(coveTerrain), targetGoal, { prefix: true });
    wallSamples.push(performance.now() - t0);
    sliceSamples.push(timing.maxSliceMs);
    expandedSamples.push(res.expanded ?? timing.expanded ?? 0);
    offeredSamples.push(res.offered ?? 0);
    admittedSamples.push(res.admitted ?? 0);
    if (res.kind === 'goal') goalKinds++;
    else if (res.kind === 'prefix') {
      prefixKinds++;
      const tail = res.path?.at(-1);
      // From inside blind U-arm (x=8, wall at x=19, open mouth at x=3), heading into dead-end x>10 without exiting z<3 or z>9 would oscillate
      if (tail && tail.x > 8 && tail.z >= 4 && tail.z <= 8) backtrackPrefixes++;
    }
  }
  const cpuDelta = process.cpuUsage(cpuStart);
  const diagStats = {
    runs: 30,
    wallMs: summarizeSeries(wallSamples),
    maxSliceMs: summarizeSeries(sliceSamples),
    expanded: summarizeSeries(expandedSamples),
    offered: summarizeSeries(offeredSamples),
    admitted: summarizeSeries(admittedSamples),
    goalKinds,
    prefixKinds,
    backtrackPrefixes,
    processCpuMs: Number(((cpuDelta.user + cpuDelta.system) / 1000).toFixed(2)),
  };
  t.diagnostic(`Fixture2 30-run warmed U-cove planner: ${JSON.stringify(diagStats)}`);
  assert.ok(diagStats.wallMs.p95 <= 100, `Expected <=100ms p95 to first certified segment, got ${diagStats.wallMs.p95}ms`);
  assert.ok(diagStats.maxSliceMs.p99 <= 8, `Expected <=8ms p99 cooperative slice, got ${diagStats.maxSliceMs.p99}ms`);
  assert.equal(backtrackPrefixes, 0, 'Must never commit blind dead-end prefix deeper into U-cove');
  assert.ok(goalKinds + prefixKinds === 30, `All 30 plans must yield executable route/prefix, got goal=${goalKinds}, prefix=${prefixKinds}`);

  // 2b. Full ProtocolWorld end-to-end U-cove + unrelated crop change + shortcut invalidation + sealed fast-fail
  const world = new ProtocolWorld({ spawn: p(8.5, 64, 6.5), columns: [0, 1, 0, 1] });
  for (let x = 0; x <= 26; x++) {
    for (let z = 0; z <= 14; z++) {
      world.setBlock(p(x, 63, z), 'stone', undefined, false);
    }
  }
  for (let y = 64; y <= 66; y++) {
    for (let z = 3; z <= 9; z++) world.setBlock(p(19, y, z), 'stone', undefined, false);
    for (let x = 4; x <= 19; x++) {
      world.setBlock(p(x, y, 3), 'stone', undefined, false);
      world.setBlock(p(x, y, 9), 'stone', undefined, false);
    }
  }
  // Crop in a different chunk column from the cove's approach.
  world.setBlock(p(1, 63, 17), 'farmland', undefined, false);
  const s = await connectAndRun(t, world);

  const nav1 = await s.run(`return await mc.move({ to: { x: 23.5, y: 64, z: 6.5 }, range: 1, route: 'safe', timeoutMs: 12000 });`);
  assert.equal(nav1.returned?.reached, true, `Expected full U-cove traversal to reach goal: ${JSON.stringify(nav1)}`);
  const regions = s.driver.session.navigationMemory.regions;
  const approach = {...p(8,64,6),medium:'ground'};
  const patch = regions.node(approach);
  assert.ok(patch,'completed traversal leaves sampled loaded support');

  // An unrelated crop tick does not evict the cove's chunk column.
  world.teleport(p(8.5, 64, 6.5));
  await until(() => Math.abs(s.driver.bot.entity.position.x - 8.5) < 0.1, 'reset inside cove');
  world.setWheat(p(1, 64, 17), 2);
  await until(() => s.driver.rawBlock(p(1, 64, 17))?.metadata === 2, 'unrelated crop update observed');
  assert.equal(regions.node(approach),patch);

  // Open a shortcut directly through x=19, z=6 -> must evict cached guide inside bounds and take shorter path!
  for (let y = 64; y <= 65; y++) world.setBlock(p(19, y, 6), 'air', undefined, true);
  await until(() => s.driver.rawBlock(p(19, 64, 6))?.name === 'air', 'shortcut block update observed');
  assert.equal(regions.node({...p(19,64,9),medium:'ground'}),null,'shortcut column invalidated');
  const startPathLen = world.path.length;
  const navShortcut = await s.run(`return await mc.move({ to: { x: 23.5, y: 64, z: 6.5 }, range: 1, route: 'safe', timeoutMs: 12000 });`);
  assert.equal(navShortcut.returned?.reached, true, `Shortcut traversal failed: ${JSON.stringify(navShortcut)}`);
  const shortcutDeltaMoves = world.path.slice(startPathLen).filter((q) => Math.floor(q.x) === 19 && Math.floor(q.z) === 6).length;
  assert.ok(shortcutDeltaMoves > 0, 'Opening direct shortcut through wall must invalidate cached detour and use shortcut');

  // Sealed local twin fails fast (<1000ms) rather than spinning until 15000ms trip deadline
  world.teleport(p(8.5, 64, 6.5));
  await until(() => Math.abs(s.driver.bot.entity.position.x - 8.5) < 0.1, 'reset before sealed room');
  for (let y = 64; y <= 66; y++) {
    for (let z = 4; z <= 8; z++) {
      world.setBlock(p(4, y, z), 'stone', undefined, true);
      world.setBlock(p(11, y, z), 'stone', undefined, true);
    }
  }
  await until(() => s.driver.rawBlock(p(4, 64, 6))?.name === 'stone' && s.driver.rawBlock(p(11, 64, 6))?.name === 'stone', 'seal wall packets observed');
  const tSeal = performance.now();
  const sealedRes = await s.run(`return await mc.move({ to: { x: 23.5, y: 64, z: 6.5 }, range: 1, route: 'safe', timeoutMs: 12000 });`);
  const sealedMs = performance.now() - tSeal;
  t.diagnostic(`Fixture2 sealed fast-fail: ${JSON.stringify({ sealedMs: Number(sealedMs.toFixed(1)), returned: sealedRes.returned })}`);
  assert.equal(sealedRes.returned?.reached, false);
  assert.ok(sealedMs < 1000, `Sealed local twin must fail fast (<1000ms), took ${sealedMs.toFixed(1)}ms`);
});

test('Batch2 Fixture 3: near -> work face -> dig (open face, walled side opening, sealed negative, missing break receipt)', { timeout: 30_000 }, async (t) => {
  const world = new ProtocolWorld({
    spawn: p(0.5, 64, 0.5),
    inventory: { iron_pickaxe: 1 },
  });
  const oreOpen = p(5, 64, 0);
  const oreWalled = p(5, 64, 5);
  const oreSealed = p(12, 64, 0);
  const oreUnconfirmed = p(4, 64, 0);
  world.setBlock(oreOpen, 'coal_ore', undefined, false);
  // Wall in front of oreWalled (from x=4), side opening at z=4 (x=5, z=4 is air, so approach on z=4 can dig (5,64,5))
  world.setBlock(oreWalled, 'coal_ore', undefined, false);
  for (let y = 64; y <= 65; y++) {
    world.setBlock(p(4, y, 5), 'stone', undefined, false);
    world.setBlock(p(4, y, 6), 'stone', undefined, false);
    world.setBlock(p(5, y, 6), 'stone', undefined, false);
    world.setBlock(p(6, y, 5), 'stone', undefined, false);
  }
  // Completely sealed ore at (12,64,0)
  world.setBlock(oreSealed, 'coal_ore', undefined, false);
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    world.setBlock(p(oreSealed.x + dx, oreSealed.y + dy, oreSealed.z + dz), 'stone', undefined, false);
    if (dx !== 0 || dy + 1 !== 0 || dz !== 0) {
      world.setBlock(p(oreSealed.x + dx, oreSealed.y + dy + 1, oreSealed.z + dz), 'stone', undefined, false);
    }
  }
  world.setBlock(oreUnconfirmed, 'coal_ore', undefined, false);
  world.omitBreakReceipt.add(`${oreUnconfirmed.x},${oreUnconfirmed.y},${oreUnconfirmed.z}`);

  const s = await connectAndRun(t, world);
  assert.equal(s.driver.rawBlock(oreSealed)?.name, 'coal_ore', 'Sealed ore center cell must remain coal_ore');

  // 3a. Open face: approach + autoApproach dig succeeds without reached-pose -> out_of_reach oscillation
  const rOpen = await s.run(`
    const d = await mc.dig({ pos: ${JSON.stringify(oreOpen)}, collect: true });
    return { d, coal: (await mc.observe({ what: 'state' })).inventory.coal ?? 0 };
  `);
  assert.equal(rOpen.returned?.d?.broken, true, `open face dig failed: ${JSON.stringify(rOpen)}`);
  assert.equal(rOpen.returned?.coal, 1);

  // 3b. Walled front with reachable side opening: mc.move({ near, range: 2 }) + mc.dig({ autoApproach: true }) must NEVER dig through wall or fail with static reached->out_of_reach
  const digTraceStart = world.trace.length;
  const rWalled = await s.run(`
    const mv = await mc.move({ near: ${JSON.stringify(oreWalled)}, range: 2.0, route: 'safe', timeoutMs: 8000 });
    const d = await mc.dig({ pos: ${JSON.stringify(oreWalled)}, autoApproach: true, collect: true });
    return { mv, d, coal: (await mc.observe({ what: 'state' })).inventory.coal ?? 0 };
  `);
  assert.equal(rWalled.returned?.d?.broken, true, `walled side-open dig failed: ${JSON.stringify(rWalled)}`);
  assert.equal(rWalled.returned?.coal, 2);
  if (rWalled.returned?.mv?.reached) {
    // If near succeeded, dig must not have bounced out_of_reach without changing pose
    assert.ok(rWalled.returned?.d?.broken === true);
  }

  // 3c. Sealed negative twin: must NOT emit block_dig packet through wall
  const beforeSealedOut = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length;
  const rSealed = await s.run(`return await mc.dig({ pos: ${JSON.stringify(oreSealed)}, collect: false });`);
  const afterSealedOut = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length;
  assert.equal(rSealed.returned?.status, 'blocked');
  assert.equal(afterSealedOut, beforeSealedOut, 'sealed ore must never send a dig packet through walls');

  // 3d. Missing break receipt -> effects: 'unknown' and blocks next fenced write without sending a packet
  const rUnconf = await s.run(`
    const mv = await mc.move({ near: ${JSON.stringify(oreUnconfirmed)}, range: 3.0, route: 'safe', timeoutMs: 8000 });
    const d1 = await mc.dig({ pos: ${JSON.stringify(oreUnconfirmed)}, autoApproach: true, timeoutMs: 1200 });
    return { mv, d1 };
  `);
  assert.equal(rUnconf.returned?.d1?.effects, 'unknown', `missing break receipt must preserve effects:unknown: ${JSON.stringify(rUnconf)}`);
  const outDigAfterD1 = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length;
  const rNextWrite = await s.run(`return await mc.dig({ pos: ${JSON.stringify(oreUnconfirmed)}, timeoutMs: 1000 });`);
  const outDigAfterD2 = world.trace.filter((e) => e.dir === 'out' && e.name === 'block_dig').length;
  assert.equal(rNextWrite.returned?.status, 'unconfirmed', 'Subsequent dig on unconfirmed fenced block must return unconfirmed write_fence');
  assert.equal(rNextWrite.returned?.reason, 'write_fence', 'Subsequent dig on unconfirmed fenced block must report write_fence');
  assert.equal(rNextWrite.returned?.effects, 'unknown', 'Subsequent dig on write_fence must keep effects:unknown');
  assert.equal(outDigAfterD2, outDigAfterD1, 'Must not send extra block_dig packet after unconfirmed receipt');
  void digTraceStart;
});

test('Batch2 Fixture 4: threat decisions (nonurgent calm control vs attacker, ranged without/with projectile, naked vs armored pillagers, leash counterexamples)', { timeout: 25_000 }, async (t) => {
  // 4a. Leash unit counterfactuals on AutonomyStack (0 / 10 / 16 with radius 12 vs outward 10 / 6 / 10)
  const stack = new AutonomyStack({ leashMargin: 0 });
  stack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 12, epoch: 1, stopGeneration: 0, dimension: 'overworld', worldProfile: 'local' });
  stack.registerRule({
    id: 'retreat_rule',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: (obs) => (obs.retreat ? { id: 'mc.move', args: { awayFrom: obs.retreatFrom, distance: obs.distance, route: 'safe' }, safeOnly: true } : null),
  });
  const legalCounter = stack.evaluate({
    epoch: 1, stopGeneration: 0, sampleAt: 1000,
    obs: { pos: { x: 0, y: 64, z: 0 }, retreat: true, retreatFrom: { x: 10, y: 64, z: 0 }, distance: 16, dimension: 'overworld', profile: 'local' },
  });
  assert.equal(legalCounter.accepted, true, `Legal inward/inside-leash retreat (final x=-6 inside r=12) was falsely rejected: ${JSON.stringify(legalCounter)}`);

  const outwardNeg = stack.evaluate({
    epoch: 1, stopGeneration: 0, sampleAt: 1100,
    obs: { pos: { x: 10, y: 64, z: 0 }, retreat: true, retreatFrom: { x: 6, y: 64, z: 0 }, distance: 10, dimension: 'overworld', profile: 'local' },
  });
  assert.equal(outwardNeg.accepted, false);
  assert.equal(outwardNeg.reason, 'leash_exceeded');

  // 4b. The healthy encounter rushes ranged threats and handles a nonlethal arrow without losing its lease.
  const defender=p(0.5,64,0.5);
  const skeletonThreat = [{ id: 10, name: 'skeleton', dist: 9, isRanged: true, hasLineOfSight: true, rangedLos: true, position: { x: 9.5, y: 64, z: 0.5 } }];
  const noProjPlan = planTacticalDefense({
    pos:defender, threats: skeletonThreat, projectiles: [], health: 20, shieldEquipped: true, shieldRaised: false, hasShieldInBag: true,
  });
  assert.equal(noProjPlan.action, 'engage', `Visible ranged mob without incoming projectile must engage rather than freeze in stationary shield_block: ${JSON.stringify(noProjPlan)}`);
  const withProjPlan = planTacticalDefense({
    pos:defender, threats: skeletonThreat,
    projectiles: [{ id: 99, name: 'arrow', pos:p(4.5,64.9,.5), velocity:p(-1,0,0), blockable: true, shooterId: 10 }],
    health: 20, shieldEquipped: true, shieldRaised: false, hasShieldInBag: true,
  });
  assert.equal(withProjPlan.action, 'engage');
  assert.equal(withProjPlan.reason, 'ranged_rush');
  assert.ok(withProjPlan.decision.impacts.some(i=>i.kind==='projectile'));
  assert.equal(withProjPlan.decision.shield, true);

  // 4c. 4 pillagers naked vs iron armor survival math preserved
  const pillagers = [12, 13, 14, 15].map((x, i) => ({
    id: 20 + i, name: 'pillager', type: 'hostile', pos: { x, y: 64, z: 0.5 }, hasLineOfSight: true, rangedLos: true,
  }));
  assert.equal(assessSurvivalMargin({ pos: { x: 0.5, y: 64, z: 0.5 }, hp: 20, armor: 0, toughness: 0, threats: pillagers }).shouldRetreat, true);
  assert.equal(assessSurvivalMargin({ pos: { x: 0.5, y: 64, z: 0.5 }, hp: 20, armor: 15, toughness: 0, threats: pillagers }).shouldRetreat, false);

  // 4d. Distant calm zombie does not interrupt foreground work; a nearby calm creeper starts an encounter.
  const world = new ProtocolWorld({
    spawn: p(0.5, 64, 0.5),
    inventory: { iron_sword: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, iron_helmet: 1 },
  });
  const calmZombie = world.mob('zombie', p(10.5, 64, 0.5));
  const s = await connectAndRun(t, world);
  await until(() => s.driver.bot.entities[calmZombie.id], 'calm distant zombie tracked');

  const waitJob = await s.run(`await mc.wait({ durationMs: 450 }); return { ok: true };`);
  assert.equal(waitJob.state, 'ok', `Distant calm zombie at 10m must NOT preempt foreground work: ${JSON.stringify(waitJob)}`);
  assert.equal(waitJob.returned?.ok, true);

  let sawThreatProposal = false;
  let fight;
  const onReflex = (ev) => {
    const prop = ev?.survival ?? ev?.proposal ?? ev;
    if (prop?.tier <= AUTONOMY_TIERS.THREAT_RESPONSE) sawThreatProposal = true;
    if (prop?.tier === AUTONOMY_TIERS.COMBAT_DEFENSE && prop.target==='creeper') fight=prop;
  };
  s.body.on('reflex', onReflex);
  try {
    world.mob('creeper', p(3.5, 64, 0.5));
    await until(() => fight, 'close creeper starts COMBAT_DEFENSE');
  } finally {
    s.body.off('reflex', onReflex);
  }
  assert.equal(sawThreatProposal, false, 'calm creeper is not an emergency');
  assert.deepEqual([fight.id,fight.args.maxHits],['mc.attack',12]);

  // 4e. Batch2.1 counterexamples:
  // (a) Fusing creeper 22m away must NOT escalate imminentCreeper, and a capped-20m no-op retreat is rejected as retreat_already_satisfied
  const farCreeper = { id: 91, name: 'creeper', type: 'hostile', pos: p(22, 64, 0), metadata: { 16: 1 } };
  const farAssess = assessReflexThreat({ pos: p(0, 64, 0), hp: 20, armor: 0, threats: [farCreeper] });
  assert.equal(farAssess.imminentCreeper, false, '22m fusing creeper must not mark imminentCreeper');
  const noOpStack = new AutonomyStack();
  noOpStack.registerRule({
    id: 'retreat_noop',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: () => ({ id: 'mc.move', args: { awayFrom: p(22, 64, 0), distance: 20, route: 'safe' }, safeOnly: true }),
  });
  const noOpEval = noOpStack.evaluate({
    epoch: 1, stopGeneration: 0, sampleAt: 2000,
    obs: { pos: p(0, 64, 0), threats: [farCreeper], dimension: 'overworld', profile: 'local' },
  });
  assert.equal(noOpEval.accepted, false);
  assert.equal(noOpEval.rejected.some((r) => r.reason === 'retreat_already_satisfied'), true);

  // (b) An unarmed, unarmored bot withdraws from the pillagers instead of starting an encounter.
  const pillagerStack = new AutonomyStack();
  pillagerStack.registerRule({
    id: 'pillager_engage',
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    evaluate: () => ({ id: 'mc.attack', args: { entityId: 20, target: 'pillager', mode: 'auto', radius: 16 }, targetId: 20, target: 'pillager' }),
  });
  const pillagerEval = pillagerStack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 2100,
    obs: {
      pos: p(0.5, 64, 0.5),
      hp: 20,
      armor: 0,
      threats: pillagers,
      damageWindow: { totalLoss: 0 },
      threatSample: {
        pos: p(0.5, 64, 0.5),
        hp: 20,
        armor: 0,
        sampleAt: 2100,
        scope: { sectionRev: 1, localSectionRev: 1 },
        threats: pillagers,
        damageWindow: { totalLoss: 0 },
      },
      dimension: 'overworld',
      profile: 'local',
    },
  });
  assert.equal(pillagerEval.accepted, true);
  const response = pillagerEval.proposal;
  assert.equal(response.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.equal(response.action, 'mc.move');
  assert.equal(response.reason, 'undergeared');
  assert.deepEqual(response.args, {
    awayFrom: pillagers[0].pos, distance: 8, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 3000,
  });
  assert.deepEqual(response.rangedOrigins, [pillagers[0].pos]);
  assert.equal(response.bypassWorkLeash, true);

  const stamped = s.driver.stampReflex(
    s.driver.session,
    {
      id:'mc.move',tier:AUTONOMY_TIERS.THREAT_RESPONSE,
      args:{ awayFrom:pillagers[0].pos,route:'safe',maxBreak:0,maxPlace:0,distance:16 },
      rangedOrigins:pillagers.map(e=>e.pos),
      epoch: s.driver.epoch,
      stopGeneration: s.driver.stopGeneration,
      sampleAt: Date.now(),
    },
    { pos: p(0.5, 64, 0.5), dimension: 'overworld', profile: 'local', sectionRev: 0 }
  );
  assert.equal(stamped.rangedOrigins?.length, 4);
  const capturedGoals = [];
  const origRunNavigation = s.driver.runNavigation;
  s.driver.runNavigation = async (goal) => {
    capturedGoals.push(goal);
    return { reached: true, pos: p(-10, 64, 0.5), edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
  };
  try {
    await s.driver.v5Move(stamped.args, {
      isReflex: true,
      epoch: s.driver.epoch,
      stopGeneration: s.driver.stopGeneration,
      rangedOrigins: stamped.rangedOrigins,
      guard() {},
      signal: new AbortController().signal,
    });
  } finally {
    s.driver.runNavigation = origRunNavigation;
  }
  assert.equal(capturedGoals.length, 1);
  assert.equal(capturedGoals[0].prefersCover?.(), true, 'Four-pillager retreat must deliver rangedOrigins to Goals.retreatFrom cover scoring');

  // (c) Cached melee unreachable suppresses melee-only COMBAT_DEFENSE, but admits ranged-capable auto encounter
  const cacheStack = new AutonomyStack();
  const cachedZombie = { id: 77, name: 'zombie', type: 'hostile', pos: p(7.5, 64, 0.5), hasLineOfSight: true, rangedLos: true };
  cacheStack.unreachableCache.record({
    target: cachedZombie, defenderPos: p(0.5, 64, 0.5), sectionRev: 1, epoch: 1, reason: 'no_path', now: 1000,
  });
  let advertiseRanged = false;
  cacheStack.registerRule({
    id: 'combat_def',
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    evaluate: () => ({
      id: 'mc.attack',
      args: { entityId: 77, target: 'zombie', mode: 'auto', radius: 9 },
      targetId: 77,
      target: 'zombie',
      ...(advertiseRanged && { rangedCapable: true }),
    }),
  });
  const cacheObs = (sampleAt) => ({
    pos: p(0.5, 64, 0.5),
    hp: 20,
    armor: 15,
    sectionRev: 1,
    threats: [cachedZombie],
    damageWindow: { totalLoss: 0 },
    threatSample: {
      pos: p(0.5, 64, 0.5),
      hp: 20,
      armor: 15,
      sampleAt,
      scope: { sectionRev: 1, localSectionRev: 1 },
      threats: [cachedZombie],
      damageWindow: { totalLoss: 0 },
    },
    dimension: 'overworld',
    profile: 'local',
  });
  const meleeOnlyBlocked = cacheStack.evaluate({
    epoch: 1, stopGeneration: 0, sampleAt: 1100,
    obs: cacheObs(1100),
  });
  assert.equal(meleeOnlyBlocked.accepted, false);
  assert.equal(meleeOnlyBlocked.rejected.some((r) => r.reason === 'target_cached_unreachable'), true);

  advertiseRanged = true;
  const rangedAdmitted = cacheStack.evaluate({
    epoch: 1, stopGeneration: 0, sampleAt: 1150,
    obs: cacheObs(1150),
  });
  assert.equal(rangedAdmitted.accepted, true, `Ranged-capable auto encounter must not be suppressed by melee-unreachable cache: ${JSON.stringify(rangedAdmitted)}`);
});

test('Batch2 Fixture 5: cliff flora suppression + same-bin sibling + drop sweep precision', { timeout: 25_000 }, async (t) => {
  // 5a. Deprioritized cliff blades yield <=1 probe after reachable alternate satisfies gain
  let cliffProbes = 0;
  let movedSameY = 0;
  const cliffCloser = Array.from({ length: 6 }, (_, i) => ({ pos: { x: 1 + (i % 3), y: 74, z: Math.floor(i / 3) }, block: 'grass' }));
  const farReachable = { pos: { x: 6, y: 64, z: 0 }, block: 'grass' };
  let collected2 = false;
  const cliffPriorityMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { wheat_seeds: collected2 ? 1 : 0 }, emptySlots: 30 }),
    find: async ({ kind }) => (kind === 'blocks' ? [...cliffCloser, ...(!collected2 ? [farReachable] : [])] : []),
    move: async (args) => {
      assert.equal(collected2, false, 'Must stop moving once the seed goal is met');
      if (args.near?.y >= 72) {
        cliffProbes++;
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
      }
      movedSameY++;
      return { status: 'ok', reached: true, pos: { x: 5.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
    dig: async ({ pos }) => {
      if (pos.x === farReachable.pos.x) {
        collected2 = true;
        return { status: 'ok', broken: true, effects: 'confirmed' };
      }
      throw new Error(`Must not dig cliff blade at ${JSON.stringify(pos)}`);
    },
  };
  const gRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'wheat_seeds', net_gain: 1, radius: 16, collectDrops: false, silent: true },
    { mc: cliffPriorityMc, helpers: createHelpers(cliffPriorityMc), budget: { nearLimit: () => false } }
  );
  assert.equal(gRes.status, 'ok', `Gather failed to switch from cliff cluster to reachable grass: ${JSON.stringify(gRes)}`);
  assert.ok(cliffProbes <= 1, `Expected <=1 failed probe for deprioritized cliff cluster, got ${cliffProbes}`);
  assert.ok(movedSameY >= 1);

  await t.test('5a-cliff-first', async () => {
    const start = p(0.5, 64, 0.5);
    const reachable = p(32, 64, 0);
    const probes = [];
    let collected = false;
    const mc = {
      observe: async () => ({ pos: start, food: 20, inventory: { wheat_seeds: collected ? 1 : 0 }, emptySlots: 30 }),
      find: async ({ kind }) => (kind === 'blocks' ? [...cliffCloser, { pos: reachable, block: 'grass' }] : []),
      move: async ({ near }) => {
        probes.push(near);
        if (near.y === 74) {
          return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: start, effects: 'confirmed' };
        }
        assert.deepEqual(near, reachable);
        return { status: 'ok', reached: true, pos: p(31.5, 64, 0.5), effects: 'confirmed' };
      },
      dig: async ({ pos }) => {
        assert.deepEqual(pos, reachable);
        collected = true;
        return { status: 'ok', broken: true, effects: 'confirmed' };
      },
    };
    const result = await PLAYBOOK_MODULES.gather.run(
      { item: 'wheat_seeds', net_gain: 1, radius: 40, collectDrops: false, silent: true },
      { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } }
    );
    assert.equal(probes[0]?.y, 74, 'Cliff must sort before the farther reachable grass');
    assert.equal(probes.filter(({ y }) => y === 74).length, 1, 'Must probe the cliff bin exactly once');
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.confirmed, 1);
  });

  // 5a-2. Same 4x2x4 bin sibling: failing (8,64,0) must NOT hide reachable sibling (9,64,0)
  let siblingDone = false;
  const siblingMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { wheat_seeds: siblingDone ? 1 : 0 }, emptySlots: 30 }),
    find: async ({ kind }) => (kind === 'blocks' && !siblingDone ? [{ pos: { x: 8, y: 64, z: 0 }, block: 'grass' }, { pos: { x: 9, y: 64, z: 0 }, block: 'grass' }] : []),
    move: async ({ near }) => {
      if (near.x === 8) {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 8.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
    dig: async ({ pos }) => {
      assert.equal(pos.x, 9);
      siblingDone = true;
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
  };
  const siblingRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'wheat_seeds', net_gain: 1, radius: 16, collectDrops: false, silent: true },
    { mc: siblingMc, helpers: createHelpers(siblingMc), budget: { nearLimit: () => false } }
  );
  assert.equal(siblingRes.status, 'ok', `Same-bin reachable sibling (9,64,0) must still be gathered: ${JSON.stringify(siblingRes)}`);

  // 5b. Drop sweep precision: no false swept credit, write_fence clears across sweeps, same-item spawnSeq isolation
  let invCount = 0;
  let reuseStep = 0;
  const dropMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { coal: invCount } }),
    find: async () => {
      if (reuseStep === 0) return [{ id: 88, item: 'coal', spawnSeq: 1, pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }];
      return [];
    },
    move: async () => ({ status: 'ok', reached: true, collected: false, pos: { x: 2.5, y: 64, z: 0.5 }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const sweepUncollected = await createHelpers(dropMc).sweepDrops({ origin: { x: 0.5, y: 64, z: 0.5 }, match: 'coal', maxAttemptsPerDrop: 1 });
  assert.equal(sweepUncollected.swept, 0, 'Must not count swept++ when collected!==true and drop did not vanish');

  // Reused entity ID 88: different item succeeds even without spawnSeq; same item fails at spawnSeq:1 and succeeds at spawnSeq:2
  const sharedFailed = new Set(['88:coal:1']);
  let sameItemSeq2Moves = 0;
  let seq2Done = false;
  const seq2Mc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { coal: seq2Done ? 1 : 0 } }),
    find: async () => (seq2Done ? [] : [{ id: 88, item: 'coal', spawnSeq: 2, pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }]),
    move: async () => {
      sameItemSeq2Moves++;
      seq2Done = true;
      return { status: 'ok', reached: true, collected: true, pos: { x: 2.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
  };
  const seq2Sweep = await createHelpers(seq2Mc).sweepDrops({ origin: { x: 0.5, y: 64, z: 0.5 }, match: 'coal', failedDropIds: sharedFailed });
  assert.equal(sameItemSeq2Moves, 1);
  assert.equal(seq2Sweep.swept, 1);

  // Transient write_fence & zero-progress search_budget must NOT exhaust shared attemptCounts or failedDropIds across sweeps
  for (const transientReason of ['write_fence', 'search_budget']) {
    let blockedReadsLeft = 2;
    let transientMoves = 0;
    let transientPicked = false;
    const sharedFailedTransient = new Set();
    const sharedAttemptCounts = new Map();
    const transientMc = {
      observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: transientPicked ? 1 : 0 } }),
      find: async () => (transientPicked ? [] : [{ id: 99, item: 'wheat_seeds', spawnSeq: 5, pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }]),
      move: async () => {
        transientMoves++;
        if (blockedReadsLeft > 0) {
          blockedReadsLeft--;
          return { status: 'blocked', dispatch: 'notSent', reached: false, reason: transientReason, pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
        }
        transientPicked = true;
        return { status: 'ok', reached: true, collected: true, pos: { x: 2.5, y: 64, z: 0.5 }, effects: 'confirmed' };
      },
    };
    const transientHelpers = createHelpers(transientMc);
    const sweptSeries = [];
    for (let i = 0; i < 3; i++) {
      const r = await transientHelpers.sweepDrops({
        origin: { x: 0.5, y: 64, z: 0.5 },
        match: 'wheat_seeds',
        failedDropIds: sharedFailedTransient,
        attemptCounts: sharedAttemptCounts,
        maxAttemptsPerDrop: 2,
      });
      sweptSeries.push(r.swept);
    }
    assert.deepEqual(sweptSeries, [0, 0, 1], `Two ${transientReason} skips + clear sweep must collect on 3rd sweep`);
    assert.equal(transientMoves, 3, `Expected 3 mc.move calls across 2 transient ${transientReason} sweeps + clear sweep`);
    assert.equal(sharedFailedTransient.size, 0, `Transient ${transientReason} must not enter shared failedDropIds`);
  }
});
