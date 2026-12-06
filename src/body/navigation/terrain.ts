import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import {
  AIR_BLOCKS,
  FIRE_BLOCKS,
  FLUID_VOLUME_BLOCKS,
  TARGET_MC_VERSION,
  isAirBlockName,
  isFallingBlockName,
  isLavaBlockName,
  isWaterBlockName,
  isWaterloggedState,
} from '../../contracts/index.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT } from '../world-query/sphere-aabb.js';
import {
  decodeBlockProperties,
  faceCoversUnitSquare,
  getLoadedColumn,
  readColumnStateId,
} from '../world-query/section-index.js';
import type {
  Aabb6,
  AxisKey,
  BlockPropertiesMap,
  CellPredicateFn,
  FenceOverrides,
  McBlockDef,
  McDataLike,
  NavObstacleHit,
  RawBlockInput,
  SectionIndexLike,
  ShapeBox,
  SupportNormalInput,
  TerrainCellDesc,
  TerrainSourceLike,
  TerrainViewLike,
  TrackedChangesLike,
  Vec2XZLike,
  Vec3Like,
  WorldColumnCacheHint,
  WorldLike,
} from './types.js';

export type { SectionIndexLike, TerrainCellDesc, TerrainViewLike, Vec3Like } from './types.js';

export const cell = (p: Vec3Like): Vec3Like => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
export const key = (p: Vec3Like): string => `${p.x},${p.y},${p.z}`;
export const offset = (p: Vec3Like, x: number, y: number, z: number): Vec3Like => ({ x: p.x + x, y: p.y + y, z: p.z + z });
export const distance = (a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): number =>
  a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : NaN;
export const CLIMBABLE_BLOCKS = Object.freeze(new Set([
  'ladder', 'vine',
  'weeping_vines', 'weeping_vines_plant',
  'twisting_vines', 'twisting_vines_plant',
  'cave_vines', 'cave_vines_plant',
  'scaffolding',
]));
export const isClimbableName = (name: string | null | undefined): boolean =>
  typeof name === 'string' && CLIMBABLE_BLOCKS.has(name);

const cube: readonly ShapeBox[] = Object.freeze([Object.freeze([0, 0, 0, 1, 1, 1])]);
const eps = 1e-7;
const EMPTY_PROPERTIES: Readonly<BlockPropertiesMap> = Object.freeze({});
const EMPTY_SHAPES: readonly ShapeBox[] = Object.freeze([]);

const unloaded: TerrainCellDesc = Object.freeze({
  loaded: false,
  fenced: false,
  name: undefined,
  stateId: null,
  properties: EMPTY_PROPERTIES,
  shapes: EMPTY_SHAPES,
  minY: 0,
  maxY: 0,
  isFullBlock: false,
  isSolidFloor: false,
  isAir: false,
  isReplaceable: false,
  isWater: false,
  isWaterVolume: false,
  isWaterlogged: false,
  isLava: false,
  isHazard: false,
  isPortal: false,
  isSculkSensor: false,
  isPointedDripstone: false,
  isIce: false,
  isFalling: false,
  diggable: false,
  hardness: null,
  harvestTools: undefined,
  isClimbable: false,
  isWoodenDoorLike: false,
  isFoliageObstacle: false,
  isSoftCover: false,
});

const fenced: TerrainCellDesc = Object.freeze({
  loaded: true,
  fenced: true,
  solid: true,
  name: '__fenced__',
  stateId: null,
  properties: EMPTY_PROPERTIES,
  shapes: cube,
  minY: 0,
  maxY: 1,
  isFullBlock: true,
  isSolidFloor: false,
  isAir: false,
  isReplaceable: false,
  isWater: false,
  isWaterVolume: false,
  isWaterlogged: false,
  isLava: false,
  isHazard: false,
  isPortal: false,
  isSculkSensor: false,
  isPointedDripstone: false,
  isIce: false,
  isFalling: false,
  diggable: false,
  hardness: null,
  harvestTools: undefined,
  isClimbable: false,
  isWoodenDoorLike: false,
  isFoliageObstacle: false,
  isSoftCover: false,
});

const axes: readonly AxisKey[] = ['x', 'y', 'z'];
const sides: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const wood = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|crimson|warped)_(door|trapdoor|fence_gate)$/;
const REPLACEABLE_BLOCKS = Object.freeze(new Set([
  ...AIR_BLOCKS,
  ...FLUID_VOLUME_BLOCKS,
  ...FIRE_BLOCKS,
  'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'vine', 'glow_lichen',
  'hanging_roots', 'crimson_roots', 'warped_roots', 'nether_sprouts',
  'structure_void',
]));
export const HARMLESS_REPLACEABLE_PLANTS = Object.freeze(new Set([
  'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'glow_lichen', 'hanging_roots', 'crimson_roots', 'warped_roots', 'nether_sprouts',
]));
export const isHarmlessReplaceablePlant = (name: unknown): boolean =>
  typeof name === 'string' && HARMLESS_REPLACEABLE_PLANTS.has(name);

const SUPPORT_DIR_NORMALS: Record<string, readonly [number, number, number]> = Object.freeze({
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
});
const registryStates = new WeakMap<object, Map<number, TerrainCellDesc>>();

export const SC_BIT_LOADED = 1;
export const SC_BIT_AIR = 2;
export const SC_BIT_SOLID_FLOOR = 4;
export const SC_BIT_FULL_BLOCK = 8;
export const SC_BIT_WATER = 16;
export const SC_BIT_HAZARD = 32;
export const SC_BIT_PASSABLE = 64;
export const SC_BIT_CACHED = 128;

const SC_CHUNK_OFFSET = 2097152; // 2^21 -> covers cx, cz in [-2097152, 2097151] (> MC +-1,875,000)
const SC_CHUNK_SPAN = 4194304;   // 2^22
const SC_SECY_OFFSET = 256;      // 2^8  -> covers secY in [-256, 255] (y in [-4096, 4095])
const SC_SECY_SPAN = 512;        // 2^9  -> max key = 2^53 - 1 = Number.MAX_SAFE_INTEGER

const COL2D_OFFSET = 33554432; // 2^25 -> covers x, z in [-33554432, 33554431] (> MC +-30M)
const COL2D_SPAN = 67108864;   // 2^26 -> max key = 2^52 - 1 < Number.MAX_SAFE_INTEGER

export function colKey2D(x: number, z: number): number | string {
  const ux = x + COL2D_OFFSET;
  const uz = z + COL2D_OFFSET;
  if (ux >= 0 && ux < COL2D_SPAN && uz >= 0 && uz < COL2D_SPAN && Number.isInteger(x) && Number.isInteger(z)) {
    return ux * COL2D_SPAN + uz;
  }
  return `${x},${z}`;
}

export function subchunkKey(cx: number, secY: number, cz: number): number | string {
  const ux = cx + SC_CHUNK_OFFSET;
  const uz = cz + SC_CHUNK_OFFSET;
  const uy = secY + SC_SECY_OFFSET;
  if (
    ux >= 0 && ux < SC_CHUNK_SPAN &&
    uz >= 0 && uz < SC_CHUNK_SPAN &&
    uy >= 0 && uy < SC_SECY_SPAN
  ) {
    return (uy * SC_CHUNK_SPAN + ux) * SC_CHUNK_SPAN + uz;
  }
  return `${cx},${secY},${cz}`;
}

export interface ChangesAabb {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export function computeChangesAabb(changes: TrackedChangesLike | null | undefined): ChangesAabb | null {
  if (!changes?.size) return null;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const k of changes.keys()) {
    const first = k.indexOf(','), last = k.lastIndexOf(',');
    if (first <= 0 || last <= first) return null;
    const x = Number(k.slice(0, first));
    const y = Number(k.slice(first + 1, last));
    const z = Number(k.slice(last + 1));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return minX <= maxX ? { minX, maxX, minY, maxY, minZ, maxZ } : null;
}

export function extendChangesAabb(prev: ChangesAabb | null | undefined, x: number, y: number, z: number): ChangesAabb {
  if (!prev) return { minX: x, maxX: x, minY: y, maxY: y, minZ: z, maxZ: z };
  return {
    minX: x < prev.minX ? x : prev.minX,
    maxX: x > prev.maxX ? x : prev.maxX,
    minY: y < prev.minY ? y : prev.minY,
    maxY: y > prev.maxY ? y : prev.maxY,
    minZ: z < prev.minZ ? z : prev.minZ,
    maxZ: z > prev.maxZ ? z : prev.maxZ,
  };
}

interface PersistentEditEntry {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly colInt: number | string;
  readonly colStr: string;
  readonly block: TerrainCellDesc;
}

const PERSISTENT_FLAT_DEPTH = 24;

function parseCellCoords(k: string): { x: number; y: number; z: number } | null {
  const first = k.indexOf(',');
  const last = k.lastIndexOf(',');
  if (first <= 0 || last <= first) return null;
  const x = Number(k.slice(0, first));
  const y = Number(k.slice(first + 1, last));
  const z = Number(k.slice(last + 1));
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

/**
 * Immutable structural-sharing edit map for A* search states.
 * Avoids cloning Map/Set per edit edge and supports allocation-free integer getXYZ().
 */
export class PersistentEditMap implements TrackedChangesLike {
  readonly parent: PersistentEditMap | null;
  readonly delta: readonly PersistentEditEntry[];
  readonly size: number;
  readonly depth: number;
  readonly _aabb: ChangesAabb | null;
  readonly _changedColKeys: ReadonlySet<number | string>;
  private _changedColsCache: Set<string> | null = null;
  private _flat: Map<string, TerrainCellDesc> | null = null;

  private constructor(
    parent: PersistentEditMap | null,
    delta: readonly PersistentEditEntry[],
    size: number,
    depth: number,
    aabb: ChangesAabb | null,
    changedColKeys: ReadonlySet<number | string>,
  ) {
    this.parent = parent;
    this.delta = delta;
    this.size = size;
    this.depth = depth;
    this._aabb = aabb;
    this._changedColKeys = changedColKeys;
  }

  get _changedCols(): ReadonlySet<string> {
    if (!this._changedColsCache) {
      const cols = new Set<string>();
      for (let cur: PersistentEditMap | null = this; cur; cur = cur.parent) {
        for (let i = 0; i < cur.delta.length; i++) cols.add(cur.delta[i].colStr);
      }
      this._changedColsCache = cols;
    }
    return this._changedColsCache;
  }

  static fromMap(map: TrackedChangesLike): PersistentEditMap {
    if (map instanceof PersistentEditMap) return map;
    const entries: PersistentEditEntry[] = [];
    let aabb: ChangesAabb | null = null;
    const colKeys = new Set<number | string>();
    for (const [k, block] of map) {
      const c = parseCellCoords(k);
      if (!c) continue;
      const colInt = colKey2D(c.x, c.z);
      colKeys.add(colInt);
      aabb = extendChangesAabb(aabb, c.x, c.y, c.z);
      entries.push({ key: k, x: c.x, y: c.y, z: c.z, colInt, colStr: `${c.x},${c.z}`, block });
    }
    return new PersistentEditMap(null, entries, entries.length, 1, aabb, colKeys);
  }

  static extend(
    base: TrackedChangesLike | null | undefined,
    updates: ReadonlyMap<string, TerrainCellDesc>,
  ): PersistentEditMap {
    const parent = base?.size ? PersistentEditMap.fromMap(base) : null;
    const entries: PersistentEditEntry[] = [];
    let aabb: ChangesAabb | null = parent ? parent._aabb : null;
    let addedUnique = 0;
    let colSet: Set<number | string> | null = null;
    const parentCols = parent?._changedColKeys ?? null;
    for (const [k, block] of updates) {
      const c = parseCellCoords(k);
      if (!c) continue;
      const colInt = colKey2D(c.x, c.z);
      if (!parentCols || !parentCols.has(colInt)) {
        if (!colSet) colSet = new Set<number | string>(parentCols ?? undefined);
        colSet.add(colInt);
      }
      aabb = extendChangesAabb(aabb, c.x, c.y, c.z);
      if (!parent || !parent.has(k)) addedUnique++;
      entries.push({ key: k, x: c.x, y: c.y, z: c.z, colInt, colStr: `${c.x},${c.z}`, block });
    }
    const size = (parent?.size ?? 0) + addedUnique;
    const depth = (parent?.depth ?? 0) + 1;
    const changedColKeys: ReadonlySet<number | string> = colSet ?? parentCols ?? new Set<number | string>();
    return new PersistentEditMap(parent, entries, size, depth, aabb, changedColKeys);
  }

  private materialize(): Map<string, TerrainCellDesc> {
    if (!this._flat) {
      const flat = new Map<string, TerrainCellDesc>();
      const chain: PersistentEditMap[] = [];
      for (let cur: PersistentEditMap | null = this; cur; cur = cur.parent) chain.push(cur);
      for (let ci = chain.length - 1; ci >= 0; ci--) {
        const d = chain[ci].delta;
        for (let i = 0; i < d.length; i++) flat.set(d[i].key, d[i].block);
      }
      this._flat = flat;
    }
    return this._flat;
  }

  get(k: string): TerrainCellDesc | undefined {
    if (this.depth > PERSISTENT_FLAT_DEPTH) return this.materialize().get(k);
    for (let cur: PersistentEditMap | null = this; cur; cur = cur.parent) {
      const d = cur.delta;
      for (let i = d.length - 1; i >= 0; i--) {
        if (d[i].key === k) return d[i].block;
      }
    }
    return undefined;
  }

  has(k: string): boolean {
    return this.get(k) !== undefined;
  }

  getXYZ(x: number, y: number, z: number): TerrainCellDesc | undefined {
    const aabb = this._aabb;
    if (aabb && (x < aabb.minX || x > aabb.maxX || y < aabb.minY || y > aabb.maxY || z < aabb.minZ || z > aabb.maxZ)) {
      return undefined;
    }
    if (this.depth > PERSISTENT_FLAT_DEPTH) return this.materialize().get(`${x},${y},${z}`);
    for (let cur: PersistentEditMap | null = this; cur; cur = cur.parent) {
      const d = cur.delta;
      for (let i = d.length - 1; i >= 0; i--) {
        const e = d[i];
        if (e.x === x && e.y === y && e.z === z) return e.block;
      }
    }
    return undefined;
  }

  forEachLocal(
    cx: number,
    cy: number,
    cz: number,
    cb: (code: number, dx: number, dy: number, dz: number, block: TerrainCellDesc) => void,
  ): void {
    const aabb = this._aabb;
    if (aabb && (aabb.maxX < cx - 1 || aabb.minX > cx + 1 || aabb.maxY < cy - 1 || aabb.minY > cy + 2 || aabb.maxZ < cz - 1 || aabb.minZ > cz + 1)) {
      return;
    }
    // 3 * 4 * 3 = 36 possible cells around (cx, cy, cz): deduplicate overwrites using two 30-bit masks.
    let seenLo = 0;
    let seenHi = 0;
    for (let cur: PersistentEditMap | null = this; cur; cur = cur.parent) {
      const d = cur.delta;
      for (let i = d.length - 1; i >= 0; i--) {
        const e = d[i];
        const dx = e.x - cx;
        if (dx < -1 || dx > 1) continue;
        const dy = e.y - cy;
        if (dy < -1 || dy > 2) continue;
        const dz = e.z - cz;
        if (dz < -1 || dz > 1) continue;
        const code = ((dx + 1) * 4 + (dy + 1)) * 3 + (dz + 1);
        if (code < 30) {
          const bit = 1 << code;
          if (seenLo & bit) continue;
          seenLo |= bit;
        } else {
          const bit = 1 << (code - 30);
          if (seenHi & bit) continue;
          seenHi |= bit;
        }
        cb(code, dx, dy, dz, e.block);
      }
    }
  }

  *keys(): IterableIterator<string> {
    yield* this.materialize().keys();
  }

  *[Symbol.iterator](): IterableIterator<[string, TerrainCellDesc]> {
    yield* this.materialize()[Symbol.iterator]();
  }
}

export interface SubchunkEntry {
  cx: number;
  secY: number;
  cz: number;
  rev: number;
  descs: Array<TerrainCellDesc | undefined>;
  flags: Uint8Array;
}

function computeSubchunkFlags(v: TerrainCellDesc | null | undefined): number {
  if (!v) return SC_BIT_CACHED;
  let f = SC_BIT_CACHED;
  if (v.loaded) f |= SC_BIT_LOADED;
  if (v.isAir) f |= SC_BIT_AIR;
  if (v.isSolidFloor) f |= SC_BIT_SOLID_FLOOR;
  if (v.isFullBlock) f |= SC_BIT_FULL_BLOCK;
  if (v.isWater || v.isWaterVolume) f |= SC_BIT_WATER;
  if (v.isHazard) f |= SC_BIT_HAZARD;
  const shapes = Array.isArray(v.shapes) ? v.shapes : null;
  if (v.loaded && !v.fenced && !v.isHazard && (!shapes?.length || v.isAir || v.isReplaceable)) {
    f |= SC_BIT_PASSABLE;
  }
  return f;
}

export interface SurfaceChunkEntry {
  cx: number;
  cz: number;
  rev: number;
  heights: Int16Array;
  valid: Uint8Array;
}

const SURFACE_UNLOADED_SENTINEL = 32767;
const SURFACE_NONE_SENTINEL = -32768;

const skyPassesBlock = (b: TerrainCellDesc): boolean =>
  Boolean(b.loaded && !b.fenced && !b.isWater && !b.isHazard && (!b.shapes?.length || b.isFoliageObstacle));

export class SubchunkCache {
  maxSubchunks: number;
  entries: Map<number | string, SubchunkEntry>;
  hits: number;
  misses: number;

  constructor(maxSubchunks = 2048) {
    this.maxSubchunks = maxSubchunks;
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  getOrCreate(cx: number, secY: number, cz: number, currentRev: number, sk: number | string = subchunkKey(cx, secY, cz)): SubchunkEntry {
    const existing = this.entries.get(sk);
    if (existing) {
      if (existing.rev === currentRev) {
        this.entries.delete(sk);
        this.entries.set(sk, existing);
        return existing;
      }
      existing.rev = -1;
      this.entries.delete(sk);
    }
    if (this.entries.size >= this.maxSubchunks) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.entries.get(oldestKey);
        if (oldest) oldest.rev = -1;
        this.entries.delete(oldestKey);
      }
    }
    const entry: SubchunkEntry = {
      cx,
      secY,
      cz,
      rev: currentRev,
      descs: new Array<TerrainCellDesc | undefined>(4096),
      flags: new Uint8Array(4096),
    };
    this.entries.set(sk, entry);
    return entry;
  }

  getEntry(cx: number, secY: number, cz: number, currentRev?: number): SubchunkEntry | null {
    const sk = subchunkKey(cx, secY, cz);
    const existing = this.entries.get(sk);
    if (!existing) return null;
    if (currentRev !== undefined && existing.rev !== currentRev) {
      existing.rev = -1;
      this.entries.delete(sk);
      return null;
    }
    return existing;
  }

  invalidatePos(x: number, y: number, z: number, prevRev?: number, nextRev?: number, sameEpochBase?: number): boolean {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    const cx = fx >> 4;
    const secY = fy >> 4;
    const cz = fz >> 4;
    const sk = subchunkKey(cx, secY, cz);
    const existing = this.entries.get(sk);
    if (!existing) return false;
    const idx = ((fy & 15) << 8) | ((fz & 15) << 4) | (fx & 15);
    existing.flags[idx] &= ~SC_BIT_CACHED;
    existing.descs[idx] = undefined;
    if (nextRev !== undefined) {
      if (prevRev !== undefined && existing.rev === prevRev) {
        existing.rev = nextRev;
      } else if (
        sameEpochBase !== undefined &&
        existing.rev >= sameEpochBase &&
        existing.rev < sameEpochBase + 4294967296 &&
        nextRev >= existing.rev
      ) {
        existing.rev = nextRev;
      }
    }
    return true;
  }

  invalidateColumn(cx: number, cz: number): number {
    let removed = 0;
    for (const [sk, entry] of this.entries) {
      if (entry.cx === cx && entry.cz === cz) {
        entry.rev = -1;
        this.entries.delete(sk);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      entry.rev = -1;
    }
    this.entries.clear();
  }
}

function parseSupportNormal(normal: SupportNormalInput | null | undefined): readonly [number, number, number] | null {
  if (typeof normal === 'string') return SUPPORT_DIR_NORMALS[normal] ?? null;
  if (Array.isArray(normal) && normal.length === 3) {
    const vec: [number, number, number] = [normal[0], normal[1], normal[2]];
    if (!vec.every(Number.isSafeInteger)) return null;
    return Math.abs(vec[0]) + Math.abs(vec[1]) + Math.abs(vec[2]) === 1 ? vec : null;
  }
  if (!normal || typeof normal !== 'object') return null;
  const obj = normal as Vec3Like;
  const vec: [number, number, number] = [obj.x, obj.y, obj.z];
  if (!vec.every(Number.isSafeInteger)) return null;
  return Math.abs(vec[0]) + Math.abs(vec[1]) + Math.abs(vec[2]) === 1 ? vec : null;
}

export function hasCollisionOcclusion(
  view: Pick<TerrainViewLike, 'at'> | null | undefined,
  from: Vec3Like | null | undefined,
  dir: SupportNormalInput | null | undefined,
): boolean {
  if (!view || !from) return true;
  const vec = parseSupportNormal(dir);
  if (!vec) return true;
  const to = offset(cell(from), vec[0], vec[1], vec[2]);
  const b = view.at(to);
  if (!b.loaded || b.fenced) return true;
  if (!b.shapes?.length) return false;
  const axis = vec[0] !== 0 ? 0 : vec[1] !== 0 ? 1 : 2;
  return faceCoversUnitSquare(b.shapes, axis, -vec[axis]);
}

/**
 * Checks whether the face `normal` of a classified terrain cell provides a
 * sturdy full-face support suitable for torches and fragile attachments in 1.20.1.
 */
export function hasSturdySupport(
  cellDesc: TerrainCellDesc | null | undefined,
  normal: SupportNormalInput | null | undefined,
): boolean {
  const vec = parseSupportNormal(normal);
  if (!vec || !cellDesc || !cellDesc.loaded || cellDesc.fenced) return false;
  if (cellDesc.isAir || cellDesc.isWaterVolume || cellDesc.isLava || cellDesc.isReplaceable || cellDesc.isPointedDripstone) {
    return false;
  }
  const name = cellDesc.name ?? '';
  if (
    !Array.isArray(cellDesc.shapes) || !cellDesc.shapes.length ||
    cellDesc.isFoliageObstacle || name.endsWith('_leaves') ||
    cellDesc.isIce ||
    name === 'glass' || name === 'tinted_glass' || name.endsWith('_stained_glass') || name.endsWith('_pane') ||
    name === 'snow' || name.endsWith('_carpet') || name.includes('torch') ||
    name.endsWith('_fence') || name.endsWith('_fence_gate') || name.endsWith('_wall') ||
    name === 'iron_bars' || name === 'chain' || name === 'scaffolding' ||
    name === 'cactus' || name === 'powder_snow' || name === 'sweet_berry_bush' || name.endsWith('campfire') ||
    name === 'chest' || name === 'trapped_chest' || name === 'ender_chest'
  ) {
    return false;
  }
  if (cellDesc.isFullBlock) return true;
  const axis = vec[0] !== 0 ? 0 : vec[1] !== 0 ? 1 : 2;
  return faceCoversUnitSquare(cellDesc.shapes, axis, vec[axis]);
}

export const blockProperties = decodeBlockProperties;

function stateFor(def: McBlockDef, properties: BlockPropertiesMap): number | null {
  if (typeof def.minStateId !== 'number') return null;
  let n = 0;
  for (const { name, type, num_values, values } of def.states ?? []) {
    const value = properties[name];
    const digit = type === 'bool' ? Number(!(value === true || value === 'true')) :
      values ? values.indexOf(String(value)) : Number(value);
    if (!Number.isInteger(digit) || digit < 0 || digit >= num_values) return null;
    n = n * num_values + digit;
  }
  return def.minStateId + n;
}

export function intersects(a: ShapeBox, b: ShapeBox): boolean {
  return [0, 1, 2].every((i) => a[i] < b[i + 3] - eps && a[i + 3] > b[i] + eps);
}

export function entityBox(p: Vec3Like, width = 0.6, height = 1.8): Aabb6 {
  return [p.x - width / 2, p.y, p.z - width / 2, p.x + width / 2, p.y + height, p.z + width / 2];
}

// Java 1.20.1 expands both ends of every axis, including below the feet.
function pickupBoxes(feet: Vec3Like, item: Vec3Like, width?: number, height?: number): [Aabb6, Aabb6] {
  const player = entityBox(feet, width, height);
  return [[player[0] - 1, player[1] - 0.5, player[2] - 1, player[3] + 1, player[4] + 0.5, player[5] + 1], entityBox(item, 0.25, 0.25)];
}

export const withinPickupBox = (feet: Vec3Like, item: Vec3Like, width?: number, height?: number): boolean =>
  intersects(...pickupBoxes(feet, item, width, height));

export function pickupOffset(feet: Vec3Like, item: Vec3Like, width?: number, height?: number): [number, number, number] {
  const [a, b] = pickupBoxes(feet, item, width, height);
  return [
    Math.max(0, b[0] - a[3]) - Math.max(0, a[0] - b[3]),
    Math.max(0, b[1] - a[4]) - Math.max(0, a[1] - b[4]),
    Math.max(0, b[2] - a[5]) - Math.max(0, a[2] - b[5]),
  ];
}

export const pickupGap = (feet: Vec3Like, item: Vec3Like, width?: number, height?: number): number =>
  Math.hypot(...pickupOffset(feet, item, width, height));

// The envelope narrows linearly from the eye box to one click point. A
// shared t interval across all axes catches obstacles missed by corner rays.
function rayHits(a: Vec3Like, b: Vec3Like, box: ShapeBox, pad?: Partial<Vec3Like>): boolean {
  let near = 0, far = 1;
  for (const [i, k] of axes.entries()) {
    const p = pad?.[k] ?? 0;
    for (const [v, w] of [[a[k] + p - box[i], b[k] - box[i]], [box[i + 3] - a[k] + p, box[i + 3] - b[k]]]) {
      if (v <= 0 && w <= 0) return false;
      if (v <= 0) near = Math.max(near, v / (v - w));
      else if (w <= 0) far = Math.min(far, v / (v - w));
      if (far <= near + eps) return false;
    }
  }
  return true;
}

export interface TerrainViewOpts {
  isCellUncertain?: CellPredicateFn | boolean | null;
  isNavBlocked?: CellPredicateFn | boolean | null;
  isWriteFenced?: CellPredicateFn | boolean | null;
  hasActiveNavFences?: (() => boolean) | null;
  sectionIndex?: SectionIndexLike | null;
  maxSubchunks?: number;
  subchunkCache?: SubchunkCache | null;
}

function isMcDataObject(val: unknown): val is McDataLike {
  return Boolean(val && typeof val === 'object' && 'blocksByStateId' in val);
}

export class TerrainView implements TerrainViewLike {
  source: TerrainSourceLike;
  data: McDataLike;
  named: Map<string, TerrainCellDesc>;
  isCellUncertain: CellPredicateFn | null;
  isNavBlockedFn: CellPredicateFn | null;
  isWriteFencedFn: CellPredicateFn | null;
  hasActiveNavFencesFn: (() => boolean) | null;
  _isNavBlockedKeyFn: CellPredicateFn | null;
  _atPaired: ((pos: Vec3Like, colHint?: WorldColumnCacheHint | null) => TerrainCellDesc) | null;
  _fenceOverrideAt?: (pos: Vec3Like, colHint?: WorldColumnCacheHint | null) => TerrainCellDesc;
  _atXYZ: ((x: number, y: number, z: number, colHint?: WorldColumnCacheHint | null) => TerrainCellDesc) | null;
  states: Map<number, TerrainCellDesc>;
  sectionIndex: SectionIndexLike | null;
  subchunkCache: SubchunkCache | null;
  _surfaceHeightCache: Map<number | string, SurfaceChunkEntry> | null;
  _snapSurfaceCache?: Map<number | string, number>;
  _maxSubchunks: number;
  _localColRevs: Map<string, number>;
  _localSubchunkRevs: Map<number | string, number>;
  _localColSubchunkKeys: Map<string, Set<number | string>>;
  _localSubchunkSeq: number;
  _localClearEpoch: number;
  _localRevVersion: number;
  loadedColumns?: Set<string>;
  unloadedColumns?: Set<string>;
  _isCachedSnapshot?: boolean;
  _hasEdits?: boolean;
  _changedCols?: Set<string>;
  hasRead?: (p: Vec3Like) => boolean;
  readStateId?: (p: Vec3Like) => number | null;
  hasReadColumn?: (p: Vec2XZLike) => boolean;

  constructor(
    source: TerrainSourceLike,
    mcDataArg: McDataLike | TerrainViewOpts | null | undefined = minecraftData(TARGET_MC_VERSION),
    optsArg: TerrainViewOpts = {},
  ) {
    let mcData: McDataLike;
    let opts: TerrainViewOpts = optsArg;
    if (mcDataArg && !isMcDataObject(mcDataArg) && typeof mcDataArg.isCellUncertain === 'function') {
      opts = mcDataArg;
      mcData = minecraftData(TARGET_MC_VERSION);
    } else if (isMcDataObject(mcDataArg)) {
      mcData = mcDataArg;
    } else {
      mcData = minecraftData(TARGET_MC_VERSION);
    }
    this.source = source;
    this.data = mcData;
    this.named = new Map();
    this.isCellUncertain = typeof opts?.isCellUncertain === 'function'
      ? opts.isCellUncertain
      : (opts?.isCellUncertain === false ? null : (source?.isCellUncertain ?? null));
    this.isNavBlockedFn = typeof opts?.isNavBlocked === 'function'
      ? opts.isNavBlocked
      : (opts?.isNavBlocked === false ? null : (source?.isNavBlocked ?? null));
    this.isWriteFencedFn = typeof opts?.isWriteFenced === 'function'
      ? opts.isWriteFenced
      : (opts?.isWriteFenced === false ? null : (source?.isWriteFenced ?? null));
    this.hasActiveNavFencesFn = typeof opts?.hasActiveNavFences === 'function'
      ? opts.hasActiveNavFences
      : (opts?.isNavBlocked !== undefined || opts?.isCellUncertain !== undefined)
        ? null
        : (typeof source?.hasActiveNavFences === 'function' ? () => source.hasActiveNavFences!() : null);
    this._isNavBlockedKeyFn = null;
    this._atPaired = null;
    this._atXYZ = null;
    let stateMap = registryStates.get(mcData);
    if (!stateMap) {
      stateMap = new Map();
      registryStates.set(mcData, stateMap);
    }
    this.states = stateMap;
    const sourceWq = typeof source?.worldQuery === 'function' ? source.worldQuery() : source?.worldQuery;
    this.sectionIndex = opts?.sectionIndex ?? sourceWq?.sectionIndex ?? source?.session?.worldQuery?.sectionIndex ?? null;
    this._maxSubchunks = typeof opts?.maxSubchunks === 'number' && opts.maxSubchunks > 0 ? Math.floor(opts.maxSubchunks) : 2048;
    this._localColRevs = new Map();
    this._localSubchunkRevs = new Map();
    this._localColSubchunkKeys = new Map();
    this._localSubchunkSeq = 0;
    this._localClearEpoch = 0;
    this._localRevVersion = 0;
    const hasWorld = this._getWorld() !== null;
    this.subchunkCache = opts?.subchunkCache ?? (hasWorld ? new SubchunkCache(this._maxSubchunks) : null);
    this._surfaceHeightCache = hasWorld ? new Map() : null;
  }

  _getSectionIndex(): SectionIndexLike | null {
    const sourceWq = typeof this.source?.worldQuery === 'function' ? this.source.worldQuery() : this.source?.worldQuery;
    return this.sectionIndex ?? sourceWq?.sectionIndex ?? this.source?.session?.worldQuery?.sectionIndex ?? null;
  }

  localColRev(cx: number, cz: number): number {
    return this._localColRevs.get(`${cx},${cz}`) ?? 0;
  }

  _peekLocalSubchunkRev(cx: number, secY: number, cz: number): number {
    const rev = this._localSubchunkRevs.get(subchunkKey(cx, secY, cz)) ?? 0;
    return this._localClearEpoch * 4294967296 + rev;
  }

  _ensureLocalSubchunkRev(cx: number, secY: number, cz: number): number {
    const sk = subchunkKey(cx, secY, cz);
    let rev = this._localSubchunkRevs.get(sk);
    if (rev === undefined) {
      rev = ++this._localSubchunkSeq;
      this._localSubchunkRevs.set(sk, rev);
      const ck = `${cx},${cz}`;
      let set = this._localColSubchunkKeys.get(ck);
      if (!set) {
        set = new Set();
        this._localColSubchunkKeys.set(ck, set);
      }
      set.add(sk);
    }
    return this._localClearEpoch * 4294967296 + rev;
  }

  invalidatePos(pos: Vec3Like | null | undefined): boolean {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false;
    const fx = Math.floor(pos.x), fy = Math.floor(pos.y), fz = Math.floor(pos.z);
    const cx = fx >> 4, secY = fy >> 4, cz = fz >> 4;
    const ck = `${cx},${cz}`;
    const sk = subchunkKey(cx, secY, cz);
    const prevLocalRev = this._peekLocalSubchunkRev(cx, secY, cz);
    const prevLocalColRev = this._localClearEpoch * 4294967296 + this.localColRev(cx, cz);
    this._localColRevs.set(ck, (this._localColRevs.get(ck) ?? 0) + 1);
    this._localSubchunkRevs.set(sk, ++this._localSubchunkSeq);
    let set = this._localColSubchunkKeys.get(ck);
    if (!set) {
      set = new Set();
      this._localColSubchunkKeys.set(ck, set);
    }
    set.add(sk);
    this._localRevVersion++;
    const nextLocalRev = this._peekLocalSubchunkRev(cx, secY, cz);
    const nextLocalColRev = this._localClearEpoch * 4294967296 + this.localColRev(cx, cz);
    const secIdx = this._getSectionIndex();
    if (this._surfaceHeightCache) {
      const hEntry = this._surfaceHeightCache.get(colKey2D(cx, cz));
      if (hEntry) {
        hEntry.valid[((fz & 15) << 4) | (fx & 15)] = 0;
        if (secIdx) {
          const epochBase = secIdx.clearEpoch ? secIdx.clearEpoch * 4294967296 : 0;
          const curColRev = epochBase + secIdx.getColumnRev(cx, cz);
          if (curColRev > 0 && hEntry.rev >= epochBase && hEntry.rev < epochBase + 4294967296 && curColRev >= hEntry.rev) {
            hEntry.rev = curColRev;
          }
        } else if (hEntry.rev === prevLocalColRev) {
          hEntry.rev = nextLocalColRev;
        }
      }
    }
    if (!this.subchunkCache) return false;
    if (secIdx) {
      const hasSubRev = typeof secIdx.getSubchunkRev === 'function' || typeof secIdx.ensureSubchunkRev === 'function';
      const epochBase = secIdx.clearEpoch ? secIdx.clearEpoch * 4294967296 : 0;
      const curRev = epochBase + (hasSubRev
        ? (secIdx.getSubchunkRev ? secIdx.getSubchunkRev(cx, secY, cz) : secIdx.ensureSubchunkRev!(cx, secY, cz))
        : secIdx.getColumnRev(cx, cz));
      return this.subchunkCache.invalidatePos(
        fx, fy, fz,
        curRev > 0 ? curRev - 1 : undefined,
        curRev > 0 ? curRev : undefined,
        curRev > 0 ? epochBase : undefined,
      );
    }
    return this.subchunkCache.invalidatePos(fx, fy, fz, prevLocalRev, nextLocalRev);
  }

  invalidateColumn(cx: number, cz: number): number {
    if (!Number.isFinite(cx) || !Number.isFinite(cz)) return 0;
    const icx = Math.floor(cx), icz = Math.floor(cz);
    const ck = `${icx},${icz}`;
    this._localColRevs.set(ck, (this._localColRevs.get(ck) ?? 0) + 1);
    const set = this._localColSubchunkKeys.get(ck);
    if (set) {
      for (const sk of set) this._localSubchunkRevs.delete(sk);
      this._localColSubchunkKeys.delete(ck);
    }
    this._localRevVersion++;
    this._surfaceHeightCache?.delete(colKey2D(icx, icz));
    return this.subchunkCache ? this.subchunkCache.invalidateColumn(icx, icz) : 0;
  }

  clearSubchunkCache(): void {
    this._localColRevs.clear();
    this._localSubchunkRevs.clear();
    this._localColSubchunkKeys.clear();
    this._localSubchunkSeq = 0;
    this._localClearEpoch++;
    this._localRevVersion++;
    this._surfaceHeightCache?.clear();
    this.subchunkCache?.clear();
  }

  _worldVerticalBounds(): { minY: number; top: number } {
    const game = this.source?.game ?? this.source?.session?.bot?.game;
    const minY = game?.minY ?? DEFAULT_MIN_Y;
    const height = game?.height ?? DEFAULT_WORLD_HEIGHT;
    return { minY, top: minY + height };
  }

  _hasActiveFencePredicates(): boolean {
    const hasPred = Boolean(
      this.isCellUncertain ||
      this.isNavBlockedFn ||
      this.isWriteFencedFn ||
      this._isNavBlockedKeyFn ||
      this.isNavBlocked !== TerrainView.prototype.isNavBlocked ||
      this.isWriteFenced !== TerrainView.prototype.isWriteFenced,
    );
    if (!hasPred) return false;
    return !this.hasActiveNavFencesFn || Boolean(this.hasActiveNavFencesFn());
  }

  columnTopSolidY(x: number, z: number): number {
    const fx = Math.floor(x);
    const fz = Math.floor(z);
    const { minY, top } = this._worldVerticalBounds();
    const hasCustomAt = this.at !== TerrainView.prototype.at && this.at !== this._fenceOverrideAt && !this._isCachedSnapshot;
    const activeFences = this._hasActiveFencePredicates();
    const canUseSnapCache = Boolean(this._snapSurfaceCache && !this._hasEdits && !activeFences && !hasCustomAt);
    const col2d = canUseSnapCache ? colKey2D(fx, fz) : null;
    if (canUseSnapCache && col2d !== null) {
      const hit = this._snapSurfaceCache!.get(col2d);
      if (hit !== undefined) return hit;
    }

    const world = (!this._hasEdits && !activeFences && !hasCustomAt) ? this._getWorld() : null;
    const cx = fx >> 4;
    const cz = fz >> 4;
    const cellIdx = ((fz & 15) << 4) | (fx & 15);
    let persistEntry: SurfaceChunkEntry | null = null;
    if (world && this._surfaceHeightCache) {
      const secIdx = this._getSectionIndex();
      const colRev = secIdx
        ? (secIdx.clearEpoch ? secIdx.clearEpoch * 4294967296 : 0) + (secIdx.ensureColumnRev ? secIdx.ensureColumnRev(cx, cz) : secIdx.getColumnRev(cx, cz))
        : this._localClearEpoch * 4294967296 + this.localColRev(cx, cz);
      const ck = colKey2D(cx, cz);
      let entry = this._surfaceHeightCache.get(ck);
      if (entry && entry.rev === colRev) {
        if (entry.valid[cellIdx] === 1) {
          const raw = entry.heights[cellIdx];
          const val = raw === SURFACE_NONE_SENTINEL ? -Infinity : raw === SURFACE_UNLOADED_SENTINEL ? top : raw;
          if (canUseSnapCache && col2d !== null) this._snapSurfaceCache!.set(col2d, val);
          return val;
        }
        persistEntry = entry;
      } else {
        if (entry) this._surfaceHeightCache.delete(ck);
        if (this._surfaceHeightCache.size >= 512) {
          const oldest = this._surfaceHeightCache.keys().next().value;
          if (oldest !== undefined) this._surfaceHeightCache.delete(oldest);
        }
        entry = { cx, cz, rev: colRev, heights: new Int16Array(256), valid: new Uint8Array(256) };
        this._surfaceHeightCache.set(ck, entry);
        persistEntry = entry;
      }
    }

    let highest = -Infinity;
    let cacheable = true;
    const col = world ? getLoadedColumn(world, cx, cz) : null;
    if (col && Array.isArray(col.sections)) {
      const colMinY = col.minY ?? DEFAULT_MIN_Y;
      const colTop = colMinY + (col.worldHeight ?? DEFAULT_WORLD_HEIGHT);
      const minSec = Math.floor(colMinY / 16);
      let y = top - 1;
      while (y >= minY) {
        if (y >= colMinY && y < colTop) {
          const secBaseY = y & ~15;
          const sec = col.sections[(y >> 4) - minSec];
          if (
            sec == null ||
            (sec.data && !sec.data.palette && Object.hasOwn(sec.data, 'value') &&
              (sec.data.value === 0 || (typeof sec.data.value === 'number' && this.describe({ stateId: sec.data.value }).isAir)))
          ) {
            y = secBaseY - 1;
            continue;
          }
          const floorY = Math.max(minY, secBaseY);
          for (; y >= floorY; y--) {
            const b = this.atXYZ(fx, y, fz);
            if (!b.loaded || b.fenced) { highest = top; cacheable = false; y = minY - 1; break; }
            if (!skyPassesBlock(b)) { highest = y; y = minY - 1; break; }
          }
          continue;
        }
        const b = this.atXYZ(fx, y, fz);
        if (!b.loaded || b.fenced) { highest = top; cacheable = false; break; }
        if (!skyPassesBlock(b)) { highest = y; break; }
        y--;
      }
    } else {
      for (let y = top - 1; y >= minY; y--) {
        const b = this.atXYZ(fx, y, fz);
        if (!b.loaded || b.fenced) { highest = top; cacheable = false; break; }
        if (!skyPassesBlock(b)) { highest = y; break; }
      }
    }

    if (cacheable) {
      if (canUseSnapCache && col2d !== null) this._snapSurfaceCache!.set(col2d, highest);
      if (persistEntry) {
        persistEntry.heights[cellIdx] = !Number.isFinite(highest)
          ? SURFACE_NONE_SENTINEL
          : highest >= top
            ? SURFACE_UNLOADED_SENTINEL
            : highest;
        persistEntry.valid[cellIdx] = 1;
      }
    }
    return highest;
  }

  surfaceY(x: number, z: number): number | null {
    const { minY, top } = this._worldVerticalBounds();
    const highest = this.columnTopSolidY(x, z);
    if (!Number.isFinite(highest) || highest < minY || highest >= top) return null;
    return highest + 1;
  }

  isOpenSky(pos: Vec3Like): boolean {
    const head = Math.floor(pos.y + 1.62);
    return this.columnTopSolidY(Math.floor(pos.x), Math.floor(pos.z)) < head;
  }

  state(def: McBlockDef, id: number): TerrainCellDesc {
    let value = this.states.get(id);
    if (!value) {
      const table = this.data.blockCollisionShapes;
      const ids = table.blocks[def.name];
      const minState = def.minStateId ?? 0;
      const shapeId = Array.isArray(ids) ? ids[id - minState] : ids;
      const shapes = (shapeId !== undefined ? table.shapes[shapeId] : undefined) ?? cube;
      value = this.classify(def.name, id, blockProperties(def, id), shapes, def);
      this.states.set(id, value);
    }
    return value;
  }

  describeFenced(): TerrainCellDesc { return fenced; }

  isNavBlocked(pos: Vec3Like | null | undefined): boolean {
    if (!pos) return false;
    const fn = this.isNavBlockedFn ?? this.isCellUncertain;
    if (!fn) return false;
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    return Boolean(fn(`${x},${y},${z}`, { x, y, z }));
  }

  isWriteFenced(pos: Vec3Like | null | undefined): boolean {
    if (!pos) return false;
    const fn = this.isWriteFencedFn ?? this.isCellUncertain;
    if (!fn) return false;
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    return Boolean(fn(`${x},${y},${z}`, { x, y, z }));
  }

  fenced(pos: Vec3Like | null | undefined): boolean {
    return this.isWriteFenced(pos) || this.isNavBlocked(pos);
  }

  hasCollisionOcclusion(from: Vec3Like, dir: SupportNormalInput): boolean {
    return hasCollisionOcclusion(this, from, dir);
  }

  withFenceOverrides({ isNavBlockedKey, isWriteFencedKey, hasActiveNavFences }: FenceOverrides = {}): TerrainView {
    const view: TerrainView = Object.create(this);
    if (isNavBlockedKey) {
      const checkActive = typeof hasActiveNavFences === 'function' ? hasActiveNavFences : null;
      view.hasActiveNavFencesFn = checkActive;
      view._isNavBlockedKeyFn = isNavBlockedKey;
      view.isNavBlocked = (p: Vec3Like | null | undefined) => {
        if (!p) return false;
        if (checkActive && !checkActive()) return false;
        const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
        return Boolean(isNavBlockedKey(`${fx},${fy},${fz}`, { x: fx, y: fy, z: fz }));
      };
      const base = this;
      const fastAtXYZ = (x: number, y: number, z: number, colHint: WorldColumnCacheHint | null = null): TerrainCellDesc => {
        const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
        if ((!checkActive || checkActive()) && isNavBlockedKey(`${fx},${fy},${fz}`, { x: fx, y: fy, z: fz })) {
          return base.describeFenced();
        }
        return typeof base._atKnown === 'function' ? base._atKnown(fx, fy, fz, colHint) : base.atXYZ(fx, fy, fz, colHint);
      };
      const ownAt = (p: Vec3Like, colHint: WorldColumnCacheHint | null = null): TerrainCellDesc => fastAtXYZ(p.x, p.y, p.z, colHint);
      view.at = ownAt;
      view._atPaired = ownAt;
      view._fenceOverrideAt = ownAt;
      view._atXYZ = fastAtXYZ;
      view.atXYZ = function (x: number, y: number, z: number, colHint: WorldColumnCacheHint | null = null): TerrainCellDesc {
        if (this.at === ownAt) return fastAtXYZ(x, y, z, colHint);
        if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z, colHint);
        return this.at({ x, y, z }, colHint);
      };
    }
    if (isWriteFencedKey) {
      view.isWriteFenced = (p: Vec3Like | null | undefined) => {
        if (!p) return false;
        const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
        return Boolean(isWriteFencedKey(`${fx},${fy},${fz}`, { x: fx, y: fy, z: fz }));
      };
    }
    view.fenced = (p: Vec3Like | null | undefined) => view.isWriteFenced(p) || view.isNavBlocked(p);
    return view;
  }

  withoutWriteFences(excludedKeys: string | Set<string> | null | undefined): TerrainView {
    if (!excludedKeys) return this;
    const owk = typeof excludedKeys === 'string' ? excludedKeys : null;
    return this.withFenceOverrides({
      isWriteFencedKey: owk
        ? (k: string, c?: Vec3Like) => (k === owk ? false : Boolean(this.isWriteFenced?.(c)))
        : (k: string, c?: Vec3Like) => (excludedKeys instanceof Set && excludedKeys.has(k) ? false : Boolean(this.isWriteFenced?.(c))),
    });
  }

  describe(block: RawBlockInput | string | null | undefined): TerrainCellDesc {
    if (block == null) return unloaded;
    if (typeof block === 'string') {
      let cached = this.named.get(block);
      if (!cached) {
        cached = this.describe({ name: block });
        this.named.set(block, cached);
      }
      return cached;
    }
    if (block.fenced === true) return fenced;
    const name = block.name ?? block.rawName ?? block.state ??
      (typeof block.stateId === 'number' ? this.data.blocksByStateId[block.stateId]?.name : undefined);
    if (!name) return unloaded;
    const def = this.data.blocksByName[name];
    const minState = def?.minStateId;
    const maxState = def?.maxStateId;
    let id = block.stateId;
    // Actual Mineflayer blocks already carry the canonical registry state.
    // Position, world identity and inferred authorization never enter this cache.
    if (def && typeof minState === 'number' && typeof maxState === 'number' && typeof id === 'number' && Number.isInteger(id) && id >= minState && id <= maxState && !block.properties) {
      const table = this.data.blockCollisionShapes;
      const ids = table.blocks[name];
      const shapeId = Array.isArray(ids) ? ids[id - minState] : ids;
      const shapes = shapeId !== undefined ? table.shapes[shapeId] : undefined;
      if (!block.shapes || block.shapes === shapes) return this.state(def, id);
    }
    const supplied = block.properties ?? block.getProperties?.();
    if (def && !(typeof minState === 'number' && typeof maxState === 'number' && typeof id === 'number' && id >= minState && id <= maxState)) id = def.defaultState;
    let properties: BlockPropertiesMap = def && typeof id === 'number' ? blockProperties(def, id) : {};
    if (supplied) {
      Object.assign(properties, supplied);
      if (def) {
        const resolvedId = stateFor(def, properties);
        if (resolvedId != null) {
          id = resolvedId;
          properties = blockProperties(def, id);
        }
      }
    }
    if (def && typeof id === 'number' && !block.shapes) return this.state(def, id);
    const table = this.data.blockCollisionShapes;
    const ids = table.blocks[name];
    const shapeId = Array.isArray(ids) && typeof minState === 'number' && typeof id === 'number' ? ids[id - minState] : (!Array.isArray(ids) ? ids : undefined);
    const shapes = block.shapes ?? (shapeId !== undefined ? table.shapes[shapeId] : undefined) ??
      (block.boundingBox === 'empty' || /^(flowing_water|flowing_lava)$/.test(name) ? [] : cube);
    return this.classify(name, id ?? null, properties, shapes, def);
  }

  classify(
    name: string,
    id: number | null,
    properties: BlockPropertiesMap,
    rawShapes: readonly ShapeBox[],
    def: McBlockDef | undefined,
  ): TerrainCellDesc {
    const shapes: readonly ShapeBox[] = Object.freeze(rawShapes.map((s) => Object.freeze([...s])));
    const maxY = shapes.reduce((h, s) => Math.max(h, s[4]), 0);
    const isLava = isLavaBlockName(name);
    const isWaterVolume = isWaterBlockName(name) && !shapes.length;
    const isWaterlogged = isWaterloggedState(properties);
    const isPortal = name === 'nether_portal' || name === 'end_portal' || name === 'end_gateway';
    const isSculkSensor = name === 'sculk_sensor' || name === 'calibrated_sculk_sensor' || name === 'sculk_shrieker';
    const isHazard = isLava || FIRE_BLOCKS.has(name) || isPortal ||
      /^(magma_block|cactus|sweet_berry_bush|powder_snow|wither_rose|cobweb)$/.test(name) ||
      (name.endsWith('campfire') && properties.lit !== false);
    const isWoodenDoorLike = wood.test(name);
    const isFullBlock = shapes.length === 1 && shapes[0].every((v, i) => v === cube[0][i]);
    // A narrow upright panel or a 1.5-high wall is not a landing surface.
    const isPointedDripstone = name === 'pointed_dripstone';
    const isSolidFloor = !isHazard && !isPointedDripstone && maxY > 0 && maxY <= 1 && shapes.some((s) => s[4] === maxY &&
      s[0] <= 0.5 && s[3] >= 0.5 && s[2] <= 0.5 && s[5] >= 0.5) && !name.endsWith('_fence_gate');
    const isReplaceable = REPLACEABLE_BLOCKS.has(name) ||
      (name === 'snow' && (properties.layers == null || Number(properties.layers) <= 1));
    return Object.freeze({
      loaded: true,
      fenced: false,
      name,
      stateId: id,
      properties: Object.freeze(properties),
      shapes,
      minY: shapes.length ? Math.min(...shapes.map((s) => s[1])) : 0,
      maxY,
      isFullBlock,
      isSolidFloor,
      isAir: isAirBlockName(name),
      isReplaceable,
      isWater: isWaterVolume || isWaterlogged,
      isWaterVolume,
      isWaterlogged,
      isLava,
      isHazard,
      isPortal,
      isSculkSensor,
      isPointedDripstone,
      isIce: /^(ice|packed_ice|blue_ice|frosted_ice)$/.test(name),
      isFalling: isFallingBlockName(name),
      diggable: def?.diggable === true,
      hardness: def?.hardness ?? null,
      harvestTools: def?.harvestTools && Object.freeze(Object.keys(def.harvestTools).map(Number)),
      isClimbable: isClimbableName(name),
      isWoodenDoorLike,
      isFoliageObstacle: name.endsWith('_leaves'),
      isSoftCover:
        /^(grass|tall_grass|fern|large_fern|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|.*_tulip)$/.test(name) ||
        (name === 'snow' && properties.layers === 1),
    });
  }

  _getWorld(): WorldLike | null {
    const src = this.source;
    if (!src || Object.hasOwn(src, 'rawBlock') || src.cells instanceof Map || src.session?.bot?.cells instanceof Map) return null;
    const world = src.world ?? src.session?.bot?.world ??
      ((typeof src.getLoadedColumn === 'function' || typeof src.getColumn === 'function') ? src : null);
    if (!world || !this.data?.blocksByStateId) return null;
    if (typeof world.getLoadedColumn !== 'function' && typeof world.async?.getLoadedColumn !== 'function' && typeof world.getColumn !== 'function' && !world.columns) return null;
    return world;
  }

  _atKnown(x: number, y: number, z: number, colHint: WorldColumnCacheHint | null = null): TerrainCellDesc {
    const world = this._getWorld();
    if (world) {
      const minY = this.source?.game?.minY ?? this.source?.session?.bot?.game?.minY ?? DEFAULT_MIN_Y;
      const height = this.source?.game?.height ?? this.source?.session?.bot?.game?.height ?? DEFAULT_WORLD_HEIGHT;
      const stateId = readColumnStateId(world, x, y, z, minY, height, colHint);
      if (stateId === null) return unloaded;
      if (stateId !== undefined) {
        const cached = this.states.get(stateId);
        if (cached) return cached;
        const def = this.data.blocksByStateId[stateId];
        return def ? this.state(def, stateId) : unloaded;
      }
    }
    const p = new Vec3(x, y, z);
    return this.describe(this.source.rawBlock ? this.source.rawBlock(p) : this.source.blockAt?.(p, false));
  }

  atXYZ(x: number, y: number, z: number, colHint: WorldColumnCacheHint | null = null): TerrainCellDesc {
    if (this._atPaired === this.at && this._atXYZ) {
      return this._atXYZ(x, y, z, colHint);
    }
    if (this.at !== TerrainView.prototype.at) {
      return this.at({ x, y, z }, colHint);
    }
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    if (this.isNavBlockedFn || this.isCellUncertain || this.isNavBlocked !== TerrainView.prototype.isNavBlocked) {
      if ((!this.hasActiveNavFencesFn || this.hasActiveNavFencesFn()) && this.isNavBlocked({ x: fx, y: fy, z: fz })) {
        return fenced;
      }
    }
    return this._atKnown(fx, fy, fz, colHint);
  }

  at(pos: Vec3Like, colHint: WorldColumnCacheHint | null = null): TerrainCellDesc {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    if (this.isNavBlockedFn || this.isCellUncertain || this.isNavBlocked !== TerrainView.prototype.isNavBlocked) {
      if ((!this.hasActiveNavFencesFn || this.hasActiveNavFencesFn()) && this.isNavBlocked({ x, y, z })) return fenced;
    }
    return this._atKnown(x, y, z, colHint);
  }

  // A search snapshot is disposable. Lookahead and execution always start with fresh reads.
  cached(): TerrainView {
    const hasCustomAt = this.at !== TerrainView.prototype.at && this.at !== this._fenceOverrideAt;
    const world = hasCustomAt ? null : this._getWorld();
    const snapMinY = world ? (this.source?.game?.minY ?? this.source?.session?.bot?.game?.minY ?? DEFAULT_MIN_Y) : DEFAULT_MIN_Y;
    const snapHeight = world ? (this.source?.game?.height ?? this.source?.session?.bot?.game?.height ?? DEFAULT_WORLD_HEIGHT) : DEFAULT_WORLD_HEIGHT;
    const states = this.states;
    const blocksByStateId = this.data?.blocksByStateId;
    const persistent = hasCustomAt || world === null ? null : (this.subchunkCache ?? (this.subchunkCache = new SubchunkCache(this._maxSubchunks)));
    const cache = persistent ?? new SubchunkCache(this._maxSubchunks);
    const isPersistent = Boolean(persistent);
    const secIdx = hasCustomAt ? null : this._getSectionIndex();
    const hasSubchunkRev = Boolean(secIdx && (typeof secIdx.ensureSubchunkRev === 'function' || typeof secIdx.getSubchunkRev === 'function'));
    const getRev = hasSubchunkRev
      ? (cx: number, secY: number, cz: number) => (secIdx!.clearEpoch ? secIdx!.clearEpoch * 4294967296 : 0) + (secIdx!.ensureSubchunkRev ? secIdx!.ensureSubchunkRev(cx, secY, cz) : secIdx!.getSubchunkRev!(cx, secY, cz))
      : secIdx
        ? (cx: number, _secY: number, cz: number) => (secIdx.clearEpoch ? secIdx.clearEpoch * 4294967296 : 0) + (secIdx.ensureColumnRev ? secIdx.ensureColumnRev(cx, cz) : secIdx.getColumnRev(cx, cz))
        : (cx: number, secY: number, cz: number) => this._ensureLocalSubchunkRev(cx, secY, cz);
    const peekRev = hasSubchunkRev
      ? (cx: number, secY: number, cz: number) => (secIdx!.clearEpoch ? secIdx!.clearEpoch * 4294967296 : 0) + (secIdx!.getSubchunkRev ? secIdx!.getSubchunkRev(cx, secY, cz) : secIdx!.ensureSubchunkRev!(cx, secY, cz))
      : secIdx
        ? (cx: number, _secY: number, cz: number) => (secIdx.clearEpoch ? secIdx.clearEpoch * 4294967296 : 0) + secIdx.getColumnRev(cx, cz)
        : (cx: number, secY: number, cz: number) => this._peekLocalSubchunkRev(cx, secY, cz);
    const columns = new Set<string>(), loadedColumns = new Set<string>(), unloadedColumns = new Set<string>();
    const readStatesMap = new Map<number | string, Uint16Array>();
    const colHint: WorldColumnCacheHint = { cx: null, cz: null, col: null };
    let hot: { cx: number; secY: number; cz: number; ck: string; entry: SubchunkEntry; readStates: Uint16Array } | null = null;
    const view: TerrainView = Object.create(this);
    const hasNavFence = Boolean(
      !hasCustomAt && (
        this.isNavBlockedFn ||
        this.isCellUncertain ||
        this._isNavBlockedKeyFn ||
        this.isNavBlocked !== TerrainView.prototype.isNavBlocked
      ),
    );
    const hasActiveNavFences = this.hasActiveNavFencesFn;
    const directNavKeyFn = this._isNavBlockedKeyFn ?? (this.isNavBlocked === TerrainView.prototype.isNavBlocked ? (this.isNavBlockedFn ?? this.isCellUncertain) : null);
    const customRead = hasCustomAt
      ? (this._atPaired === this.at && this._atXYZ
        ? (x: number, y: number, z: number) => this._atXYZ!(x, y, z)
        : (x: number, y: number, z: number) => this.at({ x, y, z }))
      : null;
    const getHot = (cx: number, secY: number, cz: number) => {
      if (hot && hot.cx === cx && hot.secY === secY && hot.cz === cz && hot.entry.rev >= 0 && peekRev(cx, secY, cz) === hot.entry.rev) {
        return hot;
      }
      const rev = getRev(cx, secY, cz);
      const sk = subchunkKey(cx, secY, cz);
      const entry = cache.getOrCreate(cx, secY, cz, rev, sk);
      let readStates = readStatesMap.get(sk);
      if (!readStates) {
        readStates = new Uint16Array(4096);
        readStatesMap.set(sk, readStates);
      }
      const ck = (hot && hot.cx === cx && hot.cz === cz) ? hot.ck : `${cx},${cz}`;
      hot = { cx, secY, cz, ck, entry, readStates };
      return hot;
    };
    const markRead = (h: { cx: number; cz: number; ck: string; readStates: Uint16Array }, idx: number, v: TerrainCellDesc) => {
      if (h.readStates[idx] === 0) {
        h.readStates[idx] = (v.loaded && !v.fenced && typeof v.stateId === 'number' && v.stateId >= 0 && v.stateId < 65534)
          ? v.stateId + 1
          : 65535;
        const ck = h.ck;
        columns.add(ck);
        if (v.loaded) {
          loadedColumns.add(ck);
          unloadedColumns.delete(ck);
        } else if (!world || !getLoadedColumn(world, h.cx, h.cz)) {
          if (!loadedColumns.has(ck)) unloadedColumns.add(ck);
        }
      }
    };
    const readKnown = (x: number, y: number, z: number): TerrainCellDesc => {
      if (customRead) return customRead(x, y, z);
      if (world) {
        const stateId = readColumnStateId(world, x, y, z, snapMinY, snapHeight, colHint);
        if (stateId === null) return unloaded;
        if (stateId !== undefined) {
          const cached = states.get(stateId);
          if (cached) return cached;
          const def = blocksByStateId[stateId];
          return def ? this.state(def, stateId) : unloaded;
        }
      }
      const p = new Vec3(x, y, z);
      return this.describe(this.source.rawBlock ? this.source.rawBlock(p) : this.source.blockAt?.(p, false));
    };
    const fastAtXYZ = (px: number, py: number, pz: number): TerrainCellDesc => {
      const x = Math.floor(px), y = Math.floor(py), z = Math.floor(pz);
      const cx = x >> 4, secY = y >> 4, cz = z >> 4;
      const idx = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);
      const h = getHot(cx, secY, cz);
      if (hasNavFence && (!hasActiveNavFences || hasActiveNavFences())) {
        const blocked = directNavKeyFn
          ? Boolean(directNavKeyFn(`${x},${y},${z}`, { x, y, z }))
          : this.isNavBlocked({ x, y, z });
        if (blocked) {
          markRead(h, idx, fenced);
          return fenced;
        }
      }
      const prevState = h.readStates[idx];
      if (prevState >= 1 && prevState < 65535) {
        const snapDesc = states.get(prevState - 1);
        if (snapDesc) {
          cache.hits++;
          return snapDesc;
        }
      }
      if ((h.entry.flags[idx] & SC_BIT_CACHED) !== 0) {
        cache.hits++;
        const cachedDesc = h.entry.descs[idx] ?? unloaded;
        markRead(h, idx, cachedDesc);
        return cachedDesc;
      }
      cache.misses++;
      const v = readKnown(x, y, z);
      if (!isPersistent || !v.fenced) {
        h.entry.descs[idx] = v;
        h.entry.flags[idx] = computeSubchunkFlags(v);
      }
      markRead(h, idx, v);
      return v;
    };
    const ownAt = (p: Vec3Like): TerrainCellDesc => fastAtXYZ(p.x, p.y, p.z);
    view.at = ownAt;
    view._atPaired = ownAt;
    view._atXYZ = fastAtXYZ;
    view.atXYZ = function (x: number, y: number, z: number): TerrainCellDesc {
      if (this.at === ownAt) return fastAtXYZ(x, y, z);
      if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z);
      return this.at({ x, y, z });
    };
    view.loadedColumns = loadedColumns;
    view.unloadedColumns = unloadedColumns;
    view._isCachedSnapshot = true;
    view._snapSurfaceCache = new Map();
    view.subchunkCache = cache;
    view.hasRead = (p: Vec3Like) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const cx = x >> 4, secY = y >> 4, cz = z >> 4;
      const idx = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);
      const rs = (hot && hot.cx === cx && hot.secY === secY && hot.cz === cz)
        ? hot.readStates
        : readStatesMap.get(subchunkKey(cx, secY, cz));
      return rs ? rs[idx] !== 0 : false;
    };
    view.readStateId = (p: Vec3Like): number | null => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const cx = x >> 4, secY = y >> 4, cz = z >> 4;
      const idx = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);
      const rs = (hot && hot.cx === cx && hot.secY === secY && hot.cz === cz)
        ? hot.readStates
        : readStatesMap.get(subchunkKey(cx, secY, cz));
      const val = rs ? rs[idx] : 0;
      return val >= 1 && val < 65535 ? val - 1 : null;
    };
    view.hasReadColumn = (p: Vec2XZLike) => columns.has(`${Math.floor(p.x) >> 4},${Math.floor(p.z) >> 4}`);
    return view;
  }

  withChanges(changes: TrackedChangesLike | null | undefined): TerrainView {
    if (!changes?.size) return this;
    const view: TerrainView = Object.create(this);
    view._hasEdits = true;
    const changedCols = new Set<string>(this._changedCols ?? []);
    if (changes._changedCols) {
      for (const ck of changes._changedCols) changedCols.add(ck);
    } else {
      for (const k of changes.keys()) {
        const first = k.indexOf(','), last = k.lastIndexOf(',');
        if (first > 0 && last > first) changedCols.add(`${k.slice(0, first)},${k.slice(last + 1)}`);
      }
    }
    view._changedCols = changedCols;
    let trackedSize = changes.size;
    let aabb: ChangesAabb | null = changes._aabb ?? computeChangesAabb(changes);
    const hasGetXYZ = typeof changes.getXYZ === 'function';
    const base = this;
    const fastAtXYZ = (x: number, y: number, z: number): TerrainCellDesc => {
      const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
      if (changes.size !== trackedSize) {
        trackedSize = changes.size;
        aabb = changes._aabb ?? computeChangesAabb(changes);
      }
      if (!aabb || (fx >= aabb.minX && fx <= aabb.maxX && fy >= aabb.minY && fy <= aabb.maxY && fz >= aabb.minZ && fz <= aabb.maxZ)) {
        const hit = hasGetXYZ ? changes.getXYZ!(fx, fy, fz) : changes.get(`${fx},${fy},${fz}`);
        if (hit !== undefined) return hit;
      }
      return base.atXYZ(fx, fy, fz);
    };
    const ownAt = (p: Vec3Like): TerrainCellDesc => fastAtXYZ(p.x, p.y, p.z);
    view.at = ownAt;
    view._atPaired = ownAt;
    view._atXYZ = fastAtXYZ;
    view.atXYZ = function (x: number, y: number, z: number): TerrainCellDesc {
      if (this.at === ownAt) return fastAtXYZ(x, y, z);
      if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z);
      return this.at({ x, y, z });
    };
    return view;
  }

  // Cells contributing a collision to an axis-aligned swept player box.
  obstacles(box: ShapeBox): NavObstacleHit[] {
    const hits: NavObstacleHit[] = [];
    const x0 = Math.floor(box[0] + eps), x1 = box[3] - eps;
    const z0 = Math.floor(box[2] + eps), z1 = box[5] - eps;
    const y0 = Math.floor(box[1] + eps) - 1, y1 = box[4] - eps;
    const b0 = box[0], b1 = box[1], b2 = box[2], b3 = box[3], b4 = box[4], b5 = box[5];
    for (let x = x0; x < x1; x++)
      for (let z = z0; z < z1; z++)
        for (let y = y0; y < y1; y++) {
          const b = this.atXYZ(x, y, z);
          if (b.loaded && !b.fenced && b.name === 'scaffolding') continue;
          const boxes = !b.loaded || b.fenced || b.isHazard ? cube : b.shapes;
          for (let i = 0; i < boxes.length; i++) {
            const s = boxes[i];
            if (b0 < x + s[3] - eps && b3 > x + s[0] + eps &&
              b1 < y + s[4] - eps && b4 > y + s[1] + eps && b2 < z + s[5] - eps && b5 > z + s[2] + eps) {
              hits.push({ pos: { x, y, z }, b });
              break;
            }
          }
        }
    return hits;
  }

  hasObstacleInBounds(b0: number, b1: number, b2: number, b3: number, b4: number, b5: number): boolean {
    const x0 = Math.floor(b0 + eps), x1 = b3 - eps;
    const z0 = Math.floor(b2 + eps), z1 = b5 - eps;
    const y0 = Math.floor(b1 + eps) - 1, y1 = b4 - eps;
    for (let x = x0; x < x1; x++)
      for (let z = z0; z < z1; z++)
        for (let y = y0; y < y1; y++) {
          const b = this.atXYZ(x, y, z);
          if (b.loaded && !b.fenced && b.name === 'scaffolding') continue;
          const boxes = !b.loaded || b.fenced || b.isHazard ? cube : b.shapes;
          for (let i = 0; i < boxes.length; i++) {
            const s = boxes[i];
            if (b0 < x + s[3] - eps && b3 > x + s[0] + eps &&
              b1 < y + s[4] - eps && b4 > y + s[1] + eps && b2 < z + s[5] - eps && b5 > z + s[2] + eps) {
              return true;
            }
          }
        }
    return false;
  }

  bodyBox(p: Vec3Like, surfaceY = p.y): Aabb6 {
    const px = p.x + 0.5, pz = p.z + 0.5;
    return [px - 0.3, surfaceY, pz - 0.3, px + 0.3, surfaceY + 1.8, pz + 0.3];
  }

  bodyBoxAt(p: Vec3Like, width = 0.6, height = 1.8, pad?: Partial<Vec3Like>): Aabb6 {
    const half = width / 2;
    const px = pad?.x ?? 0, py = pad?.y ?? 0, pz = pad?.z ?? 0;
    return [p.x - half - px, p.y, p.z - half - pz, p.x + half + px, p.y + height + py, p.z + half + pz];
  }

  hasBodyClearanceXYZ(x: number, y: number, z: number, surfaceY = y): boolean {
    const px = x + 0.5, pz = z + 0.5;
    return !this.hasObstacleInBounds(px - 0.3, surfaceY, pz - 0.3, px + 0.3, surfaceY + 1.8, pz + 0.3);
  }

  hasBodyClearance(pos: Vec3Like, surfaceY = pos.y): boolean {
    const px = pos.x + 0.5, pz = pos.z + 0.5;
    return !this.hasObstacleInBounds(px - 0.3, surfaceY, pz - 0.3, px + 0.3, surfaceY + 1.8, pz + 0.3);
  }

  surfaceAtXYZ(px: number, py: number, pz: number): number | null {
    const b0 = this.atXYZ(px, py, pz);
    const h0 = py + b0.maxY;
    if (b0.isSolidFloor && Math.floor(h0 + eps) === py && this.hasBodyClearanceXYZ(px, py, pz, h0)) return h0;
    const b1 = this.atXYZ(px, py - 1, pz);
    const h1 = py - 1 + b1.maxY;
    if (b1.isSolidFloor && Math.floor(h1 + eps) === py && this.hasBodyClearanceXYZ(px, py, pz, h1)) return h1;
    return null;
  }

  surfaceAt(pos: Vec3Like): number | null {
    return this.surfaceAtXYZ(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  }

  transitionBoxes(from: Vec3Like, to: Vec3Like): [Aabb6, Aabb6] {
    const h = Math.max(from.y, to.y), a = this.bodyBox(from, h), b = this.bodyBox(to, h);
    const span: Aabb6 = [
      a[0] < b[0] ? a[0] : b[0], a[1] < b[1] ? a[1] : b[1], a[2] < b[2] ? a[2] : b[2],
      a[3] > b[3] ? a[3] : b[3], a[4] > b[4] ? a[4] : b[4], a[5] > b[5] ? a[5] : b[5],
    ];
    const low = from.y < to.y ? from : to, vertical = this.bodyBox(low);
    vertical[4] = h + 1.8;
    return [span, vertical];
  }

  canStepBetween(from: Vec3Like, to: Vec3Like, { jump = true, maxDropDown = 3 }: { jump?: boolean; maxDropDown?: number } = {}): boolean {
    const dy = to.y - from.y;
    return dy <= (jump ? 1.25 : 0.6) + eps && dy >= -maxDropDown &&
      this.transitionBoxes(from, to).every((box) => !this.obstacles(box).length);
  }

  waterSurface(p: Vec3Like): number | null {
    const cx = Math.floor(p.x), cy = Math.floor(p.y), cz = Math.floor(p.z);
    const b = this.atXYZ(cx, cy, cz);
    if (!b.isWater) return null;
    const level = Number(b.properties.level ?? 0);
    return cy + (this.atXYZ(cx, cy + 1, cz).isWater ? 1 : (8 - (level >= 8 ? 0 : level)) / 9);
  }

  // An open, still source cell. Check the local flow gradient, including a
  // drop into a lower water neighbour. Waterlogged shapes and bubble columns
  // are not landing media even if their fluid level happens to be zero.
  stillWater(pos: Vec3Like): boolean {
    const px = Math.floor(pos.x), py = Math.floor(pos.y), pz = Math.floor(pos.z);
    const b = this.atXYZ(px, py, pz);
    if (!b.isWaterVolume || b.name !== 'water' || b.properties.level !== 0) return false;
    for (let i = 0; i < sides.length; i++) {
      const qx = px + sides[i][0], qz = pz + sides[i][1];
      const n = this.atXYZ(qx, py, qz);
      if (!n.loaded || n.fenced || n.isHazard || n.isPointedDripstone) return false;
      if (n.isWater) {
        if (!(n.isWaterVolume && n.name === 'water' && n.properties.level === 0)) return false;
        continue;
      }
      const below = this.atXYZ(qx, py - 1, qz);
      if (!below.loaded || below.isHazard || below.isPointedDripstone || below.isWater) return false;
    }
    return true;
  }

  breathable(p: Vec3Like): boolean {
    const b = this.atXYZ(p.x, p.y, p.z), surface = this.waterSurface(p);
    if (!b.loaded || b.fenced || b.isHazard || b.isFullBlock) return false;
    if (b.name === 'bubble_column') return true;
    return surface === null || p.y >= surface;
  }

  clearRay(a: Vec3Like | null | undefined, b: Vec3Like | null | undefined, pad?: Partial<Vec3Like>): boolean {
    if (!a || !b || ![a.x, a.y, a.z, b.x, b.y, b.z].every(Number.isFinite)) return false;
    // Interaction rays are short (<=4.5). Include protrusions from the voxel below.
    if (distance(a, b) <= 4.5) {
      const lo = (k: AxisKey) => Math.floor(Math.min(a[k] - (pad?.[k] ?? 0), b[k]));
      const hi = (k: AxisKey) => Math.floor(Math.max(a[k] + (pad?.[k] ?? 0), b[k]));
      for (let x = lo('x'); x <= hi('x'); x++)
        for (let z = lo('z'); z <= hi('z'); z++)
          for (let y = lo('y') - 1; y <= hi('y'); y++) {
            const v = this.atXYZ(x, y, z);
            if ((v.loaded ? v.shapes : cube).some((s) => rayHits(a, b, s.map((n, i) => n + [x, y, z][i % 3]), pad))) return false;
          }
      return true;
    }
    const padRadius = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.ceil(v) : 0);
    const rx = padRadius(pad?.x), ry = padRadius(pad?.y), rz = padRadius(pad?.z);
    const seen = new Set<string>();
    const hitVoxel = (vx: number, vy: number, vz: number) => {
      const k = `${vx},${vy},${vz}`;
      if (seen.has(k)) return false;
      seen.add(k);
      const v = this.atXYZ(vx, vy, vz);
      return (v.loaded ? v.shapes : cube).some((s) => rayHits(a, b, s.map((n, i) => n + [vx, vy, vz][i % 3]), pad));
    };
    const visit = (cx: number, cy: number, cz: number) => {
      if (!rx && !ry && !rz) return !(hitVoxel(cx, cy, cz) || hitVoxel(cx, cy - 1, cz));
      for (let dx = -rx; dx <= rx; dx++)
        for (let dz = -rz; dz <= rz; dz++)
          for (let dy = -ry - 1; dy <= ry; dy++)
            if (hitVoxel(cx + dx, cy + dy, cz + dz)) return false;
      return true;
    };
    let x = Math.floor(a.x), y = Math.floor(a.y), z = Math.floor(a.z);
    const endX = Math.floor(b.x), endY = Math.floor(b.y), endZ = Math.floor(b.z);
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const initAxis = (start: number, cur: number, end: number, delta: number) => {
      if (delta === 0 || cur === end) return { step: 0, tMax: Infinity, tDelta: Infinity };
      if (delta > 0) return { step: 1, tMax: (cur + 1 - start) / delta, tDelta: 1 / delta };
      return { step: -1, tMax: (start - cur) / -delta, tDelta: 1 / -delta };
    };
    const ax = initAxis(a.x, x, endX, dx), ay = initAxis(a.y, y, endY, dy), az = initAxis(a.z, z, endZ, dz);
    let tMaxX = ax.tMax, tMaxY = ay.tMax, tMaxZ = az.tMax;
    const maxSteps = Math.abs(endX - x) + Math.abs(endY - y) + Math.abs(endZ - z) + 4;
    for (let step = 0; step <= maxSteps; step++) {
      if (!visit(x, y, z)) return false;
      if (x === endX && y === endY && z === endZ) break;
      if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
        if (!Number.isFinite(tMaxX)) break;
        x += ax.step;
        tMaxX = x === endX ? Infinity : (ax.step > 0 ? (x + 1 - a.x) / dx : (a.x - x) / -dx);
      } else if (tMaxY <= tMaxZ) {
        if (!Number.isFinite(tMaxY)) break;
        y += ay.step;
        tMaxY = y === endY ? Infinity : (ay.step > 0 ? (y + 1 - a.y) / dy : (a.y - y) / -dy);
      } else {
        if (!Number.isFinite(tMaxZ)) break;
        z += az.step;
        tMaxZ = z === endZ ? Infinity : (az.step > 0 ? (z + 1 - a.z) / dz : (a.z - z) / -dz);
      }
    }
    return true;
  }
}
