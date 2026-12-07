import { distance } from '../navigation/terrain.js';
import { FATAL_HAZARDS } from './stop-latch.js';
import type { Point3DLike } from './types.js';

export const MIN_VITAL_EXIT_TIMEOUT_MS = 4000;
export const MAX_VITAL_EXIT_TIMEOUT_MS = 9000;
export const VITAL_TIMEOUT_FACTOR = 1.6;
export const BREACH_PRIORITY_SHORE_MS = 3500;

/**
 * Only true fatal hazards (`lava`, `fire`, `suffocation`, `drowning`, `fall`) may trigger Tier 10 VITAL_ESCAPE.
 * Non-fatal hazards such as `portal`, `cobweb`, and `hazard_block` are excluded from cancelling foreground tasks.
 */
export function isTier10VitalHazard(hazard: unknown): hazard is 'lava' | 'fire' | 'suffocation' | 'drowning' | 'fall' {
  return typeof hazard === 'string' && (FATAL_HAZARDS.has(hazard) || hazard === 'fall');
}

export interface VitalBackoffBypassInput {
  hazard?: string | null;
  critical?: boolean;
  oxygen?: number | null;
  airSupply?: number | null;
  remainingCount?: number;
  totalCount?: number;
}

/**
 * Dynamic drowning/vital exit timeout clamped to [4000, 9000] ms based on ETA.
 */
export function computeVitalExitTimeoutMs(etaMs: number | null | undefined): number {
  if (typeof etaMs !== 'number' || !Number.isFinite(etaMs) || etaMs <= 0) return MIN_VITAL_EXIT_TIMEOUT_MS;
  return Math.max(MIN_VITAL_EXIT_TIMEOUT_MS, Math.min(MAX_VITAL_EXIT_TIMEOUT_MS, Math.round(etaMs * VITAL_TIMEOUT_FACTOR)));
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
}: VitalBackoffBypassInput = {}): boolean {
  if (hazard !== 'drowning' || remainingCount > 0 || totalCount <= 0) return false;
  if (critical) return true;
  if (typeof airSupply === 'number' && Number.isFinite(airSupply) && airSupply <= 60) return true;
  if (typeof oxygen === 'number' && Number.isFinite(oxygen) && oxygen <= 4) return true;
  return false;
}

/** `distance()` yields NaN (never >= 1.5) when a coordinate is missing, so only complete points can pass. */
function hasFullCoords(p: Point3DLike): p is Point3DLike & { x: number; y: number; z: number } {
  return typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number';
}

/**
 * Preserves horizontal progress toward a horizontal drowning tunnel exit when a vital move hits timeout.
 */
export function hasHorizontalVitalProgress(
  startPos: Point3DLike | null | undefined,
  curPos: Point3DLike | null | undefined,
  targetPos: Point3DLike | null | undefined,
  minGain = 0.85,
): boolean {
  if (!startPos || !curPos || !targetPos) return false;
  const startDist = Math.hypot((startPos.x ?? 0) - (targetPos.x ?? 0), (startPos.z ?? 0) - (targetPos.z ?? 0));
  const curDist = Math.hypot((curPos.x ?? 0) - (targetPos.x ?? 0), (curPos.z ?? 0) - (targetPos.z ?? 0));
  if (startDist - curDist >= minGain) return true;
  return hasFullCoords(startPos) && hasFullCoords(curPos) && distance(startPos, curPos) >= 1.5 && curDist < startDist - 0.35;
}
