import type {
  CombatContact,
  CombatEntityLike,
  CombatImpact,
  DamageWindowLike,
  HostileProjectileLike,
  RecentAttackersLike,
  Vec3Like,
} from '../combat/types.js';

const NON_COMBAT_DAMAGE_CAUSES: ReadonlySet<string> = new Set([
  'fall',
  'fire',
  'on_fire',
  'in_fire',
  'lava',
  'drowning',
  'starve',
  'suffocate',
  'cactus',
  'sweet_berry_bush',
  'freeze',
  'magma',
  'hot_floor',
  'in_wall',
  'cramming',
  'fly_into_wall',
  'stalactite',
  'stalagmite',
  'out_of_world',
  'dry_out',
]);

export const PASSIVE_DOT_CAUSES: ReadonlySet<string> = new Set([
  'drowning',
  'fire',
  'on_fire',
  'in_fire',
  'poison',
  'magic',
  'wither',
]);

export function normalizeDamageCause(cause: unknown): string | null {
  if (typeof cause !== 'string') return null;
  const trimmed = cause.trim();
  if (!trimmed) return null;
  const snake = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (snake === 'drown') return 'drowning';
  return snake;
}

export function isNonCombatDamageCause(cause: unknown): boolean {
  const norm = normalizeDamageCause(cause);
  return norm != null && NON_COMBAT_DAMAGE_CAUSES.has(norm);
}

export function isHostileDamageEvent(event: { sourceId?: unknown; cause?: unknown } | null | undefined): boolean {
  if (!event) return false;
  if (event.sourceId != null) return true;
  return !isNonCombatDamageCause(event.cause);
}

export function hasRecentHostileDamage(
  damageWindow: DamageWindowLike | null | undefined,
  now: number,
  windowMs = 6000,
): boolean {
  if (!damageWindow || typeof damageWindow !== 'object') return false;
  const events = Array.isArray(damageWindow.events) ? damageWindow.events : null;
  if (events && events.length > 0) {
    return events.some((e) => {
      if (!e || !(Number.isFinite(e.amount) && e.amount > 0)) return false;
      if (!isHostileDamageEvent(e)) return false;
      if (typeof e.at === 'number' && Number.isFinite(e.at)) {
        return now - e.at <= windowMs;
      }
      return true;
    });
  }
  const loss = damageWindow.hostileLoss ?? damageWindow.totalLoss ?? 0;
  if (!(typeof loss === 'number' && Number.isFinite(loss) && loss > 0)) return false;
  const lastAt = damageWindow.lastHostileDamageAt ?? damageWindow.lastNonDrowningDamageAt ?? damageWindow.lastDamageAt ?? null;
  return lastAt != null && Number.isFinite(lastAt) && now - lastAt <= windowMs;
}

export type ThreatPreemptionLevel = 'IMMEDIATE_LETHAL' | 'ACTIVE_ENGAGEMENT' | 'AMBIENT_PRESENCE';

export interface ThreatPreemptionResult {
  level: ThreatPreemptionLevel;
  allowForegroundPreempt: boolean;
  reason: string;
}

export interface ClassifyThreatPreemptionInput {
  entity?: CombatEntityLike | {
    id?: number | string | null;
    name?: string;
    pos?: { x?: number; y?: number; z?: number } | null;
    position?: { x?: number; y?: number; z?: number } | null;
    hasLineOfSight?: boolean;
    los?: boolean;
    geometry?: { visible?: boolean | null } | null;
    isRanged?: boolean;
    fusing?: boolean;
    drawing?: boolean;
    chargingCrossbow?: boolean;
  } | null;
  contact?: CombatContact | null;
  botPos?: { x?: number; y?: number; z?: number } | null;
  dist?: number;
  losConfirmed?: boolean;
  drawing?: boolean;
  isRanged?: boolean;
  fusing?: boolean;
  recentAttackers?: RecentAttackersLike;
  damageWindow?: DamageWindowLike | null;
  impacts?: readonly CombatImpact[] | null;
  projectiles?: readonly HostileProjectileLike[] | readonly unknown[] | unknown | null;
  withinLeash?: boolean;
  ownerThreat?: 'under_attack' | 'close_threat' | null;
  now?: number;
}

function isAttackerRecent(
  id: number | string | null | undefined,
  recentAttackers: RecentAttackersLike | undefined,
  now: number,
): boolean {
  if (id == null || !recentAttackers) return false;
  if (recentAttackers instanceof Set) return recentAttackers.has(id);
  if (recentAttackers instanceof Map) {
    const entry = recentAttackers.get(id);
    if (entry == null) return false;
    const at = typeof entry === 'number' ? entry : entry.at;
    return typeof at === 'number' && Number.isFinite(at) ? now - at <= 8000 : true;
  }
  return false;
}

export function classifyThreatPreemption(input: ClassifyThreatPreemptionInput = {}): ThreatPreemptionResult {
  const now = input.now ?? Date.now();
  const entity = input.entity ?? input.contact?.entity ?? null;
  const contact = input.contact ?? null;
  const ePos = entity?.pos ?? entity?.position ?? contact?.pos ?? null;
  const botPos = input.botPos ?? null;
  const dist = typeof input.dist === 'number' && Number.isFinite(input.dist)
    ? input.dist
    : (contact && Number.isFinite(contact.dist)
        ? contact.dist
        : (ePos?.x != null && ePos?.y != null && ePos?.z != null && botPos?.x != null && botPos?.y != null && botPos?.z != null
            ? Math.hypot(ePos.x - botPos.x, ePos.y - botPos.y, ePos.z - botPos.z)
            : Infinity));
  const dy = ePos?.y != null && botPos?.y != null ? Math.abs(ePos.y - botPos.y) : 0;

  const explicitLos = entity?.hasLineOfSight ?? entity?.geometry?.visible ?? entity?.los;
  const losConfirmed = input.losConfirmed ?? (
    contact
      ? (contact.losConfirmed ?? (contact.losKnown === false ? false : Boolean(contact.los)))
      : (explicitLos !== undefined && explicitLos !== null ? Boolean(explicitLos) : false)
  );
  const fusing = Boolean(
    input.fusing ??
    contact?.fuse?.active ??
    (entity?.name === 'creeper' && entity?.fusing),
  );
  const drawing = Boolean(input.drawing ?? contact?.drawing ?? entity?.drawing ?? entity?.chargingCrossbow);
  const isRanged = Boolean(input.isRanged ?? contact?.profile?.ranged ?? entity?.isRanged);
  const entityId = entity?.id ?? null;

  if (input.ownerThreat === 'under_attack') {
    return { level: 'IMMEDIATE_LETHAL', allowForegroundPreempt: true, reason: 'owner_under_attack' };
  }
  if (input.ownerThreat === 'close_threat') {
    return { level: 'ACTIVE_ENGAGEMENT', allowForegroundPreempt: true, reason: 'owner_close_threat' };
  }

  const hasCreeperFuse = Boolean(
    (fusing && dist <= 7) ||
    input.impacts?.some((imp) => imp.kind === 'creeper_fuse' && (entityId == null || imp.source?.entity?.id === entityId)),
  );
  if (hasCreeperFuse) {
    return { level: 'IMMEDIATE_LETHAL', allowForegroundPreempt: true, reason: 'creeper_fuse' };
  }

  const hasProjectileImpact = Boolean(
    input.impacts?.some((imp) =>
      imp.kind === 'projectile' &&
      (entityId == null || imp.source?.projectile?.shooterId == null || imp.source?.projectile?.shooterId === entityId)),
  );
  if (hasProjectileImpact) {
    return { level: 'IMMEDIATE_LETHAL', allowForegroundPreempt: true, reason: 'projectile_trajectory' };
  }

  const recentAttacker = isAttackerRecent(entityId, input.recentAttackers, now);
  const recentHostileDmg = hasRecentHostileDamage(input.damageWindow, now, 3000);
  if (dist <= 12 && (recentAttacker || (recentHostileDmg && losConfirmed))) {
    return { level: 'IMMEDIATE_LETHAL', allowForegroundPreempt: true, reason: 'recent_hostile_hit' };
  }

  if (dist <= 4.0 && losConfirmed) {
    return { level: 'IMMEDIATE_LETHAL', allowForegroundPreempt: true, reason: 'point_blank_hostile' };
  }

  if (input.withinLeash === false) {
    return { level: 'AMBIENT_PRESENCE', allowForegroundPreempt: false, reason: 'outside_active_leash' };
  }

  const shootingProjectile = Boolean(
    entityId != null &&
    Array.isArray(input.projectiles) &&
    input.projectiles.some((p) => (p as { shooterId?: unknown } | null | undefined)?.shooterId === entityId),
  );
  if (isRanged && dist <= 12 && losConfirmed && (drawing || shootingProjectile)) {
    return { level: 'ACTIVE_ENGAGEMENT', allowForegroundPreempt: true, reason: 'ranged_aiming' };
  }

  if (!isRanged && dist <= 7.5 && losConfirmed && dy <= 3) {
    return { level: 'ACTIVE_ENGAGEMENT', allowForegroundPreempt: true, reason: 'close_melee_closing' };
  }

  return { level: 'AMBIENT_PRESENCE', allowForegroundPreempt: false, reason: 'ambient_presence' };
}
