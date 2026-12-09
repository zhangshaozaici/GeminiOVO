import { isEntityTamed } from '../../contracts/index.js';
import { isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import { distance } from '../navigation/terrain.js';
import { isRangedThreatEntity } from '../world-query/index.js';
import type { CombatEntitySnapshot, ReflexBotLike, ReflexEntityLike, Vec3Like } from './types.js';

const OWNER_ATTACKER_TTL_MS = 10_000;
const OWNER_UNDER_ATTACK_MAX_RANGE = 24;
const OWNER_CLOSE_THREAT_MAX_RANGE = 16;

export interface BoundOwnerInfo {
  entity: ReflexEntityLike;
  id: number | null;
  name: string | null;
  uuid: string | null;
  pos: Vec3Like;
  dist: number;
}

export interface OwnerGuardEvaluation {
  active: boolean;
  reason?: 'owner_under_attack' | 'owner_close_threat';
  threatLevel?: 'IMMEDIATE_LETHAL' | 'ACTIVE_ENGAGEMENT';
  lifeSaving?: boolean;
  target?: CombatEntitySnapshot;
  owner?: BoundOwnerInfo;
}

function resolveBoundOwners(
  driver: MineflayerDriverHost,
  bot: ReflexBotLike,
  botPos: Vec3Like,
  maxDist = OWNER_UNDER_ATTACK_MAX_RANGE,
): BoundOwnerInfo[] {
  const out: BoundOwnerInfo[] = [];
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === bot.entity || e.isValid === false || !e.position || !isPlayerEntity(e)) continue;
    const dist = distance(e.position, botPos);
    if (dist > maxDist) continue;
    const name = e.username ?? e.name ?? null;
    const uuid = e.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
    if (!driver.ownerRegistry?.isOwner({ name, uuid })) continue;
    out.push({
      entity: e,
      id: typeof e.id === 'number' ? e.id : null,
      name,
      uuid,
      pos: e.position,
      dist,
    });
  }
  out.sort((a, b) => a.dist - b.dist);
  return out;
}

function isEligibleGuardTarget(
  e: CombatEntitySnapshot | null | undefined,
  botPos: Vec3Like,
  botId: number | string | null | undefined,
): e is CombatEntitySnapshot {
  if (!e || e.id === botId || isPlayerEntity(e) || isNonCombatEntity(e) || isEntityTamed(e)) return false;
  if (e.name === 'ender_dragon' && distance(botPos, e.pos) > 6) return false;
  return true;
}

export function evaluateOwnerGuard({
  driver,
  session,
  bot,
  entities,
  defs,
  hasWeapon,
  now,
}: {
  driver: MineflayerDriverHost;
  session: DriverSession;
  bot: ReflexBotLike;
  entities: ReadonlyArray<CombatEntitySnapshot>;
  defs: Record<string, { type?: string; category?: string } | undefined> | undefined;
  hasWeapon: boolean;
  now: number;
}): OwnerGuardEvaluation {
  const botPos = bot.entity?.position;
  const hp = bot.health ?? 20;
  if (!botPos || hp <= 8) return { active: false };
  const owners = resolveBoundOwners(driver, bot, botPos, OWNER_UNDER_ATTACK_MAX_RANGE);
  if (!owners.length) return { active: false };
  const botId = bot.entity?.id;

  const ownerAttackers = session.ownerAttackers;
  if (ownerAttackers instanceof Map && ownerAttackers.size > 0) {
    let bestTarget: CombatEntitySnapshot | undefined;
    let bestOwner: BoundOwnerInfo | undefined;
    let bestScore = Infinity;
    for (const [id, rec] of ownerAttackers) {
      if (!rec || now - rec.at > OWNER_ATTACKER_TTL_MS) {
        ownerAttackers.delete(id);
        continue;
      }
      const ent = entities.find((e) => e.id === id);
      if (!isEligibleGuardTarget(ent, botPos, botId)) continue;
      const d = distance(botPos, ent.pos);
      if (d > OWNER_UNDER_ATTACK_MAX_RANGE) continue;
      const owner = (rec.ownerId != null ? owners.find((o) => o.id === rec.ownerId) : undefined) ?? owners[0];
      if (!owner) continue;
      if (d < bestScore) {
        bestScore = d;
        bestTarget = ent;
        bestOwner = owner;
      }
    }
    if (bestTarget && bestOwner) {
      return {
        active: true,
        reason: 'owner_under_attack',
        threatLevel: 'IMMEDIATE_LETHAL',
        lifeSaving: true,
        target: bestTarget,
        owner: bestOwner,
      };
    }
  }

  if (session.lastOwnerDamageAt != null && now - session.lastOwnerDamageAt <= 3000) {
    let bestTarget: CombatEntitySnapshot | undefined;
    let bestOwner: BoundOwnerInfo | undefined;
    let bestDist = Infinity;
    for (const owner of owners) {
      for (const e of entities) {
        if (!isEligibleGuardTarget(e, botPos, botId)) continue;
        if (!isHostileEntity(e, defs) && e.aggressive !== true) continue;
        const ownerDist = distance(owner.pos, e.pos);
        if (ownerDist <= 5.5 && (e.hasLineOfSight === true || ownerDist <= 4.0) && ownerDist < bestDist) {
          bestDist = ownerDist;
          bestTarget = e;
          bestOwner = owner;
        }
      }
    }
    if (bestTarget && bestOwner) {
      return {
        active: true,
        reason: 'owner_under_attack',
        threatLevel: 'IMMEDIATE_LETHAL',
        lifeSaving: true,
        target: bestTarget,
        owner: bestOwner,
      };
    }
  }

  if (!hasWeapon || hp < 12) return { active: false };
  const closeOwners = owners.filter((o) => o.dist <= OWNER_CLOSE_THREAT_MAX_RANGE);
  if (!closeOwners.length) return { active: false };

  let closeTarget: CombatEntitySnapshot | undefined;
  let closeOwner: BoundOwnerInfo | undefined;
  let closeDist = Infinity;
  for (const owner of closeOwners) {
    for (const e of entities) {
      if (!isEligibleGuardTarget(e, botPos, botId)) continue;
      if (!isHostileEntity(e, defs) && e.aggressive !== true) continue;
      const ownerDist = distance(owner.pos, e.pos);
      const ranged = Boolean(e.isRanged || isRangedThreatEntity(e));
      const isCreeper = e.name === 'creeper';
      const threatHit =
        (isCreeper && ownerDist <= 6.0 && !e.fusing) ||
        (ranged && ownerDist <= 12.0 && (e.hasLineOfSight === true || Boolean((e as { drawing?: unknown }).drawing))) ||
        (!isCreeper && !ranged && ownerDist <= 5.5);
      if (threatHit && ownerDist < closeDist) {
        closeDist = ownerDist;
        closeTarget = e;
        closeOwner = owner;
      }
    }
  }
  if (closeTarget && closeOwner) {
    return {
      active: true,
      reason: 'owner_close_threat',
      threatLevel: 'ACTIVE_ENGAGEMENT',
      lifeSaving: false,
      target: closeTarget,
      owner: closeOwner,
    };
  }
  return { active: false };
}

export function selectProactiveIdleTarget({
  driver,
  bot,
  entities,
  defs,
  hasWeapon,
  foregroundActive,
  inWater,
}: {
  driver: MineflayerDriverHost;
  bot: ReflexBotLike;
  entities: ReadonlyArray<CombatEntitySnapshot>;
  defs: Record<string, { type?: string; category?: string } | undefined> | undefined;
  hasWeapon: boolean;
  foregroundActive: boolean;
  inWater: boolean;
}): CombatEntitySnapshot | null {
  const botPos = bot.entity?.position;
  if (
    !botPos ||
    foregroundActive ||
    !driver.autoDefend ||
    inWater ||
    bot.currentWindow ||
    driver.stopLatch?.halted ||
    !hasWeapon ||
    (bot.health ?? 20) < 12 ||
    (bot.food ?? 20) < 10
  ) {
    return null;
  }
  const botId = bot.entity?.id;
  let best: CombatEntitySnapshot | null = null;
  let bestDist = Infinity;
  for (const e of entities) {
    if (!isEligibleGuardTarget(e, botPos, botId)) continue;
    if (!isHostileEntity(e, defs)) continue;
    const d = distance(botPos, e.pos);
    if (d > 12) continue;
    if (e.hasLineOfSight !== true && d > 8) continue;
    if (d < bestDist) {
      bestDist = d;
      best = e;
    }
  }
  return best;
}
