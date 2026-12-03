import { distance } from '../navigation/terrain.js';

export const MIN_VITAL_EXIT_TIMEOUT_MS = 4000;
export const MAX_VITAL_EXIT_TIMEOUT_MS = 9000;
export const VITAL_TIMEOUT_FACTOR = 1.6;
export const BREACH_PRIORITY_SHORE_MS = 3500;

/**
 * Dynamic drowning/vital exit timeout clamped to [4000, 9000] ms based on ETA.
 */
export function computeVitalExitTimeoutMs(etaMs: number | null | undefined): number {
  if (!Number.isFinite(etaMs) || (etaMs as number) <= 0) return MIN_VITAL_EXIT_TIMEOUT_MS;
  return Math.max(MIN_VITAL_EXIT_TIMEOUT_MS, Math.min(MAX_VITAL_EXIT_TIMEOUT_MS, Math.round((etaMs as number) * VITAL_TIMEOUT_FACTOR)));
}

/**
 * In critical oxygen state, never mute the sole surviving drowning exit due to backoff.
 */
export function shouldBypassVitalBackoff({
  hazard,
  critical = false,
  oxygen = null,
  airSupply = null,
  remainingCount = 0,
  totalCount = 0,
}: Record<string, any> = {}): boolean {
  if (hazard !== 'drowning' || remainingCount > 0 || totalCount <= 0) return false;
  if (critical) return true;
  if (Number.isFinite(airSupply) && airSupply <= 60) return true;
  if (Number.isFinite(oxygen) && oxygen <= 4) return true;
  return false;
}

/**
 * Preserves horizontal progress toward a horizontal drowning tunnel exit when a vital move hits timeout.
 */
export function hasHorizontalVitalProgress(startPos: any, curPos: any, targetPos: any, minGain = 0.85): boolean {
  if (!startPos || !curPos || !targetPos) return false;
  const startDist = Math.hypot((startPos.x ?? 0) - (targetPos.x ?? 0), (startPos.z ?? 0) - (targetPos.z ?? 0));
  const curDist = Math.hypot((curPos.x ?? 0) - (targetPos.x ?? 0), (curPos.z ?? 0) - (targetPos.z ?? 0));
  if (startDist - curDist >= minGain) return true;
  return distance(startPos, curPos) >= 1.5 && curDist < startDist - 0.35;
}
