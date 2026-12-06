import {
  isFallingBlockName,
  isFireBlockName,
  isLavaBlockName,
  isWaterBlockName,
  isWaterloggedState,
} from '../../contracts/index.js';
import type { TerrainViewLike, Vec3Like } from './types.js';

const MAX_CACHE_ENTRIES = 1024;
const ADJACENT_FIVE: readonly (readonly [number, number, number])[] = Object.freeze([
  [0, 1, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]);

export interface AdjacentDigSafetyResult {
  ok: boolean;
  reason?: string;
}

/**
 * O(1) Baritone-style 5-neighbor fluid/lava/falling-block safety check for A* expansion.
 * Avoids running 36-ray quoteDig geometry checks on every candidate node during search.
 */
export function checkAdjacentDigSafety(
  terrain: Pick<TerrainViewLike, 'at'> | null | undefined,
  pos: Vec3Like | null | undefined,
  { allowWater = false, allowFalling = false }: { allowWater?: boolean; allowFalling?: boolean } = {},
): AdjacentDigSafetyResult {
  if (!terrain || !pos) return { ok: false, reason: 'unloaded' };
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  const target = terrain.at({ x, y, z });
  if (!target?.loaded) return { ok: false, reason: 'unloaded' };
  if (target.fenced) return { ok: false, reason: 'write_fence' };
  if (target.isHazard || target.isLava || target.isWater || target.isAir) {
    return { ok: false, reason: 'unsafe_edit' };
  }

  for (let i = 0; i < ADJACENT_FIVE.length; i++) {
    const [dx, dy, dz] = ADJACENT_FIVE[i];
    const n = terrain.at({ x: x + dx, y: y + dy, z: z + dz });
    if (!n?.loaded) {
      if (dy === 1) return { ok: false, reason: 'unknown_overhead' };
      continue;
    }
    const name = n.name;
    if (n.isLava || isLavaBlockName(name) || isFireBlockName(name)) {
      return { ok: false, reason: 'lava_hazard' };
    }
    if (!allowWater && (n.isWater || isWaterBlockName(name) || isWaterloggedState(n))) {
      return { ok: false, reason: dy === 1 ? 'water_inrush' : 'water_hazard' };
    }
    if (dy === 1 && !allowFalling && !isFallingBlockName(target.name) && (n.isFalling || isFallingBlockName(name))) {
      return { ok: false, reason: 'falling_hazard' };
    }
  }
  return { ok: true };
}

/**
 * Azalea-style per-stateId & toolBucket mining cost cache.
 */
export class MiningCache<T = unknown> {
  #entries = new Map<string, T>();
  #maxEntries: number;
  hits = 0;
  misses = 0;

  constructor({ maxEntries = MAX_CACHE_ENTRIES }: { maxEntries?: number } = {}) {
    this.#maxEntries = Math.max(64, maxEntries);
  }

  clear(): void {
    this.#entries.clear();
    this.hits = 0;
    this.misses = 0;
  }

  get size(): number {
    return this.#entries.size;
  }

  getOrCompute<R extends T = T>(stateId: number | string | null | undefined, toolBucket: string | number | null | undefined, computeFn: () => R): R {
    const k = `${stateId ?? 'none'}|${toolBucket ?? ''}`;
    if (this.#entries.has(k)) {
      this.hits++;
      return this.#entries.get(k) as R;
    }
    this.misses++;
    const val = computeFn();
    if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(k, val);
    return val;
  }
}
