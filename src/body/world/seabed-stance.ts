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
  opts: { allowSubmergedFallback?: boolean } = {},
): SeabedCandidate<P>[] {
  const allowSubmergedFallback = opts.allowSubmergedFallback !== false;
  const isSubmerged = (p: SeabedPoseLike): boolean => {
    const eye = { x: p.feet.x, y: p.feet.y + p.eyeHeight, z: p.feet.z };
    if (typeof view.breathable === 'function') return !view.breathable(eye);
    const atEye = view.at(eye);
    return Boolean(atEye.isWater || atEye.isWaterVolume);
  };

  const ranked: Array<SeabedCandidate<P> & { tier: number; dist: number }> = [];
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
      const submerged = isSubmerged(p);
      if (!submerged || allowSubmergedFallback) {
        const hit = geom.hit('dig', p, targetPos);
        if (hit) {
          ranked.push({
            pose: p,
            hit,
            approachMs: Math.max(200, Math.ceil((currentPose.feet.y - bedY) * 450)),
            needsSettle: Math.abs(currentPose.feet.y - bedY) > 0.05 || currentPose.onGround === false,
            tier: submerged ? 2 : 0,
            dist: Math.abs(currentPose.feet.y - bedY),
          });
        }
      }
      break;
    }
    if (!cur.isWaterVolume && !cur.isAir && cur.shapes?.length) break;
  }

  if (autoApproach) {
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        if (dx === 0 && dz === 0) continue;
        const cx = targetPos.x + dx;
        const cz = targetPos.z + dz;
        let foundGrounded = false;
        for (let y = targetPos.y + 3; y >= targetPos.y - 4; y--) {
          const bedY = view.surfaceAt?.({ x: cx, y, z: cz });
          if (bedY === null || bedY === undefined) continue;
          const feet = { x: cx + 0.5, y: bedY, z: cz + 0.5 };
          const dist = distance(currentPose.feet, feet);
          if (dist > 4.5) continue;
          const p: P = { ...currentPose, feet, onGround: true };
          const submerged = isSubmerged(p);
          if (submerged && !allowSubmergedFallback) continue;
          const hit = geom.hit('dig', p, targetPos);
          if (hit) {
            ranked.push({
              pose: p,
              hit,
              approachMs: Math.max(250, Math.ceil(dist * 450)),
              needsSettle: true,
              tier: submerged ? 2 : 0,
              dist,
            });
            foundGrounded = true;
            break;
          }
        }
        if (!foundGrounded) {
          for (let y = targetPos.y + 2; y >= targetPos.y - 2; y--) {
            const c = view.at({ x: cx, y, z: cz });
            const above = view.at({ x: cx, y: y + 1, z: cz });
            if (!(c.isWaterVolume || c.isWater) || above.isWaterVolume || above.isWater) continue;
            const waterSurfaceY = view.waterSurface?.({ x: cx, y, z: cz }) ?? (y + 0.88);
            const feet = { x: cx + 0.5, y: waterSurfaceY - 0.72, z: cz + 0.5 };
            const dist = distance(currentPose.feet, feet);
            if (dist > 4.5) continue;
            const p: P = { ...currentPose, feet, onGround: false };
            if (isSubmerged(p)) continue;
            const hit = geom.hit('dig', p, targetPos);
            if (hit) {
              ranked.push({
                pose: p,
                hit,
                approachMs: Math.max(250, Math.ceil(dist * 450)),
                needsSettle: true,
                tier: 1,
                dist,
              });
              break;
            }
          }
        }
      }
    }
  }

  ranked.sort((a, b) => (a.tier - b.tier) || (a.dist - b.dist));
  return ranked.slice(0, 8).map(({ tier: _t, dist: _d, ...rest }) => rest);
}
