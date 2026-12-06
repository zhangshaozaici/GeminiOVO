import type { EnumerateSectionsOptions, SectionCoordEntry, Vec3Like } from './types.js';

export const SECTION_SIZE = 16;
export const DEFAULT_MIN_Y = -64;
export const DEFAULT_WORLD_HEIGHT = 384;

export const sectionCoord = (v: number): number => Math.floor(v / SECTION_SIZE);
export const sectionKey = (sx: number, sy: number, sz: number): string => `${sx},${sy},${sz}`;
export const columnKey = (cx: number, cz: number): string => `${cx},${cz}`;

/**
 * Computes the squared Euclidean distance from `origin` to the integer-cell AABB
 * [sx*16 .. sx*16+15] x [sy*16 .. sy*16+15] x [sz*16 .. sz*16+15].
 */
export function sectionMinDistSq(
  origin: Vec3Like,
  sx: number,
  sy: number,
  sz: number,
  centerOffset = 0,
): number {
  const minX = sx * SECTION_SIZE + centerOffset;
  const maxX = minX + 15;
  const minY = sy * SECTION_SIZE + centerOffset;
  const maxY = minY + 15;
  const minZ = sz * SECTION_SIZE + centerOffset;
  const maxZ = minZ + 15;

  const dx = origin.x < minX ? minX - origin.x : origin.x > maxX ? origin.x - maxX : 0;
  const dy = origin.y < minY ? minY - origin.y : origin.y > maxY ? origin.y - maxY : 0;
  const dz = origin.z < minZ ? minZ - origin.z : origin.z > maxZ ? origin.z - maxZ : 0;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Enumerates ALL 16x16x16 sections whose AABB intersects sphere(origin, radius),
 * sorted by minimum possible distance to `origin` ascending.
 */
const MAX_WORLD_COORD = 30_000_000;

export function enumerateIntersectingSections(
  origin: Vec3Like | null | undefined,
  radius: number,
  { minY = DEFAULT_MIN_Y, maxY = DEFAULT_MIN_Y + DEFAULT_WORLD_HEIGHT, centerOffset = 0 }: EnumerateSectionsOptions = {},
): SectionCoordEntry[] {
  if (!origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) return [];
  if (Math.abs(origin.x) > MAX_WORLD_COORD || Math.abs(origin.y) > MAX_WORLD_COORD || Math.abs(origin.z) > MAX_WORLD_COORD) return [];
  if (!Number.isFinite(radius) || radius < 0 || radius > MAX_WORLD_COORD) return [];
  const tol = centerOffset ? 1e-9 : 0;
  const minSx = Math.floor((origin.x - centerOffset - radius - tol) / SECTION_SIZE);
  const maxSx = Math.floor((origin.x - centerOffset + radius + tol) / SECTION_SIZE);
  const clampedMinY = Math.max(minY, Math.floor(origin.y - centerOffset - radius - tol));
  const clampedMaxY = Math.min(maxY - 1, Math.ceil(origin.y - centerOffset + radius + tol));
  if (clampedMaxY < clampedMinY) return [];
  const minSy = Math.floor(clampedMinY / SECTION_SIZE);
  const maxSy = Math.floor(clampedMaxY / SECTION_SIZE);
  const minSz = Math.floor((origin.z - centerOffset - radius - tol) / SECTION_SIZE);
  const maxSz = Math.floor((origin.z - centerOffset + radius + tol) / SECTION_SIZE);

  const rSq = radius * radius + 1e-9;
  const sections: SectionCoordEntry[] = [];
  for (let sx = minSx; sx <= maxSx; sx++) {
    for (let sy = minSy; sy <= maxSy; sy++) {
      for (let sz = minSz; sz <= maxSz; sz++) {
        const minDistSq = sectionMinDistSq(origin, sx, sy, sz, centerOffset);
        if (minDistSq <= rSq) {
          sections.push({ sx, sy, sz, minDistSq });
        }
      }
    }
  }
  sections.sort(
    (a, b) => a.minDistSq - b.minDistSq || a.sx - b.sx || a.sy - b.sy || a.sz - b.sz,
  );
  return sections;
}
