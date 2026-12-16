import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../../contracts/index.js';
import { OFFHAND_SLOT } from '../../inventory/capacity.js';
import { isPlayerEntity } from '../../../policy/index.js';
import {
  CROSSBOW_FIREWORK_SPEED,
  CROSSBOW_SPEED,
  bowSpeedForChargeMs,
  collectOtherPlayers,
  crossbowLoadTimeMs,
  findPlayerInProjectileArc,
  hasAvailableAmmo,
  hasMultishotEnchant,
  isCrossbowLoaded,
  readCrossbowProjectileName,
  solveBallisticAim,
} from '../../combat/projectile-763.js';
import { cell } from '../../navigation/terrain.js';
import { error, wholeNotSent } from '../../world/driver-helpers.js';
import { cancelHeldUse, sendUseItem } from '../../protocol/input-763.js';
import type { EntityLike, SlotItemLike, Vec3Like } from '../../protocol/types.js';
import {
  blocked,
  deactivateBotItem,
  dispatchSyncOrAsync,
  eyePosOf,
  isFiniteIntPos,
  lookYawPitchSyncOrWire,
  normalizeUseResult,
  recordFiredShot,
  resolveHeldSnapshotItem,
  type UseActiveHold,
  type UseAimArgs,
  type UseDriverLike,
  type UseOpLike,
  type UseResult,
  type UseState,
  type UseTerrainView,
} from './shared.js';

interface BallisticPlanLike {
  yaw: number;
  pitch: number;
  flightTicks: number;
  impactPoint: Vec3Like | null;
  obstructed: boolean;
  blockedByPlayer: boolean;
}

type AimEvalResult =
  | { playerError: Error; blockedRes?: undefined }
  | { blockedRes: UseResult; playerError?: undefined }
  | {
      playerError?: undefined;
      blockedRes?: undefined;
      target: EntityLike | null;
      plan: BallisticPlanLike;
      multishot: boolean;
      speed: number;
      gravity: number;
    };

export interface ExecuteProjectileShotArgs {
  heldName: string | null;
  heldItem: SlotItemLike | null;
  activeSlot: number | null;
  handWire: 0 | 1;
  aim: UseAimArgs;
  holdMs: number;
  timeoutMs: number;
  terrain: UseTerrainView;
  authUse: UseState['authUse'];
  isTapLoadedCrossbow?: boolean;
}

export async function executeProjectileShot(
  driver: UseDriverLike,
  op: UseOpLike,
  {
    heldName,
    heldItem,
    activeSlot,
    handWire,
    aim,
    holdMs,
    terrain,
    authUse,
    isTapLoadedCrossbow = false,
  }: ExecuteProjectileShotArgs
): Promise<UseResult> {
  const { bot, guard, signal, epoch } = op;
  if (heldName !== 'bow' && heldName !== 'crossbow') {
    return blocked('fire_requires_bow_or_crossbow');
  }
  if (heldName === 'bow' && handWire === 1) {
    return blocked('offhand_bow_unsupported');
  }
  const loadedCrossbow = heldName === 'crossbow' && isCrossbowLoaded(heldItem);
  if (isTapLoadedCrossbow && !loadedCrossbow) {
    return blocked('bow_requires_hold');
  }

  const guardCell = isFiniteIntPos(aim.pos) ? aim.pos : cell(bot.entity.position);
  const denied = authUse([guardCell], { actionKind: 'self_item' });
  if (denied) return denied;

  if (!loadedCrossbow && !hasAvailableAmmo(bot, driver.ledger, { weaponName: heldName, item: heldItem })) {
    return blocked('missing_ammo');
  }

  const readLatestItem = (): SlotItemLike | null => {
    const lItem = activeSlot != null ? driver.ledger?.item(activeSlot) ?? null : null;
    const bItem = handWire === 1 ? bot.inventory?.slots?.[OFFHAND_SLOT] : bot.heldItem;
    return resolveHeldSnapshotItem(heldName, lItem, bItem);
  };

  const evaluateAimAndSafety = (chargeMs: number, currentItem: SlotItemLike | null): AimEvalResult => {
    let target: EntityLike | null = null;
    let targetPos: Vec3Like | null = null;
    let targetVelocity: Vec3Like | null = null;
    let targetWidth = 0.6;
    let targetHeight = 1.8;
    let targetOnGround = true;

    if (typeof aim.entityId === 'number' && Number.isSafeInteger(aim.entityId)) {
      target = bot.entities?.[aim.entityId] ?? null;
      if (!target || target.isValid === false || !target.position) {
        return { blockedRes: blocked('target_changed') };
      }
      if (isPlayerEntity(target)) {
        return { playerError: wholeNotSent(new ContractError(E.POLICY_DENIED, 'Players are never valid combat targets.')) };
      }
      targetPos = target.position;
      targetVelocity = target.velocity ?? null;
      targetWidth = typeof target.width === 'number' && Number.isFinite(target.width) && target.width > 0 ? target.width : 0.6;
      targetHeight = typeof target.height === 'number' && Number.isFinite(target.height) && target.height > 0 ? target.height : 1.8;
      targetOnGround = target.onGround !== false;
    } else if (aim.point) {
      targetWidth = 0.4;
      targetHeight = 1.0;
      targetPos = { x: aim.point.x, y: aim.point.y - 0.55, z: aim.point.z };
    } else if (isFiniteIntPos(aim.pos)) {
      targetWidth = 0.6;
      targetHeight = 1.0;
      targetPos = { x: aim.pos.x + 0.5, y: aim.pos.y + 0.5 - 0.55, z: aim.pos.z + 0.5 };
    }

    const multishot = hasMultishotEnchant(currentItem);
    const projName = isCrossbowLoaded(currentItem) ? (readCrossbowProjectileName(currentItem) ?? 'arrow') : 'arrow';
    const speed = heldName === 'crossbow'
      ? (projName === 'firework_rocket' ? CROSSBOW_FIREWORK_SPEED : CROSSBOW_SPEED)
      : bowSpeedForChargeMs(chargeMs);
    const gravity = projName === 'firework_rocket' ? 0 : 0.05;
    const players = collectOtherPlayers(bot.entities, bot.entity);

    if (targetPos) {
      const sol = solveBallisticAim({
        eyePos: eyePosOf(bot),
        targetPos,
        targetVelocity,
        targetWidth,
        targetHeight,
        targetOnGround,
        weaponName: heldName,
        speed,
        gravity,
        terrain,
        players,
        multishot,
      }) as BallisticPlanLike;
      if (sol.blockedByPlayer) {
        return { playerError: new ContractError(E.POLICY_DENIED, 'Player in bow line of fire.') };
      }
      if (sol.obstructed) {
        return { blockedRes: blocked('line_of_fire_blocked') };
      }
      return { target, plan: sol, multishot, speed, gravity };
    }

    const yaw = typeof bot.entity.yaw === 'number' && Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const pitch = typeof bot.entity.pitch === 'number' && Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
    const playerInArc = findPlayerInProjectileArc({
      bot,
      terrain,
      yaw,
      pitch,
      speed,
      gravity,
      multishot,
    });
    if (playerInArc) {
      return { playerError: new ContractError(E.POLICY_DENIED, 'Player in bow line of fire.') };
    }
    return {
      target: null,
      plan: { yaw, pitch, flightTicks: 0, impactPoint: null, obstructed: false, blockedByPlayer: false },
      multishot,
      speed,
      gravity,
    };
  };

  // Pre-send ballistic + friendly-fire check
  const chargeMs = heldName === 'bow' ? (holdMs > 0 ? holdMs : 1000) : 0;
  const initEval = evaluateAimAndSafety(chargeMs, heldItem);
  if (initEval.playerError) throw initEval.playerError;
  if (initEval.blockedRes) return initEval.blockedRes;

  // Already-loaded crossbow fires immediately in a single use_item dispatch.
  if (loadedCrossbow) {
    await lookYawPitchSyncOrWire(driver, op, initEval.plan.yaw, initEval.plan.pitch);
    guard();
    const shot = recordFiredShot(driver, bot, op, {
      weaponName: heldName,
      item: heldItem,
      targetId: initEval.target?.id ?? null,
      targetUuid: initEval.target?.uuid ?? null,
      multishot: initEval.multishot,
    });
    const sent = dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: true }));
    if (sent === false) return blocked('send_declined');
    return normalizeUseResult({
      status: 'ok',
      dispatch: 'sent',
      confirmed: true,
      fired: true,
      weapon: heldName,
      aim: {
        yaw: initEval.plan.yaw,
        pitch: initEval.plan.pitch,
        flightTicks: initEval.plan.flightTicks,
        impactPoint: initEval.plan.impactPoint,
      },
      ...(shot?.shotId != null ? { shotId: shot.shotId } : {}),
      effects: FX.CONFIRMED,
    });
  }

  // Bow draw-and-release OR unloaded crossbow load-then-fire
  const isBow = heldName === 'bow';
  const holdDurationMs = isBow
    ? chargeMs
    : (holdMs > 0 ? holdMs : crossbowLoadTimeMs(heldItem));
  await lookYawPitchSyncOrWire(driver, op, initEval.plan.yaw, initEval.plan.pitch);
  guard();

  const holdState: UseActiveHold = {
    epoch,
    hand: handWire,
    slot: activeSlot,
    itemName: heldName,
    isBow,
    quickBarSlot: bot.quickBarSlot,
  };
  const sentStart = dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: false }));
  if (sentStart === false) {
    return blocked('send_declined');
  }
  driver._activeHold = holdState;
  let released = false;

  try {
    const startAt = Date.now();
    const deadline = startAt + holdDurationMs;
    while (Date.now() < deadline) {
      guard();
      const latestItem = readLatestItem();
      if (!isBow && isCrossbowLoaded(latestItem)) break;
      const stepEval = evaluateAimAndSafety(isBow ? chargeMs : 0, latestItem);
      if (stepEval.playerError) {
        if (isBow) {
          cancelHeldUse(bot, { isBow: true, hand: handWire, currentQuickBarSlot: holdState.quickBarSlot ?? bot.quickBarSlot });
          driver._activeHold = null;
          released = true;
        }
        throw stepEval.playerError;
      }
      if (stepEval.blockedRes) {
        if (isBow) {
          cancelHeldUse(bot, { isBow: true, hand: handWire, currentQuickBarSlot: holdState.quickBarSlot ?? bot.quickBarSlot });
          driver._activeHold = null;
          released = true;
        } else if (driver._activeHold === holdState) {
          driver._activeHold = null;
          deactivateBotItem(bot);
          released = true;
        }
        return stepEval.blockedRes;
      }
      await lookYawPitchSyncOrWire(driver, op, stepEval.plan.yaw, stepEval.plan.pitch);
      const stepMs = Math.min(50, Math.max(0, deadline - Date.now()));
      if (stepMs > 0) await delay(stepMs, undefined, { signal });
    }

    guard();
    const finalItem = readLatestItem();
    const finalEval = evaluateAimAndSafety(holdDurationMs, finalItem);
    if (finalEval.playerError) {
      if (isBow) {
        cancelHeldUse(bot, { isBow: true, hand: handWire, currentQuickBarSlot: holdState.quickBarSlot ?? bot.quickBarSlot });
        driver._activeHold = null;
        released = true;
      }
      throw finalEval.playerError;
    }
    if (finalEval.blockedRes) {
      if (isBow) {
        cancelHeldUse(bot, { isBow: true, hand: handWire, currentQuickBarSlot: holdState.quickBarSlot ?? bot.quickBarSlot });
        driver._activeHold = null;
        released = true;
      } else if (driver._activeHold === holdState) {
        driver._activeHold = null;
        deactivateBotItem(bot);
        released = true;
      }
      return finalEval.blockedRes;
    }

    await lookYawPitchSyncOrWire(driver, op, finalEval.plan.yaw, finalEval.plan.pitch);
    guard();

    const shot = recordFiredShot(driver, bot, op, {
      weaponName: heldName,
      item: finalItem,
      targetId: finalEval.target?.id ?? null,
      targetUuid: finalEval.target?.uuid ?? null,
      multishot: finalEval.multishot,
    });
    if (driver._activeHold === holdState) driver._activeHold = null;
    deactivateBotItem(bot);
    released = true;

    if (!isBow) {
      // Crossbow finished loading on deactivateItem(); now fire the loaded bolt/arrow.
      const sentFire = dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: true }));
      if (sentFire === false) return blocked('send_declined');
    }

    return normalizeUseResult({
      status: 'ok',
      dispatch: 'sent',
      confirmed: true,
      fired: true,
      weapon: heldName,
      aim: {
        yaw: finalEval.plan.yaw,
        pitch: finalEval.plan.pitch,
        flightTicks: finalEval.plan.flightTicks,
        impactPoint: finalEval.plan.impactPoint,
      },
      ...(shot?.shotId != null ? { shotId: shot.shotId } : {}),
      effects: FX.CONFIRMED,
    });
  } catch (err: unknown) {
    const errName = err && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
    if (errName === 'AbortError' || signal.aborted) {
      const reasonObj = signal.reason instanceof ContractError ? signal.reason : null;
      const rawReason = signal.reason;
      const isReflexPause = rawReason === 'paused_by_reflex' ||
        (rawReason && typeof rawReason === 'object' && (
          (rawReason as { reason?: unknown }).reason === 'paused_by_reflex' ||
          ((rawReason as { details?: { reason?: unknown } | null }).details?.reason === 'paused_by_reflex')
        ));
      if (isBow && handWire === 0 && !released) {
        let cancelled = true;
        if (driver._activeHold === holdState) {
          cancelled = cancelHeldUse(bot, {
            isBow: true,
            hand: handWire,
            currentQuickBarSlot: holdState.quickBarSlot ?? bot.quickBarSlot,
          }) === true;
          driver._activeHold = null;
        }
        released = true;
        if (cancelled && isReflexPause) {
          op._dispatched = false;
          return normalizeUseResult({
            status: 'cancelled',
            dispatch: 'notSent',
            confirmed: true,
            effects: FX.CONFIRMED,
            reason: 'paused_by_reflex',
          });
        }
      }
      throw reasonObj ?? error(E.INTERRUPTED, 'Held use interrupted.', undefined);
    }
    throw err;
  } finally {
    if (!released && driver._activeHold === holdState) {
      driver._activeHold = null;
      if (isBow) {
        cancelHeldUse(bot, {
          isBow: true,
          hand: handWire,
          currentQuickBarSlot: holdState.quickBarSlot ?? bot.quickBarSlot,
        });
      } else {
        deactivateBotItem(bot);
      }
    }
  }
}
