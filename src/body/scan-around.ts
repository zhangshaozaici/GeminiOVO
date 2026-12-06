import { validateCapabilityArgs } from '../contracts/index.js';
import { TerrainView, isClimbableName } from './navigation/terrain.js';
import type { McDataLike, TerrainCellDesc, TerrainSourceLike, Vec3Like } from './navigation/types.js';
import { DEFAULT_MIN_Y, sectionCoord } from './world-query/sphere-aabb.js';
import { getLoadedColumn } from './world-query/section-index.js';
import { BLOCK_TAGS } from './world-query/index.js';
import type { ChunkColumnLike, DirtyRangeResult, UncertainCellFn, WorldLike } from './world-query/types.js';

export const legend = Object.freeze({
  '@': 'self', '.': 'level', '^': 'step up', ',': 'step down', v: 'drop',
  '#': 'blocked', '~': 'water', '!': 'hazard', x: 'hazard buffer', T: 'tree', '?': 'unloaded',
});

type HazardKindName = 'lava' | 'fire' | 'other';
type MarkerKind = 'stations' | 'ores' | 'climbables' | 'portals' | 'doors';
type BlockName = string | null | undefined;

/** Per-column terrain classification stored in grids and the cross-call cache. */
interface WaterInfo {
  surfaceY: number;
  bedY: number | null;
  depth: number | null;
  overheadClearance: number | null;
  breathableSurface: boolean;
}

interface ColumnResult {
  baseCode: string;
  surfaceY: number;
  hazardKind: number;
  hazardY: number;
  hazardBlock: BlockName;
  markerKind: MarkerKind | null;
  markerBlock: string | null;
  markerY: number;
  depMask: number;
  waterInfo: WaterInfo | null;
}

interface ColumnMarker {
  markerKind: MarkerKind | null;
  markerBlock: string | null;
  markerY: number;
}

interface ColCacheEntry {
  colRef: ChunkColumnLike;
  colRev: number;
  clearEpoch: number;
  centerY: number;
  minY: number;
  computed: Uint8Array;
  surfaceY: Float64Array;
  baseCode: string[];
  hazardKind: Uint8Array;
  hazardY: Int16Array;
  hazardBlock: BlockName[];
  markerKind: (MarkerKind | null)[];
  markerBlock: (string | null)[];
  markerY: Int16Array;
  depMask: Uint32Array;
  waterInfo: (WaterInfo | null)[];
}

type SurfaceCacheMap = Map<string, ColCacheEntry>;

export interface CachedScanColumn {
  block: string | null;
  pos: Vec3Like;
  hazard: string | null;
  water: boolean;
}

interface ScanSectionIndexLike {
  clearEpoch?: number;
  getColumnDirtySince?(cx: number, cz: number, sinceRev: number): DirtyRangeResult;
}

interface ScanWorldQueryLike {
  sectionIndex?: ScanSectionIndexLike | null;
  ensureColumnRev?(cx: number, cz: number): number;
  getColumnRev?(cx: number, cz: number): number;
  _isCellUncertain?: UncertainCellFn | null;
}

interface ScanBotLike {
  world?: WorldLike | null;
  registry?: McDataLike | null;
  game?: { minY?: number } | null;
}

interface ScanVerifierLike {
  uncertainCells?: { size?: number; has(key: string): boolean } | null;
}

/** Structural view of the body (BodyPort / MineflayerDriver) that scanAround probes. */
export interface ScanBodyLike {
  snapshot(): { pos: Vec3Like; dimension: string; yaw?: unknown };
  worldQuery?: unknown;
  terrain?: unknown;
  verifier?: unknown;
  driver?: unknown;
  session?: unknown;
  _bot?: unknown;
  bot?: unknown;
}

export interface ScanAroundOpts {
  radius?: unknown;
  isCellUncertain?: unknown;
}

export const isSolid = (block: BlockName) => block != null && !['air', 'water', 'lava', 'fire', 'soul_fire'].includes(block);
const hazard = (block: string) => [
  'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block',
  'campfire', 'soul_campfire', 'cactus', 'sweet_berry_bush', 'powder_snow', 'pointed_dripstone',
  'wither_rose', 'cobweb', 'sculk_sensor', 'calibrated_sculk_sensor', 'sculk_shrieker',
].includes(block);
const isWaterName = (block: unknown) => block === 'water' || block === 'flowing_water';
const isTreeName = (name: BlockName) => Boolean(name && (/^.*_(?:log|stem|leaves)$/.test(name) || name === 'bamboo_block' || name === 'stripped_bamboo_block'));

function classifyHazardKind(name: BlockName): HazardKindName {
  if (!name) return 'other';
  if (name === 'lava' || name === 'flowing_lava') return 'lava';
  if (name === 'fire' || name === 'soul_fire' || name === 'magma_block' || name === 'campfire' || name === 'soul_campfire') {
    return 'fire';
  }
  return 'other';
}

const HAZARD_KIND_SYMBOL: Readonly<Record<string, string>> = Object.freeze({ lava: 'L', fire: 'F', other: '!' });
const HAZARD_CODE = Object.freeze({ none: 0, lava: 1, fire: 2, other: 3 });
const CODE_TO_KIND: Readonly<Record<number, string>> = Object.freeze({ 1: 'lava', 2: 'fire', 3: 'other' });
const SCAN_DY_MIN = -12;
const SCAN_DY_MAX = 12;
const SCAN_DY_SPAN = SCAN_DY_MAX - SCAN_DY_MIN + 1;
const SCAN_DEP_ALL = (1 << SCAN_DY_SPAN) - 1;
const SCAN_CACHE_Y_BAND = 2;
const MARKER_DY_ORDER = Object.freeze([0, 1, -1, 2, -2, 3, -3, 4, -4, -5, -6, 5, 6]);
const MAX_MARKERS_PER_CATEGORY = 16;
const MAX_HAZARD_SAMPLES = 24;

const STATION_NAMES = new Set(BLOCK_TAGS['#stations']);
const PORTAL_NAMES = new Set(['nether_portal', 'end_portal', 'end_portal_frame', 'end_gateway']);

function classifyMarkerKind(name: BlockName): MarkerKind | null {
  if (!name) return null;
  if (STATION_NAMES.has(name)) return 'stations';
  if (name.endsWith('_ore') || name === 'ancient_debris') return 'ores';
  if (isClimbableName(name)) return 'climbables';
  if (PORTAL_NAMES.has(name)) return 'portals';
  if (name.endsWith('_door') || name.endsWith('_trapdoor') || name.endsWith('_fence_gate')) return 'doors';
  return null;
}

// Per-world -> Map<"cx,cz", ColumnSurfaceCache> invalidated by column identity + WorldQuery colRev.
const worldColumnSurfaceCaches = new WeakMap<object, SurfaceCacheMap>();

function getWorldSurfaceMap(world: object): SurfaceCacheMap {
  let map = worldColumnSurfaceCaches.get(world);
  if (!map) {
    map = new Map();
    worldColumnSurfaceCaches.set(world, map);
  }
  return map;
}

function isWeakKey(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function prop(source: unknown, key: string): unknown {
  return source === null || source === undefined ? undefined : (source as Record<string, unknown>)[key];
}

// Tactical consumers reuse only already classified, revision-matched columns.
export function* cachedScanColumns(world: unknown, query: unknown, center: Vec3Like, radius: number): Generator<CachedScanColumn> {
  const map = isWeakKey(world) ? worldColumnSurfaceCaches.get(world) : undefined;
  if (!map || !query) return;
  const q = query as { getColumnRev(cx: number, cz: number): number; sectionIndex: { clearEpoch?: number } };
  for (let x=center.x-radius;x<=center.x+radius;x++) for(let z=center.z-radius;z<=center.z+radius;z++) {
    const cx=sectionCoord(x), cz=sectionCoord(z), entry=map.get(`${cx},${cz}`);
    const i=((z&15)<<4)|(x&15);
    if (!entry?.computed[i] || Math.abs(entry.centerY - center.y) > SCAN_CACHE_Y_BAND || entry.colRev!==q.getColumnRev(cx,cz) ||
        entry.clearEpoch!==q.sectionIndex.clearEpoch) continue;
    yield {block:entry.markerBlock[i],pos:{x,y:entry.markerY[i],z},
      hazard:CODE_TO_KIND[entry.hazardKind[i]]??null,water:entry.baseCode[i]==='~'};
  }
}

function isTerrainHazard(b: TerrainCellDesc) {
  return Boolean(b && !b.isPortal && (b.isHazard || b.isPointedDripstone || b.isSculkSensor));
}

function findColumnMarker(readNameAtDy: (dy: number) => BlockName, worldMinY: number, centerY: number): ColumnMarker {
  for (let i = 0; i < MARKER_DY_ORDER.length; i++) {
    const dy = MARKER_DY_ORDER[i];
    const wy = centerY + dy;
    if (wy < worldMinY) continue;
    const name = readNameAtDy(dy);
    const kind = classifyMarkerKind(name);
    if (kind) {
      return { markerKind: kind, markerBlock: name ?? null, markerY: wy };
    }
  }
  return { markerKind: null, markerBlock: null, markerY: centerY };
}

function inspectWaterColumn(terrain: TerrainView, x: number, waterStartY: number, z: number, worldMinY = -Infinity): WaterInfo {
  let topWaterY = waterStartY;
  const maxProbeY = waterStartY + 16;
  for (let y = waterStartY + 1; y <= maxProbeY; y++) {
    const b = terrain.at({ x, y, z });
    if (!b.loaded || !b.isWater) break;
    topWaterY = y;
  }
  const surfaceRaw = terrain.waterSurface({ x, y: topWaterY, z });
  const above1 = terrain.at({ x, y: topWaterY + 1, z });
  let surfaceY = surfaceRaw ?? NaN;
  let overheadClearance: number | null = null;
  if (above1.loaded) {
    overheadClearance = 0;
    for (let oy = 1; oy <= 4; oy++) {
      const ob = terrain.at({ x, y: topWaterY + oy, z });
      if (!ob.loaded || ob.fenced || ob.isHazard || ob.isWater || ob.isFullBlock || ob.shapes.length > 0) break;
      overheadClearance++;
    }
  } else {
    surfaceY = NaN;
  }

  let bedY: number | null = null;
  const minProbeY = Math.max(worldMinY, waterStartY - 16);
  for (let y = waterStartY; y >= minProbeY; y--) {
    const b = terrain.at({ x, y, z });
    if (!b.loaded) {
      bedY = NaN;
      break;
    }
    if (b.isSolidFloor) {
      bedY = y + b.maxY;
      break;
    }
    if (!b.isWaterVolume) {
      bedY = null;
      break;
    }
  }

  const depth = Number.isFinite(surfaceY) && Number.isFinite(bedY) ? Math.max(0, surfaceY - (bedY as number)) : null;
  const breathableSurface = Boolean(Number.isFinite(surfaceY) && overheadClearance != null && overheadClearance >= 1);
  return { surfaceY, bedY, depth, overheadClearance, breathableSurface };
}

function classifyColumnTerrain(terrain: TerrainView, x: number, centerY: number, z: number, worldMinY = -Infinity): ColumnResult {
  const cellsByDy = new Array<TerrainCellDesc | undefined>(SCAN_DY_SPAN);
  let depMask = 0;
  const markDy = (dy: number) => {
    if (dy >= SCAN_DY_MIN && dy <= SCAN_DY_MAX) depMask |= (1 << (dy - SCAN_DY_MIN));
  };
  const readDy = (dy: number, track = false): TerrainCellDesc => {
    if (track) markDy(dy);
    const idx = dy - SCAN_DY_MIN;
    if (idx >= 0 && idx < SCAN_DY_SPAN) {
      let cached = cellsByDy[idx];
      if (cached === undefined) {
        cached = terrain.at({ x, y: centerY + dy, z });
        cellsByDy[idx] = cached;
      }
      return cached;
    }
    return terrain.at({ x, y: centerY + dy, z });
  };
  const trackedTerrain: TerrainView = Object.create(terrain);
  trackedTerrain.at = (p: Vec3Like) => {
    const px = Math.floor(p.x);
    const py = Math.floor(p.y);
    const pz = Math.floor(p.z);
    if (px === x && pz === z) return readDy(py - centerY, true);
    return terrain.at(p);
  };

  const b0 = readDy(0, true);
  const b1 = readDy(1, true);
  const bNeg1 = readDy(-1, false);
  if (!b0.loaded || !b1.loaded || !bNeg1.loaded) {
    if (!bNeg1.loaded) markDy(-1);
    return {
      baseCode: '?',
      surfaceY: NaN,
      hazardKind: 0,
      hazardY: centerY,
      hazardBlock: null,
      markerKind: null,
      markerBlock: null,
      markerY: centerY,
      depMask,
      waterInfo: null,
    };
  }

  const marker = findColumnMarker((dy: number) => {
    const b = readDy(dy, false);
    return b && b.loaded ? b.name : null;
  }, worldMinY, centerY);

  if (isTerrainHazard(b0)) {
    return { baseCode: '!', surfaceY: NaN, hazardKind: HAZARD_CODE[classifyHazardKind(b0.name)], hazardY: centerY, hazardBlock: b0.name, ...marker, depMask, waterInfo: null };
  }
  if (b0.isWater) {
    return { baseCode: '~', surfaceY: NaN, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: inspectWaterColumn(terrain, x, centerY, z, worldMinY) };
  }
  if (isTerrainHazard(b1)) {
    return { baseCode: '!', surfaceY: NaN, hazardKind: HAZARD_CODE[classifyHazardKind(b1.name)], hazardY: centerY + 1, hazardBlock: b1.name, ...marker, depMask, waterInfo: null };
  }
  if (b1.isWater) {
    return { baseCode: '~', surfaceY: NaN, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: inspectWaterColumn(terrain, x, centerY + 1, z, worldMinY) };
  }
  if (isTreeName(b0.name) || isTreeName(b1.name)) {
    return { baseCode: 'T', surfaceY: NaN, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: null };
  }

  // Step-up (+1) and level (0) are checked BEFORE deep blocks below so buried lava
  // beneath a solid step-up/floor block never masks a walkable column.
  const hUp = trackedTerrain.surfaceAt({ x, y: centerY + 1, z });
  if (hUp !== null) {
    return { baseCode: 'S', surfaceY: hUp, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: null };
  }
  if (b0.isSolidFloor && !b1.shapes.length) {
    const b2 = readDy(2, true);
    if (b2.loaded && isTerrainHazard(b2)) {
      return { baseCode: '!', surfaceY: NaN, hazardKind: HAZARD_CODE[classifyHazardKind(b2.name)], hazardY: centerY + 2, hazardBlock: b2.name, ...marker, depMask, waterInfo: null };
    }
  }

  markDy(-1);
  const hLvl = trackedTerrain.surfaceAt({ x, y: centerY, z });
  if (hLvl !== null) {
    return { baseCode: 'S', surfaceY: hLvl, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: null };
  }

  if (!trackedTerrain.hasBodyClearance({ x, y: centerY, z }, centerY)) {
    let highSurface = NaN;
    for (let dy = 2; dy <= SCAN_DY_MAX; dy++) {
      const h = terrain.surfaceAt({ x, y: centerY + dy, z });
      if (h !== null) {
        highSurface = h;
        break;
      }
    }
    return {
      baseCode: Number.isFinite(highSurface) ? 'S' : '#',
      surfaceY: highSurface,
      hazardKind: 0,
      hazardY: centerY,
      hazardBlock: null,
      ...marker,
      depMask,
      waterInfo: null,
    };
  }

  // Column is open at [centerY, centerY + 1]; scan downward up to SCAN_DY_MIN for exposed hazards or floors.
  for (let dy = -1; dy >= SCAN_DY_MIN; dy--) {
    const wy = centerY + dy;
    if (wy < worldMinY) break;
    const bd = readDy(dy, true);
    if (!bd.loaded) {
      return {
        baseCode: '?',
        surfaceY: NaN,
        hazardKind: 0,
        hazardY: centerY,
        hazardBlock: null,
        markerKind: null,
        markerBlock: null,
        markerY: centerY,
        depMask,
        waterInfo: null,
      };
    }
    if (isTerrainHazard(bd)) {
      return { baseCode: '!', surfaceY: NaN, hazardKind: HAZARD_CODE[classifyHazardKind(bd.name)], hazardY: wy, hazardBlock: bd.name, ...marker, depMask, waterInfo: null };
    }
    if (bd.isWater) {
      return { baseCode: '~', surfaceY: NaN, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: inspectWaterColumn(terrain, x, wy, z, worldMinY) };
    }
    const hd = trackedTerrain.surfaceAt({ x, y: wy, z });
    if (hd !== null) {
      return { baseCode: 'S', surfaceY: hd, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: null };
    }
    if (bd.shapes.length > 0 && !bd.isSolidFloor && bd.name !== 'scaffolding') {
      return { baseCode: '#', surfaceY: NaN, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: null };
    }
  }

  return { baseCode: 'v', surfaceY: NaN, hazardKind: 0, hazardY: centerY, hazardBlock: null, ...marker, depMask, waterInfo: null };
}

function projectColumnChar(baseCode: string, surfaceY: number, fromY: number) {
  if (baseCode !== 'S') return baseCode;
  if (surfaceY > fromY + 1.25) return '#';
  if (surfaceY > fromY + 0.6) return '^';
  if (surfaceY < fromY - 2.0 - 1e-6) return 'v';
  if (surfaceY < fromY - 0.6) return ',';
  return '.';
}

function allocColCacheEntry(col: ChunkColumnLike, colRev: number, clearEpoch: number, centerY: number): ColCacheEntry {
  return {
    colRef: col,
    colRev,
    clearEpoch,
    centerY,
    minY: DEFAULT_MIN_Y,
    computed: new Uint8Array(256),
    surfaceY: new Float64Array(256),
    baseCode: new Array<string>(256),
    hazardKind: new Uint8Array(256),
    hazardY: new Int16Array(256),
    hazardBlock: new Array<BlockName>(256),
    markerKind: new Array<MarkerKind | null>(256),
    markerBlock: new Array<string | null>(256),
    markerY: new Int16Array(256),
    depMask: new Uint32Array(256),
    waterInfo: new Array<WaterInfo | null>(256),
  };
}

function getOrAllocColSurfaceCache(
  surfaceMap: SurfaceCacheMap,
  cx: number,
  cz: number,
  col: ChunkColumnLike,
  colRev: number,
  clearEpoch: number,
  centerY: number,
  sectionIndex: ScanSectionIndexLike | null | undefined,
): ColCacheEntry {
  const ck = `${cx},${cz}`;
  let entry = surfaceMap.get(ck);
  if (
    entry &&
    entry.colRef === col &&
    entry.clearEpoch === clearEpoch &&
    Math.abs(entry.centerY - centerY) <= SCAN_CACHE_Y_BAND
  ) {
    if (entry.colRev !== colRev) {
      const dirty = entry.colRev > 0 && typeof sectionIndex?.getColumnDirtySince === 'function'
        ? sectionIndex.getColumnDirtySince(cx, cz, entry.colRev)
        : null;
      if (dirty?.ok) {
        for (let i = 0; i < dirty.entries.length; i++) {
          entry.computed[dirty.entries[i].idx] = 0;
        }
      } else {
        entry.computed.fill(0);
      }
      entry.colRev = colRev;
      surfaceMap.delete(ck);
      surfaceMap.set(ck, entry);
    }
    return entry;
  }

  if (!entry) {
    if (surfaceMap.size >= 512) {
      const oldestKey = surfaceMap.keys().next().value;
      if (oldestKey !== undefined) surfaceMap.delete(oldestKey);
    }
    entry = allocColCacheEntry(col, colRev, clearEpoch, centerY);
    surfaceMap.set(ck, entry);
  } else {
    entry.colRef = col;
    entry.colRev = colRev;
    entry.clearEpoch = clearEpoch;
    entry.centerY = centerY;
    entry.computed.fill(0);
    surfaceMap.delete(ck);
    surfaceMap.set(ck, entry);
  }
  return entry;
}

function isColumnUncertain(isUncertain: UncertainCellFn, wx: number, anchorY: number, wz: number, depMask = SCAN_DEP_ALL) {
  for (let dy = SCAN_DY_MIN; dy <= SCAN_DY_MAX; dy++) {
    if ((depMask & (1 << (dy - SCAN_DY_MIN))) === 0) continue;
    const wy = anchorY + dy;
    if (isUncertain(`${wx},${wy},${wz}`, { x: wx, y: wy, z: wz })) {
      return true;
    }
  }
  return false;
}

interface MarkerBucketEntry {
  block: string;
  pos: Vec3Like;
  distance: number;
  distSq: number;
}

export interface NearestHazard {
  pos: Vec3Like;
  block: string;
  distance: number;
}

interface HazardCell {
  pos: Vec3Like;
  kind: string;
  symbol: string;
  block: string;
  distSq: number;
}

interface WaterColumn extends WaterInfo {
  x: number;
  z: number;
}

export function scanAround(body: ScanBodyLike, opts?: ScanAroundOpts | null) {
  const { radius } = validateCapabilityArgs('mc.observe', {
    what: 'scan',
    ...(opts?.radius !== undefined && { radius: opts.radius }),
  });
  const { pos, dimension, yaw } = body.snapshot();
  const center = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
  const n = 2 * radius + 3;

  const wq = (typeof body?.worldQuery === 'function' ? body.worldQuery() : (body?.worldQuery ?? null)) as ScanWorldQueryLike | null;
  const bot = (prop(prop(body?.driver, 'session'), 'bot') ?? prop(body?.session, 'bot') ?? body?._bot ?? body?.bot ?? null) as ScanBotLike | null;
  const world = bot?.world ?? null;
  const hasDirectWorld = Boolean(
    world &&
    (typeof world.getLoadedColumn === 'function' ||
      typeof world.async?.getLoadedColumn === 'function' ||
      typeof world.getColumn === 'function' ||
      world.columns)
  );

  const bodyTerrain = (): TerrainView | null | undefined =>
    (typeof body?.terrain === 'function' ? body.terrain() : body?.terrain) as TerrainView | null | undefined;
  const baseTerrain: TerrainView = bodyTerrain() ??
    new TerrainView(body as TerrainSourceLike, bot?.registry);
  let scanTerrain: TerrainView = baseTerrain;
  if (hasDirectWorld) {
    const colHint = { cx: null, cz: null, col: null };
    scanTerrain = Object.create(baseTerrain);
    scanTerrain.isCellUncertain = null;
    scanTerrain.at = typeof baseTerrain._atKnown === 'function'
      ? (p: Vec3Like) => baseTerrain._atKnown(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), colHint)
      : (p: Vec3Like) => baseTerrain.at(p, colHint);
  } else {
    if (baseTerrain.isCellUncertain) {
      const cleanFb: TerrainView = Object.create(baseTerrain);
      cleanFb.isCellUncertain = null;
      cleanFb.at = typeof baseTerrain._atKnown === 'function'
        ? (p: Vec3Like) => baseTerrain._atKnown(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
        : baseTerrain.at;
      scanTerrain = cleanFb.cached();
    } else {
      scanTerrain = baseTerrain.cached();
    }
  }

  const terrainUncertain = bodyTerrain()?.isCellUncertain ?? null;
  const optUncertain = typeof opts?.isCellUncertain === 'function' ? (opts.isCellUncertain as UncertainCellFn) : null;
  const verifier = body?.verifier as ScanVerifierLike | null | undefined;
  const verifierCells = verifier?.uncertainCells;
  const isUncertain: UncertainCellFn | null =
    optUncertain ??
    wq?._isCellUncertain ??
    terrainUncertain ??
    (verifierCells?.size ? (k: string) => verifierCells.has(k) : null);

  // Only persist cross-call column surface cache when backed by a live WorldQuery revision tracker.
  const canPersistColumnCache = Boolean(
    hasDirectWorld && wq && (typeof wq.ensureColumnRev === 'function' || typeof wq.getColumnRev === 'function')
  );
  const surfaceMap = canPersistColumnCache && world ? getWorldSurfaceMap(world) : null;
  const clearEpoch = canPersistColumnCache ? (wq?.sectionIndex?.clearEpoch ?? 0) : 0;
  const defaultMinY = bot?.game?.minY ?? DEFAULT_MIN_Y;
  const localColEntries = new Map<string, ColCacheEntry | null>();

  const resolveDirectColEntry = (cx: number, cz: number): ColCacheEntry | null => {
    const ck = `${cx},${cz}`;
    const known = localColEntries.get(ck);
    if (known !== undefined) return known;
    const col = getLoadedColumn(world, cx, cz);
    if (!col) {
      localColEntries.set(ck, null);
      return null;
    }
    const colRev = surfaceMap && wq
      ? (typeof wq.ensureColumnRev === 'function' ? wq.ensureColumnRev(cx, cz) : (wq.getColumnRev?.(cx, cz) ?? 0))
      : 0;
    const entry = surfaceMap && colRev > 0
      ? getOrAllocColSurfaceCache(surfaceMap, cx, cz, col, colRev, clearEpoch, center.y, wq?.sectionIndex)
      : allocColCacheEntry(col, colRev, clearEpoch, center.y);
    entry.minY = col.minY ?? defaultMinY;
    localColEntries.set(ck, entry);
    return entry;
  };

  const cells = Array.from({ length: n }, () => new Array<string>(n));
  const surfaceYsGrid = Array.from({ length: n }, () => new Float64Array(n).fill(NaN));
  const uncertainGrid = Array.from({ length: n }, () => new Uint8Array(n));
  const hazardKindsGrid = Array.from({ length: n }, () => new Uint8Array(n));
  const hazardYsGrid = Array.from({ length: n }, () => new Int16Array(n));
  const hazardBlocksGrid = Array.from({ length: n }, () => new Array<BlockName>(n));
  const markerKindsGrid = Array.from({ length: n }, () => new Array<MarkerKind | null>(n));
  const markerBlocksGrid = Array.from({ length: n }, () => new Array<string | null>(n));
  const markerYsGrid = Array.from({ length: n }, () => new Int16Array(n));
  const waterInfoGrid = Array.from({ length: n }, () => new Array<WaterInfo | null>(n));

  const storeResultToCell = (
    gz: number,
    gx: number,
    baseCode: string,
    surfaceY: number,
    hazardKind: number,
    hazardY: number,
    hazardBlock: BlockName,
    markerKind: MarkerKind | null,
    markerBlock: string | null,
    markerY: number,
    depMask: number,
    waterInfo: WaterInfo | null,
    wx: number,
    wz: number,
    anchorY: number,
  ) => {
    if (isUncertain && isColumnUncertain(isUncertain, wx, anchorY, wz, depMask)) {
      cells[gz][gx] = '?';
      uncertainGrid[gz][gx] = 1;
      return;
    }
    cells[gz][gx] = projectColumnChar(baseCode, surfaceY, pos.y);
    surfaceYsGrid[gz][gx] = surfaceY;
    hazardKindsGrid[gz][gx] = hazardKind;
    hazardYsGrid[gz][gx] = hazardY;
    hazardBlocksGrid[gz][gx] = hazardBlock;
    markerKindsGrid[gz][gx] = markerKind;
    markerBlocksGrid[gz][gx] = markerBlock;
    markerYsGrid[gz][gx] = markerY;
    waterInfoGrid[gz][gx] = waterInfo ?? null;
  };

  for (let gz = 0; gz < n; gz++) {
    const wz = center.z + gz - radius - 1;
    const cz = sectionCoord(wz);
    const lz = wz & 15;
    for (let gx = 0; gx < n; gx++) {
      const wx = center.x + gx - radius - 1;
      if (hasDirectWorld) {
        const cx = sectionCoord(wx);
        const colEntry = resolveDirectColEntry(cx, cz);
        if (!colEntry) {
          cells[gz][gx] = '?';
          continue;
        }
        const idx = (lz << 4) | (wx & 15);
        if (colEntry.computed[idx] === 0) {
          const res = classifyColumnTerrain(scanTerrain, wx, colEntry.centerY, wz, colEntry.minY);
          colEntry.baseCode[idx] = res.baseCode;
          colEntry.surfaceY[idx] = res.surfaceY;
          colEntry.hazardKind[idx] = res.hazardKind;
          colEntry.hazardY[idx] = res.hazardY;
          colEntry.hazardBlock[idx] = res.hazardBlock;
          colEntry.markerKind[idx] = res.markerKind;
          colEntry.markerBlock[idx] = res.markerBlock;
          colEntry.markerY[idx] = res.markerY;
          colEntry.depMask[idx] = res.depMask;
          colEntry.waterInfo[idx] = res.waterInfo;
          colEntry.computed[idx] = 1;
        }
        storeResultToCell(
          gz,
          gx,
          colEntry.baseCode[idx],
          colEntry.surfaceY[idx],
          colEntry.hazardKind[idx],
          colEntry.hazardY[idx],
          colEntry.hazardBlock[idx],
          colEntry.markerKind[idx],
          colEntry.markerBlock[idx],
          colEntry.markerY[idx],
          colEntry.depMask[idx],
          colEntry.waterInfo[idx],
          wx,
          wz,
          colEntry.centerY,
        );
      } else {
        const res = classifyColumnTerrain(scanTerrain, wx, center.y, wz, -Infinity);
        storeResultToCell(
          gz,
          gx,
          res.baseCode,
          res.surfaceY,
          res.hazardKind,
          res.hazardY,
          res.hazardBlock,
          res.markerKind,
          res.markerBlock,
          res.markerY,
          res.depMask,
          res.waterInfo,
          wx,
          wz,
          center.y,
        );
      }
    }
  }

  const hazardCounts: Record<string, number> = { lava: 0, fire: 0, water: 0, other: 0 };
  const nearest: Record<string, NearestHazard | null> = { lava: null, fire: null, other: null };
  const nearestDistSq: Record<string, number> = { lava: Infinity, fire: Infinity, other: Infinity };
  const hazardCells: HazardCell[] = [];
  const waterColumns = new Map<string, WaterColumn>();

  const markerBuckets: Record<MarkerKind, MarkerBucketEntry[]> = {
    stations: [],
    ores: [],
    climbables: [],
    portals: [],
    doors: [],
  };

  let loadedCells = 0;
  let unloadedCells = 0;
  let uncertainCells = 0;
  let minElevY = Infinity;
  let maxElevY = -Infinity;

  const grid = new Array<string>(2 * radius + 1);
  for (let i = 0; i < grid.length; i++) {
    let rowStr = '';
    const gz = i + 1;
    const wz = center.z + i - radius;
    for (let j = 0; j < grid.length; j++) {
      const gx = j + 1;
      const wx = center.x + j - radius;
      const c = cells[gz][gx];

      if (uncertainGrid[gz][gx] === 1) {
        uncertainCells++;
      } else if (c === '?') {
        unloadedCells++;
      } else {
        loadedCells++;
        const sy = surfaceYsGrid[gz][gx];
        if (Number.isFinite(sy)) {
          if (sy < minElevY) minElevY = sy;
          if (sy > maxElevY) maxElevY = sy;
        }
        const mKind = markerKindsGrid[gz][gx];
        if (mKind) {
          const my = markerYsGrid[gz][gx];
          const mdx = wx - center.x;
          const mdy = my - center.y;
          const mdz = wz - center.z;
          const mDistSq = mdx * mdx + mdy * mdy + mdz * mdz;
          markerBuckets[mKind].push({
            block: markerBlocksGrid[gz][gx] as string,
            pos: { x: wx, y: my, z: wz },
            distance: Math.sqrt(mDistSq),
            distSq: mDistSq,
          });
        }
      }

      if (c === '~') {
        hazardCounts.water++;
        const wi = waterInfoGrid[gz][gx];
        if (wi) {
          waterColumns.set(`${wx},${wz}`, { x: wx, z: wz, ...wi });
        }
      } else if (c === '!') {
        const kind = CODE_TO_KIND[hazardKindsGrid[gz][gx]] ?? 'other';
        const hy = hazardYsGrid[gz][gx];
        const block = hazardBlocksGrid[gz][gx] ?? kind;
        hazardCounts[kind]++;
        const dx = wx - center.x;
        const dy = hy - center.y;
        const dz = wz - center.z;
        const distSq = dx * dx + dy * dy + dz * dz;
        const hPos = { x: wx, y: hy, z: wz };
        if (distSq < nearestDistSq[kind]) {
          nearestDistSq[kind] = distSq;
          nearest[kind] = { pos: hPos, block, distance: Math.sqrt(distSq) };
        }
        hazardCells.push({ pos: hPos, kind, symbol: HAZARD_KIND_SYMBOL[kind], block, distSq });
      }

      if (i === radius && j === radius) {
        rowStr += '@';
      } else if (
        '.^,'.includes(c) &&
        (cells[i][j] === '!' || cells[i][j + 1] === '!' || cells[i][j + 2] === '!' ||
         cells[i + 1][j] === '!' || cells[i + 1][j + 1] === '!' || cells[i + 1][j + 2] === '!' ||
         cells[i + 2][j] === '!' || cells[i + 2][j + 1] === '!' || cells[i + 2][j + 2] === '!')
      ) {
        rowStr += 'x';
      } else {
        rowStr += c;
      }
    }
    grid[i] = rowStr;
  }

  hazardCells.sort((a, b) => a.distSq - b.distSq || a.pos.x - b.pos.x || a.pos.z - b.pos.z);
  const hazards = {
    counts: hazardCounts,
    nearest,
    cells: hazardCells.slice(0, MAX_HAZARD_SAMPLES).map(({ pos: p, kind, symbol, block }) => ({
      pos: p,
      kind,
      symbol,
      block,
    })),
    ...(hazardCells.length > MAX_HAZARD_SAMPLES ? { truncated: true } : {}),
  };

  const markers: Record<string, { block: string; pos: Vec3Like; distance: number }[]> = {};
  for (const cat of Object.keys(markerBuckets) as MarkerKind[]) {
    const list = markerBuckets[cat];
    list.sort(
      (a, b) =>
        a.distSq - b.distSq ||
        a.pos.x - b.pos.x ||
        a.pos.y - b.pos.y ||
        a.pos.z - b.pos.z ||
        a.block.localeCompare(b.block)
    );
    markers[cat] = list.slice(0, MAX_MARKERS_PER_CATEGORY).map(({ block, pos: mPos, distance }) => ({
      block,
      pos: mPos,
      distance,
    }));
  }

  const totalCells = grid.length * grid.length;
  const coverage = {
    totalCells,
    loadedCells,
    unloadedCells,
    uncertainCells,
    loadedRatio: totalCells > 0 ? Number((loadedCells / totalCells).toFixed(4)) : 0,
  };

  const elevationRange = {
    minY: Number.isFinite(minElevY) ? minElevY : null,
    maxY: Number.isFinite(maxElevY) ? maxElevY : null,
  };

  const out = { center, dimension, yaw, sampledAt: Date.now(), radius, grid, legend, hazards, coverage, elevationRange, markers };
  Object.defineProperty(out, 'waterMeta', {
    value: {
      columns: waterColumns,
      get: (x: number, z: number) => waterColumns.get(`${x},${z}`) ?? null,
    },
    enumerable: false,
    configurable: true,
  });
  return out;
}
