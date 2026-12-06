import minecraftData from 'minecraft-data';
import {
  AIR_BLOCKS,
  FLUID_VOLUME_BLOCKS,
  LAVA_BLOCKS,
  TARGET_MC_VERSION,
  WATER_VOLUME_BLOCKS,
} from '../../contracts/index.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT, columnKey, sectionCoord, sectionKey } from './sphere-aabb.js';
import type {
  BlockDefLike,
  BlockProperties,
  ChunkColumnLike,
  ChunkSectionLike,
  CollisionShapesLike,
  ColumnLookupHint,
  DirtyRangeResult,
  DirtyRing,
  McDataLike,
  RegistryTables,
  SectionBatchRecord,
  SectionIndexEntry,
  SectionIndexOptions,
  ShapeBox,
  Vec3Like,
  WorldLike,
} from './types.js';

const SECTION_VOLUME = 4096;
const DIRTY_RING_CAPACITY = 64;
const SUBCHUNK_CHUNK_OFFSET = 2097152;
const SUBCHUNK_CHUNK_SPAN = 4194304;
const SUBCHUNK_SECY_OFFSET = 256;
const SUBCHUNK_SECY_SPAN = 512;

function subchunkRevKey(cx: number, secY: number, cz: number): number | string {
  const ux = cx + SUBCHUNK_CHUNK_OFFSET;
  const uz = cz + SUBCHUNK_CHUNK_OFFSET;
  const uy = secY + SUBCHUNK_SECY_OFFSET;
  if (
    ux >= 0 && ux < SUBCHUNK_CHUNK_SPAN &&
    uz >= 0 && uz < SUBCHUNK_CHUNK_SPAN &&
    uy >= 0 && uy < SUBCHUNK_SECY_SPAN
  ) {
    return (uy * SUBCHUNK_CHUNK_SPAN + ux) * SUBCHUNK_CHUNK_SPAN + uz;
  }
  return `${cx},${secY},${cz}`;
}
export { WATER_VOLUME_BLOCKS, LAVA_BLOCKS, FLUID_VOLUME_BLOCKS };
export const CARDINAL_FACES: ReadonlyArray<readonly [number, number]> = Object.freeze([
  [0, 1],   // 0: +X
  [0, -1],  // 1: -X
  [1, 1],   // 2: +Y
  [1, -1],  // 3: -Y
  [2, 1],   // 4: +Z
  [2, -1],  // 5: -Z
]);
export const VOXEL_FLAG_WATER_VOLUME = 1;
export const VOXEL_FLAG_WATERLOGGED = 2;
export const VOXEL_FLAG_LAVA = 4;
export const VOXEL_FLAG_AIR = 8;
export const VOXEL_FLAG_FULL_COLLISION = 16;

let defaultCollisionShapes: CollisionShapesLike | null = null;
function getDefaultCollisionShapes(): CollisionShapesLike | null {
  if (!defaultCollisionShapes) {
    defaultCollisionShapes = (minecraftData(TARGET_MC_VERSION)?.blockCollisionShapes as CollisionShapesLike | undefined) ?? null;
  }
  return defaultCollisionShapes;
}

function isFullCubeShape(shapes: readonly ShapeBox[] | null | undefined): boolean {
  if (!Array.isArray(shapes) || shapes.length !== 1) return false;
  const s = shapes[0];
  return (
    Array.isArray(s) &&
    s.length === 6 &&
    s[0] === 0 &&
    s[1] === 0 &&
    s[2] === 0 &&
    s[3] === 1 &&
    s[4] === 1 &&
    s[5] === 1
  );
}

/**
 * Returns true iff the union of collision AABBs in `shapes` completely covers
 * the unit face square on `axis` (0=x, 1=y, 2=z) at plane `sign > 0 ? 1 : 0`.
 */
export function faceCoversUnitSquare(shapes: readonly ShapeBox[] | null | undefined, axis: number, sign: number): boolean {
  if (!Array.isArray(shapes) || !shapes.length) return false;
  const plane = sign > 0 ? 1 : 0;
  const faceIdx = axis + (sign > 0 ? 3 : 0);
  const [a1, a2] = [0, 1, 2].filter((j) => j !== axis);
  const rects: Array<[number, number, number, number]> = [];
  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i];
    if (Math.abs(s[faceIdx] - plane) > 1e-6) continue;
    const u0 = Math.max(0, Math.min(1, s[a1]));
    const u1 = Math.max(0, Math.min(1, s[a1 + 3]));
    const v0 = Math.max(0, Math.min(1, s[a2]));
    const v1 = Math.max(0, Math.min(1, s[a2 + 3]));
    if (u1 - u0 > 1e-6 && v1 - v0 > 1e-6) rects.push([u0, v0, u1, v1]);
  }
  if (!rects.length) return false;
  if (rects.some(([u0, v0, u1, v1]) => u0 <= 1e-6 && v0 <= 1e-6 && u1 >= 1 - 1e-6 && v1 >= 1 - 1e-6)) return true;
  const uMarks = [...new Set([0, 1, ...rects.flatMap(([u0, , u1]) => [u0, u1])])].sort((a, b) => a - b);
  for (let i = 0; i < uMarks.length - 1; i++) {
    const uA = uMarks[i];
    const uB = uMarks[i + 1];
    if (uB - uA <= 1e-6) continue;
    const uMid = (uA + uB) / 2;
    const spans = rects
      .filter(([u0, , u1]) => u0 <= uMid + 1e-6 && u1 >= uMid - 1e-6)
      .map(([, v0, , v1]): [number, number] => [v0, v1])
      .sort((a, b) => a[0] - b[0]);
    let covered = 0;
    for (let j = 0; j < spans.length; j++) {
      const [v0, v1] = spans[j];
      if (v0 > covered + 1e-6) return false;
      if (v1 > covered) covered = v1;
    }
    if (covered < 1 - 1e-6) return false;
  }
  return true;
}

/**
 * Computes a 6-bit mask over CARDINAL_FACES (+X,-X,+Y,-Y,+Z,-Z) indicating
 * which faces of a voxel are fully occluded by solid collision boxes.
 */
export function computeSolidFaceMask(shapes: readonly ShapeBox[] | null | undefined): number {
  if (!Array.isArray(shapes) || !shapes.length) return 0;
  if (isFullCubeShape(shapes)) return 0x3f;
  let mask = 0;
  for (let f = 0; f < 6; f++) {
    const [axis, sign] = CARDINAL_FACES[f];
    if (faceCoversUnitSquare(shapes, axis, sign)) mask |= (1 << f);
  }
  return mask;
}

const registryTableCache = new WeakMap<object, RegistryTables>();

/**
 * Decodes block state properties from a minecraft-data block definition and stateId.
 */
export function decodeBlockProperties(
  def: BlockDefLike | { name?: string; minStateId?: number; states?: readonly unknown[] } | null | undefined,
  stateId: number,
): BlockProperties {
  const properties: BlockProperties = {};
  if (!def || typeof def.minStateId !== 'number' || !Number.isInteger(def.minStateId) || !Array.isArray(def.states)) {
    return properties;
  }
  const states: readonly unknown[] = def.states;
  let n = stateId - def.minStateId;
  for (let i = states.length - 1; i >= 0; i--) {
    const rawState = states[i];
    if (!rawState || typeof rawState !== 'object') continue;
    const st = rawState as { name?: unknown; type?: unknown; num_values?: unknown; values?: readonly unknown[] };
    if (typeof st.name !== 'string' || typeof st.num_values !== 'number' || st.num_values <= 0) continue;
    const digit = n % st.num_values;
    const rawVal = st.values?.[digit];
    properties[st.name] = st.type === 'bool'
      ? digit === 0
      : st.type === 'int'
        ? Number(rawVal ?? digit)
        : (typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean' ? rawVal : digit);
    n = Math.floor(n / st.num_values);
  }
  return properties;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function',
  );
}

function asChunkColumn(value: unknown): ChunkColumnLike | null {
  if (!value || typeof value !== 'object' || isThenable(value)) return null;
  return value as ChunkColumnLike;
}

/**
 * Resolves a loaded chunk column without triggering async chunk generation.
 */
export function getLoadedColumn(world: WorldLike | null | undefined, cx: number, cz: number): ChunkColumnLike | null {
  if (!world) return null;
  if (typeof world.getLoadedColumn === 'function') return asChunkColumn(world.getLoadedColumn(cx, cz));
  if (world.async && typeof world.async.getLoadedColumn === 'function') return asChunkColumn(world.async.getLoadedColumn(cx, cz));
  if (typeof world.getColumn === 'function') {
    return asChunkColumn(world.getColumn(cx, cz));
  }
  if (world.columns instanceof Map) return asChunkColumn(world.columns.get(`${cx},${cz}`));
  if (world.columns) return asChunkColumn((world.columns as Readonly<Record<string, unknown>>)[`${cx},${cz}`]);
  return null;
}

/**
 * Reads a block stateId directly from a chunk section without Vec3/Block allocations.
 */
export function readSectionStateId(
  section: ChunkSectionLike | null | undefined,
  lx: number,
  ly: number,
  lz: number,
): number | null {
  if (!section) return null;
  if (section.data && !section.data.palette && Object.hasOwn(section.data, 'value')) {
    return section.data.value ?? null;
  }
  const idx = ((ly & 15) << 8) | ((lz & 15) << 4) | (lx & 15);
  if (typeof section.data?.get === 'function') {
    return section.data.get(idx);
  }
  if (typeof section.get === 'function') {
    return section.get({ x: lx & 15, y: ly & 15, z: lz & 15 });
  }
  return null;
}

/**
 * Reads a block stateId directly from a loaded column, honoring world vertical bounds
 * and an optional single-entry `{ cx, cz, col }` hint to avoid repeated column lookups.
 */
export function readColumnStateId(
  world: WorldLike | null | undefined,
  x: number,
  y: number,
  z: number,
  fallbackMinY = DEFAULT_MIN_Y,
  fallbackHeight = DEFAULT_WORLD_HEIGHT,
  colHint: ColumnLookupHint | null = null,
): number | null {
  const fx = Math.floor(x);
  const fy = Math.floor(y);
  const fz = Math.floor(z);
  const cx = sectionCoord(fx);
  const cz = sectionCoord(fz);
  let col: ChunkColumnLike | null;
  if (colHint && colHint.cx === cx && colHint.cz === cz) {
    col = asChunkColumn(colHint.col);
  } else {
    col = getLoadedColumn(world, cx, cz);
    if (colHint) {
      colHint.cx = cx;
      colHint.cz = cz;
      colHint.col = col;
    }
  }
  if (!col) return null;
  const minY = col.minY ?? fallbackMinY;
  const height = col.worldHeight ?? fallbackHeight;
  if (fy < minY || fy >= minY + height) return null;
  if (Array.isArray(col.sections)) {
    const secIdx = sectionCoord(fy) - Math.floor(minY / 16);
    const sec = col.sections[secIdx];
    if (!sec) return 0;
    const sid = readSectionStateId(sec, fx & 15, fy & 15, fz & 15);
    if (sid != null) return sid;
  }
  if (typeof col.getBlockStateId === 'function') {
    return col.getBlockStateId({ x: fx & 15, y: fy, z: fz & 15 });
  }
  return null;
}

/**
 * Builds fast flat typed-array lookup tables for stateId -> blockId, MC 1.20.1 face occlusion, and lazy cached properties.
 */
export function getRegistryTables(
  blocksByStateId: Readonly<Record<number, BlockDefLike | undefined>> | null | undefined,
  blocksByName: Readonly<Record<string, BlockDefLike | undefined>> | null | undefined,
  fallbackMcData: McDataLike | null = null,
): RegistryTables {
  const cacheKey = blocksByStateId ?? fallbackMcData;
  if (cacheKey && typeof cacheKey === 'object') {
    const hit = registryTableCache.get(cacheKey);
    if (hit) return hit;
  }
  const sourceStates: Readonly<Record<number, BlockDefLike | undefined>> =
    blocksByStateId ?? fallbackMcData?.blocksByStateId ?? {};
  const fallbackStates: Readonly<Record<number, BlockDefLike | undefined>> =
    fallbackMcData?.blocksByStateId ?? {};
  const sourceNames: Readonly<Record<string, BlockDefLike | undefined>> =
    blocksByName ?? fallbackMcData?.blocksByName ?? {};
  const collisionShapes = fallbackMcData?.blockCollisionShapes ?? getDefaultCollisionShapes();

  let maxSid = 0;
  for (const key of Object.keys(sourceStates)) {
    const sid = Number(key);
    if (Number.isInteger(sid) && sid > maxSid) maxSid = sid;
  }
  for (const key of Object.keys(fallbackStates)) {
    const sid = Number(key);
    if (Number.isInteger(sid) && sid > maxSid) maxSid = sid;
  }

  const stateIdToBlockId = new Int32Array(maxSid + 1);
  stateIdToBlockId.fill(-1);
  const opaqueByStateId = new Uint8Array(maxSid + 1);
  const occludesFaceByStateId = new Uint8Array(maxSid + 1);
  const solidFaceMaskByStateId = new Uint8Array(maxSid + 1);
  const voxelFlagsByStateId = new Uint8Array(maxSid + 1);
  const blockIdToName: Array<string | undefined> = [];

  for (const key of Object.keys(sourceStates)) {
    const sid = Number(key);
    if (!Number.isInteger(sid) || sid < 0) continue;
    const def = sourceStates[sid];
    if (!def) continue;
    const bid = def.id;
    if (typeof bid === 'number' && Number.isInteger(bid) && bid >= 0) {
      stateIdToBlockId[sid] = bid;
      if (blockIdToName[bid] === undefined && def.name) {
        blockIdToName[bid] = def.name;
      }
    }
    const name = def.name;
    const baseDef = sourceNames[name] ?? fallbackMcData?.blocksByName?.[name] ?? fallbackStates[sid] ?? def;
    const bb = def.boundingBox ?? fallbackStates[sid]?.boundingBox ?? baseDef?.boundingBox;
    opaqueByStateId[sid] = bb === 'block' ? 1 : 0;

    const isLava = LAVA_BLOCKS.has(name);
    const isWaterVol = WATER_VOLUME_BLOCKS.has(name);
    const isAir = AIR_BLOCKS.has(name);
    const fullDef = def.states ? def : (baseDef?.states ? baseDef : null);
    const hasWaterloggedState = Boolean(fullDef?.states?.some((s) => s.name === 'waterlogged'));
    const isWaterlogged = hasWaterloggedState && decodeBlockProperties(fullDef, sid).waterlogged === true;

    const shapeMap = collisionShapes?.blocks;
    const shapeEntry = shapeMap && name ? shapeMap[name] : undefined;
    let shapes: readonly ShapeBox[] | null = null;
    if (!isWaterVol && !isLava && shapeEntry !== undefined) {
      const minSid = def.minStateId ?? baseDef?.minStateId;
      const shapeId = Array.isArray(shapeEntry)
        ? shapeEntry[typeof minSid === 'number' && Number.isInteger(minSid) ? sid - minSid : 0]
        : shapeEntry;
      shapes = shapeId !== undefined ? (collisionShapes?.shapes?.[shapeId] ?? null) : null;
    }

    let solidMask = 0;
    if (!isWaterVol && !isLava) {
      if (shapes) solidMask = computeSolidFaceMask(shapes);
      else if (bb === 'block') solidMask = 0x3f;
    }
    solidFaceMaskByStateId[sid] = solidMask;

    let vFlags = 0;
    if (isWaterVol) vFlags |= VOXEL_FLAG_WATER_VOLUME;
    if (isWaterlogged) vFlags |= VOXEL_FLAG_WATERLOGGED;
    if (isLava) vFlags |= VOXEL_FLAG_LAVA;
    if (isAir) vFlags |= VOXEL_FLAG_AIR;
    if (solidMask === 0x3f) vFlags |= VOXEL_FLAG_FULL_COLLISION;
    voxelFlagsByStateId[sid] = vFlags;

    let occludes = 0;
    if (isWaterVol || isLava) {
      occludes = 1;
    } else if (isWaterlogged) {
      occludes = 1;
    } else {
      const transparent = def.transparent ?? baseDef?.transparent ?? fallbackStates[sid]?.transparent;
      if (transparent !== true) {
        if (shapes) {
          if (solidMask === 0x3f) occludes = 1;
        } else if (bb === 'block') {
          occludes = 1;
        }
      }
    }
    occludesFaceByStateId[sid] = occludes;
  }

  for (const [name, def] of Object.entries(sourceNames)) {
    if (def && typeof def.id === 'number' && Number.isInteger(def.id) && def.id >= 0 && blockIdToName[def.id] === undefined) {
      blockIdToName[def.id] = name;
    }
  }

  const propsByStateId = new Map<number, Readonly<BlockProperties>>();
  const getProps = (stateId: number): Readonly<BlockProperties> => {
    const cached = propsByStateId.get(stateId);
    if (cached) return cached;
    const def = sourceStates[stateId] ?? fallbackStates[stateId];
    const fullDef = def?.states
      ? def
      : (def?.name ? (sourceNames[def.name] ?? fallbackMcData?.blocksByName?.[def.name] ?? def) : null);
    const decoded = Object.freeze(decodeBlockProperties(fullDef, stateId));
    propsByStateId.set(stateId, decoded);
    return decoded;
  };

  const tables: RegistryTables = {
    maxStateId: maxSid,
    stateIdToBlockId,
    opaqueByStateId,
    occludesFaceByStateId,
    solidFaceMaskByStateId,
    voxelFlagsByStateId,
    collisionShapes,
    blockIdToName,
    blocksByStateId: sourceStates,
    blocksByName: sourceNames,
    airBlockId: sourceNames.air?.id ?? 0,
    getProps,
  };
  if (cacheKey && typeof cacheKey === 'object') {
    registryTableCache.set(cacheKey, tables);
  }
  return tables;
}

function isSingleValueContainer(section: ChunkSectionLike | null | undefined): section is ChunkSectionLike & { data: { value: number } } {
  return Boolean(section?.data && !section.data.palette && Object.hasOwn(section.data, 'value'));
}

function allocStateIdArray(maxStateId: number): Int32Array | Uint16Array {
  return maxStateId >= 65535 ? new Int32Array(SECTION_VOLUME) : new Uint16Array(SECTION_VOLUME);
}

function buildSectionIndexEntry(section: ChunkSectionLike, tables: RegistryTables): SectionIndexEntry {
  if (isSingleValueContainer(section)) {
    const stateId = section.data.value;
    const blockId = stateId >= 0 && stateId < tables.stateIdToBlockId.length
      ? tables.stateIdToBlockId[stateId]
      : -1;
    return { kind: 'single', stateId, blockId };
  }

  const byBlockId = new Map<number, Uint16Array | number[]>();
  const stateIds = allocStateIdArray(tables.maxStateId);
  const pal = section.palette ?? section.data?.palette;
  const bitArr = section.data?.data;

  // Fast path for IndirectPaletteContainer backed by BitArrayNoSpan.
  if (Array.isArray(pal) && bitArr && typeof bitArr.get === 'function') {
    const buckets: number[][] = new Array(pal.length);
    for (let p = 0; p < pal.length; p++) buckets[p] = [];
    for (let i = 0; i < SECTION_VOLUME; i++) {
      const pIdx = bitArr.get(i);
      if (pIdx < buckets.length) {
        buckets[pIdx].push(i);
        stateIds[i] = pal[pIdx];
      }
    }
    const grouped = new Map<number, number[][]>();
    for (let p = 0; p < pal.length; p++) {
      const list = buckets[p];
      if (!list.length) continue;
      const stateId = pal[p];
      const bid = stateId >= 0 && stateId < tables.stateIdToBlockId.length
        ? tables.stateIdToBlockId[stateId]
        : -1;
      if (bid < 0) continue;
      let parts = grouped.get(bid);
      if (!parts) {
        parts = [];
        grouped.set(bid, parts);
      }
      parts.push(list);
    }
    for (const [bid, parts] of grouped) {
      if (parts.length === 1) {
        byBlockId.set(bid, Uint16Array.from(parts[0]));
      } else {
        let total = 0;
        for (const arr of parts) total += arr.length;
        const merged = new Uint16Array(total);
        let offset = 0;
        for (const arr of parts) {
          merged.set(arr, offset);
          offset += arr.length;
        }
        merged.sort();
        byBlockId.set(bid, merged);
      }
    }
    return { kind: 'indexed', byBlockId, stateIds, posInBucket: null };
  }

  // Fallback for DirectPaletteContainer or custom section objects.
  const rawBuckets = new Map<number, number[]>();
  const dataGetFn = typeof section.data?.get === 'function' ? section.data.get.bind(section.data) : null;
  if (dataGetFn) {
    for (let i = 0; i < SECTION_VOLUME; i++) {
      const stateId = dataGetFn(i);
      stateIds[i] = stateId;
      const bid = stateId >= 0 && stateId < tables.stateIdToBlockId.length
        ? tables.stateIdToBlockId[stateId]
        : -1;
      if (bid < 0) continue;
      let list = rawBuckets.get(bid);
      if (!list) {
        list = [];
        rawBuckets.set(bid, list);
      }
      list.push(i);
    }
  } else if (typeof section.get === 'function') {
    const pos = { x: 0, y: 0, z: 0 };
    for (let ly = 0; ly < 16; ly++) {
      pos.y = ly;
      for (let lz = 0; lz < 16; lz++) {
        pos.z = lz;
        for (let lx = 0; lx < 16; lx++) {
          pos.x = lx;
          const stateId = section.get(pos);
          const idx = (ly << 8) | (lz << 4) | lx;
          stateIds[idx] = stateId;
          const bid = stateId >= 0 && stateId < tables.stateIdToBlockId.length
            ? tables.stateIdToBlockId[stateId]
            : -1;
          if (bid < 0) continue;
          let list = rawBuckets.get(bid);
          if (!list) {
            list = [];
            rawBuckets.set(bid, list);
          }
          list.push(idx);
        }
      }
    }
  }

  for (const [bid, list] of rawBuckets) {
    byBlockId.set(bid, Uint16Array.from(list));
  }
  return { kind: 'indexed', byBlockId, stateIds, posInBucket: null };
}

function ensureMutableBuckets(entry: SectionIndexEntry): void {
  if (entry.posInBucket || !entry.byBlockId) return;
  const posInBucket = new Int16Array(SECTION_VOLUME);
  posInBucket.fill(-1);
  for (const [bid, coords] of entry.byBlockId) {
    const arr = Array.isArray(coords) ? coords : Array.from(coords);
    if (arr !== coords) entry.byBlockId.set(bid, arr);
    for (let i = 0; i < arr.length; i++) {
      posInBucket[arr[i]] = i;
    }
  }
  entry.posInBucket = posInBucket;
}

/**
 * Lazy per-section block-ID coordinate index with palette skipping, LRU bound,
 * O(1) incremental block patching, and per-column revision tracking.
 */
export class SectionIndex {
  declare maxSections: number;
  declare maxColRevs: number;
  declare maxSubchunkRevs: number;
  declare cache: Map<string, SectionIndexEntry>;
  declare columnSections: Map<string, Set<string>>;
  declare colRevs: Map<string, number>;
  declare retiredColRevs: Map<string, number>;
  declare colDirtyRings: Map<string, DirtyRing>;
  declare subchunkRevs: Map<number | string, number>;
  declare subchunkColKeyByKey: Map<number | string, string>;
  declare columnSubchunkKeys: Map<string, Set<number | string>>;
  declare rev: number;
  declare colRevSeq: number;
  declare subchunkRevSeq: number;
  declare clearEpoch: number;
  declare localRevBase: number;
  declare evictedFloor: number;

  constructor({
    maxSections = 2048,
    maxColRevs = Math.max(2048, maxSections),
    maxSubchunkRevs = Math.max(4096, maxSections * 2),
  }: SectionIndexOptions = {}) {
    this.maxSections = maxSections;
    this.maxColRevs = maxColRevs;
    this.maxSubchunkRevs = maxSubchunkRevs;
    this.cache = new Map();
    this.columnSections = new Map();
    this.colRevs = new Map();
    this.retiredColRevs = new Map();
    this.colDirtyRings = new Map();
    this.subchunkRevs = new Map();
    this.subchunkColKeyByKey = new Map();
    this.columnSubchunkKeys = new Map();
    this.rev = 0;
    this.colRevSeq = 0;
    this.subchunkRevSeq = 0;
    this.clearEpoch = 0;
    this.localRevBase = 0;
    this.evictedFloor = 0;
  }

  getSubchunkRev(cx: number, secY: number, cz: number): number {
    return this.subchunkRevs.get(subchunkRevKey(cx, secY, cz)) ?? 0;
  }

  _setSubchunkRev(cx: number, secY: number, cz: number, sk: number | string, rev: number): number {
    if (this.subchunkRevs.has(sk)) {
      this.subchunkRevs.delete(sk);
    } else if (this.maxSubchunkRevs > 0 && this.subchunkRevs.size >= this.maxSubchunkRevs) {
      const oldestKey = this.subchunkRevs.keys().next().value;
      if (oldestKey !== undefined) {
        this.subchunkRevs.delete(oldestKey);
        const oldCk = this.subchunkColKeyByKey.get(oldestKey);
        if (oldCk !== undefined) {
          this.subchunkColKeyByKey.delete(oldestKey);
          const oldSet = this.columnSubchunkKeys.get(oldCk);
          if (oldSet) {
            oldSet.delete(oldestKey);
            if (oldSet.size === 0) this.columnSubchunkKeys.delete(oldCk);
          }
        }
      }
    }
    if (this.maxSubchunkRevs > 0) {
      this.subchunkRevs.set(sk, rev);
      const ck = columnKey(cx, cz);
      this.subchunkColKeyByKey.set(sk, ck);
      let set = this.columnSubchunkKeys.get(ck);
      if (!set) {
        set = new Set();
        this.columnSubchunkKeys.set(ck, set);
      }
      set.add(sk);
    }
    return rev;
  }

  ensureSubchunkRev(cx: number, secY: number, cz: number): number {
    const sk = subchunkRevKey(cx, secY, cz);
    const rev = this.subchunkRevs.get(sk);
    if (rev !== undefined) {
      this.subchunkRevs.delete(sk);
      this.subchunkRevs.set(sk, rev);
      return rev;
    }
    return this._setSubchunkRev(cx, secY, cz, sk, ++this.subchunkRevSeq);
  }

  _bumpSubchunkRev(cx: number, secY: number, cz: number): number {
    return this._setSubchunkRev(cx, secY, cz, subchunkRevKey(cx, secY, cz), ++this.subchunkRevSeq);
  }

  _invalidateColumnSubchunkRevs(ck: string): void {
    const set = this.columnSubchunkKeys.get(ck);
    if (!set) return;
    for (const sk of set) {
      this.subchunkRevs.delete(sk);
      this.subchunkColKeyByKey.delete(sk);
    }
    this.columnSubchunkKeys.delete(ck);
  }

  getColumnRev(cx: number, cz: number): number {
    const ck = columnKey(cx, cz);
    const rev = this.colRevs.get(ck);
    if (rev === undefined) return 0;
    this.colRevs.delete(ck);
    this.colRevs.set(ck, rev);
    return rev;
  }

  _upsertRevMap(
    map: Map<string, number>,
    ck: string,
    rev: number,
    onEvict: ((oldestKey: string) => void) | null = null,
  ): number {
    if (map.has(ck)) {
      map.delete(ck);
    } else if (this.maxColRevs > 0 && map.size >= this.maxColRevs) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestRev = map.get(oldestKey) ?? 0;
        if (oldestRev > this.evictedFloor) this.evictedFloor = oldestRev;
        map.delete(oldestKey);
        onEvict?.(oldestKey);
      }
    }
    if (this.maxColRevs > 0) {
      map.set(ck, rev);
    } else if (rev > this.evictedFloor) {
      this.evictedFloor = rev;
    }
    return rev;
  }

  _setColumnRev(ck: string, rev: number): number {
    this.retiredColRevs.delete(ck);
    return this._upsertRevMap(this.colRevs, ck, rev, (oldestKey: string) => {
      this.colDirtyRings.delete(oldestKey);
    });
  }

  /**
   * Computes a monotonic revision over the (2*chunkRadius+1)x(2*chunkRadius+1) chunk neighborhood centered on `pos`.
   */
  getLocalRev(pos: Vec3Like | null | undefined, chunkRadius = 1): number {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) {
      return this.rev;
    }
    const cx0 = sectionCoord(pos.x);
    const cz0 = sectionCoord(pos.z);
    const r = Number.isFinite(chunkRadius) ? Math.max(0, Math.min(32, Math.floor(chunkRadius))) : 1;
    let maxRev = this.evictedFloor;
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        const ck = columnKey(cx0 + dx, cz0 + dz);
        const rev = this.colRevs.get(ck) ?? this.retiredColRevs.get(ck) ?? 0;
        if (rev > maxRev) maxRev = rev;
      }
    }
    return this.localRevBase + maxRev;
  }

  ensureColumnRev(cx: number, cz: number): number {
    const ck = columnKey(cx, cz);
    const rev = this.colRevs.get(ck);
    if (rev !== undefined) {
      this.colRevs.delete(ck);
      this.colRevs.set(ck, rev);
      return rev;
    }
    return this._setColumnRev(ck, ++this.colRevSeq);
  }

  _bumpColumnRev(cx: number, cz: number): number {
    return this._setColumnRev(columnKey(cx, cz), ++this.colRevSeq);
  }

  _getOrCreateDirtyRing(ck: string): DirtyRing {
    let ring = this.colDirtyRings.get(ck);
    if (!ring) {
      ring = { baseRev: 0, entries: [] };
      this.colDirtyRings.set(ck, ring);
    }
    return ring;
  }

  _pushDirtyEntry(ring: DirtyRing, rev: number, idx: number): void {
    if (ring.entries.length >= DIRTY_RING_CAPACITY) {
      const evicted = ring.entries.shift();
      if (evicted && evicted.rev > ring.baseRev) {
        ring.baseRev = evicted.rev;
      }
    }
    ring.entries.push({ rev, idx });
  }

  _recordDirtyCell(cx: number, cz: number, rev: number, lx: number, lz: number): void {
    if (this.maxColRevs <= 0) return;
    const ring = this._getOrCreateDirtyRing(columnKey(cx, cz));
    this._pushDirtyEntry(ring, rev, ((lz & 15) << 4) | (lx & 15));
  }

  _recordDirtyBatch(cx: number, cz: number, rev: number, colIndices: Iterable<number>): void {
    if (this.maxColRevs <= 0) return;
    const ring = this._getOrCreateDirtyRing(columnKey(cx, cz));
    for (const idx of colIndices) {
      this._pushDirtyEntry(ring, rev, idx);
    }
  }

  _resetDirtyRing(cx: number, cz: number, rev: number): void {
    if (this.maxColRevs <= 0) return;
    const ck = columnKey(cx, cz);
    let ring = this.colDirtyRings.get(ck);
    if (!ring) {
      ring = { baseRev: rev, entries: [] };
      this.colDirtyRings.set(ck, ring);
    } else {
      ring.entries.length = 0;
      if (rev > ring.baseRev) ring.baseRev = rev;
    }
  }

  /**
   * Returns column cell mutations `{ rev, idx }` (`idx = (lz << 4) | lx`) strictly newer than `sinceRev`,
   * or `{ ok: false }` when the column was retired, invalidated, or overflowed the 64-entry ring.
   */
  getColumnDirtySince(cx: number, cz: number, sinceRev: number): DirtyRangeResult {
    const ck = columnKey(cx, cz);
    const curRev = this.colRevs.get(ck);
    if (curRev === undefined || !Number.isInteger(sinceRev) || sinceRev <= 0 || sinceRev > curRev) {
      return { ok: false };
    }
    const ring = this.colDirtyRings.get(ck);
    if (!ring) {
      return sinceRev === curRev ? { ok: true, entries: [] } : { ok: false };
    }
    if (sinceRev < ring.baseRev) {
      return { ok: false };
    }
    if (sinceRev === curRev) {
      return { ok: true, entries: [] };
    }
    const entries: Array<{ rev: number; idx: number }> = [];
    for (let i = 0; i < ring.entries.length; i++) {
      const e = ring.entries[i];
      if (e.rev > sinceRev) {
        entries.push({ rev: e.rev, idx: e.idx });
      }
    }
    return { ok: true, entries };
  }

  /**
   * Returns false when palette/empty metadata proves none of `wantedIds` / `wantedStateIds` exist in `section`.
   */
  mightContain(
    sx: number,
    sy: number,
    sz: number,
    section: ChunkSectionLike | null | undefined,
    wantedIds: ReadonlySet<number>,
    tables: RegistryTables,
    wantedHasAir = false,
    wantedStateIds: ReadonlySet<number> | null = null,
  ): boolean {
    if (!section) return false;
    const cached = this.cache.get(sectionKey(sx, sy, sz));
    if (cached && cached.sectionRef === section) {
      if (cached.kind === 'single') {
        return wantedStateIds
          ? cached.stateId !== undefined && wantedStateIds.has(cached.stateId)
          : cached.blockId !== undefined && wantedIds.has(cached.blockId);
      }
      if (!cached.byBlockId) return false;
      for (const id of wantedIds) {
        if (cached.byBlockId.has(id)) return true;
      }
      return false;
    }

    if (section.solidBlockCount === 0 && !wantedHasAir) {
      return false;
    }

    if (isSingleValueContainer(section)) {
      const sid = section.data.value;
      if (wantedStateIds) return wantedStateIds.has(sid);
      const bid = sid >= 0 && sid < tables.stateIdToBlockId.length ? tables.stateIdToBlockId[sid] : -1;
      return wantedIds.has(bid);
    }

    const pal = section.palette ?? section.data?.palette;
    if (Array.isArray(pal)) {
      if (wantedStateIds) {
        for (let i = 0; i < pal.length; i++) {
          if (wantedStateIds.has(pal[i])) return true;
        }
        return false;
      }
      for (let i = 0; i < pal.length; i++) {
        const sid = pal[i];
        const bid = sid >= 0 && sid < tables.stateIdToBlockId.length ? tables.stateIdToBlockId[sid] : -1;
        if (wantedIds.has(bid)) return true;
      }
      return false;
    }

    return true;
  }

  getOrBuild(
    sx: number,
    sy: number,
    sz: number,
    section: ChunkSectionLike,
    tables: RegistryTables,
  ): SectionIndexEntry {
    const sk = sectionKey(sx, sy, sz);
    const existing = this.cache.get(sk);
    if (existing && existing.sectionRef === section) {
      // Maintain LRU order.
      this.cache.delete(sk);
      this.cache.set(sk, existing);
      return existing;
    }

    const entry = buildSectionIndexEntry(section, tables);
    entry.sectionRef = section;
    entry.tables = tables;
    const ck = columnKey(sx, sz);
    entry.colKey = ck;

    if (existing) {
      this.cache.delete(sk);
    } else if (this.cache.size >= this.maxSections) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.cache.get(oldestKey);
        this.cache.delete(oldestKey);
        if (oldest?.colKey) {
          const set = this.columnSections.get(oldest.colKey);
          if (set) {
            set.delete(oldestKey);
            if (set.size === 0) this.columnSections.delete(oldest.colKey);
          }
        }
      }
    }

    this.cache.set(sk, entry);
    let colSet = this.columnSections.get(ck);
    if (!colSet) {
      colSet = new Set();
      this.columnSections.set(ck, colSet);
    }
    colSet.add(sk);
    return entry;
  }

  _convertSingleToIndexed(entry: SectionIndexEntry, tbl: RegistryTables): void {
    const oldStateId = entry.stateId ?? 0;
    const oldBid = entry.blockId ?? -1;
    const stateIds = allocStateIdArray(tbl.maxStateId);
    stateIds.fill(oldStateId);
    const byBlockId = new Map<number, Uint16Array | number[]>();
    const posInBucket = new Int16Array(SECTION_VOLUME);
    posInBucket.fill(-1);
    if (oldBid >= 0) {
      const arr = new Array<number>(SECTION_VOLUME);
      for (let i = 0; i < SECTION_VOLUME; i++) {
        arr[i] = i;
        posInBucket[i] = i;
      }
      byBlockId.set(oldBid, arr);
    }
    entry.kind = 'indexed';
    entry.stateIds = stateIds;
    entry.byBlockId = byBlockId;
    entry.posInBucket = posInBucket;
    delete entry.stateId;
    delete entry.blockId;
  }

  _updateEntryBuckets(entry: SectionIndexEntry, packed: number, oldBid: number, newBid: number): void {
    ensureMutableBuckets(entry);
    const byBlockId = entry.byBlockId;
    const posInBucket = entry.posInBucket;
    if (!byBlockId || !posInBucket) return;
    if (oldBid >= 0) {
      const oldCoords = byBlockId.get(oldBid);
      if (Array.isArray(oldCoords)) {
        const idx = posInBucket[packed];
        if (idx >= 0 && idx < oldCoords.length && oldCoords[idx] === packed) {
          const lastIdx = oldCoords.length - 1;
          if (idx !== lastIdx) {
            const lastPacked = oldCoords[lastIdx];
            oldCoords[idx] = lastPacked;
            posInBucket[lastPacked] = idx;
          }
          oldCoords.pop();
          posInBucket[packed] = -1;
          if (oldCoords.length === 0) byBlockId.delete(oldBid);
        }
      }
    }
    if (newBid >= 0) {
      let newCoords = byBlockId.get(newBid);
      if (!Array.isArray(newCoords)) {
        newCoords = newCoords ? Array.from(newCoords) : [];
        byBlockId.set(newBid, newCoords);
      }
      posInBucket[packed] = newCoords.length;
      newCoords.push(packed);
    }
  }

  /**
   * Updates a single block position inside an already-cached section in O(1)
   * without discarding the remaining 4,095 blocks of the section index.
   * Accepts `(pos, stateId, tables)` or `(x, y, z, stateId, tables)`.
   * Idempotent on unchanged stateId; falls back to `invalidatePos` when `newStateId` is missing, null, or non-integer.
   */
  patchPos(pos: Vec3Like | null | undefined, newStateId: number | null | undefined, tables?: RegistryTables | null): boolean;
  patchPos(x: number, y: number, z: number, newStateId: number | null | undefined, tables?: RegistryTables | null): boolean;
  patchPos(
    xOrPos: Vec3Like | number | null | undefined,
    yOrStateId: number | null | undefined,
    z: number | RegistryTables | null | undefined = undefined,
    newStateId: number | null | undefined = undefined,
    tables: RegistryTables | null = null,
  ): boolean {
    let x: number | undefined;
    let y: number | undefined;
    let pz: number | undefined;
    let stateId: number | null | undefined;
    let tblArg: RegistryTables | null;
    if (xOrPos && typeof xOrPos === 'object') {
      x = xOrPos.x;
      y = xOrPos.y;
      pz = xOrPos.z;
      stateId = yOrStateId;
      tblArg = z && typeof z === 'object' ? z : null;
    } else {
      x = typeof xOrPos === 'number' ? xOrPos : undefined;
      y = typeof yOrStateId === 'number' ? yOrStateId : undefined;
      pz = typeof z === 'number' ? z : undefined;
      stateId = newStateId;
      tblArg = tables;
    }
    if (typeof x !== 'number' || typeof y !== 'number' || typeof pz !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(pz)) {
      return false;
    }
    if (typeof stateId !== 'number' || !Number.isInteger(stateId) || stateId < 0) {
      return this.invalidatePos({ x, y, z: pz });
    }
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(pz);
    const sx = sectionCoord(fx);
    const sy = sectionCoord(fy);
    const sz = sectionCoord(fz);
    const sk = sectionKey(sx, sy, sz);
    const entry = this.cache.get(sk);
    if (!entry) {
      this.rev++;
      const colRev = this._bumpColumnRev(sx, sz);
      this._bumpSubchunkRev(sx, sy, sz);
      this._recordDirtyCell(sx, sz, colRev, fx & 15, fz & 15);
      return false;
    }

    const tbl = tblArg ?? entry.tables;
    if (!tbl) {
      return this.invalidateSection(sx, sy, sz);
    }

    const packed = ((fy & 15) << 8) | ((fz & 15) << 4) | (fx & 15);
    if (entry.kind !== 'single' && entry.stateIds instanceof Uint16Array && stateId > 65535) {
      return this.invalidateSection(sx, sy, sz);
    }
    const newBid = stateId >= 0 && stateId < tbl.stateIdToBlockId.length
      ? tbl.stateIdToBlockId[stateId]
      : -1;

    if (entry.kind === 'single') {
      if (entry.stateId === stateId) {
        return false;
      }
      if (stateId > 65535 && tbl.maxStateId < 65535) {
        return this.invalidateSection(sx, sy, sz);
      }
      this._convertSingleToIndexed(entry, tbl);
      if (entry.stateIds instanceof Uint16Array && stateId > 65535) {
        return this.invalidateSection(sx, sy, sz);
      }
    }

    const stateIds = entry.stateIds;
    if (!stateIds) return this.invalidateSection(sx, sy, sz);
    const oldStateId = stateIds[packed];
    if (oldStateId === stateId) {
      return false;
    }
    stateIds[packed] = stateId;

    const oldBid = oldStateId >= 0 && oldStateId < tbl.stateIdToBlockId.length
      ? tbl.stateIdToBlockId[oldStateId]
      : -1;

    if (oldBid !== newBid) {
      this._updateEntryBuckets(entry, packed, oldBid, newBid);
    }

    this.rev++;
    const colRev = this._bumpColumnRev(sx, sz);
    this._bumpSubchunkRev(sx, sy, sz);
    this._recordDirtyCell(sx, sz, colRev, fx & 15, fz & 15);
    return true;
  }

  /**
   * Patches up to 256 changed blocks inside a cached section in O(k) while bumping revisions ONCE.
   * Falls back to `invalidateSection` when uncached, malformed, or `records.length > 256`.
   */
  patchSectionBatch(
    sx: number,
    sy: number,
    sz: number,
    records: ReadonlyArray<SectionBatchRecord | null | undefined> | unknown,
    tables: RegistryTables | null = null,
  ): boolean {
    if (!Number.isInteger(sx) || !Number.isInteger(sy) || !Number.isInteger(sz)) return false;
    if (!Array.isArray(records)) return this.invalidateSection(sx, sy, sz);
    if (records.length === 0) return false;
    if (records.length > 256) return this.invalidateSection(sx, sy, sz);

    const sk = sectionKey(sx, sy, sz);
    const entry = this.cache.get(sk);
    if (!entry) return this.invalidateSection(sx, sy, sz);

    const tbl = tables ?? entry.tables;
    if (!tbl) return this.invalidateSection(sx, sy, sz);

    const isUint16 = entry.kind !== 'single' && entry.stateIds instanceof Uint16Array;
    const maxAllowedSid = isUint16 ? 65535 : Infinity;
    const parsed = new Array<{ lx: number; lz: number; packed: number; stateId: number }>(records.length);
    for (let i = 0; i < records.length; i++) {
      const rawRec = records[i];
      if (!rawRec || typeof rawRec !== 'object') return this.invalidateSection(sx, sy, sz);
      const rec = rawRec as Partial<SectionBatchRecord>;
      let lx: number;
      let ly: number;
      let lz: number;
      if (rec.lx !== undefined || rec.ly !== undefined || rec.lz !== undefined) {
        if (
          typeof rec.lx !== 'number' || typeof rec.ly !== 'number' || typeof rec.lz !== 'number' ||
          !Number.isInteger(rec.lx) || !Number.isInteger(rec.ly) || !Number.isInteger(rec.lz) ||
          rec.lx < 0 || rec.lx >= 16 || rec.ly < 0 || rec.ly >= 16 || rec.lz < 0 || rec.lz >= 16
        ) {
          return this.invalidateSection(sx, sy, sz);
        }
        lx = rec.lx;
        ly = rec.ly;
        lz = rec.lz;
      } else {
        if (
          typeof rec.x !== 'number' || typeof rec.y !== 'number' || typeof rec.z !== 'number' ||
          !Number.isFinite(rec.x) || !Number.isFinite(rec.y) || !Number.isFinite(rec.z)
        ) {
          return this.invalidateSection(sx, sy, sz);
        }
        lx = Math.floor(rec.x) & 15;
        ly = Math.floor(rec.y) & 15;
        lz = Math.floor(rec.z) & 15;
      }
      const sid = rec.stateId;
      if (typeof sid !== 'number' || !Number.isInteger(sid) || sid < 0 || sid > maxAllowedSid) {
        return this.invalidateSection(sx, sy, sz);
      }
      parsed[i] = { lx, lz, packed: (ly << 8) | (lz << 4) | lx, stateId: sid };
    }

    if (entry.kind === 'single') {
      let anyDiff = false;
      for (let i = 0; i < parsed.length; i++) {
        if (parsed[i].stateId !== entry.stateId) {
          anyDiff = true;
          break;
        }
      }
      if (!anyDiff) return false;
      this._convertSingleToIndexed(entry, tbl);
      if (entry.stateIds instanceof Uint16Array) {
        for (let i = 0; i < parsed.length; i++) {
          if (parsed[i].stateId > 65535) return this.invalidateSection(sx, sy, sz);
        }
      }
    }

    const stateIds = entry.stateIds;
    if (!stateIds) return this.invalidateSection(sx, sy, sz);

    let changed = false;
    const dirtyCols = new Set<number>();
    const sidLen = tbl.stateIdToBlockId.length;
    for (let i = 0; i < parsed.length; i++) {
      const { lx, lz, packed, stateId } = parsed[i];
      const oldStateId = stateIds[packed];
      if (oldStateId === stateId) continue;
      stateIds[packed] = stateId;
      const oldBid = oldStateId >= 0 && oldStateId < sidLen ? tbl.stateIdToBlockId[oldStateId] : -1;
      const newBid = stateId >= 0 && stateId < sidLen ? tbl.stateIdToBlockId[stateId] : -1;
      if (oldBid !== newBid) {
        this._updateEntryBuckets(entry, packed, oldBid, newBid);
      }
      dirtyCols.add((lz << 4) | lx);
      changed = true;
    }

    if (!changed) return false;
    this.rev++;
    const colRev = this._bumpColumnRev(sx, sz);
    this._bumpSubchunkRev(sx, sy, sz);
    this._recordDirtyBatch(sx, sz, colRev, dirtyCols);
    return true;
  }

  invalidateSection(sx: number, sy: number, sz: number): boolean {
    this.rev++;
    const colRev = this._bumpColumnRev(sx, sz);
    this._bumpSubchunkRev(sx, sy, sz);
    this._resetDirtyRing(sx, sz, colRev);
    const sk = sectionKey(sx, sy, sz);
    const existing = this.cache.get(sk);
    if (!existing) return false;
    this.cache.delete(sk);
    if (existing.colKey) {
      const colSet = this.columnSections.get(existing.colKey);
      if (colSet) {
        colSet.delete(sk);
        if (colSet.size === 0) this.columnSections.delete(existing.colKey);
      }
    }
    return true;
  }

  invalidatePos(
    pos: Vec3Like | null | undefined,
    newStateId: number | null | undefined = undefined,
    tables: RegistryTables | null = null,
  ): boolean {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false;
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);
    if (newStateId !== undefined) {
      return this.patchPos(fx, fy, fz, newStateId, tables);
    }
    return this.invalidateSection(
      sectionCoord(fx),
      sectionCoord(fy),
      sectionCoord(fz),
    );
  }

  invalidateColumn(cx: number, cz: number, { retire = false }: { retire?: boolean } = {}): boolean {
    this.rev++;
    const ck = columnKey(cx, cz);
    this._invalidateColumnSubchunkRevs(ck);
    if (retire) {
      this.colRevs.delete(ck);
      this.colDirtyRings.delete(ck);
      this._upsertRevMap(this.retiredColRevs, ck, ++this.colRevSeq);
    } else {
      const colRev = this._bumpColumnRev(cx, cz);
      this._resetDirtyRing(cx, cz, colRev);
    }
    const colSet = this.columnSections.get(ck);
    if (!colSet) return false;
    for (const sk of colSet) {
      this.cache.delete(sk);
    }
    this.columnSections.delete(ck);
    return true;
  }

  clear(): void {
    this.rev++;
    this.clearEpoch++;
    this.localRevBase += this.colRevSeq + 1;
    this.evictedFloor = 0;
    this.colRevSeq = 0;
    this.subchunkRevSeq = 0;
    this.cache.clear();
    this.columnSections.clear();
    this.colRevs.clear();
    this.retiredColRevs.clear();
    this.colDirtyRings.clear();
    this.subchunkRevs.clear();
    this.subchunkColKeyByKey.clear();
    this.columnSubchunkKeys.clear();
  }
}
