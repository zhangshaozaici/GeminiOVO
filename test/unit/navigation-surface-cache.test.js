import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import {
  EntityIndex,
  Executor,
  Goals,
  JourneyOrchestrator,
  NavigationEngine,
  NavigationMovements,
  StallDetector,
  TerrainView,
  admitDigExpansion,
  routeSpec,
  shouldOrchestrateJourney,
} from '../../dist/body/navigation/index.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';
import { startMove } from '../../dist/body/navigation/route-policy.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { RegionGraph } from '../../dist/body/navigation/region-graph.js';
import { SubchunkCache } from '../../dist/body/navigation/terrain.js';
import { SectionIndex, WorldQuery } from '../../dist/body/world-query/index.js';
import { scanAround } from '../../dist/body/scan-around.js';
import { BlockWritePolicy } from '../../dist/policy/index.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Block = require('prismarine-block')('1.20.1');
const ChunkColumn = require('prismarine-chunk')('1.20.1');
const World = require('prismarine-world')('1.20.1');

const p3 = (x, y = 64, z = 0) => ({ x, y, z });
const v = (x, y = 64, z = 0) => new Vec3(x, y, z);
const timing = () => ({ cpuMs: 0, expanded: 0, searches: 0, slices: 0, maxSliceMs: 0, prefixes: 0 });

const sidCache = new Map();
function sidOf(name, props = null) {
  const k = props ? `${name}|${JSON.stringify(props)}` : name;
  if (sidCache.has(k)) return sidCache.get(k);
  const def = mcData.blocksByName[name];
  let sid = def.defaultState;
  if (props && Object.keys(props).length && def.states?.length) {
    for (let id = def.minStateId; id <= def.maxStateId; id++) {
      const bp = Block.fromStateId(id, 0).getProperties();
      if (Object.entries(props).every(([pk, pv]) => String(bp[pk]) === String(pv))) {
        sid = id;
        break;
      }
    }
  }
  sidCache.set(k, sid);
  return sid;
}

function createChunkWorld(chunkCoords, minY = -64, worldHeight = 384) {
  const world = new World(() => null, null, 0).sync;
  for (const [cx, cz] of chunkCoords) world.setColumn(cx, cz, new ChunkColumn({ minY, worldHeight }), false);
  const bot = Object.assign(new EventEmitter(), {
    registry: mcData,
    game: { dimension: 'overworld', minY, height: worldHeight },
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    entities: {},
    world,
    setControlState() {},
    clearControlStates() {},
    blockAt(pos) { const b = world.getBlock(pos); if (b && !b.position) b.position = pos.floored(); return b; },
  });
  const set = (x, y, z, name, props = null) => world.setBlockStateId(new Vec3(x, y, z), sidOf(name, props));
  const fillChunks = (cx0, cx1, cz0, cz1, y0, y1, fn) => {
    for (let cx = cx0; cx <= cx1; cx++) for (let cz = cz0; cz <= cz1; cz++) {
      const col = world.getColumn(cx, cz);
      if (!col) continue;
      for (let y = y0; y <= y1; y++) {
        const sid = fn(y);
        for (let lx = 0; lx < 16; lx++) for (let lz = 0; lz < 16; lz++) col.setBlockStateId(new Vec3(lx, y, lz), sid);
      }
    }
  };
  const wire = (wq) => {
    world.on('blockUpdate', (o, n) => wq.invalidatePos(n?.position ?? o?.position));
    world.on('chunkColumnLoad', (c) => wq.invalidateColumn(Math.floor(c.x / 16), Math.floor(c.z / 16)));
    world.on('chunkColumnUnload', (c) => wq.invalidateColumn(Math.floor(c.x / 16), Math.floor(c.z / 16)));
    return wq;
  };
  return { bot, world, set, fillChunks, wire };
}

test('Executor.snapshotChanged ignores harmless leaf/grass/crop/water ticks, shrinks flat box, skips loaded chunkColumnLoad, and revalidates ring overflow', () => {
  const overrides = new Map();
  const tv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      const k = `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
      if (overrides.has(k)) return overrides.get(k);
      if (y <= 63) return 'dirt';
      if (x === 2 && y === 66 && z === 0) return { name: 'oak_leaves', stateId: sidOf('oak_leaves', { distance: 7, persistent: false }) };
      if (x === 3 && y === 64 && z === 0) return { name: 'wheat', stateId: sidOf('wheat', { age: 1 }) };
      if (x === 4 && y === 64 && z === 1) return { name: 'water', stateId: sidOf('water', { level: 2 }) };
      return 'air';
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
  for (let x = 0; x <= 6; x++) {
    for (let y = 63; y <= 65; y++) snap.at(p3(x, y, 0));
  }
  const path = Array.from({ length: 6 }, (_, idx) => ({
    x: idx + 1, y: 64, z: 0, medium: 'ground',
    from: { x: idx, y: 64, z: 0, medium: 'ground' },
  }));
  const plan = { seq: ex.changeSeq, view: snap, path, kind: 'goal' };

  // Harmless grass spread under path: dirt -> grass_block
  ex.serverBlock({ pos: p3(1, 63, 0), stateId: sidOf('grass_block') });
  assert.equal(ex.snapshotChanged(plan, 0), false, 'grass spread under path must not trigger snapshot_changed');

  // Harmless leaf distance tick 2 blocks above feet (outside flat dry [fy-1..fy+1] corridor)
  ex.serverBlock({ pos: p3(2, 66, 0), stateId: sidOf('oak_leaves', { distance: 6, persistent: false }) });
  assert.equal(ex.snapshotChanged(plan, 0), false, 'leaf distance tick above flat corridor must not trigger snapshot_changed');

  // Harmless crop age tick on path: wheat[age=1] -> wheat[age=2]
  ex.serverBlock({ pos: p3(3, 64, 0), stateId: sidOf('wheat', { age: 2 }) });
  assert.equal(ex.snapshotChanged(plan, 0), false, 'crop age tick must not trigger snapshot_changed');

  // Adjacent z=1 change outside shrunk flat/dry footprint [fx..fx, fy-1..fy+2, fz..fz]
  ex.serverBlock({ pos: p3(2, 64, 1), stateId: sidOf('stone') });
  assert.equal(ex.snapshotChanged(plan, 0), false, 'off-footprint z=1 solid block must not trigger flat/dry snapshot_changed');

  // chunkColumnLoad on already-loaded path chunk must be ignored
  ex.invalidate(p3(0, 64, 0), true, true);
  assert.equal(ex.snapshotChanged(plan, 0), false, 'chunkColumnLoad when _pathLoaded is true must not trigger snapshot_changed');

  // Real solid wall placed ON the path DOES trigger snapshot_changed
  const plan2 = { seq: ex.changeSeq, view: snap, path, kind: 'goal' };
  ex.serverBlock({ pos: p3(2, 64, 0), stateId: sidOf('stone') });
  assert.equal(ex.snapshotChanged(plan2, 0), true, 'solid block placed on path must trigger snapshot_changed');

  // Ring overflow (> 4096 unrelated changes): revalidates next 4 edges directly instead of blindly returning true
  const plan3 = { seq: ex.changeSeq, view: snap, path, kind: 'goal' };
  for (let i = 0; i < 4100; i++) ex.invalidate(p3(100 + (i % 10), 64, 100), false, false, sidOf('stone'));
  assert.equal(ex.snapshotChanged(plan3, 0), false, 'ring overflow with clear next 4 edges must return false');

  // If one of the next 4 edges is actually blocked after ring overflow, returns true
  overrides.set('2,64,0', 'stone');
  assert.equal(ex.snapshotChanged(plan3, 0), true, 'ring overflow with blocked edge must return true');
});

test('TerrainView cached surface heightmap ignores leaves, overland route climbs hill instead of cave, and JourneyOrchestrator snaps open-sky relays', async () => {
  // Forest leaves count as open-sky surface
  const forestChunks = [];
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) forestChunks.push([cx, cz]);
  const { bot, set, fillChunks } = createChunkWorld(forestChunks);
  fillChunks(-1, 1, -1, 1, 63, 63, () => sidOf('grass_block'));
  set(2, 68, 2, 'oak_leaves');
  set(2, 69, 2, 'oak_leaves');
  const secIdx = new SectionIndex();
  const ftv = new TerrainView(bot, mcData, { sectionIndex: secIdx });
  assert.equal(typeof ftv.columnTopSolidY, 'function', 'TerrainView must expose columnTopSolidY');
  assert.equal(ftv.columnTopSolidY(2, 2), 63, 'forest oak_leaves canopy must be ignored by columnTopSolidY');
  assert.equal(Goals.surface({ minY: 64 }).isEnd(p3(2, 64, 2), ftv.cached()), true, 'forest floor under leaves counts as open-sky surface');

  // Overland hill with underground cave tunnel beside/under it: both routes are reachable, bot must climb hill instead of diving into cave
  const hillCaveTv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      // Seal outside z in {0, 1} across x=2..9 so bot must choose between open-sky hill (z=0) or underground cave (z=1)
      if ((z < 0 || z > 1) && x >= 2 && x <= 9 && y <= 70) return 'stone';
      // z=1: flat roofed cave tunnel at y=64..65 with stone ceiling at y=66..68 (zero climbs needed! shorter/flatter than hill!)
      if (z === 1 && x >= 2 && x <= 9) {
        if (y <= 63) return 'stone';
        if (y === 64 || y === 65) return 'air';
        if (y >= 66 && y <= 68) return 'stone';
        return 'air';
      }
      // z=0: 2-block open-sky hill (x=3,8 top=64 -> surface 65; x=4..7 top=65 -> surface 66)
      if (z === 0 && x >= 4 && x <= 7 && y <= 65) return 'grass_block';
      if (z === 0 && (x === 3 || x === 8) && y <= 64) return 'grass_block';
      return y <= 63 ? 'grass_block' : 'air';
    },
  }).cached();
  const hillGoal = navigationGoal(Goals.overland({ x: 11.5, z: 0.5, range: 0.5 }), hillCaveTv);
  const spec = routeSpec({ mode: 'safe', allowParkour: false });
  const moves = new NavigationMovements({
    terrain: hillCaveTv,
    spec,
    blockPolicy: new BlockWritePolicy(),
    worldProfile: 'local',
    dimension: 'overworld',
    goal: hillGoal,
    startPos: p3(0, 64, 0),
    sprintAvailable: true,
  });
  const planner = new TripPlanner({ spec, timing: timing(), now: () => performance.now(), guard() {} });
  const plan = await planner.plan(startMove(p3(0, 64, 0), 0, 0), moves, hillGoal);
  assert.equal(plan.kind, 'goal');
  assert.ok(plan.path.every((e) => e.y >= 64), `overland route must stay on open-sky hill (min y=${Math.min(...plan.path.map((e) => e.y))})`);
  assert.ok(plan.path.some((e) => e.y >= 66), 'overland route must climb over the hill');

  // JourneyOrchestrator: HORIZONTAL_RELAY_STEP raised to 64 + snaps open-sky relay onto hill top instead of cave floor
  assert.equal(shouldOrchestrateJourney({ overland: { x: 50, z: 0 } }, p3(0, 64, 0)), false, '50m overland should not segment at 64m relay step');
  assert.equal(shouldOrchestrateJourney({ overland: { x: 100, z: 0 } }, p3(0, 64, 0)), true, '100m overland should segment');
  const relayTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      // Midpoint around x=50 has a tall hill (top solid at y=74 -> surface y=75) AND a cave at y=62..64 directly underneath!
      if (x >= 45 && x <= 55 && Math.abs(z) <= 5) {
        if (y === 61) return 'stone';
        if (y === 62 || y === 63) return 'air';
        if (y <= 74) return 'stone';
        return 'air';
      }
      return y <= 63 ? 'grass_block' : 'air';
    },
  });
  let firstRelay = null;
  let orchPos = p3(0.5, 64, 0.5);
  const orch = new JourneyOrchestrator({
    getPos: () => ({ ...orchPos }),
    getTerrain: () => relayTerrain,
    runLeg: async (legArgs) => {
      if (!firstRelay) firstRelay = legArgs.to;
      orchPos = { ...legArgs.to };
      return { reached: true, pos: { ...orchPos }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  const oRes = await orch.execute({ to: p3(100.5, 64, 0.5), route: 'safe' });
  assert.equal(oRes.reached, true);
  assert.ok(firstRelay && firstRelay.y >= 75, `open-sky relay must snap to hill top (y>=75), not cave floor (got y=${firstRelay?.y})`);
});

test('SubchunkCache capacity 2048, single-cell invalidation preserves sibling cells & misses+1, and in-flight snapshot safety', () => {
  const cache = new SubchunkCache();
  assert.equal(cache.maxSubchunks, 2048, 'SubchunkCache default capacity must be 2048');

  const { bot, set, fillChunks } = createChunkWorld([[0, 0], [1, 0]]);
  fillChunks(0, 1, 0, 0, 63, 63, () => sidOf('stone'));
  set(2, 64, 2, 'oak_log');
  set(5, 64, 5, 'cobblestone'); // sibling in SAME subchunk (0, 4, 0)!
  set(18, 64, 2, 'oak_planks'); // separate chunk (1, 4, 0) to bump global SectionIndex revSeq
  const secIdx = new SectionIndex();
  const tv = new TerrainView(bot, mcData, { sectionIndex: secIdx });

  const s1 = tv.cached();
  assert.equal(s1.atXYZ(2, 64, 2).name, 'oak_log');
  assert.equal(s1.atXYZ(5, 64, 5).name, 'cobblestone');
  assert.equal(s1.atXYZ(18, 64, 2).name, 'oak_planks');

  // Bump another chunk's global rev first so chunk (0,0)'s next rev jumps by >1 (multi-chunk global counter)
  set(18, 64, 2, 'birch_planks');
  secIdx.patchPos(18, 64, 2, sidOf('birch_planks'));
  tv.invalidatePos(p3(18, 64, 2));

  // Mutate (2, 64, 2) only; patch SectionIndex & invalidatePos on TerrainView
  set(2, 64, 2, 'diamond_ore');
  secIdx.patchPos(2, 64, 2, sidOf('diamond_ore'));
  tv.invalidatePos(p3(2, 64, 2));

  // In-flight snapshot s1 MUST NOT silently mutate already-read cell (2,64,2)
  assert.equal(s1.atXYZ(2, 64, 2).name, 'oak_log', 'in-flight snapshot must keep original read cell');

  // Executor.snapshotChanged MUST detect that s1 read (2,64,2) and its state changed!
  const ex = new Executor({ bot, terrain: tv, body: {}, dimension: () => 'overworld', now: () => 0 }, routeSpec('safe'), { epoch: 1, guard() {} }, { broken: 0, placed: 0, opened: 0 });
  const seq0 = ex.changeSeq;
  ex.serverBlock({ pos: p3(2, 64, 2), stateId: sidOf('diamond_ore') });
  assert.equal(ex.snapshotChanged({ seq: seq0, view: s1 }), true, 'snapshotChanged must invalidate active search when read cell mutated');

  // New snapshot s2: sibling (5, 64, 5) in SAME subchunk hits cache (0 misses!), mutated (2, 64, 2) misses once (+1)
  const hitsBefore = tv.subchunkCache.hits;
  const missesBefore = tv.subchunkCache.misses;
  const s2 = tv.cached();
  assert.equal(s2.atXYZ(5, 64, 5).name, 'cobblestone');
  assert.equal(tv.subchunkCache.hits, hitsBefore + 1, 'sibling cell in same subchunk must hit cache');
  assert.equal(tv.subchunkCache.misses, missesBefore, 'sibling cell must not cause a miss');
  assert.equal(s2.atXYZ(2, 64, 2).name, 'diamond_ore');
  assert.equal(tv.subchunkCache.misses, missesBefore + 1, 'invalidated cell must miss exactly once');
});

test('Dry surface pass (180ms / 2.8x detour), routeSpec caps (128/64, 4000ms), RegionGraph surface portals, and dig-admission water alignment', async () => {
  const wSpec = routeSpec('wilderness');
  assert.equal(wSpec.searchTimeoutMs, 4000);
  assert.equal(routeSpec({ mode: 'wilderness', maxBreak: 200, maxPlace: 200, searchTimeoutMs: 99999 }).maxBreak, 128);
  assert.equal(routeSpec({ mode: 'wilderness', maxBreak: 200, maxPlace: 200 }).maxPlace, 64);
  assert.equal(routeSpec({ mode: 'wilderness', searchTimeoutMs: 99999 }).searchTimeoutMs, 8000);
  assert.equal(routeSpec({ mode: 'safe', maxBreak: 50, maxPlace: 50 }).maxBreak, 2);
  assert.equal(routeSpec({ mode: 'safe', maxBreak: 50, maxPlace: 50 }).maxPlace, 1);
  assert.equal(routeSpec({ mode: 'wilderness', maxBreak: 0, maxPlace: 0 }).maxBreak, 0);

  // Dry surface detour ~2.2x straight baseline succeeds in Phase 1 (passes === 1, dry === true)
  const policy = new BlockWritePolicy();
  const hillTv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      // Wall at x=5 from z=-4..4: straight dist=10, detour around z=5 is ~15-20 blocks (~2.1x baseline -> accepted under 2.8x, rejected under old 1.8x!)
      if (x === 5 && z >= -4 && z <= 4 && y >= 64 && y <= 70) return 'stone';
      return 'air';
    },
  }).cached();
  const dSpec = routeSpec({ mode: 'wilderness', maxBreak: 16, maxPlace: 8, searchTimeoutMs: 600 });
  const dGoal = navigationGoal(Goals.within(p3(10, 64, 0), 0.5), hillTv);
  const dMoves = new NavigationMovements({
    terrain: hillTv, spec: dSpec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal: dGoal,
    hasTool: () => true, miningCost: () => 250,
  });
  const dPlanner = new TripPlanner({ spec: dSpec, timing: timing(), now: () => performance.now(), guard() {} });
  const dPlan = await dPlanner.plan(startMove(p3(0, 64, 0), dSpec.maxBreak, dSpec.maxPlace), dMoves, dGoal);
  assert.equal(dPlan.kind, 'goal');
  assert.equal(dPlan.dry, true, '2.2x surface detour must stay dry without breaking stone');
  assert.equal(dPlan.passes, 1, '2.2x surface detour must finish in Phase 1 dry pass');

  // RegionGraph opportunistic surface portal indexing over loaded chunks
  const flatChunks = [];
  for (let cx = 0; cx <= 2; cx++) flatChunks.push([cx, 0]);
  const { bot: rBot, fillChunks: rFill } = createChunkWorld(flatChunks);
  rFill(0, 2, 0, 0, 63, 63, () => sidOf('grass_block'));
  const rTv = new TerrainView(rBot, mcData).cached();
  const rg = new RegionGraph();
  assert.equal(typeof rg.indexLoadedSurface, 'function', 'RegionGraph must expose indexLoadedSurface');
  const indexed = rg.indexLoadedSurface(rTv, { x: 2, y: 64, z: 8, medium: 'ground' }, { x: 40, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  assert.ok(indexed > 0, 'indexLoadedSurface should index loaded surface chunks');
  const rHint = rg.routeHint({ x: 2, y: 64, z: 8, medium: 'ground' }, { x: 40, y: 64, z: 8, medium: 'ground' }, () => 0, 100);
  assert.ok(rHint && rHint.hops >= 2, 'indexed surface portals must yield multi-hop routeHint');

  // dig-admission water alignment: dry bot digging block with side water (dy=0) is rejected even when spec.allowWater=true
  const sideWaterTv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'dirt';
      if (x === 1 && y === 64 && z === 1) return 'water';
      return 'air';
    },
  }).cached();
  const dryDig = admitDigExpansion({
    terrain: sideWaterTv,
    pose: { feet: p3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 },
    targetPos: p3(1, 64, 0),
    block: sideWaterTv.at(p3(1, 64, 0)),
    allowWater: true,
    corridorCells: [p3(0, 64, 0), p3(1, 64, 0)],
    costMs: 200,
  });
  assert.equal(dryDig.ok, false, 'dry bot digging block adjacent to side water must be rejected to match live work-quote');

  // Wet bot (standing in water) digging a riverbank block is still allowed
  const wetBankTv = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 0 && y === 64 && z === 0) return 'water';
      if (x === 1 && y === 64 && z === 0) return 'dirt';
      return 'air';
    },
  }).cached();
  const wetDig = admitDigExpansion({
    terrain: wetBankTv,
    pose: { feet: p3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 },
    targetPos: p3(1, 64, 0),
    block: wetBankTv.at(p3(1, 64, 0)),
    allowWater: false,
    corridorCells: [p3(0, 64, 0), p3(1, 64, 0)],
    costMs: 200,
  });
  assert.equal(wetDig.ok, true, 'bot already in water must still be allowed to dig bank');
});

test('scanAround supports default radius 16, max radius 48, widened vertical window, and reuses cache across Y+-1', () => {
  const chunks = [];
  for (let cx = -3; cx <= 3; cx++) for (let cz = -3; cz <= 3; cz++) chunks.push([cx, cz]);
  const { bot, world, set, fillChunks, wire } = createChunkWorld(chunks);
  fillChunks(-3, 3, -3, 3, 63, 63, () => sidOf('stone'));
  // High hill at (5, 72, 0) (dy = +8 above y=64)
  for (let y = 64; y <= 71; y++) set(5, y, 0, 'stone');
  // Deep pit with lava at (6, 55, 0) (dy = -9 below y=64)
  for (let y = 63; y >= 56; y--) set(6, y, 0, 'air');
  set(6, 55, 0, 'lava');
  // 1-block step-up at (2, 64, 0) (surface at y=65)
  set(2, 64, 0, 'stone');

  const wq = wire(new WorldQuery({ bot, mcData }));
  const body = {
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };

  // Default radius is 16
  const sDef = scanAround(body);
  assert.equal(sDef.radius, 16, 'default scanAround radius must be 16');
  assert.equal(sDef.grid.length, 33);
  assert.equal(sDef.elevationRange.maxY, 72, 'widened vertical scan must detect +8 hill surface');
  assert.ok(sDef.hazards.counts.lava >= 1, 'widened vertical scan must detect -9 lava pit');

  // Instrument section reads in chunk (0,0) secY=4 (index 8)
  const sec8Data = world.getColumn(0, 0).sections[8].data;
  const origGet = sec8Data.get.bind(sec8Data);
  let sec8Reads = 0;
  sec8Data.get = (idx) => (sec8Reads++, origGet(idx));

  // Step up 1 block (y: 64 -> 65): must reuse column cache with 0 section reads and re-project '^' -> '.'
  bot.entity.position = new Vec3(0.5, 65, 0.5);
  const sUp = scanAround(body, { radius: 8 });
  assert.equal(sec8Reads, 0, 'stepping Y+1 must reuse cached columns with 0 section reads');
  assert.equal(sUp.grid[8][8 + 2], '.', 'step-up column at y=65 must project as level "." from pos.y=65');

  // Step down 1 block (y: 65 -> 63): still within cache band -> 0 reads
  bot.entity.position = new Vec3(0.5, 63, 0.5);
  const sDn = scanAround(body, { radius: 8 });
  assert.equal(sec8Reads, 0, 'stepping Y-1 must reuse cached columns with 0 section reads');

  // Radius 48 succeeds cleanly
  bot.entity.position = new Vec3(0.5, 64, 0.5);
  const s48 = scanAround(body, { radius: 48 });
  assert.equal(s48.radius, 48);
  assert.equal(s48.grid.length, 97);
});

test('StallDetector ~800ms window and reflex-pause deadline exclusion in NavigationEngine and JourneyOrchestrator', async () => {
  // StallDetector must NOT fire at 440ms (LAN jitter), MUST fire at 840ms
  let fired = null;
  let dNow = 0;
  const det = new StallDetector({ now: () => dNow, onStall: (t) => { fired = t; } });
  assert.equal(det.sample(p3(0.5, 64, 0.5), true, p3(5.5, 64, 0.5)), false);
  dNow = 440;
  assert.equal(det.sample(p3(0.5, 64, 0.5), true, p3(5.5, 64, 0.5)), false, 'StallDetector must not trigger at 440ms');
  dNow = 840;
  assert.equal(det.sample(p3(0.5, 64, 0.5), true, p3(5.5, 64, 0.5)), true, 'StallDetector must trigger around 800ms');
  assert.ok(fired >= 800 && fired <= 900);

  // JourneyOrchestrator excludes paused_by_reflex wall time from total timeout deadline
  let clockMs = 0;
  let orchPos = p3(0.5, 64, 0.5);
  let legCalls = 0;
  const orch = new JourneyOrchestrator({
    getPos: () => ({ ...orchPos }),
    now: () => clockMs,
    runLeg: async (legArgs) => {
      legCalls++;
      if (legCalls === 1) {
        // Simulate 4500ms reflex pause inside a 5000ms total timeout!
        clockMs += 4500;
        return { reached: false, reason: 'paused_by_reflex', pos: { ...orchPos }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
      }
      clockMs += 1000;
      orchPos = { ...legArgs.to };
      return { reached: true, pos: { ...orchPos }, edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' };
    },
  });
  const res = await orch.execute({ to: p3(100.5, 64, 0.5), timeoutMs: 5000, route: 'safe' });
  assert.equal(res.reached, true, `reflex pause time must not cause move_timeout (got reason=${res.reason})`);

  // NavigationEngine excludes ctx.getReflexPausedMs() wall time from move_timeout
  let engNow = 0;
  let reflexPaused = 0;
  const tv = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') });
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8, yaw: 0, pitch: 0 },
    entities: {},
    inventory: { slots: [] },
    heldItem: null,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    setControlState() {},
    clearControlStates() {},
    look: async () => {},
    lookAt: async () => {},
  });
  const body = Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', authoritativeCount: () => 0 });
  const eng = new NavigationEngine({
    bot,
    body,
    terrain: tv,
    blockPolicy: new BlockWritePolicy(),
    worldProfile: 'local',
    dimension: () => 'overworld',
    now: () => engNow,
    advanceVoxel: async (edge) => {
      if (edge.x === 1) {
        // Spend 2000ms paused by reflex during a 1000ms timeout move!
        engNow += 2000;
        reflexPaused += 2000;
      } else {
        engNow += 100;
      }
      bot.entity.position = v(edge.x + 0.5, edge.y, edge.z + 0.5);
    },
  });
  const navRes = await eng.run(Goals.stand(p3(3, 64, 0)), { mode: 'safe', allowParkour: false }, {
    epoch: 1,
    timeoutMs: 1000,
    getReflexPausedMs: () => reflexPaused,
  });
  assert.equal(navRes.reached, true, `NavigationEngine must exclude reflex-paused wall time from move_timeout (got reason=${navRes.reason})`);
});

test('EntityIndex passive classification, followGround yields to moving sheep, and travel playbook honors >32 wilderness budgets and overland preference', async () => {
  // EntityIndex passive classification
  const sheep = { position: p3(1.5, 64, 0.5), width: 0.9, height: 1.3, type: 'animal', name: 'sheep' };
  const zombie = { position: p3(1.5, 64, 0.5), width: 0.6, height: 1.95, type: 'hostile', name: 'zombie' };
  const puffer = { position: p3(1.5, 64, 0.5), width: 0.7, height: 0.7, type: 'water_creature', name: 'pufferfish' };
  assert.equal(new EntityIndex({ s: sheep }).isBlockedOnlyByPassive(p3(0.5, 64, 0.5), p3(2.5, 64, 0.5)), true);
  assert.equal(new EntityIndex({ s: sheep, z: zombie }).isBlockedOnlyByPassive(p3(0.5, 64, 0.5), p3(2.5, 64, 0.5)), false);
  assert.equal(new EntityIndex({ p: puffer }).isBlockedOnlyByPassive(p3(0.5, 64, 0.5), p3(2.5, 64, 0.5)), false);

  // followGround yields for a crossing passive sheep instead of instant blocked_entity abort
  const flatTv = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') });
  let ticks = 0;
  const movingSheep = { position: v(1.5, 64, 0.5), width: 0.9, height: 1.3, type: 'animal', name: 'sheep' };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), onGround: true, width: 0.6, height: 1.8, yaw: 0, pitch: 0 },
    entities: { s: movingSheep },
    setControlState() {},
    clearControlStates() {},
    lookAt: async () => {},
  });
  const ex = new Executor(
    {
      bot,
      terrain: flatTv,
      body: {},
      dimension: () => 'overworld',
      now: () => ticks * 50,
      sleep: async () => {
        ticks++;
        if (ticks === 3) {
          movingSheep.position = v(1.5, 64, 4.5); // sheep walks out of the way after 3 ticks
          ex.entityChanged();
        } else if (ticks > 3) {
          bot.entity.position = v(Math.min(2.5, bot.entity.position.x + 0.5), 64, 0.5);
        }
      },
    },
    routeSpec('safe'),
    { epoch: 1, guard() {} },
    { broken: 0, placed: 0, opened: 0 },
  );
  const edges = [
    { x: 1, y: 64, z: 0, medium: 'ground', from: { x: 0, y: 64, z: 0, medium: 'ground' } },
    { x: 2, y: 64, z: 0, medium: 'ground', from: { x: 1, y: 64, z: 0, medium: 'ground' } },
  ];
  const fgRes = await ex.motion.followGround(edges, { x: 0, y: 64, z: 0, medium: 'ground' });
  assert.equal(fgRes.reached, true, `followGround should yield until crossing sheep clears instead of aborting (got reason=${fgRes.reason})`);

  // travel.js honors >32 wilderness edit caps and prefers overland on long-distance open-sky travel
  const moveCalls = [];
  let botPos = { x: 0.5, y: 64, z: 0.5 };
  const fakeMc = {
    observe: async () => ({ pos: { ...botPos }, dimension: 'overworld', inventory: {} }),
    move: async (opts) => {
      moveCalls.push(opts);
      if (opts.overland) {
        botPos = { x: opts.overland.x, y: 64, z: opts.overland.z };
        return { status: 'ok', reached: true, pos: { ...botPos }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
      }
      if (opts.to) botPos = { ...opts.to };
      return { status: 'ok', reached: true, pos: { ...botPos }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const helpers = createHelpers(fakeMc);
  const tRes = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 80.5, y: 64, z: 0.5 }, route: 'wilderness', maxBreak: 96, maxPlace: 48, silent: true },
    { mc: fakeMc, helpers, budget: {} },
  );
  assert.equal(tRes.reached, true);
  assert.ok(moveCalls.some((c) => c.overland && c.maxBreak === 96 && c.maxPlace === 48),
    `travel must prefer overland and preserve >32 wilderness caps (got ${JSON.stringify(moveCalls[0])})`);
});
