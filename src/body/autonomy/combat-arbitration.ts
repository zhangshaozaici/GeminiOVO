export interface CombatDecisionSovereigntyLike {
  emergency?: unknown;
  controlled?: boolean;
}

export interface CombatSovereigntyInput {
  ownedDecision?: unknown;
  combatPrepActive?: boolean;
  decision?: CombatDecisionSovereigntyLike | null;
  escape?: boolean;
}

export interface CombatSovereigntyResult {
  allowTier20Preempt: boolean;
  reason: 'encounter_controlled' | 'encounter_prep_protected' | 'tier20_required' | 'sovereign_tier30';
}

export interface ShieldOnMoveInput {
  inCombat?: boolean;
  isReflex?: boolean;
  args?: { awayFrom?: unknown } | null;
  ctx?: {
    rangedOrigins?: readonly unknown[] | null;
    preferCover?: unknown;
    reflexIntent?: {
      rangedOrigins?: readonly unknown[] | null;
      ruleId?: string | null;
    } | null;
  } | null;
  hasOffhandShield?: boolean;
  shieldActive?: boolean;
}

/**
 * Single-sovereignty combat arbitration between active tier 30 CombatEncounter
 * (including its sword-swap executePrepSteps window) and stateless tier 20 ThreatResponse.
 */
export function evaluateCombatSovereignty({
  ownedDecision = false,
  combatPrepActive = false,
  decision = null,
  escape = false,
}: CombatSovereigntyInput = {}): CombatSovereigntyResult {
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
}: ShieldOnMoveInput = {}): boolean {
  if (!hasOffhandShield || !shieldActive) return false;
  if (inCombat) return true;
  if (isReflex && (args?.awayFrom || ctx?.rangedOrigins?.length || ctx?.preferCover || ctx?.reflexIntent?.rangedOrigins?.length || ctx?.reflexIntent?.ruleId === 'combat_emergency')) {
    return true;
  }
  return false;
}
