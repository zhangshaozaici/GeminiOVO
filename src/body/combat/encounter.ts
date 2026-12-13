import { setTimeout as delay } from 'node:timers/promises';
import { COMBAT_THRESHOLDS, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { computeAttributeValue, error, interrupted, wholeNotSent } from '../world/driver-helpers.js';
import {
  evaluateCombatEatPreemption,
  isEscapeDisposition,
  planRecoveryWalk,
  RECOVERED_HP,
  SHIELD_WARMUP_MS,
} from './defense-planner.js';
import { bindEpisodeCache, createCombatEpisodeStore, observeEpisodeShield, unreachableForEpisode } from './defense-adapter.js';
import { combatEpisodeEvidence } from './evidence.js';
import { AttackRechargeTracker } from './melee.js';
import { COMBAT_TICK_MS } from './targeting.js';
import type {
  CombatAttemptRecord,
  CombatBotWithEntity,
  CombatEncounterAutonomyLike,
  CombatEncounterConstructorInput,
  CombatEncounterDriverLike,
  CombatEncounterOpLike,
  CombatEncounterOptions,
  CombatEncounterSessionLike,
  CombatEntityLike,
  CombatEpisodeStore,
  CombatEvidenceTracker,
  CombatItemLike,
  CombatLeashLike,
  CombatModeSelection,
  CombatMutationRecordLike,
  CombatPrepResultLike,
  CombatActiveHoldLike,
  EncounterActiveEat,
  EncounterFightHandle,
  EncounterPreviewDecision,
  ExecuteRangedCycleInput,
  FindBestRangedWeaponOptions,
  FootworkStep,
  RangedCycleResult,
  RangedDebitTracker,
  SelectCombatModeOptions,
  Vec3Like,
} from './encounter-types.js';
import {
  aimEncounterStep,
  executeRangedCycle,
  findBestRangedWeapon,
  lookAtEntity,
  selectCombatMode,
  sendEncounterShieldUse,
  trackRangedDebits,
} from './encounter-ranged.js';
import {
  assertEncounterTargetLegal,
  buildEncounterPreview,
  computeEncounterDistance,
  createEncounterLeashChecker,
  samePoint,
} from './encounter-preview.js';
import {
  createEncounterInventoryView,
  equipEncounterItem,
  executeMeleeStrike,
  restoreEncounterHand,
  runEncounterPrep,
  startCombatEat,
} from './encounter-actions.js';

export { findBestRangedWeapon, selectCombatMode };
export type {
  CombatActiveHoldLike,
  CombatEncounterAutonomyLike,
  CombatEncounterConstructorInput,
  CombatEncounterDriverLike,
  CombatEncounterOpLike,
  CombatEncounterOptions,
  CombatEncounterSessionLike,
  CombatLeashLike,
  CombatModeSelection,
  CombatMutationRecordLike,
  CombatPrepResultLike,
  FindBestRangedWeaponOptions,
  SelectCombatModeOptions,
};

function isCombatEpisodeStore(value: unknown): value is CombatEpisodeStore {
  return value !== null && typeof value === 'object' && 'fuseTracker' in value && 'failedTactics' in value;
}

export class CombatEncounter {
  driver: CombatEncounterDriverLike;
  op: CombatEncounterOpLike;
  opts: CombatEncounterOptions;
  clock: () => number;
  waitTick: (signal?: AbortSignal) => Promise<unknown>;

  constructor({
    driver,
    op,
    opts = {},
    clock,
    waitTick = (signal?: AbortSignal) => delay(COMBAT_TICK_MS, undefined, { signal }),
  }: CombatEncounterConstructorInput = {}) {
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
    const botWithEntity = bot as CombatBotWithEntity;
    if (session.combat) throw wholeNotSent(error(E.BODY_BUSY, 'Combat already owns this body.', undefined));
    const generation = op.stopGeneration ?? driver.stopGeneration ?? 0;
    const seedId = opts.entityId ?? opts.targetId ?? (op.isReflex ? opts.reflexTargetId : null) ?? null;
    const area = Boolean(op.isReflex || (seedId == null && !opts.target));
    const explicit = seedId != null ? (bot.entities?.[seedId] ?? null) : null;
    const explicitDist = explicit?.position ? computeEncounterDistance(explicit.position, botWithEntity.entity.position) : 0;
    const radius = op.isReflex
      ? Math.max(12, opts.radius ?? 12, Math.ceil(explicitDist + 4))
      : (opts.radius ?? 12);
    const maxHits = opts.maxHits ?? 4;
    const requestedMode = opts.mode ?? 'melee';
    const deadline = Math.min(op.deadline ?? Infinity, this.clock() + (opts.timeoutMs ?? 15_000));
    const defs = driver.data?.entitiesByName;
    if (opts.target === 'player') throw wholeNotSent(error(E.POLICY_DENIED, 'Players are never valid combat targets.', undefined));
    if (explicit) {
      try { assertEncounterTargetLegal(explicit, requestedMode); }
      catch (err) { throw wholeNotSent(err); }
    }

    const rawLeash = opts.leash ?? (op.isReflex ? driver.activeLeash?.(bot) : null) ?? null;
    const leash = rawLeash && op.isReflex && (opts.ownerDefense || opts.bypassWorkLeash) && rawLeash.kind === 'work'
      ? null
      : rawLeash;
    const inside = createEncounterLeashChecker(driver, bot, leash);
    const checkGuard = () => {
      guard();
      if (generation !== driver.stopGeneration) throw interrupted();
      if (this.clock() >= deadline) throw error(E.TIMEOUT, 'Combat timeout reached.', undefined);
    };
    const tick = async () => { await this.waitTick(signal); checkGuard(); };
    checkGuard();

    const inv = createEncounterInventoryView(driver, bot);
    const speedAttr = (): number | null => (typeof session.attackSpeedAttr === 'number' ? session.attackSpeedAttr : null) ?? computeAttributeValue(
      botWithEntity.entity.attributes?.['minecraft:generic.attack_speed'] ?? botWithEntity.entity.attributes?.['generic.attack_speed']);
    const recharge = new AttackRechargeTracker({ clock: this.clock, lastSwingAt: session.lastSwingAt, lastEquipAt: session.lastEquipAt });
    const observeWeapon = () => recharge.observeHeld({ slot: inv.handSlotOf(), slotRev: inv.slotRev(), weaponName: inv.weaponName(), now: this.clock() });
    observeWeapon();

    const existingStore = isCombatEpisodeStore(session._combatEpisodeStore) ? session._combatEpisodeStore : null;
    const episodeStore: CombatEpisodeStore = existingStore ?? driver.autonomy?.combatEpisodeStore ?? createCombatEpisodeStore();
    session._combatEpisodeStore = episodeStore;
    const unreachableCache = driver.autonomy?.unreachableCache ?? unreachableForEpisode(episodeStore);
    if (unreachableCache) bindEpisodeCache(episodeStore, unreachableCache);
    const tracker = combatEpisodeEvidence(episodeStore, { driver, session, bot, epoch, generation, clock: this.clock });
    const leaseAttempts: CombatAttemptRecord[] = [];
    const stepEvaluator = opts.stepEvaluator ?? driver.combatStepEvaluator;
    let initial: CombatEntityLike | null = null;
    let focusId: number | string | null = seedId;
    let pinned: CombatEntityLike | null = area ? null : explicit;
    let modeUsed = requestedMode;
    let swings = 0, shotsFired = 0, weaponSwapCount = 0, dispatched = false, handChanged = false;
    const cacheState: { current: { interval: number; decision: EncounterPreviewDecision } | null } = { current: null };
    let committed: FootworkStep | null = null;
    let postStrike: { id: number | string; from: Vec3Like; exit: Vec3Like; since: number } | null = null;
    let escapingSince: number | null = null;
    let escapingBestThreatDist = 0;
    let eating: EncounterActiveEat | null = null;
    let jumping = false;
    let recovering = Boolean(driver.autonomy?.combatRecovering?.(epoch, generation));
    let awaiting: { tracker: CombatEvidenceTracker; attempt: CombatAttemptRecord; until: number } | null = null;
    let meleeFallback: CombatEntityLike | null = null;
    const interceptState: { current: { live: CombatEntityLike; bestReach: number; hadLos: boolean; windowExpires: number; stalledWindows: number } | null } = { current: null };
    let retreatStall: { pos: Vec3Like; since: number } | null = null;
    let footworkRetreatBlocked = false;
    let withdrew = false;
    let activeKeys: string[] = [];
    const previousHand = inv.currentHeld();
    const recordInput = () => {
      if (!dispatched) op.markFirstInput?.();
      op.mutationRecord?.markInput();
      dispatched = true;
      op._mutated = true;
    };

    const swapMeta = () => ({ weaponSwapped: weaponSwapCount > 0, combatWeaponSwaps: weaponSwapCount });
    const result = (reason?: string, status?: string) => {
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

    if (!op.isReflex && (!inside(botWithEntity.entity.position) || (explicit?.position && !inside(explicit.position)))) {
      return result('leash_exceeded', 'blocked');
    }

    const valid = (live: CombatEntityLike | null | undefined): live is CombatEntityLike & { position: Vec3Like } =>
      Boolean(live && live.isValid !== false && live.position &&
        (live.id == null || !fight.closed.has(live.id)) &&
        (!pinned || pinned === live) && computeEncounterDistance(live.position, botWithEntity.entity.position) <= radius);
    const clearShield = () => {
      if (!session.shieldRaised && driver._activeHold?.itemName !== 'shield') return;
      if (driver._activeHold?.itemName === 'shield') driver._activeHold = null;
      bot.deactivateItem?.();
      session.shieldRaised = false;
      session.shieldRaisedAt = null;
      observeEpisodeShield(episodeStore, false, this.clock());
    };
    const setKeys = (keys: string[]) => {
      // Drop back before lateral release; add lateral before back. A diagonal is never a straight-back input.
      if (activeKeys.includes('back') && activeKeys.some(k => (k === 'left' || k === 'right') && !keys.includes(k))) {
        bot.setControlState?.('back', false);
        activeKeys = activeKeys.filter(k => k !== 'back');
      }
      for (const k of [...activeKeys].reverse()) if (!keys.includes(k)) bot.setControlState?.(k, false);
      for (const k of keys) if (!activeKeys.includes(k)) bot.setControlState?.(k, true);
      activeKeys = keys;
    };
    const move = ({
      step,
      shield,
      face,
      sprint,
      snapshot,
    }: {
      step?: FootworkStep | null;
      shield?: boolean;
      face?: Vec3Like | null;
      sprint?: boolean;
      snapshot: { now: number };
    }) => {
      checkGuard();
      if (!shield) clearShield();
      aimEncounterStep(botWithEntity, step, face, Boolean(shield && !session.shieldRaised), Boolean(shield));
      const keys = step?.keys ?? [];
      setKeys(keys.length ? [...keys, ...(step?.jump ? ['jump'] : []), ...(sprint ? ['sprint'] : [])] : []);
      committed = keys.length && step ? step : null;
      if (shield && !session.shieldRaised && sendEncounterShieldUse(bot) !== false) {
        session.shieldRaised = true;
        session.shieldRaisedAt = snapshot.now;
        session.shieldWarmupMs = SHIELD_WARMUP_MS;
        observeEpisodeShield(episodeStore, true, snapshot.now, snapshot.now);
        recordInput();
      }
      if (keys.length) recordInput();
    };
    const equip = (item: CombatItemLike | null | undefined, countSwap = true): Promise<boolean> =>
      equipEncounterItem({
        driver, op, session, inv, item, checkGuard, setKeys, clearShield, recordInput, clock: this.clock,
        onEquipped: (info) => {
          if (countSwap) weaponSwapCount++;
          handChanged = true;
          recharge.recordEquip(info);
        },
      });

    const fight: EncounterFightHandle = {
      epoch,
      generation,
      tracker,
      closed: new Set(),
      preview: () => buildEncounterPreview({
        driver, session, op, opts, botWithEntity, fight, episodeStore, unreachableCache, inv,
        epoch, generation, area, seedId, radius, requestedMode, defs, inside, stepEvaluator,
        valid, clock: this.clock, observeWeapon,
        cooldownRemainingMs: (now) => recharge.remainingMs(inv.weaponName(), speedAttr(), now),
        focusId, meleeFallback, committed, recovering, postStrike, footworkRetreatBlocked, cacheState,
      }),
    };

    // Lock Tier 30 combat sovereignty BEFORE any async prep steps to seal the ~32ms startup window.
    session.combat = fight;
    const detach = driver.autonomy?.attachCombat?.(fight);
    let rangedDebits: RangedDebitTracker | null = null;
    try {
      const prepFailure = await runEncounterPrep({
        driver, session, op, opts, bot, inv, explicit, checkGuard,
        onMutated: () => { dispatched = true; },
        onWeaponSwap: () => { weaponSwapCount++; handChanged = true; observeWeapon(); },
      });
      if (prepFailure) {
        return {
          target: opts.target && !area ? opts.target : explicit?.name ?? null,
          status: prepFailure.status,
          hits: 0,
          shotsFired: 0,
          confirmedHits: 0,
          killed: false,
          killCredit: false,
          modeUsed,
          ...swapMeta(),
          effects: prepFailure.effects,
          dispatch: prepFailure.dispatch,
          reason: prepFailure.reason,
          prepFailedStep: prepFailure.prepFailedStep,
        };
      }

      rangedDebits = requestedMode === 'melee' ? null : trackRangedDebits(driver, op);
      while (true) {
        checkGuard();
        const d = fight.preview();
        if (!d) throw interrupted();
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
        if (escaping && !d.cornerCounter && snapshot.pos) {
          const nearestThreatDist = snapshot.contacts.reduce(
            (minD, c) => (!c.huntOnly ? Math.min(minD, c.dist) : minD),
            Infinity,
          );
          if (escapingSince == null || (Number.isFinite(nearestThreatDist) && nearestThreatDist >= escapingBestThreatDist + COMBAT_THRESHOLDS.ESCAPE_PROGRESS_DIST)) {
            escapingSince = snapshot.now;
            escapingBestThreatDist = Number.isFinite(nearestThreatDist) ? nearestThreatDist : 0;
          }
          if (d.cornered === true) {
            footworkRetreatBlocked = true;
          } else if (!retreatStall || !samePoint(retreatStall.pos, snapshot.pos)) {
            retreatStall = { pos: { ...snapshot.pos }, since: snapshot.now };
            footworkRetreatBlocked = false;
          } else if (snapshot.now - retreatStall.since >= 450 && d.pressure.melee.length > 0) {
            footworkRetreatBlocked = true;
          }
          if (snapshot.now - escapingSince >= COMBAT_THRESHOLDS.ESCAPE_STALL_MS && !awaiting) {
            return result(withdrew && !d.sawDanger ? 'contact_broken' : 'escape_stalled', withdrew && !d.sawDanger ? 'ok' : 'blocked');
          }
        } else if (!escaping) {
          escapingSince = null;
          escapingBestThreatDist = 0;
          retreatStall = null;
          footworkRetreatBlocked = false;
        }
        if (escaping && !d.cornerCounter && (!d.kit?.equipped || d.reason === 'undergeared' || (d.recover && !d.food) ||
            (!recovering && !d.recover && (d.reason === 'crossfire_or_swarm' || d.survivalMargin.shouldRetreat)))) withdrew = true;
        recovering = d.recover;
        driver.autonomy?.recordCombatRecovery?.(recovering, epoch, generation);
        if (postStrike && (fight.closed.has(postStrike.id) || snapshot.now - postStrike.since >= 600 ||
            samePoint(botWithEntity.entity.position, postStrike.exit) ||
            (snapshot.pos && Math.hypot(snapshot.pos.x - postStrike.from.x, snapshot.pos.z - postStrike.from.z) >= 0.8))) postStrike = null;
        const attempted = awaiting ? awaiting.tracker.summary() : null;
        const limit = swings + shotsFired >= maxHits;
        if (awaiting && (attempted?.killed || awaiting.attempt.credited || this.clock() >= awaiting.until)) {
          awaiting = null;
        }
        if (!d.sawDanger && withdrew && !awaiting && (!recovering || !d.food)) return result('contact_broken');
        if (!live && !awaiting && !escaping && !(recovering && d.food && !area)) break;
        if (limit && !awaiting && !postStrike && !recovering && !escaping) break;

        if (eating) {
          const walk = planRecoveryWalk(d, d.terrain);
          const veto = evaluateCombatEatPreemption({
            activeEat: eating, snapshot, impacts: d.impacts,
            terrain: d.terrain, now: snapshot.now, step: walk,
          });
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
            eating = startCombatEat({ driver, op, food: d.food, now: snapshot.now, checkGuard, recordInput });
          }
          await tick();
          continue;
        }

        if (!live || limit || d.action === 'step' || d.action === 'hold') {
          const chasing = Boolean(!limit && live && d.target && d.disposition === 'fight' && !d.shield && !postStrike && !d.target.fuse?.active &&
            !d.impacts.some((i) => i.kind !== 'melee') &&
            (!d.target.los || d.target.reach > snapshot.attackReach));
          if (chasing && live && d.target && snapshot.pos) {
            const windowMs = live.name === 'phantom' ? 1200 : Math.min(800, Math.max(550, d.step?.travelMs || 400));
            const cur = interceptState.current;
            const madeProgress = Boolean(cur && cur.live === live && (d.target.reach < cur.bestReach - 0.35 || (!cur.hadLos && d.target.los)));
            if (!cur || cur.live !== live || madeProgress) {
              interceptState.current = {
                live,
                bestReach: cur && cur.live === live ? Math.min(cur.bestReach, d.target.reach) : d.target.reach,
                hadLos: d.target.los,
                windowExpires: snapshot.now + windowMs,
                stalledWindows: 0,
              };
            } else if (snapshot.now >= cur.windowExpires) {
              cur.stalledWindows++;
              cur.windowExpires = snapshot.now + windowMs;
              if (cur.stalledWindows >= 2) {
                const stallReason = d.target.los ? 'kited_no_progress' : 'target_occluded';
                driver.autonomy?.recordUnreachableTarget?.({
                  target: d.target.entity, defenderPos: snapshot.pos, localSectionRev: d.localSectionRev,
                  reason: stallReason, epoch, now: snapshot.now,
                });
                if (!area) return result(stallReason, 'blocked');
                focusId = null;
                interceptState.current = null;
              }
            }
          } else if (d.reason !== 'tactic_stalled') {
            interceptState.current = null;
          }
          if (limit && !postStrike && !recovering && !escaping) {
            if (d.shield) move({ ...d, step: d.hold });
            else setKeys([]);
          } else {
            move(d);
          }
          await tick();
          continue;
        }
        if (live.id == null || !live.position) {
          await tick();
          continue;
        }
        const liveTarget = live as CombatEntityLike & { id: number | string; position: Vec3Like };
        focusId = liveTarget.id;
        interceptState.current = null;
        const evidence = tracker.forTarget(liveTarget);
        if (d.action === 'ranged' && d.rangedWeapon) {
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
            bot: botWithEntity, driver, guard: checkGuard, deadline, epoch, live: liveTarget,
            weaponItem: inv.currentHeld() ?? d.rangedWeapon.item, tracker: evidence,
            tick, recordInput, rangedDebits, shouldYield: () => {
              const fresh = fight.preview();
              return !fresh || fresh.live !== liveTarget || fresh.disposition !== 'fight' || fresh.shield || fresh.impacts.some((i) =>
                i.kind === 'creeper_fuse' || (i.kind === 'projectile' && i.ms <= SHIELD_WARMUP_MS));
            },
          });
          if (shot.fired) {
            shotsFired++;
            leaseAttempts.push(shot.attempt);
            awaiting = { tracker: evidence, attempt: shot.attempt, until: this.clock() + shot.flightMs + 2 * COMBAT_TICK_MS };
          } else if (requestedMode === 'auto' && shot.canFallbackMelee && (d.target?.reach ?? Infinity) <= 10) {
            meleeFallback = liveTarget;
          } else if (!shot.retry) {
            return result(shot.blockedReason, 'blocked');
          }
          await tick();
          continue;
        }

        modeUsed = 'melee';
        const strike = await executeMeleeStrike({
          driver, op, botWithEntity, inv, d, liveTarget, evidence, fight, cacheState,
          inside, stepEvaluator, valid, activeKeys, jumping, epoch,
          checkGuard, setKeys, clearShield, equip, tick,
        });
        jumping = strike.jumping;
        if (strike.status === 'continue') continue;
        if (strike.status === 'declined') return result('send_declined', 'blocked');
        swings++;
        leaseAttempts.push(strike.attempt);
        recordInput();
        session.lastSwingAt = recharge.recordSwing(this.clock());
        driver.markRelated?.(liveTarget);
        awaiting = { tracker: evidence, attempt: strike.attempt, until: this.clock() + 5 * COMBAT_TICK_MS };
        if (strike.postStrike) {
          postStrike = strike.postStrike;
          committed = strike.committedExit;
        }
        await tick();
      }
      return result();
    } catch (err: unknown) {
      const errObj = err !== null && typeof err === 'object'
        ? (err as { code?: string; message?: string; details?: Record<string, unknown> })
        : null;
      const reasonName = signal.reason !== null && typeof signal.reason === 'object' && 'name' in signal.reason
        ? (signal.reason as { name?: unknown }).name
        : null;
      const timedOut = epoch === driver.epoch && (errObj?.code === E.TIMEOUT || reasonName === 'TimeoutError');
      if (timedOut || errObj?.code === E.OUT_OF_REACH || errObj?.code === E.UNCONFIRMED_EFFECT) {
        return result(errObj?.message, errObj?.code === E.UNCONFIRMED_EFFECT ? 'unconfirmed' : 'blocked');
      }
      if (errObj) {
        errObj.details = { ...(errObj.details ?? {}), ...swapMeta() };
      }
      throw err;
    } finally {
      session.combatPrepActive = false;
      rangedDebits?.close();
      setKeys([]);
      if (jumping && bot.jumpQueued) bot.jumpQueued = false;
      if (eating) {
        eating.controller.abort();
        await eating.work;
      }
      if (driver.epoch === epoch && driver.session === session) {
        if ((bot.health ?? 20) >= RECOVERED_HP || !cacheState.current?.decision?.sawDanger) {
          driver.autonomy?.recordCombatRecovery?.(false, epoch, generation);
        }
        if (!(op.isReflex && generation === driver.stopGeneration && !driver.stopLatch?.halted &&
            inv.offhandShield() && cacheState.current?.decision.shield && cacheState.current.decision.sawDanger)) clearShield();
      }
      detach?.();
      if (session.combat === fight) session.combat = null;
      if (!op.isReflex && handChanged) await this._restoreHand(previousHand, session, generation, inv.getItems, inv.currentHeld);
    }
  }

  async _restoreHand(
    previous: CombatItemLike | null,
    session: CombatEncounterSessionLike,
    generation: number,
    getItems: () => CombatItemLike[],
    currentHeld: () => CombatItemLike | null,
  ): Promise<void> {
    return restoreEncounterHand(this.driver, this.op, previous, session, generation, getItems, currentHeld);
  }

  async _lookAtEntity(entity: CombatEntityLike | null | undefined, op: CombatEncounterOpLike = this.op): Promise<void> {
    return lookAtEntity(this.driver, entity, op);
  }

  async _executeRangedCycle(input: ExecuteRangedCycleInput): Promise<RangedCycleResult> {
    return executeRangedCycle(input, this.clock);
  }
}

export function runCombatEncounter(
  driver: CombatEncounterDriverLike,
  op: CombatEncounterOpLike,
  opts: CombatEncounterOptions = {},
) {
  return new CombatEncounter({ driver, op, opts }).run();
}
