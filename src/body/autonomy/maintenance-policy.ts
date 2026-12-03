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
}: Record<string, any> = {}) {
  // Hard gate: never initiate eating while in water.
  if (inWater) {
    return { urgentEat: false, shouldProposeEat: false, canEat: false };
  }
  const urgentEat = Boolean(
    food <= 6 ||
    (health <= 10 && food < 20) ||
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
  activeEat = null,
  epoch = null,
  now = 0,
}: Record<string, any> = {}): boolean {
  // Tier 50 = COGNITIVE_TASK, Tier 40 = BODY_MAINTENANCE
  const isFg = ownerTier === 50 || isCognitiveActive || (ownerTier == null && foregroundActive);
  if (!isFg || candidateTier !== 40) return false;
  if (foregroundEating) return true;
  if (activeEat && activeEat.epoch === epoch && now <= activeEat.until) return true;
  return false;
}
