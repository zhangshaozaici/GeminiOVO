/**
 * Single-sovereignty combat arbitration between active tier 30 CombatEncounter
 * (including its sword-swap executePrepSteps window) and stateless tier 20 ThreatResponse.
 */
export function evaluateCombatSovereignty({
  ownedDecision = false,
  combatPrepActive = false,
  decision = null,
  escape = false,
}: Record<string, any> = {}) {
  const emergency = decision?.emergency ?? null;
  if (ownedDecision && decision?.controlled) {
    return { allowTier20Preempt: false, reason: 'encounter_controlled' };
  }
  if (combatPrepActive && !emergency) {
    return { allowTier20Preempt: false, reason: 'encounter_prep_protected' };
  }
  const allowTier20Preempt = Boolean(
    emergency
      ? !(ownedDecision && decision?.controlled)
      : (escape && !ownedDecision && !combatPrepActive)
  );
  return { allowTier20Preempt, reason: allowTier20Preempt ? 'tier20_required' : 'sovereign_tier30' };
}

/**
 * Keeps the offhand shield raised during active combat OR tier 20 evasive retreat
 * so retreating from ranged/melee threats never drops shield guard mid-step.
 */
export function shouldKeepShieldOnMove({
  inCombat = false,
  isReflex = false,
  args = {},
  ctx = {},
  hasOffhandShield = false,
  shieldActive = false,
}: Record<string, any> = {}): boolean {
  if (!hasOffhandShield || !shieldActive) return false;
  if (inCombat) return true;
  if (isReflex && (args?.awayFrom || ctx?.rangedOrigins?.length || ctx?.preferCover || ctx?.reflexIntent?.rangedOrigins?.length || ctx?.reflexIntent?.ruleId === 'combat_emergency')) {
    return true;
  }
  return false;
}
