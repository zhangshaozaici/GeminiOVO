import { assertLegalCombatTarget } from '../../policy/entity-policy.js';
import { ANCHOR_KINDS, isWithinLeash } from '../autonomy-stack.js';
import { equipmentSlots } from '../inventory/player-slots.js';
import { chooseFood } from '../policies.js';
import { ALWAYS_EDIBLE_FOODS } from '../survival/food-catalog.js';
import { distance } from '../navigation/terrain.js';
import { decideCombat } from './defense-planner.js';
import { buildFullCombatKit, observeEpisodeShield } from './defense-adapter.js';
import {
  buildCombatSnapshot,
  COMBAT_TICK_MS,
  eligibleCombatTarget,
  isRecentAttacker,
  sampleHostileProjectiles,
} from './targeting.js';
import { findBestRangedWeapon, RANGED_WEAPONS, selectCombatMode } from './encounter-ranged.js';
import type {
  CombatBotLike,
  CombatBotWithEntity,
  CombatContact,
  CombatEncounterDriverLike,
  CombatEncounterOpLike,
  CombatEncounterOptions,
  CombatEncounterSessionLike,
  CombatEntityLike,
  CombatEpisodeStore,
  EncounterFightHandle,
  EncounterInventoryView,
  EncounterPreviewDecision,
  EntitiesByNameLike,
  EquipmentMapLike,
  FootworkStep,
  FunctionalCombatItem,
  RecentAttackersLike,
  StepEvaluator,
  ThreatSampleLike,
  UnreachableTargetCache,
  Vec3Like,
  CombatLeashLike,
} from './encounter-types.js';

export const samePoint = (a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): boolean =>
  Boolean(a && b && Math.hypot(a.x - b.x, a.z - b.z) <= 0.18);

export function computeEncounterDistance(a: Vec3Like, b: Vec3Like): number {
  return distance(a, b);
}

export function assertEncounterTargetLegal(entity: CombatEntityLike, mode: string): void {
  assertLegalCombatTarget(entity, { mode });
}

export function createEncounterLeashChecker(
  driver: CombatEncounterDriverLike,
  bot: CombatBotLike,
  leash: CombatLeashLike | null,
): (p: Vec3Like) => boolean {
  return (p: Vec3Like): boolean => !leash || (
    (leash.dimension == null || leash.dimension === bot.game?.dimension) &&
    ((leash.worldProfile ?? leash.profile) == null || (leash.worldProfile ?? leash.profile) === driver.profile?.name) &&
    (leash.kind === ANCHOR_KINDS.BASE ||
      ((leash.epoch == null || leash.epoch === driver.epoch) && (leash.stopGeneration == null || leash.stopGeneration === driver.stopGeneration))) &&
    isWithinLeash(p, { pos: leash.pos, radius: leash.radius }));
}

function chooseFocus(candidates: readonly CombatContact[], previous: number | string | null | undefined): CombatContact | null {
  const score = (c: CombatContact) => c.reach + (c.los ? 0 : 4) - (c.diving ? 2 : 0) -
    (c.fuse?.active && c.dist < c.fuse.radius ? 5 : 0) - (c.entity.id === previous ? 1.25 : 0);
  return candidates.reduce<CombatContact | null>((best, c) => !best || score(c) < score(best) ? c : best, null);
}

function collectRecentAttackers(
  driver: CombatEncounterDriverLike,
  session: CombatEncounterSessionLike,
  bot: CombatBotLike,
  optsRecent: RecentAttackersLike,
  now: number,
): Set<unknown> {
  const merged = new Set<unknown>();
  const addFrom = (src: RecentAttackersLike) => {
    if (!src) return;
    if (src instanceof Set) { for (const k of src) merged.add(k); }
    else if (src instanceof Map) { for (const k of src.keys()) merged.add(k); }
    else if (Array.isArray(src)) { for (const k of src) merged.add(k); }
    else if (typeof src === 'object') { for (const k of Object.keys(src)) merged.add(k); }
  };
  addFrom(driver.recentAttackers?.(session, bot, now));
  addFrom(optsRecent);
  if (session.attackers instanceof Map) {
    for (const [id, hit] of session.attackers) {
      if (now - hit.at <= 6000) merged.add(id);
    }
  }
  if (session.ownerAttackers instanceof Map) {
    for (const [id, hit] of session.ownerAttackers) {
      if (now - hit.at <= 10_000) merged.add(id);
    }
  }
  return merged;
}

export interface BuildEncounterPreviewInput {
  driver: CombatEncounterDriverLike;
  session: CombatEncounterSessionLike;
  op: CombatEncounterOpLike;
  opts: CombatEncounterOptions;
  botWithEntity: CombatBotWithEntity;
  fight: EncounterFightHandle;
  episodeStore: CombatEpisodeStore;
  unreachableCache: UnreachableTargetCache | undefined;
  inv: EncounterInventoryView;
  epoch: number;
  generation: number;
  area: boolean;
  seedId: number | string | null;
  radius: number;
  requestedMode: string;
  defs: EntitiesByNameLike | undefined;
  inside: (p: Vec3Like) => boolean;
  stepEvaluator: StepEvaluator | undefined;
  valid: (live: CombatEntityLike | null | undefined) => live is CombatEntityLike & { position: Vec3Like };
  clock: () => number;
  observeWeapon: () => void;
  cooldownRemainingMs: (now: number) => number;
  focusId: number | string | null;
  meleeFallback: CombatEntityLike | null;
  committed: FootworkStep | null;
  recovering: boolean;
  postStrike: { id: number | string; from: Vec3Like; exit: Vec3Like; since: number } | null;
  footworkRetreatBlocked: boolean;
  cacheState: { current: { interval: number; decision: EncounterPreviewDecision } | null };
}

export function buildEncounterPreview(ctx: BuildEncounterPreviewInput): EncounterPreviewDecision | null {
  const {
    driver, session, op, opts, botWithEntity, fight, episodeStore, unreachableCache, inv,
    epoch, generation, area, seedId, radius, requestedMode, defs, inside, stepEvaluator,
    valid, clock, observeWeapon, cooldownRemainingMs, focusId, meleeFallback,
    committed, recovering, postStrike, footworkRetreatBlocked, cacheState,
  } = ctx;
  if (op.signal.aborted || driver.epoch !== epoch || driver.stopGeneration !== generation) return null;
  const now = clock();
  const interval = Math.floor(now / COMBAT_TICK_MS);
  if (cacheState.current?.interval === interval) return cacheState.current.decision;
  observeWeapon();
  const pos = botWithEntity.entity.position;
  const terrain = driver.terrain?.();
  const geometry = driver.geometry();
  const pose = driver.workPose();
  const items = inv.getItems();
  const readSlot = (slot: number) => driver.ledger?.item?.(slot) ?? botWithEntity.inventory?.slots?.[slot] ?? null;
  const equipment: EquipmentMapLike = {
    head: readSlot(equipmentSlots.head),
    torso: readSlot(equipmentSlots.torso),
    legs: readSlot(equipmentSlots.legs),
    feet: readSlot(equipmentSlots.feet),
    'off-hand': readSlot(equipmentSlots['off-hand']),
    hand: inv.currentHeld(),
  };
  const shieldCooldownMs = driver.itemCooldownRemainingMs?.('shield', now) ?? 0;
  const kit = buildFullCombatKit({
    items, equipment, shieldEquipped: inv.offhandShield(), shieldRaised: Boolean(session.shieldRaised),
    shieldCooldownMs, foodsByName: driver.data?.foodsByName,
  });
  const recent = collectRecentAttackers(driver, session, botWithEntity, opts.recentAttackers, now);
  const canHunt = (live: CombatEntityLike) => eligibleCombatTarget(live, {
    explicit: !area, defense: area, entitiesByName: defs, recentAttackers: recent,
  });
  const localSectionRev = driver.worldQuery?.localSectionRev?.(pos, 1) ?? driver.worldQuery?.sectionRev ?? 0;
  const raw: CombatEntityLike[] = Object.values(botWithEntity.entities ?? {})
    .filter((e) => Boolean(e) && !fight.tracker.isClosed(e));
  const threats: CombatEntityLike[] = [];
  const hunted = new Set<number | string>();
  for (const live of raw) {
    if (live === botWithEntity.entity || (live.id != null && fight.closed.has(live.id)) || !live.position ||
        distance(live.position, pos) > Math.max(radius, 18)) continue;
    if (!eligibleCombatTarget(live, { defense: true, entitiesByName: defs, recentAttackers: recent })) {
      if (area || !valid(live) || (seedId != null && live.id !== seedId) || (opts.target && live.name !== opts.target) ||
          !canHunt(live)) continue;
      if (live.id != null) hunted.add(live.id);
    }
    const g = geometry.entityDistance(pose, live);
    threats.push({
      ...live,
      spawnKey: (typeof live.id === 'number' ? session.entitySpawnKeys?.get(live.id) : null) ?? live.spawnKey,
      geometry: { ...g, reachDistance: g.distance },
      hasLineOfSight: g.visible,
    });
  }
  const projectileSampleOpts: { maxDist: number } = Object.assign({ maxDist: 24 }, { botEntityId: botWithEntity.entity.id });
  const snapshot = buildCombatSnapshot({
    threats, hunted, pos, now, epoch, localSectionRev, entitiesByName: defs, recentAttackers: recent, velocity: botWithEntity.entity.velocity,
    fuseTracker: episodeStore.fuseTracker, liveEntities: raw, selfId: botWithEntity.entity.id, terrain,
    hp: botWithEntity.health, absorption: botWithEntity.entity.absorption ?? botWithEntity.absorption ?? session.absorption,
    food: botWithEntity.food, armor: kit.armorPoints, toughness: kit.toughness,
    shield: { equipped: inv.offhandShield(), raised: Boolean(session.shieldRaised) },
    effects: botWithEntity.entity.effects,
    isOnFire: Boolean(botWithEntity.entity.isOnFire),
    projectiles: sampleHostileProjectiles(raw, pos, projectileSampleOpts),
    damageWindow: session.damageTracker?.snapshot(now) ?? (session.lastThreatSample as ThreatSampleLike | null | undefined)?.damageWindow,
  });
  const rangedWeapon = findBestRangedWeapon(items, { bot: botWithEntity, ledger: driver.ledger, held: inv.currentHeld() });
  const unreachable = (c: CombatContact) => Boolean(unreachableCache?.isUnreachable({
    target: c.entity, defenderPos: pos, localSectionRev, epoch, now,
  }));
  const candidates = snapshot.contacts.filter((c) => {
    const live = c.entity.id != null ? botWithEntity.entities?.[c.entity.id] : undefined;
    if (!valid(live)) return false;
    const recentThreat = isRecentAttacker(c.entity, recent, now);
    const allowOutsideLeash = Boolean(op.isReflex && (recentThreat || c.fuse?.active || opts.ownerDefense || opts.bypassWorkLeash));
    if (!allowOutsideLeash && (!inside(pos) || !inside(live.position))) return false;
    if (!area && !((seedId == null || seedId === live.id) && (!opts.target || opts.target === live.name))) return false;
    if (!area) return true;
    if (recentThreat && c.los && c.reach <= snapshot.attackReach + 1.5) return true;
    return !unreachable(c) || (requestedMode !== 'melee' && Boolean(rangedWeapon) && c.los);
  });
  const target = area ? chooseFocus(candidates, focusId) : candidates[0] ?? null;
  const live = target?.entity.id != null ? (botWithEntity.entities?.[target.entity.id] ?? null) : null;
  const mode = target ? selectCombatMode({
    mode: meleeFallback === live ? 'melee' : requestedMode, target: target.entity,
    dist: target.reach, hasLos: target.los, targetUnreachable: unreachable(target),
    hasRangedWeapon: kit.hasRangedWeapon, hasAmmo: Boolean(rangedWeapon),
  }) : null;
  const namedItems = items.filter((i): i is FunctionalCombatItem => typeof i?.name === 'string');
  const hpNow = botWithEntity.health ?? 20;
  const foodNow = botWithEntity.food ?? 20;
  const alwaysEdiblePool = hpNow <= 10 && !botWithEntity.entity.absorption
    ? namedItems.filter((i) => ALWAYS_EDIBLE_FOODS.has(i.name))
    : [];
  const regularPool = namedItems.filter((i) => !ALWAYS_EDIBLE_FOODS.has(i.name) || (hpNow <= 8 && !botWithEntity.entity.absorption));
  const food = opts.enableCombatEat !== false && !botWithEntity.currentWindow ? (
    (foodNow >= 20 && alwaysEdiblePool.length
      ? chooseFood(alwaysEdiblePool, driver.data?.foodsByName, { preferHealing: true })
      : null) ??
    chooseFood(regularPool, driver.data?.foodsByName, { preferHealing: hpNow <= 10 })
  ) : null;
  const inWater = Boolean(botWithEntity.entity.isInWater || terrain?.at?.(pos)?.isWater);
  const shieldWarmMs = observeEpisodeShield(episodeStore, Boolean(session.shieldRaised), now,
    session.shieldRaisedAt ?? episodeStore.shieldRaisedAt);
  const decision = decideCombat({
    snapshot, target, kit, terrain, stepEvaluator, inside, velocity: botWithEntity.entity.velocity, yaw: botWithEntity.entity.yaw ?? 0,
    episodeStore, unreachableCache, focusLocked: !area,
    defensiveEditAllowance: opts.defensiveEditAllowance ?? driver.profile?.defensiveEditAllowance ?? 0,
    cooldownMs: cooldownRemainingMs(now), committed, recovering,
    postStrike: Boolean(postStrike && !fight.closed.has(postStrike.id) &&
      Math.hypot(pos.x - postStrike.from.x, pos.z - postStrike.from.z) < 0.8 && !samePoint(pos, postStrike.exit)),
    ranged: mode?.mode === 'ranged', chargingRanged: typeof driver._activeHold?.itemName === 'string' && RANGED_WEAPONS.has(driver._activeHold.itemName),
    canEat: Boolean(food && (foodNow < 20 || ALWAYS_EDIBLE_FOODS.has(food.name))),
    inWater, airSupply: driver.ownAirSupply?.(botWithEntity) ?? (session.lastThreatSample as ThreatSampleLike | null | undefined)?.airSupply,
    onGround: botWithEntity.entity.onGround === true,
    shieldAvailable: inv.offhandShield() && kit.shieldAvailable, shieldWarmMs,
    hasCombatLease: true,
    retreatBlocked: footworkRetreatBlocked,
    ownerDefense: Boolean(opts.ownerDefense),
  });
  const previewDecision: EncounterPreviewDecision = Object.assign(decision, {
    live: decision.target?.entity.id != null ? (botWithEntity.entities?.[decision.target.entity.id] ?? null) : null,
    mode,
    rangedWeapon,
    food,
    terrain,
    localSectionRev,
  });
  cacheState.current = { interval, decision: previewDecision };
  return previewDecision;
}
