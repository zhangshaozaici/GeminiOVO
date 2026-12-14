import { Vec3 } from 'vec3';
import { ALL_BED_BLOCKS, ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT, enumerateIntersectingSections, sectionCoord, sectionKey } from './sphere-aabb.js';
import {
  SectionIndex,
  decodeBlockProperties,
  getLoadedColumn,
  getRegistryTables,
  readColumnStateId,
  readSectionStateId,
} from './section-index.js';
import {
  isBlockFaceOccluding,
  isBlockFaceOpen,
  makeClusterDryPicker,
  makeClusterDryPickerWalk,
  makeExposureChecker,
  tagExposureMatches,
  tagExposureMatchesAsync,
} from './exposure-filter.js';
import {
  BoundedMatchHeap, clusterMatches, clusterMatchesAsync, createClusterEarlyExitTracker,
  hasReusableClusterGroups, materializeClusterGroups, materializeClusterGroupsAsync,
  shouldEarlyExitClustersAsync, shouldEarlyExitClustersSync, type ClusterEarlyExitTracker,
} from './cluster-search.js';
import { createQueryTurn, QueryTurn } from './query-turn.js';
import type {
  BlockDefLike,
  BlockLike,
  BlockMatch,
  BotLike,
  BoxPaletteEntry,
  ChunkColumnLike,
  ClusterMatch,
  ColumnLookupHint,
  DirectObservedBlock,
  ExposedCheckFn,
  ExposedHookFn,
  ExposedOnlyMode,
  FindBlocksOptions,
  IntVec3,
  McDataLike,
  MockCellValue,
  ObserveBlocksOptions,
  ObserveBlocksResult,
  ObserveBoxOptions,
  ObserveBoxResult,
  OperationContextLike,
  QueryCoverage,
  RegistryTables,
  ScanStats,
  SectionCoordEntry,
  SectionIndexEntry,
  SnapshotCell,
  SnapshotScopeInput,
  UncertainCellFn,
  Vec3Like,
  WorldLike,
  WorldQueryOptions,
  WorldQuerySnapshot,
} from './types.js';

export * from './sphere-aabb.js';
export * from './section-index.js';
export * from './tool-snapshot.js';
export * from './threat-sample.js';
export type * from './types.js';

export type WorldQueryResult = Array<BlockMatch | ClusterMatch> & {
  coverage?: QueryCoverage;
};

type DirectCellResult =
  | { state: 'unloaded' | 'uncertain' }
  | { state: 'known'; block: string; properties?: Readonly<Record<string, unknown>> };

interface QuerySpec {
  origin: Vec3Like;
  radius: number;
  limit: number;
  exposedOnly: ExposedOnlyMode;
  cluster: boolean;
  props: Readonly<Record<string, unknown>> | null;
  yMin: number;
  yMax: number;
  worldMinY: number;
  worldMaxY: number;
  tables: RegistryTables;
  wantedIds: Set<number>;
  wantedNamesById: Map<number, string>;
  wantedStateIds: Set<number> | null;
  wantedHasAir: boolean;
  names: string[];
}

interface ExposedCandidate {
  block: string;
  bx: number;
  by: number;
  bz: number;
  distSq: number;
  distance: number;
}

const aliases = new Map(Object.entries({ cave_air: 'air', void_air: 'air', flowing_water: 'water', flowing_lava: 'lava' }));
const normalizeName = (name: string): string => aliases.get(name) ?? name;
const cellKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;
const MAX_WORLD_COORD = 30_000_000;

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

function expandSingleTag(tag: string, blocksByName: Readonly<Record<string, unknown>> | null): readonly string[] {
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
            n === 'stripped_bamboo_block',
        )
      : [];
    return names.length ? names : DEFAULT_LOGS;
  }
  if (tag === '#fluids') return DEFAULT_FLUIDS;
  if (tag === '#stations') {
    if (!blocksByName) return DEFAULT_STATIONS;
    const seen = new Set<string>(DEFAULT_STATIONS);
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
function expandBlockPatterns(
  patterns: Iterable<string>,
  blocksByName: Readonly<Record<string, unknown>> | null = null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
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

function matchingStateIdsForProps(
  def: BlockDefLike | null | undefined,
  props: Readonly<Record<string, unknown>>,
): number[] | null {
  const entries = Object.entries(props);
  if (!entries.length) return null;
  if (!def || typeof def.minStateId !== 'number' || !Number.isInteger(def.minStateId)) return [];
  const states = Array.isArray(def.states) ? def.states : [];
  if (!states.length) return [];

  const stateByName = new Map(states.map((s) => [s.name, s]));
  for (const [k] of entries) {
    if (!stateByName.has(k)) return [];
  }

  const out: number[] = [];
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

function matchesPropsMap(
  expected: Readonly<Record<string, unknown>> | null | undefined,
  actual: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!expected) return true;
  if (!actual) return false;
  for (const [k, v] of Object.entries(expected)) {
    if (actual[k] !== v) return false;
  }
  return true;
}

function unwrapColumnEntry(entry: unknown): ChunkColumnLike | null {
  if (!entry || typeof entry !== 'object') return null;
  if ('column' in entry) {
    const wrapped = (entry as { column?: unknown }).column;
    if (wrapped && typeof wrapped === 'object') return wrapped as ChunkColumnLike;
  }
  return entry as ChunkColumnLike;
}

function resolveWorldBounds(
  bot: BotLike | null | undefined,
  origin: Vec3Like,
  radius: number,
): { worldMinY: number; worldMaxY: number } {
  const gameMinY = bot?.game?.minY;
  const gameHeight = bot?.game?.height;
  let worldMinY = typeof gameMinY === 'number' && Number.isFinite(gameMinY) ? gameMinY : DEFAULT_MIN_Y;
  let worldMaxY = worldMinY + (typeof gameHeight === 'number' && Number.isFinite(gameHeight) ? gameHeight : DEFAULT_WORLD_HEIGHT) - 1;

  const world = bot?.world;
  if (!world || radius < 0) {
    return { worldMinY, worldMaxY };
  }

  let colMin = Infinity;
  let colMax = -Infinity;
  let inspectedAny = false;
  let hasNegativeSections = false;
  const inspectColumn = (rawCol: unknown) => {
    if (!rawCol || typeof rawCol !== 'object') return;
    const col = rawCol as ChunkColumnLike;
    inspectedAny = true;
    const cMinY = typeof col.minY === 'number' && Number.isFinite(col.minY) ? col.minY : null;
    const cHeight = typeof col.worldHeight === 'number' && Number.isFinite(col.worldHeight)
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
  const lookupColumn = (cx: number, cz: number): unknown => {
    if (hasColGetter) return getLoadedColumn(world, cx, cz);
    if (colMap instanceof Map) return colMap.get(`${cx},${cz}`) ?? null;
    if (colMap && typeof colMap === 'object') {
      return (colMap as Readonly<Record<string, unknown>>)[`${cx},${cz}`] ?? null;
    }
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
    const staleNoColMin = hasNegativeSections && (!(typeof gameMinY === 'number' && Number.isFinite(gameMinY)) || gameMinY === 0) && colMin === Infinity;
    if (staleNoColMin || (chunkCount > 256 && !inspectedAny)) {
      if (colMap instanceof Map) {
        for (const col of colMap.values()) inspectColumn(col);
      } else if (colMap && typeof colMap === 'object') {
        const recordMap = colMap as Readonly<Record<string, unknown>>;
        for (const key in recordMap) {
          if (Object.hasOwn(recordMap, key)) inspectColumn(recordMap[key]);
        }
      } else if (typeof world.getColumns === 'function') {
        for (const entry of world.getColumns()) {
          inspectColumn(unwrapColumnEntry(entry));
        }
      }
    }
  } else if (typeof world.getColumns === 'function') {
    for (const entry of world.getColumns()) {
      inspectColumn(unwrapColumnEntry(entry));
    }
  }

  if (colMin < worldMinY) worldMinY = colMin;
  if (colMax > worldMaxY) worldMaxY = colMax;
  return { worldMinY, worldMaxY };
}

function asVec3Like(val: unknown): Vec3Like | null {
  if (!val || typeof val !== 'object') return null;
  const v = val as Partial<Vec3Like>;
  if (typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number') {
    return { x: v.x, y: v.y, z: v.z };
  }
  return null;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Section-indexed, palette-skipping world query engine with incremental O(1) patching,
 * snapshot certainty ('known' | 'unloaded' | 'uncertain'), rich block/tag/props/cluster search,
 * direct section block/box observation, and cooperative yielding.
 */
export class WorldQuery {
  declare _bot: BotLike | null;
  declare _getBot: () => BotLike | null | undefined;
  declare mcData: McDataLike | null;
  declare _rawBlock: ((pos: IntVec3) => BlockLike | null | undefined) | null;
  declare _isExposedHook: ExposedHookFn | null;
  declare _isCellUncertain: UncertainCellFn | null;
  declare _getEpoch: () => number;
  declare _getDimension: () => string;
  declare sectionIndex: SectionIndex;
  declare _boundDimension: string | null;
  declare _boundEpoch: number | null;

  constructor({
    bot = null,
    getBot = null,
    mcData = null,
    rawBlock = null,
    isExposed = null,
    isCellUncertain = null,
    getEpoch = () => 0,
    getDimension,
    maxCachedSections = 2048,
  }: WorldQueryOptions = {}) {
    this._bot = bot;
    this._getBot = getBot ?? (() => this._bot);
    this.mcData = mcData;
    this._rawBlock = rawBlock;
    this._isExposedHook = isExposed;
    this._isCellUncertain = isCellUncertain;
    this._getEpoch = getEpoch;
    this._getDimension = getDimension ?? (() => this._getBot()?.game?.dimension ?? 'overworld');
    this.sectionIndex = new SectionIndex({ maxSections: maxCachedSections });
    this._boundDimension = null;
    this._boundEpoch = null;
  }

  get sectionRev(): number {
    this._syncScope();
    return this.sectionIndex.rev;
  }

  getColumnRev(cx: number, cz: number): number {
    this._syncScope();
    return this.sectionIndex.getColumnRev(cx, cz);
  }

  ensureColumnRev(cx: number, cz: number): number {
    this._syncScope();
    return this.sectionIndex.ensureColumnRev(cx, cz);
  }

  localSectionRev(pos: Vec3Like | null | undefined, chunkRadius = 1): number {
    this._syncScope();
    return this.sectionIndex.getLocalRev(pos, chunkRadius);
  }

  _tables(bot: BotLike | null | undefined): RegistryTables {
    return getRegistryTables(
      bot?.registry?.blocksByStateId,
      bot?.registry?.blocksByName ?? this.mcData?.blocksByName,
      this.mcData,
    );
  }

  _syncScope(): { epoch: number; dimension: string } {
    const epoch = this._getEpoch();
    const dimension = this._getDimension();
    if (epoch !== this._boundEpoch || dimension !== this._boundDimension) {
      const hadScope = this._boundEpoch !== null || this._boundDimension !== null;
      this._boundEpoch = epoch;
      this._boundDimension = dimension;
      if (hadScope) this.sectionIndex.clear();
    }
    return { epoch, dimension };
  }

  /**
   * Patches a single changed block inside the cached section index in O(1).
   * Accepts `(pos, stateId)` or `(x, y, z, stateId)`.
   */
  patchPos(pos: Vec3Like | null | undefined, newStateId: number | null | undefined): boolean;
  patchPos(x: number, y: number, z: number, newStateId: number | null | undefined): boolean;
  patchPos(
    xOrPos: Vec3Like | number | null | undefined,
    yOrStateId: number | null | undefined,
    z: number | undefined = undefined,
    newStateId: number | null | undefined = undefined,
  ): boolean {
    this._syncScope();
    const bot = this._getBot();
    const tables = this._tables(bot);
    if (xOrPos && typeof xOrPos === 'object') {
      return this.sectionIndex.patchPos(xOrPos, yOrStateId, tables);
    }
    if (typeof xOrPos !== 'number' || typeof yOrStateId !== 'number' || typeof z !== 'number') {
      return false;
    }
    return this.sectionIndex.patchPos(xOrPos, yOrStateId, z, newStateId, tables);
  }

  invalidatePos(pos: Vec3Like | null | undefined, newStateId: number | null | undefined = undefined): boolean {
    this._syncScope();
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

  invalidateSection(sx: number, sy: number, sz: number): boolean {
    this._syncScope();
    return this.sectionIndex.invalidateSection(sx, sy, sz);
  }

  invalidateColumn(cx: number, cz: number, opts: { retire?: boolean } | undefined = undefined): boolean {
    this._syncScope();
    let retire = opts?.retire;
    if (retire === undefined) {
      const world = this._getBot()?.world ?? null;
      if (world) {
        retire = !getLoadedColumn(world, cx, cz);
      }
    }
    return this.sectionIndex.invalidateColumn(cx, cz, { retire: Boolean(retire) });
  }

  clear(): void {
    this.sectionIndex.clear();
  }

  /**
   * Captures a scoped WorldQuery snapshot where readCell(pos) distinguishes:
   * 'known' | 'unloaded' | 'uncertain'.
   */
  snapshot(scope: SnapshotScopeInput = {}): WorldQuerySnapshot {
    const liveScope = this._syncScope();
    const snapEpoch = scope?.epoch ?? liveScope.epoch;
    const snapDimension = scope?.dimension ?? liveScope.dimension;
    const sectionRev = this.sectionIndex.rev;
    const resolvedScope = {
      ...(scope && typeof scope === 'object' ? scope : {}),
      epoch: snapEpoch,
      dimension: snapDimension,
    };

    const emptyCell = (pos: IntVec3 | null, reason: string | null = null): SnapshotCell => ({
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

    const readCell = (pos: Vec3Like | null | undefined): SnapshotCell => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        return emptyCell(null);
      }
      const floored: IntVec3 = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
      const cur = this._syncScope();
      if (cur.epoch !== snapEpoch || cur.dimension !== snapDimension) {
        return emptyCell(floored, 'scope_stale');
      }

      const bot = this._getBot();
      const raw = this._rawBlock ? this._rawBlock(floored) : this._readRawBlock(bot, floored);
      if (!raw || !raw.name) return emptyCell(floored);

      const k = cellKey(floored.x, floored.y, floored.z);
      const uncertain = Boolean(this._isCellUncertain?.(k, floored));
      const blockName = normalizeName(raw.name);
      const status: 'known' | 'uncertain' = uncertain ? 'uncertain' : 'known';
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

  _readRawBlock(bot: BotLike | null | undefined, floored: IntVec3): BlockLike | null {
    if (!bot) return null;
    if (bot.world) {
      const col = getLoadedColumn(bot.world, sectionCoord(floored.x), sectionCoord(floored.z));
      if (!col) return null;
      const minY = col.minY ?? bot.game?.minY ?? DEFAULT_MIN_Y;
      const height = col.worldHeight ?? bot.game?.height ?? DEFAULT_WORLD_HEIGHT;
      if (floored.y < minY || floored.y >= minY + height) return null;
      if (typeof bot.blockAt === 'function') {
        return bot.blockAt(new Vec3(floored.x, floored.y, floored.z), false) ?? null;
      }
      if (typeof col.getBlockStateId === 'function') {
        const stateId = col.getBlockStateId({ x: floored.x & 15, y: floored.y, z: floored.z & 15 });
        const def = bot.registry?.blocksByStateId?.[stateId] ?? this.mcData?.blocksByStateId?.[stateId];
        if (!def) return null;
        return { name: def.name, type: def.id, stateId, position: floored, boundingBox: def.boundingBox };
      }
    }
    if (typeof bot.blockAt === 'function') {
      return bot.blockAt(new Vec3(floored.x, floored.y, floored.z), false) ?? null;
    }
    return null;
  }

  _readDirectCell(
    bot: BotLike | null | undefined,
    tables: RegistryTables,
    x: number,
    y: number,
    z: number,
    includeProps: boolean,
    cachedColState: ColumnLookupHint | null = null,
  ): DirectCellResult {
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
        cachedColState,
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

    const pos: IntVec3 = { x, y, z };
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
  observeBlocks(
    opts: ObserveBlocksOptions | Record<string, unknown> = {},
    ctx: OperationContextLike | null = null,
  ): ObserveBlocksResult {
    ctx?.guard?.();
    const rawOpts = opts as ObserveBlocksOptions;
    const positions = rawOpts?.positions;
    if (!Array.isArray(positions) || positions.length < 1 || positions.length > 128) {
      throw new ContractError(E.BAD_ARGUMENT, 'Param "positions" must contain 1..128 positions.', {
        details: { wholeCallNotSent: true },
      });
    }
    const maxDistance = typeof rawOpts?.maxDistance === 'number' ? rawOpts.maxDistance : 48;
    const includeProps = Boolean(rawOpts?.includeProps);
    const scope = this._syncScope();
    const bot = this._getBot();
    const originCell = this._requireOriginCell(rawOpts, bot, 'observeBlocks');
    const normalizedPositions = new Array<IntVec3>(positions.length);
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      if (
        !p ||
        typeof p.x !== 'number' || !Number.isSafeInteger(p.x) ||
        typeof p.y !== 'number' || !Number.isSafeInteger(p.y) ||
        typeof p.z !== 'number' || !Number.isSafeInteger(p.z)
      ) {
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
    const blocks = new Array<DirectObservedBlock>(normalizedPositions.length);
    for (let i = 0; i < normalizedPositions.length; i++) {
      const pos = normalizedPositions[i];
      const cell = this._readDirectCell(bot, tables, pos.x, pos.y, pos.z, includeProps);
      blocks[i] = cell.state === 'known'
        ? (includeProps ? { pos, state: 'known', block: cell.block, properties: cell.properties } : { pos, state: 'known', block: cell.block })
        : { pos, state: cell.state };
    }

    return { epoch: scope.epoch, dimension: scope.dimension, blocks };
  }

  _requireOriginCell(
    opts: { origin?: Vec3Like | null } | null | undefined,
    bot: BotLike | null | undefined,
    methodName: string,
  ): IntVec3 {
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
  observeBox(
    opts: ObserveBoxOptions | Record<string, unknown> = {},
    ctx: OperationContextLike | null = null,
  ): ObserveBoxResult {
    ctx?.guard?.();
    const rawOpts = opts as ObserveBoxOptions;
    const min = rawOpts?.min;
    const max = rawOpts?.max;
    if (
      !min || !max ||
      typeof min.x !== 'number' || !Number.isSafeInteger(min.x) ||
      typeof min.y !== 'number' || !Number.isSafeInteger(min.y) ||
      typeof min.z !== 'number' || !Number.isSafeInteger(min.z) ||
      typeof max.x !== 'number' || !Number.isSafeInteger(max.x) ||
      typeof max.y !== 'number' || !Number.isSafeInteger(max.y) ||
      typeof max.z !== 'number' || !Number.isSafeInteger(max.z)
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
    const size: IntVec3 = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    const volume = size.x * size.y * size.z;
    if (volume < 1 || volume > 4096) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box volume must be in 1..4096 cells.', {
        details: { wholeCallNotSent: true },
      });
    }

    const maxDistance = typeof rawOpts?.maxDistance === 'number' ? rawOpts.maxDistance : 48;
    const includeProps = Boolean(rawOpts?.includeProps);
    const scope = this._syncScope();
    const bot = this._getBot();
    const originCell = this._requireOriginCell(rawOpts, bot, 'observeBox');
    const fx = Math.abs(min.x - originCell.x) >= Math.abs(max.x - originCell.x) ? min.x : max.x;
    const fy = Math.abs(min.y - originCell.y) >= Math.abs(max.y - originCell.y) ? min.y : max.y;
    const fz = Math.abs(min.z - originCell.z) >= Math.abs(max.z - originCell.z) ? min.z : max.z;
    if (Math.hypot(fx - originCell.x, fy - originCell.y, fz - originCell.z) > maxDistance) {
      throw new ContractError(E.BAD_ARGUMENT, `Requested box extends beyond ${maxDistance}-block observation range.`, {
        details: { wholeCallNotSent: true, min: { x: min.x, y: min.y, z: min.z }, max: { x: max.x, y: max.y, z: max.z } },
      });
    }

    const tables = this._tables(bot);
    const palette: BoxPaletteEntry[] = [];
    const paletteMap = new Map<string, number>();
    const rle: Array<[number, number]> = [];
    let complete = true;
    const colCache: ColumnLookupHint = { cx: null, cz: null, col: null };
    const internPalette = (key: string, entry: BoxPaletteEntry): number => {
      let idx = paletteMap.get(key);
      if (idx === undefined) {
        idx = palette.length;
        palette.push(entry);
        paletteMap.set(key, idx);
      }
      return idx;
    };

    const getPaletteIdx = (cell: DirectCellResult): number => {
      if (cell.state !== 'known') {
        complete = false;
        const sentinel = cell.state === 'uncertain' ? 'uncertain' : 'unloaded';
        return internPalette(`\0${sentinel}`, includeProps ? { block: sentinel, props: null } : sentinel);
      }
      if (!includeProps) return internPalette(cell.block, cell.block);
      const cellProps = cell.properties ?? {};
      const propKeys = Object.keys(cellProps).sort();
      const key = propKeys.length
        ? `${cell.block}|${propKeys.map((k) => `${k}=${cellProps[k]}`).join(',')}`
        : cell.block;
      return internPalette(key, { block: cell.block, props: cellProps });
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

  _resolveQuerySpec(opts: FindBlocksOptions | Record<string, unknown> | null | undefined, bot: BotLike | null | undefined): QuerySpec | null {
    const rawOpts = (opts ?? {}) as FindBlocksOptions;
    const rawPatterns: string[] = [];
    if (typeof rawOpts.name === 'string' && rawOpts.name.length) rawPatterns.push(rawOpts.name);
    if (typeof rawOpts.block === 'string' && rawOpts.block.length) rawPatterns.push(rawOpts.block);
    const list = rawOpts.names ?? rawOpts.blocks ?? rawOpts.types;
    if (list && (Array.isArray(list) || list instanceof Set)) {
      for (const n of list) {
        if (typeof n === 'string' && n.length) rawPatterns.push(n);
      }
    }

    const originRaw = asVec3Like(rawOpts.origin) ?? asVec3Like(bot?.entity?.position);
    if (!originRaw || !Number.isFinite(originRaw.x) || !Number.isFinite(originRaw.y) || !Number.isFinite(originRaw.z)) {
      return null;
    }
    const tables = this._tables(bot);
    const names = expandBlockPatterns(rawPatterns, tables.blocksByName ?? this.mcData?.blocksByName ?? null);
    const origin: Vec3Like = { x: originRaw.x, y: originRaw.y, z: originRaw.z };
    const radius = rawOpts.radius ?? 24;
    this._assertQueryBounds(origin, radius);
    const limit = rawOpts.limit === undefined ? 16 : rawOpts.limit === null ? Infinity : rawOpts.limit;
    const exposedOnly: ExposedOnlyMode = rawOpts.exposedOnly === 'open_face' || rawOpts.exposedOnly === 'open_air'
      ? rawOpts.exposedOnly : Boolean(rawOpts.exposedOnly);
    const cluster = Boolean(rawOpts.cluster);
    const props = isRecord(rawOpts.props) ? rawOpts.props : null;

    const { worldMinY, worldMaxY } = resolveWorldBounds(bot, origin, radius);
    const yMin = rawOpts.yMin !== undefined ? Math.max(worldMinY, rawOpts.yMin) : worldMinY;
    const yMax = rawOpts.yMax !== undefined ? Math.min(worldMaxY, rawOpts.yMax) : worldMaxY;

    const wantedIds = new Set<number>();
    const wantedNamesById = new Map<number, string>();
    const wantedStateIds = props ? new Set<number>() : null;
    for (const name of names) {
      const def = tables.blocksByName[name] ?? this.mcData?.blocksByName?.[name];
      const id = def?.id;
      if (def && typeof id === 'number' && Number.isInteger(id) && id >= 0) {
        if (props) {
          const matchingSids = matchingStateIdsForProps(def, props);
          if (!matchingSids || matchingSids.length === 0) continue;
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

  _isBlockFaceOccluding(b: BlockLike | null | undefined, tables: RegistryTables): boolean {
    return isBlockFaceOccluding(b, tables, this.mcData, matchingStateIdsForProps);
  }

  _isBlockFaceOpen(b: BlockLike | null | undefined, tables: RegistryTables, oppFaceIdx: number): boolean {
    return isBlockFaceOpen(b, tables, oppFaceIdx, this.mcData, matchingStateIdsForProps);
  }

  _makeExposureChecker(
    bot: BotLike | null | undefined,
    world: WorldLike | null | undefined,
    tables: RegistryTables,
    minY: number,
    maxY: number,
    exposedOnly: ExposedOnlyMode = true,
  ): ExposedCheckFn {
    return makeExposureChecker(bot, world, tables, minY, maxY, exposedOnly, {
      mcData: this.mcData,
      uncertainFn: this._isCellUncertain,
      isExposedHook: this._isExposedHook,
      matchingStateIdsForProps,
    });
  }

  _tagExposure<T extends BlockMatch | ClusterMatch>(
    matches: T[],
    bot: BotLike | null | undefined,
    world: WorldLike | null | undefined,
    spec: QuerySpec,
  ): T[] {
    return tagExposureMatches(matches, bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, {
      mcData: this.mcData, uncertainFn: this._isCellUncertain, matchingStateIdsForProps,
    });
  }

  _collectCandidate(
    candidates: ExposedCandidate[] | null,
    heap: BoundedMatchHeap,
    block: string,
    bx: number,
    by: number,
    bz: number,
    distSq: number,
  ): void {
    if (!heap.wouldBeatWorst(distSq, bx, by, bz, block)) return;
    const distance = Math.sqrt(distSq);
    if (candidates) {
      candidates.push({ block, bx, by, bz, distSq, distance });
    } else {
      heap.push({ block, pos: { x: bx, y: by, z: bz }, distSq, distance, x: bx, y: by, z: bz });
    }
  }

  _flushExposedCandidates(
    candidates: ExposedCandidate[] | null,
    heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null,
  ): void {
    if (!candidates?.length || !isExposed) return;
    candidates.sort((a, b) => a.distSq - b.distSq || a.bx - b.bx || a.by - b.by || a.bz - b.bz);
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!heap.wouldBeatWorst(c.distSq, c.bx, c.by, c.bz, c.block)) break;
      if (isExposed(c.bx, c.by, c.bz)) {
        heap.push({ block: c.block, pos: { x: c.bx, y: c.by, z: c.bz }, distSq: c.distSq, distance: c.distance, x: c.bx, y: c.by, z: c.bz });
      }
    }
  }

  _matchesMockProps(
    raw: MockCellValue,
    props: Readonly<Record<string, unknown>> | null,
    wantedStateIds: ReadonlySet<number> | null,
  ): boolean {
    if (!props) return true;
    if (!raw || typeof raw !== 'object') return false;
    const cellProps = raw.properties ?? raw.getProperties?.();
    if (cellProps) return matchesPropsMap(props, cellProps);
    if (raw.stateId != null) return Boolean(wantedStateIds?.has(raw.stateId));
    return false;
  }

  _scanSectionCandidates(
    entry: SectionIndexEntry,
    sx: number,
    sy: number,
    sz: number,
    spec: QuerySpec,
    heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null,
    stats: ScanStats | null = null,
  ): void {
    const { origin, radius, exposedOnly, tables, wantedIds, wantedNamesById, wantedStateIds, yMin, yMax } = spec;
    const uncertainFn = this._isCellUncertain;
    const rSq = radius * radius;
    const baseX = sx * 16;
    const baseY = sy * 16;
    const baseZ = sz * 16;
    const ox = origin.x;
    const oy = origin.y;
    const oz = origin.z;
    const candidates: ExposedCandidate[] | null = exposedOnly ? [] : null;

    if (entry.kind === 'single') {
      const entryBid = entry.blockId ?? -1;
      const entrySid = entry.stateId ?? -1;
      if (!wantedIds.has(entryBid)) return;
      if (wantedStateIds && !wantedStateIds.has(entrySid)) return;
      const block = wantedNamesById.get(entryBid) ?? tables.blockIdToName[entryBid];
      if (!block) return;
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

    const byBlockId = entry.byBlockId;
    const stateIds = entry.stateIds;
    if (!byBlockId || !stateIds) return;
    for (const bid of wantedIds) {
      const coords = byBlockId.get(bid);
      if (!coords || coords.length === 0) continue;
      const block = wantedNamesById.get(bid) ?? tables.blockIdToName[bid];
      if (!block) continue;
      for (let i = 0; i < coords.length; i++) {
        const packed = coords[i];
        if (wantedStateIds && !wantedStateIds.has(stateIds[packed])) continue;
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

  _scanMockCells(
    bot: BotLike & { cells: Map<string, MockCellValue> },
    spec: QuerySpec,
    heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null,
    stats: ScanStats | null = null,
  ): void {
    const { origin, radius, exposedOnly, names, yMin, yMax, props, wantedStateIds } = spec;
    const uncertainFn = this._isCellUncertain;
    const wanted = new Set(names);
    const rSq = radius * radius;
    const candidates: ExposedCandidate[] | null = exposedOnly ? [] : null;
    for (const [k, raw] of bot.cells) {
      const rawName = typeof raw === 'string' ? raw : raw?.name;
      if (!rawName || !wanted.has(rawName) || !this._matchesMockProps(raw, props, wantedStateIds)) continue;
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

  _scanBlockAtFallback(
    bot: BotLike & { blockAt: NonNullable<BotLike['blockAt']> },
    spec: QuerySpec,
    sections: readonly SectionCoordEntry[],
    heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null,
    stats: ScanStats | null = null,
  ): void {
    const { origin, radius, exposedOnly, names, yMin, yMax, props, wantedStateIds } = spec;
    const uncertainFn = this._isCellUncertain;
    const wanted = new Set(names);
    const rSq = radius * radius;
    const candidates: ExposedCandidate[] | null = exposedOnly ? [] : null;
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
            if (!b.name || !wanted.has(b.name) || !this._matchesMockProps(b, props, wantedStateIds)) continue;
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

  _assertQueryBounds(origin: Vec3Like | null | undefined, radius: number): void {
    if (
      !origin ||
      !Number.isFinite(origin.x) || Math.abs(origin.x) > MAX_WORLD_COORD ||
      !Number.isFinite(origin.y) || Math.abs(origin.y) > MAX_WORLD_COORD ||
      !Number.isFinite(origin.z) || Math.abs(origin.z) > MAX_WORLD_COORD
    ) {
      throw new ContractError(
        E.BAD_ARGUMENT,
        `WorldQuery origin coordinates must be in [${-MAX_WORLD_COORD}, ${MAX_WORLD_COORD}].`,
      );
    }
    if (typeof radius !== 'number' || !Number.isFinite(radius) || radius > MAX_WORLD_COORD) {
      throw new ContractError(
        E.BAD_ARGUMENT,
        `WorldQuery radius must be a finite number <= ${MAX_WORLD_COORD}.`,
      );
    }
  }

  _enumerateBoundedSections(spec: QuerySpec, minY: number, maxY: number): SectionCoordEntry[] {
    this._assertQueryBounds(spec.origin, spec.radius);
    if (spec.radius < 0) return [];
    const safeMinY = Math.max(-MAX_WORLD_COORD, Number.isFinite(minY) ? Math.floor(minY) : spec.worldMinY);
    const safeMaxY = Math.min(MAX_WORLD_COORD, Number.isFinite(maxY) ? Math.ceil(maxY) : spec.worldMaxY);
    if (safeMaxY < safeMinY) return [];
    return enumerateIntersectingSections(spec.origin, spec.radius, { minY: safeMinY, maxY: safeMaxY, centerOffset: 0.5 });
  }

  _attachCoverage<T extends BlockMatch | ClusterMatch>(out: T[], stats: ScanStats | null): T[] & { coverage?: QueryCoverage } {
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
        ...(typeof stats?.maxSyncSliceMs === 'number' ? { maxSyncSliceMs: Number(stats.maxSyncSliceMs.toFixed(3)) } : {}),
        ...(typeof stats?.yieldCount === 'number' ? { yieldCount: stats.yieldCount } : {}),
        ...(typeof stats?.computeMs === 'number' ? { computeMs: Number(stats.computeMs.toFixed(3)) } : {}),
        ...(typeof stats?.waitMs === 'number' ? { waitMs: Number(stats.waitMs.toFixed(3)) } : {}),
      },
      enumerable: false,
    });
    return out;
  }

  _canEarlyExitClusters(
    heap: BoundedMatchHeap, spec: QuerySpec, secCoord: SectionCoordEntry,
    tracker: ClusterEarlyExitTracker, remainingSections = Infinity,
  ): boolean {
    return spec.cluster && shouldEarlyExitClustersSync(heap, spec.origin, spec.limit, secCoord, tracker, remainingSections);
  }

  _scanLoadedWorldSection(
    world: WorldLike, secCoord: SectionCoordEntry, spec: QuerySpec, heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null, stats: ScanStats, clusterTracker: ClusterEarlyExitTracker,
  ): 'skip' | 'scanned' {
    const column = getLoadedColumn(world, secCoord.sx, secCoord.sz);
    if (!column) { stats.sectionsUnloaded++; return 'skip'; }
    stats.sectionsLoaded++;
    const sectionIdx = secCoord.sy - Math.floor((column.minY ?? spec.worldMinY) / 16);
    if (sectionIdx < 0 || sectionIdx >= (column.sections?.length ?? 0)) return 'skip';
    const section = column.sections?.[sectionIdx];
    if (!section || !this.sectionIndex.mightContain(
      secCoord.sx, secCoord.sy, secCoord.sz, section,
      spec.wantedIds, spec.tables, spec.wantedHasAir, spec.wantedStateIds,
    )) return 'skip';
    const entry = this.sectionIndex.getOrBuild(secCoord.sx, secCoord.sy, secCoord.sz, section, spec.tables);
    this._scanSectionCandidates(entry, secCoord.sx, secCoord.sy, secCoord.sz, spec, heap, isExposed, stats);
    if (clusterTracker.cachedGroups && heap.modCount !== clusterTracker.lastModCount) clusterTracker.cachedGroups = null;
    clusterTracker.scansSinceEval++;
    return 'scanned';
  }

  _scanWorldSection(
    world: WorldLike, secCoord: SectionCoordEntry, spec: QuerySpec, heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null, stats: ScanStats, clusterTracker: ClusterEarlyExitTracker,
    remainingSections = Infinity,
  ): 'break' | 'skip' | 'scanned' {
    if (heap.isFull() && secCoord.minDistSq > heap.worstDistSq() + 1e-9) return 'break';
    if (this._canEarlyExitClusters(heap, spec, secCoord, clusterTracker, remainingSections)) return 'break';
    return this._scanLoadedWorldSection(world, secCoord, spec, heap, isExposed, stats, clusterTracker);
  }

  _prepareMatches(heap: BoundedMatchHeap, _spec: QuerySpec, rawLimit: number): { matches: BlockMatch[]; rawTruncated: boolean } {
    const matches = heap.toSortedResults();
    const rawTruncated = Number.isFinite(rawLimit) && matches.length >= rawLimit;
    return { matches, rawTruncated };
  }

  _finalizeBlockResults(
    heap: BoundedMatchHeap,
    spec: QuerySpec,
    rawLimit: number,
    stats: ScanStats,
    bot: BotLike | null | undefined = null,
    world: WorldLike | null = null,
    clusterTracker: ClusterEarlyExitTracker | null = null,
  ): WorldQueryResult {
    const expOpts = { mcData: this.mcData, uncertainFn: this._isCellUncertain, matchingStateIdsForProps };
    if (spec.cluster && hasReusableClusterGroups(clusterTracker, heap)) {
      const rawTruncated = Number.isFinite(rawLimit) && heap.size >= rawLimit;
      const pickExposure = makeClusterDryPicker(bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, expOpts);
      return this._attachCoverage(
        this._tagExposure(materializeClusterGroups(clusterTracker.cachedGroups, spec.limit, { truncated: rawTruncated, pickExposure }), bot, world, spec),
        stats,
      );
    }
    const { matches, rawTruncated } = this._prepareMatches(heap, spec, rawLimit);
    if (!spec.cluster) return this._attachCoverage(this._tagExposure(matches, bot, world, spec), stats);
    const pickExposure = makeClusterDryPicker(bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, expOpts);
    return this._attachCoverage(
      this._tagExposure(clusterMatches(matches, spec.origin, spec.limit, { truncated: rawTruncated, pickExposure }), bot, world, spec),
      stats,
    );
  }

  async _finalizeBlockResultsAsync(
    heap: BoundedMatchHeap,
    spec: QuerySpec,
    rawLimit: number,
    stats: ScanStats,
    turn: QueryTurn,
    bot: BotLike | null | undefined = null,
    world: WorldLike | null = null,
    clusterTracker: ClusterEarlyExitTracker | null = null,
  ): Promise<WorldQueryResult> {
    if (heap.size > 0 && turn.shouldYield()) await turn.yieldNow();
    const expOpts = { mcData: this.mcData, uncertainFn: this._isCellUncertain, matchingStateIdsForProps };
    let results: Array<BlockMatch | ClusterMatch>;
    if (spec.cluster && hasReusableClusterGroups(clusterTracker, heap)) {
      const rawTruncated = Number.isFinite(rawLimit) && heap.size >= rawLimit;
      results = await materializeClusterGroupsAsync(clusterTracker.cachedGroups, spec.limit, {
        truncated: rawTruncated,
        turn,
        pickExposureWalk: makeClusterDryPickerWalk(bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, expOpts),
      });
    } else {
      const { matches, rawTruncated } = this._prepareMatches(heap, spec, rawLimit);
      if (matches.length > 0 && turn.shouldYield()) await turn.yieldNow();
      results = spec.cluster
        ? await clusterMatchesAsync(matches, spec.origin, spec.limit, {
            truncated: rawTruncated,
            turn,
            pickExposureWalk: makeClusterDryPickerWalk(bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, expOpts),
          })
        : matches;
    }
    const tagged = await tagExposureMatchesAsync(results, bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, turn, expOpts);
    Object.assign(stats, turn.finish());
    return this._attachCoverage(tagged, stats);
  }

  _initWorldScan(bot: BotLike | null | undefined, spec: QuerySpec, world: WorldLike | null): {
    rawLimit: number;
    heap: BoundedMatchHeap;
    isExposed: ExposedCheckFn | null;
    clusterTracker: ClusterEarlyExitTracker;
  } {
    const rawLimit = spec.cluster ? 8192 : spec.limit;
    const heap = new BoundedMatchHeap(rawLimit);
    const isExposed = spec.exposedOnly
      ? this._makeExposureChecker(bot, world, spec.tables, spec.worldMinY, spec.worldMaxY, spec.exposedOnly)
      : null;
    const clusterTracker = createClusterEarlyExitTracker();
    return { rawLimit, heap, isExposed, clusterTracker };
  }

  _scanNoWorld(
    rawOpts: FindBlocksOptions,
    bot: BotLike | null | undefined,
    spec: QuerySpec,
    heap: BoundedMatchHeap,
    isExposed: ExposedCheckFn | null,
    stats: ScanStats,
  ): boolean {
    if (bot && bot.cells instanceof Map) {
      this._scanMockCells(bot as BotLike & { cells: Map<string, MockCellValue> }, spec, heap, isExposed, stats);
      return true;
    }
    if (bot && typeof bot.blockAt === 'function') {
      const boundMinY = rawOpts?.yMin !== undefined ? spec.yMin : (bot?.game?.minY ?? Math.floor(spec.origin.y - 0.5 - spec.radius));
      const boundMaxY = rawOpts?.yMax !== undefined
        ? spec.yMax + 1
        : (bot?.game?.height != null ? boundMinY + bot.game.height : Math.ceil(spec.origin.y - 0.5 + spec.radius) + 1);
      const sections = this._enumerateBoundedSections(spec, boundMinY, boundMaxY);
      this._scanBlockAtFallback(bot as BotLike & { blockAt: NonNullable<BotLike['blockAt']> }, spec, sections, heap, isExposed, stats);
      return true;
    }
    return false;
  }

  /**
   * Synchronous section-indexed block query for backwards-compatible callers.
   */
  findBlocksSync(opts: FindBlocksOptions | Record<string, unknown> = {}): WorldQueryResult {
    this._syncScope();
    const rawOpts = opts as FindBlocksOptions;
    const bot = this._getBot(), spec = this._resolveQuerySpec(rawOpts, bot);
    const stats: ScanStats = { sectionsLoaded: 0, sectionsUnloaded: 0, uncertainSkipped: 0 };
    if (!spec || spec.wantedIds.size === 0 || spec.limit <= 0 || spec.radius < 0 || spec.yMin > spec.yMax) {
      return this._attachCoverage<BlockMatch>([], stats);
    }
    const world = bot?.world ?? null;
    const { rawLimit, heap, isExposed, clusterTracker } = this._initWorldScan(bot, spec, world);
    if (!world) {
      return this._scanNoWorld(rawOpts, bot, spec, heap, isExposed, stats)
        ? this._finalizeBlockResults(heap, spec, rawLimit, stats, bot, world)
        : this._attachCoverage<BlockMatch>([], stats);
    }
    const sections = this._enumerateBoundedSections(spec, spec.yMin, spec.yMax + 1);
    for (let i = 0; i < sections.length; i++) {
      if (this._scanWorldSection(world, sections[i], spec, heap, isExposed, stats, clusterTracker, sections.length - i) === 'break') break;
    }
    return this._finalizeBlockResults(heap, spec, rawLimit, stats, bot, world, clusterTracker);
  }

  /**
   * Cooperative async section-indexed block query yielding via `setImmediate`
   * on large scans so physics and reflex ticks are not starved.
   */
  async findBlocks(opts: FindBlocksOptions | Record<string, unknown> = {}, ctx: OperationContextLike | null = null): Promise<WorldQueryResult> {
    const rawOpts = opts as FindBlocksOptions;
    const { turn } = createQueryTurn(ctx, () => this._syncScope(), rawOpts?.yieldBudgetMs ?? 4);
    const bot = this._getBot(), spec = this._resolveQuerySpec(rawOpts, bot);
    const stats: ScanStats = { sectionsLoaded: 0, sectionsUnloaded: 0, uncertainSkipped: 0 };
    if (!spec || spec.wantedIds.size === 0 || spec.limit <= 0 || spec.radius < 0 || spec.yMin > spec.yMax) {
      Object.assign(stats, turn.finish());
      return this._attachCoverage<BlockMatch>([], stats);
    }
    const world = bot?.world ?? null;
    const { rawLimit, heap, isExposed, clusterTracker } = this._initWorldScan(bot, spec, world);
    if (!world) {
      if (!this._scanNoWorld(rawOpts, bot, spec, heap, isExposed, stats)) {
        Object.assign(stats, turn.finish());
        return this._attachCoverage<BlockMatch>([], stats);
      }
      return this._finalizeBlockResultsAsync(heap, spec, rawLimit, stats, turn, bot, world);
    }
    const sections = this._enumerateBoundedSections(spec, spec.yMin, spec.yMax + 1);
    const yieldSections = Math.max(1, rawOpts?.yieldSections ?? 24);
    const yieldSkippedSections = Math.max(yieldSections * 4, 64);
    if (sections.length > 0 && turn.shouldYield()) await turn.yieldNow();
    let scannedInSlice = 0, visitedInSlice = 0;

    for (let i = 0; i < sections.length; i++) {
      const secCoord = sections[i];
      if (heap.isFull() && secCoord.minDistSq > heap.worstDistSq() + 1e-9) break;
      if (spec.cluster && await shouldEarlyExitClustersAsync(heap, spec.origin, spec.limit, secCoord, clusterTracker, sections.length - i, turn)) {
        break;
      }
      const outcome = this._scanLoadedWorldSection(world, secCoord, spec, heap, isExposed, stats, clusterTracker);
      visitedInSlice++;
      if (outcome === 'scanned') scannedInSlice++;
      if (i + 1 < sections.length && (scannedInSlice >= yieldSections || visitedInSlice >= yieldSkippedSections || turn.shouldYield())) {
        await turn.yieldNow();
        scannedInSlice = 0; visitedInSlice = 0;
      }
    }
    return this._finalizeBlockResultsAsync(heap, spec, rawLimit, stats, turn, bot, world, clusterTracker);
  }
}
