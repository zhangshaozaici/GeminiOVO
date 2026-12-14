import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import { distance } from '../navigation/terrain.js';
import { chooseFood } from '../policies.js';
import { shouldAllowReflexEat } from '../autonomy/maintenance-policy.js';
import { classifyThreatPreemption, hasRecentHostileDamage } from '../autonomy/threat-preemption-policy.js';
import { AUTONOMY_TIERS as T } from '../autonomy-stack.js';
import { chooseBetterArmor, RECOVERED_HP } from '../combat/defense-planner.js';
import { buildFullCombatKit, createCombatEpisodeStore, evaluateDefenseIntent } from '../combat/defense-adapter.js';
import type { CombatDecision, StepEvaluator } from '../combat/types.js';
import { isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import { evaluateOwnerGuard, selectProactiveIdleTarget } from './owner-guard-policy.js';
import { type buildThreatSample, isRangedThreatEntity, readEntityStatusEffects } from '../world-query/index.js';
import { equipmentSlots, handSlot, readAuthoritativeItems } from '../inventory/player-slots.js';
import {
  isRecord,
  type AddCandidateFn,
  type CalmMaintenanceProposal,
  type CombatEntitySnapshot,
  type ReflexBotLike,
  type ReflexEntityLike,
  type ReflexItemStackLike,
  type ReflexLocomotionLike,
  type ReflexObservationMap,
  type TerrainViewLike,
  type Vec3Like,
} from './types.js';

type ReflexSession = DriverSession & {
  lastReflexInWater?: boolean;
};

type ThreatSampleLike = ReturnType<typeof buildThreatSample> & {
  airSupply: number | null;
  oxygenLevel: number | null;
  rangedCount: number;
};

interface DefenseEquipmentSlots {
  head: ReflexItemStackLike | null;
  torso: ReflexItemStackLike | null;
  legs: ReflexItemStackLike | null;
  feet: ReflexItemStackLike | null;
  offhand: ReflexItemStackLike | null;
  hand: ReflexItemStackLike | null;
}

export type FullCombatKit = ReturnType<typeof buildFullCombatKit>;
type CombatEpisodeStore = ReturnType<typeof createCombatEpisodeStore>;

interface DefenseCacheEntry {
  key: string;
  equipment: DefenseEquipmentSlots;
  bagItems: ReflexItemStackLike[];
  armorUpgrade: ReturnType<typeof chooseBetterArmor>;
  kitStateKey: string | null;
  kit: FullCombatKit | null;
}

export interface DefenseContactLike {
  entity: { id?: number | string | null };
  los?: boolean;
  fuse?: { active?: boolean } | null;
}

export type DefensePlanLike = ReturnType<typeof evaluateDefenseIntent>;

export interface ApplyDefensePlanContext {
  entities: CombatEntitySnapshot[];
  recent: Set<number>;
  threatSample: ThreatSampleLike;
  idleCheckpoint?: boolean;
  foregroundActive?: boolean;
  returning?: boolean;
  fgEscaping: boolean;
  kit: FullCombatKit;
}

export interface ProposeMaintenanceInput {
  add: AddCandidateFn;
  candidates: ReflexObservationMap;
  s: ReflexSession;
  bot: ReflexBotLike;
  botEntity: ReflexEntityLike;
  motion: ReflexLocomotionLike;
  inWater: boolean;
  underThreat: boolean;
  foregroundActive: boolean;
  urgentMaintenanceReady: boolean;
  idleCheckpoint: boolean;
  recent: Set<number>;
  threatSample: ThreatSampleLike;
  kit: FullCombatKit;
  calmMaintenanceProposal: CalmMaintenanceProposal | null;
}

function getItems(driver: MineflayerDriverHost, bot: ReflexBotLike, start = 9, end = 46): ReflexItemStackLike[] {
  if (typeof driver.authoritativeItems === 'function') {
    return driver.authoritativeItems(bot, start, end);
  }
  return readAuthoritativeItems(driver.ledger, bot, start, end);
}

function isDefenseCache(value: unknown): value is DefenseCacheEntry {
  return isRecord(value) && typeof value.key === 'string' && Array.isArray(value.bagItems) && isRecord(value.equipment);
}

function isCombatEpisodeStore(value: unknown): value is CombatEpisodeStore {
  return isRecord(value) && typeof value.reset === 'function';
}

function isStepEvaluator(value: unknown): value is StepEvaluator {
  return typeof value === 'function';
}

function isCombatDecision(value: unknown): value is CombatDecision {
  return isRecord(value) && 'snapshot' in value && 'disposition' in value;
}

export function planReflexDefense(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  now: number,
  entities: CombatEntitySnapshot[],
  recent: Set<number>,
  threatSample: ThreatSampleLike,
  cachedTerrain?: TerrainViewLike,
  opts: { ownerDefense?: boolean } = {},
): { plan: DefensePlanLike; kit: FullCombatKit; threats: ReadonlyArray<DefenseContactLike> } {
  const pos = bot.entity?.position ?? { x: 0, y: 0, z: 0 }, defs = driver.data.entitiesByName;
  const qb = bot.quickBarSlot ?? 0;
  const dim = bot.game?.dimension ?? s.dimension ?? 'overworld';
  const cacheKey = `${driver.ledger.seq}|${driver.ledger.armorSeq}|${driver.ledger.windowGeneration}|${qb}|${dim}`;
  let defCache: DefenseCacheEntry | null = isDefenseCache(s._defenseCache) ? s._defenseCache : null;
  if (!defCache || defCache.key !== cacheKey) {
    const slotItem = (dest: string): ReflexItemStackLike | null => {
      const slot = dest === 'hand' ? handSlot(bot) : equipmentSlots[dest];
      if (slot == null) return null;
      const li = driver.ledger.item(slot);
      if (!li) return null;
      const bi = bot.inventory?.slots?.[slot];
      return bi?.name === li.name ? { ...li, ...bi, slot } : { ...li, slot };
    };
    const equipment: DefenseEquipmentSlots = {
      head: slotItem('head'), torso: slotItem('torso'), legs: slotItem('legs'), feet: slotItem('feet'),
      offhand: slotItem('off-hand'), hand: slotItem('hand'),
    };
    const bagItems = getItems(driver, bot, 9, 45);
    const armorUpgrade = chooseBetterArmor(bagItems, equipment, { dimension: dim });
    defCache = { key: cacheKey, equipment, bagItems, armorUpgrade, kitStateKey: null, kit: null };
    s._defenseCache = defCache;
  }
  const { equipment, bagItems, armorUpgrade } = defCache;
  const episodeStore: CombatEpisodeStore = isCombatEpisodeStore(s._combatEpisodeStore)
    ? s._combatEpisodeStore
    : (s._combatEpisodeStore = createCombatEpisodeStore(driver.autonomy?.unreachableCache));
  // Respect only authoritative server shield cooldown (set_cooldown / entity_status(30)),
  // removing the artificial 600ms local SHIELD_REBLOCK_COOLDOWN_MS self-lock.
  const shieldCooldownMs = typeof driver.itemCooldownRemainingMs === 'function' ? driver.itemCooldownRemainingMs('shield', now) : 0;
  const terrain = cachedTerrain ?? driver.terrain().cached(), leash = driver.activeLeash(bot);
  const kitStateKey = `${s.shieldRaised ? 1 : 0}|${shieldCooldownMs > 0 ? 1 : 0}`;
  let kit = defCache.kitStateKey === kitStateKey ? defCache.kit : null;
  if (!kit) {
    kit = buildFullCombatKit({
      items: bagItems, equipment, foodsByName: driver.data.foodsByName,
      shieldRaised: s.shieldRaised, shieldCooldownMs,
    });
    defCache.kit = kit;
    defCache.kitStateKey = kitStateKey;
  }
  const rawEncounter: unknown = typeof s.combat?.preview === 'function' ? s.combat.preview() : undefined;
  const encounterDecision = isCombatDecision(rawEncounter) ? rawEncounter : undefined;
  const stepEvaluator = isStepEvaluator(driver.combatStepEvaluator) ? driver.combatStepEvaluator : undefined;
  const hpNow = bot.health ?? 20;
  if (hpNow >= RECOVERED_HP || (!s.combat && threatSample.threats.length === 0)) {
    driver.autonomy.recordCombatRecovery?.(false, driver.epoch, driver.stopGeneration);
  }
  const localSectionRev = threatSample.scope?.localSectionRev ?? driver.worldQuery?.localSectionRev?.(pos, 1) ?? 0;
  const retreatBlocked = driver.autonomy.isRetreatSuppressed?.(pos, localSectionRev, driver.epoch, now) ?? false;
  const ownerDefense = Boolean(
    opts.ownerDefense ||
    (s.ownerAttackers instanceof Map && s.ownerAttackers.size > 0) ||
    (s.lastOwnerDamageAt != null && now - s.lastOwnerDamageAt <= 3000),
  );
  const plan: DefensePlanLike = evaluateDefenseIntent({
    threatSample, pos, terrain, liveEntities: bot.entities, entitiesByName: defs,
    kit, episodeStore, armorUpgrade, defensiveEditAllowance: driver.profile?.defensiveEditAllowance ?? 0,
    stepEvaluator,
    inside: (p: Vec3Like) => driver.autonomy.isWithinLeash(p, leash), encounterDecision,
    now, items: bagItems, equipment, recentAttackers: recent, shieldCooldownMs,
    shieldRaisedAt: s.shieldRaisedAt,
    velocity: bot.entity?.velocity, yaw: bot.entity?.yaw, onGround: bot.entity?.onGround,
    inWater: Boolean(bot.entity?.isInWater || terrain.at(pos).isWater), airSupply: threatSample?.airSupply,
    recovering: driver.autonomy.combatRecovering(driver.epoch, driver.stopGeneration),
    retreatBlocked,
    hasCombatLease: Boolean(s.combat),
    ownerDefense,
  });
  const focus = plan.decision.target;
  if (focus?.los) {
    const e = entities.find(ent => ent.id === focus.entity.id);
    if (e) e.hasLineOfSight = true;
  }
  return { plan, kit, threats: plan.decision.snapshot.contacts };
}

export const FOREGROUND_RETREAT_DEFER_MIN_DIST = 2.5;

export function shouldDeferToForegroundEscape(
  fgEscaping: boolean,
  plan: DefensePlanLike,
  entities: ReadonlyArray<CombatEntitySnapshot>,
  pos: Vec3Like,
): boolean {
  if (!fgEscaping) return false;
  const isCreeperFuse = plan.reason === 'creeper_fuse' || plan.decision.emergency?.kind === 'creeper_fuse';
  if (isCreeperFuse) return false;
  const nearestThreatDist = entities.reduce(
    (m, e) => (!isPlayerEntity(e) && !isNonCombatEntity(e) ? Math.min(m, distance(pos, e.pos)) : m),
    Infinity,
  );
  return nearestThreatDist > FOREGROUND_RETREAT_DEFER_MIN_DIST;
}

export function applyReflexDefensePlan(
  driver: MineflayerDriverHost,
  add: AddCandidateFn,
  s: ReflexSession,
  bot: ReflexBotLike,
  plan: DefensePlanLike,
  { entities, recent, threatSample, idleCheckpoint, foregroundActive, returning, fgEscaping, kit }: ApplyDefensePlanContext,
): CalmMaintenanceProposal | null {
  const pos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
  const contactsById = new Map(plan.decision.snapshot.contacts.map((c) => [c.entity.id, c]));
  const tookRecentDamage = hasRecentHostileDamage(threatSample.damageWindow, threatSample.sampleAt, 2500);
  const leash = driver.activeLeash(bot);
  const foregroundCalmGate = (e: CombatEntitySnapshot | null | undefined): boolean => {
    if (!foregroundActive) return true;
    if (!e) return false;
    if (recent.has(e.id)) return true;
    const contact = contactsById.get(e.id);
    const preemption = classifyThreatPreemption({
      entity: e,
      contact,
      botPos: pos,
      recentAttackers: recent,
      damageWindow: threatSample.damageWindow,
      impacts: plan.decision.impacts,
      projectiles: threatSample.projectiles,
      withinLeash: driver.autonomy.isWithinLeash(e.pos, leash),
      now: threatSample.sampleAt,
    });
    if (preemption.level === 'IMMEDIATE_LETHAL') return true;
    if (preemption.level === 'AMBIENT_PRESENCE') return false;
    if (e.isRanged || isRangedThreatEntity(e)) {
      const activelyShooting = Boolean(
        contact?.drawing ||
        threatSample.projectiles.some((p) => p.shooterId === e.id) ||
        plan.decision.impacts.some((imp) => imp.kind === 'projectile' && imp.source?.projectile?.shooterId === e.id),
      );
      return activelyShooting && distance(e.pos, pos) <= 12 && e.hasLineOfSight === true;
    }
    return preemption.allowForegroundPreempt;
  };
  const inCombat = Boolean(s.combat || s.combatPrepActive);
  const idleMaintenance = Boolean(idleCheckpoint) && !foregroundActive && !returning && !driver.stopLatch.halted &&
    !s.activeWrite && !inCombat && !threatSample.damageWindow.totalLoss;
  const isCreeperFuse = plan.reason === 'creeper_fuse' || plan.decision.emergency?.kind === 'creeper_fuse';
  const fuseControlledForEncounter = Boolean(
    !inCombat && driver.autoDefend && plan.decision.controlled && isCreeperFuse,
  );
  // Tier 20 keeps ONLY 3 instant lifesavers (never preempting active Tier 30 combat):
  // 1) totem_emergency_swap, 2) deflect_* (ghast fireball), 3) non-combat creeper_fuse shield/evade (range: 0.25).
  if (!inCombat) {
    if (plan.action === 'equip_totem' && plan.slot != null && !bot.currentWindow && !driver.prepared) {
      add(T.THREAT_RESPONSE, 'mc.equip', {
        item: 'totem_of_undying', slot: plan.slot, destination: 'off-hand',
      }, { urgent: true, safeOnly: true, reason: plan.reason ?? 'totem_emergency_swap' });
    } else if (plan.action === 'deflect' && plan.entityId != null) {
      add(T.THREAT_RESPONSE, 'mc.attack', {
        entityId: plan.entityId, target: plan.targetName ?? 'fireball', mode: 'melee', radius: 5, maxHits: 1, timeoutMs: 1200,
      }, { urgent: true, safeOnly: true, reason: plan.reason ?? 'deflect_projectile', targetId: plan.entityId });
    } else if (isCreeperFuse && !fuseControlledForEncounter) {
      const fuseTarget = entities.find(e => e.id === plan.targetId) ?? entities.find(e => e.fusing);
      if (!foregroundActive || !fuseTarget || foregroundCalmGate(fuseTarget)) {
        if (plan.action === 'shield_block') {
          add(T.THREAT_RESPONSE, 'mc.use', {
            via: 'held', hand: 'off', gesture: 'hold', holdMs: plan.holdMs ?? 500, aim: plan.aim,
          }, { urgent: true, safeOnly: true, reason: 'creeper_fuse', targetId: plan.targetId });
        } else if (plan.retreatTo || plan.awayFrom) {
          add(T.THREAT_RESPONSE, 'mc.move', {
            ...(plan.retreatTo ? { to: plan.retreatTo, range: 0.25 } : { awayFrom: plan.awayFrom, distance: 8 }),
            route: 'safe',
            maxBreak: 0,
            maxPlace: 0,
            allowParkour: false,
            allowLongParkour: false,
            timeoutMs: 1500,
          }, {
            urgent: true, safeOnly: true, bypassWorkLeash: true, reason: 'creeper_fuse', targetId: plan.targetId,
          });
        }
      }
    } else if (plan.disposition === 'equip_shield' && plan.slot != null && !bot.currentWindow && !driver.prepared && idleMaintenance && !plan.decision.snapshot.contacts.length) {
      return {
        id: 'mc.equip',
        args: { slot: plan.slot, destination: 'off-hand' },
        extra: { safeOnly: true, urgent: false, reason: plan.reason ?? 'calm_equip_shield', ruleId: 'reflex_equip_shield' },
      };
    }
  }
  // Route both fight AND unarmed/low-HP/outmatched escape dispositions into unified Tier 30 CombatEncounter
  // (shield equip, kiting, and isEscapeDisposition withdrawal all execute inside one sovereign Tier 30 lease).
  const isEscapePlan = plan.disposition === 'break_contact' || plan.disposition === 'take_cover';
  const hasActiveEscapeDanger = Boolean(
    recent.size > 0 ||
    tookRecentDamage ||
    (bot.health ?? 20) <= 10 ||
    plan.decision.impacts.some((imp) => imp.kind === 'projectile') ||
    plan.decision.snapshot.contacts.some((c) => !c.huntOnly && c.profile.ranged && (c.losConfirmed ?? c.los) && (c.drawing || threatSample.projectiles.some((p) => p.shooterId === c.entity.id))) ||
    (plan.decision.pressure?.outmatched && plan.decision.snapshot.contacts.filter((c) => !c.huntOnly && (c.losConfirmed ?? c.los)).length >= 2)
  );
  const escapeNeedsEncounter = Boolean(
    isEscapePlan &&
    !isCreeperFuse &&
    plan.decision.sawDanger &&
    hasActiveEscapeDanger,
  );
  const deferToForegroundEscape = shouldDeferToForegroundEscape(fgEscaping, plan, entities, pos);
  const inWaterNow = Boolean(bot.entity?.isInWater || driver.terrain().at(pos).isWater);
  const ownerGuard = evaluateOwnerGuard({
    driver, session: s, bot, entities, defs: driver.data.entitiesByName, hasWeapon: kit.hasWeapon, now: threatSample.sampleAt,
  });
  const proactiveTarget = ownerGuard.active ? null : selectProactiveIdleTarget({
    driver, bot, entities, defs: driver.data.entitiesByName, hasWeapon: kit.hasWeapon, foregroundActive: Boolean(foregroundActive), inWater: inWaterNow,
  });
  const rangedCapable = Boolean(kit.hasRangedWeapon && kit.hasAmmo);
  if (ownerGuard.active && ownerGuard.target && driver.autoDefend && !inCombat && !deferToForegroundEscape && !isCreeperFuse) {
    const gt = ownerGuard.target;
    add(T.COMBAT_DEFENSE, 'mc.attack',
      {
        entityId: gt.id, target: gt.name, mode: 'auto',
        radius: Math.min(32, Math.max(12, Math.ceil(distance(pos, gt.pos) + 4))),
        maxHits: 12, timeoutMs: 8000,
      },
      {
        targetId: gt.id,
        target: gt.name,
        targetPos: gt.pos,
        reason: ownerGuard.reason,
        ownerDefense: true,
        bypassWorkLeash: true,
        ...(rangedCapable && { rangedCapable: true }),
        ...(ownerGuard.lifeSaving && { lifeSaving: true }),
      });
  } else if ((plan.disposition === 'fight' || fuseControlledForEncounter || escapeNeedsEncounter || (!foregroundActive && proactiveTarget && !isEscapePlan && !isCreeperFuse)) &&
      driver.autoDefend && !inCombat && !deferToForegroundEscape) {
    const target =
      entities.find(e => e.id === plan.targetId) ??
      entities.find(e => e.fusing) ??
      entities.find(e => recent.has(e.id)) ??
      entities.find(e => !isPlayerEntity(e) && !isNonCombatEntity(e) && (e.hasLineOfSight === true || distance(pos, e.pos) <= 6)) ??
      proactiveTarget ?? undefined;
    const isProactiveOnly = Boolean(!foregroundActive && proactiveTarget && target === proactiveTarget && plan.disposition !== 'fight');
    if (target && !isPlayerEntity(target) && !isNonCombatEntity(target) &&
        !(target.name === 'ender_dragon' && (foregroundActive || distance(pos, target.pos) > 6)) &&
        (isProactiveOnly || target.hasLineOfSight === true || recent.has(target.id) || target.fusing || escapeNeedsEncounter) &&
        (isProactiveOnly || foregroundCalmGate(target))) {
      add(T.COMBAT_DEFENSE, 'mc.attack',
        {
          entityId: target.id, target: target.name, mode: 'auto',
          radius: Math.min(32, Math.max(12, Math.ceil(distance(pos, target.pos) + 4))),
          maxHits: 12, timeoutMs: 8000,
        },
        {
          targetId: target.id,
          target: target.name,
          targetPos: target.pos,
          reason: isProactiveOnly ? 'proactive_hostile_clear' : (plan.reason ?? undefined),
          ...(!foregroundActive && { bypassWorkLeash: true }),
          ...(rangedCapable && { rangedCapable: true }),
          ...((escapeNeedsEncounter || fuseControlledForEncounter) && { lifeSaving: true }),
        });
    }
  } else if (plan.disposition === 'equip_armor' && plan.slot != null && idleMaintenance && !inCombat) {
    const dest = plan.equipSlot === 'chest' ? 'torso' : plan.equipSlot;
    const fallbackName = (plan as { name?: unknown }).name;
    const armorItem = plan.itemName ?? (typeof fallbackName === 'string' ? fallbackName : undefined);
    return {
      id: 'mc.equip',
      args: { item: armorItem, slot: plan.slot, destination: dest },
      extra: { safeOnly: true, urgent: false, reason: plan.reason ?? undefined, ruleId: 'reflex_equip_armor' },
    };
  }
  return null;
}

export function proposeReflexMaintenance(
  driver: MineflayerDriverHost,
  {
    add,
    candidates,
    s,
    bot,
    botEntity,
    motion,
    inWater,
    underThreat,
    foregroundActive,
    urgentMaintenanceReady,
    idleCheckpoint,
    recent,
    threatSample,
    kit,
    calmMaintenanceProposal,
  }: ProposeMaintenanceInput,
): void {
  const bagItems = getItems(driver, bot);
  const hasAlwaysEdibleFood = bagItems.some(i => i?.name === 'golden_apple' || i?.name === 'enchanted_golden_apple');
  const takingUrgentDamage = threatSample.damageWindow.totalLoss > 0 || recent.size > 0 || (bot.food ?? 20) <= 0;
  const eatPolicy = shouldAllowReflexEat({
    inWater,
    food: bot.food,
    health: bot.health,
    underThreat,
    takingUrgentDamage,
    foregroundActive,
    urgentMaintenanceReady,
    idleCheckpoint,
    inCombat: Boolean(s.combat || s.combatPrepActive),
    hasAlwaysEdibleFood,
  });
  const urgentEat = eatPolicy.urgentEat;
  let eatProposed = false;
  if (eatPolicy.canEat && motion.stance()) {
    const namedBagItems = bagItems.filter((i): i is ReflexItemStackLike & { name: string } => typeof i?.name === 'string');
    const chosen = chooseFood(namedBagItems, driver.data.foodsByName ?? {}, {
      safeOnly: true,
      preferHealing: (bot.health ?? 20) <= 10 || (bot.food ?? 20) >= 20,
    });
    if (chosen) {
      add(T.BODY_MAINTENANCE, 'mc.use', {
        via: 'held', gesture: 'hold', holdMs: 2100, held: chosen.name,
        prep: [{ op: 'equip', item: chosen.name, destination: 'hand' }],
      }, {
        ruleId: 'reflex_eat',
        item: chosen.name,
        slot: chosen.slot ?? null,
        foodLevel: bot.food,
        urgent: foregroundActive ? urgentEat : (urgentEat || (bot.food ?? 20) <= 6 || (bot.health ?? 20) <= 10),
      });
      eatProposed = true;
    }
  }
  if (!eatProposed && urgentMaintenanceReady && motion.stance() && !candidates.has(T.BODY_MAINTENANCE)) {
    const fx = readEntityStatusEffects(botEntity.effects);
    const hasMilkBucket = isRecord(kit) && (kit.milkSlot != null || Boolean(kit.hasMilkBucket));
    if ((fx.wither || (fx.poison && (bot.health ?? 20) <= 12)) && hasMilkBucket) {
      add(T.BODY_MAINTENANCE, 'mc.use', {
        via: 'held', gesture: 'hold', holdMs: 1800, held: 'milk_bucket',
        prep: [{ op: 'equip', item: 'milk_bucket', destination: 'hand' }],
      }, { ruleId: 'reflex_drink_milk', item: 'milk_bucket', urgent: true });
      eatProposed = true;
    } else if ((botEntity.isOnFire || botEntity.isInLava) && !fx.fire_resistance) {
      const firePot = bagItems.find(i => i?.name === 'potion' && /fire_resistance/i.test(JSON.stringify(i.nbt ?? '')));
      if (firePot) {
        add(T.BODY_MAINTENANCE, 'mc.use', {
          via: 'held', gesture: 'hold', holdMs: 1800, held: 'potion',
          prep: [{ op: 'equip', item: 'potion', slot: firePot.slot, destination: 'hand' }],
        }, { ruleId: 'reflex_drink_potion', item: 'potion', slot: firePot.slot, urgent: true });
        eatProposed = true;
      }
    }
  }
  if (!eatProposed && calmMaintenanceProposal && !candidates.has(T.BODY_MAINTENANCE)) {
    add(T.BODY_MAINTENANCE, calmMaintenanceProposal.id, calmMaintenanceProposal.args, calmMaintenanceProposal.extra);
  }
}
