import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import {
  ARMOR_STATS, BoundedMatchHeap, DamageWindowTracker, SectionIndex, WorldQuery,
  buildThreatSample, buildToolSnapshot, classifyBlockExposure, clusterMatches,
  computeArmorAndToughness, computeSolidFaceMask, enumerateIntersectingSections,
  expandBlockPatterns, extractItemEnchants, faceCoversUnitSquare, getRegistryTables,
  isRangedThreatEntity, itemDamageUsed, parseToolInfo, readColumnStateId,
  readEntityHeldItems, readSectionStateId, sampleHostileProjectiles, sectionMinDistSq,
} from '../../dist/body/world-query/index.js';
import { isBlockFaceOccluding, isBlockFaceOpen } from '../../dist/body/world-query/exposure-filter.js';
import { cachedScanColumns, scanAround } from '../../dist/body/scan-around.js';
import { MineflayerAdapter, TripMemory, createMineflayerDriver } from '../../dist/body/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { SubchunkCache, TerrainView } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';
import { TacticalContext } from '../../dist/body/world/tactical-context.js';
import { ALL_BED_BLOCKS, ERROR_CODES as E } from '../../dist/contracts/index.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Block = require('prismarine-block')('1.20.1');
const ChunkColumn = require('prismarine-chunk')('1.20.1');
const World = require('prismarine-world')('1.20.1');

const stateIdCache = new Map();
function sidOf(name, props = null) {
  const key = props ? `${name}|${JSON.stringify(props)}` : name;
  if (stateIdCache.has(key)) return stateIdCache.get(key);
  const def = mcData.blocksByName[name];
  let sid = def.defaultState;
  if (props && Object.keys(props).length && def.states?.length) {
    for (let id = def.minStateId; id <= def.maxStateId; id++) {
      const bp = Block.fromStateId(id, 0).getProperties();
      if (Object.entries(props).every(([k, v]) => String(bp[k]) === String(v))) { sid = id; break; }
    }
  }
  stateIdCache.set(key, sid);
  return sid;
}

function chunksGrid(cx0, cx1, cz0, cz1, skip = null) {
  const out = [];
  for (let cx = cx0; cx <= cx1; cx++) for (let cz = cz0; cz <= cz1; cz++) if (!skip?.(cx, cz)) out.push([cx, cz]);
  return out;
}

function createRealWorld(chunkCoords, minY = -64, worldHeight = 384) {
  const world = new World(() => null, null, 0).sync;
  for (const [cx, cz] of chunkCoords) world.setColumn(cx, cz, new ChunkColumn({ minY, worldHeight }), false);
  const bot = {
    registry: mcData,
    game: { dimension: 'overworld', minY, height: worldHeight },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    world,
    blockAt(pos) { const b = world.getBlock(pos); if (b && !b.position) b.position = pos.floored(); return b; },
  };
  const set = (x, y, z, name, props = null) => world.setBlockStateId(new Vec3(x, y, z), sidOf(name, props));
  const setMany = (list) => { for (const [x, y, z, name, props] of list) set(x, y, z, name, props ?? null); };
  const fill = (x0, y0, z0, x1, y1, z1, name) => {
    const sid = sidOf(name);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) world.setBlockStateId(new Vec3(x, y, z), sid);
  };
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
  const makeBody = (wq) => ({
    snapshot: () => ({ pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, dimension: bot.game.dimension, yaw: 0 }),
    worldQuery: () => wq,
    session: { bot },
  });
  return { bot, world, set, setMany, fill, fillChunks, wire, makeBody };
}

const makeMockBot = ({ cells, blockAt, pos = new Vec3(0.5, 64, 0.5), minY = -64, height = 384 } = {}) => ({
  registry: mcData, game: { dimension: 'overworld', minY, height }, entity: { position: pos },
  ...(cells ? { cells } : {}), ...(blockAt ? { blockAt } : {}),
});

const stripExposure = (list) => list.map(({ exposure: _e, ...rest }) => rest);

function bruteForceFind(bot, { origin, blocks, radius, limit = Infinity, exposedOnly = false }) {
  const wanted = new Set(blocks);
  const occludes = getRegistryTables(mcData.blocksByStateId, mcData.blocksByName, mcData).occludesFaceByStateId;
  const isExp = (x, y, z) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => {
    const n = bot.blockAt(new Vec3(x + dx, y + dy, z + dz));
    return n && (n.stateId >= 0 && n.stateId < occludes.length ? occludes[n.stateId] === 0 : n.boundingBox !== 'block');
  });
  const out = [];
  const x0 = Math.floor(origin.x - 0.5 - radius), x1 = Math.ceil(origin.x - 0.5 + radius);
  const y0 = Math.max(bot.game.minY, Math.floor(origin.y - 0.5 - radius)), y1 = Math.min(bot.game.minY + bot.game.height - 1, Math.ceil(origin.y - 0.5 + radius));
  const z0 = Math.floor(origin.z - 0.5 - radius), z1 = Math.ceil(origin.z - 0.5 + radius);
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
    const d2 = (x + 0.5 - origin.x) ** 2 + (y + 0.5 - origin.y) ** 2 + (z + 0.5 - origin.z) ** 2;
    if (d2 > radius * radius) continue;
    const b = bot.blockAt(new Vec3(x, y, z));
    if (b && wanted.has(b.name) && (!exposedOnly || isExp(x, y, z))) out.push({ block: b.name, pos: { x, y, z }, distance: Math.sqrt(d2) });
  }
  out.sort((a, b) => a.distance - b.distance || a.pos.x - b.pos.x || a.pos.y - b.pos.y || a.pos.z - b.pos.z || a.block.localeCompare(b.block));
  return Number.isFinite(limit) ? out.slice(0, limit) : out;
}

test('sphere-AABB enumeration, negative coords, OctahedronIterator seam, and extreme bounds', async () => {
  const origin = { x: -0.5, y: 16.0, z: -0.5 };
  const keys17 = new Set(enumerateIntersectingSections(origin, 17).map((s) => `${s.sx},${s.sy},${s.sz}`));
  assert.ok(keys17.has('-1,1,-1') && keys17.has('-2,1,-1') && keys17.has('0,0,0') && !keys17.has('-2,1,-2'));
  assert.ok(new Set(enumerateIntersectingSections(origin, 24).map((s) => `${s.sx},${s.sy},${s.sz}`)).has('-2,1,-2'));
  assert.equal(sectionMinDistSq({ x: 15, y: 15, z: 15 }, 1, 1, 1), 3);
  for (const args of [[null, 10], [{ x: 30_000_001, y: 0, z: 0 }, 10], [{ x: 0, y: 0, z: 0 }, -1], [{ x: 0, y: 0, z: 0 }, 10, { minY: 100, maxY: 50 }]]) {
    assert.deepEqual(enumerateIntersectingSections(...args), []);
  }

  // OctahedronIterator seam: >16 distant stones in section (0,0,0) must not hide (16,16,16) from (15,15,15).
  const { bot, fill, set } = createRealWorld([[0, 0], [1, 0], [0, 1], [1, 1]]);
  fill(0, 5, 0, 6, 5, 6, 'stone');
  set(16, 16, 16, 'stone');
  const wq = new WorldQuery({ bot, mcData });
  const seam = { x: 15, y: 15, z: 15 };
  const single = await wq.findBlocks({ origin: seam, block: 'stone', radius: 24, limit: 1 });
  assert.deepEqual(single[0].pos, { x: 16, y: 16, z: 16 });
  assert.ok(Math.abs(single[0].distance - Math.hypot(1.5, 1.5, 1.5)) < 1e-9);
  assert.deepEqual(wq.findBlocksSync({ origin: seam, block: 'stone', radius: 24, limit: 16 })[0].pos, { x: 16, y: 16, z: 16 });

  for (const bad of [{ x: 1e16, y: 64, z: 0 }, { x: 0, y: 1e16, z: 0 }, { x: 0, y: 64, z: -1e16 }, { x: 30_000_001, y: 64, z: 0 }]) {
    await assert.rejects(() => wq.findBlocks({ origin: bad, block: 'stone', radius: 24 }), { code: E.BAD_ARGUMENT });
    assert.throws(() => wq.findBlocksSync({ origin: bad, block: 'stone', radius: 24 }), { code: E.BAD_ARGUMENT });
  }
  assert.throws(() => wq.findBlocksSync({ origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: 30_000_001 }), { code: E.BAD_ARGUMENT });
  for (const q of [
    { origin: { x: 0, y: 2048, z: 0 }, block: 'stone', radius: 24 },
    { origin: { x: 0, y: -128, z: 0 }, block: 'stone', radius: 24 },
    { origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: -1 },
    { origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: 8, yMin: 80, yMax: 70 },
  ]) assert.deepEqual(await wq.findBlocks(q), []);
  assert.deepEqual(new WorldQuery({ bot: { registry: mcData, entity: { position: new Vec3(0, 64, 0) } }, mcData }).findBlocksSync({ block: 'stone', radius: 8 }), []);
});

test('radius 48 sparse, dense, negative-coord, multi-block, and exposedOnly (at-most-once) match brute-force', async () => {
  const { bot, fillChunks, setMany } = createRealWorld(chunksGrid(-3, 3, -3, 3));
  const stoneSid = sidOf('stone'), dirtSid = sidOf('dirt');
  fillChunks(-3, 3, -3, 3, 60, 63, (y) => (y === 63 ? dirtSid : stoneSid));
  const sparseTargets = [
    [-1, 64, -1, 'coal_ore'], [-16, 65, -16, 'deepslate_coal_ore'], [-33, 64, 18, 'coal_ore'],
    [34, 66, -29, 'deepslate_coal_ore'], [15, 64, 15, 'coal_ore'], [16, 65, 16, 'coal_ore'], [-47, 64, 0, 'coal_ore'],
  ];
  setMany([...sparseTargets, [-2, 65, -2, 'stone'], [-2, 61, -2, 'stone']]);

  const wq = new WorldQuery({ bot, mcData });
  const origin = { x: -0.25, y: 64.0, z: -0.75 };
  const actualSparse = await wq.findBlocks({ origin, types: ['coal_ore', 'deepslate_coal_ore'], radius: 48, limit: 64 });
  assert.deepEqual(stripExposure(actualSparse), bruteForceFind(bot, { origin, blocks: ['coal_ore', 'deepslate_coal_ore'], radius: 48, limit: 64 }));
  assert.ok(actualSparse.length === sparseTargets.length && actualSparse.every((m) => ['open_air', 'open_water', 'buried'].includes(m.exposure)));

  const actualDense = await wq.findBlocks({ origin, block: 'stone', radius: 32, limit: 100, exposedOnly: false });
  assert.deepEqual(stripExposure(actualDense), bruteForceFind(bot, { origin, blocks: ['stone'], radius: 32, limit: 100, exposedOnly: false }));

  const seenExp = new Map();
  const checkedWq = new WorldQuery({
    bot, mcData,
    isExposed: (p) => {
      const k = `${p.x},${p.y},${p.z}`;
      seenExp.set(k, (seenExp.get(k) ?? 0) + 1);
      return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))?.boundingBox !== 'block');
    },
  });
  const actualExp = await checkedWq.findBlocks({ origin, block: 'stone', radius: 20, limit: 48, exposedOnly: true });
  assert.deepEqual(stripExposure(actualExp), bruteForceFind(bot, { origin, blocks: ['stone'], radius: 20, limit: 48, exposedOnly: true }));
  for (const [k, count] of seenExp) assert.equal(count, 1, `duplicate exposure check for ${k}`);
});

test('DirectPaletteContainer (>16 states), block-center parity across scan paths, and worldMinY derivation', async () => {
  const { bot, set, setMany } = createRealWorld([[0, 0], [1, 0]]);
  [
    'stone', 'granite', 'polished_granite', 'diorite', 'polished_diorite', 'andesite', 'polished_andesite',
    'deepslate', 'cobblestone', 'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
    'dark_oak_planks', 'sandstone', 'red_sandstone', 'bricks', 'netherrack', 'obsidian',
  ].forEach((n, i) => set(i % 16, 80, Math.floor(i / 16), n));
  const wq = new WorldQuery({ bot, mcData });
  assert.deepEqual((await wq.findBlocks({ origin: { x: 0, y: 80, z: 0 }, blocks: ['obsidian', 'bricks'], radius: 24, limit: 8 })).map((r) => r.block), ['bricks', 'obsidian']);

  setMany([[0, 63, 0, 'diamond_ore'], [1, 64, 0, 'diamond_ore'], [15, 64, 0, 'coal_ore']]);
  const origin = { x: 0.5, y: 64, z: 0.5 };
  const ufSync = wq.findBlocksSync({ origin, block: 'diamond_ore', radius: 1, limit: 4 });
  assert.deepEqual(ufSync.map((m) => m.pos), [{ x: 0, y: 63, z: 0 }]);
  assert.deepEqual((await wq.findBlocks({ origin, block: 'diamond_ore', radius: 1, limit: 4 })).map((m) => m.pos), [{ x: 0, y: 63, z: 0 }]);
  assert.ok(Math.abs(ufSync[0].distance - 0.5) < 1e-9);
  assert.ok(Math.abs((await wq.findBlocks({ origin, block: 'diamond_ore', radius: 2, limit: 4 }))[1].distance - Math.hypot(1, 0.5, 0)) < 1e-9);

  const seamOrigin = { x: 16.0, y: 64.5, z: 0.5 };
  assert.deepEqual(wq.findBlocksSync({ origin: seamOrigin, block: 'coal_ore', radius: 0.5, limit: 1 }).map((m) => m.pos), [{ x: 15, y: 64, z: 0 }]);
  assert.deepEqual((await wq.findBlocks({ origin: seamOrigin, block: 'coal_ore', radius: 0.5, limit: 1 })).map((m) => m.pos), [{ x: 15, y: 64, z: 0 }]);

  // SingleValueContainer (0,-4,0) parity + uncertain skip.
  const singleRes = new WorldQuery({ bot, mcData, isCellUncertain: (k) => k === '0,-61,0' }).findBlocksSync({ origin: { x: 0.5, y: -60, z: 0.5 }, block: 'air', radius: 0.5, limit: 4 });
  assert.deepEqual(singleRes.map((m) => m.pos), [{ x: 0, y: -60, z: 0 }]);
  assert.equal(singleRes.coverage.uncertainSkipped, 1);

  // Mock cells + props + uncertain skip; blockAt fallback Vec3 + props + uncertain skip + unloaded stats + registry table cache.
  const cells = new Map([
    ['0,63,0', { name: 'diamond_ore' }], ['1,64,0', { name: 'diamond_ore' }],
    ['2,64,0', { name: 'lava', properties: { level: 0 } }], ['3,64,0', { name: 'lava', properties: { level: 2 } }],
    ['4,64,0', { name: 'lava', stateId: sidOf('lava', { level: 0 }) }],
  ]);
  const mcWq = new WorldQuery({ bot: makeMockBot({ cells }), mcData, isCellUncertain: (k) => k === '1,64,0' });
  assert.deepEqual(mcWq.findBlocksSync({ origin, block: 'diamond_ore', radius: 3 }).map((m) => m.pos), [{ x: 0, y: 63, z: 0 }]);
  assert.deepEqual(mcWq.findBlocksSync({ origin, name: 'lava', props: { level: 0 }, radius: 8 }).map((m) => m.pos), [{ x: 2, y: 64, z: 0 }, { x: 4, y: 64, z: 0 }]);

  const fbBot = makeMockBot({
    blockAt(p) {
      assert.ok(p instanceof Vec3);
      if (p.x === 0 && p.y === 63 && p.z === 0) return { name: 'diamond_ore', boundingBox: 'block' };
      if (p.x === 1 && p.y === 64 && p.z === 0) return { name: 'lava', properties: { level: 0 } };
      if (p.x === 2 && p.y === 64 && p.z === 0) return { name: 'lava', properties: { level: 3 } };
      return p.x >= 16 ? null : { name: 'air', boundingBox: 'empty' };
    },
  });
  const fbUnc = new WorldQuery({ bot: fbBot, mcData, isCellUncertain: (k) => k === '0,63,0' }).findBlocksSync({ origin, block: 'diamond_ore', radius: 2 });
  assert.equal(fbUnc.length, 0);
  assert.equal(fbUnc.coverage.uncertainSkipped, 1);
  assert.deepEqual(new WorldQuery({ bot: fbBot, mcData }).findBlocksSync({ origin, name: 'lava', props: { level: 0 }, radius: 4 }).map((m) => m.pos), [{ x: 1, y: 64, z: 0 }]);
  assert.equal(getRegistryTables(null, null, mcData), getRegistryTables(undefined, undefined, mcData));

  // Negative/high Y derived from loaded columns even when bot.game has 0..256 fallback.
  setMany([[2, -58, 2, 'deepslate_diamond_ore'], [2, 300, 2, 'iron_ore']]);
  bot.game = { dimension: 'overworld', minY: 0, height: 256 };
  assert.deepEqual((await wq.findBlocks({ origin: { x: 2.5, y: -58, z: 2.5 }, names: ['#ores'], radius: 8 })).map((m) => m.pos), [{ x: 2, y: -58, z: 2 }]);
  assert.deepEqual(wq.findBlocksSync({ origin: { x: 2.5, y: 300, z: 2.5 }, names: ['#ores'], radius: 8 }).map((m) => m.pos), [{ x: 2, y: 300, z: 2 }]);
});

test('resolveWorldBounds inspects only intersecting columns (getColumn, Proxy, Map) and handles >256 chunks / getColumns', () => {
  const { bot, world, set } = createRealWorld([[0, 0]], -64, 384);
  set(8, 64, 8, 'diamond_ore');
  for (let cx = 20; cx < 30; cx++) for (let cz = 20; cz < 30; cz++) world.async.columns[`${cx},${cz}`] = new ChunkColumn({ minY: -64, worldHeight: 384 });
  bot.game = { dimension: 'overworld', minY: 0, height: 256 };

  const touched = [], origGetCol = world.getColumn.bind(world), origAsyncLoaded = world.async.getLoadedColumn.bind(world.async);
  world.getColumn = (cx, cz) => (touched.push(`${cx},${cz}`), origGetCol(cx, cz));
  world.async.getLoadedColumn = (cx, cz) => (touched.push(`${cx},${cz}`), origAsyncLoaded(cx, cz));
  world.getColumns = () => { throw new Error('must not call world.getColumns on small radius'); };

  const q1 = { origin: { x: 8.5, y: 64.5, z: 8.5 }, block: 'diamond_ore', radius: 1 };
  assert.deepEqual(new WorldQuery({ bot, mcData }).findBlocksSync(q1).map((m) => m.pos), [{ x: 8, y: 64, z: 8 }]);
  assert.ok(touched.length > 0 && touched.every((k) => k === '0,0'));

  const col0 = origGetCol(0, 0);
  const mkBot = (w) => ({ registry: mcData, game: { dimension: 'overworld', minY: 0, height: 256 }, entity: { position: new Vec3(8.5, 64, 8.5) }, world: w });
  const gTouched = [];
  assert.deepEqual(new WorldQuery({ bot: mkBot({ getColumn: (cx, cz) => (gTouched.push(`${cx},${cz}`), cx === 0 && cz === 0 ? col0 : null), getColumns() { throw new Error('no'); } }), mcData }).findBlocksSync(q1).map((m) => m.pos), [{ x: 8, y: 64, z: 8 }]);
  assert.ok(gTouched.every((k) => k === '0,0'));

  const guardedCols = new Proxy({ '0,0': col0 }, { ownKeys() { throw new Error('no ownKeys'); } });
  assert.deepEqual(new WorldQuery({ bot: mkBot({ columns: guardedCols }), mcData }).findBlocksSync(q1).map((m) => m.pos), [{ x: 8, y: 64, z: 8 }]);

  const mapCols = new Map([['0,0', col0]]);
  mapCols.values = () => { throw new Error('no Map iteration'); };
  const mapBot = mkBot({ columns: mapCols });
  const specMap = new WorldQuery({ bot: mapBot, mcData })._resolveQuerySpec({ origin: { x: 8.5, y: -58, z: 8.5 }, block: 'stone', radius: 1 }, mapBot);
  assert.equal(specMap.worldMinY, -64);
  assert.equal(specMap.worldMaxY, 320);

  // getColumns()-only world + >256 chunk fallback + section-count-only column.
  const gcBot = mkBot({ getColumns: () => [{ column: col0 }] });
  assert.equal(new WorldQuery({ bot: gcBot, mcData })._resolveQuerySpec({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 4 }, gcBot).worldMinY, -64);
  const bigBot = mkBot({ columns: new Map([['50,50', { minY: -64, worldHeight: 384 }], ['0,0', { sections: new Array(24) }]]) });
  assert.equal(new WorldQuery({ bot: bigBot, mcData })._resolveQuerySpec({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 200 }, bigBot).worldMinY, -64);
});

test('expandBlockPatterns (#ores/#logs/#stations/#beds/#fluids), yMin/yMax, props, and unknown tag errors', async () => {
  assert.ok(expandBlockPatterns(['#ores']).includes('ancient_debris') && expandBlockPatterns(['#logs']).includes('oak_log'));
  assert.ok(expandBlockPatterns(['#stations'], { custom_shulker_box: { id: 999 } }).includes('custom_shulker_box'));
  assert.deepEqual(expandBlockPatterns(['minecraft:stone', 'stone', '', null]), ['stone']);
  assert.throws(() => expandBlockPatterns(['#nonexistent']), { code: E.BAD_ARGUMENT });

  const { bot, setMany } = createRealWorld(chunksGrid(0, 1, -1, 1));
  setMany([
    [2, 10, 2, 'iron_ore'], [3, 11, 3, 'deepslate_iron_ore'], [12, 50, 12, 'coal_ore'], [1, 64, 1, 'ancient_debris'],
    [2, 64, 1, 'bamboo_block'], [2, 64, 2, 'stripped_bamboo_block'], [2, 64, 3, 'oak_wood'], [2, 64, 4, 'stripped_crimson_hyphae'],
    [2, 64, 5, 'mushroom_stem'], [3, 64, 1, 'brewing_stand'], [3, 64, 2, 'shulker_box'], [3, 64, 3, 'red_shulker_box'],
    [3, 64, 4, 'ender_chest'], [3, 64, 5, 'hopper'], [4, 64, 1, 'red_bed'], [4, 64, 2, 'white_bed'],
    [5, 62, 5, 'lava', { level: 0 }], [6, 62, 5, 'lava', { level: 2 }],
  ]);
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => k === '2,64,2' });
  const o = { x: 0.5, y: 64, z: 0.5 };

  assert.deepEqual((await wq.findBlocks({ name: '#ores', yMin: 5, yMax: 20, radius: 64, limit: 16 })).map((m) => m.block), ['deepslate_iron_ore', 'iron_ore']);
  const surf = await wq.findBlocks({ origin: o, name: '#ores', yMin: 60, yMax: 70, radius: 12 });
  assert.ok(Array.isArray(surf) && !Object.keys(surf).includes('coverage') && surf.coverage.sectionsLoaded > 0 && surf.coverage.ratio <= 1);
  assert.deepEqual(surf, [{ block: 'ancient_debris', pos: { x: 1, y: 64, z: 1 }, distance: surf[0].distance, exposure: 'open_air' }]);

  const logs = await wq.findBlocks({ origin: o, name: '#logs', radius: 12 });
  assert.deepEqual(logs.map((m) => m.block).sort(), ['bamboo_block', 'oak_wood', 'stripped_crimson_hyphae']);
  assert.equal(logs.coverage.uncertainSkipped, 1);
  assert.deepEqual((await wq.findBlocks({ origin: o, name: '#stations', radius: 12 })).map((m) => m.block).sort(), ['brewing_stand', 'ender_chest', 'hopper', 'red_shulker_box', 'shulker_box']);
  assert.deepEqual(wq.findBlocksSync({ origin: o, name: '#beds', radius: 12 }).map((m) => m.block).sort(), ['red_bed', 'white_bed']);
  assert.equal(ALL_BED_BLOCKS.length, 16);
  assert.deepEqual((await wq.findBlocks({ name: '#fluids', props: { level: 0 }, radius: 32 })).map((m) => m.pos), [{ x: 5, y: 62, z: 5 }]);
  assert.deepEqual(await wq.findBlocks({ name: 'stone', props: { level: 0 }, radius: 16 }), []);
  assert.deepEqual(await wq.findBlocks({ name: 'lava', props: { bogus: 1 }, radius: 16 }), []);
});

test('exposedOnly true vs "open_face": MC 1.20.1 occlusion, water/kelp, waterlogged slabs/stairs, sky top, and shapes', async () => {
  const { bot, world, fill, set, setMany } = createRealWorld([[0, 0], [1, 0]]);
  const tables = getRegistryTables(mcData.blocksByStateId, mcData.blocksByName, mcData);
  assert.ok(tables.occludesFaceByStateId instanceof Uint8Array && tables.opaqueByStateId instanceof Uint8Array);

  // Multi-rect faceCoversUnitSquare & computeSolidFaceMask (split halves cover; gap does not).
  assert.equal(faceCoversUnitSquare([[0, 0, 0, 0.5, 1, 1], [0.5, 0, 0, 1, 1, 1]], 1, 1), true);
  assert.equal(faceCoversUnitSquare([[0, 0, 0, 0.4, 1, 1], [0.6, 0, 0, 1, 1, 1]], 1, 1), false);
  assert.equal(computeSolidFaceMask([[0, 0, 0, 1, 0.5, 1]]) & (1 << 3), 1 << 3);
  assert.equal(computeSolidFaceMask([[0, 0, 0, 1, 0.5, 1]]) & (1 << 2), 0);

  fill(1, 60, 1, 14, 66, 14, 'stone');
  for (const [x, z, name, props] of [
    [2, 2, 'water', { level: 0 }], [2, 4, 'water', { level: 2 }], [2, 6, 'kelp'], [2, 8, 'kelp_plant'],
    [2, 10, 'seagrass'], [2, 12, 'tall_seagrass'],
    [4, 2, 'oak_slab', { type: 'top', waterlogged: true }], [4, 4, 'oak_slab', { type: 'bottom', waterlogged: true }],
    [4, 6, 'oak_stairs', { facing: 'north', half: 'bottom', waterlogged: true }], [4, 8, 'oak_stairs', { facing: 'north', half: 'top', waterlogged: true }],
    [6, 2, 'lava', { level: 0 }], [6, 4, 'glass'], [6, 6, 'oak_leaves', { waterlogged: false }], [6, 8, 'air'],
    [6, 10, 'oak_door'], [6, 12, 'chest', { waterlogged: false }], [8, 10, 'oak_slab', { type: 'bottom', waterlogged: false }],
    [8, 12, 'tinted_glass'], [10, 10, 'ice'], [10, 12, 'slime_block'],
  ]) { set(x, 63, z, 'diamond_ore'); set(x, 64, z, name, props ?? null); }
  // Side waterlogged bottom slab (open upper half) + unloaded chunk seam at x=15 + top-of-world y=319 sky exposure.
  setMany([[8, 63, 2, 'diamond_ore'], [8, 63, 3, 'oak_slab', { type: 'bottom', waterlogged: true }], [15, 63, 2, 'diamond_ore']]);
  for (const [dx, dy, dz] of [[0, 1, 0], [0, -1, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) set(15 + dx, 63 + dy, 2 + dz, 'stone');
  world.unloadColumn(1, 0);
  fill(1, 318, 1, 3, 319, 3, 'stone'); set(2, 319, 2, 'gold_ore');

  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => k === '6,64,8' });
  const origin = { x: 6.5, y: 63.5, z: 6.5 };
  assert.deepEqual(
    (await wq.findBlocks({ origin, block: 'diamond_ore', radius: 16, limit: 32, exposedOnly: 'open_face' })).map((m) => `${m.pos.x},${m.pos.z}`).sort(),
    ['2,10', '2,12', '2,2', '2,4', '2,6', '2,8', '4,2', '4,8', '6,10', '6,12', '8,2']
  );
  assert.deepEqual(
    (await wq.findBlocks({ origin, block: 'diamond_ore', radius: 16, limit: 32, exposedOnly: true })).map((m) => `${m.pos.x},${m.pos.z}`).sort(),
    ['10,10', '10,12', '6,10', '6,12', '6,4', '6,6', '8,10', '8,12']
  );
  assert.deepEqual((await wq.findBlocks({ origin: { x: 2.5, y: 319.5, z: 2.5 }, block: 'gold_ore', radius: 2, exposedOnly: true })).map((m) => m.pos), [{ x: 2, y: 319, z: 2 }]);

  // Fallback mockCells/blockAt + direct isBlockFaceOccluding / isBlockFaceOpen edge branches.
  const mockBot = makeMockBot({
    cells: new Map([
      ['1,64,1', 'diamond_ore'], ['2,64,1', 'flowing_water'],
      ['0,64,1', 'stone'], ['1,65,1', 'stone'], ['1,63,1', 'stone'], ['1,64,2', 'stone'], ['1,64,0', 'stone'],
    ]),
  });
  const mockWq = new WorldQuery({ bot: mockBot, mcData });
  assert.deepEqual(mockWq.findBlocksSync({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'diamond_ore', radius: 6, exposedOnly: 'open_face' }).map((m) => m.pos), [{ x: 1, y: 64, z: 1 }]);
  assert.deepEqual(mockWq.findBlocksSync({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'diamond_ore', radius: 6, exposedOnly: true }), []);

  const mp = (def, props) => [sidOf(def.name, props)];
  for (const [b, exp] of [
    [null, true], [{ name: 'water' }, true], [{ name: 'oak_slab', properties: { waterlogged: true } }, true],
    [{ name: 'oak_slab', properties: { type: 'double', waterlogged: false } }, true],
    [{ name: 'stone' }, true], [{ name: 'mod_block', boundingBox: 'block', transparent: false }, true],
  ]) assert.equal(isBlockFaceOccluding(b, tables, mcData, mp), exp);
  for (const [b, face, exp] of [
    [null, 0, false], [{ name: 'lava' }, 0, false], [{ name: 'water' }, 0, true],
    [{ shapes: [[0, 0, 0, 1, 0.5, 1]] }, 2, true], [{ shapes: [[0, 0, 0, 1, 0.5, 1]] }, 3, false],
    [{ name: 'oak_slab', properties: { type: 'top', waterlogged: false } }, 3, true],
    [{ name: 'lava', properties: { level: 0 } }, 0, false], [{ name: 'chest' }, 0, true],
    [{ name: 'mod_block', boundingBox: 'empty' }, 0, true],
  ]) assert.equal(isBlockFaceOpen(b, tables, face, mcData, mp), exp);
});

test('classifyBlockExposure tags open_air | open_water | buried across mock bots and real chunk worlds', () => {
  const surround = (map, x, y, z, block, overrides = {}) => {
    map.set(`${x},${y},${z}`, block);
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const k = `${x + dx},${y + dy},${z + dz}`;
      if (k in overrides) { if (overrides[k]) map.set(k, overrides[k]); } else map.set(k, { name: 'stone', boundingBox: 'block' });
    }
  };
  const cells = new Map();
  surround(cells, 2, 64, 0, { name: 'iron_ore', boundingBox: 'block' }, { '1,64,0': null }); // air at (1,64,0)
  surround(cells, 5, 64, 0, { name: 'iron_ore', boundingBox: 'block' }, { '4,64,0': { name: 'water', boundingBox: 'empty' } });
  surround(cells, 8, 64, 0, { name: 'iron_ore', boundingBox: 'block' });
  const bot = makeMockBot({ cells, blockAt: (p) => cells.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? { name: 'air', boundingBox: 'empty' } });
  const byX = new Map(new WorldQuery({ bot, mcData }).findBlocksSync({ names: ['iron_ore'], radius: 12, limit: 10 }).map((r) => [r.pos.x, r.exposure]));
  assert.deepEqual([byX.get(2), byX.get(5), byX.get(8)], ['open_air', 'open_water', 'buried']);

  // Real chunk world: buried, water, waterlogged slab, sky top, bottom, and out-of-range stateId fallback.
  const { bot: rBot, world, fill, set } = createRealWorld([[0, 0]]);
  const tables = getRegistryTables(mcData.blocksByStateId, mcData.blocksByName, mcData);
  fill(1, 60, 1, 9, 66, 5, 'stone');
  set(3, 63, 3, 'iron_ore');
  set(5, 63, 3, 'iron_ore'); set(5, 64, 3, 'water');
  set(7, 63, 3, 'iron_ore'); set(7, 64, 3, 'oak_slab', { type: 'top', waterlogged: true });
  fill(4, 318, 2, 6, 319, 4, 'stone'); set(5, 319, 3, 'iron_ore');
  fill(4, -64, 2, 6, -63, 4, 'stone'); set(5, -64, 3, 'iron_ore');
  for (const [x, y, z, exp] of [[3, 63, 3, 'buried'], [5, 63, 3, 'open_water'], [7, 63, 3, 'open_water'], [5, 319, 3, 'open_air'], [5, -64, 3, 'buried']]) {
    assert.equal(classifyBlockExposure(rBot, world, tables, -64, 320, x, y, z, { mcData }), exp);
  }
  const cellsOnly = new Map();
  surround(cellsOnly, 2, 64, 0, 'iron_ore', { '2,65,0': { name: 'oak_slab', properties: { waterlogged: true } } });
  assert.equal(classifyBlockExposure(makeMockBot({ cells: cellsOnly }), null, tables, -64, 320, 2, 64, 0, { mcData }), 'open_water');
  const oobWorld = { getColumn: () => ({ minY: -64, worldHeight: 384, getBlockStateId: () => 999_999 }) };
  const oobBot = { blockAt: (p) => (p.x === 3 ? { name: 'air', boundingBox: 'empty' } : { name: 'stone', boundingBox: 'block' }) };
  assert.equal(classifyBlockExposure(oobBot, oobWorld, tables, -64, 320, 2, 64, 0, { mcData }), 'open_air');
  const oobWq = new WorldQuery({ bot: { registry: mcData, game: { minY: -64, height: 384 }, world: oobWorld, blockAt: oobBot.blockAt }, mcData });
  assert.ok(oobWq._makeExposureChecker(oobBot, oobWorld, tables, -64, 320, 'open_face')(2, 64, 0) && oobWq._makeExposureChecker(oobBot, oobWorld, tables, -64, 320, true)(2, 64, 0));
});

test('26-neighbor clusterMatches: typed veins, dense (>256), saturation truncated, early-exit, and unpacked coords', async () => {
  const { bot, setMany } = createRealWorld([[0, 0]]);
  setMany([
    [4, 64, 4, 'oak_log'], [4, 65, 4, 'oak_log'], [4, 66, 5, 'oak_log'], [10, 64, 10, 'birch_log'],
    [2, 64, 2, 'coal_ore'], [2, 65, 2, 'coal_ore'], [3, 64, 2, 'diamond_ore'], [3, 65, 2, 'diamond_ore'],
  ]);
  const wq = new WorldQuery({ bot, mcData });
  const logs = await wq.findBlocks({ name: '#logs', origin: { x: 0.5, y: 64, z: 0.5 }, radius: 32, limit: 2, cluster: true });
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0].samplePos, { x: 4, y: 64, z: 4 });
  assert.deepEqual([logs[0].count, logs[0].minY, logs[0].maxY], [3, 64, 66]);
  const ores = await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, names: ['#ores'], radius: 16, limit: 8, cluster: true });
  assert.deepEqual(ores.map((c) => [c.block, c.count]), [['coal_ore', 2], ['diamond_ore', 2]]);
  assert.equal(ores.truncated, undefined);

  // Dense 320-block cluster must not starve a second nearby cluster.
  const { bot: dBot, fill: dFill, setMany: dSet } = createRealWorld([[0, 0], [1, 0]]);
  dFill(2, 60, 2, 9, 64, 9, 'coal_ore');
  dSet([[12, 64, 2, 'coal_ore'], [13, 64, 2, 'coal_ore']]);
  const dClust = await new WorldQuery({ bot: dBot, mcData }).findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'coal_ore', radius: 24, limit: 2, cluster: true });
  assert.deepEqual(dClust.map((c) => [c.count, c.samplePos.x]), [[320, 2], [2, 12]]);

  // Saturation (>8192 matches) sets truncated: true on both async & sync cluster queries.
  const { bot: sBot, fillChunks: sFill } = createRealWorld(chunksGrid(-1, 1, -1, 1));
  sFill(-1, 1, -1, 1, 60, 65, () => sidOf('stone'));
  const sWq = new WorldQuery({ bot: sBot, mcData });
  const satA = await sWq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 32, limit: 4, cluster: true });
  const satS = sWq.findBlocksSync({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 32, limit: 4, cluster: true });
  assert.ok(satA.truncated === true && satA.every((c) => c.truncated === true) && satS.truncated === true);

  // Seam-crossing early exit + throttled cluster evals + unpacked >65000 coord fallback.
  const { bot: cBot, setMany: cSet } = createRealWorld([[0, 0], [1, 0], [2, 0], [3, 0]]);
  cSet([[2, 64, 2, 'coal_ore'], [15, 64, 2, 'coal_ore'], [16, 64, 2, 'coal_ore'], [50, 64, 2, 'coal_ore']]);
  const cwq = new WorldQuery({ bot: cBot, mcData }), built = [];
  const origBuild = cwq.sectionIndex.getOrBuild.bind(cwq.sectionIndex);
  cwq.sectionIndex.getOrBuild = (sx, sy, sz, sec, tbl) => (built.push(`${sx},${sy},${sz}`), origBuild(sx, sy, sz, sec, tbl));
  assert.deepEqual((await cwq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'coal_ore', radius: 60, limit: 2, cluster: true })).map((c) => c.count), [1, 2]);
  assert.equal(built.includes('3,4,0'), false);

  const { bot: thrBot, set: thrSet } = createRealWorld(chunksGrid(0, 10, 0, 0));
  for (let cx = 0; cx <= 10; cx++) { thrSet(cx * 16 + 4, 64, 4, 'coal_ore'); thrSet(cx * 16 + 8, 64, 4, 'coal_ore'); }
  const thrWq = new WorldQuery({ bot: thrBot, mcData });
  let evals = 0;
  const origEarly = thrWq._canEarlyExitClusters.bind(thrWq);
  thrWq._canEarlyExitClusters = (h, sp, sc, tr, r) => { const p = tr.lastModCount; const o = origEarly(h, sp, sc, tr, r); if (tr.lastModCount !== p) evals++; return o; };
  assert.ok((await thrWq.findBlocks({ origin: { x: 0.5, y: 64, z: 4.5 }, block: 'coal_ore', radius: 170, limit: 20, cluster: true })).length >= 10 && evals < 8);

  assert.deepEqual(clusterMatches([], { x: 0, y: 0, z: 0 }, 4), []);
  const far = clusterMatches([
    { block: 'iron_ore', pos: { x: 100_000, y: 64, z: 0 }, distance: 10 },
    { block: 'iron_ore', pos: { x: 100_001, y: 65, z: 1 }, distance: 11 },
    { block: 'gold_ore', pos: { x: 100_000, y: 65, z: 0 }, distance: 10 },
  ], { x: 0, y: 0, z: 0 }, 4, { includeMeta: true });
  assert.equal(far.length, 2);
  assert.deepEqual([far[0].count, far[0]._maxDist], [2, 11]);
});

test('BoundedMatchHeap tie-breaks & bounds; cooperative findBlocks yielding, abort, and EPOCH_STALE', async () => {
  const heap = new BoundedMatchHeap(2);
  assert.equal(heap.worstDistSq(), Infinity);
  heap.push({ block: 'stone', pos: { x: 2, y: 0, z: 0 }, x: 2, y: 0, z: 0, distSq: 4, distance: 2 });
  heap.push({ block: 'stone', pos: { x: 1, y: 1, z: 0 }, x: 1, y: 1, z: 0, distSq: 4, distance: 2 });
  assert.deepEqual([heap.wouldBeatWorst(4, 1, 0, 1, 'stone'), heap.wouldBeatWorst(4, 2, 0, 0, 'coal_ore'), heap.wouldBeatWorst(4, 2, 0, 0, 'zzz')], [true, true, false]);
  heap.push({ block: 'coal_ore', pos: { x: 2, y: 0, z: 0 }, x: 2, y: 0, z: 0, distSq: 4, distance: 2 });
  assert.deepEqual(heap.toSortedResults().map((r) => r.block), ['stone', 'coal_ore']);
  assert.equal(new BoundedMatchHeap(0).limit, Infinity);
  const { bot, set } = createRealWorld(chunksGrid(-2, 2, -2, 2));
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) set(cx * 16 + 1, 64, cz * 16 + 1, 'stone');
  let epoch = 1, yielded = false;
  const wq = new WorldQuery({ bot, mcData, getEpoch: () => epoch });
  const scan = wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: 32, limit: 32, yieldSections: 2, yieldBudgetMs: 0 });
  setImmediate(() => { yielded = true; });
  assert.ok((await scan).length > 0 && yielded);
  const ac = new AbortController();
  const aborted = wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: 32, limit: 32, yieldSections: 1, yieldBudgetMs: 0 }, { signal: ac.signal, guard: () => ac.signal.throwIfAborted() });
  setImmediate(() => ac.abort());
  await assert.rejects(aborted, { code: E.INTERRUPTED });
  const stale = wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'stone', radius: 32, limit: 32, yieldSections: 1, yieldBudgetMs: 0 });
  setImmediate(() => { epoch = 2; });
  await assert.rejects(stale, { code: E.EPOCH_STALE });
});

test('SectionIndex O(1) patchPos, single->indexed conversion, LRU eviction, custom section.get, and invalid stateId fallback', async () => {
  const { bot, set, wire } = createRealWorld([[0, 0]]);
  const tables = getRegistryTables(bot.registry.blocksByStateId, bot.registry.blocksByName, mcData);
  const wq = wire(new WorldQuery({ bot, mcData }));

  set(2, 64, 2, 'oak_log');
  assert.equal((await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length, 1);
  const cached = wq.sectionIndex.cache.get('0,4,0'), rev0 = wq.sectionRev, colRev0 = wq.getColumnRev(0, 0);
  set(5, 64, 5, 'oak_log');
  assert.ok(wq.sectionIndex.cache.get('0,4,0') === cached && wq.sectionRev === rev0 + 1 && wq.getColumnRev(0, 0) === colRev0 + 1);
  assert.deepEqual([wq.patchPos(5, 64, 5, sidOf('oak_log')), wq.sectionIndex.patchPos({ x: NaN, y: 0, z: 0 }, 1, tables)], [false, false]);
  set(2, 64, 2, 'air');
  assert.deepEqual((await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).map((m) => m.pos), [{ x: 5, y: 64, z: 5 }]);
  // SingleValueContainer converts in-place on first patch.
  await wq.findBlocks({ origin: { x: 0, y: -60, z: 0 }, block: 'air', radius: 16, limit: 8 });
  const singleEntry = wq.sectionIndex.cache.get('0,-4,0');
  assert.ok(singleEntry.kind === 'single' && !wq.sectionIndex.patchPos(3, -60, 3, singleEntry.stateId, tables));
  set(3, -60, 3, 'diamond_ore');
  assert.ok(wq.sectionIndex.cache.get('0,-4,0') === singleEntry && singleEntry.kind === 'indexed');
  assert.deepEqual((await wq.findBlocks({ origin: { x: 0, y: -60, z: 0 }, block: 'diamond_ore', radius: 16 })).map((m) => m.pos), [{ x: 3, y: -60, z: 3 }]);
  for (const bad of [null, undefined, NaN, 1.5, -1, 'stone', 70_000]) {
    await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 16 });
    assert.ok(wq.sectionIndex.patchPos({ x: 5, y: 64, z: 5 }, bad, tables) && !wq.sectionIndex.cache.has('0,4,0') && !wq.sectionIndex.patchPos({ x: 5, y: 64, z: 5 }, bad, tables));
  }
  const oreSid = sidOf('diamond_ore'), customSec = { get: ({ x, y, z }) => (x === 1 && y === 2 && z === 3 ? oreSid : 0) };
  assert.deepEqual([readSectionStateId(customSec, 1, 2, 3), readSectionStateId({}, 0, 0, 0)], [oreSid, null]);
  const idx = new SectionIndex({ maxSections: 2, maxColRevs: 0 });
  assert.equal(idx.mightContain(0, 0, 0, { solidBlockCount: 0 }, new Set([mcData.blocksByName.stone.id]), tables, false), false);
  assert.equal(idx.mightContain(0, 0, 0, customSec, new Set([mcData.blocksByName.diamond_ore.id]), tables), true);
  idx.getOrBuild(0, 0, 0, customSec, tables); idx.getOrBuild(1, 0, 0, { data: { value: oreSid } }, tables);
  assert.equal(idx.mightContain(1, 0, 0, { data: { value: oreSid } }, new Set(), tables, false, new Set([oreSid])), true);
  idx.getOrBuild(2, 0, 0, { data: { value: 0 } }, tables);
  assert.ok(!idx.cache.has('0,0,0') && idx.cache.size === 2);
});

test('SectionIndex patchSectionBatch, 64-entry dirty ring, colRevs LRU eviction, retire, and monotonic localSectionRev', async () => {
  const { bot, world, set } = createRealWorld(chunksGrid(-2, 5, -2, 5));
  const tables = getRegistryTables(bot.registry.blocksByStateId, bot.registry.blocksByName, mcData);
  const oreSid = sidOf('diamond_ore'), goldSid = sidOf('gold_ore'), stoneSid = sidOf('stone');
  for (let cx = -2; cx <= 5; cx++) for (let cz = -2; cz <= 5; cz++) set(cx * 16 + 1, 64, cz * 16 + 1, 'stone');
  let epoch = 1;
  const wq = new WorldQuery({ bot, mcData, getEpoch: () => epoch });

  await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 16 });
  const sec040 = wq.sectionIndex.cache.get('0,4,0'), rev0 = wq.sectionRev, colRev0 = wq.ensureColumnRev(0, 0);
  assert.deepEqual([wq.sectionIndex.getColumnDirtySince(0, 0, colRev0).ok, wq.sectionIndex.getColumnDirtySince(0, 0, 0).ok], [true, false]);
  assert.equal(wq.sectionIndex.patchSectionBatch(0, 4, 0, [{ lx: 2, ly: 0, lz: 3, stateId: oreSid }, { x: 4, y: 65, z: 5, stateId: goldSid }], tables), true);
  assert.ok(wq.sectionIndex.cache.get('0,4,0') === sec040 && wq.sectionRev === rev0 + 1);
  assert.deepEqual(wq.sectionIndex.getColumnDirtySince(0, 0, colRev0).entries.map((e) => e.idx).sort((a, b) => a - b), [(3 << 4) | 2, (5 << 4) | 4].sort((a, b) => a - b));
  const colRev1 = wq.getColumnRev(0, 0);
  assert.deepEqual([
    wq.sectionIndex.patchSectionBatch(0, 4, 0, [{ lx: 2, ly: 0, lz: 3, stateId: oreSid }], tables),
    wq.sectionIndex.patchSectionBatch(0, 4, 0, [], tables),
    wq.sectionIndex.patchSectionBatch(0.5, 4, 0, [], tables),
    wq.getColumnRev(0, 0) === colRev1,
  ], [false, false, false, true]);
  await wq.findBlocks({ origin: { x: 0.5, y: -60, z: 0.5 }, block: 'air', radius: 8, limit: 4 });
  assert.deepEqual([
    wq.sectionIndex.patchSectionBatch(0, -4, 0, [{ lx: 1, ly: 1, lz: 1, stateId: 0 }], tables),
    wq.sectionIndex.patchSectionBatch(0, -4, 0, [{ lx: 1, ly: 1, lz: 1, stateId: oreSid }], tables),
    wq.sectionIndex.patchSectionBatch(0, -4, 0, [{ lx: 99, ly: 0, lz: 0, stateId: oreSid }], tables),
    wq.sectionIndex.cache.has('0,-4,0'),
  ], [false, true, true, false]);
  const bigBatch = Array.from({ length: 257 }, (_, i) => ({ lx: i & 15, ly: (i >> 8) & 15, lz: (i >> 4) & 15, stateId: oreSid }));
  assert.ok(wq.sectionIndex.patchSectionBatch(0, 4, 0, bigBatch, tables) && !wq.sectionIndex.getColumnDirtySince(0, 0, colRev1).ok);
  // 64-entry dirty ring overflow.
  await wq.findBlocks({ origin: { x: 0.5, y: 64, z: 0.5 }, block: 'stone', radius: 16 });
  const preFlood = wq.ensureColumnRev(0, 0);
  let recentRev = preFlood;
  for (let i = 0; i < 66; i++) {
    wq.sectionIndex.patchPos(i & 15, 66, (i >> 4) & 15, i % 2 === 0 ? oreSid : goldSid, tables);
    if (i === 10) recentRev = wq.getColumnRev(0, 0);
  }
  assert.ok(!wq.sectionIndex.getColumnDirtySince(0, 0, preFlood).ok && wq.sectionIndex.getColumnDirtySince(0, 0, recentRev).entries.length === 55);
  // Monotonic localSectionRev across neighborhood, negative coords, retire, uncached patch, clear, and LRU eviction.
  const centerPos = { x: 8, y: 64, z: 8 }, negPos = { x: -0.5, y: 64, z: -0.5 }, farPos = { x: 80, y: 64, z: 80 };
  assert.equal(wq.sectionIndex.getLocalRev(null), wq.sectionRev);
  const c0 = wq.localSectionRev(centerPos, 1), f0 = wq.localSectionRev(farPos, 1);
  wq.patchPos(1, 64, 1, oreSid);
  const c1 = wq.localSectionRev(centerPos, 1), cR0 = wq.localSectionRev(centerPos, 0);
  assert.ok(c1 > c0 && wq.localSectionRev(farPos, 1) === f0);
  wq.invalidateSection(1, 4, 1);
  const c2 = wq.localSectionRev(centerPos, 1), negBefore = wq.localSectionRev(negPos, 1);
  assert.ok(c2 > c1 && wq.localSectionRev(centerPos, 0) === cR0);
  wq.invalidateColumn(-2, -2);
  assert.ok(wq.localSectionRev(negPos, 1) > negBefore && wq.localSectionRev(centerPos, 1) === c2);
  world.unloadColumn(1, 0); wq.invalidateColumn(1, 0);
  assert.ok(wq.getColumnRev(1, 0) === 0 && wq.localSectionRev(centerPos, 1) > c2 && wq.localSectionRev(farPos, 1) === f0);
  const preUnc = wq.ensureColumnRev(5, 5);
  assert.ok(!wq.patchPos(81, 64, 81, stoneSid) && wq.getColumnRev(5, 5) > preUnc && wq.sectionIndex.getColumnDirtySince(5, 5, preUnc).ok);
  const preClear = wq.localSectionRev(centerPos, 1);
  epoch = 2; wq.clear();
  assert.ok(wq.localSectionRev(centerPos, 1) > preClear);
  const bounded = new SectionIndex({ maxSections: 4, maxColRevs: 2 });
  bounded.invalidateSection(0, 4, 0);
  const b0 = bounded.getLocalRev(centerPos, 1);
  bounded.invalidateSection(10, 4, 10); bounded.invalidateSection(20, 4, 20);
  assert.ok(bounded.colRevs.size === 2 && bounded.getLocalRev(centerPos, 1) >= b0);
  bounded.invalidateSection(0, 4, 0);
  assert.ok(bounded.getLocalRev(centerPos, 1) > b0);
});

test('WorldQuery scope sync (Part5 SF-4), invalidation, readColumnStateId fallback, and snapshot certainty', async () => {
  const { bot, world, set, wire } = createRealWorld([[0, 0], [1, 0]]);
  let epoch = 1, dimension = 'overworld';
  const uncertain = new Set();
  const wq = wire(new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k), getEpoch: () => epoch, getDimension: () => dimension }));

  set(2, 64, 2, 'oak_log');
  assert.equal((await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length, 1);
  const rev1 = wq.sectionRev;
  set(3, 64, 2, 'oak_log');
  assert.ok(wq.sectionRev > rev1 && (await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length === 2);
  assert.deepEqual([wq.invalidatePos(null), wq.invalidatePos({ x: 3, y: 64, z: 2 }, sidOf('stone')), wq.invalidatePos({ x: 3, y: 500, z: 2 })], [false, true, false]);
  uncertain.add('2,64,2');
  const snap = wq.snapshot({ source: 'test' });
  assert.deepEqual([snap.scope.source, snap.readCell(null).state, snap.readCell({ x: 2.3, y: 64.9, z: 2.8 }).state, snap.readCell({ x: 3, y: 64, z: 2 }).state, snap.readCell({ x: 100, y: 64, z: 100 }).state], ['test', 'unloaded', 'uncertain', 'known', 'unloaded']);
  world.unloadColumn(0, 0);
  assert.ok(snap.readCell({ x: 3, y: 64, z: 2 }).state === 'unloaded' && (await wq.findBlocks({ origin: { x: 0, y: 64, z: 0 }, block: 'oak_log', radius: 24 })).length === 0);
  // Part5 SF-4: scope changes clear stale revs on getColumnRev / snapshot; readColumnStateId falls back to col.getBlockStateId.
  assert.ok(wq.ensureColumnRev(1, 0) >= 1);
  dimension = 'the_nether';
  assert.ok(wq.getColumnRev(1, 0) === 0 && snap.readCell({ x: 3, y: 64, z: 2 }).reason === 'scope_stale');
  wq.ensureColumnRev(1, 1); epoch = 2;
  assert.equal(wq.getColumnRev(1, 1), 0);
  const fakeWorld = { getColumn: () => ({ minY: -64, worldHeight: 384, getBlockStateId: ({ x, y, z }) => (x === 3 && y === 64 && z === 5 ? sidOf('stone') : 0) }) };
  assert.deepEqual([readColumnStateId(fakeWorld, 3, 64, 5), readColumnStateId(fakeWorld, 3, 999, 5)], [sidOf('stone'), null]);
  assert.equal(new WorldQuery({ bot: { registry: mcData, world: fakeWorld }, mcData }).snapshot().readCell({ x: 3, y: 64, z: 5 }).block, 'stone');
});

test('observeBlocks & observeBox direct section reads (48m, <=128, <=4096 RLE, includeProps) and mc.observe projection', async () => {
  const { bot, world, setMany } = createRealWorld(chunksGrid(-3, 3, -3, 3));
  let blockAtCalls = 0;
  bot.blockAt = () => { blockAtCalls++; throw new Error('direct section reads must bypass blockAt'); };
  setMany([[40, 64, 0, 'oak_stairs'], [1, 64, 0, 'cave_air'], [2, 64, 0, 'stone'], [3, 64, 0, 'stone'], [4, 64, 0, 'oak_planks']]);

  const uncertain = new Set(['4,64,0']);
  const wq = new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k), getEpoch: () => 2, getDimension: () => 'overworld' });
  const batchPos = [...Array.from({ length: 120 }, (_, i) => ({ x: i % 40, y: 63, z: Math.floor(i / 40) })), { x: 40, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, { x: 4, y: 64, z: 0 }];
  const obsProps = wq.observeBlocks({ positions: batchPos, includeProps: true });
  assert.ok(obsProps.epoch === 2 && obsProps.blocks[120].block === 'oak_stairs' && typeof obsProps.blocks[120].properties.facing === 'string' && obsProps.blocks[121].block === 'cave_air');
  assert.deepEqual(obsProps.blocks[122], { pos: { x: 4, y: 64, z: 0 }, state: 'uncertain' });
  const box = wq.observeBox({ min: { x: 1, y: 64, z: 0 }, max: { x: 4, y: 64, z: 0 }, includeProps: false });
  assert.deepEqual([box.palette, box.rle, box.complete], [['air', 'stone', 'uncertain'], [[0, 1], [1, 2], [2, 1]], false]);
  const boxProps = wq.observeBox({ min: { x: 1, y: 64, z: 0 }, max: { x: 4, y: 64, z: 0 }, includeProps: true });
  assert.ok(boxProps.palette[0].block === 'cave_air' && boxProps.palette[2].props === null);
  uncertain.clear();
  const fullBox = wq.observeBox({ min: { x: 0, y: 60, z: 0 }, max: { x: 15, y: 75, z: 15 } });
  assert.ok(fullBox.complete && fullBox.rle.reduce((s, [, c]) => s + c, 0) === 4096);
  world.unloadColumn(3, 0);
  const partialBox = wq.observeBox({ min: { x: 47, y: 64, z: 0 }, max: { x: 48, y: 64, z: 0 } });
  assert.ok(!partialBox.complete && partialBox.palette.includes('unloaded') && blockAtCalls === 0);
  for (const fn of [
    () => wq.observeBlocks({ positions: [] }), () => wq.observeBlocks({ positions: [{ x: 1.5, y: 64, z: 0 }] }),
    () => wq.observeBlocks({ positions: [{ x: 49, y: 64, z: 0 }] }), () => wq.observeBox({ min: { x: 5, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } }),
    () => wq.observeBox({ min: { x: 0, y: 64, z: 0 }, max: { x: 20, y: 84, z: 20 } }), () => wq.observeBox({ min: { x: 45, y: 64, z: 0 }, max: { x: 50, y: 64, z: 0 } }),
  ]) assert.throws(fn, (err) => err.code === E.BAD_ARGUMENT && err.details?.wholeCallNotSent === true);
  assert.throws(() => new WorldQuery({ mcData }).observeBlocks({ positions: [{ x: 0, y: 64, z: 0 }] }), { code: E.NOT_CONNECTED });
  const rawObs = new WorldQuery({
    mcData,
    rawBlock: ({ x }) => (x === 1 ? { name: 'oak_stairs', getProperties: () => ({ facing: 'north' }) } : x === 2 ? { name: 'stone', stateId: sidOf('stone') } : null),
  }).observeBlocks({ origin: { x: 0, y: 64, z: 0 }, positions: [{ x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }], includeProps: true });
  assert.ok(rawObs.blocks[0].properties.facing === 'north' && rawObs.blocks[1].block === 'stone' && rawObs.blocks[2].state === 'unloaded');
  const b = new FakeBodyAdapter({ position: { x: -0.3, y: 64, z: -0.7 } }), ctx = { epoch: 1, guard: () => {} };
  b.connect('local', 1);
  b.setBlock({ x: 1, y: 64, z: 0 }, 'stone'); b.setBlock({ x: 2, y: 64, z: 0 }, null);
  b.setBlock({ x: 3, y: 64, z: 0 }, 'oak_planks'); b.predictions.set('3,64,0', 'oak_planks');
  b.setBlock({ x: 4, y: 64, z: 0 }, 'cobblestone'); b.verifier.uncertainCells.add('4,64,0');
  b.setBlock({ x: 5, y: 64, z: 0 }, { name: 'oak_door', properties: { open: false } });
  b.navigationMemory = new TripMemory(); b.navigationMemory.markDoor({ x: 5, y: 64, z: 0 }, 'oak_door');
  const fakeObs = await b.execute('mc.observe', { what: 'blocks', positions: [1, 2, 3, 4, 5].map((x) => ({ x, y: 64, z: 0 })) }, ctx);
  assert.ok(fakeObs.blocks[0].block === 'stone' && fakeObs.blocks[1].state === 'unloaded');
  for (const idx of [2, 3, 4]) assert.ok(fakeObs.blocks[idx].state === 'uncertain' && !('block' in fakeObs.blocks[idx]));
  const { bot: mBot, setMany: mSet } = createRealWorld([[0, 0]]);
  mSet([[2, 64, 2, 'oak_log'], [3, 64, 2, 'stone']]);
  const mWq = new WorldQuery({ bot: mBot, mcData, isCellUncertain: (k) => k === '2,64,2', getEpoch: () => 1, getDimension: () => 'overworld' });
  const adapter = new MineflayerAdapter();
  adapter.driver = { dimension: () => 'overworld', snapshot: () => ({ epoch: 1, dimension: 'overworld', pos: { x: 0.5, y: 64, z: 0.5 } }), workPose: () => ({ feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 }), worldSnapshot: (scope) => mWq.snapshot(scope) };
  assert.deepEqual((await adapter.execute('mc.observe', { what: 'blocks', positions: [{ x: 2, y: 64, z: 2 }, { x: 3, y: 64, z: 2 }, { x: 16, y: 64, z: 0 }] }, ctx)).blocks, [{ pos: { x: 2, y: 64, z: 2 }, state: 'uncertain' }, { pos: { x: 3, y: 64, z: 2 }, state: 'known', block: 'stone' }, { pos: { x: 16, y: 64, z: 0 }, state: 'unloaded' }]);
});

test('scanAround: direct cache, dirty-ring patch, y-jitter reuse, reload/LRU, hazards, markers, waterMeta, fallback', () => {
  const { bot, world, set, setMany, fillChunks, wire, makeBody } = createRealWorld(chunksGrid(-1, 1, -1, 1, (cx, cz) => cx === 1 && cz === 1));
  let blockAtCalls = 0;
  bot.blockAt = () => { blockAtCalls++; throw new Error('scanAround must bypass blockAt'); };
  fillChunks(-1, 1, -1, 1, 63, 63, () => sidOf('stone'));
  setMany([
    [3, 63, 0, 'air'], [3, 62, 0, 'air'], [3, 61, 0, 'lava'], [5, 63, 0, 'lava'], [5, 64, 0, 'stone'],
    [-2, 64, 0, 'fire'], [0, 64, 2, 'cactus'], [-3, 64, 0, 'oak_log'], [2, 64, 2, 'water'],
    [3, 61, 2, 'stone'], [3, 62, 2, 'water'], [3, 63, 2, 'water'], [3, 64, 2, 'water'], [3, 65, 2, 'water'], [3, 66, 2, 'stone'],
    [2, 64, 3, 'crafting_table'], [2, 63, 4, 'diamond_ore'], [2, 64, 5, 'ladder'], [2, 64, 6, 'nether_portal'], [2, 64, 7, 'oak_door'],
  ]);
  for (let y = 63; y >= 57; y--) set(-4, y, 0, 'air');

  const uncertain = new Set(['5,68,5', '5,59,5']);
  const wq = wire(new WorldQuery({ bot, mcData, isCellUncertain: (k) => uncertain.has(k) }));
  const sec8Data = world.getColumn(0, 0).sections[8].data, origGet = sec8Data.get.bind(sec8Data);
  let sec8Reads = 0;
  sec8Data.get = (idx) => (sec8Reads++, origGet(idx));
  const body = makeBody(wq), s1 = scanAround(body, { radius: 8 }), at = (scan, x, z) => scan.grid[z + 8][x + 8];
  assert.ok(sec8Reads > 0 && blockAtCalls === 0 && !Object.keys(s1).includes('waterMeta'));
  assert.deepEqual([at(s1, 0, 0), at(s1, 3, 0), at(s1, 5, 0), at(s1, -3, 0), at(s1, -4, 0), at(s1, 5, 5)], ['@', '!', '^', 'T', 'v', '.']);
  assert.deepEqual([s1.hazards.counts.lava, s1.hazards.counts.fire, s1.hazards.counts.other], [1, 1, 1]);
  assert.deepEqual([s1.markers.stations[0].block, s1.markers.ores[0].block, s1.markers.climbables[0].block, s1.markers.portals[0].block, s1.markers.doors[0].block], ['crafting_table', 'diamond_ore', 'ladder', 'nether_portal', 'oak_door']);
  const wS = s1.waterMeta.get(2, 2), wC = s1.waterMeta.get(3, 2);
  assert.ok(Math.abs(wS.surfaceY - (64 + 8 / 9)) < 1e-6 && wS.bedY === 64 && wS.breathableSurface);
  assert.ok(Math.abs(wC.surfaceY - (65 + 8 / 9)) < 1e-6 && wC.bedY === 62 && wC.overheadClearance === 0 && !wC.breathableSurface);
  const cachedCols = [...cachedScanColumns(world, wq, { x: 0, y: 64, z: 0 }, 4)];
  assert.ok(cachedCols.some((c) => c.block === 'crafting_table') && cachedCols.some((c) => c.water));
  // Y-jitter reuse (0 reads), single-cell dirty-ring recompute (<40 reads), dynamic uncertain '?', unloaded edge.
  sec8Reads = 0; bot.entity.position = new Vec3(0.5, 64.5, 0.5);
  assert.ok(at(scanAround(body, { radius: 8 }), 5, 0) === '.' && sec8Reads === 0);
  set(7, 64, 7, 'magma_block');
  assert.ok(at(scanAround(body, { radius: 8 }), 7, 7) === '!' && sec8Reads > 0 && sec8Reads < 40);
  bot.entity.position = new Vec3(0.5, 64.0, 0.5);
  uncertain.add('4,64,4'); assert.equal(at(scanAround(body, { radius: 8 }), 4, 4), '?');
  uncertain.delete('4,64,4'); assert.equal(at(scanAround(body, { radius: 8 }), 4, 4), '.');
  bot.entity.position = new Vec3(14.5, 64.0, 14.5);
  const sEdge = scanAround(body, { radius: 4 });
  assert.ok(sEdge.coverage.unloadedCells > 0 && sEdge.coverage.loadedRatio < 1);
  // R2-SF7 colRevs LRU eviction + column reload invalidation.
  const { bot: eBot, world: eWorld, setMany: eSet, fillChunks: eFill, wire: eWire, makeBody: eBody } = createRealWorld([[0, 0], [1, 0], [2, 0]]);
  eFill(0, 2, 0, 0, 63, 63, () => sidOf('stone'));
  const eWq = eWire(new WorldQuery({ bot: eBot, mcData }));
  eWq.sectionIndex = new SectionIndex({ maxColRevs: 2 });
  const eb = eBody(eWq);
  assert.equal(scanAround(eb, { radius: 8 }).hazards.counts.lava, 0);
  const revAfterScan = eWq.getColumnRev(0, 0);
  eSet([[2, 64, 2, 'lava'], [18, 64, 2, 'torch'], [34, 64, 2, 'torch']]);
  assert.ok(eWq.getColumnRev(0, 0) === 0 && scanAround(eb, { radius: 8 }).hazards.counts.lava === 1 && eWq.getColumnRev(0, 0) > revAfterScan);
  eWorld.unloadColumn(0, 0);
  const reloaded = new ChunkColumn({ minY: -64, worldHeight: 384 });
  for (let lx = 0; lx < 16; lx++) for (let lz = 0; lz < 16; lz++) reloaded.setBlockStateId(new Vec3(lx, 63, lz), sidOf('stone'));
  reloaded.setBlockStateId(new Vec3(3, 64, 3), sidOf('lava'));
  eWorld.setColumn(0, 0, reloaded, false);
  assert.equal(scanAround(eb, { radius: 8 }).hazards.counts.lava, 1);
  // Fallback non-world scanAround (head hazard/water, blocked high surface, step-down, deep water, b2 lava, uncertain).
  const tv = new TerrainView({
    rawBlock: ({ x, y, z }) => z === 0 ? (x === 1 && y === 65 ? 'lava' : x === -1 && y === 65 ? 'water' : x === 2 ? (y <= 66 ? 'stone' : 'air') : x === -2 ? (y <= 62 ? 'stone' : 'air') : x === 3 && y === 63 ? 'water' : x === 4 && y === 64 ? 'stone' : x === 4 && y === 66 ? 'lava' : y <= 63 ? 'stone' : 'air') : (y <= 63 ? 'stone' : 'air'),
    isCellUncertain: (k) => k === '0,64,2',
  });
  const fb = scanAround({ snapshot: () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, dimension: 'overworld', yaw: 0 }), terrain: () => tv }, { radius: 4 });
  const fAt = (x, z) => fb.grid[z + 4][x + 4];
  assert.deepEqual([fAt(1, 0), fAt(-1, 0), fAt(2, 0), fAt(-2, 0), fAt(3, 0), fAt(4, 0), fAt(0, 2)], ['!', '~', '#', ',', '~', '!', '?']);
});

test('TacticalContext perception scan & ore isolation (V7-C2) and WorldGeometry.hit edge-strip corner LOS (V7-C3)', () => {
  const terrain = new TerrainView({
    rawBlock: ({ x, y, z }) => (x === 4 && y === 62 && z === 0 ? 'diamond_ore' : x === 0 && y === 67 && z === 0 ? 'coal_ore' : y <= 61 || (x === 0 && y === 63 && z === 0) ? 'stone' : 'air'),
  }).cached();
  const tc = new TacticalContext();
  tc.rememberTargets([{ block: 'iron_ore', pos: { x: 2, y: 64, z: 0 } }], { x: 0.5, y: 64, z: 0.5 });
  tc.rememberTargets([{ block: 'chest', pos: { x: 3, y: 64, z: 0 } }], { x: 0.5, y: 64, z: 0.5 });
  assert.ok(tc.oreTargets?.some((t) => t.block === 'iron_ore'));
  tc.sample({
    epoch: 1, dimension: 'overworld', now: 1000, revision: 1, terrain, world: null, query: null,
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    ledger: { slots: new Map() }, data: { itemsByName: {} },
  });
  assert.ok(tc.frame.targets.some((t) => t.block === 'diamond_ore' && t.pos.x === 4 && t.pos.y === 62));
  assert.equal(tc.frame.targets.find((t) => t.block === 'coal_ore')?.state, 'visible');

  const cornerTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => (y <= 63 ? 'stone' : x === 2 && y === 65 && z === 0 ? 'iron_ore' : x === 1 && y === 65 && z === 1 ? 'stone' : 'air'),
  }).cached();
  assert.ok(new WorldGeometry(cornerTerrain).hit('dig', { feet: { x: 1.60, y: 64, z: 2.5 }, eyeHeight: 1.62 }, { x: 2, y: 65, z: 0 }));
});

test('threat-sample: armor/toughness, DamageWindowTracker, ranged threats, projectiles, and buildThreatSample', () => {
  assert.ok(ARMOR_STATS.diamond_chestplate.armor === 8 && ARMOR_STATS.netherite_boots.toughness === 3);
  assert.deepEqual(computeArmorAndToughness({ head: 'diamond_helmet', torso: 'diamond_chestplate', legs: 'diamond_leggings', feet: 'diamond_boots' }), { armor: 20, toughness: 8 });
  assert.deepEqual(computeArmorAndToughness({ head: { name: 'netherite_helmet' }, torso: 'netherite_chestplate', legs: 'netherite_leggings', feet: 'netherite_boots' }), { armor: 20, toughness: 12 });
  assert.deepEqual(computeArmorAndToughness({}, { 'minecraft:generic.armor': { value: 4, modifiers: [{ operation: 0, amount: 2 }, { operation: 1, amount: 0.5 }, { operation: 2, amount: 1 }] }, 'generic.armor_toughness': 3 }), { armor: 18, toughness: 3 });

  assert.deepEqual(readEntityHeldItems(null), []);
  assert.deepEqual(readEntityHeldItems({ heldItem: { name: 'minecraft:Trident' }, equipment: ['bow', { name: 'shield' }] }), ['trident', 'bow', 'shield']);
  assert.deepEqual(readEntityHeldItems({ equipment: { mainhand: 'crossbow', offhand: 'arrow' } }), ['crossbow', 'arrow']);
  assert.deepEqual([
    isRangedThreatEntity(null), isRangedThreatEntity({ name: 'skeleton' }), isRangedThreatEntity({ isRanged: true }),
    isRangedThreatEntity({ name: 'drowned', equipment: [{ name: 'trident' }] }), isRangedThreatEntity({ name: 'drowned' }),
    isRangedThreatEntity({ name: 'piglin', heldItem: 'crossbow' }), isRangedThreatEntity({ name: 'zombie', heldItem: 'iron_sword' }),
  ], [false, true, true, true, false, true, false]);

  const botPos = { x: 0, y: 64, z: 0 };
  assert.deepEqual(sampleHostileProjectiles(null, botPos), []);
  const rawEntities = new Map([
    [1, { id: 1, name: 'arrow', position: { x: 10, y: 65, z: 0 }, velocity: { x: -1, y: 0, z: 0 } }],
    [2, { id: 2, name: 'fireball', position: { x: 6, y: 64.9, z: 0 }, velocity: { x: -1, y: 0, z: 0 } }],
    [3, { id: 3, name: 'potion', position: { x: 3, y: 65, z: 0 } }],
    [4, { id: 4, name: 'arrow', position: { x: 5, y: 65, z: 0 }, velocity: { x: 1, y: 0, z: 0 } }],
    [5, { id: 5, name: 'arrow', position: { x: 2, y: 65, z: 0 }, inGround: true }],
    [6, { id: 6, name: 'arrow', position: { x: 2, y: 65, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true }],
    [7, { id: 7, name: 'arrow', position: { x: 4, y: 65, z: 0 }, shooterId: 99 }],
    [8, { id: 8, name: 'zombie', position: { x: 2, y: 64, z: 0 } }],
    [9, { id: 9, name: 'arrow', position: { x: 10, y: 65, z: 10 }, velocity: { x: -1, y: 0, z: 0 } }],
    [10, { id: 10, name: 'arrow', position: { x: 1, y: 64.9, z: 0 }, velocity: { x: 0.01, y: 0, z: 0 }, onGround: false }],
  ]);
  const projs = sampleHostileProjectiles(rawEntities, botPos, { botEntityId: 99 });
  assert.deepEqual(projs.map((p) => p.id), [10, 3, 2, 1]);
  assert.ok(projs.find((p) => p.id === 3).blockable === false && projs.find((p) => p.id === 1).blockable === true);
  assert.equal(sampleHostileProjectiles({ a: { id: 11, name: 'arrow', position: { x: 5, y: 65, z: 0 } } }, botPos).length, 1);

  const tracker = new DamageWindowTracker({ windowMs: 5000, maxEntries: 2 });
  tracker.reset(20, 4);
  assert.deepEqual([tracker.recordSample(17, 0, 1000, 9, 'mob'), tracker.recordSample(15, 0, 2000, null, 'drowning'), tracker.recordSample(14, 0, 3000, 9, 'mob')], [7, 2, 1]);
  assert.ok(tracker.snapshot(3200).totalLoss === 3 && tracker.snapshot(3200).lastNonDrowningDamageAt === 3000 && tracker.snapshot(9000).totalLoss === 0);

  const sample = buildThreatSample({ pos: botPos, equipment: { torso: 'iron_chestplate' }, threats: [{ id: 1, name: 'skeleton' }, { id: 2, name: 'zombie' }], rawEntities, botEntityId: 99 });
  assert.ok(sample.armor === 6 && sample.threats[0].isRanged === true && sample.threats[1].isRanged === undefined && sample.projectiles.length === 4);
});

test('tool-snapshot: parseToolInfo, durability/NBT enchants, food safety ranking, entity effects, and buildToolSnapshot', () => {
  assert.deepEqual([parseToolInfo('diamond_pickaxe'), parseToolInfo('shears'), parseToolInfo('stone'), parseToolInfo(null)], [{ type: 'pickaxe', tier: 'diamond' }, { type: 'shears', tier: null }, null, null]);
  assert.deepEqual([itemDamageUsed(null), itemDamageUsed({ durabilityUsed: 12 }), itemDamageUsed({ nbt: { value: { Damage: { value: 7 } } } }), itemDamageUsed({ damage: 5 }), itemDamageUsed({})], [0, 12, 7, 5, 0]);
  assert.deepEqual([extractItemEnchants(null), extractItemEnchants({}), extractItemEnchants({ enchants: [{ name: 'minecraft:efficiency', lvl: 3 }] }), extractItemEnchants({ nbt: { value: { Enchantments: { value: { value: [{ id: { value: 'minecraft:unbreaking' }, lvl: { value: 2 } }] } } } } })], [[], [], [{ name: 'efficiency', lvl: 3 }], [{ name: 'unbreaking', lvl: 2 }]]);
  const snap = buildToolSnapshot({
    epoch: 3, dimension: 'overworld', inventorySeq: 7, heldSlot: 36, mcData,
    foodsByName: { cooked_beef: { foodPoints: 8 }, rotten_flesh: { foodPoints: 4 }, bread: { foodPoints: 5 } },
    items: [
      { slot: 36, name: 'iron_pickaxe', count: 1, damage: 10, enchants: [{ name: 'efficiency', lvl: 2 }] },
      { slot: 37, name: 'wooden_pickaxe', count: 1, maxDurability: 59, damage: 59 },
      { slot: 38, name: 'rotten_flesh', count: 4 }, { slot: 39, name: 'bread', count: 3 }, { slot: 40, name: 'cooked_beef', count: 2 },
      { slot: 5, name: 'iron_helmet', count: 1, enchants: [{ name: 'minecraft:respiration', lvl: 3 }] }, { slot: 41, name: 'cobblestone', count: 0 },
    ],
    entityEffects: new Map([[3, { id: 3, amplifier: 1, duration: 200 }]]),
  });
  assert.ok(snap.usableTools.length === 1 && snap.usableTools[0].name === 'iron_pickaxe' && snap.materials.cobblestone === undefined && snap.effects.length === 1 && snap.effects[0].id === 3);
  assert.deepEqual([snap.food.totalCount, snap.food.safeCount, snap.food.bestSafe, snap.food.items.map((f) => f.name), snap.helmetEffects], [9, 5, 'cooked_beef', ['cooked_beef', 'bread', 'rotten_flesh'], [{ name: 'respiration', lvl: 3 }]]);
  const snap2 = buildToolSnapshot({ totals: { oak_log: 16, dirt: 0 }, entityEffects: [{ id: 1, name: 'speed', amplifier: 0, duration: 100 }], helmetEffects: [{ name: 'minecraft:aqua_affinity', lvl: 1 }] });
  assert.deepEqual([{ ...snap2.materials }, snap2.helmetEffects], [{ oak_log: 16 }, [{ name: 'aqua_affinity', lvl: 1 }]]);
});

test('P3A: SectionIndex subchunkRevs vertical isolation, TerrainView colRevs fallback, and shared MineflayerDriver SubchunkCache', async (t) => {
  const { bot, world, set, fillChunks } = createRealWorld([[0, 0]]);
  fillChunks(0, 0, 0, 0, 63, 63, () => sidOf('stone'));
  set(2, 64, 2, 'oak_log'); set(2, 80, 2, 'cobblestone');
  const secIdx = new SectionIndex();
  const tv = new TerrainView(bot, mcData, { sectionIndex: secIdx });
  const s1 = tv.cached();
  assert.deepEqual([s1.atXYZ(2, 64, 2).name, s1.atXYZ(2, 80, 2).name], ['oak_log', 'cobblestone']);
  const [revSec4, revSec5] = [secIdx.getSubchunkRev(0, 4, 0), secIdx.getSubchunkRev(0, 5, 0)];
  assert.ok(revSec4 > 0 && revSec5 > 0);
  // Mutating secY=5 invalidates (0,5,0) ONLY — (0,4,0) stays cached with zero miss.
  set(2, 80, 2, 'diamond_ore');
  secIdx.patchPos(2, 80, 2, sidOf('diamond_ore'));
  assert.ok(secIdx.getSubchunkRev(0, 4, 0) === revSec4 && secIdx.getSubchunkRev(0, 5, 0) > revSec5);
  const [hitsBefore, missesBefore] = [tv.subchunkCache.hits, tv.subchunkCache.misses];
  const s2 = tv.cached();
  assert.equal(s2.atXYZ(2, 64, 2).name, 'oak_log');
  assert.deepEqual([tv.subchunkCache.hits, tv.subchunkCache.misses], [hitsBefore + 1, missesBefore]);
  assert.equal(s2.atXYZ(2, 80, 2).name, 'diamond_ore');
  assert.equal(tv.subchunkCache.misses, missesBefore + 1);
  // Column unload/retire invalidates all subchunks in that column.
  world.unloadColumn(0, 0); secIdx.invalidateColumn(0, 0, { retire: true });
  assert.deepEqual([secIdx.getSubchunkRev(0, 4, 0), tv.cached().atXYZ(2, 64, 2).loaded], [0, false]);
  // Fallback to colRevs when custom SectionIndexLike omits getSubchunkRev/ensureSubchunkRev.
  const { bot: fbBot, set: fbSet } = createRealWorld([[0, 0]]);
  fbSet(1, 64, 1, 'stone');
  let colRev = 1;
  const legacyTv = new TerrainView(fbBot, mcData, { sectionIndex: { rev: 1, clearEpoch: 0, getColumnRev: () => colRev } });
  assert.equal(legacyTv.cached().atXYZ(1, 64, 1).name, 'stone');
  fbSet(1, 64, 1, 'gold_ore'); colRev = 2;
  assert.equal(legacyTv.cached().atXYZ(1, 64, 1).name, 'gold_ore');
  // Shared SubchunkCache across MineflayerDriver views with fence isolation.
  const { bot: drvWorldBot, set: drvSet } = createRealWorld([[0, 0]]);
  drvSet(3, 64, 3, 'stone');
  const drvBot = Object.assign(drvWorldBot, {
    _client: Object.assign(new EventEmitter(), { write: () => true }),
    on() {}, off() {}, once() {}, emit() {}, end() {},
    entities: {}, players: {}, inventory: { slots: Array(46).fill(null), emptySlotCount: () => 36 },
  });
  const driver = createMineflayerDriver(
    { name: 'local', version: '1.20.1', host: '127.0.0.1', port: 25565, auth: 'offline', username: 'Bot' },
    { createBotImpl: () => drvBot },
  );
  await driver.connect(1); t.after(() => driver.disconnect());
  const pkt = { pos: { x: 3, y: 64, z: 3 }, epoch: 1 };
  driver.prepared = { packet: pkt, cells: [pkt.pos] };
  const [rawT, placeT, navT, navIgnoreT] = [driver._rawTerrain(), driver._placementTerrain(), driver._navigationTerrain(), driver._navigationTerrain({ ignorePreparedPacket: pkt })];
  assert.ok(rawT.subchunkCache instanceof SubchunkCache && rawT.subchunkCache === placeT.subchunkCache && rawT.subchunkCache === navT.subchunkCache && rawT.subchunkCache === navIgnoreT.subchunkCache);
  assert.equal(rawT.cached().atXYZ(3, 64, 3).name, 'stone');
  const sharedHits = rawT.subchunkCache.hits;
  assert.deepEqual([navT.cached().atXYZ(3, 64, 3).fenced, navIgnoreT.cached().atXYZ(3, 64, 3).name, rawT.subchunkCache.hits], [true, 'stone', sharedHits + 1]);
});
