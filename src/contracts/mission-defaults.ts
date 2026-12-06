/**
 * Shared mission defaults and autonomy priority constants.
 * Zero external imports so contracts/index.ts stays lightweight and cycle-free.
 */

/**
 * Six-tier arbitration priority scale (lowest integer = highest priority).
 */
export const AUTONOMY_TIERS = Object.freeze({
  VITAL_ESCAPE: 10,
  THREAT_RESPONSE: 20,
  COMBAT_DEFENSE: 30,
  BODY_MAINTENANCE: 40,
  COGNITIVE_TASK: 50,
  IDLE_AUTONOMY: 60,
} as const);

/**
 * Only fatal hazards that justify breaking stop-latch quiescence with a safe-only vital escape.
 */
export const FATAL_HAZARDS: Readonly<Set<string>> = Object.freeze(
  new Set(['lava', 'fire', 'suffocation', 'drowning']),
);

/**
 * Default edit caps for travel journeys by intent (matches sandbox travel playbook defaults).
 */
export function journeyEditDefaults(intent?: string | null): { maxBreak: number; maxPlace: number } {
  if (intent === 'surface' || intent === 'level') return { maxBreak: 128, maxPlace: 64 };
  if (intent === 'overland') return { maxBreak: 32, maxPlace: 32 };
  return { maxBreak: 32, maxPlace: 32 };
}
