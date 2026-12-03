import test from 'node:test';
import assert from 'node:assert/strict';

import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { MiningCache, checkAdjacentDigSafety } from '../../dist/body/navigation/mining-cache.js';
import { admitDigFast, breakable } from '../../dist/body/navigation/dig-admission.js';
import { evaluateSafeDownwardDig, collectBridgeClearanceCells } from '../../dist/body/navigation/edit-macros.js';
import { MOVE_TIMEOUT_CONFIRM_GRACE_MS, resolvePendingWriteGraceMs, isCleanPillarTakeoffWindow } from '../../dist/body/navigation/step-actions.js';
import { GlobalOscillationWatchdog } from '../../dist/body/navigation/stuck-watchdog.js';
import { BARITONE_COEFFICIENTS, TripPlanner } from '../../dist/body/navigation/planner.js';
import { AStar } from '../../dist/body/navigation/search.js';
import { routeDominates, stanceBucket } from '../../dist/body/navigation/stance-graph.js';
import { Goals, navigationGoal, preScreenWorkStances } from '../../dist/body/navigation/goals.js';
import { NavigationMovements, routeSpec, startMove } from '../../dist/body/navigation/movements.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { run as runTravel } from '../../dist/runner/playbooks/travel.js';

const timing = () => ({ cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 });

test('B4-1 | MiningCache caches per state+toolBucket with bounded eviction and checkAdjacentDigSafety rejects hazards in O(1)', () => {
  const cache = new MiningCache({ maxEntries: 64 });
  let calls = 0;
  const v1 = cache.getOrCompute('stone#1', 'pick:1', () => ({ price: ++calls * 250 }));
  const v2 = cache.getOrCompute('stone#1', 'pick:1', () => ({ price: ++calls * 250 }));
  assert.equal(v1, v2);
  assert.equal(calls, 1);
  assert.equal(cache.hits, 1);
  assert.equal(cache.misses, 1);

  for (let i = 0; i < 80; i++) {
    cache.getOrCompute(`blk#${i}`, 'hand', () => ({ price: i }));
  }
  assert.ok(cache.size <= 64);

  const lavaTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x === 0 && y === 64 && z === 0) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'lava';
      return 'air';
    },
  }).cached();
  assert.deepEqual(checkAdjacentDigSafety(lavaTerrain, { x: 0, y: 64, z: 0 }), { ok: false, reason: 'lava_hazard' });

  const gravelTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x === 0 && y === 64 && z === 0) return 'stone';
      if (x === 0 && y === 65 && z === 0) return 'gravel';
      return 'air';
    },
  }).cached();
  assert.deepEqual(checkAdjacentDigSafety(gravelTerrain, { x: 0, y: 64, z: 0 }), { ok: false, reason: 'falling_hazard' });

  const waterTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x === 0 && y === 64 && z === 0) return 'stone';
      if (x === 0 && y === 65 && z === 0) return 'water';
      return 'air';
    },
  }).cached();
  assert.equal(checkAdjacentDigSafety(waterTerrain, { x: 0, y: 64, z: 0 }, { allowWater: false }).ok, false);
  assert.equal(checkAdjacentDigSafety(waterTerrain, { x: 0, y: 64, z: 0 }, { allowWater: true }).ok, true);
  assert.equal(admitDigFast(lavaTerrain, { feet: { x: -1, y: 64, z: 0 } }, { x: 0, y: 64, z: 0 }).ok, false);
  assert.equal(breakable(lavaTerrain.at({ x: 0, y: 64, z: 0 })), true);
});

test('B4-2 | evaluateSafeDownwardDig accepts safe solid landing and rejects lava or deep void', () => {
  const safeTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 61) return 'stone';
      if (y === 63) return 'dirt';
      return 'air';
    },
  }).cached();
  const safeRes = evaluateSafeDownwardDig(safeTerrain, { x: 0, y: 64, z: 0 }, { maxDropDown: 3 });
  assert.equal(safeRes.ok, true);
  assert.deepEqual(safeRes.targetPos, { x: 0, y: 63, z: 0 });
  assert.equal(safeRes.landing.y, 62);

  const lavaBelowTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y === 63) return 'dirt';
      if (x === 0 && y === 61 && z === 0) return 'lava';
      if (y <= 60) return 'stone';
      return 'air';
    },
  }).cached();
  const lavaRes = evaluateSafeDownwardDig(lavaBelowTerrain, { x: 0, y: 64, z: 0 }, { maxDropDown: 3 });
  assert.equal(lavaRes.ok, false);
  assert.equal(lavaRes.reason, 'lava_hazard');

  const deepDropTerrain = new TerrainView({
    rawBlock: ({ y }) => (y === 63 ? 'dirt' : y <= 50 ? 'stone' : 'air'),
  }).cached();
  const dropRes = evaluateSafeDownwardDig(deepDropTerrain, { x: 0, y: 64, z: 0 }, { maxDropDown: 3 });
  assert.equal(dropRes.ok, false);
  assert.equal(dropRes.reason, 'drop_hazard');
});

test('B4-3 | collectBridgeClearanceCells detects replaceable cover without touching solid stone', () => {
  const t = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'grass';
      if (x === 1 && y === 65 && z === 0) return 'stone';
      return 'air';
    },
  }).cached();
  const clears = collectBridgeClearanceCells(t, { x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 });
  assert.equal(clears.length, 1);
  assert.deepEqual(clears[0], { x: 1, y: 64, z: 0 });
});

test('B4-4 | GlobalOscillationWatchdog breaks ping-pong and 3-cycle loops but resets on progress or edit', () => {
  const wd = new GlobalOscillationWatchdog({ maxStagnantRounds: 4 });
  const a = { x: 0, y: 64, z: 0, medium: 'ground' };
  const b = { x: 1, y: 64, z: 0, medium: 'ground' };

  assert.equal(wd.record(a, 10, 0).oscillating, false);
  assert.equal(wd.record(b, 10.5, 0).oscillating, false);
  assert.equal(wd.record(a, 10, 0).oscillating, false);
  const loop = wd.record(b, 10.5, 0);
  assert.equal(loop.oscillating, true);
  assert.equal(loop.reason, 'ping_pong');

  wd.reset();
  assert.equal(wd.record(a, 10, 0).oscillating, false);
  assert.equal(wd.record(b, 10.5, 0).oscillating, false);
  // Confirmed edit resets stagnation
  assert.equal(wd.record(a, 10, 1).oscillating, false);
  assert.equal(wd.record(b, 10.5, 1).oscillating, false);
  // Real heuristic improvement resets stagnation
  assert.equal(wd.record({ x: 2, y: 64, z: 0, medium: 'ground' }, 8.5, 1).oscillating, false);
});

test('B4-5 | TripPlanner Baritone multi-coefficient bestSoFar emits safePlacePrefix on timeout and enforces strict net progress', async () => {
  assert.deepEqual([...BARITONE_COEFFICIENTS], [1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 10.0]);
  let ms = 0;
  const clock = () => ms;
  const spec = routeSpec({ mode: 'wilderness', firstSegmentMs: 5, searchTimeoutMs: 20 });
  const planner = new TripPlanner({ spec, timing: timing(), now: clock, guard() {} });
  planner.clock = clock;
  const goal = navigationGoal(Goals.within({ x: 20.5, y: 64, z: 0.5 }, 0.5), {});
  const start = { x: 0, y: 64, z: 0, medium: 'ground', hash: '0', toBreak: [], toPlace: [], toUse: [] };
  const moves = {
    brakingSafe: () => true,
    landingSafe: () => true,
    *neighbors(from) {
      if (from.x >= 4) ms += 25;
      if (from.x >= 10) return;
      const x = from.x + 1;
      yield {
        from, x, y: 64, z: 0, hash: String(x), cost: 200, medium: 'ground', motion: 'walk',
        bridge: true, primitive: 'BridgeAcross',
        toBreak: [], toPlace: [{ x, y: 63, z: 0 }], toUse: [],
      };
    },
  };
  const plan = await planner.plan(start, moves, goal, { prefix: true });
  assert.equal(plan.kind, 'prefix');
  assert.equal(plan.safePlacePrefix, true);
  assert.equal(plan.progressWitness?.kind, 'witnessed_place');
  assert.ok(plan.path.length >= 1);
  assert.ok(plan.path.at(-1).x > start.x);
});

test('B4-6 | preScreenWorkStances deduplicates dry work stances and skips water cells', () => {
  const t = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 0 && y === 64 && z === 0) return 'iron_ore';
      if (x === 1 && y === 64 && z === 0) return 'iron_ore';
      if (x === -1 && y === 64 && z === 0) return 'water';
      return 'air';
    },
  }).cached();
  const stances = preScreenWorkStances([{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }], 'dig', t, { reach: 3 });
  assert.ok(stances.size > 0);
  assert.equal(stances.has('-1,64,0'), false);
  assert.equal(stances.has('0,64,1'), true);
});

test('B4-7 | resolvePendingWriteGraceMs grants 400ms grace and isCleanPillarTakeoffWindow checks clearance', () => {
  assert.equal(MOVE_TIMEOUT_CONFIRM_GRACE_MS, 400);
  assert.equal(resolvePendingWriteGraceMs({ pendingWrite: null, ctx: { deadlineMs: 1000 } }, 1000), 0);
  assert.equal(resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig' }, ctx: { deadlineMs: 1000 } }, 1000), 400);
  assert.equal(resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig' }, ctx: { deadlineMs: 1000 } }, 1250), 150);
  assert.equal(resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig' }, ctx: { deadlineMs: 1000 } }, 1450), 0);

  assert.equal(isCleanPillarTakeoffWindow({ y: 65.05 }, 64, 0), true);
  assert.equal(isCleanPillarTakeoffWindow({ y: 64.96 }, 64, 0.2), true);
  assert.equal(isCleanPillarTakeoffWindow({ y: 64.96 }, 64, -0.1), false);
});

test('B4-8 | AStar default maxBucket=4 retains up to 4 nondominated edit states while miningCache accelerates digPrice', () => {
  const start = { x: 0, y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 4, remainingDoors: 2 };
  const astar = new AStar({ start, key: stanceBucket, dominates: routeDominates, *neighbors() {} });
  assert.equal(astar.maxBucket, 4);
  const bKey = stanceBucket({ x: 2, y: 64, z: 0, medium: 'ground' });
  const variants = [
    [10, '1,64,0:air;'],
    [12, '1,65,0:air;'],
    [14, '2,64,1:air;'],
    [16, '2,65,1:air;'],
  ];
  for (const [g, sig] of variants) {
    astar.offer({ x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 3, remainingBlocks: 4, remainingDoors: 2, localEditSig: sig }, g, null);
  }
  assert.equal(astar.buckets.get(bKey).size, 4);

  const t = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : y === 64 ? 'dirt' : 'air') }).cached();
  const mv = new NavigationMovements({
    terrain: t,
    spec: routeSpec({ mode: 'wilderness' }),
    blockPolicy: new BlockWritePolicy(),
    worldProfile: 'local',
    dimension: 'overworld',
    goal: navigationGoal(Goals.stand({ x: 5, y: 64, z: 0 }), t),
    hasTool: () => true,
  });
  const s0 = startMove({ x: 0, y: 64, z: 0 }, 4, 4);
  const b = t.at({ x: 1, y: 64, z: 0 });
  mv.digPrice(t, s0, { x: 1, y: 64, z: 0 }, b, s0.remainingTools, s0.hand);
  mv.digPrice(t, s0, { x: 2, y: 64, z: 0 }, b, s0.remainingTools, s0.hand);
  assert.ok(mv.miningCache.hits >= 1);
});

test('B4-9 | travel.js moveJourney breaks oscillating non-progressing retry legs toward destination', async () => {
  let calls = 0;
  const positions = [
    { x: 1, y: 64, z: 0 },
    { x: 0, y: 64, z: 0 },
    { x: 1, y: 64, z: 0 },
    { x: 0, y: 64, z: 0 },
  ];
  const mc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {} }),
    move: async () => {
      const pos = positions[Math.min(calls, positions.length - 1)];
      calls++;
      return { reached: false, reason: 'search_budget', pos, effects: 'confirmed', edits: { broken: 0, placed: 0 } };
    },
  };
  const helpers = {
    dist3: (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z),
    classifyReceipt: () => ({ isUnknown: false, isPartial: false, isReflexPause: false }),
    mutationFailure: (r, fallback) => ({ reason: r?.reason ?? fallback }),
    failReceipt: (opts) => ({ ok: false, ...opts }),
    retryOnReflexPause: (fn) => fn(),
    moveEditCaps: (caps) => caps,
    canContinueEditLeg: () => true,
  };
  const res = await runTravel(
    { intent: 'overland', overland: { x: 100, y: 64, z: 0 }, route: 'wilderness', timeoutMs: 30_000 },
    { mc, helpers, budget: { remainingWrite: () => 10 } }
  );
  assert.equal(res.ok, false);
  // Leg 1 improves dist 100 -> 99; Leg 2 regresses (noProgress=1); Leg 3 fails to beat bestDist 99 (noProgress=2) -> stops!
  assert.ok(calls <= 3, `expected oscillation break within 3 attempts, got ${calls}`);
});
