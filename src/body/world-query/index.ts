import { setImmediate as yieldTurn } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import { ALL_BED_BLOCKS, ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT, enumerateIntersectingSections, sectionCoord, sectionKey } from './sphere-aabb.js';
import {
  CARDINAL_FACES,
  FLUID_VOLUME_BLOCKS,
  LAVA_BLOCKS,
  SectionIndex,
  VOXEL_FLAG_LAVA,
  WATER_VOLUME_BLOCKS,
  decodeBlockProperties,
  faceCoversUnitSquare,
  getLoadedColumn,
  getRegistryTables,
  readColumnStateId,
  readSectionStateId,
} from './section-index.js';

export * from './sphere-aabb.js';
export * from './section-index.js';
export * from './tool-snapshot.js';
export * from './threat-sample.js';

const aliases = new Map(Object.entries({ cave_air: 'air', void_air: 'air', flowing_water: 'water', flowing_lava: 'lava' }));
const normalizeName = (name: any) => aliases.get(name) ?? name;
const cellKey = (x: any, y: any, z: any) => `${x},${y},${z}`;
const MAX_WORLD_COORD = 30_000_000;
const FACE_OFFSETS = Object.freeze([
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
]);

const DEFAULT_ORES = Object.freeze([
  'coal_ore', 'deepslate_coal_ore',
  'copper_ore', 'deepslate_copper_ore',
  'iron_ore', 'deepslate_iron_ore',
  'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore',
  'redstone_ore', 'deepslate_redstone_ore',
  'lapis_ore', 'deepslate_lapis_ore',
  'diamond_ore', 'deepslate_diamond_ore',
  'emerald_ore', 'deepslate_emerald_ore',
  'nether_quartz_ore',
  'ancient_debris',
]);

const DEFAULT_LOGS = Object.freeze([
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log',
  'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
  'crimson_stem', 'warped_stem',
  'stripped_oak_log', 'stripped_spruce_log', 'stripped_birch_log', 'stripped_jungle_log',
  'stripped_acacia_log', 'stripped_dark_oak_log', 'stripped_mangrove_log', 'stripped_cherry_log',
  'stripped_crimson_stem', 'stripped_warped_stem',
  'bamboo_block', 'stripped_bamboo_block',
  'oak_wood', 'spruce_wood', 'birch_wood', 'jungle_wood',
  'acacia_wood', 'dark_oak_wood', 'mangrove_wood', 'cherry_wood',
  'stripped_oak_wood', 'stripped_spruce_wood', 'stripped_birch_wood', 'stripped_jungle_wood',
  'stripped_acacia_wood', 'stripped_dark_oak_wood', 'stripped_mangrove_wood', 'stripped_cherry_wood',
  'crimson_hyphae', 'warped_hyphae',
  'stripped_crimson_hyphae', 'stripped_warped_hyphae',
]);

const DEFAULT_FLUIDS = Object.freeze(['water', 'lava']);

const DEFAULT_STATIONS = Object.freeze([
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'enchanting_table',
  'smithing_table',
  'brewing_stand',
  'grindstone',
  'stonecutter',
  'loom',
  'cartography_table',
  'fletching_table',
  'lectern',
  'composter',
  'cauldron',
  'water_cauldron',
  'lava_cauldron',
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'shulker_box',
  'white_shulker_box',
  'orange_shulker_box',
  'magenta_shulker_box',
  'light_blue_shulker_box',
  'yellow_shulker_box',
  'lime_shulker_box',
  'pink_shulker_box',
  'gray_shulker_box',
  'light_gray_shulker_box',
  'cyan_shulker_box',
  'purple_shulker_box',
  'blue_shulker_box',
  'brown_shulker_box',
  'green_shulker_box',
  'red_shulker_box',
  'black_shulker_box',
  'beacon',
  'respawn_anchor',
  'lodestone',
  'bell',
  'hopper',
]);

const NETHER_STEM_LOGS = new Set([
  'crimson_stem',
  'warped_stem',
  'stripped_crimson_stem',
  'stripped_warped_stem',
]);

export const BLOCK_TAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '#ores': DEFAULT_ORES,
  '#logs': DEFAULT_LOGS,
  '#fluids': DEFAULT_FLUIDS,
  '#stations': DEFAULT_STATIONS,
  '#beds': ALL_BED_BLOCKS,
});

function expandSingleTag(tag: any, blocksByName: any) {
  if (tag === '#ores') {
    const names = blocksByName
      ? Object.keys(blocksByName).filter((n) => n.endsWith('_ore') || n === 'ancient_debris')
      : [];
    return names.length ? names : DEFAULT_ORES;
  }
  if (tag === '#logs') {
    const names = blocksByName
      ? Object.keys(blocksByName).filter(
          (n) =>
            n.endsWith('_log') ||
            n.endsWith('_wood') ||
            n.endsWith('_hyphae') ||
            NETHER_STEM_LOGS.has(n) ||
            n === 'bamboo_block' ||
            n === 'stripped_bamboo_block'
        )
      : [];
    return names.length ? names : DEFAULT_LOGS;
  }
  if (tag === '#fluids') return DEFAULT_FLUIDS;
  if (tag === '#stations') {
    if (!blocksByName) return DEFAULT_STATIONS;
    const seen = new Set(DEFAULT_STATIONS);
    const out = [...DEFAULT_STATIONS];
    for (const n of Object.keys(blocksByName)) {
      if (n.endsWith('_shulker_box') && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }
  if (tag === '#beds') return ALL_BED_BLOCKS;
  throw new ContractError(E.BAD_ARGUMENT, `Unknown block tag "${tag}".`);
}

/**
 * Expands block names and #tag patterns (#ores, #logs, #fluids, #stations, #beds) into unique registry names.
 */
export function expandBlockPatterns(patterns: any, blocksByName = null) {
  const out = [];
  const seen = new Set();
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw.length) continue;
    const item = raw.trim().replace(/^minecraft:/, '');
    if (item.startsWith('#')) {
      for (const expanded of expandSingleTag(item, blocksByName)) {
        if (!seen.has(expanded)) {
          seen.add(expanded);
          out.push(expanded);
        }
      }
    } else if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function matchingStateIdsForProps(def: any, props: any) {
  const entries = Object.entries(props);
  if (!entries.length) return null;
  if (!def || !Number.isInteger(def.minStateId)) return [];
  const states = Array.isArray(def.states) ? def.states : [];
  if (!states.length) return [];

  const stateByName = new Map(states.map((s: any) => [s.name, s]));
  for (const [k] of entries) {
    if (!stateByName.has(k)) return [];
  }

  const out = [];
  const minId = def.minStateId;
  const maxId = def.maxStateId ?? minId;
  for (let sid = minId; sid <= maxId; sid++) {
    const decoded = decodeBlockProperties(def, sid);
    let ok = true;
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i];
      if (decoded[k] !== v) {
        ok = false;
        break;
      }
    }
    if (ok) out.push(sid);
  }
  return out;
}

function matchesPropsMap(expected: any, actual: any) {
  if (!expected) return true;
  if (!actual) return false;
  for (const [k, v] of Object.entries(expected)) {
    if (actual[k] !== v) return false;
  }
  return true;
}

function resolveWorldBounds(bot: any, origin: any, radius: any) {
  const gameMinY = bot?.game?.minY;
  const gameHeight = bot?.game?.height;
  let worldMinY = Number.isFinite(gameMinY) ? gameMinY : DEFAULT_MIN_Y;
  let worldMaxY = worldMinY + (Number.isFinite(gameHeight) ? gameHeight : DEFAULT_WORLD_HEIGHT) - 1;

  const world = bot?.world;
  if (!world || radius < 0) {
    return { worldMinY, worldMaxY };
  }

  let colMin = Infinity;
  let colMax = -Infinity;
  let inspectedAny = false;
  let hasNegativeSections = false;
  const inspectColumn = (col: any) => {
    if (!col || typeof col !== 'object') return;
    inspectedAny = true;
    const cMinY = Number.isFinite(col.minY) ? col.minY : null;
    const cHeight = Number.isFinite(col.worldHeight)
      ? col.worldHeight
      : (Array.isArray(col.sections) && col.sections.length > 0 ? col.sections.length * 16 : null);
    if (cMinY === null && cHeight !== null && cHeight > 256) hasNegativeSections = true;
    if (cMinY !== null) {
      if (cMinY < colMin) colMin = cMinY;
      if (cHeight !== null && cMinY + cHeight - 1 > colMax) {
        colMax = cMinY + cHeight - 1;
      }
    } else if (cHeight !== null) {
      if (worldMinY + cHeight - 1 > colMax) {
        colMax = worldMinY + cHeight - 1;
      }
    }
  };

  const colMap = world.columns ?? world.async?.columns ?? null;
  const hasColGetter =
    typeof world.getLoadedColumn === 'function' ||
    typeof world.async?.getLoadedColumn === 'function' ||
    typeof world.getColumn === 'function';
  const lookupColumn = (cx: any, cz: any) => {
    if (hasColGetter) return getLoadedColumn(world, cx, cz);
    if (colMap instanceof Map) return colMap.get(`${cx},${cz}`) ?? null;
    if (colMap && typeof colMap === 'object') return colMap[`${cx},${cz}`] ?? null;
    return null;
  };

  const minCx = sectionCoord(origin.x - 0.5 - radius - 1e-9);
  const maxCx = sectionCoord(origin.x - 0.5 + radius + 1e-9);
  const minCz = sectionCoord(origin.z - 0.5 - radius - 1e-9);
  const maxCz = sectionCoord(origin.z - 0.5 + radius + 1e-9);
  const chunkCount = (maxCx - minCx + 1) * (maxCz - minCz + 1);

  if (hasColGetter || colMap) {
    if (chunkCount <= 256) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        for (let cz = minCz; cz <= maxCz; cz++) {
          inspectColumn(lookupColumn(cx, cz));
        }
      }
    } else {
      inspectColumn(lookupColumn(sectionCoord(origin.x), sectionCoord(origin.z)));
    }
    const staleNoColMin = hasNegativeSections && (!Number.isFinite(gameMinY) || gameMinY === 0) && colMin === Infinity;
    if (staleNoColMin || (chunkCount > 256 && !inspectedAny)) {
      if (colMap instanceof Map) {
        for (const col of colMap.values()) inspectColumn(col);
      } else if (colMap && typeof colMap === 'object') {
        for (const key in colMap) {
          if (Object.hasOwn(colMap, key)) inspectColumn(colMap[key]);
        }
      } else if (typeof world.getColumns === 'function') {
        for (const entry of world.getColumns()) {
          inspectColumn(entry?.column ?? entry);
        }
      }
    }
  } else if (typeof world.getColumns === 'function') {
    for (const entry of world.getColumns()) {
      inspectColumn(entry?.column ?? entry);
    }
  }

  if (colMin < worldMinY) worldMinY = colMin;
  if (colMax > worldMaxY) worldMaxY = colMax;
  return { worldMinY, worldMaxY };
}

const PACK_BIAS = 65536;
const PACK_STRIDE = 131072;
const PACK_STRIDE_X = PACK_STRIDE * PACK_STRIDE;
const PACK_MAX_OFFSET = 65000;
const NEIGHBOR_DELTAS = Object.freeze((() => {
  const deltas = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        deltas.push(dx * PACK_STRIDE_X + dy * PACK_STRIDE + dz);
      }
    }
  }
  return deltas;
})());

function canPackClusterMatches(matches: any, ox: any, oy: any, oz: any) {
  for (let i = 0; i < matches.length; i++) {
    const p = matches[i].pos;
    if (
      Math.abs(p.x - ox) > PACK_MAX_OFFSET ||
      Math.abs(p.y - oy) > PACK_MAX_OFFSET ||
      Math.abs(p.z - oz) > PACK_MAX_OFFSET
    ) {
      return false;
    }
  }
  return true;
}

function buildClusterKeyFn(matches: any, origin: any) {
  const ox = Math.floor(origin?.x ?? 0);
  const oy = Math.floor(origin?.y ?? 0);
  const oz = Math.floor(origin?.z ?? 0);
  if (canPackClusterMatches(matches, ox, oy, oz)) {
    return {
      packed: true,
      keyOf: (x: any, y: any, z: any) => ((x - ox + PACK_BIAS) * PACK_STRIDE + (y - oy + PACK_BIAS)) * PACK_STRIDE + (z - oz + PACK_BIAS),
    };
  }
  return { packed: false, keyOf: cellKey };
}

function finalizeClusters(clusters: any, limit: any, truncated: any) {
  clusters.sort(
    (a: any, b: any) =>
      a.distance - b.distance ||
      a.samplePos.x - b.samplePos.x ||
      a.samplePos.y - b.samplePos.y ||
      a.samplePos.z - b.samplePos.z ||
      a.block.localeCompare(b.block)
  );
  const out = Number.isFinite(limit) ? clusters.slice(0, limit) : clusters;
  if (truncated) {
    Object.defineProperty(out, 'truncated', { value: true, enumerable: false });
  }
  return out;
}

function createClusterObject(st: any, truncated: any, includeMeta: any): Record<string, any> {
  const count = st.queue.length;
  const item = {
    center: {
      x: Number((st.sumX / count).toFixed(2)),
      y: Number((st.sumY / count).toFixed(2)),
      z: Number((st.sumZ / count).toFixed(2)),
    },
    samplePos: { ...st.sample.pos },
    count,
    minY: st.minY,
    maxY: st.maxY,
    distance: st.sample.distance,
    block: st.sample.block,
    ...(truncated && { truncated: true }),
  };
  if (includeMeta) {
    Object.defineProperty(item, '_maxDist', { value: st.maxDist, enumerable: false });
  }
  return item;
}

function initClusterScan(matches: any, origin: any) {
  const { packed, keyOf } = buildClusterKeyFn(matches, origin);
  const byKey = new Map();
  const keys = new Array(matches.length);
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const k = keyOf(m.pos.x, m.pos.y, m.pos.z);
    keys[i] = k;
    byKey.set(k, m);
  }
  return { packed, byKey, keys };
}

function stepClusterBfsNode(st: any, qi: any, byKey: any, packed: any) {
  const cur = st.queue[qi];
  const ck = st.qKeys[qi];
  const { x, y, z } = cur.pos;
  st.sumX += x;
  st.sumY += y;
  st.sumZ += z;
  if (y < st.minY) st.minY = y;
  if (y > st.maxY) st.maxY = y;
  if (cur.distance > st.maxDist) st.maxDist = cur.distance;
  const sp = st.sample.pos;
  if (
    cur.distance < st.sample.distance ||
    (cur.distance === st.sample.distance &&
      (x < sp.x || (x === sp.x && (y < sp.y || (y === sp.y && z < sp.z)))))
  ) {
    st.sample = cur;
  }

  if (packed) {
    for (let d = 0; d < 26; d++) {
      const nk = ck + NEIGHBOR_DELTAS[d];
      const neighbor = byKey.get(nk);
      if (!neighbor || neighbor.block !== cur.block) continue;
      byKey.delete(nk);
      st.queue.push(neighbor);
      st.qKeys.push(nk);
    }
  } else {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const nk = cellKey(x + dx, y + dy, z + dz);
          const neighbor = byKey.get(nk);
          if (!neighbor || neighbor.block !== cur.block) continue;
          byKey.delete(nk);
          st.queue.push(neighbor);
          st.qKeys.push(nk);
        }
      }
    }
  }
}

function* walkClusterMatches(matches: any, origin: any, limit: any, { truncated = false, includeMeta = false, yieldBudgetMs = Infinity }: Record<string, any> = {}) {
  if (!matches.length) return [];
  const { packed, byKey, keys } = initClusterScan(matches, origin);
  const clusters = [];
  const timed = Number.isFinite(yieldBudgetMs);
  let sliceStart = timed ? performance.now() : 0;
  let steps = 0;
  for (let i = 0; i < matches.length; i++) {
    const sk = keys[i];
    if (!byKey.has(sk)) continue;
    byKey.delete(sk);
    const seed = matches[i];
    const st = { queue: [seed], qKeys: [sk], sumX: 0, sumY: 0, sumZ: 0, minY: Infinity, maxY: -Infinity, maxDist: 0, sample: seed };
    for (let qi = 0; qi < st.queue.length; qi++) {
      stepClusterBfsNode(st, qi, byKey, packed);
      if (timed && (++steps & 511) === 0 && performance.now() - sliceStart >= yieldBudgetMs) {
        yield;
        sliceStart = performance.now();
      }
    }
    clusters.push(createClusterObject(st, truncated, includeMeta));
  }
  return finalizeClusters(clusters, limit, truncated);
}

function clusterMatches(matches: any, origin: any, limit: any, opts: Record<string, any> = {}) {
  const it = walkClusterMatches(matches, origin, limit, opts);
  let res;
  while (!(res = it.next()).done);
  return res.value;
}

async function clusterMatchesAsync(matches: any, origin: any, limit: any, { checkCtx = null, yieldBudgetMs = 4, ...opts }: Record<string, any> = {}) {
  const it = walkClusterMatches(matches, origin, limit, { ...opts, yieldBudgetMs });
  let res;
  while (!(res = it.next()).done) {
    await yieldTurn();
    checkCtx?.();
  }
  return res.value;
}

class BoundedMatchHeap {
  declare limit: number;
  declare items: any[];
  declare modCount: number;
  declare replacements: number;
  declare minDistSq: number;

  constructor(limit: any) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity;
    this.items = [];
    this.modCount = 0;
    this.replacements = 0;
    this.minDistSq = Infinity;
  }

  get size() {
    return this.items.length;
  }

  isFull() {
    return this.items.length >= this.limit;
  }

  worstDistSq() {
    return this.items.length ? this.items[0].distSq : Infinity;
  }

  // Max-heap ordered so index 0 is the worst (largest distance, then tie-break) item.
  _worse(a: any, b: any) {
    if (a.distSq !== b.distSq) return a.distSq > b.distSq;
    if (a.x !== b.x) return a.x > b.x;
    if (a.y !== b.y) return a.y > b.y;
    if (a.z !== b.z) return a.z > b.z;
    return a.block > b.block;
  }

  wouldBeatWorst(distSq: any, x: any, y: any, z: any, block: any) {
    if (!this.isFull()) return true;
    const w = this.items[0];
    if (distSq !== w.distSq) return distSq < w.distSq;
    if (x !== w.x) return x < w.x;
    if (y !== w.y) return y < w.y;
    if (z !== w.z) return z < w.z;
    return block < w.block;
  }

  push(entry: any) {
    if (this.limit === 0) return;
    if (this.items.length < this.limit) {
      this.items.push(entry);
      this._siftUp(this.items.length - 1);
      if (entry.distSq < this.minDistSq) this.minDistSq = entry.distSq;
      this.modCount++;
      return;
    }
    if (this._worse(this.items[0], entry)) {
      this.items[0] = entry;
      this._siftDown(0);
      if (entry.distSq < this.minDistSq) this.minDistSq = entry.distSq;
      this.modCount++;
      this.replacements++;
    }
  }

  _siftUp(idx: any) {
    const arr = this.items;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!this._worse(arr[idx], arr[parent])) break;
      const tmp = arr[idx];
      arr[idx] = arr[parent];
      arr[parent] = tmp;
      idx = parent;
    }
  }

  _siftDown(idx: any) {
    const arr = this.items;
    const len = arr.length;
    for (;;) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let largest = idx;
      if (left < len && this._worse(arr[left], arr[largest])) largest = left;
      if (right < len && this._worse(arr[right], arr[largest])) largest = right;
      if (largest === idx) break;
      const tmp = arr[idx];
      arr[idx] = arr[largest];
      arr[largest] = tmp;
      idx = largest;
    }
  }

  toSortedResults() {
    return this.items
      .slice()
      .sort(
        (a, b) =>
          a.distance - b.distance ||
          a.pos.x - b.pos.x ||
          a.pos.y - b.pos.y ||
          a.pos.z - b.pos.z ||
          a.block.localeCompare(b.block)
      )
      .map(({ block, pos, distance }) => ({ block, pos, distance }));
  }
}

/**
 * Section-indexed, palette-skipping world query engine with incremental O(1) patching,
 * snapshot certainty ('known' | 'unloaded' | 'uncertain'), rich block/tag/props/cluster search,
 * direct section block/box observation, and cooperative yielding.
 */
export class WorldQuery {
  declare _bot: any;
  declare _getBot: () => any;
  declare mcData: any;
  declare _rawBlock: any;
  declare _isExposedHook: any;
  declare _isCellUncertain: any;
  declare _getEpoch: () => any;
  declare _getDimension: () => any;
  declare sectionIndex: SectionIndex;
  declare _boundDimension: any;
  declare _boundEpoch: any;

  constructor({
    bot = null,
    getBot = null,
    mcData = null,
    rawBlock = null,
    isExposed = null,
    isCellUncertain = null,
    getEpoch = () => 0,
    getDimension = () => 'overworld',
    maxCachedSections = 2048,
  }: Record<string, any> = {}) {
    this._bot = bot;
    this._getBot = getBot ?? (() => this._bot);
    this.mcData = mcData;
    this._rawBlock = rawBlock;
    this._isExposedHook = isExposed;
    this._isCellUncertain = isCellUncertain;
    this._getEpoch = getEpoch;
    this._getDimension = getDimension;
    this.sectionIndex = new SectionIndex({ maxSections: maxCachedSections });
    this._boundDimension = null;
    this._boundEpoch = null;
  }

  get sectionRev() {
    return this.sectionIndex.rev;
  }

  getColumnRev(cx: any, cz: any) {
    return this.sectionIndex.getColumnRev(cx, cz);
  }

  ensureColumnRev(cx: any, cz: any) {
    return this.sectionIndex.ensureColumnRev(cx, cz);
  }

  localSectionRev(pos: any, chunkRadius = 1) {
    return this.sectionIndex.getLocalRev(pos, chunkRadius);
  }

  _tables(bot: any) {
    return getRegistryTables(
      bot?.registry?.blocksByStateId,
      bot?.registry?.blocksByName ?? this.mcData?.blocksByName,
      this.mcData
    );
  }

  _syncScope() {
    const epoch = this._getEpoch();
    const dimension = this._getDimension();
    if (epoch !== this._boundEpoch || dimension !== this._boundDimension) {
      this._boundEpoch = epoch;
      this._boundDimension = dimension;
      this.sectionIndex.clear();
    }
    return { epoch, dimension };
  }

  /**
   * Patches a single changed block inside the cached section index in O(1).
   * Accepts `(pos, stateId)` or `(x, y, z, stateId)`.
   */
  patchPos(xOrPos: any, yOrStateId: any, z = undefined, newStateId = undefined) {
    const bot = this._getBot();
    const tables = this._tables(bot);
    if (xOrPos && typeof xOrPos === 'object') {
      return this.sectionIndex.patchPos(xOrPos, yOrStateId, tables);
    }
    return this.sectionIndex.patchPos(xOrPos, yOrStateId, z, newStateId, tables);
  }

  invalidatePos(pos: any, newStateId: any = undefined) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false;
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);
    const sx = sectionCoord(fx);
    const sy = sectionCoord(fy);
    const sz = sectionCoord(fz);
    const bot = this._getBot();
    const tables = this._tables(bot);

    if (newStateId !== undefined) {
      return this.sectionIndex.patchPos(fx, fy, fz, newStateId, tables);
    }

    const sk = sectionKey(sx, sy, sz);
    const cached = this.sectionIndex.cache.get(sk);
    const world = bot?.world ?? null;
    if (world) {
      const col = getLoadedColumn(world, sx, sz);
      if (!col) return this.sectionIndex.invalidateSection(sx, sy, sz);
      const minY = col.minY ?? bot?.game?.minY ?? DEFAULT_MIN_Y;
      const height = col.worldHeight ?? bot?.game?.height ?? DEFAULT_WORLD_HEIGHT;
      if (fy < minY || fy >= minY + height) {
        return this.sectionIndex.invalidateSection(sx, sy, sz);
      }
      const secIdx = sy - Math.floor(minY / 16);
      const sec = col.sections?.[secIdx];
      if (!sec || (cached && cached.sectionRef !== sec)) {
        return this.sectionIndex.invalidateSection(sx, sy, sz);
      }
      const liveSid = readSectionStateId(sec, fx & 15, fy & 15, fz & 15);
      if (liveSid == null) return this.sectionIndex.invalidateSection(sx, sy, sz);
      return this.sectionIndex.patchPos(fx, fy, fz, liveSid, tables);
    }

    return this.sectionIndex.invalidateSection(sx, sy, sz);
  }

  invalidateSection(sx: any, sy: any, sz: any) {
    return this.sectionIndex.invalidateSection(sx, sy, sz);
  }

  invalidateColumn(cx: any, cz: any, opts: any = undefined) {
    let retire = opts?.retire;
    if (retire === undefined) {
      const world = this._getBot()?.world ?? null;
      if (world) {
        retire = !getLoadedColumn(world, cx, cz);
      }
    }
    return this.sectionIndex.invalidateColumn(cx, cz, { retire: Boolean(retire) });
  }

  clear() {
    this.sectionIndex.clear();
  }

  /**
   * Captures a scoped WorldQuery snapshot where readCell(pos) distinguishes:
   * 'known' | 'unloaded' | 'uncertain'.
   */
  snapshot(scope: Record<string, any> = {}) {
    const liveScope = this._syncScope();
    const snapEpoch = scope?.epoch ?? liveScope.epoch;
    const snapDimension = scope?.dimension ?? liveScope.dimension;
    const sectionRev = this.sectionIndex.rev;
    const resolvedScope = {
      epoch: snapEpoch,
      dimension: snapDimension,
      ...(scope && typeof scope === 'object' ? scope : {}),
    };

    const emptyCell = (pos: any, reason: any = null) => ({
      state: reason ? 'uncertain' : 'unloaded',
      status: reason ? 'uncertain' : 'unloaded',
      loaded: false,
      uncertain: Boolean(reason),
      ...(reason && { reason }),
      block: null,
      name: null,
      stateId: null,
      pos,
    });

    const readCell = (pos: any) => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        return emptyCell(null);
      }
      const floored = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
      const cur = this._syncScope();
      if (cur.epoch !== snapEpoch || cur.dimension !== snapDimension) {
        return emptyCell(floored, 'scope_stale');
      }

      const bot = this._getBot();
      const raw = this._rawBlock ? this._rawBlock(floored) : this._readRawBlock(bot, floored);
      if (!raw) return emptyCell(floored);

      const k = cellKey(floored.x, floored.y, floored.z);
      const uncertain = Boolean(this._isCellUncertain?.(k, floored));
      const blockName = normalizeName(raw.name);
      const status = uncertain ? 'uncertain' : 'known';
      return {
        state: status,
        status,
        loaded: true,
        uncertain,
        block: blockName,
        name: blockName,
        rawName: raw.name,
        stateId: raw.stateId ?? null,
        ...(!uncertain && { type: raw.type ?? null }),
        pos: floored,
      };
    };

    return { scope: resolvedScope, readCell, sectionRev };
  }

  _readRawBlock(bot: any, floored: any) {
    if (!bot) return null;
    if (bot.world) {
      const col = getLoadedColumn(bot.world, sectionCoord(floored.x), sectionCoord(floored.z));
      if (!col) return null;
      const minY = col.minY ?? bot.game?.minY ?? DEFAULT_MIN_Y;
      const height = col.worldHeight ?? bot.game?.height ?? DEFAULT_WORLD_HEIGHT;
      if (floored.y < minY || floored.y >= minY + height) return null;
      if (typeof bot.blockAt === 'function') {
        return bot.blockAt(new Vec3(floored.x, floored.y, floored.z), false);
      }
      if (typeof col.getBlockStateId === 'function') {
        const stateId = col.getBlockStateId({ x: floored.x & 15, y: floored.y, z: floored.z & 15 });
        const def = bot.registry?.blocksByStateId?.[stateId] ?? this.mcData?.blocksByStateId?.[stateId];
        if (!def) return null;
        return { name: def.name, type: def.id, stateId, position: floored, boundingBox: def.boundingBox };
      }
    }
    if (typeof bot.blockAt === 'function') {
      return bot.blockAt(new Vec3(floored.x, floored.y, floored.z), false);
    }
    return null;
  }

  _readDirectCell(bot: any, tables: any, x: any, y: any, z: any, includeProps: any, cachedColState: any = null) {
    const k = cellKey(x, y, z);
    const world = bot?.world ?? null;
    if (
      world &&
      (typeof world.getLoadedColumn === 'function' ||
        typeof world.async?.getLoadedColumn === 'function' ||
        typeof world.getColumn === 'function' ||
        world.columns)
    ) {
      const stateId = readColumnStateId(
        world,
        x,
        y,
        z,
        bot?.game?.minY ?? DEFAULT_MIN_Y,
        bot?.game?.height ?? DEFAULT_WORLD_HEIGHT,
        cachedColState
      );
      if (stateId == null) return { state: 'unloaded' };
      if (this._isCellUncertain?.(k, { x, y, z })) {
        return { state: 'uncertain' };
      }
      const def = tables.blocksByStateId?.[stateId] ?? this.mcData?.blocksByStateId?.[stateId];
      if (!def) return { state: 'unloaded' };
      if (includeProps) {
        return {
          state: 'known',
          block: def.name,
          properties: { ...tables.getProps(stateId) },
        };
      }
      return { state: 'known', block: normalizeName(def.name) };
    }

    const pos = { x, y, z };
    const raw = this._rawBlock
      ? this._rawBlock(pos)
      : (typeof bot?.blockAt === 'function' ? bot.blockAt(new Vec3(x, y, z), false) : null);
    if (!raw) return { state: 'unloaded' };
    if (this._isCellUncertain?.(k, pos)) return { state: 'uncertain' };
    const rawName = raw.name ?? raw.rawName ?? raw.state ?? null;
    if (!rawName) return { state: 'unloaded' };
    if (includeProps) {
      const props = raw.properties
        ? { ...raw.properties }
        : (typeof raw.getProperties === 'function'
            ? raw.getProperties()
            : (raw.stateId != null ? { ...tables.getProps(raw.stateId) } : {}));
      return { state: 'known', block: rawName, properties: props };
    }
    return { state: 'known', block: normalizeName(rawName) };
  }

  /**
   * Direct section-reading batch observation for up to 128 positions within 48m.
   */
  observeBlocks(opts: Record<string, any> = {}, ctx: any = null) {
    ctx?.guard?.();
    const positions = opts?.positions;
    if (!Array.isArray(positions) || positions.length < 1 || positions.length > 128) {
      throw new ContractError(E.BAD_ARGUMENT, 'Param "positions" must contain 1..128 positions.', {
        details: { wholeCallNotSent: true },
      });
    }
    const maxDistance = opts?.maxDistance ?? 48;
    const includeProps = Boolean(opts?.includeProps);
    const scope = this._syncScope();
    const bot = this._getBot();
    const originCell = this._requireOriginCell(opts, bot, 'observeBlocks');
    const normalizedPositions = new Array(positions.length);
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      if (!p || !Number.isSafeInteger(p.x) || !Number.isSafeInteger(p.y) || !Number.isSafeInteger(p.z)) {
        throw new ContractError(E.BAD_ARGUMENT, 'Each position must have integer x, y, z.', {
          details: { wholeCallNotSent: true },
        });
      }
      if (Math.hypot(p.x - originCell.x, p.y - originCell.y, p.z - originCell.z) > maxDistance) {
        throw new ContractError(E.BAD_ARGUMENT, `Requested block position is beyond ${maxDistance}-block observation range.`, {
          details: { wholeCallNotSent: true, pos: { x: p.x, y: p.y, z: p.z } },
        });
      }
      normalizedPositions[i] = { x: p.x, y: p.y, z: p.z };
    }

    const tables = this._tables(bot);
    const blocks = new Array(normalizedPositions.length);
    for (let i = 0; i < normalizedPositions.length; i++) {
      const pos = normalizedPositions[i];
      const cell = this._readDirectCell(bot, tables, pos.x, pos.y, pos.z, includeProps);
      blocks[i] = cell.state === 'known'
        ? (includeProps ? { pos, state: 'known', block: cell.block, properties: cell.properties } : { pos, state: 'known', block: cell.block })
        : { pos, state: cell.state };
    }

    return { epoch: scope.epoch, dimension: scope.dimension, blocks };
  }

  _requireOriginCell(opts: any, bot: any, methodName: any) {
    const originRaw = opts?.origin ?? bot?.entity?.position;
    if (!originRaw || !Number.isFinite(originRaw.x) || !Number.isFinite(originRaw.y) || !Number.isFinite(originRaw.z)) {
      throw new ContractError(E.NOT_CONNECTED, `Bot position unavailable for ${methodName}.`, {
        details: { wholeCallNotSent: true },
      });
    }
    return { x: Math.floor(originRaw.x), y: Math.floor(originRaw.y), z: Math.floor(originRaw.z) };
  }

  /**
   * Direct section-reading 3D bounding box observation (<=4096 cells within 48m)
   * compressed as a deduplicated palette + y->z->x RLE runs.
   */
  observeBox(opts: Record<string, any> = {}, ctx: any = null) {
    ctx?.guard?.();
    const min = opts?.min;
    const max = opts?.max;
    if (
      !min || !max ||
      !['x', 'y', 'z'].every((k) => Number.isSafeInteger(min[k]) && Number.isSafeInteger(max[k]))
    ) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" and "max" must have integer x, y, z.', {
        details: { wholeCallNotSent: true },
      });
    }
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" must be <= "max" on all axes.', {
        details: { wholeCallNotSent: true },
      });
    }
    const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    const volume = size.x * size.y * size.z;
    if (volume < 1 || volume > 4096) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box volume must be in 1..4096 cells.', {
        details: { wholeCallNotSent: true },
      });
    }

    const maxDistance = opts?.maxDistance ?? 48;
    const includeProps = Boolean(opts?.includeProps);
    const scope = this._syncScope();
    const bot = this._getBot();
    const originCell = this._requireOriginCell(opts, bot, 'observeBox');
    const fx = Math.abs(min.x - originCell.x) >= Math.abs(max.x - originCell.x) ? min.x : max.x;
    const fy = Math.abs(min.y - originCell.y) >= Math.abs(max.y - originCell.y) ? min.y : max.y;
    const fz = Math.abs(min.z - originCell.z) >= Math.abs(max.z - originCell.z) ? min.z : max.z;
    if (Math.hypot(fx - originCell.x, fy - originCell.y, fz - originCell.z) > maxDistance) {
      throw new ContractError(E.BAD_ARGUMENT, `Requested box extends beyond ${maxDistance}-block observation range.`, {
        details: { wholeCallNotSent: true, min: { ...min }, max: { ...max } },
      });
    }

    const tables = this._tables(bot);
    const palette: any[] = [];
    const paletteMap = new Map();
    const rle = [];
    let complete = true;
    const colCache = { cx: null, cz: null, col: null };
    const internPalette = (key: any, entry: any) => {
      let idx = paletteMap.get(key);
      if (idx === undefined) {
        idx = palette.length;
        palette.push(entry);
        paletteMap.set(key, idx);
      }
      return idx;
    };

    const getPaletteIdx = (cell: any) => {
      if (cell.state !== 'known') {
        complete = false;
        const sentinel = cell.state === 'uncertain' ? 'uncertain' : 'unloaded';
        return internPalette(`\0${sentinel}`, includeProps ? { block: sentinel, props: null } : sentinel);
      }
      if (!includeProps) return internPalette(cell.block, cell.block);
      const propKeys = Object.keys(cell.properties).sort();
      const key = propKeys.length
        ? `${cell.block}|${propKeys.map((k) => `${k}=${cell.properties[k]}`).join(',')}`
        : cell.block;
      return internPalette(key, { block: cell.block, props: cell.properties });
    };

    let lastIdx = -1;
    let runLen = 0;
    for (let y = min.y; y <= max.y; y++) {
      for (let z = min.z; z <= max.z; z++) {
        for (let x = min.x; x <= max.x; x++) {
          const cell = this._readDirectCell(bot, tables, x, y, z, includeProps, colCache);
          const idx = getPaletteIdx(cell);
          if (idx === lastIdx) {
            runLen++;
          } else {
            if (runLen > 0) rle.push([lastIdx, runLen]);
            lastIdx = idx;
            runLen = 1;
          }
        }
      }
    }
    if (runLen > 0) rle.push([lastIdx, runLen]);

    return {
      epoch: scope.epoch,
      dimension: scope.dimension,
      min: { x: min.x, y: min.y, z: min.z },
      max: { x: max.x, y: max.y, z: max.z },
      size,
      palette,
      rle,
      complete,
    };
  }

  _resolveQuerySpec(opts: any, bot: any) {
    const rawPatterns = [];
    if (typeof opts?.name === 'string' && opts.name.length) rawPatterns.push(opts.name);
    if (typeof opts?.block === 'string' && opts.block.length) rawPatterns.push(opts.block);
    const list = opts?.names ?? opts?.blocks ?? opts?.types;
    if (list && (Array.isArray(list) || list instanceof Set)) {
      for (const n of list) {
        if (typeof n === 'string' && n.length) rawPatterns.push(n);
      }
    }

    const originRaw = opts?.origin ?? bot?.entity?.position;
    if (!originRaw || !Number.isFinite(originRaw.x) || !Number.isFinite(originRaw.y) || !Number.isFinite(originRaw.z)) {
      return null;
    }
    const tables = this._tables(bot);
    const names = expandBlockPatterns(rawPatterns, tables.blocksByName ?? this.mcData?.blocksByName);
    const origin = { x: originRaw.x, y: originRaw.y, z: originRaw.z };
    const radius = opts?.radius ?? 24;
    this._assertQueryBounds(origin, radius);
    const limit = opts?.limit === undefined ? 16 : opts.limit === null ? Infinity : opts.limit;
    const exposedOnly = opts?.exposedOnly === 'open_face' ? 'open_face' : Boolean(opts?.exposedOnly);
    const cluster = Boolean(opts?.cluster);
    const props = opts?.props && typeof opts.props === 'object' ? opts.props : null;

    const { worldMinY, worldMaxY } = resolveWorldBounds(bot, origin, radius);
    const yMin = opts?.yMin !== undefined ? Math.max(worldMinY, opts.yMin) : worldMinY;
    const yMax = opts?.yMax !== undefined ? Math.min(worldMaxY, opts.yMax) : worldMaxY;

    const wantedIds = new Set();
    const wantedNamesById = new Map();
    const wantedStateIds = props ? new Set() : null;
    for (const name of names) {
      const def = tables.blocksByName[name] ?? this.mcData?.blocksByName?.[name];
      const id = def?.id;
      if (Number.isInteger(id) && id >= 0) {
        if (props) {
          const matchingSids: any = matchingStateIdsForProps(def, props);
          if (matchingSids.length === 0) continue;
          for (const sid of matchingSids) wantedStateIds!.add(sid);
        }
        wantedIds.add(id);
        wantedNamesById.set(id, name);
      }
    }

    return {
      origin,
      radius,
      limit,
      exposedOnly,
      cluster,
      props,
      yMin,
      yMax,
      worldMinY,
      worldMaxY: worldMaxY + 1,
      tables,
      wantedIds,
      wantedNamesById,
      wantedStateIds,
      wantedHasAir: wantedIds.has(tables.airBlockId),
      names,
    };
  }

  _isBlockFaceOccluding(b: any, tables: any) {
    if (!b) return true;
    const occludes = tables.occludesFaceByStateId ?? tables.opaqueByStateId;
    if (b.stateId != null && b.stateId >= 0 && b.stateId < occludes.length) {
      return occludes[b.stateId] === 1;
    }
    const name = b.name ?? b.rawName ?? null;
    if (name) {
      if (FLUID_VOLUME_BLOCKS.has(name)) return true;
      const props = b.properties ?? b.getProperties?.();
      if (props?.waterlogged === true) return true;
      const def = tables.blocksByName?.[name] ?? this.mcData?.blocksByName?.[name];
      if (def) {
        if (props && def.states) {
          const matched: any = matchingStateIdsForProps(def, props);
          if (matched.length > 0 && matched[0] < occludes.length) {
            return occludes[matched[0]] === 1;
          }
        }
        if (Number.isInteger(def.defaultState) && def.defaultState < occludes.length) {
          return occludes[def.defaultState] === 1;
        }
      }
    }
    return b.boundingBox === 'block' && b.transparent !== true;
  }

  _isBlockFaceOpen(b: any, tables: any, oppFaceIdx: any) {
    if (!b) return false;
    const name = b.name ?? b.rawName ?? null;
    if (name) {
      if (LAVA_BLOCKS.has(name)) return false;
      if (WATER_VOLUME_BLOCKS.has(name)) return true;
    }
    const solidMasks = tables.solidFaceMaskByStateId;
    const voxelFlags = tables.voxelFlagsByStateId;
    const props = b.properties ?? b.getProperties?.();
    if (b.stateId != null && b.stateId >= 0 && solidMasks && b.stateId < solidMasks.length && !b.shapes && !props) {
      if ((voxelFlags[b.stateId] & VOXEL_FLAG_LAVA) !== 0) return false;
      return (solidMasks[b.stateId] & (1 << oppFaceIdx)) === 0;
    }
    if (Array.isArray(b.shapes)) {
      const [axis, sign] = CARDINAL_FACES[oppFaceIdx];
      return !faceCoversUnitSquare(b.shapes, axis, sign);
    }
    if (name) {
      const def = tables.blocksByName?.[name] ?? this.mcData?.blocksByName?.[name];
      if (def) {
        if (props && def.states) {
          const matched: any = matchingStateIdsForProps(def, props);
          if (matched.length > 0 && solidMasks && matched[0] < solidMasks.length) {
            if ((voxelFlags[matched[0]] & VOXEL_FLAG_LAVA) !== 0) return false;
            return (solidMasks[matched[0]] & (1 << oppFaceIdx)) === 0;
          }
        }
        if (Number.isInteger(def.defaultState) && solidMasks && def.defaultState < solidMasks.length) {
          if ((voxelFlags[def.defaultState] & VOXEL_FLAG_LAVA) !== 0) return false;
          return (solidMasks[def.defaultState] & (1 << oppFaceIdx)) === 0;
        }
      }
    }
    return b.boundingBox !== 'block';
  }

  _makeExposureChecker(bot: any, world: any, tables: any, minY: any, maxY: any, exposedOnly: any = true) {
    if (this._isExposedHook) {
      return (bx: any, by: any, bz: any) => this._isExposedHook({ x: bx, y: by, z: bz }, exposedOnly);
    }
    const uncertainFn = this._isCellUncertain;
    const openFaceMode = exposedOnly === 'open_face';
    const occludes = tables.occludesFaceByStateId ?? tables.opaqueByStateId;
    const solidMasks = tables.solidFaceMaskByStateId;
    const voxelFlags = tables.voxelFlagsByStateId;
    const hasCustomBlockAt = Boolean(bot && !world && typeof bot.blockAt === 'function');
    if (hasCustomBlockAt || (!world && bot?.cells instanceof Map)) {
      return (bx: any, by: any, bz: any) => {
        for (let f = 0; f < 6; f++) {
          const nx = bx + FACE_OFFSETS[f][0];
          const ny = by + FACE_OFFSETS[f][1];
          const nz = bz + FACE_OFFSETS[f][2];
          if (uncertainFn && uncertainFn(cellKey(nx, ny, nz), { x: nx, y: ny, z: nz })) continue;
          let b = null;
          if (typeof bot?.blockAt === 'function') {
            b = bot.blockAt(new Vec3(nx, ny, nz), false);
          } else if (bot?.cells instanceof Map && bot.cells.has(cellKey(nx, ny, nz))) {
            const raw = bot.cells.get(cellKey(nx, ny, nz));
            b = typeof raw === 'string' ? { name: raw } : raw;
          } else {
            b = { name: 'air', boundingBox: 'empty' };
          }
          if (!b) continue;
          if (openFaceMode) {
            if (this._isBlockFaceOpen(b, tables, f ^ 1)) return true;
          } else if (!this._isBlockFaceOccluding(b, tables)) {
            return true;
          }
        }
        return false;
      };
    }

    return (bx: any, by: any, bz: any) => {
      const colHint = { cx: null, cz: null, col: null };
      for (let f = 0; f < 6; f++) {
        const nx = bx + FACE_OFFSETS[f][0];
        const ny = by + FACE_OFFSETS[f][1];
        const nz = bz + FACE_OFFSETS[f][2];
        if (ny >= maxY) return true;
        if (ny < minY) continue;
        if (uncertainFn && uncertainFn(cellKey(nx, ny, nz), { x: nx, y: ny, z: nz })) continue;
        const stateId = readColumnStateId(world, nx, ny, nz, minY, maxY - minY, colHint);
        if (stateId == null) continue;
        if (openFaceMode) {
          if (stateId >= 0 && solidMasks && stateId < solidMasks.length) {
            if ((voxelFlags[stateId] & VOXEL_FLAG_LAVA) === 0 && (solidMasks[stateId] & (1 << (f ^ 1))) === 0) {
              return true;
            }
          } else {
            const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
            if (b && this._isBlockFaceOpen(b, tables, f ^ 1)) return true;
          }
        } else if (stateId >= 0 && stateId < occludes.length) {
          if (occludes[stateId] === 0) return true;
        } else {
          const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
          if (b && !this._isBlockFaceOccluding(b, tables)) return true;
        }
      }
      return false;
    };
  }

  _collectCandidate(candidates: any, heap: any, block: any, bx: any, by: any, bz: any, distSq: any) {
    if (!heap.wouldBeatWorst(distSq, bx, by, bz, block)) return;
    const distance = Math.sqrt(distSq);
    if (candidates) {
      candidates.push({ block, bx, by, bz, distSq, distance });
    } else {
      heap.push({ block, pos: { x: bx, y: by, z: bz }, distSq, distance, x: bx, y: by, z: bz });
    }
  }

  _flushExposedCandidates(candidates: any, heap: any, isExposed: any) {
    if (!candidates?.length) return;
    candidates.sort((a: any, b: any) => a.distSq - b.distSq || a.bx - b.bx || a.by - b.by || a.bz - b.bz);
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!heap.wouldBeatWorst(c.distSq, c.bx, c.by, c.bz, c.block)) break;
      if (isExposed(c.bx, c.by, c.bz)) {
        heap.push({ block: c.block, pos: { x: c.bx, y: c.by, z: c.bz }, distSq: c.distSq, distance: c.distance, x: c.bx, y: c.by, z: c.bz });
      }
    }
  }

  _matchesMockProps(raw: any, props: any, wantedStateIds: any) {
    if (!props) return true;
    if (!raw || typeof raw !== 'object') return false;
    const cellProps = raw.properties ?? raw.getProperties?.();
    if (cellProps) return matchesPropsMap(props, cellProps);
    if (raw.stateId != null) return Boolean(wantedStateIds?.has(raw.stateId));
    return false;
  }

  _scanSectionCandidates(entry: any, sx: any, sy: any, sz: any, spec: any, heap: any, isExposed: any, stats: any = null) {
    const { origin, radius, exposedOnly, tables, wantedIds, wantedNamesById, wantedStateIds, yMin, yMax } = spec;
    const uncertainFn = this._isCellUncertain;
    const rSq = radius * radius;
    const baseX = sx * 16;
    const baseY = sy * 16;
    const baseZ = sz * 16;
    const ox = origin.x;
    const oy = origin.y;
    const oz = origin.z;
    const candidates = exposedOnly ? [] : null;

    if (entry.kind === 'single') {
      if (!wantedIds.has(entry.blockId)) return;
      if (wantedStateIds && !wantedStateIds.has(entry.stateId)) return;
      const block = wantedNamesById.get(entry.blockId) ?? tables.blockIdToName[entry.blockId];
      const xStart = Math.max(0, Math.floor(ox - 0.5 - radius - 1e-9) - baseX);
      const xEnd = Math.min(15, Math.ceil(ox - 0.5 + radius + 1e-9) - baseX);
      const yStart = Math.max(0, Math.floor(oy - 0.5 - radius - 1e-9) - baseY, yMin - baseY);
      const yEnd = Math.min(15, Math.ceil(oy - 0.5 + radius + 1e-9) - baseY, yMax - baseY);
      const zStart = Math.max(0, Math.floor(oz - 0.5 - radius - 1e-9) - baseZ);
      const zEnd = Math.min(15, Math.ceil(oz - 0.5 + radius + 1e-9) - baseZ);

      for (let ly = yStart; ly <= yEnd; ly++) {
        const by = baseY + ly;
        const dy = by + 0.5 - oy;
        const dy2 = dy * dy;
        for (let lz = zStart; lz <= zEnd; lz++) {
          const bz = baseZ + lz;
          const dz = bz + 0.5 - oz;
          const dyz2 = dy2 + dz * dz;
          if (dyz2 > rSq + 1e-9) continue;
          for (let lx = xStart; lx <= xEnd; lx++) {
            const bx = baseX + lx;
            const dx = bx + 0.5 - ox;
            const distSq = dyz2 + dx * dx;
            if (distSq > rSq) continue;
            if (uncertainFn && uncertainFn(cellKey(bx, by, bz), { x: bx, y: by, z: bz })) {
              if (stats) stats.uncertainSkipped++;
              continue;
            }
            this._collectCandidate(candidates, heap, block, bx, by, bz, distSq);
          }
        }
      }
      this._flushExposedCandidates(candidates, heap, isExposed);
      return;
    }

    for (const bid of wantedIds) {
      const coords = entry.byBlockId.get(bid);
      if (!coords || coords.length === 0) continue;
      const block = wantedNamesById.get(bid) ?? tables.blockIdToName[bid];
      for (let i = 0; i < coords.length; i++) {
        const packed = coords[i];
        if (wantedStateIds && !wantedStateIds.has(entry.stateIds[packed])) continue;
        const by = baseY + ((packed >> 8) & 15);
        if (by < yMin || by > yMax) continue;
        const bx = baseX + (packed & 15);
        const bz = baseZ + ((packed >> 4) & 15);
        const dx = bx + 0.5 - ox;
        const dy = by + 0.5 - oy;
        const dz = bz + 0.5 - oz;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > rSq) continue;
        if (uncertainFn && uncertainFn(cellKey(bx, by, bz), { x: bx, y: by, z: bz })) {
          if (stats) stats.uncertainSkipped++;
          continue;
        }
        this._collectCandidate(candidates, heap, block, bx, by, bz, distSq);
      }
    }
    this._flushExposedCandidates(candidates, heap, isExposed);
  }

  _scanMockCells(bot: any, spec: any, heap: any, isExposed: any, stats: any = null) {
    const { origin, radius, exposedOnly, names, yMin, yMax, props, wantedStateIds } = spec;
    const uncertainFn = this._isCellUncertain;
    const wanted = new Set(names);
    const rSq = radius * radius;
    const candidates = exposedOnly ? [] : null;
    for (const [k, raw] of bot.cells) {
      const rawName = typeof raw === 'string' ? raw : raw?.name;
      if (!wanted.has(rawName) || !this._matchesMockProps(raw, props, wantedStateIds)) continue;
      const parts = k.split(',');
      const bx = Number(parts[0]);
      const by = Number(parts[1]);
      const bz = Number(parts[2]);
      if (by < yMin || by > yMax) continue;
      const dx = bx + 0.5 - origin.x;
      const dy = by + 0.5 - origin.y;
      const dz = bz + 0.5 - origin.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > rSq) continue;
      if (uncertainFn && uncertainFn(k, { x: bx, y: by, z: bz })) {
        if (stats) stats.uncertainSkipped++;
        continue;
      }
      this._collectCandidate(candidates, heap, rawName, bx, by, bz, distSq);
    }
    this._flushExposedCandidates(candidates, heap, isExposed);
  }

  _scanBlockAtFallback(bot: any, spec: any, sections: any, heap: any, isExposed: any, stats: any = null) {
    const { origin, radius, exposedOnly, names, yMin, yMax, props, wantedStateIds } = spec;
    const uncertainFn = this._isCellUncertain;
    const wanted = new Set(names);
    const rSq = radius * radius;
    const candidates = exposedOnly ? [] : null;
    for (let s = 0; s < sections.length; s++) {
      const sec = sections[s];
      if (heap.isFull() && sec.minDistSq > heap.worstDistSq() + 1e-9) break;
      const baseX = sec.sx * 16;
      const baseY = sec.sy * 16;
      const baseZ = sec.sz * 16;
      let sawLoadedCell = false;
      for (let ly = 0; ly < 16; ly++) {
        const by = baseY + ly;
        if (by < yMin || by > yMax) continue;
        const dy = by + 0.5 - origin.y;
        for (let lz = 0; lz < 16; lz++) {
          const bz = baseZ + lz;
          const dz = bz + 0.5 - origin.z;
          if (dy * dy + dz * dz > rSq + 1e-9) continue;
          for (let lx = 0; lx < 16; lx++) {
            const bx = baseX + lx;
            const dx = bx + 0.5 - origin.x;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq > rSq) continue;
            const b = bot.blockAt(new Vec3(bx, by, bz), false);
            if (!b) continue;
            sawLoadedCell = true;
            if (!wanted.has(b.name) || !this._matchesMockProps(b, props, wantedStateIds)) continue;
            if (uncertainFn && uncertainFn(cellKey(bx, by, bz), { x: bx, y: by, z: bz })) {
              if (stats) stats.uncertainSkipped++;
              continue;
            }
            this._collectCandidate(candidates, heap, b.name, bx, by, bz, distSq);
          }
        }
      }
      if (stats) {
        if (sawLoadedCell) stats.sectionsLoaded++;
        else stats.sectionsUnloaded++;
      }
    }
    this._flushExposedCandidates(candidates, heap, isExposed);
  }

  _assertQueryBounds(origin: any, radius: any) {
    if (
      !origin ||
      !Number.isFinite(origin.x) || Math.abs(origin.x) > MAX_WORLD_COORD ||
      !Number.isFinite(origin.y) || Math.abs(origin.y) > MAX_WORLD_COORD ||
      !Number.isFinite(origin.z) || Math.abs(origin.z) > MAX_WORLD_COORD
    ) {
      throw new ContractError(
        E.BAD_ARGUMENT,
        `WorldQuery origin coordinates must be in [${-MAX_WORLD_COORD}, ${MAX_WORLD_COORD}].`
      );
    }
    if (typeof radius !== 'number' || !Number.isFinite(radius) || radius > MAX_WORLD_COORD) {
      throw new ContractError(
        E.BAD_ARGUMENT,
        `WorldQuery radius must be a finite number <= ${MAX_WORLD_COORD}.`
      );
    }
  }

  _enumerateBoundedSections(spec: any, minY: any, maxY: any) {
    this._assertQueryBounds(spec.origin, spec.radius);
    if (spec.radius < 0) return [];
    const safeMinY = Math.max(-MAX_WORLD_COORD, Number.isFinite(minY) ? Math.floor(minY) : spec.worldMinY);
    const safeMaxY = Math.min(MAX_WORLD_COORD, Number.isFinite(maxY) ? Math.ceil(maxY) : spec.worldMaxY);
    if (safeMaxY < safeMinY) return [];
    return enumerateIntersectingSections(spec.origin, spec.radius, { minY: safeMinY, maxY: safeMaxY, centerOffset: 0.5 });
  }

  _attachCoverage(out: any, stats: any) {
    const sectionsLoaded = stats?.sectionsLoaded ?? 0;
    const sectionsUnloaded = stats?.sectionsUnloaded ?? 0;
    const sectionsTotal = sectionsLoaded + sectionsUnloaded;
    const ratio = sectionsTotal > 0 ? Number((sectionsLoaded / sectionsTotal).toFixed(4)) : 1;
    Object.defineProperty(out, 'coverage', {
      value: {
        sectionsTotal,
        sectionsLoaded,
        sectionsUnloaded,
        uncertainSkipped: stats?.uncertainSkipped ?? 0,
        ratio,
      },
      enumerable: false,
    });
    return out;
  }

  _canEarlyExitClusters(heap: any, spec: any, secCoord: any, tracker: any, remainingSections = Infinity) {
    if (!spec.cluster || !Number.isFinite(spec.limit) || heap.size < spec.limit || secCoord.minDistSq <= 4) {
      return false;
    }
    const safeMaxDist = Math.sqrt(secCoord.minDistSq) - 2;
    if (heap.modCount !== tracker.lastModCount) {
      const replaced = heap.replacements !== tracker.lastReplacements;
      const closerImproved = heap.minDistSq < (tracker.lastBestDistSq ?? Infinity);
      const shouldEval =
        tracker.lastModCount < 0 ||
        (tracker.scansSinceEval ?? 0) >= 4 ||
        remainingSections <= 4 ||
        replaced ||
        closerImproved ||
        safeMaxDist >= tracker.threshold;
      if (!shouldEval) {
        return false;
      }
      const clusters = clusterMatches(heap.items, spec.origin, Infinity, { includeMeta: true });
      if (clusters.length >= spec.limit) {
        let topMaxDist = 0;
        for (let c = 0; c < spec.limit; c++) {
          if (clusters[c]._maxDist > topMaxDist) topMaxDist = clusters[c]._maxDist;
        }
        tracker.threshold = topMaxDist;
      } else {
        tracker.threshold = Infinity;
      }
      tracker.lastModCount = heap.modCount;
      tracker.lastReplacements = heap.replacements;
      tracker.lastBestDistSq = heap.minDistSq;
      tracker.scansSinceEval = 0;
    }
    return safeMaxDist >= tracker.threshold;
  }

  _scanWorldSection(world: any, secCoord: any, spec: any, heap: any, isExposed: any, stats: any, clusterTracker: any, remainingSections = Infinity) {
    if (heap.isFull() && secCoord.minDistSq > heap.worstDistSq() + 1e-9) return 'break';
    if (this._canEarlyExitClusters(heap, spec, secCoord, clusterTracker, remainingSections)) return 'break';
    const column = getLoadedColumn(world, secCoord.sx, secCoord.sz);
    if (!column) {
      stats.sectionsUnloaded++;
      return 'skip';
    }
    stats.sectionsLoaded++;
    const colMinY = column.minY ?? spec.worldMinY;
    const sectionIdx = secCoord.sy - Math.floor(colMinY / 16);
    if (sectionIdx < 0 || sectionIdx >= (column.sections?.length ?? 0)) return 'skip';
    const section = column.sections[sectionIdx];
    if (!this.sectionIndex.mightContain(
      secCoord.sx, secCoord.sy, secCoord.sz, section,
      spec.wantedIds, spec.tables, spec.wantedHasAir, spec.wantedStateIds
    )) {
      return 'skip';
    }
    const entry = this.sectionIndex.getOrBuild(secCoord.sx, secCoord.sy, secCoord.sz, section, spec.tables);
    this._scanSectionCandidates(entry, secCoord.sx, secCoord.sy, secCoord.sz, spec, heap, isExposed, stats);
    clusterTracker.scansSinceEval++;
    return 'scanned';
  }

  _prepareMatches(heap: any, spec: any, rawLimit: any) {
    const matches = heap.toSortedResults();
    const rawTruncated = Number.isFinite(rawLimit) && matches.length >= rawLimit;
    return { matches, rawTruncated };
  }

  _finalizeBlockResults(heap: any, spec: any, rawLimit: any, stats: any) {
    const { matches, rawTruncated } = this._prepareMatches(heap, spec, rawLimit);
    if (!spec.cluster) return this._attachCoverage(matches, stats);
    return this._attachCoverage(clusterMatches(matches, spec.origin, spec.limit, { truncated: rawTruncated }), stats);
  }

  async _finalizeBlockResultsAsync(heap: any, spec: any, rawLimit: any, stats: any, checkCtx: any, yieldBudgetMs: any) {
    const { matches, rawTruncated } = this._prepareMatches(heap, spec, rawLimit);
    if (!spec.cluster) return this._attachCoverage(matches, stats);
    const clustered = await clusterMatchesAsync(matches, spec.origin, spec.limit, {
      truncated: rawTruncated,
      checkCtx,
      yieldBudgetMs,
    });
    return this._attachCoverage(clustered, stats);
  }

  _initWorldScan(bot: any, spec: any, world: any) {
    const rawLimit = spec.cluster ? 8192 : spec.limit;
    const heap = new BoundedMatchHeap(rawLimit);
    const isExposed = spec.exposedOnly
      ? this._makeExposureChecker(bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, spec.exposedOnly)
      : null;
    const clusterTracker = { lastModCount: -1, lastReplacements: 0, lastBestDistSq: Infinity, threshold: Infinity, scansSinceEval: 0 };
    return { rawLimit, heap, isExposed, clusterTracker };
  }

  /**
   * Synchronous section-indexed block query for backwards-compatible callers.
   */
  findBlocksSync(opts: Record<string, any> = {}) {
    this._syncScope();
    const bot = this._getBot();
    const spec = this._resolveQuerySpec(opts, bot);
    const stats = { sectionsLoaded: 0, sectionsUnloaded: 0, uncertainSkipped: 0 };
    if (!spec || spec.wantedIds.size === 0 || spec.limit <= 0 || spec.radius < 0 || spec.yMin > spec.yMax) {
      return this._attachCoverage([], stats);
    }

    const world = bot?.world ?? null;
    const { rawLimit, heap, isExposed, clusterTracker } = this._initWorldScan(bot, spec, world);
    if (!world) {
      if (bot?.cells instanceof Map) {
        this._scanMockCells(bot, spec, heap, isExposed, stats);
        return this._finalizeBlockResults(heap, spec, rawLimit, stats);
      }
      if (typeof bot?.blockAt === 'function') {
        const boundMinY = opts?.yMin !== undefined ? spec.yMin : (bot?.game?.minY ?? Math.floor(spec.origin.y - 0.5 - spec.radius));
        const boundMaxY = opts?.yMax !== undefined
          ? spec.yMax + 1
          : (bot?.game?.height != null ? boundMinY + bot.game.height : Math.ceil(spec.origin.y - 0.5 + spec.radius) + 1);
        const sections = this._enumerateBoundedSections(spec, boundMinY, boundMaxY);
        this._scanBlockAtFallback(bot, spec, sections, heap, isExposed, stats);
        return this._finalizeBlockResults(heap, spec, rawLimit, stats);
      }
      return this._attachCoverage([], stats);
    }

    const sections = this._enumerateBoundedSections(spec, spec.yMin, spec.yMax + 1);
    for (let i = 0; i < sections.length; i++) {
      if (this._scanWorldSection(world, sections[i], spec, heap, isExposed, stats, clusterTracker, sections.length - i) === 'break') break;
    }
    return this._finalizeBlockResults(heap, spec, rawLimit, stats);
  }

  /**
   * Cooperative async section-indexed block query yielding via `setImmediate`
   * on large scans so physics and reflex ticks are not starved.
   */
  async findBlocks(opts: Record<string, any> = {}, ctx: any = null) {
    const checkCtx = () => {
      if (ctx?.signal?.aborted) {
        throw ctx.signal.reason instanceof ContractError
          ? ctx.signal.reason
          : new ContractError(E.INTERRUPTED, 'WorldQuery aborted.');
      }
      ctx?.guard?.();
    };
    checkCtx();
    const startScope = this._syncScope();
    const bot = this._getBot();
    const spec = this._resolveQuerySpec(opts, bot);
    const stats = { sectionsLoaded: 0, sectionsUnloaded: 0, uncertainSkipped: 0 };
    if (!spec || spec.wantedIds.size === 0 || spec.limit <= 0 || spec.radius < 0 || spec.yMin > spec.yMax) {
      return this._attachCoverage([], stats);
    }

    const world = bot?.world ?? null;
    if (!world) {
      return this.findBlocksSync(opts);
    }

    const { rawLimit, heap, isExposed, clusterTracker } = this._initWorldScan(bot, spec, world);
    const sections = this._enumerateBoundedSections(spec, spec.yMin, spec.yMax + 1);
    const yieldBudgetMs = opts?.yieldBudgetMs ?? 4;
    const yieldSections = opts?.yieldSections ?? 24;
    let sliceStart = performance.now();
    let scannedInSlice = 0;

    for (let i = 0; i < sections.length; i++) {
      const outcome = this._scanWorldSection(world, sections[i], spec, heap, isExposed, stats, clusterTracker, sections.length - i);
      if (outcome === 'break') break;
      if (outcome !== 'scanned') continue;
      scannedInSlice++;

      if (i + 1 < sections.length && (scannedInSlice >= yieldSections || performance.now() - sliceStart >= yieldBudgetMs)) {
        await yieldTurn();
        checkCtx();
        const curScope = this._syncScope();
        if (curScope.epoch !== startScope.epoch || curScope.dimension !== startScope.dimension) {
          throw new ContractError(E.EPOCH_STALE, 'World scope changed during WorldQuery.');
        }
        sliceStart = performance.now();
        scannedInSlice = 0;
      }
    }

    return this._finalizeBlockResultsAsync(heap, spec, rawLimit, stats, checkCtx, yieldBudgetMs);
  }
}
