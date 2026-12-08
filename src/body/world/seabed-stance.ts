import { distance } from '../navigation/terrain.js';
import type { GeometryHit, TerrainViewLike } from '../navigation/types.js';
import type { WorldGeometry } from '../navigation/work-geometry.js';
import type { IntVec3, Vec3Like } from '../world-query/types.js';

export interface SeabedPoseLike {
  feet: Vec3Like;
  width: number;
  height: number;
  eyeHeight: number;
  onGround?: boolean;
  airSupply?: number | null;
  oxygenLevel?: number | null;
}

export interface SeabedCandidate<P extends SeabedPoseLike = SeabedPoseLike> {
  pose: P;
  hit: GeometryHit;
  approachMs: number;
  needsSettle: boolean;
}

export function findSeabedCandidates<P extends SeabedPoseLike>(
  view: TerrainViewLike,
  geom: WorldGeometry,
  currentPose: P,
  targetPos: IntVec3,
  autoApproach: boolean,
): SeabedCandidate<P>[] {
  const candidates: SeabedCandidate<P>[] = [];
  const fx = Math.floor(currentPose.feet.x);
  const fz = Math.floor(currentPose.feet.z);
  const startY = Math.floor(currentPose.feet.y);

  for (let y = startY; y >= startY - 6; y--) {
    const cur = view.at({ x: fx, y, z: fz });
    if (!cur.loaded || cur.fenced || cur.isLava || cur.isHazard) break;
    const bedY = view.surfaceAt?.({ x: fx, y, z: fz });
    if (bedY !== null && bedY !== undefined && bedY <= currentPose.feet.y + 0.1) {
      const feet = { x: currentPose.feet.x, y: bedY, z: currentPose.feet.z };
      const p: P = { ...currentPose, feet, onGround: true };
      const hit = geom.hit('dig', p, targetPos);
      if (hit) {
        candidates.push({
          pose: p,
          hit,
          approachMs: Math.max(200, Math.ceil((currentPose.feet.y - bedY) * 450)),
          needsSettle: Math.abs(currentPose.feet.y - bedY) > 0.05 || currentPose.onGround === false,
        });
      }
      break;
    }
    if (!cur.isWaterVolume && !cur.isAir && cur.shapes?.length) break;
  }

  if (autoApproach) {
    const nearby: Array<SeabedCandidate<P> & { dist: number }> = [];
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dz === 0) continue;
        const cx = targetPos.x + dx;
        const cz = targetPos.z + dz;
        for (let y = targetPos.y + 1; y >= targetPos.y - 4; y--) {
          const bedY = view.surfaceAt?.({ x: cx, y, z: cz });
          if (bedY === null || bedY === undefined) continue;
          const feet = { x: cx + 0.5, y: bedY, z: cz + 0.5 };
          const dist = distance(currentPose.feet, feet);
          if (dist > 4.5) continue;
          const p: P = { ...currentPose, feet, onGround: true };
          const hit = geom.hit('dig', p, targetPos);
          if (hit) {
            nearby.push({
              pose: p,
              hit,
              approachMs: Math.max(250, Math.ceil(dist * 450)),
              needsSettle: true,
              dist,
            });
            break;
          }
        }
      }
    }
    nearby.sort((a, b) => a.dist - b.dist);
    candidates.push(...nearby.slice(0, 4));
  }

  return candidates;
}
