import { isFallingBlockName, isFluidBlockName, isLavaBlockName } from '../../contracts/index.js';
import { cell, key, offset } from './terrain.js';
import { checkAdjacentDigSafety } from './mining-cache.js';

const SIDE_OFFSETS = Object.freeze([
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]);

/**
 * Checks whether a single-block downward dig directly below `from` is safe
 * (solid landing within maxDropDown, no lava/fluid below or adjacent, no unloaded void).
 */
export function evaluateSafeDownwardDig(terrain: any, from: any, { maxDropDown = 3, allowWater = false }: Record<string, any> = {}): { ok: boolean; reason?: string; targetPos?: { x: number; y: number; z: number }; landing?: { x: number; y: number; z: number; medium: string }; block?: any } {
  if (!terrain || !from) return { ok: false, reason: 'unloaded' };
  const p = cell(from);
  const target = { x: p.x, y: p.y - 1, z: p.z };
  const b = terrain.at(target);
  if (!b?.loaded) return { ok: false, reason: 'unloaded' };
  if (b.fenced) return { ok: false, reason: 'write_fence' };
  if (!b.diggable || b.hardness == null || b.hardness < 0 || b.isAir || b.isHazard || b.isWater) {
    return { ok: false, reason: 'unsafe_edit' };
  }

  // Check 4 side neighbors of target block for lava/water inrush
  for (const [dx, dz] of SIDE_OFFSETS) {
    const side = terrain.at({ x: target.x + dx, y: target.y, z: target.z + dz });
    if (!side?.loaded) return { ok: false, reason: 'unloaded' };
    if (side.isLava || isLavaBlockName(side.name) || side.isHazard) {
      return { ok: false, reason: 'lava_hazard' };
    }
    if (!allowWater && (side.isWater || isFluidBlockName(side.name))) {
      return { ok: false, reason: 'water_hazard' };
    }
  }

  // Inspect below target down to maxDropDown + 1 to ensure safe landing & zero lava/void
  let landingY = null;
  for (let dy = 1; dy <= maxDropDown + 1; dy++) {
    const belowPos = { x: target.x, y: target.y - dy, z: target.z };
    const below = terrain.at(belowPos);
    if (!below?.loaded) return { ok: false, reason: 'unloaded' };
    if (below.isLava || isLavaBlockName(below.name) || below.isHazard || below.isPointedDripstone) {
      return { ok: false, reason: 'lava_hazard' };
    }
    if (!allowWater && below.isWater) {
      return { ok: false, reason: 'water_hazard' };
    }
    if (below.isSolidFloor && !isFallingBlockName(below.name)) {
      landingY = belowPos.y + (below.maxY ?? 1);
      break;
    }
  }
  if (landingY === null) return { ok: false, reason: 'drop_hazard' };

  const safety = checkAdjacentDigSafety(terrain, target, { allowWater, allowFalling: true });
  if (!safety.ok) return safety;

  return {
    ok: true,
    targetPos: target,
    landing: { x: target.x, y: landingY, z: target.z, medium: 'ground' },
    block: b,
  };
}

/**
 * Checks whether soft cover / low ceiling blocks need clearing before a bridge step
 * from `from` to `to` (e.g. grass, snow layer, or head-level overhang).
 */
export function collectBridgeClearanceCells(terrain: any, from: any, to: any) {
  if (!terrain || !from || !to) return [];
  const clears = [];
  const seen = new Set();
  for (const pos of [
    offset(to, 0, 0, 0),
    offset(to, 0, 1, 0),
    offset(from, 0, 2, 0),
  ]) {
    const c = cell(pos);
    const k = key(c);
    if (seen.has(k)) continue;
    seen.add(k);
    const b = terrain.at(c);
    if (!b?.loaded || b.fenced || b.isAir || !b.shapes?.length && !b.isSoftCover) continue;
    if (b.isSoftCover || (b.isReplaceable && !b.isWater && !b.isLava && !b.isHazard)) {
      clears.push(c);
    }
  }
  return clears;
}
