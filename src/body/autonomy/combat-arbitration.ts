import { AUTONOMY_TIERS } from './stop-latch.js';

export interface CombatDecisionSovereigntyLike {
  emergency?: { kind?: string | null; canBlock?: boolean } | null;
  controlled?: boolean;
  cornerCounter?: boolean;
}

export interface CombatSovereigntyInput {
  ownedDecision?: unknown;
  combatPrepActive?: boolean;
  activeSlotTier?: number | null;
  decision?: CombatDecisionSovereigntyLike | null;
  escape?: boolean;
}

export interface CombatSovereigntyResult {
  allowTier20Preempt: boolean;
  routeToEncounter?: boolean;
  reason: 'encounter_controlled' | 'encounter_prep_protected' | 'tier20_required' | 'sovereign_tier30';
}

export interface ShieldOnMoveInput {
  inCombat?: boolean;
  isReflex?: boolean;
  args?: { awayFrom?: unknown; to?: unknown } | null;
  ctx?: {
    tier?: number | null;
    rangedOrigins?: readonly unknown[] | null;
    preferCover?: unknown;
    reflexIntent?: {
      tier?: number | null;
      rangedOrigins?: readonly unknown[] | null;
      ruleId?: string | null;
    } | null;
  } | null;
  hasOffhandShield?: boolean;
  shieldActive?: boolean;
}

/**
 * Single-sovereignty combat arbitration between active Tier 30 CombatEncounter
 * (including its startup/prep window) and Tier 20 ThreatResponse.
 *
 * Hard invariant:
 * - Tier 20 NEVER preempts an active or starting Tier 30 combat lease (only Tier 10 fatal hazards may preempt Tier 30).
 * - Outside active combat, Tier 20 only handles uncontrolled `creeper_fuse` emergencies (plus totem/deflect via observer);
 *   general escape (`break_contact` / `take_cover`) is routed into Tier 30 CombatEncounter instead of Tier 20 `mc.move`.
 */
export function evaluateCombatSovereignty({
  ownedDecision = false,
  combatPrepActive = false,
  activeSlotTier = null,
  decision = null,
}: CombatSovereigntyInput = {}): CombatSovereigntyResult {
  const emergency = decision?.emergency ?? null;
  if (ownedDecision || activeSlotTier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
    return { allowTier20Preempt: false, reason: 'encounter_controlled' };
  }
  if (combatPrepActive) {
    return { allowTier20Preempt: false, reason: 'encounter_prep_protected' };
  }
  if (decision?.cornerCounter) {
    return { allowTier20Preempt: false, reason: 'sovereign_tier30' };
  }
  if (emergency?.kind === 'creeper_fuse') {
    if (decision?.controlled) {
      return { allowTier20Preempt: false, routeToEncounter: true, reason: 'sovereign_tier30' };
    }
    return { allowTier20Preempt: true, reason: 'tier20_required' };
  }
  return { allowTier20Preempt: false, reason: 'sovereign_tier30' };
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
  if (isReflex && (args?.awayFrom || ctx?.rangedOrigins?.length || ctx?.preferCover || ctx?.reflexIntent?.rangedOrigins?.length || ctx?.reflexIntent?.tier === 20 || ctx?.tier === 20 || ctx?.reflexIntent?.ruleId === 'combat_emergency' || ctx?.reflexIntent?.ruleId === 'shield_block')) {
    return true;
  }
  return false;
}
