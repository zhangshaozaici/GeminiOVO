import { Vec3 } from 'vec3';
import {
  CARDINAL_FACES,
  FLUID_VOLUME_BLOCKS,
  LAVA_BLOCKS,
  VOXEL_FLAG_LAVA,
  VOXEL_FLAG_WATERLOGGED,
  VOXEL_FLAG_WATER_VOLUME,
  WATER_VOLUME_BLOCKS,
  faceCoversUnitSquare,
  readColumnStateId,
} from './section-index.js';
import type {
  BlockExposure,
  BlockExposureDetail,
  BlockLike,
  BlockMatch,
  BotLike,
  ClusterMatch,
  ClusterPickSampleFn,
  ClusterPickSampleWalkFn,
  ColumnLookupHint,
  ExposedCheckFn,
  ExposedHookFn,
  ExposedOnlyMode,
  MatchingStateIdsFn,
  McDataLike,
  QueryTurnLike,
  RegistryTables,
  UncertainCellFn,
  WorldLike,
} from './types.js';

const FACE_OFFSETS: ReadonlyArray<readonly [number, number, number]> = Object.freeze([
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
]);

const cellKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export interface ExposureFilterOptions {
  mcData?: McDataLike | null;
  uncertainFn?: UncertainCellFn | null;
  matchingStateIdsForProps?: MatchingStateIdsFn;
}

export interface ExposureCheckerOptions extends ExposureFilterOptions {
  isExposedHook?: ExposedHookFn | null;
}

export function isBlockFaceOccluding(
  b: BlockLike | null | undefined,
  tables: RegistryTables,
  mcData: McDataLike | null | undefined,
  matchingStateIdsForProps: MatchingStateIdsFn,
): boolean {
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
    const def = tables.blocksByName?.[name] ?? mcData?.blocksByName?.[name];
    if (def) {
      if (props && def.states) {
        const matched = matchingStateIdsForProps(def, props);
        if (matched && matched.length > 0 && matched[0] < occludes.length) {
          return occludes[matched[0]] === 1;
        }
      }
      if (typeof def.defaultState === 'number' && Number.isInteger(def.defaultState) && def.defaultState < occludes.length) {
        return occludes[def.defaultState] === 1;
      }
    }
  }
  return b.boundingBox === 'block' && b.transparent !== true;
}

export function isBlockFaceOpen(
  b: BlockLike | null | undefined,
  tables: RegistryTables,
  oppFaceIdx: number,
  mcData: McDataLike | null | undefined,
  matchingStateIdsForProps: MatchingStateIdsFn,
): boolean {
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
    const def = tables.blocksByName?.[name] ?? mcData?.blocksByName?.[name];
    if (def) {
      if (props && def.states) {
        const matched = matchingStateIdsForProps(def, props);
        if (matched && matched.length > 0 && solidMasks && matched[0] < solidMasks.length) {
          if ((voxelFlags[matched[0]] & VOXEL_FLAG_LAVA) !== 0) return false;
          return (solidMasks[matched[0]] & (1 << oppFaceIdx)) === 0;
        }
      }
      if (typeof def.defaultState === 'number' && Number.isInteger(def.defaultState) && solidMasks && def.defaultState < solidMasks.length) {
        if ((voxelFlags[def.defaultState] & VOXEL_FLAG_LAVA) !== 0) return false;
        return (solidMasks[def.defaultState] & (1 << oppFaceIdx)) === 0;
      }
    }
  }
  return b.boundingBox !== 'block';
}

function isWaterBlockObj(b: BlockLike | null | undefined, tables: RegistryTables | null | undefined): boolean {
  if (!b) return false;
  const name = b.name ?? b.rawName ?? null;
  if (name && WATER_VOLUME_BLOCKS.has(name)) return true;
  const props = b.properties ?? b.getProperties?.();
  if (props?.waterlogged === true) return true;
  if (b.stateId != null && tables?.blocksByStateId?.[b.stateId]) {
    const def = tables.blocksByStateId[b.stateId];
    if (def && WATER_VOLUME_BLOCKS.has(def.name)) return true;
  }
  return false;
}

/**
 * Scans all 6 cardinal neighbors to classify exposure and adjacent/overhead water signals.
 */
function classifyBlockExposureDetail(
  bot: BotLike | null | undefined,
  world: WorldLike | null | undefined,
  tables: RegistryTables,
  minY: number,
  maxY: number,
  bx: number,
  by: number,
  bz: number,
  {
    mcData = null,
    uncertainFn = null,
    matchingStateIdsForProps = () => [],
  }: ExposureFilterOptions = {},
  sharedColHint: ColumnLookupHint | null = null,
): BlockExposureDetail {
  const solidMasks = tables?.solidFaceMaskByStateId;
  const voxelFlags = tables?.voxelFlagsByStateId;
  const occludes = tables?.occludesFaceByStateId ?? tables?.opaqueByStateId;
  const hasCustomBlockAt = Boolean(bot && !world && typeof bot.blockAt === 'function');
  const useMock = hasCustomBlockAt || (!world && bot?.cells instanceof Map);
  let sawAir = false;
  let waterAdjacent = false;
  let waterAbove = false;
  const colHint: ColumnLookupHint = sharedColHint ?? { cx: null, cz: null, col: null };

  for (let f = 0; f < 6; f++) {
    const nx = bx + FACE_OFFSETS[f][0];
    const ny = by + FACE_OFFSETS[f][1];
    const nz = bz + FACE_OFFSETS[f][2];
    if (!useMock) {
      if (ny >= maxY) {
        sawAir = true;
        continue;
      }
      if (ny < minY) continue;
    }
    if (uncertainFn && uncertainFn(cellKey(nx, ny, nz), { x: nx, y: ny, z: nz })) continue;

    if (useMock) {
      let b: BlockLike | null | undefined = null;
      if (typeof bot?.blockAt === 'function') {
        b = bot.blockAt(new Vec3(nx, ny, nz), false);
      } else if (bot?.cells instanceof Map && bot.cells.has(cellKey(nx, ny, nz))) {
        const raw = bot.cells.get(cellKey(nx, ny, nz));
        b = typeof raw === 'string' ? { name: raw } : raw;
      } else {
        b = { name: 'air', boundingBox: 'empty' };
      }
      if (!b) continue;
      if (isWaterBlockObj(b, tables)) {
        waterAdjacent = true;
        if (f === 2) waterAbove = true;
        continue;
      }
      if (isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) sawAir = true;
    } else {
      const stateId = readColumnStateId(world, nx, ny, nz, minY, maxY - minY, colHint);
      if (stateId == null) continue;
      const bDef = tables?.blocksByName ? tables?.blocksByStateId?.[stateId] : tables?.blocksByStateId?.[stateId];
      const isWaterVoxel = Boolean(
        voxelFlags && stateId >= 0 && stateId < voxelFlags.length &&
        (voxelFlags[stateId] & (VOXEL_FLAG_WATER_VOLUME | VOXEL_FLAG_WATERLOGGED)) !== 0,
      );
      const isWaterState = Boolean(
        isWaterVoxel ||
        (bDef && WATER_VOLUME_BLOCKS.has(bDef.name)) ||
        (occludes && stateId >= 0 && stateId < occludes.length && occludes[stateId] === 1 &&
          solidMasks && stateId < solidMasks.length && (solidMasks[stateId] & (1 << (f ^ 1))) === 0 &&
          voxelFlags && (voxelFlags[stateId] & VOXEL_FLAG_LAVA) === 0),
      );
      if (isWaterState) {
        waterAdjacent = true;
        if (f === 2) waterAbove = true;
        continue;
      }
      if (stateId >= 0 && solidMasks && stateId < solidMasks.length) {
        if ((voxelFlags[stateId] & VOXEL_FLAG_LAVA) === 0 && (solidMasks[stateId] & (1 << (f ^ 1))) === 0) {
          sawAir = true;
        }
      } else {
        const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
        if (b) {
          if (isWaterBlockObj(b, tables)) {
            waterAdjacent = true;
            if (f === 2) waterAbove = true;
            continue;
          }
          if (isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) sawAir = true;
        }
      }
    }
  }
  const exposure: BlockExposure = sawAir ? 'open_air' : waterAdjacent ? 'open_water' : 'buried';
  return { exposure, waterAdjacent, waterAbove };
}

function exposureDetailTier(detail: BlockExposureDetail): number {
  if (detail.exposure === 'open_air' && !detail.waterAdjacent) return 0;
  if (detail.exposure === 'open_air' && detail.waterAdjacent && !detail.waterAbove) return 1;
  if (detail.exposure === 'buried' && !detail.waterAdjacent) return 2;
  return 3;
}

function isCloserExposureTieBreak(candidate: BlockMatch, best: BlockMatch): boolean {
  if (candidate.distance !== best.distance) return candidate.distance < best.distance;
  const cp = candidate.pos;
  const bp = best.pos;
  if (cp.x !== bp.x) return cp.x < bp.x;
  if (cp.y !== bp.y) return cp.y < bp.y;
  return cp.z < bp.z;
}

function isBetterExposureCandidate(
  candidate: BlockMatch,
  tier: number,
  best: BlockMatch,
  bestTier: number,
): boolean {
  return tier < bestTier || (tier === bestTier && isCloserExposureTieBreak(candidate, best));
}

export function makeClusterDryPicker(
  bot: BotLike | null | undefined,
  world: WorldLike | null | undefined,
  tables: RegistryTables,
  minY: number,
  maxY: number,
  opts: ExposureFilterOptions = {},
): ClusterPickSampleFn {
  return (members: readonly BlockMatch[]): BlockMatch => {
    let best = members[0];
    let bestDetail: BlockExposureDetail | null = null;
    let bestTier = Infinity;
    const colHint: ColumnLookupHint = { cx: null, cz: null, col: null };
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      if (bestTier === 0 && !isCloserExposureTieBreak(m, best)) continue;
      const detail = classifyBlockExposureDetail(bot, world, tables, minY, maxY, m.pos.x, m.pos.y, m.pos.z, opts, colHint);
      const tier = exposureDetailTier(detail);
      if (isBetterExposureCandidate(m, tier, best, bestTier)) {
        best = m;
        bestDetail = detail;
        bestTier = tier;
      }
    }
    return bestDetail ? { ...best, ...bestDetail } : best;
  };
}

export function makeClusterDryPickerWalk(
  bot: BotLike | null | undefined,
  world: WorldLike | null | undefined,
  tables: RegistryTables,
  minY: number,
  maxY: number,
  opts: ExposureFilterOptions = {},
): ClusterPickSampleWalkFn {
  return function* (members: readonly BlockMatch[], shouldYield: () => boolean): Generator<void, BlockMatch, void> {
    let best = members[0];
    let bestDetail: BlockExposureDetail | null = null;
    let bestTier = Infinity;
    const colHint: ColumnLookupHint = { cx: null, cz: null, col: null };
    for (let i = 0; i < members.length; i++) {
      if ((i & 63) === 0 && shouldYield()) {
        yield;
        colHint.cx = null;
        colHint.cz = null;
        colHint.col = null;
      }
      const m = members[i];
      if (bestTier === 0 && !isCloserExposureTieBreak(m, best)) continue;
      const detail = classifyBlockExposureDetail(bot, world, tables, minY, maxY, m.pos.x, m.pos.y, m.pos.z, opts, colHint);
      const tier = exposureDetailTier(detail);
      if (isBetterExposureCandidate(m, tier, best, bestTier)) {
        best = m;
        bestDetail = detail;
        bestTier = tier;
      }
    }
    return bestDetail ? { ...best, ...bestDetail } : best;
  };
}

export function tagExposureMatches<T extends BlockMatch | ClusterMatch>(
  matches: T[],
  bot: BotLike | null | undefined,
  world: WorldLike | null | undefined,
  tables: RegistryTables,
  minY: number,
  maxY: number,
  opts: ExposureFilterOptions = {},
): T[] {
  if (!Array.isArray(matches) || !matches.length) return matches;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.exposure !== undefined && m.waterAdjacent !== undefined && m.waterAbove !== undefined) continue;
    const p = 'pos' in m ? m.pos : m.samplePos;
    if (!p || !Number.isFinite(p.x)) continue;
    const detail = classifyBlockExposureDetail(bot, world, tables, minY, maxY, p.x, p.y, p.z, opts);
    m.exposure = detail.exposure;
    m.waterAdjacent = detail.waterAdjacent;
    m.waterAbove = detail.waterAbove;
  }
  return matches;
}

export async function tagExposureMatchesAsync<T extends BlockMatch | ClusterMatch>(
  matches: T[],
  bot: BotLike | null | undefined,
  world: WorldLike | null | undefined,
  tables: RegistryTables,
  minY: number,
  maxY: number,
  turn: QueryTurnLike,
  opts: ExposureFilterOptions = {},
): Promise<T[]> {
  if (!Array.isArray(matches) || !matches.length) return matches;
  let checked = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m.exposure !== undefined && m.waterAdjacent !== undefined && m.waterAbove !== undefined) continue;
    const p = 'pos' in m ? m.pos : m.samplePos;
    if (!p || !Number.isFinite(p.x)) continue;
    if ((checked & 63) === 0 && turn.shouldYield()) {
      await turn.yieldNow();
    }
    checked++;
    const detail = classifyBlockExposureDetail(bot, world, tables, minY, maxY, p.x, p.y, p.z, opts);
    m.exposure = detail.exposure;
    m.waterAdjacent = detail.waterAdjacent;
    m.waterAbove = detail.waterAbove;
  }
  return matches;
}

export function makeExposureChecker(
  bot: BotLike | null | undefined,
  world: WorldLike | null | undefined,
  tables: RegistryTables,
  minY: number,
  maxY: number,
  exposedOnly: ExposedOnlyMode = true,
  {
    mcData = null,
    uncertainFn = null,
    isExposedHook = null,
    matchingStateIdsForProps = () => [],
  }: ExposureCheckerOptions = {},
): ExposedCheckFn {
  if (isExposedHook) {
    return (bx: number, by: number, bz: number) => isExposedHook({ x: bx, y: by, z: bz }, exposedOnly);
  }
  const openAirMode = exposedOnly === 'open_air';
  const openFaceMode = exposedOnly === 'open_face' || openAirMode;
  const occludes = tables.occludesFaceByStateId ?? tables.opaqueByStateId;
  const solidMasks = tables.solidFaceMaskByStateId;
  const voxelFlags = tables.voxelFlagsByStateId;
  const hasCustomBlockAt = Boolean(bot && !world && typeof bot.blockAt === 'function');
  if (hasCustomBlockAt || (!world && bot?.cells instanceof Map)) {
    return (bx: number, by: number, bz: number) => {
      for (let f = 0; f < 6; f++) {
        const nx = bx + FACE_OFFSETS[f][0];
        const ny = by + FACE_OFFSETS[f][1];
        const nz = bz + FACE_OFFSETS[f][2];
        if (uncertainFn && uncertainFn(cellKey(nx, ny, nz), { x: nx, y: ny, z: nz })) continue;
        let b: BlockLike | null | undefined = null;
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
          if (openAirMode && isWaterBlockObj(b, tables)) continue;
          if (isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) return true;
        } else if (!isBlockFaceOccluding(b, tables, mcData, matchingStateIdsForProps)) {
          return true;
        }
      }
      return false;
    };
  }

  const openFlagsMask = openAirMode
    ? (VOXEL_FLAG_LAVA | VOXEL_FLAG_WATER_VOLUME | VOXEL_FLAG_WATERLOGGED)
    : VOXEL_FLAG_LAVA;

  return (bx: number, by: number, bz: number) => {
    const colHint: ColumnLookupHint = { cx: null, cz: null, col: null };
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
          if ((voxelFlags[stateId] & openFlagsMask) === 0 && (solidMasks[stateId] & (1 << (f ^ 1))) === 0) {
            return true;
          }
        } else {
          const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
          if (b && (!openAirMode || !isWaterBlockObj(b, tables)) && isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) return true;
        }
      } else if (stateId >= 0 && stateId < occludes.length) {
        if (occludes[stateId] === 0) return true;
      } else {
        const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
        if (b && !isBlockFaceOccluding(b, tables, mcData, matchingStateIdsForProps)) return true;
      }
    }
    return false;
  };
}
