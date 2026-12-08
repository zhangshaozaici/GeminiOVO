import { offset, withinPickupBox } from './terrain.js';
import type { TerrainViewLike, Vec3Like } from './types.js';

export interface PickupPrescreenGoalLike {
  point?: Vec3Like;
  targets?: readonly Vec3Like[];
  directTargets?: () => readonly Vec3Like[];
}

export interface PickupPrescreenSpecLike {
  maxBreak?: number;
  maxPlace?: number;
  allowWater?: boolean;
}

const clampEdge = (p: Vec3Like, q: Vec3Like): Vec3Like => ({
  x: Math.max(p.x + 0.3, Math.min(p.x + 0.7, q.x)),
  y: p.y,
  z: Math.max(p.z + 0.3, Math.min(p.z + 0.7, q.z)),
});

function hasLoadedPickupStanceForTarget(
  terrain: TerrainViewLike,
  spec: PickupPrescreenSpecLike,
  q: Vec3Like,
  anchored: Vec3Like | null | undefined,
): boolean {
  if (anchored && withinPickupBox(anchored, q)) return true;
  const tx = Math.floor(q.x), ty = Math.floor(q.y), tz = Math.floor(q.z);
  const canObstacles = typeof terrain.obstacles === 'function' && typeof terrain.bodyBoxAt === 'function';
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const p: Vec3Like = { x: tx + dx, y: ty + dy, z: tz + dz };
        const center: Vec3Like = { x: p.x + 0.5, y: p.y, z: p.z + 0.5 };
        const edge = clampEdge(p, q);
        if (!withinPickupBox(center, q) && !withinPickupBox(edge, q, 0.44, 1.8)) continue;
        const feet = terrain.at(p);
        const head = terrain.at(offset(p, 0, 1, 0));
        const below = terrain.at(offset(p, 0, -1, 0));
        if (!feet.loaded || !head.loaded || !below.loaded) return true;
        if (feet.fenced || head.fenced || feet.isHazard || head.isHazard || feet.isLava || head.isLava || below.isHazard || below.isLava) continue;
        if (feet.isFullBlock || head.isFullBlock) continue;
        if (feet.isWaterVolume || head.isWaterVolume || below.isWaterVolume) {
          if (spec.allowWater !== false) return true;
          continue;
        }
        if (feet.isClimbable) return true;
        if (terrain.surfaceAt?.(p) !== p.y) continue;
        if (!canObstacles) return true;
        if (!terrain.obstacles!(terrain.bodyBoxAt!(center)).length || !terrain.obstacles!(terrain.bodyBoxAt!(edge)).length) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Conservatively checks whether at least one pickup target has a loaded standable/swimmable stance.
 * Returns `true` when targets/terrain cannot be prescreened or any cell in range is unloaded.
 */
export function hasViablePickupStance(
  terrain: TerrainViewLike | null | undefined,
  spec: PickupPrescreenSpecLike,
  goal: PickupPrescreenGoalLike,
  anchored?: Vec3Like | null,
): boolean {
  if ((spec.maxBreak ?? 0) > 0 || (spec.maxPlace ?? 0) > 0) return true;
  if (!terrain || typeof terrain.at !== 'function' || typeof terrain.surfaceAt !== 'function') return true;
  const targets = goal.directTargets?.() ?? goal.targets ?? (goal.point ? [goal.point] : []);
  if (!targets.length) return true;
  return targets.some((q) => hasLoadedPickupStanceForTarget(terrain, spec, q, anchored));
}
