export interface ReflexEatPolicyInput {
  inWater?: boolean;
  food?: number;
  health?: number;
  underThreat?: boolean;
  takingUrgentDamage?: boolean;
  foregroundActive?: boolean;
  urgentMaintenanceReady?: boolean;
  idleCheckpoint?: boolean;
  inCombat?: boolean;
  hasAlwaysEdibleFood?: boolean;
}

export interface ReflexEatPolicyResult {
  urgentEat: boolean;
  shouldProposeEat: boolean;
  canEat: boolean;
}

export interface ForegroundEatProtectedInput {
  ownerTier?: number | null;
  isCognitiveActive?: boolean;
  foregroundActive?: boolean;
  candidateTier?: number | null;
  foregroundEating?: boolean;
}

/**
 * Maintenance policy governing underwater eating hard-gate and foreground tier 50
 * eating window protection against tier 40 maintenance preemption.
 */
export function shouldAllowReflexEat({
  inWater = false,
  food = 20,
  health = 20,
  underThreat = false,
  takingUrgentDamage = false,
  foregroundActive = false,
  urgentMaintenanceReady = false,
  idleCheckpoint = false,
  inCombat = false,
  hasAlwaysEdibleFood = false,
}: ReflexEatPolicyInput = {}): ReflexEatPolicyResult {
  // Hard gate: never initiate eating while in water.
  if (inWater) {
    return { urgentEat: false, shouldProposeEat: false, canEat: false };
  }
  const urgentEat = Boolean(
    food <= 6 ||
    (health <= 10 && (food < 20 || hasAlwaysEdibleFood)) ||
    (health <= 12 && food <= 17 && takingUrgentDamage) ||
    (health < 12 && food < 18 && !underThreat)
  );
  const shouldProposeEat = foregroundActive
    ? urgentEat
    : Boolean(urgentEat || food < (health < 20 ? 18 : 16));
  const canEat = Boolean(
    shouldProposeEat &&
    (urgentEat ? urgentMaintenanceReady : (idleCheckpoint && !underThreat && !inCombat))
  );
  return { urgentEat, shouldProposeEat, canEat };
}

export function isForegroundEatProtected({
  ownerTier = null,
  isCognitiveActive = false,
  foregroundActive = false,
  candidateTier = null,
  foregroundEating = false,
}: ForegroundEatProtectedInput = {}): boolean {
  // Tier 50 = COGNITIVE_TASK, Tier 40 = BODY_MAINTENANCE
  const isFg = ownerTier === 50 || isCognitiveActive || (ownerTier == null && foregroundActive);
  if (!isFg || candidateTier !== 40) return false;
  return Boolean(foregroundEating);
}
