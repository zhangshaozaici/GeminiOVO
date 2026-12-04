import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { SectionIndex } from '../../dist/body/world-query/section-index.js';
import {
  Goals,
  JourneyOrchestrator,
  NavigationEngine,
  NavigationMovements,
  TerrainView,
  routeSpec,
} from '../../dist/body/navigation/index.js';
import {
  SC_BIT_AIR,
  SC_BIT_CACHED,
  SC_BIT_FULL_BLOCK,
  SC_BIT_HAZARD,
  SC_BIT_LOADED,
  SC_BIT_PASSABLE,
  SC_BIT_SOLID_FLOOR,
  SC_BIT_WATER,
  SubchunkCache,
  cell,
  subchunkKey,
} from '../../dist/body/navigation/terrain.js';
import { NavEdge } from '../../dist/body/navigation/movements.js';
import { finishMacro } from '../../dist/body/navigation/vertical-moves.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { Executor } from '../../dist/body/navigation/executor.js';
import { routeDominates } from '../../dist/body/navigation/stance-graph.js';
import { RegionGraph } from '../../dist/body/navigation/region-graph.js';
import { startMove } from '../../dist/body/navigation/movements.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';

const require = createRequire(import.meta.url);
const mcData = minecraftData('1.20.1');
const Block = require('prismarine-block')('1.20.1');
const { Physics, PlayerState } = require('prismarine-physics');
const ChunkColumn = require('prismarine-chunk')('1.20.1');
const World = require('prismarine-world')('1.20.1');

const v = (x, y = 64, z = 0) => new Vec3(x, y, z);
const p3 = (x, y = 64, z = 0) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const timing = () => ({ cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 });
const mkControls = () => Object.fromEntries(['forward', 'back', 'left', 'right', 'sneak', 'jump', 'sprint'].map((k) => [k, false]));

function buildTestWorld(cxRange = [0, 1], czRange = [0, 1], defaultFloorY = 63) {
  const minY = -64, worldHeight = 384;
  const asyncWorld = new World(() => null, null, 0);
  const worldSync = asyncWorld.sync;
  const stoneId = mcData.blocksByName.stone.defaultState;
  const airId = mcData.blocksByName.air.defaultState;
  const waterId = mcData.blocksByName.water.defaultState;
  const lavaId = mcData.blocksByName.lava.defaultState;

  for (let cx = cxRange[0]; cx <= cxRange[1]; cx++) {
    for (let cz = czRange[0]; cz <= czRange[1]; cz++) {
      const col = new ChunkColumn({ minY, worldHeight });
      for (let lx = 0; lx < 16; lx++) {
        for (let lz = 0; lz < 16; lz++) {
          for (let y = 0; y <= defaultFloorY; y++) {
            col.setBlockStateId(new Vec3(lx, y, lz), stoneId);
          }
          for (let y = defaultFloorY + 1; y < defaultFloorY + 8; y++) {
            col.setBlockStateId(new Vec3(lx, y, lz), airId);
          }
        }
      }
      worldSync.setColumn(cx, cz, col, false);
    }
  }
  return { worldSync, minY, worldHeight, stoneId, airId, waterId, lavaId };
}

// 1. TerrainView SubchunkCache
test('TerrainView SubchunkCache persistence, SectionIndex rev invalidation, fence/overlay precedence and mock isolation', () => {
  const { worldSync, minY, worldHeight, stoneId, airId, waterId, lavaId } = buildTestWorld([0, 0], [0, 0]);
  const sectionIndex = new SectionIndex();
  const fencedSet = new Set();

  const tv = new TerrainView(
    { world: worldSync, game: { dimension: 'overworld', minY, height: worldHeight } },
    mcData,
    {
      sectionIndex,
      isNavBlocked: (k) => fencedSet.has(k),
    }
  );
  assert.ok(tv.subchunkCache instanceof SubchunkCache);

  // Set water and lava to test flag bitmask
  const col0 = worldSync.getColumn(0, 0);
  col0.setBlockStateId(new Vec3(2, 64, 2), waterId);
  col0.setBlockStateId(new Vec3(3, 64, 3), lavaId);

  const snap1 = tv.cached();
  const bStone = snap1.at(p3(1, 63, 1));
  const bAir = snap1.at(p3(1, 64, 1));
  const bWater = snap1.at(p3(2, 64, 2));
  const bLava = snap1.at(p3(3, 64, 3));
  assert.equal(bStone.name, 'stone');
  assert.equal(bAir.name, 'air');
  assert.equal(bWater.isWaterVolume, true);
  assert.equal(bLava.isHazard, true);
  assert.equal(snap1.hasRead(p3(1, 63, 1)), true);
  assert.equal(snap1.hasRead(p3(5, 64, 5)), false);

  // Check SubchunkCache entry bitflags directly
  const entry = tv.subchunkCache.getEntry(0, 3, 0);
  assert.ok(entry);
  const idxStone = ((63 & 15) << 8) | ((1 & 15) << 4) | (1 & 15);
  assert.equal((entry.flags[idxStone] & (SC_BIT_CACHED | SC_BIT_LOADED | SC_BIT_SOLID_FLOOR | SC_BIT_FULL_BLOCK)),
    SC_BIT_CACHED | SC_BIT_LOADED | SC_BIT_SOLID_FLOOR | SC_BIT_FULL_BLOCK);
  const entry4 = tv.subchunkCache.getEntry(0, 4, 0);
  assert.ok(entry4);
  const idxAir = ((64 & 15) << 8) | ((1 & 15) << 4) | (1 & 15);
  assert.equal((entry4.flags[idxAir] & (SC_BIT_CACHED | SC_BIT_LOADED | SC_BIT_AIR | SC_BIT_PASSABLE)),
    SC_BIT_CACHED | SC_BIT_LOADED | SC_BIT_AIR | SC_BIT_PASSABLE);
  const idxWater = ((64 & 15) << 8) | ((2 & 15) << 4) | (2 & 15);
  assert.ok((entry4.flags[idxWater] & SC_BIT_WATER) !== 0);
  const idxLava = ((64 & 15) << 8) | ((3 & 15) << 4) | (3 & 15);
  assert.ok((entry4.flags[idxLava] & SC_BIT_HAZARD) !== 0);

  // Persistent hit across two cached() snapshots
  const hitsBefore = tv.subchunkCache.hits;
  const snap2 = tv.cached();
  assert.equal(snap2.at(p3(1, 63, 1)), bStone);
  assert.ok(tv.subchunkCache.hits > hitsBefore);

  // SectionIndex column rev invalidation discards stale subchunk entry
  col0.setBlockStateId(new Vec3(4, 64, 4), stoneId);
  sectionIndex.invalidatePos(p3(4, 64, 4));
  const snap3 = tv.cached();
  assert.equal(snap3.at(p3(4, 64, 4)).name, 'stone');

  // TerrainView.invalidatePos invalidation
  col0.setBlockStateId(new Vec3(4, 64, 4), airId);
  tv.invalidatePos(p3(4, 64, 4));
  const snap4 = tv.cached();
  assert.equal(snap4.at(p3(4, 64, 4)).name, 'air');

  // Write-fence / nav-block precedence: fenced must NOT pollute persistent SubchunkCache
  fencedSet.add('6,64,6');
  const snap5 = tv.cached();
  assert.equal(snap5.at(p3(6, 64, 6)).fenced, true);
  assert.equal(snap5.hasRead(p3(6, 64, 6)), true);
  fencedSet.delete('6,64,6');
  const snap6 = tv.cached();
  assert.equal(snap6.at(p3(6, 64, 6)).fenced, false);
  assert.equal(snap6.at(p3(6, 64, 6)).name, 'air');

  // withChanges overlay precedence above SubchunkCache
  const edited = snap6.withChanges(new Map([['1,64,1', tv.describe('stone')]]));
  assert.equal(edited.at(p3(1, 64, 1)).name, 'stone');
  assert.equal(snap6.at(p3(1, 64, 1)).name, 'air');

  // Synthetic rawBlock mock isolation: no persistent subchunkCache across cached() calls
  let wallOn = false;
  const synth = new TerrainView({
    rawBlock: ({ x, y, z }) => (y <= 63 ? 'stone' : (wallOn && x === 2 && y === 64 && z === 0 ? 'stone' : 'air')),
  });
  assert.equal(synth.subchunkCache, null);
  const s1 = synth.cached();
  assert.equal(s1.at(p3(2, 64, 0)).name, 'air');
  wallOn = true;
  const s2 = synth.cached();
  assert.equal(s2.at(p3(2, 64, 0)).name, 'stone');
  // s1 stays isolated
  assert.equal(s1.at(p3(2, 64, 0)).name, 'air');
});

// 2. Wilderness two-phase search + tool durability quantization + maxBucket=2
test('Wilderness two-phase search (35ms dry fast pass + 1.8x detour), tool durability quantization, and maxBucket=2', async () => {
  const policy = new BlockWritePolicy();

  // Case A: Dry path exists with cost <= 1.8x baseline -> Phase 1 adopts dry route directly (passes === 1)
  {
    const tv = new TerrainView({
      rawBlock: ({ x, y, z }) => {
        if (y <= 63) return 'stone';
        if (x === 4 && z === 0 && y >= 64 && y <= 66) return 'stone'; // 1-block obstacle, easy 1-step side detour
        return 'air';
      },
    }).cached();
    const spec = routeSpec({ mode: 'wilderness', maxBreak: 8, maxPlace: 4, searchTimeoutMs: 450 });
    const goal = navigationGoal(Goals.within(p3(8, 64, 0), 0.5), tv);
    const moves = new NavigationMovements({
      terrain: tv, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
      scaffold: 'cobblestone', scaffoldCount: 16, hasTool: () => true, miningCost: () => 450,
    });
    let simMs = 0;
    const simClock = () => (simMs += 0.05);
    const planner = new TripPlanner({ spec, timing: timing(), now: simClock, guard() {} });
    planner.clock = simClock;
    const plan = await planner.plan(startMove(p3(0, 64, 0), spec.maxBreak, spec.maxPlace), moves, goal);
    assert.equal(plan.kind, 'goal');
    assert.equal(plan.dry, true);
    assert.equal(plan.passes, 1);
  }

  // Case B: No dry path (sealed stone wall) -> Phase 1 yields to Phase 2 editable search (passes === 2)
  {
    const tv = new TerrainView({
      rawBlock: ({ x, y, z }) => {
        if (y <= 63) return 'stone';
        if (x === 3 && Math.abs(z) <= 20 && y >= 64 && y <= 70) return 'stone'; // full wall across Z
        return 'air';
      },
    }).cached();
    const spec = routeSpec({ mode: 'wilderness', maxBreak: 8, maxPlace: 4, searchTimeoutMs: 450 });
    const goal = navigationGoal(Goals.within(p3(6, 64, 0), 0.5), tv);
    const moves = new NavigationMovements({
      terrain: tv, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
      scaffold: 'cobblestone', scaffoldCount: 16, hasTool: () => true, miningCost: () => 250,
    });
    const planner = new TripPlanner({ spec, timing: timing(), now: () => performance.now(), guard() {} });
    const plan = await planner.plan(startMove(p3(0, 64, 0), spec.maxBreak, spec.maxPlace), moves, goal);
    assert.equal(plan.kind, 'goal');
    assert.equal(plan.dry, false);
    assert.ok(plan.edits.broken >= 2);
    assert.equal(plan.passes, 2);
  }

  // Case C: Long dry detour > 1.8x baseline -> Phase 2 finds cheaper editable shortcut (or falls back to dryFallback if Phase 2 fails)
  {
    const tv = new TerrainView({
      rawBlock: ({ x, y, z }) => {
        if (y <= 63) return 'stone';
        // Wall at x=3 from z=-6..6 (detour around z=7 adds >1.8x distance for start=0 -> goal=6)
        if (x === 3 && z >= -6 && z <= 6 && y >= 64 && y <= 70) return 'stone';
        return 'air';
      },
    }).cached();
    const spec = routeSpec({ mode: 'wilderness', maxBreak: 8, maxPlace: 0, searchTimeoutMs: 450 });
    const goal = navigationGoal(Goals.within(p3(6, 64, 0), 0.5), tv);
    const moves = new NavigationMovements({
      terrain: tv, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
      hasTool: () => true, miningCost: () => 120,
    });
    const planner = new TripPlanner({ spec, timing: timing(), now: () => performance.now(), guard() {} });
    const plan = await planner.plan(startMove(p3(0, 64, 0), spec.maxBreak, spec.maxPlace), moves, goal);
    assert.equal(plan.kind, 'goal');
    assert.equal(plan.passes, 2);
    assert.ok(plan.edits.broken >= 2);
  }

  // Tool durability quantization: high durability 199 vs 200 dominates, low durability 1 vs 2 stays exact
  const base = { y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 1, remainingDoors: 1 };
  assert.equal(
    routeDominates(
      { ...base, remainingTools: new Map([[1, 199]]) },
      { ...base, remainingTools: new Map([[1, 200]]) }
    ),
    true
  );
  assert.equal(
    routeDominates(
      { ...base, remainingTools: new Map([[1, 1]]) },
      { ...base, remainingTools: new Map([[1, 2]]) }
    ),
    false
  );
  assert.equal(
    routeDominates(
      { ...base, remainingTools: new Map([[1, 2]]) },
      { ...base, remainingTools: new Map([[1, 1]]) }
    ),
    true
  );

  // TripPlanner uses maxBucket = 2 for editable search
  const bucketCounts = new Map();
  const mockGoal = navigationGoal(Goals.within(p3(10, 64, 0), 0), new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }).cached());
  const mockMoves = {
    terrain: new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }).cached(),
    spec: routeSpec({ mode: 'wilderness', maxBreak: 4, maxPlace: 4, searchTimeoutMs: 250 }),
    initial: (s) => s,
    *neighbors(from) {
      if (from.x === 0) {
        // Offer 4 distinct non-dominated labels to the exact same stance (x:1, y:64, z:0)
        for (let i = 0; i < 4; i++) {
          yield {
            x: 1, y: 64, z: 0, medium: 'ground', from, cost: 200 + i * 10,
            remainingBreak: 4 - i, remainingBlocks: i, remainingDoors: 1,
            localEditSig: `variant_${i}`, changes: new Map([[`9,${64 + i},0`, { name: 'air', stateId: 0 }]]),
          };
        }
      } else if (from.x === 1) {
        const count = (bucketCounts.get('x1') ?? 0) + 1;
        bucketCounts.set('x1', count);
      }
    },
  };
  const mockPlanner = new TripPlanner({
    spec: mockMoves.spec,
    timing: timing(),
    now: () => performance.now(),
    guard() {},
  });
  await mockPlanner.plan(
    { x: 0, y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 4, remainingDoors: 1, localEditSig: '' },
    mockMoves,
    mockGoal
  );
  assert.ok((bucketCounts.get('x1') ?? 0) <= 2, `expected maxBucket=2 expansions at x=1, got ${bucketCounts.get('x1')}`);
});

// 3. Executor narrow invalidation + 4-edge lookahead + NavigationEngine 30ms local A* repair
test('Executor narrow invalidation, 4-edge execution lookahead, and NavigationEngine 30ms local A* repair', async () => {
  const cells = new Map();
  const tv = new TerrainView({
    rawBlock: (p) => {
      const c = cell(p);
      if (c.y <= 63) return 'stone';
      return cells.get(key(c)) ?? 'air';
    },
  });
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8 },
    entities: {},
    setControlState() {},
    clearControlStates() {},
  });
  const ex = new Executor({ bot, terrain: tv, body: {}, dimension: () => 'overworld', now: () => 0 }, routeSpec('safe'), { epoch: 1, guard() {} }, { broken: 0, placed: 0, opened: 0 });
  const snap = tv.cached();
  // Read (0,64,0) in chunk (0,0) and unloaded check at (16,64,0)
  snap.at(p3(0, 64, 0)); // stone/air loaded
  const seq0 = ex.changeSeq;

  // chunkColumnLoad outside unloadedColumns (chunk 0,0 is loaded, not in unloadedColumns) should NOT invalidate planning
  ex.invalidate(p3(0, 64, 0), true, true);
  assert.equal(ex.snapshotChanged({ seq: seq0, view: snap }), false);

  // Same stateId serverBlock on a read cell should NOT invalidate planning
  const airStateId = snap.at(p3(0, 64, 0)).stateId;
  ex.serverBlock({ pos: p3(0, 64, 0), stateId: airStateId });
  assert.equal(ex.snapshotChanged({ seq: seq0, view: snap }), false);

  // Different stateId serverBlock on a read cell DOES invalidate planning
  ex.serverBlock({ pos: p3(0, 64, 0), stateId: airStateId + 1 });
  assert.equal(ex.snapshotChanged({ seq: seq0, view: snap }), true);

  // Execution 4-edge lookahead ignores far-away block changes beyond 4 edges
  const longPath = Array.from({ length: 8 }, (_, idx) => ({
    x: idx + 1, y: 64, z: 0, medium: 'ground',
    from: { x: idx, y: 64, z: 0, medium: 'ground' },
  }));
  const execPlan = { seq: ex.changeSeq, view: snap, path: longPath, kind: 'goal' };
  // Change at x=7 (beyond 4 edges from index 0: edges [0..3] cover x=0..4, halo x <= 5)
  ex.invalidate(p3(7, 64, 0), false, false, 1);
  assert.equal(ex.snapshotChanged(execPlan, 0), false);
  // Once execution advances to fromIndex=3, x=7 enters the 4-edge lookahead window [3..7) -> halo covers x=7!
  assert.equal(ex.snapshotChanged(execPlan, 3), true);

  // NavigationEngine 30ms local A* repair around a mid-path blocked edge
  let ms = 0;
  const engCells = new Map();
  const engBot = new EventEmitter();
  const engControls = mkControls();
  const engEntity = { yaw: 0, pitch: 0, height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: true, effects: {}, position: v(0.5, 64, 0.5), velocity: v(0, 0, 0) };
  const rawEng = (p) => {
    const c = p.floored ? p.floored() : cell(p);
    const name = c.y <= 63 ? 'stone' : (c.x < 0 || c.x > 10 || Math.abs(c.z) > 4 || c.y >= 72 ? 'bedrock' : (engCells.get(key(c)) ?? 'air'));
    const b = Block.fromStateId(mcData.blocksByName[name].defaultState, 0);
    b.position = v(c.x, c.y, c.z);
    return b;
  };
  const engPhysics = Physics(mcData, { getBlock: rawEng });
  Object.assign(engBot, {
    entity: engEntity,
    entities: {},
    version: '1.20.1',
    registry: mcData,
    inventory: { slots: Array(46).fill(null) },
    quickBarSlot: 0,
    jumpTicks: 0,
    jumpQueued: false,
    food: 20,
    game: { dimension: 'overworld' },
    blockAt: rawEng,
    getControlState: (k) => engControls[k],
    setControlState: (k, b) => { engControls[k] = b; },
    clearControlStates: () => { for (const k in engControls) engControls[k] = false; },
    lookAt: (pt) => { engEntity.yaw = Math.atan2(engEntity.position.x - pt.x, engEntity.position.z - pt.z); },
    setQuickBarSlot: (n) => { engBot.quickBarSlot = n; },
    physics: engPhysics,
  });
  const engBody = Object.assign(new EventEmitter(), {
    epoch: 1,
    authoritativeCount: () => 0,
  });
  const engTerrain = new TerrainView(engBot, mcData);
  const policy = new BlockWritePolicy();
  const verifier = new PlacementVerifier(engBody, { timeoutMs: 12, digConfirmTimeoutMs: 12 });
  let wallInjected = false;
  const engHost = {
    bot: engBot,
    body: engBody,
    terrain: engTerrain,
    blockPolicy: policy,
    worldProfile: 'local',
    verifier,
    dimension: () => 'overworld',
    rawBlock: rawEng,
    now: () => ms,
    sleep: async (d) => {
      for (let n = 0; n < d; n += 50) {
        ms += 50;
        engPhysics.simulatePlayer(new PlayerState(engBot, engControls), { getBlock: rawEng }).apply(engBot);
        if (!wallInjected && engEntity.onGround && engEntity.position.x >= 1.2) {
          wallInjected = true;
          // Block (2,64,0) mid-trip -> triggers 'changed' on edge (1,64,0)->(2,64,0) and local A* repair around z=1!
          const stoneSid = mcData.blocksByName.stone.defaultState;
          engCells.set('2,64,0', 'stone');
          engCells.set('2,65,0', 'stone');
          engBody.emit('serverBlock', { epoch: 1, pos: p3(2, 64, 0), state: 'stone', stateId: stoneSid });
        }
        engBot.emit('physicsTick');
      }
    },
  };
  const engine = new NavigationEngine(engHost);
  let fullSearchStarts = 0;
  const res = await engine.run(
    Goals.stand(p3(5, 64, 0)),
    { mode: 'safe', maxBreak: 0, maxPlace: 0, allowSprint: false },
    { epoch: 1, guard() {}, onSearch: (ev) => { if (ev.status === 'started') fullSearchStarts++; } }
  );
  assert.equal(res.reached, true, JSON.stringify(res));
  assert.equal(wallInjected, true);
  assert.equal(fullSearchStarts, 1, 'local repair should splice without triggering a full replan');
  assert.equal(res.edits.broken, 0);
  assert.equal(res.edits.placed, 0);
});

// 4. RegionGraph 3D 16x16x16 subchunk precision invalidation + routeHint
test('RegionGraph 3D subchunk invalidation preserves sibling vertical subchunks and routeHint returns multi-hop waypoints', () => {
  const rg = new RegionGraph();
  const a = { x: 15, y: 20, z: 15, medium: 'ground' };
  const b = { x: 16, y: 21, z: 15, medium: 'ground' };
  const c = { x: 32, y: 22, z: 15, medium: 'ground' };
  rg.observe(a, b);
  rg.observe(b, c);

  // Sibling vertical subchunk in same column (cx=1, cz=0, secY=6 at y=100)
  const hiA = { x: 15, y: 100, z: 15, medium: 'ground' };
  const hiB = { x: 16, y: 101, z: 15, medium: 'ground' };
  rg.observe(hiA, hiB);

  const hint = rg.hint(a, c, () => 0, 1);
  assert.deepEqual(Object.keys(hint).sort(), ['from', 'kind', 'to']);
  assert.deepEqual(hint, { from: a, to: b, kind: 'ramp' });

  const route = rg.routeHint(a, c, () => 0, 1);
  assert.equal(route.hops, 2);
  assert.equal(route.waypoints.length, 2);
  assert.deepEqual(route.waypoints[0], { from: a, to: b, kind: 'ramp' });
  assert.deepEqual(route.waypoints[1], { from: b, to: c, kind: 'ramp' });

  // 3D invalidate at y=20 invalidates lower portal (a->b) but preserves upper subchunk (hiA->hiB)
  rg.invalidate({ x: 16, y: 20, z: 15 });
  assert.equal(rg.hint(a, c, () => 0, 1), null);
  assert.deepEqual(rg.hint(hiA, hiB, () => 0, 1), { from: hiA, to: hiB, kind: 'ramp' });

  // 1-block vertical seam invalidation at y=63 invalidates y=64 subchunk
  const sLow = { x: 15, y: 63, z: 15, medium: 'ground' };
  const sHigh = { x: 16, y: 64, z: 15, medium: 'ground' };
  rg.observe(sLow, sHigh);
  rg.invalidate({ x: 16, y: 63, z: 16 });
  assert.equal(rg.hint(sLow, sHigh, () => 0, 1), null);
});

// 5. Macro navigation 4 fixes
test('Macro fixes: overland gRef targets near, surface 5-point median ignores single pillar, JourneyOrchestrator relay snap, and conservative unreachable early-exit', async () => {
  // 5.1 overland gRef uses (overland.x, guideY, overland.z), not player feet
  const ovTerrain = new TerrainView({
    rawBlock: ({ x, y }) => {
      if (x >= 20 && y <= 75) return 'stone';
      if (x < 20 && y <= 63) return 'stone';
      return 'air';
    },
  }).cached();
  const ovGoal = navigationGoal(Goals.overland({ x: 30, z: 0 }), ovTerrain);
  let capturedGuideTarget = null;
  const ovMoves = {
    terrain: ovTerrain,
    spec: routeSpec('safe'),
    graph: {
      identify: (p) => {
        capturedGuideTarget = p;
        return p;
      },
    },
    initial: (s) => s,
    *neighbors(from) {
      if (from.x === 0) {
        yield { x: 1, y: 64, z: 0, medium: 'ground', from, cost: 200 };
      }
    },
  };
  const ovPlanner = new TripPlanner({ spec: ovMoves.spec, timing: timing(), now: () => performance.now(), guard() {} });
  assert.equal(ovGoal.guideY(p3(0, 64, 0), ovTerrain), 76);
  const ovPlan = await ovPlanner.plan(p3(0, 64, 0), ovMoves, ovGoal);
  assert.equal(ovPlan.kind, 'failure');
  assert.deepEqual(capturedGuideTarget, { x: 30, y: 76, z: 0 });

  // 5.2 surface 5-point cross sampling ignores single-column pillar overhead at (0, *, 0)
  const pillarTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 65) return 'stone';
      if (x === 0 && z === 0 && y <= 105) return 'stone'; // tall single-column pillar directly overhead
      return 'air';
    },
  }).cached();
  const surfGoal = Goals.surface({ minY: 64 });
  assert.equal(surfGoal.guideY(p3(0, 20, 0), pillarTerrain), 66);

  // 5.3 JourneyOrchestrator standable relay snapping
  const snapTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      // Solid mountain blocking straight-line midpoint around (20, 64, 0) while z=2 has a standable ledge
      if (x >= 17 && x <= 23 && Math.abs(z) <= 1 && y <= 70) return 'stone';
      return 'air';
    },
  });
  let legArgsCaptured = null;
  let orchPos = p3(0.5, 64, 0.5);
  const orch = new JourneyOrchestrator({
    getPos: () => ({ ...orchPos }),
    getTerrain: () => snapTerrain,
    runLeg: async (legArgs) => {
      if (!legArgsCaptured) legArgsCaptured = legArgs;
      orchPos = { ...legArgs.to };
      return { reached: true, pos: { ...orchPos }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  const snapRes = await orch.execute({ to: p3(40.5, 64, 0.5), route: 'safe' });
  assert.equal(snapRes.reached, true);
  assert.ok(legArgsCaptured);
  assert.equal(snapTerrain.surfaceAt(legArgsCaptured.to), Math.floor(legArgsCaptured.to.y));

  // 5.4 Conservative unreachable early-exit in safe mode vs unloaded preservation
  const sealedTerrain = new TerrainView({
    rawBlock: () => 'stone',
  }).cached();
  const policy = new BlockWritePolicy();
  const safeSpec = routeSpec({ mode: 'safe', maxBreak: 0, maxPlace: 0, searchTimeoutMs: 450 });
  const sealedGoal = navigationGoal(Goals.within(p3(20, 64, 0), 0.5), sealedTerrain);
  const sealedMoves = new NavigationMovements({
    terrain: sealedTerrain, spec: safeSpec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal: sealedGoal,
  });
  const sealedPlanner = new TripPlanner({ spec: safeSpec, timing: timing(), now: () => performance.now(), guard() {} });
  const sealedPlan = await sealedPlanner.plan(startMove(p3(0, 64, 0), 0, 0), sealedMoves, sealedGoal);
  assert.equal(sealedPlan.kind, 'failure');
  assert.equal(sealedPlan.reason, 'no_path');
  assert.equal(sealedPlan.expanded, 0);

  // Conservative edit_budget early-exit when maxBreak=1, maxPlace=0 and 3x3x3 around target is all solid rock
  const editSpec = routeSpec({ mode: 'safe', maxBreak: 1, maxPlace: 0, searchTimeoutMs: 450 });
  const editMoves = new NavigationMovements({
    terrain: sealedTerrain, spec: editSpec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal: sealedGoal,
    hasTool: () => true, miningCost: () => 250,
  });
  const editPlanner = new TripPlanner({ spec: editSpec, timing: timing(), now: () => performance.now(), guard() {} });
  const editPlan = await editPlanner.plan(startMove(p3(0, 64, 0), 1, 0), editMoves, sealedGoal);
  assert.equal(editPlan.kind, 'failure');
  assert.equal(editPlan.reason, 'edit_budget');
  assert.equal(editPlan.expanded, 0);

  // If ANY cell near target is unloaded (null), must NOT early-exit
  const partialUnloaded = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x === 21 && y === 64 && z === 0) return null; // unloaded cell near target
      if (y <= 63) return 'stone';
      if (x >= 18) return 'stone';
      return 'air';
    },
  }).cached();
  const uGoal = navigationGoal(Goals.within(p3(20, 64, 0), 0.5), partialUnloaded);
  const uMoves = new NavigationMovements({
    terrain: partialUnloaded, spec: safeSpec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal: uGoal,
  });
  const uPlanner = new TripPlanner({ spec: safeSpec, timing: timing(), now: () => performance.now(), guard() {} });
  const uPlan = await uPlanner.plan(startMove(p3(0, 64, 0), 0, 0), uMoves, uGoal);
  assert.equal(uPlan.kind, 'failure');
  assert.ok(uPlan.expanded > 0, 'unloaded boundary must not trigger conservative early-exit');
});

// 6. Hot-path regressions: NavEdge monomorphism, atXYZ monkey-patch safety, dynamic withChanges AABB, subchunkKey bounds, empty-fence fast path
test('Hot-path invariants: NavEdge prototype getters, atXYZ monkey-patch fallback, mutable withChanges AABB, subchunkKey 53-bit safety, and active-fence toggle', () => {
  // 6.1 subchunkKey 53-bit integer uniqueness at MC limits + out-of-range string fallback
  const kOrigin = subchunkKey(0, 0, 0);
  const kNeg = subchunkKey(-1, -4, -1);
  const kMaxMc = subchunkKey(1875000, 20, 1875000);
  const kMinMc = subchunkKey(-1875000, -4, -1875000);
  assert.equal(typeof kOrigin, 'number');
  assert.equal(typeof kNeg, 'number');
  assert.equal(typeof kMaxMc, 'number');
  assert.equal(typeof kMinMc, 'number');
  assert.ok(Number.isSafeInteger(kMaxMc) && Number.isSafeInteger(kMinMc));
  assert.equal(new Set([kOrigin, kNeg, kMaxMc, kMinMc]).size, 4);
  const kOut = subchunkKey(3000000, 0, 0);
  assert.equal(kOut, '3000000,0,0');

  // 6.2 atXYZ respects external .at monkey-patch (no silent bypass) and negative float floor
  const baseTv = new TerrainView({
    rawBlock: ({ x, y, z }) => (x === -1 && y === 63 && z === -1 ? 'obsidian' : y <= 63 ? 'stone' : 'air'),
  }).cached();
  assert.equal(baseTv.atXYZ(-0.5, 63.9, -0.1).name, 'obsidian');
  let patchedCalls = 0;
  const origAt = baseTv.at;
  baseTv.at = (p) => {
    patchedCalls++;
    if (Math.floor(p.x) === 2 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) return baseTv.describe('gold_block');
    return origAt(p);
  };
  assert.equal(baseTv.atXYZ(2, 64, 0).name, 'gold_block');
  assert.equal(patchedCalls, 1);

  // 6.3 mutable withChanges refreshes AABB when new entries are added outside initial box
  const rawTv = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }).cached();
  const mutChanges = new Map([['1,64,0', rawTv.describe('cobblestone')]]);
  const chView = rawTv.withChanges(mutChanges);
  assert.equal(chView.atXYZ(1, 64, 0).name, 'cobblestone');
  assert.equal(chView.atXYZ(5, 64, 0).name, 'air');
  mutChanges.set('5,64,0', rawTv.describe('oak_planks'));
  assert.equal(chView.atXYZ(5, 64, 0).name, 'oak_planks');

  // 6.4 hasActiveNavFences O(1) skip + hot transition to active fence mid-snapshot
  const fencedSet = new Set();
  let fenceChecks = 0;
  const fenceBase = new TerrainView(
    { rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') },
    undefined,
    {
      isNavBlocked: (k) => { fenceChecks++; return fencedSet.has(k); },
      hasActiveNavFences: () => fencedSet.size > 0,
    }
  );
  const fenceSnap = fenceBase.cached();
  assert.equal(fenceSnap.atXYZ(0, 64, 0).name, 'air');
  assert.equal(fenceChecks, 0, 'empty fence set must bypass per-cell isNavBlocked callback');
  fencedSet.add('0,64,0');
  assert.equal(fenceSnap.atXYZ(0, 64, 0).fenced, true);
  assert.equal(fenceChecks, 1, 'newly added fence must take effect immediately on live snapshot');

  // 6.5 NavEdge preserves ice, support, undefined medium, and finishMacro keeps prototype getters
  const policy = new BlockWritePolicy();
  const mv = new NavigationMovements({
    terrain: rawTv,
    spec: routeSpec({ mode: 'wilderness', maxBreak: 4, maxPlace: 4 }),
    blockPolicy: policy,
    worldProfile: 'local',
    dimension: 'overworld',
    goal: Goals.stand(p3(4, 64, 0)),
    scaffold: 'cobblestone',
    scaffoldCount: 16,
  });
  const start = mv.initial(startMove(p3(0, 64, 0), 4, 4));
  const diagJumpEdge = mv.edge(start, { x: 1, y: 65, z: 1, ice: true, support: p3(1, 64, 1) }, 'jump', 'jump', 500, { lazyBoxes: true });
  assert.ok(diagJumpEdge instanceof NavEdge);
  assert.equal(diagJumpEdge.medium, undefined);
  assert.equal(diagJumpEdge.ice, true);
  assert.deepEqual(diagJumpEdge.support, p3(1, 64, 1));
  assert.deepEqual(diagJumpEdge.requiredSupport, { medium: 'ground', landing: p3(1, 64, 1) });

  const macro = finishMacro(start, [diagJumpEdge], { outlet: p3(2, 65, 1) });
  assert.ok(Array.isArray(macro.boxes) && macro.boxes.length === 2);
  assert.equal(typeof macro.signature, 'string');
  assert.equal(macro.localEditSig, '');

  // 6.6 PlacementVerifier.hasActiveGeometryFences / hasActiveNavFences
  const fakeBody = Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld' });
  const verifier = new PlacementVerifier(fakeBody);
  assert.equal(verifier.hasActiveGeometryFences(), false);
  assert.equal(verifier.hasActiveNavFences(), false);
  verifier.markGeometryUncertain(p3(3, 64, 3), { epoch: 1, ttlMs: 5000 });
  assert.equal(verifier.hasActiveGeometryFences(), true);
  assert.equal(verifier.hasActiveNavFences(), true);
  verifier.dispose();

  // 6.7 cached() on a custom .at wrapper (e.g., parkour simulation / withChanges) respects custom .at without poisoning base subchunkCache
  const wrapBase = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') });
  const customOverlay = Object.create(wrapBase);
  customOverlay.at = (p) => (Math.floor(p.x) === 4 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0 ? wrapBase.describe(null) : wrapBase.at(p));
  const customCached = customOverlay.cached();
  assert.equal(customCached.at(p3(4, 64, 0)).loaded, false);
  assert.equal(customCached.atXYZ(4, 64, 0).loaded, false);
  const changedCached = wrapBase.withChanges(new Map([['3,64,0', wrapBase.describe('cobblestone')]])).cached();
  assert.equal(changedCached.atXYZ(3, 64, 0).name, 'cobblestone');

  // 6.8 SectionIndex retire:true unload on an unedited column must invalidate SubchunkCache (no 0 === 0 stale hit)
  const col = new ChunkColumn({ minY: -64, worldHeight: 384 });
  const stoneId = mcData.blocksByName.stone.defaultState;
  col.setBlockStateId(new Vec3(1, 64, 1), stoneId);
  const asyncW = new World(() => null, null, 0);
  const worldSync = asyncW.sync;
  worldSync.setColumn(0, 0, col, false);
  const secIndex = new SectionIndex(mcData, worldSync);
  const secTv = new TerrainView({ world: worldSync, game: { minY: -64, height: 384 } }, mcData, { sectionIndex: secIndex });
  const snap1 = secTv.cached();
  assert.equal(snap1.atXYZ(1, 64, 1).name, 'stone');
  worldSync.unloadColumn(0, 0);
  secIndex.invalidateColumn(0, 0, { retire: true });
  const snap2 = secTv.cached();
  assert.equal(snap2.atXYZ(1, 64, 1).loaded, false, 'unloaded unedited column must not hit stale 0===0 SubchunkCache');

  // 6.9 Custom opts.isNavBlocked must NOT inherit source.hasActiveNavFences() when opts.hasActiveNavFences is omitted
  const sourceWithEmptyFences = {
    rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air'),
    hasActiveNavFences: () => false,
  };
  const customFenceTv = new TerrainView(sourceWithEmptyFences, undefined, {
    isNavBlocked: (k) => k === '7,64,0',
  }).cached();
  assert.equal(customFenceTv.atXYZ(7, 64, 0).fenced, true);
});

// 7. Parkour synchronous catch-up double-tick hook + tryLocalRepair zero-displacement guard
test('Executor.onParkourTick handles synchronous double physicsTick catch-up without dropping frames', async () => {
  const { Executor } = await import('../../dist/body/navigation/executor.js');
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true },
    physics: {},
    setControlState() {},
    jumpQueued: false,
  });
  const tv = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }).cached();
  const ex = new Executor(
    { bot, terrain: tv, entities: () => [], now: () => 0, guard() {} },
    routeSpec('safe'),
    { guard() {}, signal: new AbortController().signal },
    { broken: 0, placed: 0, opened: 0 }
  );
  const stopClock = ex.trackParkourTicks();
  const observed = [];
  ex.onParkourTick = () => {
    observed.push(ex.tickSeq);
    ex.releaseParkourMove();
    ex.applyParkourControls({ forward: true, sprint: true });
  };
  // Simulate Mineflayer catch-up firing 2 physicsTicks synchronously in one event-loop turn
  bot.emit('physicsTick');
  bot.emit('physicsTick');
  stopClock();
  ex.onParkourTick = null;
  assert.deepEqual(observed, [1, 2], 'both synchronous catch-up ticks must invoke onParkourTick in order');
});
