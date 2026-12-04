import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { WorldQuery, SectionIndex, enumerateIntersectingSections, sectionMinDistSq, computeArmorAndToughness, DamageWindowTracker, getRegistryTables, ARMOR_STATS } from '../../dist/body/world-query/index.js';
import { scanAround } from '../../dist/body/scan-around.js';
import { Goals, MineflayerAdapter, TripMemory } from '../../dist/body/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { TerrainView, createGuardedPhysicsPlugin } from '../../dist/body/navigation/index.js';
import { createClimbablePhysics } from '../../dist/body/navigation/dismount-physics.js';
import { ALL_BED_BLOCKS, ERROR_CODES } from '../../dist/contracts/index.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Block = require('prismarine-block')('1.20.1');
const ChunkColumn = require('prismarine-chunk')('1.20.1');
const World = require('prismarine-world')('1.20.1');

function createRealWorld(chunkCoords, minY = -64, worldHeight = 384) {
  const asyncWorld = new World(() => null, null, 0);
  const worldSync = asyncWorld.sync;
  const cols = new Map();
  for (const [cx, cz] of chunkCoords) {
    const col = new ChunkColumn({ minY, worldHeight });
    worldSync.setColumn(cx, cz, col, false);
    cols.set(`${cx},${cz}`, col);
  }
  const bot = {
    registry: mcData,
    game: { dimension: 'overworld', minY, height: worldHeight },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    world: worldSync,
    blockAt(pos) {
      const b = worldSync.getBlock(pos);
      if (!b) return null;
      if (!b.position) b.position = pos.floored();
      return b;
    },
  };
  return { bot, world: worldSync, cols };
}

function setWorldBlock(worldSync, x, y, z, name) {
  const stateId = mcData.blocksByName[name].defaultState;
  worldSync.setBlockStateId(new Vec3(x, y, z), stateId);
}

function bruteForceFindBlocks(bot, { origin, blocks, radius, limit = Infinity, exposedOnly = false }) {
  const wanted = new Set(blocks);
  const minX = Math.floor(origin.x - 0.5 - radius);
  const maxX = Math.ceil(origin.x - 0.5 + radius);
  const minY = Math.max(bot.game.minY, Math.floor(origin.y - 0.5 - radius));
  const maxY = Math.min(bot.game.minY + bot.game.height - 1, Math.ceil(origin.y - 0.5 + radius));
  const minZ = Math.floor(origin.z - 0.5 - radius);
  const maxZ = Math.ceil(origin.z - 0.5 + radius);
  const tables = getRegistryTables(mcData.blocksByStateId, mcData.blocksByName, mcData);
  const occludes = tables.occludesFaceByStateId ?? tables.opaqueByStateId;
  const isExposed = (x, y, z) => {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const n = bot.blockAt(new Vec3(x + dx, y + dy, z + dz));
      if (!n) continue;
      if (n.stateId != null && n.stateId >= 0 && n.stateId < occludes.length) {
        if (occludes[n.stateId] === 0) return true;
      } else if (n.boundingBox !== 'block') {
        return true;
      }
    }
    return false;
  };
  const out = [];
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        const dx = x + 0.5 - origin.x;
        const dy = y + 0.5 - origin.y;
        const dz = z + 0.5 - origin.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > radius * radius) continue;
        const d = Math.sqrt(distSq);
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b || !wanted.has(b.name)) continue;
        if (exposedOnly && !isExposed(x, y, z)) continue;
        out.push({ block: b.name, pos: { x, y, z }, distance: d });
      }
    }
  }
  out.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.pos.x - b.pos.x ||
      a.pos.y - b.pos.y ||
      a.pos.z - b.pos.z ||
      a.block.localeCompare(b.block)
  );
  return Number.isFinite(limit) ? out.slice(0, limit) : out;
}

function p95(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
}

test('OctahedronIterator bug fix: origin (15,15,15) radius 24 finds loaded (16,16,16) at block-center dist hypot(1.5,1.5,1.5)', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0], [0, 1], [1, 1]]);
  // Fill section (0,0,0) with >16 distant stone blocks so naive apothem early-exit would miss section (1,1,1).
  for (let x = 0; x <= 6; x++) {
    for (let z = 0; z <= 6; z++) {
      setWorldBlock(world, x, 5, z, 'stone');
    }
  }
  setWorldBlock(world, 16, 16, 16, 'stone');

  const wq = new WorldQuery({ bot, mcData });
  const origin = { x: 15, y: 15, z: 15 };
  const single = await wq.findBlocks({ origin, block: 'stone', radius: 24, limit: 1 });
  assert.equal(single.length, 1);
  assert.deepEqual(single[0].pos, { x: 16, y: 16, z: 16 });
  assert.ok(Math.abs(single[0].distance - Math.hypot(1.5, 1.5, 1.5)) < 1e-9);

  const batch = wq.findBlocksSync({ origin, block: 'stone', radius: 24, limit: 16 });
  assert.deepEqual(batch[0].pos, { x: 16, y: 16, z: 16 });
});

test('sphere-AABB enumeration covers negative coordinates and preserves exact distance bounds', () => {
  const origin = { x: -0.5, y: 16.0, z: -0.5 };
  const keys17 = new Set(enumerateIntersectingSections(origin, 17).map((s) => `${s.sx},${s.sy},${s.sz}`));
  assert.ok(keys17.has('-1,1,-1'));
  assert.ok(keys17.has('-2,1,-1'));
  assert.ok(!keys17.has('-2,1,-2')); // closest block (-17,16,-17) is at dist 23.33 > 17
  assert.ok(keys17.has('0,0,0'));
  const keys24 = new Set(enumerateIntersectingSections(origin, 24).map((s) => `${s.sx},${s.sy},${s.sz}`));
  assert.ok(keys24.has('-2,1,-2'));
  assert.equal(sectionMinDistSq({ x: 15, y: 15, z: 15 }, 1, 1, 1), 3);
});

test('radius 48 sparse, dense, negative-coord, multi-block, and exposedOnly match brute-force scan', async () => {
  const chunks = [];
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);

  // Build dense stone layers (y=60..63), mixed palette section (including >16 states for direct/indirect), and negative coords.
  const stoneId = mcData.blocksByName.stone.defaultState;
  const dirtId = mcData.blocksByName.dirt.defaultState;
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      const col = world.getColumn(cx, cz);
      for (let lx = 0; lx < 16; lx++) {
        for (let lz = 0; lz < 16; lz++) {
          for (let y = 56; y <= 63; y++) {
            col.setBlockStateId(new Vec3(lx, y, lz), y === 63 ? dirtId : stoneId);
          }
        }
      }
    }
  }

  // Sparse multi-type targets including negative coordinates and boundary radius ~48.
  const sparseTargets = [
    [-1, 64, -1, 'coal_ore'],
    [-16, 65, -16, 'deepslate_coal_ore'],
    [-33, 64, 18, 'coal_ore'],
    [34, 66, -29, 'deepslate_coal_ore'],
    [15, 64, 15, 'coal_ore'],
    [16, 65, 16, 'coal_ore'],
    [-47, 64, 0, 'coal_ore'],
  ];
  for (const [x, y, z, name] of sparseTargets) {
    setWorldBlock(world, x, y, z, name);
  }
  // Buried stone vs exposed stone test.
  setWorldBlock(world, -2, 65, -2, 'stone');
  setWorldBlock(world, -2, 61, -2, 'stone'); // surrounded by stone at y=60..62

  const wq = new WorldQuery({ bot, mcData });
  const origin = { x: -0.25, y: 64.0, z: -0.75 };

  // 1. Sparse multi-block equivalence (radius 48).
  const expectedSparse = bruteForceFindBlocks(bot, {
    origin,
    blocks: ['coal_ore', 'deepslate_coal_ore'],
    radius: 48,
    limit: 64,
  });
  const actualSparse = await wq.findBlocks({
    origin,
    types: ['coal_ore', 'deepslate_coal_ore'],
    radius: 48,
    limit: 64,
  });
  const stripExposure = (list) => list.map(({ exposure: _e, ...rest }) => rest);
  assert.deepEqual(stripExposure(actualSparse), expectedSparse);
  assert.ok(actualSparse.every((m) => m.exposure === 'open_air' || m.exposure === 'open_water' || m.exposure === 'buried'));
  assert.equal(actualSparse.length, sparseTargets.length);

  // 2. Dense exposedOnly=false equivalence (radius 48, limit 150).
  const expectedDense = bruteForceFindBlocks(bot, {
    origin,
    blocks: ['stone'],
    radius: 48,
    limit: 150,
    exposedOnly: false,
  });
  const actualDense = await wq.findBlocks({
    origin,
    block: 'stone',
    radius: 48,
    limit: 150,
    exposedOnly: false,
  });
  assert.deepEqual(stripExposure(actualDense), expectedDense);

  // 3. Dense exposedOnly=true equivalence (radius 24, limit 64) + at-most-once exposure check.
  const seenExposureChecks = new Map();
  const checkedWq = new WorldQuery({
    bot,
    mcData,
    isExposed: (p) => {
      const k = `${p.x},${p.y},${p.z}`;
      seenExposureChecks.set(k, (seenExposureChecks.get(k) ?? 0) + 1);
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const n = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz));
        if (n && n.boundingBox !== 'block') return true;
      }
      return false;
    },
  });
  const expectedExposed = bruteForceFindBlocks(bot, {
    origin,
    blocks: ['stone'],
    radius: 24,
    limit: 64,
    exposedOnly: true,
  });
  const actualExposed = await checkedWq.findBlocks({
    origin,
    block: 'stone',
    radius: 24,
    limit: 64,
    exposedOnly: true,
  });
  assert.deepEqual(stripExposure(actualExposed), expectedExposed);
  for (const [k, count] of seenExposureChecks) {
    assert.equal(count, 1, `Expected exposure check at most once for ${k}, got ${count}`);
  }
});

test('invalidation on blockUpdate, multi_block_change, chunk load/unload, and epoch/dimension; snapshot cell certainty', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0]]);
  let epoch = 1;
  let dimension = 'overworld';
  const uncertain = new Set();
  const wq = new WorldQuery({
    bot,
    mcData,
    isCellUncertain: (k) => uncertain.has(k),
    getEpoch: () => epoch,
    getDimension: () => dimension,
  });

  // Wire listeners like MineflayerDriver does.
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));
  world.on('chunkColumnLoad', (corner) => wq.invalidateColumn(Math.floor(corner.x / 16), Math.floor(corner.z / 16)));
  world.on('chunkColumnUnload', (corner) => wq.invalidateColumn(Math.floor(corner.x / 16), Math.floor(corner.z / 16)));

  setWorldBlock(world, 2, 64, 2, 'oak_log');
  assert.equal((await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length, 1);

  const rev1 = wq.sectionRev;
  setWorldBlock(world, 3, 64, 2, 'oak_log');
  assert.ok(wq.sectionRev > rev1);
  assert.equal((await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length, 2);

  // multi_block_change style section invalidation
  const rev2 = wq.sectionRev;
  wq.invalidateSection(1, 4, 0);
  assert.ok(wq.sectionRev > rev2);

  // snapshot distinguishes known | unloaded | uncertain
  uncertain.add('2,64,2');
  const snap = wq.snapshot({ source: 'test' });
  assert.equal(snap.scope.source, 'test');
  assert.equal(snap.readCell({ x: 2, y: 64, z: 2 }).state, 'uncertain');
  assert.equal(snap.readCell({ x: 3, y: 64, z: 2 }).state, 'known');
  assert.equal(snap.readCell({ x: 3, y: 64, z: 2 }).block, 'oak_log');
  assert.equal(snap.readCell({ x: 100, y: 64, z: 100 }).state, 'unloaded');

  // Unload chunk (0,0) -> readCell returns unloaded and findBlocks stops returning it.
  world.unloadColumn(0, 0);
  assert.equal(snap.readCell({ x: 3, y: 64, z: 2 }).state, 'unloaded');
  assert.equal((await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length, 0);

  // Epoch/dimension change clears cache and marks old snapshot scope stale (uncertain).
  epoch = 2;
  assert.equal(snap.readCell({ x: 3, y: 64, z: 2 }).state, 'uncertain');
  dimension = 'the_nether';
  bot.game.dimension = 'the_nether';
  const snap2 = wq.snapshot();
  assert.equal(snap2.scope.epoch, 2);
  assert.equal(snap2.scope.dimension, 'the_nether');
});

test('cooperative yielding via setImmediate on large scans does not starve concurrent callbacks and honors abort', async () => {
  const chunks = [];
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  const stoneId = mcData.blocksByName.stone.defaultState;
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      const col = world.getColumn(cx, cz);
      col.setBlockStateId(new Vec3(1, 64, 1), stoneId);
    }
  }

  const wq = new WorldQuery({ bot, mcData });
  let yieldedCallbackRan = false;
  const scan = wq.findBlocks({
    origin: { x: 0, y: 64, z: 0 },
    block: 'stone',
    radius: 48,
    limit: 64,
    yieldSections: 4,
    yieldBudgetMs: 0,
  });
  setImmediate(() => {
    yieldedCallbackRan = true;
  });
  const res = await scan;
  assert.ok(res.length > 0);
  assert.equal(yieldedCallbackRan, true);

  const ac = new AbortController();
  const wq2 = new WorldQuery({ bot, mcData });
  const abortedScan = wq2.findBlocks(
    { origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: 48, limit: 64, yieldSections: 2, yieldBudgetMs: 0 },
    { signal: ac.signal, guard: () => ac.signal.throwIfAborted() }
  );
  setImmediate(() => ac.abort());
  await assert.rejects(abortedScan, { code: 'INTERRUPTED' });
});

test('benchmark: radius 48 dense and sparse P95 <= 150ms cold and <= 40ms hot', async () => {
  const chunks = [];
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  const stoneId = mcData.blocksByName.stone.defaultState;
  const dirtId = mcData.blocksByName.dirt.defaultState;
  const oreId = mcData.blocksByName.coal_ore.defaultState;
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      const col = world.getColumn(cx, cz);
      for (let y = 0; y < 64; y++) {
        const sid = y === 63 ? dirtId : stoneId;
        for (let lx = 0; lx < 16; lx++) {
          for (let lz = 0; lz < 16; lz++) {
            col.setBlockStateId(new Vec3(lx, y, lz), sid);
          }
        }
      }
      if ((cx + cz) % 2 === 0) {
        col.setBlockStateId(new Vec3(4, 32, 4), oreId);
      }
    }
  }

  const origin = { x: 0.5, y: 64, z: 0.5 };
  const coldDenseMs = [];
  const hotDenseMs = [];
  const coldSparseMs = [];
  const hotSparseMs = [];

  for (let i = 0; i < 10; i++) {
    const wq = new WorldQuery({ bot, mcData });
    let t0 = performance.now();
    await wq.findBlocks({ origin, block: 'stone', radius: 48, limit: 64 });
    coldDenseMs.push(performance.now() - t0);

    t0 = performance.now();
    await wq.findBlocks({ origin, block: 'stone', radius: 48, limit: 64 });
    hotDenseMs.push(performance.now() - t0);

    const wqSparse = new WorldQuery({ bot, mcData });
    t0 = performance.now();
    await wqSparse.findBlocks({ origin, block: 'coal_ore', radius: 48, limit: 64 });
    coldSparseMs.push(performance.now() - t0);

    t0 = performance.now();
    await wqSparse.findBlocks({ origin, block: 'coal_ore', radius: 48, limit: 64 });
    hotSparseMs.push(performance.now() - t0);
  }

  const coldDenseP95 = p95(coldDenseMs);
  const hotDenseP95 = p95(hotDenseMs);
  const coldSparseP95 = p95(coldSparseMs);
  const hotSparseP95 = p95(hotSparseMs);

  assert.ok(coldDenseP95 <= 150, `Cold dense P95 ${coldDenseP95.toFixed(2)}ms exceeded 150ms`);
  assert.ok(hotDenseP95 <= 40, `Hot dense P95 ${hotDenseP95.toFixed(2)}ms exceeded 40ms`);
  assert.ok(coldSparseP95 <= 150, `Cold sparse P95 ${coldSparseP95.toFixed(2)}ms exceeded 150ms`);
  assert.ok(hotSparseP95 <= 40, `Hot sparse P95 ${hotSparseP95.toFixed(2)}ms exceeded 40ms`);
});

test('DirectPaletteContainer (>16 distinct block states in one section) indexes accurately', async () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  const blockNames = [
    'stone', 'granite', 'polished_granite', 'diorite', 'polished_diorite',
    'andesite', 'polished_andesite', 'deepslate', 'cobblestone', 'oak_planks',
    'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks',
    'sandstone', 'red_sandstone', 'bricks', 'netherrack', 'obsidian',
  ];
  for (let i = 0; i < blockNames.length; i++) {
    setWorldBlock(world, i % 16, 64, Math.floor(i / 16), blockNames[i]);
  }
  const wq = new WorldQuery({ bot, mcData });
  const res = await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, blocks: ['obsidian', 'bricks'], radius: 24, limit: 8 });
  assert.deepEqual(
    res.map((r) => r.block),
    ['bricks', 'obsidian']
  );
});

test('computeArmorAndToughness and DamageWindowTracker compute diamond/netherite values without double-reducing HP deltas', () => {
  assert.deepEqual(
    computeArmorAndToughness({
      head: 'diamond_helmet',
      torso: 'diamond_chestplate',
      legs: 'diamond_leggings',
      feet: 'diamond_boots',
    }),
    { armor: 20, toughness: 8 }
  );
  assert.deepEqual(
    computeArmorAndToughness({
      head: 'netherite_helmet',
      torso: 'netherite_chestplate',
      legs: 'netherite_leggings',
      feet: 'netherite_boots',
    }),
    { armor: 20, toughness: 12 }
  );
  const tracker = new DamageWindowTracker({ windowMs: 5000 });
  tracker.reset(20, 4);
  tracker.recordSample(17, 0, 1000, 9);
  const snap = tracker.snapshot(1200);
  assert.equal(snap.totalLoss, 7);
  assert.equal(snap.events[0].hpLoss, 3);
  assert.equal(snap.events[0].absorptionLoss, 4);
});

test('WorldQuery snapshot.readCell, _scanBlockAtFallback, _makeExposureChecker (ny >= maxY), and fallback getRegistryTables cache pass Vec3 and work end-to-end', async () => {
  // 1. Real worldSync.getBlock(pos) via snapshot().readCell (no _rawBlock hook) passes Vec3 cleanly.
  const { bot, world } = createRealWorld([[0, 0]], -64, 384);
  setWorldBlock(world, 2, 64, 2, 'furnace');
  setWorldBlock(world, 2, 319, 2, 'stone');
  setWorldBlock(world, 2, 318, 2, 'stone');
  setWorldBlock(world, 1, 319, 2, 'stone');
  setWorldBlock(world, 3, 319, 2, 'stone');
  setWorldBlock(world, 2, 319, 1, 'stone');
  setWorldBlock(world, 2, 319, 3, 'stone');

  let epoch = 1;
  const uncertain = new Set(['2,64,2']);
  const wq = new WorldQuery({
    bot,
    mcData,
    isCellUncertain: (k) => uncertain.has(k),
    getEpoch: () => epoch,
  });

  const snap = wq.snapshot();
  assert.equal(snap.readCell({ x: 2.3, y: 64.9, z: 2.8 }).state, 'uncertain');
  uncertain.clear();
  assert.equal(snap.readCell({ x: 2, y: 64, z: 2 }).name, 'furnace');
  assert.equal(snap.readCell({ x: 2, y: 64, z: 2 }).state, 'known');
  assert.equal(snap.readCell({ x: 99, y: 64, z: 99 }).state, 'unloaded');
  epoch = 2;
  assert.equal(snap.readCell({ x: 2, y: 64, z: 2 }).reason, 'scope_stale');

  // 2. Top-of-world exposure check: stone at y = maxY - 1 (319) is exposed to open sky above maxY.
  const skyStone = await wq.findBlocks({
    origin: { x: 2.5, y: 319.5, z: 2.5 },
    block: 'stone',
    radius: 2,
    limit: 1,
    exposedOnly: true,
  });
  assert.deepEqual(skyStone.map((m) => m.pos), [{ x: 2, y: 319, z: 2 }]);

  // 3. _scanBlockAtFallback + _makeExposureChecker pass Vec3 instances to bot.blockAt when bot.world is absent.
  const fallbackBlocks = new Map([
    ['1,64,0', { name: 'coal_ore', boundingBox: 'block' }],
    ['2,64,0', { name: 'air', boundingBox: 'empty' }],
  ]);
  const fallbackBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt(p) {
      assert.ok(p instanceof Vec3, 'expected Vec3 in bot.blockAt fallback');
      const key = `${p.x},${p.y},${p.z}`;
      return fallbackBlocks.get(key) ?? { name: 'stone', boundingBox: 'block' };
    },
  };
  const fallbackWq = new WorldQuery({ bot: fallbackBot, mcData });
  const foundFallback = await fallbackWq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'coal_ore', radius: 4, limit: 4, exposedOnly: true });
  assert.deepEqual(foundFallback.map((m) => m.pos), [{ x: 1, y: 64, z: 0 }]);

  // 4. getRegistryTables caches fallbackMcData calls in WeakMap without rebuilding tables.
  const t1 = getRegistryTables(null, null, mcData);
  const t2 = getRegistryTables(undefined, undefined, mcData);
  assert.equal(t1, t2);
});

test('mc.observe({what:"blocks"}) projects known, unloaded, and uncertain cells without leaking predictions or exceeding 48m', async () => {
  const b = new FakeBodyAdapter({ position: { x: -0.3, y: 64, z: -0.7 } });
  b.connect('local', 1);
  const ctx = { epoch: 1, guard: () => {} };

  // Lightweight dimension()/workPose() and snapshot().env exist without breaking FakeBodyAdapter.
  assert.equal(b.dimension(), 'overworld');
  assert.deepEqual(b.workPose().feet, { x: -0.3, y: 64, z: -0.7 });
  assert.deepEqual(b.snapshot().env, { dayPhase: 'day', weather: 'clear', biome: null, light: 15 });

  b.setBlock({ x: 1, y: 64, z: 0 }, 'stone');
  b.setBlock({ x: 2, y: 64, z: 0 }, null);
  b.setBlock({ x: 3, y: 64, z: 0 }, 'oak_planks');
  b.predictions.set('3,64,0', 'oak_planks');
  b.setBlock({ x: 4, y: 64, z: 0 }, 'cobblestone');
  b.verifier.uncertainCells.add('4,64,0');
  b.setBlock({ x: 5, y: 64, z: 0 }, { name: 'oak_door', properties: { open: false } });
  b.navigationMemory = new TripMemory();
  b.navigationMemory.markDoor({ x: 5, y: 64, z: 0 }, 'oak_door');
  b.setBlock({ x: 6, y: 64, z: 0 }, { name: 'oak_door', properties: { open: true } });

  const obs = await b.execute('mc.observe', {
    what: 'blocks',
    positions: [
      { x: 1, y: 64, z: 0 },
      { x: 2, y: 64, z: 0 },
      { x: 3, y: 64, z: 0 },
      { x: 4, y: 64, z: 0 },
      { x: 5, y: 64, z: 0 },
      { x: 6, y: 64, z: 0 },
      { x: 47, y: 64, z: -1 }, // exact 48-block distance from originCell (-1, 64, -1)
    ],
  }, ctx);

  assert.equal(obs.epoch, 1);
  assert.equal(obs.dimension, 'overworld');
  assert.deepEqual(obs.blocks[0], { pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'stone' });
  assert.deepEqual(obs.blocks[1], { pos: { x: 2, y: 64, z: 0 }, state: 'unloaded' });
  assert.equal('block' in obs.blocks[1], false);
  for (const idx of [2, 3, 4]) {
    assert.equal(obs.blocks[idx].state, 'uncertain');
    assert.equal('block' in obs.blocks[idx], false);
    assert.equal('name' in obs.blocks[idx], false);
    assert.equal('rawName' in obs.blocks[idx], false);
  }
  assert.deepEqual(obs.blocks[5], { pos: { x: 6, y: 64, z: 0 }, state: 'known', block: 'oak_door' });
  assert.equal(obs.blocks[6].state, 'known');
  assert.equal(b.verifier.uncertainCells.has('4,64,0'), true);

  // Out-of-range >48 throws BAD_ARGUMENT with wholeCallNotSent: true before sampling any cell.
  assert.throws(
    () => b.execute('mc.observe', { what: 'blocks', positions: [{ x: 1, y: 64, z: 0 }, { x: 48, y: 64, z: -1 }] }, ctx),
    (err) => err.code === ERROR_CODES.BAD_ARGUMENT && err.details?.wholeCallNotSent === true
  );

  // Concurrent Promise.all reads work cleanly without interfering.
  const [r1, r2] = await Promise.all([
    b.execute('mc.observe', { what: 'blocks', positions: [{ x: 1, y: 64, z: 0 }] }, ctx),
    b.execute('mc.observe', { what: 'blocks', positions: [{ x: 2, y: 64, z: 0 }] }, ctx),
  ]);
  assert.equal(r1.blocks[0].state, 'known');
  assert.equal(r2.blocks[0].state, 'unloaded');

  // MineflayerAdapter strips WorldQuery uncertain block names and resolves lightweight dimension().
  const { bot, world } = createRealWorld([[0, 0]]);
  setWorldBlock(world, 2, 64, 2, 'oak_log');
  setWorldBlock(world, 3, 64, 2, 'stone');
  const uncertain = new Set(['2,64,2']);
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k), getEpoch: () => 1, getDimension: () => 'overworld' });
  const adapter = new MineflayerAdapter();
  let snapCalls = 0;
  adapter.driver = {
    dimension: () => 'overworld',
    snapshot: () => { snapCalls++; return { epoch: 1, dimension: 'overworld', pos: { x: 0.5, y: 64, z: 0.5 } }; },
    workPose: () => ({ feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
    worldSnapshot: (scope) => wq.snapshot(scope),
  };
  assert.equal(adapter.dimension(), 'overworld');
  assert.equal(snapCalls, 0);
  const adapterObs = await adapter.execute('mc.observe', {
    what: 'blocks',
    positions: [{ x: 2, y: 64, z: 2 }, { x: 3, y: 64, z: 2 }, { x: 16, y: 64, z: 0 }],
  }, ctx);
  assert.deepEqual(adapterObs.blocks[0], { pos: { x: 2, y: 64, z: 2 }, state: 'uncertain' });
  assert.equal('block' in adapterObs.blocks[0], false);
  assert.deepEqual(adapterObs.blocks[1], { pos: { x: 3, y: 64, z: 2 }, state: 'known', block: 'stone' });
  assert.deepEqual(adapterObs.blocks[2], { pos: { x: 16, y: 64, z: 0 }, state: 'unloaded' });
  assert.equal('block' in adapterObs.blocks[2], false);
});

test('probeNavigation projects reachable/blocked/unloaded verdicts read-only and mc.move safe navigates without edits', async () => {
  const b = new FakeBodyAdapter({ navigationMode: 'engine', position: { x: 0.5, y: 64, z: 0.5 } });
  b.connect('local', 1);
  const ctx = { epoch: 1, guard: () => {} };

  for (let x = 0; x <= 6; x++) {
    b.setBlock({ x, y: 63, z: 0 }, 'stone');
    b.setBlock({ x, y: 64, z: 0 }, 'air');
    b.setBlock({ x, y: 65, z: 0 }, 'air');
  }
  b.setBlock({ x: 6, y: 64, z: 0 }, 'stone');
  for (let x = 11; x <= 13; x++) {
    for (let z = -1; z <= 1; z++) {
      for (let y = 64; y <= 66; y++) {
        if (!(x === 12 && z === 0 && y === 64)) b.setBlock({ x, y, z }, 'stone');
      }
    }
  }
  b.setBlock({ x: 12, y: 64, z: 0 }, 'stone');

  const avail = await b.probeNavigation(Goals.reachFace([{ x: 6, y: 64, z: 0 }], 'dig', b.terrain()), { mode: 'safe' }, ctx);
  assert.equal(avail.diagnosis.code, 'route_available');
  assert.equal(b.walks.length, 0);

  const standAvail = await b.probeNavigation(Goals.within({ x: 2, y: 64, z: 0 }, 0), { mode: 'safe' }, ctx);
  assert.equal(standAvail.diagnosis.code, 'route_available');
  assert.equal(b.walks.length, 0);

  const walledBot = new FakeBodyAdapter({ navigationMode: 'engine', position: { x: 0.5, y: 64, z: 0.5 } });
  walledBot.connect('local', 1);
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      if (Math.abs(x) === 2 || Math.abs(z) === 2) {
        for (let y = 64; y <= 66; y++) walledBot.setBlock({ x, y, z }, 'stone');
      }
    }
  }
  walledBot.setBlock({ x: 8, y: 64, z: 0 }, 'stone');
  const blocked = await walledBot.probeNavigation(Goals.reachFace([{ x: 8, y: 64, z: 0 }], 'dig', walledBot.terrain()), { mode: 'safe' }, ctx);
  assert.equal(blocked.reached, false);
  assert.ok(typeof blocked.reason === 'string' && blocked.reason.length > 0);
  assert.equal(walledBot.walks.length, 0);

  const unloadedBot = new FakeBodyAdapter({ navigationMode: 'engine', position: { x: 0.5, y: 64, z: 0.5 } });
  unloadedBot.connect('local', 1);
  unloadedBot.setBlock({ x: 0, y: 64, z: 0 }, null);
  const incUnloaded = await unloadedBot.probeNavigation(Goals.within({ x: 2, y: 64, z: 0 }, 0), { mode: 'safe' }, ctx);
  assert.equal(incUnloaded.reached, false);
  assert.equal(incUnloaded.reason, 'unloaded');

  const seenSpecs = [];
  const origNav = b.navigate.bind(b);
  b.navigate = (goal, spec, navCtx) => { seenSpecs.push(spec); return origNav(goal, spec, navCtx); };
  const moveRes = await b.execute('mc.move', { to: { x: 2, y: 64, z: 0 }, range: 0, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2000 }, ctx);
  assert.equal(moveRes.status, 'ok');
  assert.equal(moveRes.reached, true);
  assert.equal(seenSpecs[0].mode, 'safe');
  assert.equal(seenSpecs[0].maxBreak, 0);
  assert.equal(seenSpecs[0].maxPlace, 0);
});

test('SectionIndex O(1) incremental patchPos/invalidatePos preserves cached section and skips no-op rev bumps', async () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  const wq = new WorldQuery({ bot, mcData });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));

  setWorldBlock(world, 2, 64, 2, 'oak_log');
  const first = await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 });
  assert.equal(first.length, 1);

  const cachedEntry = wq.sectionIndex.cache.get('0,4,0');
  assert.ok(cachedEntry);
  const revAfterBuild = wq.sectionRev;
  const colRevAfterBuild = wq.getColumnRev(0, 0);

  // Patching a second block keeps the EXACT same section cache entry object (no full 4096-block eviction!).
  setWorldBlock(world, 5, 64, 5, 'oak_log');
  assert.equal(wq.sectionIndex.cache.get('0,4,0'), cachedEntry);
  assert.equal(wq.sectionRev, revAfterBuild + 1);
  assert.equal(wq.getColumnRev(0, 0), colRevAfterBuild + 1);

  // Repeating the same stateId via patchPos does NOT bump sectionRev or colRev.
  const sameSid = mcData.blocksByName.oak_log.defaultState;
  assert.equal(wq.patchPos(5, 64, 5, sameSid), false);
  assert.equal(wq.sectionRev, revAfterBuild + 1);
  assert.equal(wq.getColumnRev(0, 0), colRevAfterBuild + 1);

  // Removing old oak_log via setWorldBlock updates indexed buckets cleanly.
  setWorldBlock(world, 2, 64, 2, 'air');
  const afterBreak = await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 });
  assert.deepEqual(afterBreak.map((m) => m.pos), [{ x: 5, y: 64, z: 5 }]);

  // SingleValueContainer section (0, -4, 0) converts smoothly in-place on first patch when cached.
  const singleResBefore = await wq.findBlocks({ origin: { x: 0, y: -60, z: 0 }, block: 'air', radius: 16, limit: 16 });
  assert.ok(singleResBefore.length > 0);
  const singleEntry = wq.sectionIndex.cache.get('0,-4,0');
  assert.equal(singleEntry.kind, 'single');
  setWorldBlock(world, 3, -60, 3, 'diamond_ore');
  assert.equal(wq.sectionIndex.cache.get('0,-4,0'), singleEntry);
  assert.equal(singleEntry.kind, 'indexed');
  const singleResAfter = await wq.findBlocks({ origin: { x: 0, y: -60, z: 0 }, block: 'diamond_ore', radius: 16 });
  assert.deepEqual(singleResAfter.map((m) => m.pos), [{ x: 3, y: -60, z: 3 }]);
});

test('WorldQuery supports #tags, names, yMin/yMax, origin, props={level:0}, and 26-neighbor cluster BFS', async () => {
  const chunks = [];
  for (let cx = -1; cx <= 2; cx++) {
    for (let cz = -1; cz <= 2; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  const setState = (x, y, z, name, props = {}) => {
    const def = mcData.blocksByName[name];
    let sid = def.defaultState;
    if (Object.keys(props).length && def.states?.length) {
      for (let id = def.minStateId; id <= def.maxStateId; id++) {
        const bp = Block.fromStateId(id, 0).getProperties();
        if (Object.entries(props).every(([k, v]) => String(bp[k]) === String(v))) {
          sid = id;
          break;
        }
      }
    }
    world.setBlockStateId(new Vec3(x, y, z), sid);
  };

  // Two diagonal ore veins at different Y bands + stations + logs
  setState(2, 10, 2, 'iron_ore');
  setState(3, 11, 3, 'deepslate_iron_ore');
  setState(12, 50, 12, 'coal_ore');
  setState(4, 64, 4, 'oak_log');
  setState(4, 65, 4, 'oak_log');
  setState(4, 66, 5, 'oak_log'); // diagonal tree branch
  setState(10, 64, 10, 'birch_log');
  setState(-2, 64, -2, 'crafting_table');
  setState(-3, 64, -2, 'blast_furnace');

  // Lava source (level 0) vs flowing lava (level 2)
  setState(5, 62, 5, 'lava', { level: 0 });
  setState(6, 62, 5, 'lava', { level: 2 });
  setState(7, 62, 5, 'lava', { level: 3 });

  const wq = new WorldQuery({ bot, mcData });

  // #ores + yMin/yMax (excludes coal_ore at y=50 while finding iron vein at y=10..11)
  const deepOres = await wq.findBlocks({ name: '#ores', yMin: 5, yMax: 20, radius: 64, limit: 16 });
  assert.equal(deepOres.length, 2);
  assert.deepEqual(deepOres.map((m) => m.block), ['deepslate_iron_ore', 'iron_ore']);

  // #stations + names
  const stations = await wq.findBlocks({ name: '#stations', radius: 32, limit: 16 });
  assert.deepEqual(stations.map((m) => m.block).sort(), ['blast_furnace', 'crafting_table']);
  const multi = await wq.findBlocks({ names: ['#stations', 'coal_ore'], radius: 32, limit: 16 });
  assert.equal(multi.length, 3);

  // props: { level: 0 } finds ONLY still lava source, ignoring flowing level 2/3
  const stillLava = await wq.findBlocks({ name: '#fluids', props: { level: 0 }, radius: 32, limit: 16 });
  assert.deepEqual(stillLava.map((m) => m.pos), [{ x: 5, y: 62, z: 5 }]);

  // cluster: true groups diagonal logs and returns full cluster count even when limit=2
  const logClusters = await wq.findBlocks({
    name: '#logs',
    origin: { x: 0.5, y: 64, z: 0.5 },
    radius: 32,
    limit: 2,
    cluster: true,
  });
  assert.equal(logClusters.length, 2);
  assert.deepEqual(logClusters[0].samplePos, { x: 4, y: 64, z: 4 });
  assert.equal(logClusters[0].count, 3);
  assert.equal(logClusters[0].minY, 64);
  assert.equal(logClusters[0].maxY, 66);
  assert.equal(logClusters[0].block, 'oak_log');
  assert.deepEqual(logClusters[1].samplePos, { x: 10, y: 64, z: 10 });
  assert.equal(logClusters[1].count, 1);
  assert.equal(logClusters[1].block, 'birch_log');
});

test('WorldQuery.observeBlocks and observeBox read sections directly (48m, <=128 blocks, <=4096 RLE, includeProps)', () => {
  const chunks = [];
  for (let cx = -3; cx <= 3; cx++) {
    for (let cz = -3; cz <= 3; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  // Spy on bot.blockAt to prove direct section reads bypass chunk.getBlock() / blockAt()!
  let blockAtCalls = 0;
  bot.blockAt = () => {
    blockAtCalls++;
    throw new Error('Should not allocate chunk.getBlock when bot.world exists');
  };

  setWorldBlock(world, 40, 64, 0, 'oak_stairs');
  setWorldBlock(world, 1, 64, 0, 'cave_air');
  setWorldBlock(world, 2, 64, 0, 'stone');
  setWorldBlock(world, 3, 64, 0, 'stone');
  setWorldBlock(world, 4, 64, 0, 'oak_planks');

  const uncertain = new Set(['4,64,0']);
  const wq = new WorldQuery({
    bot,
    mcData,
    isCellUncertain: (k) => uncertain.has(k),
    getEpoch: () => 2,
    getDimension: () => 'overworld',
  });

  // 1. observeBlocks up to 48m + includeProps + 128 positions
  const batchPositions = Array.from({ length: 120 }, (_, i) => ({ x: i % 40, y: 63, z: Math.floor(i / 40) }));
  batchPositions.push({ x: 40, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, { x: 4, y: 64, z: 0 });
  const obsWithProps = wq.observeBlocks({ positions: batchPositions, includeProps: true });
  assert.equal(obsWithProps.epoch, 2);
  assert.equal(obsWithProps.blocks.length, 123);
  const stairsRes = obsWithProps.blocks[120];
  assert.equal(stairsRes.state, 'known');
  assert.equal(stairsRes.block, 'oak_stairs');
  assert.ok(stairsRes.properties && typeof stairsRes.properties.facing === 'string');
  const caveAirRes = obsWithProps.blocks[121];
  assert.equal(caveAirRes.block, 'cave_air'); // Raw block name when includeProps: true
  const uncRes = obsWithProps.blocks[122];
  assert.deepEqual(uncRes, { pos: { x: 4, y: 64, z: 0 }, state: 'uncertain' });
  assert.equal('properties' in uncRes, false);

  // Beyond 48m throws BAD_ARGUMENT with wholeCallNotSent: true
  assert.throws(
    () => wq.observeBlocks({ positions: [{ x: 49, y: 64, z: 0 }] }),
    (err) => err.code === ERROR_CODES.BAD_ARGUMENT && err.details?.wholeCallNotSent === true
  );

  // 2. observeBox RLE in y -> z -> x order with includeProps: false & true + unloaded/uncertain sentinels
  const boxRes = wq.observeBox({ min: { x: 1, y: 64, z: 0 }, max: { x: 4, y: 64, z: 0 }, includeProps: false });
  assert.deepEqual(boxRes.size, { x: 4, y: 1, z: 1 });
  assert.equal(boxRes.complete, false); // cell 4,64,0 is uncertain
  assert.deepEqual(boxRes.palette, ['air', 'stone', 'uncertain']);
  assert.deepEqual(boxRes.rle, [[0, 1], [1, 2], [2, 1]]);

  const boxProps = wq.observeBox({ min: { x: 1, y: 64, z: 0 }, max: { x: 4, y: 64, z: 0 }, includeProps: true });
  assert.equal(boxProps.palette[0].block, 'cave_air');
  assert.equal(boxProps.palette[2].block, 'uncertain');
  assert.equal(boxProps.palette[2].props, null);

  // Full loaded 16x16x16 box (4096 cells) succeeds with complete: true
  uncertain.clear();
  const fullBox = wq.observeBox({ min: { x: 0, y: 60, z: 0 }, max: { x: 15, y: 75, z: 15 } });
  assert.deepEqual(fullBox.size, { x: 16, y: 16, z: 16 });
  assert.equal(fullBox.complete, true);
  assert.equal(fullBox.rle.reduce((sum, [, count]) => sum + count, 0), 4096);

  // Unloaded chunk inside box marks complete: false and uses 'unloaded' sentinel
  world.unloadColumn(3, 0);
  const partialBox = wq.observeBox({ min: { x: 47, y: 64, z: 0 }, max: { x: 48, y: 64, z: 0 } });
  assert.equal(partialBox.complete, false);
  assert.ok(partialBox.palette.includes('unloaded'));

  assert.equal(blockAtCalls, 0);
});

test('scanAround uses direct section reads, per-column surface cache, radius 24, and hazard breakdown', () => {
  const chunks = [];
  for (let cx = -2; cx <= 2; cx++) {
    for (let cz = -2; cz <= 2; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  let blockAtCalls = 0;
  bot.blockAt = () => {
    blockAtCalls++;
    throw new Error('scanAround should bypass chunk.getBlock when bot.world exists');
  };
  for (let x = -28; x <= 28; x++) {
    for (let z = -28; z <= 28; z++) {
      setWorldBlock(world, x, 63, z, 'stone');
    }
  }
  setWorldBlock(world, 2, 64, 0, 'lava');
  setWorldBlock(world, -2, 64, 0, 'fire');
  setWorldBlock(world, 0, 64, 2, 'cactus');
  setWorldBlock(world, 0, 64, -2, 'water');

  const wq = new WorldQuery({ bot, mcData });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));

  const body = {
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };

  const scan24 = scanAround(body, { radius: 24 });
  assert.equal(scan24.grid.length, 49);
  assert.equal(scan24.grid[24].length, 49);
  assert.equal(scan24.grid[24][24], '@');
  // Grid keeps '!' for hazards (legacy compatibility), while hazards field distinguishes lava/fire/other
  assert.equal(scan24.grid[24][26], '!');
  assert.equal(scan24.grid[24][22], '!');
  assert.equal(scan24.grid[26][24], '!');
  assert.equal(scan24.grid[22][24], '~');
  assert.equal(scan24.hazards.counts.lava, 1);
  assert.equal(scan24.hazards.counts.fire, 1);
  assert.equal(scan24.hazards.counts.other, 1);
  assert.equal(scan24.hazards.counts.water, 1);
  assert.equal(scan24.hazards.nearest.lava.block, 'lava');
  assert.equal(scan24.hazards.nearest.fire.block, 'fire');
  assert.equal(scan24.hazards.nearest.other.block, 'cactus');

  // Moving 1 block reuses cached column surfaces without calling blockAt, and column invalidation refreshes changes.
  bot.entity.position.x = 1.5;
  setWorldBlock(world, 3, 64, 0, 'magma_block');
  const movedScan = scanAround(body, { radius: 8 });
  assert.equal(movedScan.hazards.counts.fire, 2);
  assert.equal(blockAtCalls, 0);
});

test('WorldQuery rejects extreme finite coordinates without sx+1===sx loop and allows high flying Y', async () => {
  const { bot } = createRealWorld([[0, 0]]);
  const wq = new WorldQuery({ bot, mcData });

  for (const badOrigin of [
    { x: 1e16, y: 64, z: 0 },
    { x: 0, y: 1e16, z: 0 },
    { x: 0, y: 64, z: -1e16 },
    { x: 30_000_001, y: 64, z: 0 },
  ]) {
    await assert.rejects(
      () => wq.findBlocks({ origin: badOrigin, block: 'stone', radius: 24 }),
      { code: ERROR_CODES.BAD_ARGUMENT }
    );
    assert.throws(
      () => wq.findBlocksSync({ origin: badOrigin, block: 'stone', radius: 24 }),
      { code: ERROR_CODES.BAD_ARGUMENT }
    );
  }

  // Legitimate high-altitude / deep-void flying Y returns [] without hanging.
  assert.deepEqual(await wq.findBlocks({ origin: { x: 0, y: 2048, z: 0 }, block: 'stone', radius: 24 }), []);
  assert.deepEqual(await wq.findBlocks({ origin: { x: 0, y: -128, z: 0 }, block: 'stone', radius: 24 }), []);

  const fallbackBot = {
    registry: mcData,
    entity: { position: new Vec3(0.5, 2048, 0.5) },
    blockAt: () => null,
  };
  const fallbackWq = new WorldQuery({ bot: fallbackBot, mcData });
  assert.deepEqual(fallbackWq.findBlocksSync({ origin: { x: 0, y: 2048, z: 0 }, block: 'stone', radius: 16 }), []);
});

test('WorldQuery cluster: true marks truncated: true when raw matches saturate rawLimit', async () => {
  const chunks = [];
  for (let cx = -2; cx <= 2; cx++) {
    for (let cz = -2; cz <= 2; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  const stoneId = mcData.blocksByName.stone.defaultState;
  for (let cx = -2; cx <= 2; cx++) {
    for (let cz = -2; cz <= 2; cz++) {
      const col = world.getColumn(cx, cz);
      for (let y = 60; y <= 65; y++) {
        for (let lx = 0; lx < 16; lx++) {
          for (let lz = 0; lz < 16; lz++) {
            col.setBlockStateId(new Vec3(lx, y, lz), stoneId);
          }
        }
      }
    }
  }

  const wq = new WorldQuery({ bot, mcData });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));
  const saturatedAsync = await wq.findBlocks({
    origin: { x: 0.5, y: 64, z: 0.5 },
    block: 'stone',
    radius: 32,
    limit: 4,
    cluster: true,
  });
  assert.ok(saturatedAsync.length >= 1);
  assert.equal(saturatedAsync.truncated, true);
  assert.ok(saturatedAsync.every((c) => c.truncated === true));

  const saturatedSync = wq.findBlocksSync({
    origin: { x: 0.5, y: 64, z: 0.5 },
    block: 'stone',
    radius: 32,
    limit: 4,
    cluster: true,
  });
  assert.equal(saturatedSync.truncated, true);
  assert.ok(saturatedSync.every((c) => c.truncated === true));

  // Non-saturated cluster query (< 8192 matches) omits truncated flag.
  setWorldBlock(world, 2, 70, 2, 'oak_log');
  setWorldBlock(world, 2, 71, 2, 'oak_log');
  const smallCluster = await wq.findBlocks({
    origin: { x: 0.5, y: 70, z: 0.5 },
    block: 'oak_log',
    radius: 16,
    limit: 4,
    cluster: true,
  });
  assert.equal(smallCluster.length, 1);
  assert.equal(smallCluster.truncated, undefined);
  assert.equal('truncated' in smallCluster[0], false);
});

test('SectionIndex retires unloaded columns from colRevs, bounds colRevs LRU, and invalidates scanAround on reload', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0]]);
  for (let x = 0; x < 32; x++) {
    for (let z = 0; z < 16; z++) {
      setWorldBlock(world, x, 63, z, 'stone');
    }
  }

  const wq = new WorldQuery({ bot, mcData });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));
  world.on('chunkColumnLoad', (corner) => wq.invalidateColumn(Math.floor(corner.x / 16), Math.floor(corner.z / 16)));
  world.on('chunkColumnUnload', (corner) => wq.invalidateColumn(Math.floor(corner.x / 16), Math.floor(corner.z / 16)));

  const body = {
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };

  const scan1 = scanAround(body, { radius: 8 });
  assert.equal(scan1.hazards.counts.lava, 0);

  // scan1 ensured a positive colRev for chunk (0,0); patching inside it bumps colRevs strictly higher.
  const revBeforePatch = wq.getColumnRev(0, 0);
  assert.ok(revBeforePatch > 0);
  setWorldBlock(world, 2, 64, 0, 'torch');
  assert.equal(wq.sectionIndex.colRevs.has('0,0'), true);
  assert.equal(wq.getColumnRev(0, 0), revBeforePatch + 1);

  // Unloading chunk (0,0) retires its colRevs entry immediately.
  world.unloadColumn(0, 0);
  assert.equal(wq.sectionIndex.colRevs.has('0,0'), false);
  assert.equal(wq.getColumnRev(0, 0), 0);

  // Reloading chunk (0,0) with a new ChunkColumn invalidates stale scanAround surface cache via colRef/chunkColumnLoad.
  const reloadedCol = new ChunkColumn({ minY: -64, worldHeight: 384 });
  const stoneId = mcData.blocksByName.stone.defaultState;
  const lavaId = mcData.blocksByName.lava.defaultState;
  for (let lx = 0; lx < 16; lx++) {
    for (let lz = 0; lz < 16; lz++) {
      reloadedCol.setBlockStateId(new Vec3(lx, 63, lz), stoneId);
    }
  }
  reloadedCol.setBlockStateId(new Vec3(2, 64, 0), lavaId);
  world.setColumn(0, 0, reloadedCol, false);

  const scan2 = scanAround(body, { radius: 8 });
  assert.equal(scan2.hazards.counts.lava, 1);

  // Direct SectionIndex usage bounds colRevs to maxColRevs during long-running exploration.
  const bounded = new SectionIndex({ maxSections: 4, maxColRevs: 8 });
  for (let cx = 0; cx < 32; cx++) {
    bounded.invalidateColumn(cx, 0);
  }
  assert.equal(bounded.colRevs.size, 8);
  assert.equal(bounded.getColumnRev(0, 0), 0);
  assert.equal(bounded.getColumnRev(31, 0), 32);
});

test('R2-SF7: SectionIndex monotonic colRevSeq avoids revision collision after colRevs LRU eviction and invalidates scanAround', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0], [2, 0]]);
  for (let x = 0; x < 48; x++) {
    for (let z = 0; z < 16; z++) {
      setWorldBlock(world, x, 63, z, 'stone');
    }
  }
  const wq = new WorldQuery({ bot, mcData });
  wq.sectionIndex = new SectionIndex({ maxColRevs: 2 });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));

  const body = {
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };

  // Mutate col A (0,0) and cache surface cells via scanAround.
  setWorldBlock(world, 2, 64, 2, 'torch');
  const revA1 = wq.getColumnRev(0, 0);
  assert.equal(revA1, 1);
  const scan1 = scanAround(body, { radius: 8 });
  assert.equal(scan1.hazards.counts.lava, 0);

  // Evict col A via mutations in cols B (1,0) and C (2,0).
  setWorldBlock(world, 18, 64, 2, 'torch');
  setWorldBlock(world, 34, 64, 2, 'torch');
  assert.equal(wq.sectionIndex.colRevs.has('0,0'), false);
  assert.equal(wq.getColumnRev(0, 0), 0);

  // Mutating col A again must strictly exceed revA1 and invalidate cached scanAround surface cells.
  setWorldBlock(world, 2, 64, 2, 'lava');
  const revA2 = wq.getColumnRev(0, 0);
  assert.ok(revA2 > revA1, `expected revA2 (${revA2}) > revA1 (${revA1})`);
  const scan2 = scanAround(body, { radius: 8 });
  assert.equal(scan2.hazards.counts.lava, 1);
});

test('R2-SF7: scanning unmutated column before mutation and eviction avoids 0 -> mutation -> eviction -> 0 collision', () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0], [2, 0]]);
  for (let x = 0; x < 48; x++) {
    for (let z = 0; z < 16; z++) {
      setWorldBlock(world, x, 63, z, 'stone');
    }
  }
  const wq = new WorldQuery({ bot, mcData });
  wq.sectionIndex = new SectionIndex({ maxColRevs: 2 });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));

  const body = {
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };

  assert.equal(wq.getColumnRev(0, 0), 0);

  // Scanning unmutated col A allocates a positive rev via ensureColumnRev so surfaceMap never caches rev=0.
  const scan1 = scanAround(body, { radius: 8 });
  assert.equal(scan1.hazards.counts.lava, 0);
  const revAfterScan = wq.getColumnRev(0, 0);
  assert.ok(revAfterScan > 0);

  // Mutate col A, then evict it from colRevs via mutations in cols B (1,0) and C (2,0).
  setWorldBlock(world, 2, 64, 2, 'lava');
  setWorldBlock(world, 18, 64, 2, 'torch');
  setWorldBlock(world, 34, 64, 2, 'torch');
  assert.equal(wq.sectionIndex.colRevs.has('0,0'), false);
  assert.equal(wq.getColumnRev(0, 0), 0);

  // Rescanning col A allocates a fresh monotonic rev (> revAfterScan) and sees the updated hazard.
  const scan2 = scanAround(body, { radius: 8 });
  assert.equal(scan2.hazards.counts.lava, 1);
  assert.ok(wq.getColumnRev(0, 0) > revAfterScan);
});

test('M1-B: clusterMatches separates touching distinct ore types into typed clusters', async () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  setWorldBlock(world, 2, 64, 2, 'coal_ore');
  setWorldBlock(world, 2, 65, 2, 'coal_ore');
  setWorldBlock(world, 3, 64, 2, 'diamond_ore');
  setWorldBlock(world, 3, 65, 2, 'diamond_ore');

  const wq = new WorldQuery({ bot, mcData });
  const clusters = await wq.findBlocks({
    origin: { x: 0.5, y: 64, z: 0.5 },
    names: ['#ores'],
    radius: 16,
    limit: 8,
    cluster: true,
  });

  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].block, 'coal_ore');
  assert.equal(clusters[0].count, 2);
  assert.deepEqual(clusters[0].samplePos, { x: 2, y: 64, z: 2 });
  assert.equal(clusters[1].block, 'diamond_ore');
  assert.equal(clusters[1].count, 2);
  assert.deepEqual(clusters[1].samplePos, { x: 3, y: 64, z: 2 });
});

test('M1-B: block-center distance finds underfoot block within radius 1 and aligns indexed, single, mockCells, and fallback scans', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0]]);
  setWorldBlock(world, 0, 63, 0, 'diamond_ore');
  setWorldBlock(world, 1, 64, 0, 'diamond_ore');
  // Section-boundary case: block (15, 64, 0) in section (0, 4, 0) has center x=15.5 (0.5m from x=16.0).
  setWorldBlock(world, 15, 64, 0, 'coal_ore');
  // Uniform air section (0, -4, 0) test at negative y center boundary.
  const origin = { x: 0.5, y: 64, z: 0.5 };
  const wq = new WorldQuery({ bot, mcData });

  const underfootSync = wq.findBlocksSync({ origin, block: 'diamond_ore', radius: 1, limit: 4 });
  const underfootAsync = await wq.findBlocks({ origin, block: 'diamond_ore', radius: 1, limit: 4 });
  assert.deepEqual(underfootSync.map((m) => m.pos), [{ x: 0, y: 63, z: 0 }]);
  assert.deepEqual(underfootAsync.map((m) => m.pos), [{ x: 0, y: 63, z: 0 }]);
  assert.ok(Math.abs(underfootSync[0].distance - 0.5) < 1e-9);

  const twoRadius = await wq.findBlocks({ origin, block: 'diamond_ore', radius: 2, limit: 4 });
  assert.deepEqual(twoRadius.map((m) => m.pos), [{ x: 0, y: 63, z: 0 }, { x: 1, y: 64, z: 0 }]);
  assert.ok(Math.abs(twoRadius[1].distance - Math.hypot(1, 0.5, 0)) < 1e-9);

  // Chunk-seam block at x=15 (center 15.5) must not be pruned by sectionMinDistSq from origin x=16.0 with radius 0.5.
  const seamOrigin = { x: 16.0, y: 64.5, z: 0.5 };
  assert.deepEqual(
    wq.findBlocksSync({ origin: seamOrigin, block: 'coal_ore', radius: 0.5, limit: 1 }).map((m) => m.pos),
    [{ x: 15, y: 64, z: 0 }]
  );
  assert.deepEqual(
    (await wq.findBlocks({ origin: seamOrigin, block: 'coal_ore', radius: 0.5, limit: 1 })).map((m) => m.pos),
    [{ x: 15, y: 64, z: 0 }]
  );

  // Uniform section ('single' entry kind) block-center distance parity.
  const singleSecMatches = wq.findBlocksSync({ origin: { x: 0.5, y: -60, z: 0.5 }, block: 'air', radius: 0.5, limit: 4 });
  assert.deepEqual(singleSecMatches.map((m) => m.pos), [{ x: 0, y: -61, z: 0 }, { x: 0, y: -60, z: 0 }]);
  assert.ok(Math.abs(singleSecMatches[0].distance - 0.5) < 1e-9);

  // Mock cells & blockAt fallback parity.
  const cells = new Map([
    ['0,63,0', { name: 'diamond_ore' }],
    ['1,64,0', { name: 'diamond_ore' }],
  ]);
  const mockCellBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    cells,
  };
  assert.deepEqual(
    new WorldQuery({ bot: mockCellBot, mcData }).findBlocksSync({ origin, block: 'diamond_ore', radius: 1 }).map((m) => m.pos),
    [{ x: 0, y: 63, z: 0 }]
  );

  const fallbackBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt(p) {
      return p.x === 0 && p.y === 63 && p.z === 0
        ? { name: 'diamond_ore', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty' };
    },
  };
  const fallbackRes = new WorldQuery({ bot: fallbackBot, mcData }).findBlocksSync({ origin, block: 'diamond_ore', radius: 1 });
  assert.deepEqual(fallbackRes.map((m) => m.pos), [{ x: 0, y: 63, z: 0 }]);
  assert.ok(Math.abs(fallbackRes[0].distance - 0.5) < 1e-9);
});

test('M1-B: worldMinY derives valid negative Y bounds from loaded columns even when bot.game.minY is 0 fallback', async () => {
  const { bot, world } = createRealWorld([[0, 0]], -64, 384);
  setWorldBlock(world, 2, -58, 2, 'deepslate_diamond_ore');
  setWorldBlock(world, 2, 300, 2, 'iron_ore');
  // Simulate Mineflayer fallback metadata where game.minY=0 and game.height=256 while chunks are -64..319.
  bot.game = { dimension: 'overworld', minY: 0, height: 256 };

  const wq = new WorldQuery({ bot, mcData });
  const deepAsync = await wq.findBlocks({ origin: { x: 2.5, y: -58, z: 2.5 }, names: ['#ores'], radius: 8 });
  const deepSync = wq.findBlocksSync({ origin: { x: 2.5, y: -58, z: 2.5 }, names: ['#ores'], radius: 8 });
  const highSync = wq.findBlocksSync({ origin: { x: 2.5, y: 300, z: 2.5 }, names: ['#ores'], radius: 8 });

  assert.deepEqual(deepAsync.map((m) => m.pos), [{ x: 2, y: -58, z: 2 }]);
  assert.deepEqual(deepSync.map((m) => m.pos), [{ x: 2, y: -58, z: 2 }]);
  assert.deepEqual(highSync.map((m) => m.pos), [{ x: 2, y: 300, z: 2 }]);
});

test('M1-B: SectionIndex.patchPos falls back to invalidatePos on missing/null/non-integer stateId and stays idempotent', async () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  setWorldBlock(world, 2, 64, 2, 'coal_ore');
  const wq = new WorldQuery({ bot, mcData });
  const tables = getRegistryTables(bot.registry.blocksByStateId, bot.registry.blocksByName, mcData);

  assert.equal((await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'coal_ore', radius: 16 })).length, 1);
  assert.equal(wq.sectionIndex.cache.has('0,4,0'), true);

  // Valid object-form patchPos is idempotent on repeat.
  const diamondSid = mcData.blocksByName.diamond_ore.defaultState;
  assert.equal(wq.sectionIndex.patchPos({ x: 2, y: 64, z: 2 }, diamondSid, tables), true);
  const revAfterPatch = wq.sectionRev;
  const colRevAfterPatch = wq.getColumnRev(0, 0);
  assert.equal(wq.sectionIndex.patchPos({ x: 2, y: 64, z: 2 }, diamondSid, tables), false);
  assert.equal(wq.sectionRev, revAfterPatch);
  assert.equal(wq.getColumnRev(0, 0), colRevAfterPatch);

  // Invalid/missing/null stateId evicts cached section cleanly rather than leaving stale entries.
  for (const badState of [null, undefined, NaN, 1.5, -1, 'stone']) {
    await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'coal_ore', radius: 16 });
    assert.equal(wq.sectionIndex.cache.has('0,4,0'), true);
    const revBefore = wq.sectionRev;
    assert.equal(wq.sectionIndex.patchPos({ x: 2, y: 64, z: 2 }, badState, tables), true);
    assert.equal(wq.sectionIndex.cache.has('0,4,0'), false);
    assert.ok(wq.sectionRev > revBefore);
    // Second call on already-invalidated section is cleanly idempotent (returns false, cache stays empty).
    assert.equal(wq.sectionIndex.patchPos({ x: 2, y: 64, z: 2 }, badState, tables), false);
    assert.equal(wq.sectionIndex.cache.has('0,4,0'), false);
  }
});

test('P2-8 | resolveWorldBounds inspects only intersecting columns on radius=1 even with many distant dummy columns', async () => {
  const { bot, world } = createRealWorld([[0, 0]], -64, 384);
  setWorldBlock(world, 8, 64, 8, 'diamond_ore');
  for (let cx = 20; cx < 40; cx++) {
    for (let cz = 20; cz < 40; cz++) {
      world.async.columns[`${cx},${cz}`] = new ChunkColumn({ minY: -64, worldHeight: 384 });
    }
  }
  bot.game = { dimension: 'overworld', minY: 0, height: 256 };

  const touched = [];
  const origGetColumn = world.getColumn.bind(world);
  const origAsyncGetLoaded = world.async.getLoadedColumn.bind(world.async);
  world.getColumn = (cx, cz) => {
    touched.push(`${cx},${cz}`);
    return origGetColumn(cx, cz);
  };
  world.async.getLoadedColumn = (cx, cz) => {
    touched.push(`${cx},${cz}`);
    return origAsyncGetLoaded(cx, cz);
  };
  world.getColumns = () => {
    throw new Error('resolveWorldBounds must not call world.getColumns() for small radius queries');
  };

  const wq = new WorldQuery({ bot, mcData });
  const syncRes = wq.findBlocksSync({ origin: { x: 8.5, y: 64.5, z: 8.5 }, block: 'diamond_ore', radius: 1 });
  const asyncRes = await wq.findBlocks({ origin: { x: 8.5, y: 64.5, z: 8.5 }, block: 'diamond_ore', radius: 1 });

  assert.deepEqual(syncRes.map((m) => m.pos), [{ x: 8, y: 64, z: 8 }]);
  assert.deepEqual(asyncRes.map((m) => m.pos), [{ x: 8, y: 64, z: 8 }]);
  assert.ok(touched.length > 0 && touched.every((k) => k === '0,0'), `expected only chunk 0,0 touched, got ${touched}`);

  // Also test a getColumn-only world without async.getLoadedColumn.
  const getterTouched = [];
  const col0 = origGetColumn(0, 0);
  const getterBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: 0, height: 256 },
    entity: { position: new Vec3(8.5, 64, 8.5) },
    world: {
      getColumn(cx, cz) {
        getterTouched.push(`${cx},${cz}`);
        return cx === 0 && cz === 0 ? col0 : new ChunkColumn({ minY: -64, worldHeight: 384 });
      },
      getColumns() {
        throw new Error('resolveWorldBounds must not call world.getColumns()');
      },
    },
  };
  const getterWq = new WorldQuery({ bot: getterBot, mcData });
  assert.deepEqual(getterWq.findBlocksSync({ origin: { x: 8.5, y: 64.5, z: 8.5 }, block: 'diamond_ore', radius: 1 }).map((m) => m.pos), [
    { x: 8, y: 64, z: 8 },
  ]);
  assert.ok(getterTouched.length > 0 && getterTouched.every((k) => k === '0,0'));

  // Proxy-guarded plain object world.columns without getColumn must not trigger ownKeys / full object iteration.
  const rawCols = { '0,0': col0 };
  for (let cx = 20; cx < 40; cx++) {
    for (let cz = 20; cz < 40; cz++) {
      rawCols[`${cx},${cz}`] = new ChunkColumn({ minY: -64, worldHeight: 384 });
    }
  }
  const guardedCols = new Proxy(rawCols, {
    ownKeys() {
      throw new Error('resolveWorldBounds must not enumerate world.columns keys');
    },
  });
  const objBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: 0, height: 256 },
    entity: { position: new Vec3(8.5, 64, 8.5) },
    world: { columns: guardedCols },
  };
  const objWq = new WorldQuery({ bot: objBot, mcData });
  assert.deepEqual(objWq.findBlocksSync({ origin: { x: 8.5, y: 64.5, z: 8.5 }, block: 'diamond_ore', radius: 1 }).map((m) => m.pos), [
    { x: 8, y: 64, z: 8 },
  ]);

  // Map-backed world.columns resolves negative Y via direct .get() without iterating .values().
  const mapColumns = new Map([['0,0', col0]]);
  for (let cx = 20; cx < 40; cx++) {
    for (let cz = 20; cz < 40; cz++) {
      mapColumns.set(`${cx},${cz}`, new ChunkColumn({ minY: -64, worldHeight: 384 }));
    }
  }
  mapColumns.values = () => {
    throw new Error('resolveWorldBounds must not iterate world.columns Map');
  };
  const mapBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: 0, height: 256 },
    entity: { position: new Vec3(8.5, 64, 8.5) },
    world: { columns: mapColumns },
  };
  const mapWq = new WorldQuery({ bot: mapBot, mcData });
  const spec = mapWq._resolveQuerySpec({ origin: { x: 8.5, y: -58, z: 8.5 }, block: 'stone', radius: 1 }, mapBot);
  assert.equal(spec.worldMinY, -64);
  assert.equal(spec.worldMaxY, 320);
});

test('W2A-1: true MC 1.20.1 face occlusion (occludesFaceByStateId) in exposedOnly and fallback paths', async () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  const tables = getRegistryTables(mcData.blocksByStateId, mcData.blocksByName, mcData);
  assert.ok(tables.occludesFaceByStateId instanceof Uint8Array);
  assert.ok(tables.opaqueByStateId instanceof Uint8Array);

  const stoneId = mcData.blocksByName.stone.defaultState;
  const setState = (x, y, z, name, props = {}) => {
    const def = mcData.blocksByName[name];
    let sid = def.defaultState;
    if (Object.keys(props).length && def.states?.length) {
      for (let id = def.minStateId; id <= def.maxStateId; id++) {
        const bp = Block.fromStateId(id, 0).getProperties();
        if (Object.entries(props).every(([k, v]) => String(bp[k]) === String(v))) {
          sid = id;
          break;
        }
      }
    }
    world.setBlockStateId(new Vec3(x, y, z), sid);
  };

  // Fill a solid stone cube x: 1..13, y: 60..66, z: 1..13 so interior blocks are buried.
  for (let x = 1; x <= 13; x++) {
    for (let y = 60; y <= 66; y++) {
      for (let z = 1; z <= 13; z++) {
        world.setBlockStateId(new Vec3(x, y, z), stoneId);
      }
    }
  }

  const placeCase = (x, z, neighborName, neighborProps = {}) => {
    setState(x, 63, z, 'diamond_ore');
    setState(x, 64, z, neighborName, neighborProps);
  };

  // Occluded neighbors (must NOT count as exposed): lava, water, kelp, waterlogged bottom slab
  placeCase(3, 3, 'lava', { level: 0 });
  placeCase(3, 5, 'water', { level: 0 });
  placeCase(3, 7, 'kelp');
  placeCase(3, 9, 'oak_slab', { type: 'bottom', waterlogged: true });

  // Exposed neighbors (MUST count as exposed): oak_leaves, glass, oak_door, chest, dry oak_slab[bottom], tinted_glass, ice, slime_block
  placeCase(6, 3, 'oak_leaves', { waterlogged: false });
  placeCase(6, 5, 'glass');
  placeCase(6, 7, 'oak_door');
  placeCase(6, 9, 'chest', { waterlogged: false });
  placeCase(9, 3, 'oak_slab', { type: 'bottom', waterlogged: false });
  placeCase(9, 5, 'tinted_glass');
  placeCase(9, 7, 'ice');
  placeCase(9, 9, 'slime_block');

  const wq = new WorldQuery({ bot, mcData });
  const exposed = await wq.findBlocks({
    origin: { x: 6.5, y: 63.5, z: 6.5 },
    block: 'diamond_ore',
    radius: 12,
    limit: 32,
    exposedOnly: true,
  });

  const coords = exposed.map((m) => `${m.pos.x},${m.pos.z}`).sort();
  assert.deepEqual(coords, ['6,3', '6,5', '6,7', '6,9', '9,3', '9,5', '9,7', '9,9']);

  // Fallback blockAt path honors true occlusion and treats uncertain neighbors as occluding.
  const uncertain = new Set(['2,64,1']);
  const fbMap = new Map([
    ['1,64,1', { name: 'diamond_ore', boundingBox: 'block', stateId: mcData.blocksByName.diamond_ore.defaultState }],
    ['2,64,1', { name: 'air', boundingBox: 'empty', stateId: 0 }],
    ['3,64,1', { name: 'diamond_ore', boundingBox: 'block', stateId: mcData.blocksByName.diamond_ore.defaultState }],
    ['4,64,1', { name: 'oak_leaves', boundingBox: 'block', stateId: mcData.blocksByName.oak_leaves.defaultState }],
    ['7,64,1', { name: 'diamond_ore', boundingBox: 'block', stateId: mcData.blocksByName.diamond_ore.defaultState }],
    ['8,64,1', { name: 'lava', boundingBox: 'empty', stateId: mcData.blocksByName.lava.defaultState }],
  ]);
  const fbBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt(pos) {
      return fbMap.get(`${pos.x},${pos.y},${pos.z}`) ?? { name: 'stone', boundingBox: 'block', stateId: stoneId };
    },
  };
  const fbWq = new WorldQuery({ bot: fbBot, mcData, isCellUncertain: (k) => uncertain.has(k) });
  const fbRes = fbWq.findBlocksSync({ origin: { x: 0, y: 64, z: 0 }, block: 'diamond_ore', radius: 10, exposedOnly: true });
  assert.deepEqual(fbRes.map((m) => m.pos), [{ x: 3, y: 64, z: 1 }]);
});

test('W2A-1: SectionIndex.patchSectionBatch and 64-entry per-column dirty ring', async () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  const wq = new WorldQuery({ bot, mcData });
  const tables = getRegistryTables(bot.registry.blocksByStateId, bot.registry.blocksByName, mcData);
  setWorldBlock(world, 1, 64, 1, 'stone');

  await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 16 });
  const cachedSec = wq.sectionIndex.cache.get('0,4,0');
  assert.ok(cachedSec);
  const rev0 = wq.sectionRev;
  const colRev0 = wq.ensureColumnRev(0, 0);

  const oreSid = mcData.blocksByName.diamond_ore.defaultState;
  const goldSid = mcData.blocksByName.gold_ore.defaultState;
  const changed = wq.sectionIndex.patchSectionBatch(0, 4, 0, [
    { lx: 2, ly: 0, lz: 3, stateId: oreSid },
    { x: 4, y: 65, z: 5, stateId: goldSid },
  ], tables);
  assert.equal(changed, true);
  assert.equal(wq.sectionIndex.cache.get('0,4,0'), cachedSec);
  assert.equal(wq.sectionRev, rev0 + 1);
  assert.equal(wq.getColumnRev(0, 0), colRev0 + 1);

  const dirty = wq.sectionIndex.getColumnDirtySince(0, 0, colRev0);
  assert.equal(dirty.ok, true);
  assert.deepEqual(
    dirty.entries.map((e) => e.idx).sort((a, b) => a - b),
    [(3 << 4) | 2, (5 << 4) | 4].sort((a, b) => a - b)
  );
  assert.ok(dirty.entries.every((e) => e.rev === colRev0 + 1));

  const foundOres = await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, names: ['diamond_ore', 'gold_ore'], radius: 16 });
  assert.deepEqual(foundOres.map((m) => m.pos), [{ x: 2, y: 64, z: 3 }, { x: 4, y: 65, z: 5 }]);

  // No-op batch does not bump rev.
  const colRev1 = wq.getColumnRev(0, 0);
  assert.equal(wq.sectionIndex.patchSectionBatch(0, 4, 0, [{ lx: 2, ly: 0, lz: 3, stateId: oreSid }], tables), false);
  assert.equal(wq.getColumnRev(0, 0), colRev1);

  // Batch > 256 falls back to invalidateSection and marks dirty ring truncated.
  const bigBatch = Array.from({ length: 257 }, (_, i) => ({ lx: i & 15, ly: (i >> 8) & 15, lz: (i >> 4) & 15, stateId: oreSid }));
  assert.equal(wq.sectionIndex.patchSectionBatch(0, 4, 0, bigBatch, tables), true);
  assert.equal(wq.sectionIndex.cache.has('0,4,0'), false);
  assert.equal(wq.sectionIndex.getColumnDirtySince(0, 0, colRev1).ok, false);

  // Ring overflow (>64 entries) reports ok: false for revisions older than evicted entries, ok: true for recent.
  await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 16 });
  const preFloodRev = wq.ensureColumnRev(0, 0);
  let recentRev = preFloodRev;
  for (let i = 0; i < 66; i++) {
    const sid = (i % 2 === 0) ? oreSid : goldSid;
    wq.sectionIndex.patchPos(i & 15, 66, (i >> 4) & 15, sid, tables);
    if (i === 10) recentRev = wq.getColumnRev(0, 0);
  }
  assert.equal(wq.sectionIndex.getColumnDirtySince(0, 0, preFloodRev).ok, false);
  const tail = wq.sectionIndex.getColumnDirtySince(0, 0, recentRev);
  assert.equal(tail.ok, true);
  assert.equal(tail.entries.length, 55);
});

test('W2A-1: scanAround observer-independent cache, dirty-ring patching, [+4..-6] hazards/buried lava, markers, elevationRange, coverage, and uncertain cells', () => {
  const chunks = [];
  for (let cx = -1; cx <= 1; cx++) {
    for (let cz = -1; cz <= 1; cz++) {
      if (cx === 1 && cz === 1) continue; // leave (1,1) unloaded for coverage test
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  for (let x = -16; x <= 31; x++) {
    for (let z = -16; z <= 31; z++) {
      if (x >= 16 && z >= 16) continue;
      setWorldBlock(world, x, 63, z, 'stone');
    }
  }

  // Deep lava pit at y-3 (y=61) with air above at (3, 64..62, 0)
  setWorldBlock(world, 3, 63, 0, 'air');
  setWorldBlock(world, 3, 62, 0, 'air');
  setWorldBlock(world, 3, 61, 0, 'lava');

  // Buried lava at y-1 (y=63) sealed under solid stone step-up at y=64 at (5, 64, 0)
  setWorldBlock(world, 5, 63, 0, 'lava');
  setWorldBlock(world, 5, 64, 0, 'stone');

  // Markers in range: station, ore, climbable, portal, door
  setWorldBlock(world, 2, 64, 2, 'crafting_table');
  setWorldBlock(world, 2, 63, 3, 'diamond_ore');
  setWorldBlock(world, 2, 64, 4, 'ladder');
  setWorldBlock(world, 2, 64, 5, 'nether_portal');
  setWorldBlock(world, 2, 64, 6, 'oak_door');

  const uncertain = new Set();
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k) });
  world.on('blockUpdate', (oldB, newB) => wq.invalidatePos(newB?.position ?? oldB?.position));

  // Count section data reads in chunk (0,0) y=64..79 (secIdx 8 = 4 - (-4)) to prove 0 recomputes on pos.y jitter
  const col00 = world.getColumn(0, 0);
  const sec8Data = col00.sections[8].data;
  const origGet = sec8Data.get.bind(sec8Data);
  let sec8Reads = 0;
  sec8Data.get = (idx) => {
    sec8Reads++;
    return origGet(idx);
  };

  const body = {
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };

  bot.entity.position = new Vec3(0.5, 64.0, 0.5);
  const s1 = scanAround(body, { radius: 8 });
  assert.ok(sec8Reads > 0);

  // Deep lava at y-3 marks '!', buried lava beneath stone step-up at (5,64,0) marks '^'
  const at = (scan, x, z) => scan.grid[z + 8][x + 8];
  assert.equal(at(s1, 3, 0), '!');
  assert.equal(at(s1, 5, 0), '^');

  // Markers, elevationRange, and coverage
  assert.equal(s1.markers.stations[0].block, 'crafting_table');
  assert.deepEqual(s1.markers.stations[0].pos, { x: 2, y: 64, z: 2 });
  assert.equal(s1.markers.ores[0].block, 'diamond_ore');
  assert.equal(s1.markers.climbables[0].block, 'ladder');
  assert.equal(s1.markers.portals[0].block, 'nether_portal');
  assert.equal(s1.markers.doors[0].block, 'oak_door');
  assert.equal(s1.elevationRange.minY, 64);
  assert.equal(s1.elevationRange.maxY, 65);
  assert.equal(s1.coverage.totalCells, 289);
  assert.equal(s1.coverage.loadedCells, 289);
  assert.equal(s1.coverage.unloadedCells, 0);
  assert.equal(s1.coverage.uncertainCells, 0);
  assert.equal(s1.coverage.loadedRatio, 1);

  // Jittering pos.y (64.00 -> 64.03 -> 64.50) causes ZERO column recomputes!
  sec8Reads = 0;
  bot.entity.position = new Vec3(0.5, 64.03, 0.5);
  const s2 = scanAround(body, { radius: 8 });
  assert.equal(sec8Reads, 0);
  assert.equal(at(s2, 5, 0), '^');

  bot.entity.position = new Vec3(0.5, 64.5, 0.5);
  const s3 = scanAround(body, { radius: 8 });
  assert.equal(sec8Reads, 0);
  assert.equal(at(s3, 5, 0), '.'); // From y=64.50, surfaceY=65.0 is level '.'

  // Partial dirty-ring invalidation: mutating 1 block only recomputes 1 column cell (not all 256)
  sec8Reads = 0;
  setWorldBlock(world, 7, 64, 7, 'lava');
  const s4 = scanAround(body, { radius: 8 });
  assert.equal(at(s4, 7, 7), '!');
  assert.ok(sec8Reads > 0 && sec8Reads < 40, `Expected single-column recompute, got ${sec8Reads} reads`);

  // Uncertain cell renders '?' dynamically and NEVER persists into column cache
  bot.entity.position = new Vec3(0.5, 64.0, 0.5);
  uncertain.add('4,64,4');
  const sUnc = scanAround(body, { radius: 8 });
  assert.equal(at(sUnc, 4, 4), '?');
  assert.equal(sUnc.coverage.uncertainCells, 1);
  assert.equal(sUnc.coverage.loadedCells, 288);
  uncertain.clear();
  const sRestored = scanAround(body, { radius: 8 });
  assert.equal(at(sRestored, 4, 4), '.');
  assert.equal(sRestored.coverage.uncertainCells, 0);

  // Unloaded chunk (1,1) shows in unloadedCells when radius reaches x>=16, z>=16
  bot.entity.position = new Vec3(14.5, 64.0, 14.5);
  const sEdge = scanAround(body, { radius: 4 });
  assert.ok(sEdge.coverage.unloadedCells > 0);
  assert.ok(sEdge.coverage.loadedRatio < 1);
  assert.equal(sEdge.coverage.loadedCells + sEdge.coverage.unloadedCells + sEdge.coverage.uncertainCells, 81);
});

test('W2A-1: WorldQuery expanded #tags (#ores/#logs/#stations/#beds), isCellUncertain skipping, cluster early-exit, and non-enumerable coverage', async () => {
  const chunks = [];
  for (let cx = 0; cx <= 3; cx++) {
    chunks.push([cx, 0]);
  }
  const { bot, world } = createRealWorld(chunks);

  // Expanded #ores, #logs, #stations, #beds
  setWorldBlock(world, 1, 64, 1, 'ancient_debris');
  setWorldBlock(world, 2, 64, 1, 'bamboo_block');
  setWorldBlock(world, 2, 64, 2, 'stripped_bamboo_block');
  setWorldBlock(world, 2, 64, 3, 'oak_wood');
  setWorldBlock(world, 2, 64, 4, 'stripped_crimson_hyphae');
  setWorldBlock(world, 2, 64, 5, 'mushroom_stem'); // must NOT match #logs
  setWorldBlock(world, 3, 64, 1, 'brewing_stand');
  setWorldBlock(world, 3, 64, 2, 'shulker_box');
  setWorldBlock(world, 3, 64, 3, 'red_shulker_box');
  setWorldBlock(world, 3, 64, 4, 'ender_chest');
  setWorldBlock(world, 3, 64, 5, 'hopper');
  setWorldBlock(world, 4, 64, 1, 'red_bed');
  setWorldBlock(world, 4, 64, 2, 'white_bed');

  const uncertain = new Set(['2,64,2']);
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k) });

  const ores = await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, name: '#ores', radius: 12 });
  assert.deepEqual(ores.map((m) => m.block), ['ancient_debris']);
  // Non-enumerable coverage preserves Array.isArray and deepEqual
  assert.equal(Array.isArray(ores), true);
  assert.equal(Object.keys(ores).includes('coverage'), false);
  assert.ok(ores.coverage && ores.coverage.sectionsLoaded > 0 && ores.coverage.ratio <= 1);
  assert.deepEqual(ores, [{ block: 'ancient_debris', pos: { x: 1, y: 64, z: 1 }, distance: ores[0].distance, exposure: 'open_air' }]);

  const logs = await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, name: '#logs', radius: 12 });
  assert.deepEqual(logs.map((m) => m.block).sort(), ['bamboo_block', 'oak_wood', 'stripped_crimson_hyphae']);
  assert.equal(logs.coverage.uncertainSkipped, 1);

  const stations = await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, name: '#stations', radius: 12 });
  assert.deepEqual(stations.map((m) => m.block).sort(), ['brewing_stand', 'ender_chest', 'hopper', 'red_shulker_box', 'shulker_box']);

  const beds = wq.findBlocksSync({ origin: { x: 0.5, y: 64, z: 0.5 }, name: '#beds', radius: 12 });
  assert.deepEqual(beds.map((m) => m.block).sort(), ['red_bed', 'white_bed']);
  assert.equal(ALL_BED_BLOCKS.length, 16);

  // Cluster early-exit skips outer sections once top `limit` clusters are complete with -2 margin,
  // while NOT splitting a cluster that crosses a section boundary (x=15 -> x=16).
  const { bot: cBot, world: cWorld } = createRealWorld([[0, 0], [1, 0], [2, 0], [3, 0]]);
  // Cluster 1 at x=2, Cluster 2 crossing boundary x=15 & x=16, Cluster 3 far away at x=50
  setWorldBlock(cWorld, 2, 64, 2, 'coal_ore');
  setWorldBlock(cWorld, 15, 64, 2, 'coal_ore');
  setWorldBlock(cWorld, 16, 64, 2, 'coal_ore');
  setWorldBlock(cWorld, 50, 64, 2, 'coal_ore');
  const cwq = new WorldQuery({ bot: cBot, mcData });
  const builtSections = [];
  const origGetOrBuild = cwq.sectionIndex.getOrBuild.bind(cwq.sectionIndex);
  cwq.sectionIndex.getOrBuild = (sx, sy, sz, sec, tbl) => {
    builtSections.push(`${sx},${sy},${sz}`);
    return origGetOrBuild(sx, sy, sz, sec, tbl);
  };
  const clustered = await cwq.findBlocks({
    origin: { x: 0.5, y: 64, z: 0.5 },
    block: 'coal_ore',
    radius: 60,
    limit: 2,
    cluster: true,
  });
  assert.equal(clustered.length, 2);
  assert.equal(clustered[0].count, 1);
  assert.equal(clustered[1].count, 2); // (15,64,2) + (16,64,2) merged across section seam!
  assert.equal(builtSections.includes('3,4,0'), false); // outer section (3,4,0) skipped by early exit
});

test('W2A-1: TerrainView climbables/scaffolding/isCellUncertain/OOB Y/cached columns, ARMOR_STATS export, and dismount-physics isOnLadder', () => {
  assert.equal(ARMOR_STATS.diamond_chestplate.armor, 8);
  assert.equal(ARMOR_STATS.netherite_boots.toughness, 3);

  const { bot, world } = createRealWorld([[0, 0]]);
  setWorldBlock(world, 2, 63, 2, 'stone');
  setWorldBlock(world, 2, 64, 2, 'scaffolding');
  setWorldBlock(world, 2, 65, 2, 'twisting_vines');

  const uncertain = new Set(['4,64,4']);
  const tv = new TerrainView(bot, mcData, { isCellUncertain: (k) => uncertain.has(k) });

  for (const name of ['ladder', 'vine', 'weeping_vines', 'weeping_vines_plant', 'twisting_vines', 'twisting_vines_plant', 'cave_vines', 'cave_vines_plant', 'scaffolding']) {
    const desc = tv.describe(name);
    assert.equal(desc.isClimbable, true, `expected isClimbable true for ${name}`);
  }

  // Scaffolding allows body clearance inside while supporting standing on top (maxY = 1)
  assert.equal(tv.hasBodyClearance({ x: 2, y: 64, z: 2 }, 64), true);
  assert.equal(tv.surfaceAt({ x: 2, y: 65, z: 2 }), 65);

  // isCellUncertain honored in TerrainView.at() and fenced()
  assert.equal(tv.fenced({ x: 4, y: 64, z: 4 }), true);
  assert.equal(tv.fenced({ x: 2, y: 64, z: 2 }), false);
  const fencedDesc = tv.at({ x: 4, y: 64, z: 4 });
  assert.equal(fencedDesc.fenced, true);
  assert.equal(fencedDesc.loaded, true);

  // OOB Y (< minY or >= minY + height) returns unloaded
  assert.equal(tv.at({ x: 2, y: -65, z: 2 }).loaded, false);
  assert.equal(tv.at({ x: 2, y: 320, z: 2 }).loaded, false);

  // cached() tracks loadedColumns and unloadedColumns
  const cachedView = tv.cached();
  cachedView.at({ x: 2, y: 64, z: 2 });
  cachedView.at({ x: 20, y: 64, z: 20 });
  assert.equal(cachedView.loadedColumns.has('0,0'), true);
  assert.equal(cachedView.unloadedColumns.has('1,1'), true);

  // dismount-physics extended isOnLadder covers twisting_vines, weeping_vines, cave_vines, scaffolding
  const { Physics, PlayerState } = createClimbablePhysics();
  const ppWorld = {
    getBlock(pos) {
      return bot.blockAt(pos);
    },
  };
  const physics = Physics(mcData, ppWorld);
  for (const vineName of ['twisting_vines', 'twisting_vines_plant', 'weeping_vines', 'weeping_vines_plant', 'cave_vines', 'cave_vines_plant', 'scaffolding']) {
    setWorldBlock(world, 6, 64, 6, vineName);
    setWorldBlock(world, 6, 65, 6, vineName);
    const mockBot = {
      version: '1.20.1',
      registry: mcData,
      entity: {
        position: new Vec3(6.5, 64, 6.5),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        onGround: false,
        effects: {},
        isInWater: false,
        isInLava: false,
        isInWeb: false,
        isCollidedHorizontally: false,
        isCollidedVertically: false,
        elytraFlying: false,
      },
      inventory: { slots: [] },
      jumpTicks: 0,
      jumpQueued: false,
      fireworkRocketDuration: 0,
    };
    const controls = { forward: false, back: false, left: false, right: false, jump: true, sprint: false, sneak: false };
    const state = new PlayerState(mockBot, controls);
    physics.simulatePlayer(state, ppWorld);
    assert.ok(state.vel.y > 0, `Expected upward ladder climb velocity in ${vineName}, got ${state.vel.y}`);
  }
  assert.equal(typeof createGuardedPhysicsPlugin, 'function');
});

test('localSectionRev and SectionIndex.getLocalRev track (2r+1)x(2r+1) chunk neighborhood monotonically across mutations, retire, clear, and no-op patches', async () => {
  const chunks = [];
  for (let cx = -2; cx <= 5; cx++) {
    for (let cz = -2; cz <= 5; cz++) {
      chunks.push([cx, cz]);
    }
  }
  const { bot, world } = createRealWorld(chunks);
  for (let cx = -2; cx <= 5; cx++) {
    for (let cz = -2; cz <= 5; cz++) {
      setWorldBlock(world, cx * 16 + 1, 64, cz * 16 + 1, 'stone');
    }
  }
  let epoch = 1;
  const wq = new WorldQuery({ bot, mcData, getEpoch: () => epoch });
  const tables = getRegistryTables(bot.registry.blocksByStateId, bot.registry.blocksByName, mcData);
  const stoneSid = mcData.blocksByName.stone.defaultState;
  const oreSid = mcData.blocksByName.coal_ore.defaultState;
  const logSid = mcData.blocksByName.oak_log.defaultState;

  const centerPos = { x: 8, y: 64, z: 8 }; // chunk (0,0)
  const negPos = { x: -0.5, y: 64, z: -0.5 }; // chunk (-1,-1)
  const farPos = { x: 80, y: 64, z: 80 }; // chunk (5,5)

  assert.equal(wq.localSectionRev(centerPos, 1), 0);
  assert.equal(wq.sectionIndex.getLocalRev(null), wq.sectionRev);

  // Cache section (0,4,0) first so no-op stateId patches are skipped cleanly.
  await wq.findBlocks({ origin: centerPos, block: 'stone', radius: 12 });
  const revCached0 = wq.localSectionRev(centerPos, 1);
  const globalRev0 = wq.sectionRev;
  assert.equal(wq.patchPos(1, 64, 1, stoneSid), false);
  assert.equal(wq.localSectionRev(centerPos, 1), revCached0);
  assert.equal(wq.sectionRev, globalRev0);
  assert.equal(wq.sectionIndex.patchSectionBatch(0, 4, 0, [{ x: 1, y: 64, z: 1, stateId: stoneSid }], tables), false);
  assert.equal(wq.localSectionRev(centerPos, 1), revCached0);

  // Patch inside chunk (0,0) bumps radius-0 and radius-1 local revs, leaving farPos untouched.
  const farRev0 = wq.localSectionRev(farPos, 1);
  assert.equal(wq.patchPos(1, 64, 1, oreSid), true);
  const revAfterCenterPatch = wq.localSectionRev(centerPos, 1);
  const revRadius0AfterCenter = wq.localSectionRev(centerPos, 0);
  assert.ok(revAfterCenterPatch > revCached0);
  assert.ok(revRadius0AfterCenter > 0);
  assert.equal(wq.localSectionRev(farPos, 1), farRev0);

  // Patch in adjacent chunk (1,1) bumps radius-1 for centerPos, NOT radius-0 for centerPos, NOT farPos.
  await wq.findBlocks({ origin: { x: 17, y: 64, z: 17 }, block: 'stone', radius: 8 });
  assert.equal(wq.sectionIndex.patchSectionBatch(1, 4, 1, [{ x: 17, y: 64, z: 17, stateId: logSid }], tables), true);
  const revAfterNeighborBatch = wq.localSectionRev(centerPos, 1);
  assert.ok(revAfterNeighborBatch > revAfterCenterPatch);
  assert.equal(wq.localSectionRev(centerPos, 0), revRadius0AfterCenter);
  assert.equal(wq.localSectionRev(farPos, 1), farRev0);

  // Distant chunk (2,0) mutation leaves centerPos radius-1 unchanged, bumps centerPos radius-2 and (2,0) radius-1.
  const revRadius2Before = wq.localSectionRev(centerPos, 2);
  wq.invalidateSection(2, 4, 0);
  assert.equal(wq.localSectionRev(centerPos, 1), revAfterNeighborBatch);
  assert.ok(wq.localSectionRev(centerPos, 2) > revRadius2Before);

  // Negative coord neighborhood: (-1,-1) sees (-2,-2) mutation at chunkRadius=1, while centerPos (0,0) does not.
  const negRevBefore = wq.localSectionRev(negPos, 1);
  wq.invalidateColumn(-2, -2);
  assert.ok(wq.localSectionRev(negPos, 1) > negRevBefore);
  assert.equal(wq.localSectionRev(centerPos, 1), revAfterNeighborBatch);

  // Chunk unload (retire: true) inside centerPos neighborhood keeps colRevs retired=0 while strictly increasing localSectionRev,
  // and does NOT affect farPos.
  world.unloadColumn(1, 0);
  wq.invalidateColumn(1, 0);
  assert.equal(wq.sectionIndex.colRevs.has('1,0'), false);
  assert.equal(wq.getColumnRev(1, 0), 0);
  const revAfterUnload = wq.localSectionRev(centerPos, 1);
  assert.ok(revAfterUnload > revAfterNeighborBatch);
  assert.equal(wq.localSectionRev(farPos, 1), farRev0);

  // Uncached patchPos still advances colRev, localSectionRev, and dirty-cell ring.
  const preUncachedColRev = wq.ensureColumnRev(5, 5);
  const farBeforeUncached = wq.localSectionRev(farPos, 1);
  assert.equal(wq.patchPos(81, 64, 81, oreSid), false);
  assert.ok(wq.getColumnRev(5, 5) > preUncachedColRev);
  assert.ok(wq.localSectionRev(farPos, 1) > farBeforeUncached);
  assert.equal(wq.sectionIndex.getColumnDirtySince(5, 5, preUncachedColRev).ok, true);

  // clear() / epoch transition maintains strict monotonicity without dropping to 0 or colliding.
  const preClearCenter = wq.localSectionRev(centerPos, 1);
  const preClearFar = wq.localSectionRev(farPos, 1);
  epoch = 2;
  wq.clear();
  const postClearCenter = wq.localSectionRev(centerPos, 1);
  const postClearFar = wq.localSectionRev(farPos, 1);
  assert.ok(postClearCenter > preClearCenter);
  assert.ok(postClearFar > preClearFar);
  wq.invalidateSection(0, 4, 0);
  assert.ok(wq.localSectionRev(centerPos, 1) > postClearCenter);
  assert.equal(wq.localSectionRev(farPos, 1), postClearFar);

  // Bounded maxColRevs LRU eviction never makes getLocalRev decrease.
  const bounded = new SectionIndex({ maxColRevs: 2 });
  bounded.invalidateSection(0, 4, 0);
  const bRev0 = bounded.getLocalRev(centerPos, 1);
  bounded.invalidateSection(10, 4, 10);
  bounded.invalidateSection(20, 4, 20);
  assert.ok(bounded.getLocalRev(centerPos, 1) >= bRev0);
  bounded.invalidateSection(0, 4, 0);
  assert.ok(bounded.getLocalRev(centerPos, 1) > bRev0);
});

test('cluster early-exit throttling preserves accuracy across full-heap replacement and remaining sections', async () => {
  const chunks = [];
  for (let cx = 0; cx <= 5; cx++) {
    chunks.push([cx, 0]);
  }
  const { bot, world } = createRealWorld(chunks);
  // Build 12 distinct 1-block clusters at increasing X, plus a dense distant block wall in chunk 5
  // so cluster heap checks exercise throttling, seam-crossing, and early exit cleanly.
  for (let x = 2; x <= 40; x += 4) {
    setWorldBlock(world, x, 64, 2, 'coal_ore');
  }
  setWorldBlock(world, 82, 64, 2, 'coal_ore');

  const wq = new WorldQuery({ bot, mcData });
  const asyncClusters = await wq.findBlocks({
    origin: { x: 0.5, y: 64, z: 0.5 },
    block: 'coal_ore',
    radius: 90,
    limit: 3,
    cluster: true,
    yieldSections: 2,
    yieldBudgetMs: 0,
  });
  const syncClusters = wq.findBlocksSync({
    origin: { x: 0.5, y: 64, z: 0.5 },
    block: 'coal_ore',
    radius: 90,
    limit: 3,
    cluster: true,
  });

  assert.deepEqual(asyncClusters.map((c) => c.samplePos), [{ x: 2, y: 64, z: 2 }, { x: 6, y: 64, z: 2 }, { x: 10, y: 64, z: 2 }]);
  assert.deepEqual(syncClusters, asyncClusters);

  // Mock props and blockAt fallback props equivalence (via _matchesMockProps).
  const mockCellBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    cells: new Map([
      ['1,64,0', { name: 'lava', properties: { level: 0 } }],
      ['2,64,0', { name: 'lava', properties: { level: 2 } }],
      ['3,64,0', { name: 'lava', stateId: mcData.blocksByName.lava.defaultState }],
    ]),
  };
  const cellRes = new WorldQuery({ bot: mockCellBot, mcData }).findBlocksSync({
    origin: { x: 0.5, y: 64, z: 0.5 },
    name: 'lava',
    props: { level: 0 },
    radius: 8,
  });
  assert.deepEqual(cellRes.map((m) => m.pos), [{ x: 1, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }]);

  const fbBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt(p) {
      if (p.x === 1 && p.y === 64 && p.z === 0) return { name: 'lava', properties: { level: 0 } };
      if (p.x === 2 && p.y === 64 && p.z === 0) return { name: 'lava', properties: { level: 3 } };
      return { name: 'air', boundingBox: 'empty' };
    },
  };
  const fbRes = new WorldQuery({ bot: fbBot, mcData }).findBlocksSync({
    origin: { x: 0.5, y: 64, z: 0.5 },
    name: 'lava',
    props: { level: 0 },
    radius: 4,
  });
  assert.deepEqual(fbRes.map((m) => m.pos), [{ x: 1, y: 64, z: 0 }]);

  // Full-heap replacement accuracy + throttled _canEarlyExitClusters verification:
  // Saturate heap (rawLimit=256 for limit=1) in chunk 0 at dist 8..15, place closer block in chunk 1 at dist 3.5,
  // and ensure outer chunk 2 is skipped by early exit while closer cluster wins.
  const { bot: repBot, world: repWorld } = createRealWorld([[0, 0], [1, 0], [2, 0]]);
  for (let x = 0; x <= 3; x++) {
    for (let y = 64; y <= 71; y++) {
      for (let z = 0; z <= 7; z++) {
        setWorldBlock(repWorld, x, y, z, 'coal_ore');
      }
    }
  }
  setWorldBlock(repWorld, 16, 64, 14, 'coal_ore');
  setWorldBlock(repWorld, 35, 64, 14, 'coal_ore');
  const repWq = new WorldQuery({ bot: repBot, mcData });
  const builtRep = [];
  const origBuildRep = repWq.sectionIndex.getOrBuild.bind(repWq.sectionIndex);
  repWq.sectionIndex.getOrBuild = (sx, sy, sz, sec, tbl) => {
    builtRep.push(`${sx},${sy},${sz}`);
    return origBuildRep(sx, sy, sz, sec, tbl);
  };
  const repRes = await repWq.findBlocks({
    origin: { x: 12.5, y: 64.5, z: 14.5 },
    block: 'coal_ore',
    radius: 40,
    limit: 1,
    cluster: true,
  });
  assert.equal(repRes.length, 1);
  assert.deepEqual(repRes[0].samplePos, { x: 16, y: 64, z: 14 });
  assert.equal(builtRep.includes('2,4,0'), false);

  // Throttled _canEarlyExitClusters evaluates at most once every 4 scanned sections on sustained insertions.
  const denseChunks = [];
  for (let cx = 0; cx <= 10; cx++) denseChunks.push([cx, 0]);
  const { bot: thrBot, world: thrWorld } = createRealWorld(denseChunks);
  for (let cx = 0; cx <= 10; cx++) {
    setWorldBlock(thrWorld, cx * 16 + 4, 64, 4, 'coal_ore');
    setWorldBlock(thrWorld, cx * 16 + 8, 64, 4, 'coal_ore');
  }
  const thrWq = new WorldQuery({ bot: thrBot, mcData });
  let evalCount = 0;
  const origEarlyExit = thrWq._canEarlyExitClusters.bind(thrWq);
  thrWq._canEarlyExitClusters = (heap, spec, secCoord, tracker, remaining) => {
    const prevMod = tracker.lastModCount;
    const res = origEarlyExit(heap, spec, secCoord, tracker, remaining);
    if (tracker.lastModCount !== prevMod) evalCount++;
    return res;
  };
  const thrRes = await thrWq.findBlocks({
    origin: { x: 0.5, y: 64, z: 4.5 },
    block: 'coal_ore',
    radius: 170,
    limit: 20,
    cluster: true,
  });
  assert.ok(thrRes.length >= 10);
  assert.ok(evalCount < 8, `Expected throttled cluster evalCount < 8 across 11 chunks, got ${evalCount}`);
});

test('Wave 2 Red-Green | exposedOnly: "open_face" separates collision occlusion, water/kelp/seagrass, waterlogged slabs/stairs, lava/unloaded/uncertain, while preserving legacy true', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0]]);
  const stoneId = mcData.blocksByName.stone.defaultState;
  const setState = (x, y, z, name, props = {}) => {
    const def = mcData.blocksByName[name];
    let sid = def.defaultState;
    if (Object.keys(props).length && def.states?.length) {
      for (let id = def.minStateId; id <= def.maxStateId; id++) {
        const bp = Block.fromStateId(id, 0).getProperties();
        if (Object.entries(props).every(([k, v]) => String(bp[k]) === String(v))) {
          sid = id;
          break;
        }
      }
    }
    world.setBlockStateId(new Vec3(x, y, z), sid);
  };

  for (let x = 1; x <= 14; x++) {
    for (let y = 60; y <= 66; y++) {
      for (let z = 1; z <= 14; z++) {
        world.setBlockStateId(new Vec3(x, y, z), stoneId);
      }
    }
  }

  // Case A: top neighbor (y=64) over diamond_ore (y=63)
  const placeTop = (x, z, name, props = {}) => {
    setState(x, 63, z, 'diamond_ore');
    setState(x, 64, z, name, props);
  };
  placeTop(2, 2, 'water', { level: 0 });
  placeTop(2, 4, 'water', { level: 2 }); // flowing water level 2
  placeTop(2, 6, 'kelp');
  placeTop(2, 8, 'kelp_plant');
  placeTop(2, 10, 'seagrass');
  placeTop(2, 12, 'tall_seagrass');
  placeTop(4, 2, 'oak_slab', { type: 'top', waterlogged: true }); // bottom face y=0 open
  placeTop(4, 4, 'oak_slab', { type: 'bottom', waterlogged: true }); // bottom face y=0 solid -> occluded
  placeTop(4, 6, 'oak_stairs', { facing: 'north', half: 'bottom', waterlogged: true }); // bottom face y=0 full solid -> occluded
  placeTop(4, 8, 'oak_stairs', { facing: 'north', half: 'top', waterlogged: true }); // bottom face y=0 partial -> open
  placeTop(6, 2, 'lava', { level: 0 }); // lava must NOT count as open
  placeTop(6, 4, 'glass'); // legacy true counts as exposed, 'open_face' has solid collision cube -> occluded
  placeTop(6, 6, 'oak_leaves', { waterlogged: false }); // legacy true counts as exposed, 'open_face' has solid collision -> occluded
  placeTop(6, 8, 'air'); // uncertain neighbor -> excluded
  // Side waterlogged bottom slab at (8, 63, 3) beside diamond_ore at (8, 63, 2): side face has upper half open!
  setState(8, 63, 2, 'diamond_ore');
  setState(8, 63, 3, 'oak_slab', { type: 'bottom', waterlogged: true });
  // Unloaded chunk boundary: diamond_ore at (15, 63, 2) surrounded by stone on 5 loaded faces and unloaded x=16
  for (const [dx, dy, dz] of [[0, 1, 0], [0, -1, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
    setState(15 + dx, 63 + dy, 2 + dz, 'stone');
  }
  setState(15, 63, 2, 'diamond_ore');
  world.unloadColumn(1, 0);

  const uncertain = new Set(['6,64,8']);
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k) });

  const openFaceRes = await wq.findBlocks({
    origin: { x: 6.5, y: 63.5, z: 6.5 },
    block: 'diamond_ore',
    radius: 16,
    limit: 32,
    exposedOnly: 'open_face',
  });
  const openCoords = openFaceRes.map((m) => `${m.pos.x},${m.pos.z}`).sort();
  assert.deepEqual(openCoords, ['2,10', '2,12', '2,2', '2,4', '2,6', '2,8', '4,2', '4,8', '8,2']);

  // Legacy exposedOnly: true remains untouched
  const legacyRes = await wq.findBlocks({
    origin: { x: 6.5, y: 63.5, z: 6.5 },
    block: 'diamond_ore',
    radius: 16,
    limit: 32,
    exposedOnly: true,
  });
  assert.deepEqual(legacyRes.map((m) => `${m.pos.x},${m.pos.z}`).sort(), ['6,4', '6,6']);

  // Fallback/mockCells path handles flowing_water name directly as open face
  const mockBot = {
    registry: mcData,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    cells: new Map([
      ['1,64,1', 'diamond_ore'],
      ['2,64,1', 'flowing_water'],
      ['0,64,1', 'stone'], ['1,65,1', 'stone'], ['1,63,1', 'stone'], ['1,64,2', 'stone'], ['1,64,0', 'stone'],
    ]),
  };
  const mockWq = new WorldQuery({ bot: mockBot, mcData });
  assert.deepEqual(mockWq.findBlocksSync({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'diamond_ore', radius: 6, exposedOnly: 'open_face' }).map((m) => m.pos), [{ x: 1, y: 64, z: 1 }]);
  assert.deepEqual(mockWq.findBlocksSync({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'diamond_ore', radius: 6, exposedOnly: true }), []);
});

test('Wave 2 Red-Green | cluster: true does not let dense deposit (>256 blocks) starve closer/other clusters', async () => {
  const { bot, world } = createRealWorld([[0, 0], [1, 0]]);
  // Dense 320-block coal_ore cluster at dist 3..10 inside chunk (0,0)
  for (let x = 2; x <= 9; x++) {
    for (let y = 60; y <= 64; y++) {
      for (let z = 2; z <= 9; z++) {
        setWorldBlock(world, x, y, z, 'coal_ore');
      }
    }
  }
  // Second reachable vein at x=12..13, z=2 (still well within radius 24, dist ~12)
  setWorldBlock(world, 12, 64, 2, 'coal_ore');
  setWorldBlock(world, 13, 64, 2, 'coal_ore');

  const wq = new WorldQuery({ bot, mcData });
  const clusters = await wq.findBlocks({
    origin: { x: 0.5, y: 64, z: 0.5 },
    block: 'coal_ore',
    radius: 24,
    limit: 2,
    cluster: true,
  });
  assert.equal(clusters.length, 2, `Expected 2 clusters even when first cluster has 320 blocks, got ${clusters.length}`);
  assert.equal(clusters[0].count, 320);
  assert.deepEqual(clusters[1].samplePos, { x: 12, y: 64, z: 2 });
  assert.equal(clusters[1].count, 2);
});

test('Wave 2 Red-Green | scanAround records internal water surface/bed/overhead metadata and ignores irrelevant dy=-6..+4 uncertain cells', () => {
  const { bot, world } = createRealWorld([[0, 0]]);
  for (let x = 0; x < 16; x++) {
    for (let z = 0; z < 16; z++) {
      setWorldBlock(world, x, 63, z, 'stone');
    }
  }
  // Water column at (2,64,2) (depth 1, clear overhead) and (3,62..65,2) (deeper water with stone roof at y=66)
  setWorldBlock(world, 2, 64, 2, 'water');
  setWorldBlock(world, 3, 61, 2, 'stone');
  setWorldBlock(world, 3, 62, 2, 'water');
  setWorldBlock(world, 3, 63, 2, 'water');
  setWorldBlock(world, 3, 64, 2, 'water');
  setWorldBlock(world, 3, 65, 2, 'water');
  setWorldBlock(world, 3, 66, 2, 'stone');

  // Unrelated uncertain cells at dy=+4 (y=68) and buried dy=-5 (y=59) over walkable column (5, 64, 5)
  const uncertain = new Set(['5,68,5', '5,59,5']);
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k) });
  const body = {
    snapshot: () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, dimension: 'overworld', yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  };
  const scan = scanAround(body, { radius: 8 });
  const at = (x, z) => scan.grid[z + 8][x + 8];
  // Walkable column (5, 5) must remain '.' rather than blindly becoming '?'
  assert.equal(at(5, 5), '.');
  assert.equal(at(2, 2), '~');
  assert.equal(at(3, 2), '~');
  // Internal water metadata recorded accurately (non-enumerable)
  assert.ok(scan.waterMeta, 'expected non-enumerable waterMeta on scanAround result');
  assert.equal(Object.keys(scan).includes('waterMeta'), false);
  const wShallow = scan.waterMeta.get(2, 2);
  assert.ok(wShallow && Math.abs(wShallow.surfaceY - (64 + 8 / 9)) < 1e-6);
  assert.equal(wShallow.bedY, 64);
  assert.ok(wShallow.overheadClearance >= 1);
  assert.equal(wShallow.breathableSurface, true);
  const wCapped = scan.waterMeta.get(3, 2);
  assert.ok(wCapped && Math.abs(wCapped.surfaceY - (65 + 8 / 9)) < 1e-6);
  assert.equal(wCapped.bedY, 62);
  assert.equal(wCapped.overheadClearance, 0);
  assert.equal(wCapped.breathableSurface, false);
});

test('Wave 2 Red-Green | policies chooseMiningTool allows final 1-durability dig by default and reserves >1 when allowFinalDurability=false', async () => {
  const { chooseMiningTool } = await import('../../dist/body/policies.js');
  const stone = mcData.blocksByName.stone;
  const pickDef = mcData.itemsByName.iron_pickaxe;
  const oneDurPick = {
    name: 'iron_pickaxe',
    slot: 36,
    type: pickDef.id,
    itemId: pickDef.id,
    maxDurability: pickDef.maxDurability,
    damage: pickDef.maxDurability - 1,
  };
  const brokenPick = {
    name: 'iron_pickaxe',
    slot: 37,
    type: pickDef.id,
    itemId: pickDef.id,
    maxDurability: pickDef.maxDurability,
    damage: pickDef.maxDurability,
  };
  // Broken (0 durability) never selected
  const fromBroken = chooseMiningTool({ block: stone, items: [brokenPick], requirePick: true });
  assert.equal(fromBroken.item, null);
  assert.equal(fromBroken.reason, 'pickaxe_tier');

  // 1-durability pickaxe IS allowed when allowFinalDurability=true (default)
  const allowOne = chooseMiningTool({ block: stone, items: [oneDurPick], requirePick: true });
  assert.equal(allowOne.item, oneDurPick);

  // When allowFinalDurability=false (navigation/automated reserve), 1-durability pickaxe is rejected
  const reserveOne = chooseMiningTool({ block: stone, items: [oneDurPick], requirePick: true, allowFinalDurability: false });
  assert.equal(reserveOne.item, null);
  assert.equal(reserveOne.reason, 'pickaxe_tier');
});




