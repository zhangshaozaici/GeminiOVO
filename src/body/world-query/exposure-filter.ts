import { Vec3 } from 'vec3';
import {
  CARDINAL_FACES,
  FLUID_VOLUME_BLOCKS,
  LAVA_BLOCKS,
  VOXEL_FLAG_LAVA,
  WATER_VOLUME_BLOCKS,
  faceCoversUnitSquare,
  readColumnStateId,
} from './section-index.js';
import type {
  BlockExposure,
  BlockLike,
  BotLike,
  ColumnLookupHint,
  ExposedCheckFn,
  ExposedHookFn,
  ExposedOnlyMode,
  MatchingStateIdsFn,
  McDataLike,
  RegistryTables,
  UncertainCellFn,
  WorldLike,
} from './types.js';

export const FACE_OFFSETS: ReadonlyArray<readonly [number, number, number]> = Object.freeze([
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
 * Classifies a block's 6-face exposure as 'open_air' | 'open_water' | 'buried'.
 * Separates dry cave exposed ores from aquifer/submerged ores without altering mc.find input schema.
 */
export function classifyBlockExposure(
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
): BlockExposure {
  const solidMasks = tables?.solidFaceMaskByStateId;
  const voxelFlags = tables?.voxelFlagsByStateId;
  const occludes = tables?.occludesFaceByStateId ?? tables?.opaqueByStateId;
  const hasCustomBlockAt = Boolean(bot && !world && typeof bot.blockAt === 'function');
  const useMock = hasCustomBlockAt || (!world && bot?.cells instanceof Map);
  let sawWater = false;
  const colHint: ColumnLookupHint = { cx: null, cz: null, col: null };

  for (let f = 0; f < 6; f++) {
    const nx = bx + FACE_OFFSETS[f][0];
    const ny = by + FACE_OFFSETS[f][1];
    const nz = bz + FACE_OFFSETS[f][2];
    if (!useMock) {
      if (ny >= maxY) return 'open_air';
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
        sawWater = true;
        continue;
      }
      if (isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) {
        return 'open_air';
      }
    } else {
      const stateId = readColumnStateId(world, nx, ny, nz, minY, maxY - minY, colHint);
      if (stateId == null) continue;
      const bDef = tables?.blocksByStateId?.[stateId];
      const isWaterState = Boolean(
        (bDef && WATER_VOLUME_BLOCKS.has(bDef.name)) ||
        (occludes && stateId >= 0 && stateId < occludes.length && occludes[stateId] === 1 &&
          solidMasks && stateId < solidMasks.length && (solidMasks[stateId] & (1 << (f ^ 1))) === 0 &&
          voxelFlags && (voxelFlags[stateId] & VOXEL_FLAG_LAVA) === 0),
      );
      if (isWaterState) {
        sawWater = true;
        continue;
      }
      if (stateId >= 0 && solidMasks && stateId < solidMasks.length) {
        if ((voxelFlags[stateId] & VOXEL_FLAG_LAVA) === 0 && (solidMasks[stateId] & (1 << (f ^ 1))) === 0) {
          return 'open_air';
        }
      } else {
        const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
        if (b) {
          if (isWaterBlockObj(b, tables)) { sawWater = true; continue; }
          if (isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) return 'open_air';
        }
      }
    }
  }
  return sawWater ? 'open_water' : 'buried';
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
  const openFaceMode = exposedOnly === 'open_face';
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
          if (isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) return true;
        } else if (!isBlockFaceOccluding(b, tables, mcData, matchingStateIdsForProps)) {
          return true;
        }
      }
      return false;
    };
  }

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
          if ((voxelFlags[stateId] & VOXEL_FLAG_LAVA) === 0 && (solidMasks[stateId] & (1 << (f ^ 1))) === 0) {
            return true;
          }
        } else {
          const b = bot?.blockAt?.(new Vec3(nx, ny, nz), false);
          if (b && isBlockFaceOpen(b, tables, f ^ 1, mcData, matchingStateIdsForProps)) return true;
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
