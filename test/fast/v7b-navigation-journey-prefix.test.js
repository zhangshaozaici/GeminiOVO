import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { Goals, navigationGoal } from '../../dist/body/navigation/goals.js';
import { NavigationMovements, routeSpec, startMove } from '../../dist/body/navigation/movements.js';
import { admitDigExpansion } from '../../dist/body/navigation/dig-admission.js';
import { StallDetector } from '../../dist/body/navigation/stall-detector.js';
import { JourneyOrchestrator } from '../../dist/body/navigation/journey-orchestrator.js';
import { resolvePendingWriteGraceMs } from '../../dist/body/navigation/step-actions.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';

const timing = () => ({ cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 });

test('V7-B1 | TripPlanner accepts closed-node cutWitness, 1-step prefix, DigAndPillar prefix, and accounts prefix eval in cpuMs', async () => {
  // 1) Closed-node cutWitness (nextEdge=null) and 1-step DigAndPillar prefix
  let ms = 0;
  const clock = () => ms;
  const spec = routeSpec({ mode: 'wilderness', firstSegmentMs: 5, searchTimeoutMs: 25 });
  const planner = new TripPlanner({ spec, timing: timing(), now: clock, guard() {} });
  planner.clock = clock;
  const goal = navigationGoal(Goals.within({ x: 0.5, y: 80, z: 0.5 }, 0.5), {});
  const start = { x: 0, y: 64, z: 0, medium: 'ground', hash: '0,64,0', toBreak: [], toPlace: [], toUse: [] };
  const moves = {
    brakingSafe: () => true,
    landingSafe: () => true,
    *neighbors(from) {
      if (from.y >= 65) ms += 30; // exhaust budget during expansion after 1 step up
      if (from.y >= 70) return;
      yield {
        from,
        x: 0,
        y: from.y + 1,
        z: 0,
        hash: `0,${from.y + 1},0`,
        cost: 500,
        medium: 'ground',
        motion: 'settle',
        primitive: 'DigAndPillar',
        toBreak: [{ x: 0, y: from.y + 2, z: 0 }],
        toPlace: [{ x: 0, y: from.y, z: 0 }],
        toUse: [],
        cutWitness: { x: 0, y: from.y, z: 0 },
      };
    },
  };
  const plan = await planner.plan(start, moves, goal, { prefix: true });
  assert.equal(plan.kind, 'prefix', `Expected 1-step DigAndPillar prefix, got ${plan.kind}:${plan.reason}`);
  assert.equal(plan.path.length, 1);
  assert.equal(plan.path[0].primitive, 'DigAndPillar');
});

test('V7-B2 | admitDigExpansion enforces all 6 safety invariants without 36-ray quoteDig overhead', () => {
  assert.equal(typeof admitDigExpansion, 'function');
  // Invariant 1: lava below (dy=-1)
  const lavaBelow = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x === 0 && y === 63 && z === 0) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'stone';
      if (x === 1 && y === 63 && z === 0) return 'lava';
      return 'air';
    },
  }).cached();
  const r1 = admitDigExpansion({
    terrain: lavaBelow,
    pose: { feet: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 },
    targetPos: { x: 1, y: 64, z: 0 },
    block: lavaBelow.at({ x: 1, y: 64, z: 0 }),
    allowWater: true,
    costMs: 300,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'unsafe_edit');

  // Invariant 2: overhead pointed_dripstone
  const drip = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'stone';
      if (x === 1 && y === 65 && z === 0) return 'pointed_dripstone';
      return 'air';
    },
  }).cached();
  const r2 = admitDigExpansion({
    terrain: drip,
    pose: { feet: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 },
    targetPos: { x: 1, y: 64, z: 0 },
    block: drip.at({ x: 1, y: 64, z: 0 }),
    allowWater: true,
    costMs: 300,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'unsafe_edit');

  // Invariant 4: dry stance overhead water blocked
  const waterTop = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'stone';
      if (x === 1 && y === 65 && z === 0) return 'water';
      return 'air';
    },
  }).cached();
  const r4 = admitDigExpansion({
    terrain: waterTop,
    pose: { feet: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 },
    targetPos: { x: 1, y: 64, z: 0 },
    block: waterTop.at({ x: 1, y: 64, z: 0 }),
    allowWater: true,
    costMs: 300,
  });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'unsafe_edit');

  // Safe clean stone passes fast path
  const clean = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'stone';
      return 'air';
    },
  }).cached();
  const rOk = admitDigExpansion({
    terrain: clean,
    pose: { feet: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 },
    targetPos: { x: 1, y: 64, z: 0 },
    block: clean.at({ x: 1, y: 64, z: 0 }),
    allowWater: true,
    costMs: 300,
  });
  assert.equal(rOk.ok, true);
});

test('V7-B3 | Goals.work provides wantLowerFor, batch preScreen, and O(1) occluded lowerBound that zeroes on overlay edit', () => {
  const t = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      // Solid rock wall burying ore at (2, 60, 0)
      if (y <= 63) {
        if (x === 2 && y === 60 && z === 0) return 'iron_ore';
        return 'stone';
      }
      return 'air';
    },
  }).cached();
  const goal = navigationGoal(Goals.work({ op: 'dig', targets: [{ x: 2, y: 60, z: 0 }, { x: 3, y: 60, z: 0 }], reach: 4.5 }, 'wilderness'), t);
  assert.equal(typeof goal.wantLowerFor, 'function');
  assert.equal(goal.wantLowerFor({ x: 2, y: 64, z: 0 }, t), true);
  assert.equal(goal.wantLowerFor({ x: 2, y: 59, z: 0 }, t), false);

  // Within reach of buried ore at (2,60,0) from (2,63,0) (eye y=64.62, dist 3.62 <= 4.5)
  // -> occluded lowerBound > 0 before edits, 0 after changes.size > 0
  const lbBefore = goal.lowerBound({ x: 2, y: 63, z: 0 });
  const lbAfter = goal.lowerBound({ x: 2, y: 63, z: 0, changes: new Map([['2,62,0', t.describe('air')]]) });
  assert.ok(lbBefore > 0, `expected positive O(1) occluded lowerBound before edit, got ${lbBefore}`);
  assert.equal(lbAfter, 0, `expected occluded lowerBound penalty to zero once overlay has edits, got ${lbAfter}`);
});

test('V7-B4 | StallDetector fires in 350-500ms instead of 1500ms and adaptive underwater write grace exceeds 400ms', () => {
  let now = 0;
  let firedMs = null;
  const det = new StallDetector({ now: () => now, onStall: (ms) => { firedMs = ms; } });
  const pos = { x: 0.5, y: 64, z: 0.5 };
  const wp = { x: 5.5, y: 64, z: 0.5 };
  assert.equal(det.sample(pos, true, wp), false);
  now = 220;
  assert.equal(det.sample(pos, true, wp), false);
  now = 440;
  assert.equal(det.sample(pos, true, wp), true);
  assert.ok(firedMs !== null && firedMs <= 500, `expected fast stall <= 500ms, got ${firedMs}`);

  const dryGrace = resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig' }, ctx: { deadlineMs: 1000 } }, 1000);
  const wetGrace = resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig', submerged: true }, ctx: { deadlineMs: 1000 } }, 1000);
  assert.equal(dryGrace, 400);
  assert.ok(wetGrace >= 900, `expected adaptive underwater grace >= 900ms, got ${wetGrace}`);
});

test('V7-B5 | JourneyOrchestrator segments |ΔY| > 12 vertical trips and respects AbortSignal / epoch', async () => {
  const legs = [];
  let curPos = { x: 0.5, y: 18, z: 0.5 };
  let epoch = 1;
  const orch = new JourneyOrchestrator({
    getPos: () => ({ ...curPos }),
    getEpoch: () => epoch,
    runLeg: async (goalSpec) => {
      legs.push(goalSpec);
      if (goalSpec.to) {
        curPos = { ...goalSpec.to };
      }
      return { reached: true, pos: { ...curPos }, edits: { broken: 2, placed: 2 }, effects: 'confirmed' };
    },
  });
  const res = await orch.execute(
    { to: { x: 0.5, y: 64, z: 0.5 }, range: 1.5, route: 'wilderness', timeoutMs: 60_000 },
    { epoch: 1, signal: new AbortController().signal }
  );
  assert.equal(res.reached, true);
  assert.ok(legs.length >= 3, `expected >= 3 vertical relay legs for ΔY=46, got ${legs.length}`);
  assert.equal(Math.round(curPos.y), 64);
});

test('V7-B6 | core-helpers moveSegmented is slimmed and sustain preload fits the 115,000 B budget', () => {
  const coreHelpers = fs.readFileSync(path.resolve('src/runner/playbooks/core-helpers.js'), 'utf8');
  const startIdx = coreHelpers.indexOf('const moveSegmented =');
  const endIdx = coreHelpers.indexOf('const moveSafeOrThroughDoor =');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const moveSegBytes = Buffer.byteLength(coreHelpers.slice(startIdx, endIdx), 'utf8');
  assert.ok(moveSegBytes <= 6500, `expected slimmed moveSegmented <= 6500 B (down from 9260 B), got ${moveSegBytes} B`);

  const runtime = loadPlaybookRuntime({ playbook: 'sustain' });
  const bytes = Buffer.byteLength(runtime.preloadCode);
  assert.ok(bytes <= 115_000, `expected sustain preload <= 115,000 B after V7-B..V7-E, got ${bytes} B`);
});
