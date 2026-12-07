import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import {
  Executor,
  Goals,
  JourneyOrchestrator,
  Locomotion,
  NavigationEngine,
  NavigationMovements,
  TerrainView,
  TripMemory,
  routeSpec,
} from '../../dist/body/navigation/index.js';
import { startMove } from '../../dist/body/navigation/movements.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';
import { computeSwimControls, followWater } from '../../dist/body/navigation/water-locomotion.js';
import { classifyUnderwaterBreathBlock, isMagmaColumnHazard } from '../../dist/body/navigation/water-and-boat.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { evaluatePrefixSegment } from '../../dist/body/navigation/prefix-policy.js';
import { RegionGraph } from '../../dist/body/navigation/region-graph.js';
import { GlobalOscillationWatchdog } from '../../dist/body/navigation/stuck-watchdog.js';
import { searchPath } from '../../dist/body/navigation/search.js';
import { runSelectedVitalExit } from '../../dist/body/reflex/vital-exit-runner.js';
import { createPickupController } from '../../dist/body/inventory/pickup.js';

const data = minecraftData('1.20.1');
const p3 = (x, y = 64, z = 0) => ({ x, y, z });
const v3 = (x, y = 64, z = 0) => new Vec3(x, y, z);
const mkT = (rawBlock) => new TerrainView({ rawBlock }, data).cached();
const mkMv = (terrain, spec, extra = {}) => new NavigationMovements({
  terrain,
  spec: routeSpec(spec),
  blockPolicy: new BlockWritePolicy(),
  worldProfile: 'local',
  dimension: 'overworld',
  ...extra,
});
const mkTiming = () => ({ cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 });

test('Track D1: bank-to-surface-water entry uses swim_horiz (not swim_down) and A* stays on surface across deep river', async () => {
  // River: banks at x=0 and x=6 (solid at y<=62 -> stand y=63), deep water x=1..5 y=59..62, riverbed y=58
  const riverT = mkT(({ x, y, z }) => {
    if (z < -2 || z > 2) return 'stone';
    if (x <= 0 || x >= 6) return y <= 62 ? 'stone' : 'air';
    if (y <= 58) return 'stone';
    if (y <= 62) return 'water';
    return 'air';
  });
  const goal = navigationGoal(Goals.stand(p3(6, 63, 0)), riverT);
  const mv = mkMv(riverT, { mode: 'safe', allowWater: true, allowParkour: false }, { goal });
  const fromBank = mv.initial(startMove({ x: 0, y: 63, z: 0, medium: 'ground' }, 0, 0));
  const cands = [...mv.groundCandidates(fromBank)].filter((c) => c.to.medium === 'water');
  const surfaceEntry = cands.find((c) => c.to.x === 1 && c.to.y === 62 && c.to.z === 0);
  assert.ok(surfaceEntry, 'must offer surface water entry at (1,62,0) from bank (0,63,0)');
  assert.equal(surfaceEntry.motion, 'swim_horiz', 'stepping from bank into breathable surface water must be swim_horiz, not swim_down');

  // Compare edge costs from surface water (2,62,0): horizontal surface vs swim_down to (2,61,0)
  const fromSurf = mv.initial(startMove({ x: 2, y: 62, z: 0, medium: 'water' }, 0, 0));
  const surfNeighbors = [...mv.neighbors(fromSurf)].filter(Boolean);
  const horizSurf = surfNeighbors.find((e) => e.x === 3 && e.y === 62 && e.z === 0 && e.motion === 'swim_horiz');
  const diveDown = surfNeighbors.find((e) => e.x === 2 && e.y === 61 && e.z === 0 && e.motion === 'swim_down');
  assert.ok(horizSurf && diveDown, 'surface water must have both swim_horiz and swim_down neighbors');
  assert.ok(diveDown.cost >= horizSurf.cost + 500, `swim_down (${diveDown.cost}) must be heavily penalized vs surface swim_horiz (${horizSurf.cost})`);

  // Plan full river crossing: must stay on surface y=62 throughout water cells
  const planner = new TripPlanner({ spec: routeSpec({ mode: 'safe', allowWater: true, allowParkour: false }), timing: mkTiming(), now: () => 0, guard() {} });
  const plan = await planner.plan(startMove({ x: 0, y: 63, z: 0, medium: 'ground' }, 0, 0), mv, goal, { prefix: false });
  assert.equal(plan.kind, 'goal');
  const waterSteps = plan.path.filter((e) => e.medium === 'water');
  assert.ok(waterSteps.length >= 4, 'crossing must traverse water cells');
  assert.ok(waterSteps.every((e) => e.y === 62 && e.motion !== 'swim_down'), `all water crossing steps must stay on surface y=62, got ${JSON.stringify(waterSteps.map((e) => ({ x: e.x, y: e.y, m: e.motion })))}`);
});

test('Track D2a: computeSwimControls raises surface float target to 0.32..0.38 and shallow followWater completes while floating', async () => {
  // 1-block shallow water: stone floor y=61, water y=62, air y>=63
  const shallowT = mkT(({ y }) => (y <= 61 ? 'stone' : y === 62 ? 'water' : 'air'));
  const edge = { x: 2, y: 62, z: 0, medium: 'water', motion: 'swim_horiz' };
  const ctrlMid = computeSwimControls(shallowT, { x: 1.5, y: 62.26, z: 0.5 }, { x: 0, y: 0, z: 0 }, { x: 2.5, y: 62, z: 0.5 }, edge, 62, {
    onGround: false,
    isInWater: true,
    shallow: 62,
    d: 1.0,
    horizontal: true,
    aquatic: true,
  });
  assert.equal(ctrlMid.rising, true, 'surface water float target must keep rising at edge.y + 0.26 (target in 0.32..0.38)');
  const ctrlHigh = computeSwimControls(shallowT, { x: 1.5, y: 62.42, z: 0.5 }, { x: 0, y: 0, z: 0 }, { x: 2.5, y: 62, z: 0.5 }, edge, 62, {
    onGround: false,
    isInWater: true,
    shallow: 62,
    d: 1.0,
    horizontal: true,
    aquatic: true,
  });
  assert.equal(ctrlHigh.rising, false, 'surface water float target should stop rising above edge.y + 0.40');

  // followWater in 1-block shallow water while floating (onGround=false, p.y=62.35) must complete without stalling
  let now = 0;
  const pos = v3(1.5, 62.35, 0.5);
  const controls = new Map();
  const bot = {
    entity: { position: pos, velocity: v3(0, 0, 0), width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: false, isInWater: true },
    entities: {},
    jumpQueued: false,
    setControlState: (k, v) => controls.set(k, v),
    clearControlStates: () => controls.clear(),
  };
  const ex = {
    t: shallowT,
    bot,
    ctx: { signal: new AbortController().signal },
    corrections: 0,
    changeSeq: 0,
    spec: { allowWater: true },
    activeCorridor: null,
    motion: { hazard: () => null },
    watch: { pause() {}, sample: () => false },
    now: () => now,
    clear: () => controls.clear(),
    guard() {},
    pose: () => ({ x: pos.x, y: pos.y, z: pos.z }),
    stance: () => ({ x: Math.floor(pos.x), y: 62, z: Math.floor(pos.z), medium: 'water' }),
    occupied: () => false,
    corridorChanged: () => false,
    entities: () => ({ blocksSweep: () => false }),
    steer: async () => {},
    control: (k, v) => controls.set(k, v),
    tick: async () => {
      now += 50;
      if (controls.get('forward')) pos.x = Math.min(2.5, pos.x + 0.25);
    },
  };
  const res = await followWater(ex, [{ x: 2, y: 62, z: 0, medium: 'water', motion: 'swim_horiz' }], { x: 1, y: 62, z: 0, medium: 'water' });
  assert.equal(res.reached, true, `floating in shallow water must reach without requiring onGround=true: ${JSON.stringify(res)}`);
});

test('Track D2b: Executor.clear({ keepWaterBuoyancy: true }) holds jump ONLY in safe surface water and clears on abort/descend/vehicle/stopLatch/final', () => {
  const waterT = mkT(({ y }) => (y <= 59 ? 'stone' : y <= 62 ? 'water' : 'air'));
  const controls = new Map();
  let clearCalls = 0;
  const ac = new AbortController();
  const stopLatch = { halted: false };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v3(0.5, 62.2, 0.5), velocity: v3(0, 0, 0), width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: false, isInWater: true },
    entities: {},
    vehicle: null,
    jumpQueued: false,
    inventory: { slots: [] },
    setControlState: (k, v) => controls.set(k, v),
    clearControlStates: () => { clearCalls++; controls.clear(); },
    lookAt: async () => {},
  });
  const host = {
    bot,
    terrain: waterT,
    body: { epoch: 1, stopLatch, authoritativeCount: () => 0, authoritativeInventorySeq: () => 0 },
    dimension: () => 'overworld',
    rawBlock: () => null,
    useDoor: () => {},
  };
  const ex = new Executor(host, routeSpec({ mode: 'safe' }), { epoch: 1, dimension: 'overworld', signal: ac.signal, guard() {} }, { broken: 0, placed: 0, opened: 0 });
  ex.control('forward', true);
  ex.control('jump', true);

  // In-transit surface water: keeps jump=true, clears forward
  ex.clear({ keepWaterBuoyancy: true });
  assert.equal(controls.get('jump'), true, 'in-transit surface water must keep jump=true');
  assert.equal(controls.get('forward'), false, 'horizontal movement must still be cleared');

  // Active dive (descend=true): must fully clear
  ex.clear({ keepWaterBuoyancy: true, descend: true });
  assert.equal(controls.get('jump'), undefined, 'descend must perform full clearControlStates');

  // In vehicle (boat): must fully clear
  bot.vehicle = { id: 99, name: 'boat' };
  ex.clear({ keepWaterBuoyancy: true });
  assert.equal(controls.get('jump'), undefined, 'inVehicle must perform full clearControlStates');
  bot.vehicle = null;

  // StopLatch halted: must fully clear
  stopLatch.halted = true;
  ex.clear({ keepWaterBuoyancy: true });
  assert.equal(controls.get('jump'), undefined, 'stopLatch halted must perform full clearControlStates');
  stopLatch.halted = false;

  // Plain ex.clear() (final exit): must always fully clear
  ex.clear({ keepWaterBuoyancy: true });
  assert.equal(controls.get('jump'), true);
  ex.clear();
  assert.equal(controls.get('jump'), undefined, 'final ex.clear() must release jump');
  assert.ok(clearCalls >= 4);

  // Signal aborted: must fully clear even with keepWaterBuoyancy: true
  ac.abort();
  ex.clear({ keepWaterBuoyancy: true });
  assert.equal(controls.get('jump'), undefined, 'aborted signal must perform full clearControlStates');
});

test('Track D2c: shallow water-to-shore 1-block climb triggers jump even when onGround=true and holds jump past edge.y - 0.1', async () => {
  // Shallow water at x=0, y=62 (floor stone y=61); dry bank at x=1, y=63 (stone y=62)
  const shoreT = mkT(({ x, y }) => {
    if (x <= 0) return y <= 61 ? 'stone' : y === 62 ? 'water' : 'air';
    return y <= 62 ? 'stone' : 'air';
  });
  let now = 0;
  const controls = new Map();
  const jumpSamples = [];
  const pos = v3(0.7, 62.0, 0.5);
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: pos, velocity: v3(0, 0, 0), width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: true, isInWater: true },
    entities: {},
    jumpQueued: false,
    inventory: { slots: [] },
    setControlState: (k, v) => controls.set(k, v),
    clearControlStates: () => controls.clear(),
    lookAt: async () => {},
  });
  let ticks = 0;
  const host = {
    bot,
    terrain: shoreT,
    body: { epoch: 1, authoritativeCount: () => 0, authoritativeInventorySeq: () => 0 },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      ticks++;
      jumpSamples.push({ tick: ticks, y: pos.y, onGround: bot.entity.onGround, jump: controls.get('jump') === true });
      // Simulate slow 1-block climb out of water (~1000ms = 20 ticks, past the 800ms dry stall window)
      if (controls.get('jump')) {
        if (ticks === 1) {
          pos.y = 62.95; // Critically: >= edge.y - 0.1 (62.90) while still below 63.0!
          bot.entity.onGround = false;
        } else if (ticks >= 20) {
          pos.x = 1.5;
          pos.y = 63.0;
          bot.entity.onGround = true;
          bot.entity.isInWater = false;
        }
      }
    },
    dimension: () => 'overworld',
    rawBlock: () => null,
    useDoor: () => {},
  };
  const ex = new Executor(host, routeSpec({ mode: 'safe' }), { epoch: 1, dimension: 'overworld', guard() {} }, { broken: 0, placed: 0, opened: 0 });
  const ok = await ex.motion.travel(
    { x: 1, y: 63, z: 0, medium: 'ground', motion: 'jump' },
    { x: 0, y: 62, z: 0, medium: 'water' },
  );
  assert.equal(ok, true, 'shallow water-to-shore 1-block climb must succeed without stalling at 800ms');
  assert.equal(jumpSamples[0]?.jump, true, 'must trigger jump on tick 1 even when onGround=true in shallow water');
  assert.equal(jumpSamples[1]?.jump, true, 'must keep holding jump at y=62.95 (must not release at edge.y - 0.1)');
});

test('Track D3: Tier 10 drowning direct vertical float-up surfaces immediately when water column is clear & water-and-boat exports intact', async () => {
  assert.equal(typeof classifyUnderwaterBreathBlock, 'function');
  assert.equal(typeof isMagmaColumnHazard, 'function');

  // Deep water column x=0, z=0: floor y=55, water y=56..62, air y>=63
  const colT = mkT(({ y }) => (y <= 55 ? 'stone' : y <= 62 ? 'water' : 'air'));
  let now = 0;
  const controls = new Map();
  let jumpTicks = 0;
  const pos = v3(0.5, 58.0, 0.5);
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: pos, velocity: v3(0, 0, 0), width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: false, isInWater: true, oxygenLevel: 4 },
    entities: {},
    oxygenLevel: 4,
    game: { dimension: 'overworld' },
    jumpQueued: false,
    inventory: { slots: [] },
    setControlState: (k, v) => controls.set(k, v),
    clearControlStates: () => controls.clear(),
    lookAt: async () => {},
  });
  const host = {
    bot,
    terrain: colT,
    body: { epoch: 1, ownOxygenLevel: () => bot.oxygenLevel, authoritativeCount: () => 0, authoritativeInventorySeq: () => 0 },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (controls.get('jump')) {
        jumpTicks++;
        pos.y = Math.min(62.4, pos.y + 0.5);
        bot.entity.velocity.y = 0.2;
      }
      if (colT.breathable({ x: pos.x, y: pos.y + 1.62, z: pos.z })) {
        bot.oxygenLevel = 20;
        bot.entity.oxygenLevel = 20;
      }
    },
    dimension: () => 'overworld',
    rawBlock: () => null,
    useDoor: () => {},
  };
  // Pass an intentionally unreachable/stale lateral route to prove direct vertical float-up runs FIRST
  const res = await runSelectedVitalExit(
    { epoch: 1, stopGeneration: 0 },
    host,
    {
      escape: 'drowning',
      vitalPlan: {
        category: 'open_water_surface',
        exitKey: '0,62,0',
        regionKey: '0,3,0',
        stateSig: 's1',
        route: [{ x: 10, y: 62, z: 0, medium: 'water', motion: 'swim_horiz' }],
      },
    },
    { mode: 'safe' },
    { bot, epoch: 1, stopGeneration: 0, timeoutMs: 2500, guard() {} },
  );
  assert.equal(res.reached, true, `direct float-up must escape drowning: ${JSON.stringify(res)}`);
  assert.ok(jumpTicks > 0, 'direct float-up must hold jump');
  assert.ok(pos.y >= 61.5 && Math.abs(pos.x - 0.5) < 0.01, 'must float straight up without wandering sideways');
  assert.equal(controls.get('jump'), undefined, 'finally must clear jump control');
});

test('Track E1: dry/safe prefix requires net tail progress and rejects walled-off dead-end cul-de-sac', async () => {
  const flatT = mkT(({ y }) => (y <= 63 ? 'stone' : 'air'));
  const anc = { x: 0, y: 64, z: 0, medium: 'ground' };
  const root = { key: '0,64,0:ground', data: anc, parent: null, g: 0, h: 10, prefixable: true, unwritten: true };
  // Sideways/backwards dry node with h=11 >= startH=10 (no net progress!)
  const noProgNode = {
    key: '-1,64,0:ground',
    parent: root,
    g: 250,
    h: 11,
    prefixable: true,
    unwritten: true,
    data: { from: anc, x: -1, y: 64, z: 0, medium: 'ground', motion: 'walk', cost: 250, toBreak: [], toPlace: [], toUse: [] },
  };
  const seg = evaluatePrefixSegment(noProgNode, { kind: 'loaded_entrance' }, {
    anchored: anc,
    spec: { maxDropDown: 3 },
    moves: { terrain: flatT, brakingSafe: () => true, landingSafe: () => true },
    h: (p) => Math.abs(10 - p.x),
    startH: 10,
    searchPath,
  });
  assert.equal(seg, null, 'dry/safe prefix without net tail progress (h(tail) >= startH - 0.1) must be rejected');

  // U-shaped cul-de-sac: start (0,64,0), goal (12,64,0), corridor x=0..4 z=0 walled off at x=5 and z=±1 for x=1..5
  const culT = mkT(({ x, y, z }) => {
    if (y <= 63) return 'stone';
    if (y >= 66) return 'air';
    // Wall enclosing dead-end pocket at x=1..5, z=0
    if (x === 5 && z >= -1 && z <= 1) return 'stone';
    if (x >= 1 && x <= 5 && (z === -1 || z === 1)) return 'stone';
    // Also block going around until z=±4 to trigger search_budget / prefix decision
    if (x === 5 && Math.abs(z) <= 3) return 'stone';
    return 'air';
  });
  const culGoal = navigationGoal(Goals.stand(p3(12, 64, 0)), culT);
  const culMv = mkMv(culT, { mode: 'safe', allowParkour: false, allowWater: false }, { goal: culGoal });
  let clockMs = 0;
  const planner = new TripPlanner({
    spec: routeSpec({ mode: 'safe', allowParkour: false, allowWater: false, firstSegmentMs: 1, searchTimeoutMs: 40 }),
    timing: mkTiming(),
    now: () => clockMs,
    guard() {},
  });
  // Force search to expand the pocket (1..4,0) and hit wall before prefix fires
  let calls = 0;
  planner.clock = () => {
    calls++;
    if (calls > 25) clockMs += 5;
    return clockMs;
  };
  const res = await planner.plan(startMove({ x: 0, y: 64, z: 0, medium: 'ground' }, 0, 0), culMv, culGoal, { prefix: true });
  if (res.kind === 'prefix' && res.path?.length) {
    const tail = res.path.at(-1);
    assert.ok(!(tail.z === 0 && tail.x >= 3 && tail.x <= 4), `must not commit dry prefix into closed dead-end pocket (tail=${JSON.stringify(tail)})`);
  }
});

test('Track E2: RegionGraph filters false coarse portals spanning a river or cliff via midpoint walkability check', () => {
  // Chunk (0,0) center (8,8) is dry stone y=64, seam (15,8) is dry stone y=64,
  // but columns x=10..13 are a 4-block-wide river (water at y=63, air at y>=64)!
  const riverSplitT = mkT(({ x, y }) => {
    if (x >= 10 && x <= 13) return y <= 60 ? 'stone' : y <= 63 ? 'water' : 'air';
    return y <= 63 ? 'stone' : 'air';
  });
  const rg = new RegionGraph();
  rg.indexLoadedSurface(riverSplitT, { x: 2, y: 64, z: 8, medium: 'ground' }, { x: 24, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  const riverHint = rg.routeHint({ x: 2, y: 64, z: 8, medium: 'ground' }, { x: 24, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  assert.equal(riverHint, null, 'coarse surface portal must NOT link across a river between center and seam');

  // Deep cliff chasm at x=10..13 (y=50 floor while banks are y=64)
  const cliffSplitT = mkT(({ x, y }) => {
    if (x >= 10 && x <= 13) return y <= 49 ? 'stone' : 'air';
    return y <= 63 ? 'stone' : 'air';
  });
  const rg2 = new RegionGraph();
  rg2.indexLoadedSurface(cliffSplitT, { x: 2, y: 64, z: 8, medium: 'ground' }, { x: 24, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  const cliffHint = rg2.routeHint({ x: 2, y: 64, z: 8, medium: 'ground' }, { x: 24, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  assert.equal(cliffHint, null, 'coarse surface portal must NOT link across a deep cliff chasm');

  // Continuous flat ground MUST still produce a valid multi-hop routeHint
  const flatT = mkT(({ y }) => (y <= 63 ? 'stone' : 'air'));
  const rg3 = new RegionGraph();
  rg3.indexLoadedSurface(flatT, { x: 2, y: 64, z: 8, medium: 'ground' }, { x: 40, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  const flatHint = rg3.routeHint({ x: 2, y: 64, z: 8, medium: 'ground' }, { x: 40, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  assert.ok(flatHint && flatHint.hops >= 2, 'valid walkable flat ground must still yield multi-hop routeHint');
});

test('Track E3: TripMemory TTL decay, NavigationMovements recent-visit soft penalty, GlobalOscillationWatchdog 4-8 cycles & 1-block shift & 0.1m jitter', () => {
  // 1. TripMemory reason + TTL decay
  let tNow = 1000;
  const mem = new TripMemory({ now: () => tNow });
  mem.scope(1, 'overworld');
  const a = { x: 0, y: 64, z: 0, medium: 'ground' };
  const b = { x: 1, y: 64, z: 0, medium: 'ground' };
  mem.remember(a, b, 'sig1', undefined, 'g1', null, 'blocked_entity');
  assert.equal(mem.has(a, b, 'sig1', 'g1'), true, 'blocked_entity edge should be suppressed immediately');
  tNow += 5000;
  assert.equal(mem.has(a, b, 'sig1', 'g1'), false, 'blocked_entity edge must expire after short TTL');

  // 2. NavigationMovements recent-visit soft cost penalty
  const flatT = mkT(({ y }) => (y <= 63 ? 'stone' : 'air'));
  const goal = navigationGoal(Goals.stand(p3(10, 64, 0)), flatT);
  const recentVisits = new Map([['1,64,0', 2]]);
  const mv = mkMv(flatT, { mode: 'safe', allowParkour: false }, { goal, recentVisits });
  const from = mv.initial(startMove({ x: 2, y: 64, z: 0, medium: 'ground' }, 0, 0));
  const edges = [...mv.neighbors(from)].filter(Boolean);
  const backVisited = edges.find((e) => e.x === 1 && e.y === 64 && e.z === 0);
  const forwardFresh = edges.find((e) => e.x === 3 && e.y === 64 && e.z === 0);
  assert.ok(backVisited && forwardFresh, 'both visited and fresh neighbors must remain traversable (soft penalty)');
  assert.ok(backVisited.cost >= forwardFresh.cost + 500, `recently visited cell (${backVisited.cost}) must carry soft penalty over fresh cell (${forwardFresh.cost})`);

  // 3. GlobalOscillationWatchdog: 0.1-block target jitter must NOT reset stagnantRounds
  const gowJitter = new GlobalOscillationWatchdog({ maxStagnantRounds: 4 });
  gowJitter.record({ x: 0, y: 64, z: 0, medium: 'ground' }, 10.0, 0);
  const j1 = gowJitter.record({ x: 1, y: 64, z: 0, medium: 'ground' }, 9.9, 0); // only 0.1 improvement!
  assert.equal(j1.stagnantRounds, 1, '0.1-block h micro-shift must NOT reset stagnantRounds to 0');

  // 4. GlobalOscillationWatchdog: 4-cell cycle (A->B->C->D->A->B->C->D)
  const gow4 = new GlobalOscillationWatchdog({ maxStagnantRounds: 10 });
  const loop4 = [p3(0, 64, 0), p3(1, 64, 0), p3(1, 64, 1), p3(0, 64, 1)];
  let r4;
  for (let i = 0; i < 8; i++) r4 = gow4.record({ ...loop4[i % 4], medium: 'ground' }, 10, 0);
  assert.equal(r4.oscillating, true, 'must detect 4-cell loop');

  // 5. GlobalOscillationWatchdog: 6-cell cycle (4-8 range)
  const gow6 = new GlobalOscillationWatchdog({ maxStagnantRounds: 12 });
  const loop6 = [p3(0, 64, 0), p3(1, 64, 0), p3(2, 64, 0), p3(2, 64, 1), p3(1, 64, 1), p3(0, 64, 1)];
  let r6;
  for (let i = 0; i < 12; i++) r6 = gow6.record({ ...loop6[i % 6], medium: 'ground' }, 10, 0);
  assert.equal(r6.oscillating, true, 'must detect 6-cell loop');

  // 6. GlobalOscillationWatchdog: 1-block shifted back-and-forth ((0,0)->(3,0)->(0,1)->(3,1))
  const gowShift = new GlobalOscillationWatchdog({ maxStagnantRounds: 10 });
  const shifted = [p3(0, 64, 0), p3(3, 64, 0), p3(0, 64, 1), p3(3, 64, 1)];
  let rShift;
  for (const pt of shifted) rShift = gowShift.record({ ...pt, medium: 'ground' }, 10, 0);
  assert.equal(rShift.oscillating, true, 'must detect 1-block shifted back-and-forth oscillation');

  // 7. Monotonic sideways wall-hugging must NOT false-trigger shifted oscillation
  const gowWalk = new GlobalOscillationWatchdog({ maxStagnantRounds: 10 });
  let rWalk;
  for (let z = 0; z < 6; z++) rWalk = gowWalk.record({ x: 0, y: 64, z, medium: 'ground' }, 10, 0);
  assert.equal(rWalk.oscillating, false, 'monotonic sideways travel around wall must not false-trigger');
});

test('Track E3b: NavigationEngine remembers failed exit even after ex.recover() side-steps > 0.08m', async () => {
  // Two-lane corridor (z=0 and z=1) from x=0 to x=3; we force edge (0,64,0)->(1,64,0) to stick once,
  // and ex.recover() shifts pose by 0.15m within the same cell. Next replan MUST have remembered (0,64,0)->(1,64,0) in TripMemory!
  const corrT = mkT(({ x, y, z }) => {
    if (z < 0 || z > 1 || x < 0 || x > 3) return 'bedrock';
    return y <= 63 ? 'stone' : 'air';
  });
  let now = 0;
  const pos = v3(0.5, 64, 0.5);
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: pos, velocity: v3(0, 0, 0), width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: true, isInWater: false, yaw: 0 },
    entities: {},
    jumpQueued: false,
    inventory: { slots: [] },
    setControlState() {},
    clearControlStates() {},
    lookAt: async () => {},
  });
  const mem = new TripMemory({ now: () => now });
  let recoverCalled = false;
  const host = {
    bot,
    terrain: corrT,
    body: { epoch: 1, authoritativeCount: () => 0, authoritativeInventorySeq: () => 0 },
    memory: mem,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      // On first attempt moving from (0,64,0) toward (1,64,0), stay stuck until StallDetector fires;
      // during recover() (which sleeps 100ms), shift slightly > 0.08m.
      if (ms === 100) {
        recoverCalled = true;
        pos.z = 0.62; // > 0.08m displacement from 0.5!
      }
    },
    dimension: () => 'overworld',
    rawBlock: () => null,
    useDoor: () => {},
  };
  const engine = new NavigationEngine(host);
  const res = await engine.run(Goals.stand(p3(1, 64, 0)), { mode: 'safe', allowParkour: false, allowWater: false }, { epoch: 1, timeoutMs: 4000 });
  assert.equal(res.reached, false);
  assert.equal(recoverCalled, true, 'ex.recover() must have been invoked');
  assert.ok(mem.edges.size >= 1, 'ex.recover() side-stepping > 0.08m must STILL call rememberFailedExit into TripMemory');
  const firstEntry = [...mem.edges.values()][0];
  assert.equal(firstEntry.reason, 'stuck', 'remembered edge must record stuck failure reason');
});

test('Track E4a: JourneyOrchestrator snaps water relay to surface/shore, resumes on interrupted when not cancelled, and catches cross-leg oscillation', async () => {
  // 1. Wide river: dry banks at x<=5 and x>=100, deep water at x=6..99 (water y=58..62, bed y=57).
  // Start at (0, 63, 0), target at (120, 63, 0). Mid-river relay (~x=60) must snap to water surface y=62 (NOT riverbed y=57 or arbitrary air).
  const wideRiverT = mkT(({ x, y }) => {
    if (x <= 5 || x >= 100) return y <= 62 ? 'stone' : 'air';
    if (y <= 57) return 'stone';
    if (y <= 62) return 'water';
    return 'air';
  });
  const recordedRelays = [];
  let curPos = p3(0.5, 63, 0.5);
  const orchWater = new JourneyOrchestrator({
    getPos: () => ({ ...curPos }),
    getEpoch: () => 1,
    getTerrain: () => wideRiverT,
    runLeg: async (legArgs) => {
      recordedRelays.push(legArgs.to);
      curPos = { ...legArgs.to };
      return { reached: true, pos: { ...curPos }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  // Target y=58 underwater-level average so rawRelay.y would be 60 (underwater!) unless snapped to water surface y=62
  await orchWater.execute({ to: p3(120, 58, 0), range: 1.5, route: 'safe' }, { epoch: 1 });
  assert.ok(recordedRelays.length >= 2);
  assert.equal(recordedRelays[0].y, 62, `mid-river relay must snap to breathable water surface y=62, got ${JSON.stringify(recordedRelays[0])}`);

  // 2. Resume on reason === 'interrupted' when outer signal is NOT aborted and epoch unchanged
  let intCalls = 0;
  let intNow = 1000;
  const ac = new AbortController();
  const orchInt = new JourneyOrchestrator({
    getPos: () => p3(0.5, 64, 0.5),
    getEpoch: () => 1,
    now: () => intNow,
    runLeg: async () => {
      intCalls++;
      intNow += 250;
      if (intCalls <= 2) {
        return { reached: false, reason: 'interrupted', pos: p3(0.5, 64, 0.5), edits: { broken: 0, placed: 0, opened: 0 } };
      }
      return { reached: true, reason: null, pos: p3(20, 64, 0), edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  const resInt = await orchInt.execute({ to: p3(20, 64, 0), range: 1.5, route: 'safe' }, { epoch: 1, signal: ac.signal });
  assert.equal(resInt.reached, true, 'transient interrupted without outer abort/epoch change must resume journey');
  assert.equal(intCalls, 3);

  // 3. True cancel (outer signal aborted during leg) MUST NOT resume
  const ac2 = new AbortController();
  let cancelCalls = 0;
  const orchCancel = new JourneyOrchestrator({
    getPos: () => p3(0.5, 64, 0.5),
    getEpoch: () => 1,
    runLeg: async () => {
      cancelCalls++;
      ac2.abort();
      return { reached: false, reason: 'interrupted', pos: p3(0.5, 64, 0.5), edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  const resCancel = await orchCancel.execute({ to: p3(20, 64, 0), range: 1.5, route: 'safe' }, { epoch: 1, signal: ac2.signal });
  assert.equal(resCancel.reached, false);
  assert.equal(resCancel.reason, 'interrupted');
  assert.equal(cancelCalls, 1, 'truly aborted journey must stop immediately');

  // 4. Cross-leg oscillation detection & legCtx history passing
  const seenContexts = [];
  let oscPos = p3(0, 64, 0);
  let oscLeg = 0;
  const orchOsc = new JourneyOrchestrator({
    getPos: () => ({ ...oscPos }),
    getEpoch: () => 1,
    runLeg: async (_legArgs, legCtx) => {
      seenContexts.push(legCtx);
      oscLeg++;
      // Ping-pong across legs between x=2 and x=0 while claiming reached on intermediate relay
      oscPos = oscLeg % 2 === 1 ? p3(2, 64, 0) : p3(0, 64, 0);
      return { reached: true, pos: { ...oscPos }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  const resOsc = await orchOsc.execute({ to: p3(120, 64, 0), range: 1.5, route: 'safe' }, { epoch: 1 });
  assert.equal(resOsc.reached, false);
  assert.ok(seenContexts.length >= 2 && seenContexts[0].oscillation && seenContexts[0].oscillation === seenContexts[1].oscillation,
    'JourneyOrchestrator must pass shared oscillation history across legs');
  assert.ok(seenContexts[0].recentVisits && seenContexts[0].recentVisits === seenContexts[1].recentVisits,
    'JourneyOrchestrator must pass shared recentVisits map across legs');
});

test('Track E4b: PickupController caps 0.25m water-drift resets to prevent infinite chasing in circles', async () => {
  let now = 1000;
  const drop = {
    id: 55,
    name: 'item',
    isValid: true,
    position: v3(3.0, 62.2, 0.5),
    velocity: v3(0.1, 0, 0),
    metadata: [],
  };
  const bot = Object.assign(new EventEmitter(), {
    entity: { id: 1, position: v3(0.5, 63, 0.5), width: 0.6, height: 1.8 },
    entities: { 55: drop },
    _client: new EventEmitter(),
  });
  let navCalls = 0;
  const ctrl = createPickupController({
    bot,
    clock: () => now,
    blockedCooldownMs: 800,
    runNavigation: async () => {
      navCalls++;
      now += 100;
      // Simulate flowing water drifting the drop 0.35m each attempt (always > 0.25m)
      drop.position = v3(drop.position.x + 0.35, 62.2, 0.5);
      return { reached: false, reason: 'no_path', dispatched: true, effects: 'confirmed' };
    },
  });
  const res = await ctrl.pickup({ entityId: 55, timeoutMs: 30_000, radius: 20 });
  assert.equal(res.status, 'blocked');
  assert.ok(navCalls <= 5, `must cap drift resets and stop chasing unreachable water-drifting drop (got ${navCalls} navCalls)`);
});
