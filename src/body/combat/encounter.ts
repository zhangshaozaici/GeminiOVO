import { setTimeout as delay } from 'node:timers/promises';
import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { assertLegalCombatTarget } from '../../policy/entity-policy.js';
import { deriveOperationContext } from '../action-txn.js';
import { ANCHOR_KINDS, isWithinLeash } from '../autonomy-stack.js';
import { OFFHAND_SLOT, itemVariantKey } from '../inventory/capacity.js';
import { equipmentSlots, handSlot } from '../inventory/player-slots.js';
import { chooseFood } from '../policies.js';
import { ALWAYS_EDIBLE_FOODS } from '../survival/food-catalog.js';
import { distance } from '../navigation/terrain.js';
import {
  cancelHeldUse,
  computeLookAngles,
  sendPositionLookSync,
  sendUseItem,
} from '../protocol/input-763.js';
import { computeAttributeValue, error, interrupted, vec, wholeNotSent } from '../world/driver-helpers.js';
import { notSent } from '../placement-verifier.js';
import { COMBAT_EAT_MS, decideCombat, evaluateCombatEatPreemption, isEscapeDisposition, planRecoveryWalk, SHIELD_WARMUP_MS } from './defense-planner.js';
import { bindEpisodeCache, buildFullCombatKit, createCombatEpisodeStore, observeEpisodeShield, unreachableForEpisode } from './defense-adapter.js';
import { verifiedStep } from './footwork.js';
import { combatEpisodeEvidence } from './evidence.js';
import {
  AttackRechargeTracker,
  checkMeleeSweep,
  chooseMeleeWeapon,
} from './melee.js';
import {
  ARROW_ITEM_NAMES,
  BOW_FULL_SPEED,
  CROSSBOW_FIREWORK_SPEED,
  CROSSBOW_SPEED,
  bowSpeedForChargeMs,
  collectOtherPlayers,
  crossbowLoadTimeMs,
  getItemEnchantLevel,
  hasAvailableAmmo,
  hasMultishotEnchant,
  isCrossbowLoaded,
  readCrossbowProjectileName,
  solveBallisticAim,
} from './projectile-763.js';
import {
  buildCombatSnapshot, COMBAT_TICK_MS, eligibleCombatTarget,
  eye, isCreeperFusing, isRangedThreatEntity, sampleHostileProjectiles,
} from './targeting.js';

const RANGED_WEAPONS = new Set(['bow', 'crossbow']);

/**
 * Selects active combat mode (`melee` vs `ranged`) for `mode: 'melee' | 'ranged' | 'auto'`.
 */
export function selectCombatMode({
  mode = 'melee',
  target = null,
  dist = Infinity,
  hasLos = true,
  hasRangedWeapon = false,
  hasAmmo = false,
  targetUnreachable = false,
}: Record<string, any> = {}) {
  if (mode === 'melee') return { mode: 'melee', reason: 'explicit_melee' };
  if (mode === 'ranged') {
    if (!hasRangedWeapon) return { mode: 'blocked', reason: 'missing_ranged_weapon' };
    if (!hasAmmo) return { mode: 'blocked', reason: 'missing_ammo' };
    return { mode: 'ranged', reason: 'explicit_ranged' };
  }
  // auto mode: never use ranged arrows against arrow-immune endermen
  if (target?.name === 'enderman') return { mode: 'melee', reason: 'arrow_immune_target' };
  if (hasRangedWeapon && hasAmmo && target?.name === 'witch' && dist > 3) return { mode: 'ranged', reason: 'witch_standoff' };
  if (hasRangedWeapon && hasAmmo && hasLos) {
    if (
      targetUnreachable ||
      dist > 4.5 ||
      (target?.name === 'creeper' && dist > 3.2) ||
      (isRangedThreatEntity(target) && dist > 4.0)
    ) {
      return { mode: 'ranged', reason: 'auto_ranged' };
    }
  }
  return { mode: 'melee', reason: 'auto_melee' };
}

export function findBestRangedWeapon(items: any[] = [], { bot = null, ledger = null, held = null }: Record<string, any> = {}) {
  const candidates = [];
  for (const item of items ?? []) {
    if (!item || typeof item.name !== 'string') continue;
    const clean = item.name.replace(/^minecraft:/, '').toLowerCase();
    if (!RANGED_WEAPONS.has(clean)) continue;
    if ((item.count ?? 1) <= 0) continue;
    const loaded = clean === 'crossbow' && isCrossbowLoaded(item);
    const ammoOk = loaded || hasAvailableAmmo(bot, ledger, { weaponName: clean, item });
    if (!ammoOk) continue;
    const isHeld = Boolean(held && (item === held || (item.slot != null && held.slot === item.slot)));
    let enchBonus = 0;
    if (Array.isArray(item.enchants)) {
      for (const e of item.enchants) {
        const ename = String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '');
        const lvl = Math.max(1, Number(e?.lvl ?? e?.level ?? 1) || 1);
        if (ename === 'power') enchBonus += lvl * 6;
        else if (ename === 'quick_charge') enchBonus += lvl * 5;
        else if (ename === 'multishot') enchBonus += 12;
        else if (ename === 'piercing') enchBonus += lvl * 3.5;
        else if (ename === 'flame') enchBonus += 5;
        else if (ename === 'infinity') enchBonus += 4;
        else if (ename === 'punch') enchBonus += lvl * 2;
        else enchBonus += 1.5;
      }
    }
    const score =
      (loaded ? 100 : 0) +
      (clean === 'bow' ? 20 : 15) +
      (isHeld ? 5 : 0) +
      enchBonus;
    candidates.push({ item, name: clean, loaded, isHeld, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.item.slot ?? 99) - (b.item.slot ?? 99));
  return candidates[0] ?? null;
}

const samePoint = (a: any, b: any) => a && b && Math.hypot(a.x - b.x, a.z - b.z) <= 0.18;

function chooseFocus(candidates: any, previous: any) {
  const score = (c: any) => c.reach + (c.los ? 0 : 4) - (c.diving ? 2 : 0) -
    (c.fuse?.active && c.dist < c.fuse.radius ? 5 : 0) - (c.entity.id === previous ? 1.25 : 0);
  return candidates.reduce((best: any, c: any) => !best || score(c) < score(best) ? c : best, null);
}

// Observe debit receipts through the flight window; don't stop moving to wait for inventory.
function trackRangedDebits(driver: any, { mutationRecord, bot, epoch }: Record<string, any>) {
  if (!mutationRecord) return null;
  const { ledger } = driver, dimension = bot.game?.dimension;
  const pools = new Map();
  const looseAmmo = () => [...ARROW_ITEM_NAMES, 'firework_rocket'].reduce((n, name) => n + ledger.count(name), 0);
  const settle = (packet: any) => {
    if (packet.epoch !== epoch || packet.dimension !== dimension) return;
    for (const [key, pool] of pools) {
      const count = pool.read();
      if (count == null) continue;
      for (let debit = pool.count - count; debit > 0 && pool.pending.length; debit--) {
        mutationRecord.confirmMutation(pool.pending.shift());
      }
      pool.count = count;
      if (!pool.pending.length) pools.delete(key);
    }
  };
  driver.on('serverInventory', settle);
  return {
    close: () => driver.off('serverInventory', settle),
    dispatch(weapon: any, loaded: any, send: any) {
      if (!loaded && (bot.game?.gameMode === 'creative' ||
        weapon?.name === 'bow' && getItemEnchantLevel(weapon, 'infinity') > 0 &&
        !ledger.count('spectral_arrow') && !ledger.count('tipped_arrow'))) return send();

      const slot = handSlot(bot), key = loaded ? slot : 'loose';
      const read = loaded ? () => {
        const item = ledger.item(slot);
        return item?.name === 'crossbow' ? Number(isCrossbowLoaded(item)) : null;
      } : looseAmmo;
      const pool = pools.get(key) ?? { read, count: read(), pending: [] };
      const token = mutationRecord.beginMutation({ kind: 'ranged_ammo', slot });
      pool.pending.push(token);
      pools.set(key, pool);
      const reject = (reason: any) => {
        const index = pool.pending.indexOf(token);
        if (index < 0) return;
        pool.pending.splice(index, 1);
        mutationRecord.rejectMutation(token, reason);
        if (!pool.pending.length) pools.delete(key);
      };
      try {
        const sent = send();
        if (sent === false) reject('send_declined');
        return sent;
      } catch (err: any) {
        if (err?.details?.dispatch === 'notSent') reject(err.details.reason ?? 'not_sent');
        throw err;
      }
    },
  };
}

export class CombatEncounter {
  driver: any;
  op: any;
  opts: Record<string, any>;
  clock: () => number;
  waitTick: (signal?: AbortSignal) => Promise<any>;

  constructor({ driver, op, opts = {}, clock,
    waitTick = (signal?: AbortSignal) => delay(COMBAT_TICK_MS, undefined, { signal }) }: Record<string, any> = {}) {
    if (!driver || !op) throw error(E.BAD_ARGUMENT, 'CombatEncounter requires { driver, op }.', undefined);
    this.driver = driver;
    this.op = op;
    this.opts = opts;
    const wall = Date.now(), start = performance.now();
    this.clock = clock ?? (() => wall + performance.now() - start);
    this.waitTick = waitTick;
  }

  async run() {
    const { driver, op, opts } = this;
    const { bot, guard, signal, epoch } = op;
    const session = driver?.session;
    if (!session || !bot?.entity?.position) throw wholeNotSent(error(E.NOT_CONNECTED, 'Bot session is unavailable for combat.', undefined));
    if (session.combat) throw wholeNotSent(error(E.BODY_BUSY, 'Combat already owns this body.', undefined));
    const generation = op.stopGeneration ?? driver.stopGeneration;
    const radius = opts.radius ?? 12;
    const maxHits = opts.maxHits ?? 4;
    const requestedMode = opts.mode ?? 'melee';
    const deadline = Math.min(op.deadline ?? Infinity, this.clock() + (opts.timeoutMs ?? 15_000));
    const defs = driver.data?.entitiesByName;
    const seedId = opts.entityId ?? opts.targetId ?? (op.isReflex ? opts.reflexTargetId : null);
    const area = op.isReflex || (seedId == null && !opts.target);
    const explicit = seedId != null ? bot.entities?.[seedId] : null;
    if (opts.target === 'player') throw wholeNotSent(error(E.POLICY_DENIED, 'Players are never valid combat targets.', undefined));
    if (explicit) {
      try { assertLegalCombatTarget(explicit, { mode: requestedMode }); }
      catch (err) { throw wholeNotSent(err); }
    }

    const leash = opts.leash ?? (op.isReflex ? driver.activeLeash?.(bot) : null);
    const inside = (p: any) => !leash || (
      (leash.dimension == null || leash.dimension === bot.game?.dimension) &&
      ((leash.worldProfile ?? leash.profile) == null || (leash.worldProfile ?? leash.profile) === driver.profile?.name) &&
      (leash.kind === ANCHOR_KINDS.BASE ||
        ((leash.epoch == null || leash.epoch === driver.epoch) && (leash.stopGeneration == null || leash.stopGeneration === driver.stopGeneration))) &&
      isWithinLeash(p, leash));
    const checkGuard = () => {
      guard();
      if (generation !== driver.stopGeneration) throw interrupted();
      if (this.clock() >= deadline) throw error(E.TIMEOUT, 'Combat timeout reached.', undefined);
    };
    const tick = async () => { await this.waitTick(signal); checkGuard(); };
    checkGuard();

    const getItems = () => driver.authoritativeItems?.(bot) ?? [];
    const currentHeld = () => getItems().find((i: any) => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? bot.heldItem ?? null;
    const weaponName = () => driver.ledger?.item?.(handSlot(bot))?.name ?? bot.heldItem?.name ?? null;
    const slotRev = () => driver.ledger?.slotRevision?.(handSlot(bot)) ?? 0;
    const offhandShield = () => (driver.ledger?.item?.(OFFHAND_SLOT)?.name ?? bot.inventory?.slots?.[OFFHAND_SLOT]?.name) === 'shield';
    const speedAttr = () => session.attackSpeedAttr ?? computeAttributeValue(
      bot.entity.attributes?.['minecraft:generic.attack_speed'] ?? bot.entity.attributes?.['generic.attack_speed']);
    const recharge = new AttackRechargeTracker({ clock: this.clock, lastSwingAt: session.lastSwingAt, lastEquipAt: session.lastEquipAt });
    const observeWeapon = () => recharge.observeHeld({ slot: handSlot(bot), slotRev: slotRev(), weaponName: weaponName(), now: this.clock() });
    observeWeapon();

    const episodeStore = session._combatEpisodeStore ??= driver.autonomy?.combatEpisodeStore ?? createCombatEpisodeStore();
    const unreachableCache = driver.autonomy?.unreachableCache ?? unreachableForEpisode(episodeStore);
    bindEpisodeCache(episodeStore, unreachableCache);
    const tracker = combatEpisodeEvidence(episodeStore, { driver, session, bot, epoch, generation, clock: this.clock });
    const leaseAttempts: any[] = [];
    const stepEvaluator = opts.stepEvaluator ?? driver.combatStepEvaluator;
    let initial: any = null, focusId = seedId, pinned = area ? null : explicit, modeUsed = requestedMode;
    let swings = 0, shotsFired = 0, weaponSwapCount = 0, dispatched = false, handChanged = false;
    let cached: any, committed: any = null, postStrike: any = null, eating: Record<string, any> | null = null, jumping = false;
    let recovering = Boolean(driver.autonomy?.combatRecovering?.(epoch, generation));
    let awaiting: any = null, meleeFallback: any = null, intercept: any = null, withdrew = false;
    let activeKeys: string[] = [];
    const previousHand = currentHeld();
    const recordInput = () => {
      if (!dispatched) op.markFirstInput?.();
      op.mutationRecord?.markInput();
      dispatched = true;
      op._mutated = true;
    };

    const swapMeta = () => ({ weaponSwapped: weaponSwapCount > 0, combatWeaponSwaps: weaponSwapCount });
    const result = (reason?: any, status?: any) => {
      const { confirmedHits, killed, killCredit } = tracker.summary(initial?.id, leaseAttempts);
      const sent = swings + shotsFired;
      const effects = confirmedHits === sent || (killed && sent <= 1) ? FX.CONFIRMED
        : confirmedHits || killed ? FX.PARTIAL : FX.UNKNOWN;
      return {
        target: opts.target && !area ? opts.target : initial?.name ?? explicit?.name ?? null,
        status: status ?? (effects === FX.UNKNOWN ? 'unconfirmed' : 'ok'),
        hits: swings, shotsFired, confirmedHits, killed, killCredit, modeUsed, ...swapMeta(),
        effects, dispatch: dispatched || sent || weaponSwapCount ? 'sent' : 'notSent',
        ...((reason || effects === FX.UNKNOWN) && { reason: reason ?? 'unconfirmed_hit' }),
      };
    };

    if (!op.isReflex && (!inside(bot.entity.position) || (explicit && !inside(explicit.position)))) {
      return result('leash_exceeded', 'blocked');
    }

    // Single-lease checkpointed prep & exact itemRef weapon verification before attacking.
    const prepSteps = [];
    if (Array.isArray(opts.prep) && opts.prep.length > 0) prepSteps.push(...opts.prep);
    if (opts.itemRef !== undefined) prepSteps.push({ op: 'equip', itemRef: opts.itemRef, destination: 'hand' });
    if (prepSteps.length > 0 && typeof driver.executePrepSteps === 'function') {
      session.combatPrepActive = true;
      let prepRes;
      try {
        prepRes = await driver.executePrepSteps(op, prepSteps, { defaultEntity: explicit });
      } finally {
        session.combatPrepActive = false;
      }
      if (prepRes.mutated) {
        dispatched = true;
        if (prepRes.completed?.some((c: any) => c.op === 'equip' || c.op === 'offhand')) {
          weaponSwapCount++;
          handChanged = true;
          observeWeapon();
        }
      }
      if (!prepRes.ok) {
        return {
          target: opts.target && !area ? opts.target : explicit?.name ?? null,
          status: prepRes.status,
          hits: 0,
          shotsFired: 0,
          confirmedHits: 0,
          killed: false,
          killCredit: false,
          modeUsed,
          ...swapMeta(),
          effects: prepRes.effects,
          dispatch: prepRes.dispatch,
          reason: prepRes.reason,
          prepFailedStep: prepRes.prepFailedStep,
        };
      }
    }

    const valid = (live: any) => live?.isValid !== false && live?.position && !fight.closed.has(live.id) &&
      (!pinned || pinned === live) && distance(live.position, bot.entity.position) <= radius;
    const canHunt = (live: any) => eligibleCombatTarget(live, { explicit: !area, defense: area, entitiesByName: defs,
      recentAttackers: driver.recentAttackers?.(session, bot, this.clock()) });
    const clearShield = () => {
      if (!session.shieldRaised && driver._activeHold?.itemName !== 'shield') return;
      if (driver._activeHold?.itemName === 'shield') driver._activeHold = null;
      bot.deactivateItem?.();
      session.shieldRaised = false;
      session.shieldRaisedAt = null;
      observeEpisodeShield(episodeStore, false, this.clock());
    };
    const setKeys = (keys: any) => {
      // Drop back before lateral release; add lateral before back. A diagonal is never a straight-back input.
      if (activeKeys.includes('back') && activeKeys.some(k => (k === 'left' || k === 'right') && !keys.includes(k))) {
        bot.setControlState?.('back', false);
        activeKeys = activeKeys.filter(k => k !== 'back');
      }
      for (const k of [...activeKeys].reverse()) if (!keys.includes(k)) bot.setControlState?.(k, false);
      for (const k of keys) if (!activeKeys.includes(k)) bot.setControlState?.(k, true);
      activeKeys = keys;
    };
    const aimStep = (step: any, face: any, force: any) => {
      if (!step) return;
      const pos = bot.entity.position;
      const pitch = face ? computeLookAngles(eye(pos, bot.entity.eyeHeight), face).pitch : bot.entity.pitch ?? 0;
      const yawDiff = Math.atan2(Math.sin(step.yaw - (bot.entity.yaw ?? 0)), Math.cos(step.yaw - (bot.entity.yaw ?? 0)));
      if (force || Math.abs(yawDiff) > 0.025 || Math.abs(pitch - (bot.entity.pitch ?? 0)) > 0.035) {
        if (typeof bot._client?.write === 'function') {
          sendPositionLookSync(bot, { position: pos, yaw: step.yaw, pitch });
        } else {
          bot.entity.yaw = step.yaw;
          bot.entity.pitch = pitch;
        }
      }
    };
    const move = ({ step, shield, face, sprint, snapshot }: Record<string, any>) => {
      checkGuard();
      if (!shield) clearShield();
      aimStep(step, face, shield && !session.shieldRaised);
      const keys = step?.keys ?? [];
      setKeys(keys.length ? [...keys, ...(step.jump ? ['jump'] : []), ...(sprint ? ['sprint'] : [])] : []);
      committed = keys.length ? step : null;
      if (shield && !session.shieldRaised && sendUseItem(bot, { hand: 1 }) !== false) {
        session.shieldRaised = true;
        session.shieldRaisedAt = snapshot.now;
        session.shieldWarmupMs = SHIELD_WARMUP_MS;
        observeEpisodeShield(episodeStore, true, snapshot.now, snapshot.now);
        recordInput();
      }
      if (keys.length) recordInput();
    };
    const equip = async (item: any, countSwap = true) => {
      if (!item || (item.slot === handSlot(bot) && item.name === weaponName())) return false;
      setKeys([]);
      clearShield();
      await driver.equip(item, deriveOperationContext(op, { guard: checkGuard }));
      if (countSwap) weaponSwapCount++;
      handChanged = true;
      recordInput();
      const now = this.clock();
      session.lastEquipAt = now;
      recharge.recordEquip({ slot: handSlot(bot), slotRev: slotRev(), weaponName: item.name, itemKey: itemVariantKey(item), now });
      checkGuard();
      return true;
    };

    const fight = { epoch, generation, tracker, closed: new Set(), preview: () => {
      if (signal.aborted || driver.epoch !== epoch || driver.stopGeneration !== generation) return null;
      const now = this.clock();
      const interval = Math.floor(now / COMBAT_TICK_MS);
      if (cached?.interval === interval) return cached.decision;
      observeWeapon();
      const pos = bot.entity.position;
      const terrain = driver.terrain?.();
      const geometry = driver.geometry();
      const pose = driver.workPose();
      const items = getItems();
      const equipment: Record<string, any> = Object.fromEntries(Object.entries(equipmentSlots).map(([dest, slot]) =>
        [dest, driver.ledger?.item?.(slot) ?? bot.inventory?.slots?.[slot]]));
      equipment.hand = currentHeld();
      const shieldCooldownMs = driver.itemCooldownRemainingMs?.('shield', now) ?? 0;
      const kit = buildFullCombatKit({ items, equipment, shieldEquipped: offhandShield(), shieldRaised: session.shieldRaised,
        shieldCooldownMs, foodsByName: driver.data?.foodsByName });
      const recent = driver.recentAttackers?.(session, bot, now);
      const localSectionRev = driver.worldQuery?.localSectionRev?.(pos, 1) ?? driver.worldQuery?.sectionRev ?? 0;
      const raw: any[] = Object.values(bot.entities ?? {}).filter(e => !tracker.isClosed(e));
      const threats = [], hunted = new Set();
      for (const live of raw) {
        if (live === bot.entity || fight.closed.has(live?.id) || !live?.position ||
            distance(live.position, pos) > Math.max(radius, 18)) continue;
        if (!eligibleCombatTarget(live, { defense: true, entitiesByName: defs, recentAttackers: recent })) {
          if (area || !valid(live) || (seedId != null && live.id !== seedId) || (opts.target && live.name !== opts.target) ||
              !canHunt(live)) continue;
          hunted.add(live.id);
        }
        const g = geometry.entityDistance(pose, live);
        threats.push({ ...live, spawnKey: session.entitySpawnKeys?.get(live.id) ?? live.spawnKey,
          geometry: { ...g, reachDistance: g.distance }, hasLineOfSight: g.visible });
      }
      const snapshot = buildCombatSnapshot({
        threats, hunted, pos, now, epoch, localSectionRev, entitiesByName: defs, recentAttackers: recent, velocity: bot.entity.velocity,
        fuseTracker: episodeStore.fuseTracker, liveEntities: raw, selfId: bot.entity.id, terrain,
        hp: bot.health, absorption: bot.entity.absorption ?? bot.absorption ?? session.absorption,
        food: bot.food, armor: kit.armorPoints, toughness: kit.toughness,
        shield: { equipped: offhandShield(), raised: session.shieldRaised },
        effects: bot.entity?.effects,
        isOnFire: Boolean(bot.entity?.isOnFire),
        projectiles: sampleHostileProjectiles(raw, pos, { botEntityId: bot.entity.id }),
        damageWindow: session.damageTracker?.snapshot(now) ?? session.lastThreatSample?.damageWindow,
      });
      const rangedWeapon = findBestRangedWeapon(items, { bot, ledger: driver.ledger, held: currentHeld() });
      const unreachable = (c: any) => unreachableCache?.isUnreachable({
        target: c.entity, defenderPos: pos, localSectionRev, epoch, now,
      });
      const candidates = snapshot.contacts.filter((c: any) => {
        const live = bot.entities?.[c.entity.id];
        return valid(live) && inside(pos) && inside(live.position) &&
          (area || (seedId == null || seedId === live.id) && (!opts.target || opts.target === live.name)) &&
          (!area || !unreachable(c) || (requestedMode !== 'melee' && rangedWeapon && c.los));
      });
      const target = area ? chooseFocus(candidates, focusId) : candidates[0] ?? null;
      const live = target && bot.entities[target.entity.id];
      const mode = target && selectCombatMode({
        mode: meleeFallback === live ? 'melee' : requestedMode, target: target.entity,
        dist: target.reach, hasLos: target.los, targetUnreachable: unreachable(target),
        hasRangedWeapon: kit.hasRangedWeapon, hasAmmo: Boolean(rangedWeapon),
      });
      const alwaysEdiblePool = bot.health <= 10 && !bot.entity.absorption
        ? items.filter((i: any) => ALWAYS_EDIBLE_FOODS.has(i.name))
        : [];
      const regularPool = items.filter((i: any) => !ALWAYS_EDIBLE_FOODS.has(i.name) || (bot.health <= 8 && !bot.entity.absorption));
      const food = opts.enableCombatEat !== false && !bot.currentWindow && (
        (bot.food >= 20 && alwaysEdiblePool.length
          ? chooseFood(alwaysEdiblePool, driver.data?.foodsByName, { preferHealing: true })
          : null) ??
        chooseFood(regularPool, driver.data?.foodsByName, { preferHealing: bot.health <= 10 })
      );
      const inWater = Boolean(bot.entity.isInWater || terrain?.at?.(pos)?.isWater);
      const shieldWarmMs = observeEpisodeShield(episodeStore, session.shieldRaised, now,
        session.shieldRaisedAt ?? episodeStore.shieldRaisedAt);
      const decision = decideCombat({
        snapshot, target, kit, terrain, stepEvaluator, inside, velocity: bot.entity.velocity, yaw: bot.entity.yaw ?? 0,
        episodeStore, unreachableCache, focusLocked: !area,
        defensiveEditAllowance: opts.defensiveEditAllowance ?? driver.profile?.defensiveEditAllowance ?? 0,
        cooldownMs: recharge.remainingMs(weaponName(), speedAttr(), now), committed, recovering,
        postStrike: Boolean(postStrike && !fight.closed.has(postStrike.id) &&
          Math.hypot(pos.x - postStrike.from.x, pos.z - postStrike.from.z) < 0.8 && !samePoint(pos, postStrike.exit)),
        ranged: mode?.mode === 'ranged', chargingRanged: RANGED_WEAPONS.has(driver._activeHold?.itemName),
        canEat: Boolean(food && (bot.food < 20 || ALWAYS_EDIBLE_FOODS.has(food.name))),
        inWater, airSupply: driver.ownAirSupply?.(bot) ?? session.lastThreatSample?.airSupply,
        onGround: bot.entity.onGround === true,
        shieldAvailable: offhandShield() && kit.shieldAvailable, shieldWarmMs,
      });
      Object.assign(decision, { live: decision.target ? bot.entities[decision.target.entity.id] : null,
        mode, rangedWeapon, food, terrain, localSectionRev });
      cached = { interval, decision };
      return decision;
    } };

    session.combat = fight;
    const detach = driver.autonomy?.attachCombat?.(fight);
    const rangedDebits = requestedMode === 'melee' ? null : trackRangedDebits(driver, op);
    try {
      while (true) {
        checkGuard();
        const d = fight.preview();
        const { live, mode, snapshot } = d;
        const escaping = isEscapeDisposition(d.disposition);
        if (!initial) {
          if (!live && !d.sawDanger) return result('no_target');
          if (live) {
            initial = live;
            if (!area) pinned = live;
          }
        }
        if (mode?.mode === 'blocked' && !escaping) return result(mode.reason, 'blocked');
        if (escaping && (!d.kit.equipped || d.reason === 'undergeared' || d.recover && !d.food ||
            (!recovering && !d.recover && (d.reason === 'crossfire_or_swarm' || d.survivalMargin.shouldRetreat)))) withdrew = true;
        recovering = d.recover;
        driver.autonomy?.recordCombatRecovery?.(recovering, epoch, generation);
        if (postStrike && (fight.closed.has(postStrike.id) || samePoint(bot.entity.position, postStrike.exit) ||
            Math.hypot(snapshot.pos.x - postStrike.from.x, snapshot.pos.z - postStrike.from.z) >= 0.8)) postStrike = null;
        const attempted = awaiting && awaiting.tracker.summary();
        const limit = swings + shotsFired >= maxHits;
        if (awaiting && (attempted.killed || awaiting.attempt.credited || this.clock() >= awaiting.until)) {
          awaiting = null;
        }
        if (!d.sawDanger && withdrew && !awaiting && (!recovering || !d.food)) return result('contact_broken');
        if (!live && !awaiting && !escaping && !(recovering && d.food && !area)) break;
        if (limit && !awaiting && !postStrike && !recovering && !escaping) break;

        if (eating) {
          const walk = planRecoveryWalk(d, d.terrain);
          const veto = evaluateCombatEatPreemption({ activeEat: eating, snapshot, impacts: d.impacts,
            terrain: d.terrain, now: snapshot.now, step: walk });
          if (eating.done || veto.preempt) {
            if (!eating.done) eating.controller.abort();
            await eating.work;
            if (eating.error && !eating.controller.signal.aborted) throw eating.error;
            eating = null;
          } else {
            move({ ...d, step: walk ?? d.hold, sprint: false, shield: false });
            await tick();
            continue;
          }
        }
        if (d.action === 'eat' && d.food) {
          if (!await equip(d.food, false)) {
            move({ ...d, sprint: false, shield: false });
            const controller = new AbortController();
            const eatHoldMs = Math.max(2100, COMBAT_EAT_MS + COMBAT_TICK_MS);
            const meal: Record<string, any> = eating = { startedAt: snapshot.now, until: snapshot.now + eatHoldMs, controller };
            meal.work = driver.v5Use({ via: 'held', gesture: 'hold', held: d.food.name, holdMs: eatHoldMs }, deriveOperationContext(op, {
              signal: AbortSignal.any([signal, controller.signal]), guard: checkGuard,
            })).catch((err: any) => { meal.error = err; }).finally(() => { meal.done = true; });
            recordInput();
          }
          await tick();
          continue;
        }

        if (!live || limit || d.action === 'step' || d.action === 'hold') {
          const chasing = !limit && live && d.disposition === 'fight' && !postStrike && !d.target.fuse?.active &&
            !d.impacts.some((i: any) => i.kind !== 'melee') &&
            (!d.target.los || d.target.reach > snapshot.attackReach);
          if (chasing) {
            const stallLimitMs = live.name === 'phantom' ? 2500 : Math.max(550, 2 * (d.step.travelMs || 400));
            if (intercept?.live !== live || !samePoint(intercept.pos, snapshot.pos)) {
              intercept = { live, pos: { ...snapshot.pos }, expires: snapshot.now + stallLimitMs };
            } else if (snapshot.now >= intercept.expires) {
              driver.autonomy?.recordUnreachableTarget?.({
                target: d.target.entity, defenderPos: snapshot.pos, localSectionRev: d.localSectionRev,
                reason: 'no_safe_intercept', epoch, now: snapshot.now,
              });
              if (!area) return result('out_of_reach', 'blocked');
              focusId = null;
              intercept = null;
            }
          } else {
            intercept = null;
          }
          if (limit && !postStrike && !recovering && !escaping) setKeys([]);
          else move(d);
          await tick();
          continue;
        }
        focusId = live.id;
        intercept = null;
        const evidence = tracker.forTarget(live);
        if (d.action === 'ranged') {
          if (awaiting && awaiting.tracker === evidence) {
            move(d);
            await tick();
            continue;
          }
          modeUsed = 'ranged';
          setKeys([]);
          clearShield();
          if (!d.rangedWeapon.isHeld && !bot.currentWindow) await equip(d.rangedWeapon.item);
          const shot = await this._executeRangedCycle({
            bot, driver, guard: checkGuard, deadline, epoch, live,
            weaponItem: currentHeld() ?? d.rangedWeapon.item, tracker: evidence,
            tick, recordInput, rangedDebits, shouldYield: () => {
              const fresh = fight.preview();
              return fresh?.live !== live || fresh.disposition !== 'fight' || fresh.shield || fresh.impacts.some((i: any) =>
                i.kind === 'creeper_fuse' || (i.kind === 'projectile' && i.ms <= SHIELD_WARMUP_MS));
            },
          });
          if (shot.fired) {
            shotsFired++;
            leaseAttempts.push(shot.attempt);
            awaiting = { tracker: evidence, attempt: shot.attempt, until: this.clock() + shot.flightMs! + 2 * COMBAT_TICK_MS };
          } else if (requestedMode === 'auto' && shot.canFallbackMelee && d.target.reach <= 5) {
            meleeFallback = live;
          } else if (!shot.retry) {
            return result(shot.blockedReason, 'blocked');
          }
          await tick();
          continue;
        }

        modeUsed = 'melee';
        const sweep = () => checkMeleeSweep({ attackerPos: bot.entity.position, targetPos: live.position, target: live,
          entities: bot.entities, attacker: bot.entity, attackerId: bot.entity.id });
        const choice: any = !bot.currentWindow && chooseMeleeWeapon(getItems(), { avoidSweep: !sweep().safe, held: currentHeld(), targetName: live?.name });
        if (choice?.swap && await equip(choice.item)) {
          await tick();
          continue;
        }
        if (weaponName()?.endsWith('_sword') && !sweep().safe) {
          throw notSent(error(E.OUT_OF_REACH, 'Nearby player makes melee sweep unsafe.', undefined));
        }
        if (d.jumpCrit && !jumping) {
          setKeys(['jump']);
          jumping = true;
          await tick();
          continue;
        }
        if (jumping && (bot.entity.velocity?.y ?? 0) >= 0 && !bot.entity.onGround) {
          setKeys([]);
          await tick();
          continue;
        }
        const wasSprinting = activeKeys.includes('sprint') || bot.controlState?.sprint;
        setKeys([]);
        if (wasSprinting) {
          bot.setControlState?.('sprint', false);
          if (d.sprintReset) {
            await tick();
            if (fight.preview()?.action !== 'strike') continue;
          }
        }
        await this._lookAtEntity(live, deriveOperationContext(op, { guard: checkGuard }));
        checkGuard();
        const current = driver.geometry().entityDistance(driver.workPose(), live);
        if (bot.entities[live.id] !== live || !valid(live) || !current.visible || current.distance > snapshot.attackReach ||
            isCreeperFusing(live, driver.data)) {
          await tick();
          continue;
        }
        if (weaponName()?.endsWith('_sword') && !sweep().safe) throw notSent(error(E.OUT_OF_REACH, 'Nearby player makes melee sweep unsafe.', undefined));
        const latest = fight.preview();
        if (latest?.action !== 'strike' || latest.live !== live) {
          cached = null;
          await tick();
          continue;
        }
        if (!latest.cornerCounter && (!inside(bot.entity.position) || !inside(live.position))) {
          cached = null;
          await tick();
          continue;
        }
        const stepContext = { from: bot.entity.position, terrain: d.terrain, inside: latest.cornerCounter ? undefined : inside,
          stepEvaluator, velocity: bot.entity.velocity };
        const exit = latest.exit && verifiedStep(stepContext, latest.exit.pos, latest.exit.side);
        if (live.name === 'creeper' && !exit) {
          await tick();
          continue;
        }
        const sprintReset = latest.sprintReset && !jumping && (latest.cornerCounter ||
          latest.verifiedAdvance && verifiedStep(stepContext, latest.verifiedAdvance.pos, 'advance'));
        jumping = false;
        clearShield();
        if (sprintReset) bot.setControlState?.('sprint', true);
        const attempt = evidence.recordAttempt({ epoch, entityId: live.id, entityUuid: live.uuid, entity: live, weaponName: weaponName() });
        let sent;
        try {
          op._dispatched = true;
          op._onDispatched?.();
          sent = bot.attack(live);
        } catch (err: any) {
          if (err?.details?.dispatch === 'notSent') evidence.discardAttempt(attempt);
          throw err;
        } finally {
          if (sprintReset) bot.setControlState?.('sprint', false);
        }
        if (sent === false) {
          evidence.discardAttempt(attempt);
          return result('send_declined', 'blocked');
        }
        swings++;
        leaseAttempts.push(attempt);
        recordInput();
        session.lastSwingAt = recharge.recordSwing(this.clock());
        driver.markRelated?.(live);
        awaiting = { tracker: evidence, attempt, until: this.clock() + 5 * COMBAT_TICK_MS };
        if ((live.name === 'creeper' || latest.pressure.melee.length >= 2) && !evidence.summary().killed && latest.exit) {
          postStrike = { id: live.id, from: { ...snapshot.pos }, exit: latest.exit.pos };
          committed = latest.exit;
        }
        await tick();
      }
      return result();
    } catch (err: any) {
      const timedOut = epoch === driver.epoch && (err.code === E.TIMEOUT || signal.reason?.name === 'TimeoutError');
      if (timedOut || [E.OUT_OF_REACH, E.UNCONFIRMED_EFFECT].includes(err.code)) {
        return result(err.message, err.code === E.UNCONFIRMED_EFFECT ? 'unconfirmed' : 'blocked');
      }
      err.details = { ...(err.details ?? {}), ...swapMeta() };
      throw err;
    } finally {
      rangedDebits?.close();
      setKeys([]);
      if (jumping && bot.jumpQueued) bot.jumpQueued = false;
      if (eating) {
        eating.controller.abort();
        await eating.work;
      }
      if (driver.epoch === epoch && driver.session === session &&
          !(op.isReflex && generation === driver.stopGeneration && !driver.stopLatch?.halted &&
            offhandShield() && cached?.decision.shield && cached.decision.sawDanger)) clearShield();
      detach?.();
      if (session.combat === fight) session.combat = null;
      if (!op.isReflex && handChanged) await this._restoreHand(previousHand, session, generation, getItems, currentHeld);
    }
  }

  async _restoreHand(previous: any, session: any, generation: any, getItems: any, currentHeld: any) {
    const { driver, op } = this;
    const { bot, signal, epoch } = op;
    const guard = () => {
      const arbiter = driver._hostArbiter;
      if (signal.aborted || driver.controls?.signal?.aborted || epoch !== driver.epoch || generation !== driver.stopGeneration ||
          driver.stopLatch?.halted || bot.currentWindow || driver.session !== session || session.ended ||
          arbiter?.revoking || arbiter?.lease?.signal?.aborted || (arbiter?.lease && arbiter.lease.epoch !== epoch)) throw interrupted();
    };
    try {
      guard();
      const restore = deriveOperationContext(op, { guard });
      const current = currentHeld();
      if (!previous) {
        if (current) await driver._unequipHand?.(restore);
        return;
      }
      const items = getItems();
      const match = (i: any) => itemVariantKey(i) === itemVariantKey(previous);
      const item = items.find((i: any) => i.slot === previous.slot && match(i)) ?? items.find(match) ?? items.find((i: any) => i.name === previous.name);
      if (item && (!current || item.slot !== current.slot || itemVariantKey(item) !== itemVariantKey(current))) {
        await driver.equip(item, restore);
      }
    } catch {
      // An interrupted lease owns no late inventory writes.
    }
  }

  async _lookAtEntity(entity: any, op = this.op) {
    const { bot } = op;
    if (!entity?.position || !bot?.entity?.position) return;
    const targetPt = vec(entity.position).offset(0, (entity.height ?? 1.8) * 0.65, 0);
    if (typeof this.driver.aimOnWire === 'function') {
      await this.driver.aimOnWire(targetPt, op);
      return;
    }
    const eyeY = bot.entity.position.y + (bot.entity.eyeHeight ?? 1.62);
    const dx = targetPt.x - bot.entity.position.x;
    const dy = targetPt.y - eyeY;
    const dz = targetPt.z - bot.entity.position.z;
    const yaw = Math.atan2(-dx, -dz);
    const pitch = Math.atan2(dy, Math.hypot(dx, dz));
    if (typeof bot._client?.write === 'function') {
      sendPositionLookSync(bot, { position: bot.entity.position, yaw, pitch, onGround: bot.entity.onGround === true });
    }
  }

  async _executeRangedCycle({ bot, driver, guard, deadline, epoch, live, weaponItem, tracker, tick, recordInput, rangedDebits, shouldYield }: Record<string, any>) {
    const cleanWeapon = weaponItem?.name?.replace(/^minecraft:/, '').toLowerCase() ?? 'bow';
    const isBow = cleanWeapon === 'bow';
    const loadedCrossbow = cleanWeapon === 'crossbow' && isCrossbowLoaded(weaponItem);
    const multishot = hasMultishotEnchant(weaponItem);
    const terrain = driver.terrain?.();
    const eyeHeight = Number.isFinite(bot.entity.eyeHeight) ? bot.entity.eyeHeight : 1.62;
    const eyePos = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
    const players = collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live });
    const projName = loadedCrossbow ? (readCrossbowProjectileName(weaponItem) ?? 'arrow') : 'arrow';
    const speed = isBow ? BOW_FULL_SPEED : (projName === 'firework_rocket' ? CROSSBOW_FIREWORK_SPEED : CROSSBOW_SPEED);
    const gravity = projName === 'firework_rocket' ? 0 : 0.05;

    const sol = solveBallisticAim({
      eyePos,
      targetPos: live.position,
      targetVelocity: live.velocity ?? null,
      targetWidth: live.width ?? 0.6,
      targetHeight: live.height ?? 1.8,
      targetOnGround: live.onGround !== false,
      weaponName: cleanWeapon,
      speed,
      gravity,
      terrain,
      players,
      multishot,
    });
    if (sol.blockedByPlayer) {
      throw notSent(error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined));
    }
    if (sol.obstructed) {
      return { fired: false, blockedReason: 'line_of_fire_blocked', canFallbackMelee: true };
    }

    if (typeof bot._client?.write === 'function') {
      sendPositionLookSync(bot, { position: bot.entity.position, yaw: sol.yaw, pitch: sol.pitch, onGround: bot.entity.onGround === true });
    }
    guard();
    const dispatchAmmo = (loaded: any, send: any) => rangedDebits ? rangedDebits.dispatch(weaponItem, loaded, send) : send();

    if (loadedCrossbow) {
      const curLive = bot.entities?.[live.id];
      if (curLive !== live || curLive.isValid === false || shouldYield()) {
        return { fired: false, retry: true };
      }
      const att = tracker.recordAttempt({
        epoch,
        entityId: live.id,
        entityUuid: live.uuid ?? null,
        entity: live,
        weaponName: cleanWeapon,
        kind: 'ranged',
        projectileName: projName,
      });
      const sent = dispatchAmmo(true, () => sendUseItem(bot, { hand: 0, instant: true }));
      if (sent === false) {
        tracker.discardAttempt(att);
        return { fired: false, blockedReason: 'send_declined', canFallbackMelee: false };
      }
      recordInput();
      return { fired: true, attempt: att, flightMs: (sol.flightTicks ?? 4) * COMBAT_TICK_MS };
    }

    const holdMs = isBow ? Math.min(1000, Math.max(200, deadline - this.clock() - 100)) : crossbowLoadTimeMs(weaponItem);
    const sentStart = sendUseItem(bot, { hand: 0, instant: false });
    if (sentStart === false) {
      return { fired: false, blockedReason: 'send_declined', canFallbackMelee: false };
    }
    const startAt = this.clock(), release = () => bot.deactivateItem?.();
    const releaseAmmo = () => {
      const sent = dispatchAmmo(false, release);
      if (sent !== false) recordInput();
      return sent;
    };
    const holdState: Record<string, any> = { epoch, hand: 0, slot: handSlot(bot), itemName: cleanWeapon, isBow, quickBarSlot: bot.quickBarSlot,
      // Completing a crossbow charge can spend a round even when the shot is cancelled.
      ...(!isBow && { release: () => this.clock() - startAt >= holdMs ? releaseAmmo() : release() }),
    };
    driver._activeHold = holdState;
    recordInput();

    try {
      const targetDeadline = Math.min(deadline - 50, startAt + holdMs);
      while (this.clock() < targetDeadline) {
        guard();
        const curLive = bot.entities?.[live.id];
        if (curLive !== live || curLive.isValid === false || shouldYield()) return { fired: false, retry: true };
        const curEye = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
        const stepSol = solveBallisticAim({
          eyePos: curEye,
          targetPos: curLive.position,
          targetVelocity: curLive.velocity ?? null,
          targetWidth: curLive.width ?? 0.6,
          targetHeight: curLive.height ?? 1.8,
          targetOnGround: curLive.onGround !== false,
          weaponName: cleanWeapon,
          speed: isBow ? bowSpeedForChargeMs(Math.max(200, this.clock() - startAt)) : speed,
          gravity,
          terrain,
          players: collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live }),
          multishot,
        });
        if (stepSol.blockedByPlayer) throw error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined);
        if (typeof bot._client?.write === 'function') {
          sendPositionLookSync(bot, { position: bot.entity.position, yaw: stepSol.yaw, pitch: stepSol.pitch, onGround: bot.entity.onGround === true });
        }
        await tick();
      }
      guard();
      const finalTarget = bot.entities?.[live.id];
      if (finalTarget !== live || finalTarget.isValid === false || shouldYield()) return { fired: false, retry: true };
      if (!isBow && this.clock() - startAt < holdMs) {
        return { fired: false, blockedReason: 'timeout', canFallbackMelee: true };
      }
      const actualSpeed = isBow ? bowSpeedForChargeMs(Math.max(200, this.clock() - startAt)) : speed;
      const finalEye = { x: bot.entity.position.x, y: bot.entity.position.y + eyeHeight, z: bot.entity.position.z };
      const finalSol = solveBallisticAim({
        eyePos: finalEye,
        targetPos: finalTarget.position,
        targetVelocity: finalTarget.velocity ?? null,
        targetWidth: finalTarget.width ?? 0.6,
        targetHeight: finalTarget.height ?? 1.8,
        targetOnGround: finalTarget.onGround !== false,
        weaponName: cleanWeapon,
        speed: actualSpeed,
        gravity,
        terrain,
        players: collectOtherPlayers(bot.entities, bot.entity, { includeFriendly: true, target: live }),
        multishot,
      });
      if (finalSol.blockedByPlayer) throw error(E.POLICY_DENIED, 'Player in bow line of fire.', undefined);
      if (finalSol.obstructed) return { fired: false, blockedReason: 'line_of_fire_blocked', canFallbackMelee: true };
      if (typeof bot._client?.write === 'function') {
        sendPositionLookSync(bot, { position: bot.entity.position, yaw: finalSol.yaw, pitch: finalSol.pitch, onGround: bot.entity.onGround === true });
      }
      const att = tracker.recordAttempt({
        epoch,
        entityId: finalTarget.id,
        entityUuid: finalTarget.uuid ?? null,
        entity: finalTarget,
        weaponName: cleanWeapon,
        kind: 'ranged',
        projectileName: projName,
      });
      driver._activeHold = null;
      if (releaseAmmo() === false) {
        if (isBow) cancelHeldUse(bot, { isBow: true, hand: 0, currentQuickBarSlot: holdState.quickBarSlot });
        tracker.discardAttempt(att);
        return { fired: false, blockedReason: 'send_declined' };
      }
      if (!isBow) {
        const sentFire = sendUseItem(bot, { hand: 0, instant: true });
        if (sentFire === false) {
          tracker.discardAttempt(att);
          return { fired: false, blockedReason: 'send_declined' };
        }
        recordInput();
      }
      return { fired: true, attempt: att, flightMs: (finalSol.flightTicks ?? 4) * COMBAT_TICK_MS };
    } finally {
      if (driver._activeHold === holdState) {
        driver._activeHold = null;
        if (isBow) cancelHeldUse(bot, { isBow: true, hand: 0, currentQuickBarSlot: holdState.quickBarSlot });
        else holdState.release();
      }
    }
  }
}

export function runCombatEncounter(driver: any, op: any, opts: Record<string, any> = {}) {
  return new CombatEncounter({ driver, op, opts }).run();
}
