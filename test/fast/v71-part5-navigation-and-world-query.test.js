import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Goals,
  TerrainView,
  JourneyOrchestrator,
  NavigationEngine,
  NavigationMovements,
  StuckWatchdog,
  StallDetector,
} from '../../dist/body/navigation/index.js';
import {
  BoundedFrontierTracker,
  evaluatePrefixSegment,
  isAllowedPrefixEditWitness,
} from '../../dist/body/navigation/prefix-policy.js';
import { AStar, searchPath } from '../../dist/body/navigation/search.js';
import {
  canEnterStanceBucket,
  routeDominates,
  stanceBucket,
} from '../../dist/body/navigation/stance-graph.js';
import { moveExecutorMethods } from '../../dist/body/v5/move-executor.js';
import { WorldQuery } from '../../dist/body/world-query/index.js';
import { readColumnStateId } from '../../dist/body/world-query/section-index.js';
import * as stepActions from '../../dist/body/navigation/step-actions.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
const runTravel = PLAYBOOK_MODULES.travel.run;

function makeGoalTerrain(roofRef, { unloadedAtRoof = false, fencedAtRoof = false } = {}) {
  return new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 0 && z === 0 && y === 68) {
        if (unloadedAtRoof && roofRef.unloaded) return null;
        return roofRef.block;
      }
      return 'air';
    },
    isNavBlocked: (k) => Boolean(fencedAtRoof && roofRef.fenced && k === '0,68,0'),
  });
}

test('Part5 #19 | journeyGoal skyCache isolates snapshots, bypasses withChanges overlays, and never caches unloaded/fenced columns', () => {
  const roof = { block: 'stone', unloaded: false, fenced: false };
  const live = makeGoalTerrain(roof);
  const goal = Goals.surface({ minY: 64 });
  const feet = { x: 0, y: 64, z: 0, medium: 'ground' };

  const snap1 = live.cached();
  assert.equal(goal.isEnd(feet, snap1), false);

  // Opening the ceiling in an edit overlay must immediately reflect open sky.
  const air = live.describe({ name: 'air', position: { x: 0, y: 68, z: 0 } });
  const edited = snap1.withChanges(new Map([['0,68,0', air]]));
  assert.equal(goal.isEnd(feet, edited), true);

  // Real world ceiling removed: both live TerrainView and a fresh cached() snapshot must see open sky.
  roof.block = 'air';
  assert.equal(goal.isEnd(feet, live), true);
  assert.equal(goal.isEnd(feet, live.cached()), true);

  // Unloaded or fenced column must never be pinned into skyCache.
  const roof2 = { block: 'air', unloaded: true, fenced: false };
  const live2 = makeGoalTerrain(roof2, { unloadedAtRoof: true });
  const goal2 = Goals.surface({ minY: 64 });
  const snapUnloaded = live2.cached();
  assert.equal(goal2.isEnd(feet, snapUnloaded), false);
  // Even on the same live terrain instance, once loaded it must return true.
  assert.equal(goal2.isEnd(feet, live2), false);
  roof2.unloaded = false;
  assert.equal(goal2.isEnd(feet, live2), true);

  const roof3 = { block: 'air', unloaded: false, fenced: true };
  const live3 = makeGoalTerrain(roof3, { fencedAtRoof: true });
  const goal3 = Goals.surface({ minY: 64 });
  assert.equal(goal3.isEnd(feet, live3), false);
  roof3.fenced = false;
  assert.equal(goal3.isEnd(feet, live3), true);
});

test('Part5 #20 | evaluatePrefixSegment keeps witnessed edit kinds when wading in water and attaches airMarginMs', () => {
  const terrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'water';
      return 'air';
    },
  }).cached();
  const moves = {
    terrain,
    oxygenLevel: 20,
    brakingSafe: () => true,
    landingSafe: () => true,
  };
  const anchored = { x: 0, y: 64, z: 0, medium: 'ground' };
  const root = { key: '0', data: anchored, parent: null, g: 0, h: 10, prefixable: true };
  const waterStep = {
    key: '1',
    parent: root,
    g: 340,
    h: 9,
    prefixable: true,
    data: {
      from: anchored,
      x: 1,
      y: 64,
      z: 0,
      medium: 'water',
      motion: 'swim_horiz',
      cost: 340,
      toBreak: [],
      toPlace: [],
      toUse: [],
    },
  };
  const cutStep = {
    key: '2',
    parent: waterStep,
    g: 700,
    h: 7,
    prefixable: true,
    data: {
      from: waterStep.data,
      x: 2,
      y: 64,
      z: 0,
      medium: 'ground',
      motion: 'walk',
      cost: 360,
      cutWitness: true,
      toBreak: [{ x: 2, y: 64, z: 0 }],
      toPlace: [],
      toUse: [],
    },
  };
  const spec = { maxDropDown: 3 };
  const h = (p) => Math.max(0, 10 - p.x);

  const cutSeg = evaluatePrefixSegment(cutStep, { kind: 'loaded_entrance' }, {
    anchored,
    spec,
    moves,
    h,
    startH: 10,
    allowClosedCut: true,
    searchPath,
  });
  assert.ok(cutSeg, 'expected water + cut prefix segment');
  assert.equal(cutSeg.witness.kind, 'witnessed_cut');
  assert.ok(cutSeg.witness.airMarginMs > 0);
  assert.equal(isAllowedPrefixEditWitness({ progressWitness: cutSeg.witness, safePlacePrefix: cutSeg.safePlacePrefix }), true);

  const placeStep = {
    key: '3',
    parent: waterStep,
    g: 700,
    h: 7,
    prefixable: true,
    data: {
      from: waterStep.data,
      x: 2,
      y: 65,
      z: 0,
      medium: 'ground',
      motion: 'jump',
      primitive: 'PillarUp',
      cost: 360,
      toBreak: [],
      toPlace: [{ x: 2, y: 64, z: 0 }],
      toUse: [],
    },
  };
  const placeSeg = evaluatePrefixSegment(placeStep, { kind: 'loaded_entrance' }, {
    anchored,
    spec,
    moves,
    h,
    startH: 10,
    allowSafePlace: true,
    searchPath,
  });
  assert.ok(placeSeg, 'expected water + place prefix segment');
  assert.equal(placeSeg.witness.kind, 'witnessed_place');
  assert.ok(placeSeg.witness.airMarginMs > 0);
  assert.equal(isAllowedPrefixEditWitness({ progressWitness: placeSeg.witness, safePlacePrefix: placeSeg.safePlacePrefix }), true);

  // Pure water prefix without edits still reports kind: 'water_oxygen'.
  const pureWaterSeg = evaluatePrefixSegment(waterStep, { kind: 'loaded_entrance' }, {
    anchored,
    spec,
    moves,
    h,
    startH: 10,
    searchPath,
  });
  assert.ok(pureWaterSeg);
  assert.equal(pureWaterSeg.witness.kind, 'water_oxygen');
  assert.ok(pureWaterSeg.witness.airMarginMs > 0);
});

test('Part5 #21 | BoundedFrontierTracker updates improved duplicate keys and AStar evicts dominated/pruned keys via onEvict', () => {
  const tracker = new BoundedFrontierTracker(4);
  const parent = { key: 'root', parent: null };
  tracker.offer({ key: 'a', h: 5, g: 100, order: 1, prefixable: true, parent });
  tracker.offer({ key: 'b', h: 5, g: 50, order: 2, prefixable: true, parent });
  // Re-offer key 'a' with strictly lower g: must replace old g=100 and move ahead of 'b'.
  tracker.offer({ key: 'a', h: 5, g: 20, order: 3, prefixable: true, parent });
  assert.equal(tracker.items.length, 2);
  assert.equal(tracker.items[0].key, 'a');
  assert.equal(tracker.items[0].g, 20);

  // AStar dominance eviction + bucket pruning must fire onEvict(key) to purge dead tracker entries.
  const evictedKeys = [];
  const start = { x: 0, y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 4, remainingDoors: 2 };
  const astar = new AStar({
    start,
    key: stanceBucket,
    dominates: routeDominates,
    maxBucket: 4,
    onEvict: (k) => {
      evictedKeys.push(k);
      tracker.remove(k);
    },
    *neighbors() {},
  });

  // Insert a dominated label, track it, then dominate it with a better label.
  const worse = astar.offer(
    { x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 2, remainingBlocks: 4, remainingDoors: 2, localEditSig: '' },
    50,
    { key: 'root' }
  );
  assert.ok(worse);
  worse.prefixable = true;
  tracker.offer(worse);
  assert.equal(tracker.keys.has(worse.key), true);

  const better = astar.offer(
    { x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 4, remainingDoors: 2, localEditSig: '' },
    20,
    { key: 'root' }
  );
  assert.ok(better);
  assert.ok(evictedKeys.includes(worse.key), 'dominance eviction should invoke onEvict');
  assert.equal(tracker.keys.has(worse.key), false);

  // Fill a bucket to 4 distinct localEditSigs, then offer a 5th that triggers pruneStanceBucket.
  const bucketLabels = [];
  for (let i = 0; i < 4; i++) {
    const lbl = astar.offer(
      { x: 3, y: 64, z: 0, medium: 'ground', remainingBreak: 3, remainingBlocks: 4, remainingDoors: 2, localEditSig: `sig_${i}` },
      (i + 1) * 10,
      { key: 'root' }
    );
    lbl.prefixable = true;
    tracker.offer(lbl);
    bucketLabels.push(lbl);
  }
  const worstInBucket = bucketLabels[3]; // g = 40
  const fifth = astar.offer(
    { x: 3, y: 64, z: 0, medium: 'ground', remainingBreak: 3, remainingBlocks: 4, remainingDoors: 2, localEditSig: 'sig_4' },
    15,
    { key: 'root' }
  );
  assert.ok(fifth, '5th label beating 4th bucket member should be admitted');
  assert.ok(evictedKeys.includes(worstInBucket.key), 'bucket prune should invoke onEvict');
  assert.equal(tracker.keys.has(worstInBucket.key), false);
});

test('Part5 #22 | v5Move defaults route:"safe" to maxBreak:0, maxPlace:0 and preserves explicit overrides', async () => {
  const capturedSpecs = [];
  const driver = {
    session: { combat: false, shieldRaised: false, ended: false, gate: { done: true } },
    ledger: { item: () => null },
    epoch: 1,
    profile: { name: 'test' },
    _activeHold: null,
    _releaseActiveHold() {},
    terrain() {
      return new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') });
    },
    operation(_ctx, fn) {
      return fn({
        bot: { entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true }, inventory: { slots: [] }, game: { dimension: 'overworld' } },
        guard() {},
        signal: new AbortController().signal,
        isReflex: false,
      });
    },
    async runNavigation(_goal, spec) {
      capturedSpecs.push(spec);
      return { reached: true, pos: { x: 5.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  };

  await moveExecutorMethods.v5Move.call(driver, { to: { x: 5, y: 64, z: 0 }, route: 'safe' });
  assert.equal(capturedSpecs[0].mode, 'safe');
  assert.equal(capturedSpecs[0].maxBreak, 0);
  assert.equal(capturedSpecs[0].maxPlace, 0);

  await moveExecutorMethods.v5Move.call(driver, { to: { x: 5, y: 64, z: 0 }, route: 'safe', maxBreak: 1, maxPlace: 1 });
  assert.equal(capturedSpecs[1].maxBreak, 1);
  assert.equal(capturedSpecs[1].maxPlace, 1);
});

test('Part5 #24 | oscillation_loop never retries in JourneyOrchestrator, moveSegmented, or travel, and engine ignores non-step spins', async () => {
  // 1. Outer loops must stop immediately on oscillation_loop (either reason or diagnosis.code).
  let orchCalls = 0;
  const orch = new JourneyOrchestrator({
    getPos: () => ({ x: 0, y: 64, z: 0 }),
    runLeg: async () => {
      orchCalls++;
      return {
        reached: false,
        reason: 'search_budget',
        diagnosis: { code: 'oscillation_loop' },
        pos: { x: 2, y: 64, z: 0 },
        edits: { broken: 0, placed: 0, opened: 0 },
        effects: 'confirmed',
      };
    },
  });
  const orchRes = await orch.execute({ to: { x: 50, y: 64, z: 0 } });
  assert.equal(orchRes.reached, false);
  assert.equal(orchCalls, 1, 'JourneyOrchestrator must not retry after oscillation_loop');

  let segCalls = 0;
  const helpers = createHelpers({
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async () => {
      segCalls++;
      return {
        status: 'blocked',
        reached: false,
        reason: 'search_budget',
        diagnosis: { code: 'oscillation_loop' },
        pos: { x: 0, y: 64, z: 0 },
        edits: { broken: 0, placed: 0 },
        effects: 'confirmed',
        dispatch: 'notSent',
      };
    },
  });
  const segRes = await helpers.moveSegmented({ x: 10, y: 64, z: 0 }, { snap: { pos: { x: 0, y: 64, z: 0 } } });
  assert.equal(segRes.reached, false);
  assert.equal(segCalls, 1, 'moveSegmented must not retry after oscillation_loop');

  let travelCalls = 0;
  const travelRes = await runTravel(
    { intent: 'surface' },
    {
      mc: {
        observe: async () => ({ pos: { x: 0, y: 40, z: 0 }, health: 20, food: 20, inv: [] }),
        move: async () => {
          travelCalls++;
          return {
            status: 'blocked',
            reached: false,
            reason: 'search_budget',
            diagnosis: { code: 'oscillation_loop' },
            pos: { x: 0, y: 41, z: 0 },
            edits: { broken: 0, placed: 0 },
            effects: 'confirmed',
          };
        },
      },
      helpers,
    }
  );
  assert.equal(travelRes.status, 'escalate');
  assert.equal(travelCalls, 1, 'travel must not retry after oscillation_loop');

  // 2. NavigationEngine: consecutive non-step spins (5x plan invalidation + 1x refreshScaffolds)
  // must not false-trigger oscillation_loop, while true physical ping-pong must trigger it.
  const makeEngineHarness = ({ rawBlock, advanceVoxel, refreshScaffolds, toolSnapshot }) => {
    const botListeners = new Map();
    const bodyListeners = new Map();
    const makeEmitter = (map) => ({
      on(ev, fn) { if (!map.has(ev)) map.set(ev, new Set()); map.get(ev).add(fn); },
      off(ev, fn) { map.get(ev)?.delete(fn); },
      emit(ev, payload) { for (const fn of [...(map.get(ev) ?? [])]) fn(payload); },
    });
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const bot = {
      ...makeEmitter(botListeners),
      entity: { position: pos, velocity: { x: 0, y: 0, z: 0 }, onGround: true, width: 0.6, height: 1.8 },
      entities: {},
      inventory: { slots: [] },
      heldItem: null,
      game: { dimension: 'overworld', minY: -64, height: 384 },
      setControlState() {},
      clearControlStates() {},
      look: async () => {},
      lookAt: async () => {},
    };
    const body = {
      ...makeEmitter(bodyListeners),
      epoch: 1,
      authoritativeCount: () => 0,
      authoritativeItems: () => [],
    };
    const terrain = new TerrainView({ rawBlock });
    const engine = new NavigationEngine({
      bot,
      body,
      terrain,
      blockPolicy: {
        canEditForNavigation: () => ({ allowed: true }),
        checkUse: () => ({ allowed: true }),
      },
      dimension: () => 'overworld',
      advanceVoxel: (edge) => advanceVoxel(edge, { pos, body }),
      refreshScaffolds,
      toolSnapshot: toolSnapshot ? () => toolSnapshot({ pos, body }) : undefined,
      sleep: async () => {},
    });
    return { engine, pos, bot, body };
  };

  // 2a. Walled corridor with a 2-high ledge and 0 scaffolds: 5 consecutive plan.kind === 'invalid' spins
  // plus 1 refreshScaffolds spin (6 non-step rounds > maxStagnantRounds=4) must return missing_scaffold.
  let invalidations = 0;
  let refreshes = 0;
  const nonStep = makeEngineHarness({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (z !== 0 || x < 0 || x > 3) return y <= 68 ? 'obsidian' : 'air';
      if (x >= 1 && y <= 65) return 'obsidian';
      return 'air';
    },
    advanceVoxel: (edge, { pos }) => {
      pos.x = edge.x + 0.5;
      pos.y = edge.y;
      pos.z = edge.z + 0.5;
    },
    toolSnapshot: ({ body }) => {
      if (invalidations < 5) {
        invalidations++;
        body.emit('serverBlock', { epoch: 1, pos: null });
      }
      return null;
    },
    refreshScaffolds: async () => {
      refreshes++;
      return true;
    },
  });
  const nonStepRes = await nonStep.engine.run(Goals.within({ x: 2.5, y: 66, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 0,
    maxPlace: 2,
    allowParkour: false,
    allowLongParkour: false,
    searchTimeoutMs: 200,
  });
  assert.equal(invalidations, 5, 'expected 5 non-step plan invalidation rounds before final plan');
  assert.equal(refreshes, 1, 'expected one-shot scaffold refresh spin');
  assert.equal(nonStepRes.reached, false);
  assert.equal(nonStepRes.reason, 'missing_scaffold');
  assert.notEqual(nonStepRes.diagnosis?.code, 'oscillation_loop');

  // 2b. True physical ping-pong (x=0 -> x=1 -> x=0 -> x=1) must trigger oscillation_loop.
  const pingPong = makeEngineHarness({
    rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air'),
    advanceVoxel: (edge, { pos, body }) => {
      if (Math.floor(pos.x) === 0 && edge.x === 1 && edge.z === 0) {
        pos.x = 1.5;
        pos.y = edge.y;
        pos.z = 0.5;
        body.emit('serverBlock', { epoch: 1, pos: null });
      } else {
        pos.x = 0.5;
        pos.y = 64;
        pos.z = 0.5;
      }
    },
  });
  const pingPongRes = await pingPong.engine.run(Goals.within({ x: 10.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'safe',
    maxBreak: 0,
    maxPlace: 0,
    allowParkour: false,
    allowLongParkour: false,
    searchTimeoutMs: 200,
  });
  assert.equal(pingPongRes.reached, false);
  assert.equal(pingPongRes.reason, 'oscillation_loop');
  assert.equal(pingPongRes.diagnosis?.code, 'oscillation_loop');
  assert.equal(pingPongRes.retryOn, null);
});

test('Part5 SF-1 | moveSegmented omits timeoutMs when unspecified; JourneyOrchestrator uses surface Y=56, clamps legTimeoutMs, and tracks edits.opened', async () => {
  let receivedMoveArgs = null;
  const helpers = createHelpers({
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async (args) => {
      receivedMoveArgs = args;
      return { status: 'ok', reached: true, pos: { x: 100, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  });
  await helpers.moveSegmented({ x: 100, y: 64, z: 0 }, { snap: { pos: { x: 0, y: 64, z: 0 } } });
  assert.equal('timeoutMs' in receivedMoveArgs, false, 'moveSegmented should let host estimate timeoutMs when caller omits it');

  // JourneyOrchestrator: legTimeoutMs must never exceed remaining deadlineMs.
  let now = 0;
  const legTimeouts = [];
  const orch = new JourneyOrchestrator({
    now: () => now,
    getPos: () => ({ x: 0, y: 40, z: 0 }),
    runLeg: async (_args, ctx) => {
      legTimeouts.push(ctx.timeoutMs);
      now += 13_000;
      return {
        reached: false,
        reason: 'search_budget',
        pos: { x: 0, y: 40, z: 0 },
        edits: { broken: 0, placed: 0, opened: 1 },
        effects: 'partial',
      };
    },
  });
  // Explicit timeoutMs = 15000. Leg 0 uses 13000ms -> remMs = 2000ms on Leg 1.
  // Because edits.opened = 1 counts as madeEdits, Leg 1 runs and must receive legTimeoutMs <= 2000.
  const res = await orch.execute({ surface: true, timeoutMs: 15_000 });
  assert.equal(legTimeouts.length, 2, 'edits.opened must count as madeEdits so Leg 1 runs');
  assert.ok(legTimeouts[1] <= 2000, `legTimeoutMs (${legTimeouts[1]}) must not exceed remMs (2000)`);
  assert.equal(res.edits.opened, 2);
  assert.equal(res.effects, 'partial');

  // Verify surface default targetY = 56 (not 62): from y=40, vertical distance is 16 -> est = 12000 + 16*1100 = 29600.
  let surfaceLeg0Timeout = 0;
  const orchSurface = new JourneyOrchestrator({
    now: () => 0,
    getPos: () => ({ x: 0, y: 40, z: 0 }),
    runLeg: async (_args, ctx) => {
      surfaceLeg0Timeout = ctx.timeoutMs;
      return { reached: true, pos: { x: 0, y: 56, z: 0 }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  // Trigger final leg directly via explicit surface without intermediate? No, y=40 -> 56 is dy=16 > 12 (non-final capped at 25000).
  // Test with y=45 (dy=11, wait: shouldOrchestrateJourney isn't checked inside execute, execute itself checks dy > 12).
  // At y=44, dy=12 -> isFinalLeg=true -> legTimeoutMs = totalTimeoutMs = 12000 + 12*1100 = 25200 (if targetY were 62, dy=18 -> 31800 and non-final).
  const orchSurfaceFinal = new JourneyOrchestrator({
    now: () => 0,
    getPos: () => ({ x: 0, y: 44, z: 0 }),
    runLeg: async (_args, ctx) => {
      surfaceLeg0Timeout = ctx.timeoutMs;
      return { reached: true, pos: { x: 0, y: 56, z: 0 }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  await orchSurfaceFinal.execute({ surface: true });
  assert.equal(surfaceLeg0Timeout, 25_200, 'surface default Y should be 56 (est 25200ms at y=44), not 62');
});

test('Part5 SF-2 | reachFace preScreenWorkStances activates on terrain.cached() and skips preScreen pruning on withChanges()', () => {
  let rawReads = 0;
  const base = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      rawReads++;
      if (y <= 63) return 'stone';
      if ((x === 0 || x === 1) && y === 64 && z === 0) return 'iron_ore';
      return 'air';
    },
  });
  const goal = Goals.reachFace([{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }], 'dig', base, { reach: 3 });
  const cached = base.cached();
  // Warm the far cell in cache, then check matchSteps on cached() — preScreened should short-circuit before yielding per-target null entries.
  const far = { x: 20, y: 64, z: 0 };
  const stepsOnCached = [...goal.matchSteps(far, cached)];
  assert.equal(stepsOnCached.length, 0, 'preScreened should short-circuit on terrain.cached()');

  // On withChanges overlay, preScreen must be bypassed so newly opened work stances are evaluated.
  const air = base.describe({ name: 'air', position: { x: 20, y: 64, z: 0 } });
  const edited = cached.withChanges(new Map([['20,64,0', air]]));
  const stepsOnEdited = [...goal.matchSteps(far, edited)];
  assert.equal(stepsOnEdited.length, 2, 'withChanges overlay must bypass static preScreen short-circuit');
  assert.ok(rawReads > 0);
});

test('Part5 SF-3 | canEnterStanceBucket aligns with maxBucket=4 and admits labels beating the 4th kept slot', () => {
  const mk = (g, brk, sig, order) => ({
    g,
    order,
    data: {
      x: 2,
      y: 64,
      z: 0,
      medium: 'ground',
      remainingBreak: brk,
      remainingBlocks: 0,
      remainingDoors: 0,
      localEditSig: sig,
    },
  });
  const bucket = new Set([
    mk(10, 1, 'a', 1), // bestG
    mk(20, 5, 'b', 2), // bestBudget
    mk(30, 2, 'c', 3),
    mk(40, 1, 'd', 4), // 4th slot
  ]);
  const incoming = mk(25, 1, 'e', 5).data; // Worse than bestG and bestBudget, but beats 4th slot (g=40)
  assert.equal(canEnterStanceBucket(bucket, incoming, 25, routeDominates, 4), true);
  // Default maxLabels should also be 4
  assert.equal(canEnterStanceBucket(bucket, incoming, 25, routeDominates), true);

  // Worse than all 4 slots must still be rejected.
  const tooSlow = mk(50, 1, 'f', 6).data;
  assert.equal(canEnterStanceBucket(bucket, tooSlow, 50, routeDominates, 4), false);
});

test('Part5 SF-4 | WorldQuery syncs scope across cache/invalidation APIs and readColumnStateId falls back to col.getBlockStateId', () => {
  let epoch = 1;
  let dimension = 'overworld';
  const wq = new WorldQuery({
    getEpoch: () => epoch,
    getDimension: () => dimension,
  });
  wq.snapshot();
  const rev1 = wq.ensureColumnRev(0, 0);
  assert.ok(rev1 >= 1);

  // Switch dimension without calling snapshot(): getColumnRev / invalidatePos / patchPos must sync scope and clear stale entries.
  dimension = 'the_nether';
  assert.equal(wq.getColumnRev(0, 0), 0);

  wq.ensureColumnRev(1, 1);
  epoch = 2;
  assert.equal(wq.getColumnRev(1, 1), 0);

  // readColumnStateId fallback when column has no .sections array.
  const fakeWorld = {
    getColumn: () => ({
      minY: -64,
      worldHeight: 384,
      getBlockStateId: ({ x, y, z }) => (x === 3 && y === 64 && z === 5 ? 42 : 0),
    }),
  };
  assert.equal(readColumnStateId(fakeWorld, 3, 64, 5), 42);
});

test('Part5 SF-5 | StallDetector unifies with StuckWatchdog and dead _digPriceCache / isCleanPillarTakeoffWindow are removed', () => {
  const sd = new StallDetector();
  const sw = new StuckWatchdog();
  assert.ok(sd instanceof StuckWatchdog, 'StallDetector should share implementation with StuckWatchdog');
  assert.equal(sd.windowMs, 200);
  assert.equal(sd.stallThreshold, 2);
  assert.equal(sw.windowMs, 500);
  assert.equal(sw.stallThreshold, 3);

  const fork = NavigationMovements.prototype.forkView.call({ denials: new Map(), overlays: new WeakMap() });
  assert.equal('_digPriceCache' in fork, false, 'dead _digPriceCache field should be removed');
  assert.equal('isCleanPillarTakeoffWindow' in stepActions, false, 'dead isCleanPillarTakeoffWindow should be removed');
});
