import { offset } from '../navigation/terrain.js';
import type { Vec3Like } from '../navigation/types.js';

const MS_PER_AIR_TICK = 50;
const TICKS_PER_OXYGEN_BUBBLE = 15;
const DEFAULT_TAKEOVER_SAFETY_MS = 750;
const DEFAULT_RECEIPT_TAIL_MS = 180;
const REENTRY_MIN_AIR_TICKS = 270;
const RECOVERED_MIN_AIR_TICKS = 200;

export type BreathSafetyVerdictKind = 'allow' | 'return' | 'trapped' | 'unknown';

export interface BreathTerrainViewLike {
  at(pos: Vec3Like): { loaded?: boolean; isWater?: boolean; isWaterVolume?: boolean; name?: string } | null | undefined;
  waterSurface?(pos: Vec3Like): number | null | undefined;
  breathable?(eye: Vec3Like): boolean;
}

export interface BreathSafetyInput {
  terrain: BreathTerrainViewLike | null | undefined;
  feet?: Vec3Like | null;
  eye?: Vec3Like | null;
  eyeHeight?: number;
  inWater?: boolean;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  hasWaterBreathing?: boolean;
  approachMs?: number;
  workMs?: number;
  receiptTailMs?: number;
  takeoverSafetyMs?: number;
  firstBreathMs?: number | null;
  totalRouteMs?: number | null;
  estimateFirstBreathMs?: (() => number) | null;
  exitPlan?: unknown;
  emergencyBreath?: boolean;
}

export interface BreathSafetyVerdict {
  verdict: BreathSafetyVerdictKind;
  reason: string;
  eyeLoaded: boolean;
  submerged: boolean;
  airTicks: number | null;
  airMs: number | null;
  marginMs: number | null;
  firstBreathMs: number | null;
  totalRouteMs: number | null;
  recoveredStable: boolean;
  exitPlan: unknown;
}

/**
 * Single authoritative conversion from inbound `air_supply` ticks (fallback: `oxygenLevel * 15`).
 * Fail-closed: returns `null` when both are absent/non-finite instead of `Infinity`.
 */
function resolveAuthoritativeAirTicks({
  airSupply = null,
  oxygenLevel = null,
}: {
  airSupply?: number | null;
  oxygenLevel?: number | null;
} = {}): number | null {
  if (typeof airSupply === 'number' && Number.isFinite(airSupply)) {
    return Math.max(0, airSupply);
  }
  if (typeof oxygenLevel === 'number' && Number.isFinite(oxygenLevel)) {
    return Math.max(0, oxygenLevel) * TICKS_PER_OXYGEN_BUBBLE;
  }
  return null;
}

/**
 * Converts authoritative remaining air ticks to milliseconds (50ms per tick).
 * Fail-closed: returns `null` when air telemetry is missing.
 */
function resolveAuthoritativeAirMs(opts: {
  airSupply?: number | null;
  oxygenLevel?: number | null;
} = {}): number | null {
  const ticks = resolveAuthoritativeAirTicks(opts);
  return ticks == null ? null : ticks * MS_PER_AIR_TICK;
}

function isBreathRecoveredStable({
  breathable,
  airSupply = null,
  oxygenLevel = null,
  inWater = true,
  stable = true,
  requireReentryLevel = false,
}: {
  breathable: boolean;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  inWater?: boolean;
  stable?: boolean;
  requireReentryLevel?: boolean;
}): boolean {
  if (!breathable || !stable) return false;
  if (!inWater) return true;
  const ticks = resolveAuthoritativeAirTicks({ airSupply, oxygenLevel });
  if (ticks == null) return false;
  return ticks >= (requireReentryLevel ? REENTRY_MIN_AIR_TICKS : RECOVERED_MIN_AIR_TICKS);
}

/**
 * Single-source Fail-Closed breath safety adjudicator.
 * - Unloaded eye chunk -> verdict: 'unknown' (never treated as dry/safe).
 * - Missing air telemetry while submerged -> verdict: 'unknown' (never Infinity).
 * - Missing/infinite non-dig air exit -> verdict: 'trapped' (never skipped via Number.isFinite).
 */
export function evaluateBreathSafety(ctx: BreathSafetyInput): BreathSafetyVerdict {
  const {
    terrain,
    feet = null,
    eye: rawEye = null,
    eyeHeight = 1.62,
    inWater = false,
    airSupply = null,
    oxygenLevel = null,
    hasWaterBreathing = false,
    approachMs = 0,
    workMs = 0,
    receiptTailMs = DEFAULT_RECEIPT_TAIL_MS,
    takeoverSafetyMs = DEFAULT_TAKEOVER_SAFETY_MS,
    firstBreathMs: rawFirstBreathMs = null,
    totalRouteMs = null,
    estimateFirstBreathMs = null,
    exitPlan = null,
    emergencyBreath = false,
  } = ctx;

  const airTicks = resolveAuthoritativeAirTicks({ airSupply, oxygenLevel });
  const airMs = airTicks == null ? null : airTicks * MS_PER_AIR_TICK;
  const eye = rawEye ?? (feet ? offset(feet, 0, eyeHeight, 0) : null);

  if (!terrain || !eye) {
    return {
      verdict: 'unknown',
      reason: 'missing_pose',
      eyeLoaded: false,
      submerged: false,
      airTicks,
      airMs,
      marginMs: null,
      firstBreathMs: null,
      totalRouteMs,
      recoveredStable: false,
      exitPlan,
    };
  }

  const eyeBlock = terrain.at(eye);
  if (!eyeBlock || eyeBlock.loaded === false) {
    return {
      verdict: 'unknown',
      reason: 'unloaded_chunk',
      eyeLoaded: false,
      submerged: false,
      airTicks,
      airMs,
      marginMs: null,
      firstBreathMs: null,
      totalRouteMs,
      recoveredStable: false,
      exitPlan,
    };
  }

  const surface = eyeBlock.isWater && eyeBlock.name !== 'bubble_column' ? terrain.waterSurface?.(eye) : null;
  const submerged = Boolean(eyeBlock.isWater && eyeBlock.name !== 'bubble_column' && (surface == null || eye.y < surface));

  if (hasWaterBreathing) {
    return {
      verdict: 'allow',
      reason: 'water_breathing_effect',
      eyeLoaded: true,
      submerged,
      airTicks,
      airMs,
      marginMs: Infinity,
      firstBreathMs: 0,
      totalRouteMs: totalRouteMs ?? 0,
      recoveredStable: true,
      exitPlan,
    };
  }

  if (!submerged) {
    const recoveredStable = isBreathRecoveredStable({
      breathable: true,
      airSupply,
      oxygenLevel,
      inWater,
      stable: true,
      requireReentryLevel: inWater,
    });
    return {
      verdict: 'allow',
      reason: 'breathable',
      eyeLoaded: true,
      submerged: false,
      airTicks,
      airMs,
      marginMs: airMs,
      firstBreathMs: 0,
      totalRouteMs: totalRouteMs ?? 0,
      recoveredStable,
      exitPlan,
    };
  }

  if (airMs == null) {
    return {
      verdict: 'unknown',
      reason: 'missing_air_supply',
      eyeLoaded: true,
      submerged: true,
      airTicks: null,
      airMs: null,
      marginMs: null,
      firstBreathMs: null,
      totalRouteMs,
      recoveredStable: false,
      exitPlan,
    };
  }

  const firstBreathMs = emergencyBreath
    ? 0
    : typeof rawFirstBreathMs === 'number'
      ? rawFirstBreathMs
      : (estimateFirstBreathMs ? estimateFirstBreathMs() : null);

  if (firstBreathMs == null || !Number.isFinite(firstBreathMs)) {
    return {
      verdict: 'trapped',
      reason: 'no_exit',
      eyeLoaded: true,
      submerged: true,
      airTicks,
      airMs,
      marginMs: -Infinity,
      firstBreathMs: null,
      totalRouteMs,
      recoveredStable: false,
      exitPlan,
    };
  }

  const safetyPad = emergencyBreath ? 0 : Math.max(0, takeoverSafetyMs);
  const marginMs =
    airMs -
    Math.max(0, approachMs) -
    Math.max(0, workMs) -
    Math.max(0, receiptTailMs) -
    Math.max(0, firstBreathMs) -
    safetyPad;

  if (marginMs <= 0) {
    return {
      verdict: 'return',
      reason: 'insufficient_air',
      eyeLoaded: true,
      submerged: true,
      airTicks,
      airMs,
      marginMs,
      firstBreathMs,
      totalRouteMs: totalRouteMs ?? firstBreathMs,
      recoveredStable: false,
      exitPlan,
    };
  }

  return {
    verdict: 'allow',
    reason: 'sufficient_air',
    eyeLoaded: true,
    submerged: true,
    airTicks,
    airMs,
    marginMs,
    firstBreathMs,
    totalRouteMs: totalRouteMs ?? firstBreathMs,
    recoveredStable: false,
    exitPlan,
  };
}
