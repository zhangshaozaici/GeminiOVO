import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../../contracts/index.js';
import {
  BOW_FULL_SPEED,
  findPlayerInProjectileArc,
  hasMultishotEnchant,
  isCrossbowLoaded,
} from '../../combat/projectile-763.js';
import { ALWAYS_EDIBLE_FOODS } from '../../survival/food-catalog.js';
import { cell, distance, offset } from '../../navigation/terrain.js';
import { Goals } from '../../navigation/goals.js';
import { raycastFirstHit } from '../../navigation/work-geometry.js';
import { error } from '../../world/driver-helpers.js';
import { cancelHeldUse, sendUseItem } from '../../protocol/input-763.js';
import { asFiniteNumber, asRecord, type Vec3Like } from '../../protocol/types.js';
import {
  DRINKABLE_CONSUMABLES,
  SHIELD_WARMUP_MS,
  WORK_REACH,
  blocked,
  buildApproachLeash,
  checkCreeperFusing,
  deactivateBotItem,
  dispatchSyncOrAsync,
  eyePosOf,
  isAirName,
  isFiniteIntPos,
  isPointInVoxel,
  isUnitNormal,
  lookAtSyncOrWire,
  normalizeUseResult,
  recordFiredShot,
  resolveAimPointFromArgs,
  sameCell,
  setSessionShieldState,
  shapeUnionBounds,
  tryApproachUse,
  txnToUseResult,
  type ActionTxnObserved,
  type UseActiveHold,
  type UseDriverLike,
  type UseOpLike,
  type UseResult,
  type UseState,
  type UseTerrainCell,
} from './shared.js';
import { executeProjectileShot } from './projectile-use.js';

const EXTRA_ALWAYS_EDIBLE = new Set(['chorus_fruit', 'milk_bucket', 'potion']);

function isAlwaysEdible(name: string | null | undefined): boolean {
  if (!name) return false;
  const clean = name.replace(/^minecraft:/, '');
  return ALWAYS_EDIBLE_FOODS.has(clean) || DRINKABLE_CONSUMABLES.has(clean) || EXTRA_ALWAYS_EDIBLE.has(clean);
}

function isFinitePoint(pt: unknown): pt is Vec3Like {
  if (!pt || typeof pt !== 'object') return false;
  const p = pt as Record<string, unknown>;
  return (
    typeof p.x === 'number' && Number.isFinite(p.x) &&
    typeof p.y === 'number' && Number.isFinite(p.y) &&
    typeof p.z === 'number' && Number.isFinite(p.z)
  );
}

interface RaycastHitLike {
  pos: Vec3Like;
  normal: Vec3Like;
  point: Vec3Like;
}

type FluidResolution =
  | { ok: false; blocked: UseResult; reason: string }
  | { ok: true; aimPoint: Vec3Like | null; pourCell: Vec3Like | null };

export async function executeHeldUse(
  driver: UseDriverLike,
  op: UseOpLike,
  state: UseState
): Promise<UseResult> {
  const { bot, guard, signal, epoch } = op;
  const {
    via, handWire, gesture, holdMs, timeoutMs, approachTimeoutMs, aim,
    autoApproach, dimension, terrain, authUse, authWrite,
    activeSlot, ledgerHeld, liveHeld, heldName, heldItemSnapshot,
  } = state;

  if (via === 'held' && gesture === 'release') {
    const activeHold = driver._activeHold;
    if (activeHold?.isBow) {
      const playerInLine = findPlayerInProjectileArc({
        bot,
        terrain,
        speed: BOW_FULL_SPEED,
        multishot: hasMultishotEnchant(heldItemSnapshot),
      });
      if (playerInLine) {
        cancelHeldUse(bot, {
          isBow: true,
          hand: typeof activeHold.hand === 'number' ? activeHold.hand : handWire,
          currentQuickBarSlot: activeHold.quickBarSlot ?? bot.quickBarSlot,
        });
        driver._activeHold = null;
        setSessionShieldState(driver, false);
        throw new ContractError(E.POLICY_DENIED, 'Player in bow line of fire.');
      }
      recordFiredShot(driver, bot, op, {
        weaponName: 'bow',
        item: heldItemSnapshot,
        multishot: hasMultishotEnchant(heldItemSnapshot),
      });
    }
    driver._activeHold = null;
    setSessionShieldState(driver, false);
    deactivateBotItem(bot);
    return normalizeUseResult({
      status: 'ok',
      dispatch: 'sent',
      confirmed: true,
      released: true,
      effects: FX.CONFIRMED,
    });
  }
  if (via === 'held' && gesture === 'cancel') {
    const holdState = driver._activeHold;
    const isBow = Boolean(holdState?.isBow || heldName === 'bow');
    const switchedSlot = cancelHeldUse(bot, {
      isBow,
      hand: typeof holdState?.hand === 'number' ? holdState.hand : handWire,
      currentQuickBarSlot: holdState?.quickBarSlot ?? bot.quickBarSlot,
    });
    driver._activeHold = null;
    setSessionShieldState(driver, false);
    return normalizeUseResult({
      status: 'ok',
      dispatch: 'sent',
      confirmed: true,
      canceled: true,
      switchedSlot,
      effects: FX.CONFIRMED,
    });
  }
  if (via === 'held' && gesture === 'fire') {
    return executeProjectileShot(driver, op, {
      heldName,
      heldItem: heldItemSnapshot,
      activeSlot,
      handWire,
      aim,
      holdMs,
      timeoutMs,
      terrain,
      authUse,
      isTapLoadedCrossbow: false,
    });
  }
  const isBucket = heldName === 'bucket' || heldName === 'water_bucket' || heldName === 'lava_bucket';
  let prevalidatedBucket: { rawPoint: Vec3Like | null; targetCell: Vec3Like } | null = null;
  if (via === 'held' && isBucket) {
    const rawPoint = aim.point ?? null;
    if (rawPoint && !isFinitePoint(rawPoint)) {
      return blocked('aim_mismatch');
    }
    const bucketTarget = isFiniteIntPos(aim.fluidSource)
      ? aim.fluidSource
      : isFiniteIntPos(aim.pos)
        ? aim.pos
        : rawPoint
          ? cell(rawPoint)
          : null;
    if (!bucketTarget) {
      return blocked('missing_target');
    }
    if (gesture === 'hold') {
      return blocked('bucket_requires_tap');
    }
    prevalidatedBucket = { rawPoint, targetCell: bucketTarget };
  }
  if (via === 'held' && gesture === 'hold') {
    if (heldName === 'bow' && handWire === 1) {
      return blocked('offhand_bow_unsupported');
    }
    const guardCell = isFiniteIntPos(aim.pos) ? aim.pos : cell(bot.entity.position);
    const denied = authUse([guardCell], { actionKind: 'self_item' });
    if (denied) return denied;
    const aimPt = resolveAimPointFromArgs(bot, aim, driver.data ?? null);

    const isBow = heldName === 'bow';
    const isEdible = Boolean(heldName && driver.data?.foodsByName?.[heldName]);
    const isDrinkable = Boolean(heldName && DRINKABLE_CONSUMABLES.has(heldName));
    const alwaysEdible = isAlwaysEdible(heldName);
    const isConsumable = isEdible || isDrinkable || alwaysEdible;
    const holdState: UseActiveHold = {
      epoch,
      hand: handWire,
      slot: activeSlot,
      itemName: heldName,
      isBow,
      quickBarSlot: bot.quickBarSlot,
    };
    if (bot.usingHeldItem || (driver.session?.shieldRaised && heldName !== 'shield')) {
      if (driver._activeHold?.isBow) {
        cancelHeldUse(bot, {
          isBow: true,
          hand: typeof driver._activeHold.hand === 'number' ? driver._activeHold.hand : handWire,
          currentQuickBarSlot: driver._activeHold.quickBarSlot ?? bot.quickBarSlot,
        });
      } else {
        deactivateBotItem(bot);
      }
      driver._activeHold = null;
      setSessionShieldState(driver, false);
    }
    if (holdMs === 0) {
      if (aimPt) await lookAtSyncOrWire(driver, op, aimPt);
      guard();
      driver._activeHold = holdState;
      const raisedAt = Date.now();
      if (driver.session && heldName === 'shield') setSessionShieldState(driver, true, raisedAt);
      try {
        const sent = dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: false }));
        if (sent === false) {
          if (driver._activeHold === holdState) driver._activeHold = null;
          setSessionShieldState(driver, false);
          return blocked('send_declined');
        }
      } catch (err) {
        if (driver._activeHold === holdState) driver._activeHold = null;
        setSessionShieldState(driver, false);
        throw err;
      }
      return normalizeUseResult({
        status: 'ok',
        dispatch: 'sent',
        confirmed: true,
        holding: true,
        ...(heldName === 'shield' ? { shieldRaisedAt: raisedAt, shieldWarmupMs: SHIELD_WARMUP_MS } : {}),
        effects: FX.CONFIRMED,
      });
    }

    if (isConsumable) {
      const requiresFoodGain = isEdible && !alwaysEdible && !isDrinkable;
      if (requiresFoodGain && typeof bot.food === 'number' && Number.isFinite(bot.food) && bot.food >= 20) {
        return blocked('already_full_food');
      }
      driver._activeHold = holdState;
      const eatStartedAt = Date.now();
      // Vanilla MC 1.20.1 consume durations: dried_kelp = 16 ticks (800ms), honey_bottle = 40 ticks (2000ms), others = 32 ticks (1600ms).
      const eatWindowMs = heldName === 'dried_kelp' ? 800 : heldName === 'honey_bottle' ? 2000 : 1600;
      const beforeSlotEntry = activeSlot != null ? driver.ledger?.item(activeSlot) ?? null : null;
      const beforeSlotCount = beforeSlotEntry?.count ?? null;
      const beforeFood = typeof bot.food === 'number' && Number.isFinite(bot.food) ? bot.food : null;
      try {
        const holdTxn = await driver.actionTxn.run(
          {
            epoch,
            dimension,
            signal,
            softYieldSignal: op.softYieldSignal ?? null,
            mutationRecord: op.mutationRecord,
            guard,
            writeCells: [],
            watchCells: [],
            watchSlots: activeSlot != null ? [activeSlot] : [],
            trackVitals: true,
            timeoutMs: Math.max(holdMs, timeoutMs),
            beforeSend: () => (aimPt ? lookAtSyncOrWire(driver, op, aimPt) : undefined),
            match: (obs: ActionTxnObserved) => {
              const consumed = obs.changedSlots.some(
                (s) =>
                  s.slot === activeSlot &&
                  s.before?.name === heldName &&
                  (s.countDelta === -1 || (s.after?.name !== heldName && (s.transformed || s.after == null || s.after?.name === 'glass_bottle' || s.after?.name === 'bucket')))
              );
              const foodBefore = obs.vitalsDelta?.foodBefore;
              const foodAfter = obs.vitalsDelta?.foodAfter;
              const foodOk = requiresFoodGain
                ? typeof foodAfter === 'number' && typeof foodBefore === 'number' && foodAfter > foodBefore
                : true;
              if (consumed && foodOk) return true;
              const missing: string[] = [];
              if (!consumed) missing.push(isEdible ? 'food_consume_receipt' : 'drink_consume_receipt');
              if (!foodOk) missing.push('food_vitals_receipt');
              return { matched: false, missing };
            },
          },
          () => dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: false }))
        );
        if (
          holdTxn.effects === FX.UNKNOWN &&
          holdTxn.reason === 'aborted' &&
          driver.epoch === epoch &&
          (holdTxn.observed?.changedSlots?.length ?? 0) === 0
        ) {
          if (driver._activeHold === holdState) {
            driver._activeHold = null;
            setSessionShieldState(driver, false);
            deactivateBotItem(bot);
          }
          const elapsedMs = Date.now() - eatStartedAt;
          let unchangedAfterSettle = elapsedMs < Math.max(0, eatWindowMs - 250);
          const rawAbortReason = signal.reason;
          const isUrgentPreempt = Boolean(
            driver.epoch !== epoch ||
            asRecord(asRecord(driver.session)?.fallWater)?.lease ||
            asRecord(asRecord(driver.session)?.fallWater)?.fallPreempted ||
            (rawAbortReason && typeof rawAbortReason === 'object' && (
              (rawAbortReason as { reason?: unknown }).reason === 'paused_by_reflex' ||
              ((rawAbortReason as { details?: { reason?: unknown } | null }).details?.reason === 'paused_by_reflex')
            )),
          );
          if (!unchangedAfterSettle && !isUrgentPreempt) {
            const pingRaw = asRecord(asRecord(bot)?.player)?.ping;
            const pingMs = typeof pingRaw === 'number' && Number.isFinite(pingRaw) ? pingRaw : 50;
            const settleMs = Math.min(120, Math.max(60, pingMs + 40));
            await delay(settleMs);
            const sessionRec = asRecord(driver.session);
            if (driver.epoch === epoch && sessionRec?.ended !== true) {
              const afterSlotEntry = activeSlot != null ? driver.ledger?.item(activeSlot) ?? null : null;
              const afterSlotCount = afterSlotEntry?.count ?? null;
              const afterFood = typeof bot.food === 'number' && Number.isFinite(bot.food) ? bot.food : null;
              if (
                beforeSlotCount !== null &&
                afterSlotCount === beforeSlotCount &&
                afterSlotEntry?.name === beforeSlotEntry?.name &&
                (beforeFood === null || afterFood === beforeFood)
              ) {
                unchangedAfterSettle = true;
              }
            }
          }
          if (unchangedAfterSettle) {
            holdTxn._settleAbortedClean?.();
            return normalizeUseResult({
              status: 'cancelled',
              dispatch: 'sent',
              confirmed: true,
              effects: FX.CONFIRMED,
              reason: 'aborted_clean',
            });
          }
        }
        return txnToUseResult(holdTxn);
      } finally {
        if (driver._activeHold === holdState) {
          driver._activeHold = null;
          setSessionShieldState(driver, false);
          deactivateBotItem(bot);
        }
      }
    }

    if (aimPt) await lookAtSyncOrWire(driver, op, aimPt);
    guard();
    const sent = dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: false }));
    if (sent === false) {
      return blocked('send_declined');
    }
    driver._activeHold = holdState;
    if (driver.session && heldName === 'shield') setSessionShieldState(driver, true, Date.now());
    try {
      if (heldName === 'shield' && typeof aim.entityId === 'number' && Number.isSafeInteger(aim.entityId)) {
        const deadline = Date.now() + holdMs;
        while (Date.now() < deadline) {
          const liveTarget = bot.entities?.[aim.entityId];
          if (!liveTarget || liveTarget.isValid === false || !liveTarget.position) break;
          if (liveTarget.name === 'creeper') {
            const dist = distance(bot.entity.position, liveTarget.position);
            if (!checkCreeperFusing(liveTarget, driver.data) && dist > 6.5) break;
          }
          const trackPt = offset(liveTarget.position, 0, asFiniteNumber(liveTarget.eyeHeight) ?? (liveTarget.height ?? 1) * 0.6, 0);
          await lookAtSyncOrWire(driver, op, trackPt);
          const stepMs = Math.min(100, Math.max(0, deadline - Date.now()));
          if (stepMs > 0) await delay(stepMs, undefined, { signal });
        }
      } else {
        await delay(holdMs, undefined, { signal });
      }
    } catch (err: unknown) {
      const errName = err && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
      if (errName === 'AbortError' || signal.aborted) {
        throw signal.reason instanceof ContractError ? signal.reason : error(E.INTERRUPTED, 'Held use interrupted.', undefined);
      }
      throw err;
    } finally {
      if (driver._activeHold === holdState) {
        driver._activeHold = null;
        setSessionShieldState(driver, false);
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
    return normalizeUseResult({
      status: 'ok',
      dispatch: 'sent',
      confirmed: true,
      holding: false,
      effects: FX.CONFIRMED,
    });
  }

  // 2. Held tap (loaded crossbow shot, buckets, fluids, throwables, generic held tap)
  if (heldName === 'crossbow' && isCrossbowLoaded(heldItemSnapshot)) {
    return executeProjectileShot(driver, op, {
      heldName,
      heldItem: heldItemSnapshot,
      activeSlot,
      handWire,
      aim,
      holdMs,
      timeoutMs,
      terrain,
      authUse,
      isTapLoadedCrossbow: true,
    });
  }
  if (heldName === 'bow' || heldName === 'crossbow') {
    return blocked('bow_requires_hold');
  }
  const rawPoint = prevalidatedBucket ? prevalidatedBucket.rawPoint : (aim.point ?? null);
  if (!prevalidatedBucket && rawPoint && !isFinitePoint(rawPoint)) {
    return blocked('aim_mismatch');
  }
  const targetCell = prevalidatedBucket
    ? prevalidatedBucket.targetCell
    : isFiniteIntPos(aim.fluidSource)
      ? aim.fluidSource
      : isFiniteIntPos(aim.pos)
        ? aim.pos
        : rawPoint
          ? cell(rawPoint)
          : null;
  const isScoop = heldName === 'bucket' && targetCell != null;
  const isPour = (heldName === 'water_bucket' || heldName === 'lava_bucket' || heldName === 'powder_snow_bucket') && targetCell != null;
  if (rawPoint && targetCell && !isPointInVoxel(rawPoint, targetCell, isScoop || isPour ? 0.25 : 1e-3)) {
    return blocked('aim_mismatch');
  }
  const isThrowableItem = heldName === 'ender_pearl' || heldName === 'snowball' || heldName === 'egg' ||
    heldName === 'splash_potion' || heldName === 'lingering_potion' || heldName === 'experience_bottle';
  if (heldName === 'ender_pearl') {
    if (Number.isFinite(bot.health) && bot.health <= 5) {
      return blocked('ender_pearl_low_health', { health: bot.health });
    }
    if ((driver.itemCooldownRemainingMs?.('ender_pearl') ?? 0) > 0) {
      return blocked('item_on_cooldown', { item: 'ender_pearl' });
    }
  }
  if (isPour && heldName === 'water_bucket' &&
      (driver.isUltrawarm?.() === true || /^(?:minecraft:)?(?:the_)?nether$/.test(String(dimension ?? '')))) {
    return blocked('water_evaporates_in_dimension', { dimension });
  }

  const guardCell = targetCell ?? cell(bot.entity.position);
  const preDenied = isScoop || isPour
    ? authUse([guardCell])
    : authUse([guardCell], { actionKind: 'self_item' });
  if (preDenied) return preDenied;

  const resolveFluidTarget = (): FluidResolution => {
    const targetBlock = targetCell ? terrain.at(targetCell) : null;
    const eye = eyePosOf(bot);
    let aimPoint: Vec3Like | null = rawPoint ?? (targetCell ? { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 } : null);
    let pourCell: Vec3Like | null = targetCell;

    if (isScoop && targetCell) {
      const isFluidTarget = Boolean(
        targetBlock &&
          targetBlock.loaded &&
          (targetBlock.isWaterVolume || targetBlock.isWaterlogged || targetBlock.isLava || targetBlock.name === 'powder_snow')
      );
      const scoopCandidates: Vec3Like[] = [
        ...(rawPoint ? [rawPoint] : []),
        { x: targetCell.x + 0.5, y: targetCell.y + 8 / 9, z: targetCell.z + 0.5 },
        { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 },
        { x: targetCell.x + 0.5, y: targetCell.y + 0.25, z: targetCell.z + 0.5 },
        { x: targetCell.x + 0.25, y: targetCell.y + 0.5, z: targetCell.z + 0.5 },
        { x: targetCell.x + 0.75, y: targetCell.y + 0.5, z: targetCell.z + 0.5 },
        { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.25 },
        { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.75 },
      ];
      let anyInReach = false;
      let matchedHit: RaycastHitLike | null = null;
      let matchedPoint: Vec3Like | null = null;
      for (const cand of scoopCandidates) {
        if (distance(eye, cand) > WORK_REACH) continue;
        anyInReach = true;
        const h = raycastFirstHit(terrain, eye, cand, { stopAtFluid: true, maxDist: WORK_REACH }) as RaycastHitLike | null;
        if (h && sameCell(h.pos, targetCell)) {
          matchedHit = h;
          matchedPoint = cand;
          break;
        }
      }
      if (!anyInReach) {
        return { ok: false, blocked: blocked('out_of_reach'), reason: 'out_of_reach' };
      }
      if (!matchedHit || (targetBlock?.loaded && !isFluidTarget)) {
        const reason = !matchedHit && isFluidTarget ? 'out_of_reach' : 'aim_mismatch';
        return { ok: false, blocked: blocked(reason), reason };
      }
      if (targetBlock?.loaded && !targetBlock.isWaterlogged && targetBlock.name !== 'powder_snow') {
        const lvl = Number(targetBlock.properties?.level ?? 0);
        if (targetBlock.name === 'flowing_water' || targetBlock.name === 'flowing_lava' || (Number.isFinite(lvl) && lvl !== 0)) {
          return { ok: false, blocked: blocked('not_fluid_source'), reason: 'not_fluid_source' };
        }
      }
      aimPoint = matchedHit.point ?? matchedPoint;
      pourCell = targetCell;
    } else if (isPour && targetCell) {
      const canWaterlogTarget = Boolean(
        heldName === 'water_bucket' &&
          targetBlock &&
          !targetBlock.isFullBlock &&
          'waterlogged' in (targetBlock.properties ?? {}) &&
          targetBlock.properties?.waterlogged !== true
      );
      if (targetBlock && Array.isArray(targetBlock.shapes) && targetBlock.shapes.length > 0) {
        const bounds = shapeUnionBounds(targetBlock.shapes);
        const cx = targetCell.x + (bounds.minX + bounds.maxX) / 2;
        const cy = targetCell.y + (bounds.minY + bounds.maxY) / 2;
        const cz = targetCell.z + (bounds.minZ + bounds.maxZ) / 2;
        const hasAimNormal = Boolean(aim.normal && isFiniteIntPos(aim.normal));
        if (hasAimNormal && !isUnitNormal(aim.normal)) {
          return { ok: false, blocked: blocked('aim_mismatch'), reason: 'aim_mismatch' };
        }
        const pourCandidates: Vec3Like[] = [];
        if (rawPoint) pourCandidates.push(rawPoint);
        if (hasAimNormal && aim.normal) {
          const n = aim.normal;
          const fx = targetCell.x + (n.x === 0 ? (bounds.minX + bounds.maxX) / 2 : n.x > 0 ? bounds.maxX : bounds.minX);
          const fy = targetCell.y + (n.y === 0 ? (bounds.minY + bounds.maxY) / 2 : n.y > 0 ? bounds.maxY : bounds.minY);
          const fz = targetCell.z + (n.z === 0 ? (bounds.minZ + bounds.maxZ) / 2 : n.z > 0 ? bounds.maxZ : bounds.minZ);
          pourCandidates.push({ x: fx, y: fy, z: fz });
          for (const [u, v] of [[0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]]) {
            pourCandidates.push({
              x: n.x !== 0 ? fx : targetCell.x + bounds.minX + (bounds.maxX - bounds.minX) * u,
              y: n.y !== 0 ? fy : targetCell.y + bounds.minY + (bounds.maxY - bounds.minY) * (n.x !== 0 ? u : v),
              z: n.z !== 0 ? fz : targetCell.z + bounds.minZ + (bounds.maxZ - bounds.minZ) * v,
            });
          }
        } else {
          const wh = driver.workHit?.('use', targetCell, bot)?.point;
          if (wh) pourCandidates.push(wh);
          pourCandidates.push(
            { x: cx, y: cy, z: cz },
            { x: cx, y: targetCell.y + bounds.maxY, z: cz },
          );
        }
        let anyInReach = false;
        let hit: RaycastHitLike | null = null;
        let sawOtherHit = false;
        for (const cand of pourCandidates) {
          if (distance(eye, cand) > WORK_REACH) continue;
          anyInReach = true;
          const h = raycastFirstHit(terrain, eye, cand, { stopAtFluid: false, maxDist: WORK_REACH }) as RaycastHitLike | null;
          if (!h) continue;
          if (!sameCell(h.pos, targetCell)) { sawOtherHit = true; continue; }
          if (hasAimNormal && aim.normal && !sameCell(h.normal, aim.normal)) { sawOtherHit = true; continue; }
          hit = h;
          break;
        }
        if (!anyInReach) {
          return { ok: false, blocked: blocked('out_of_reach'), reason: 'out_of_reach' };
        }
        if (!hit) {
          const reason = sawOtherHit ? 'aim_mismatch' : 'out_of_reach';
          return { ok: false, blocked: blocked(reason), reason };
        }
        aimPoint = hit.point;
        pourCell =
          heldName === 'water_bucket' && canWaterlogTarget
            ? targetCell
            : offset(hit.pos, hit.normal.x, hit.normal.y, hit.normal.z);
      } else {
        const tryPourRay = (pt: Vec3Like): RaycastHitLike | null => {
          const h = raycastFirstHit(terrain, eye, pt, { stopAtFluid: false, maxDist: WORK_REACH, extendToMaxDist: true }) as RaycastHitLike | null;
          return h && sameCell(offset(h.pos, h.normal.x, h.normal.y, h.normal.z), targetCell) ? h : null;
        };
        let hit: RaycastHitLike | null = rawPoint ? tryPourRay(rawPoint) : null;
        if (!hit) {
          const candidates: Vec3Like[] = [{ x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 }];
          const baseNormals: Array<[number, number, number]> = [
            [0, 1, 0],
            [1, 0, 0],
            [-1, 0, 0],
            [0, 0, 1],
            [0, 0, -1],
            [0, -1, 0],
          ];
          const aimNormal = isUnitNormal(aim.normal) ? aim.normal : null;
          const normals: Array<[number, number, number]> = aimNormal
            ? [
                [aimNormal.x, aimNormal.y, aimNormal.z],
                ...baseNormals.filter(([x, y, z]) => x !== aimNormal.x || y !== aimNormal.y || z !== aimNormal.z),
              ]
            : baseNormals;
          for (const [nx, ny, nz] of normals) {
            const support = offset(targetCell, -nx, -ny, -nz);
            const sb = terrain.at(support);
            if (!sb.loaded || !sb.shapes?.length) continue;
            const plane = (axis: 'x' | 'y' | 'z', n: number) => targetCell[axis] + (n > 0 ? 0 : n < 0 ? 1 : 0.5);
            if (nx !== 0) {
              for (const [uy, vz] of [[0.5, 0.5], [0.75, 0.5], [0.25, 0.5], [0.5, 0.25], [0.5, 0.75]]) {
                candidates.push({ x: plane('x', nx), y: targetCell.y + uy, z: targetCell.z + vz });
              }
            } else if (ny !== 0) {
              for (const [ux, vz] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]]) {
                candidates.push({ x: targetCell.x + ux, y: plane('y', ny), z: targetCell.z + vz });
              }
            } else {
              for (const [ux, vy] of [[0.5, 0.5], [0.5, 0.75], [0.5, 0.25], [0.25, 0.5], [0.75, 0.5]]) {
                candidates.push({ x: targetCell.x + ux, y: targetCell.y + vy, z: plane('z', nz) });
              }
            }
          }
          for (const cand of candidates) {
            hit = tryPourRay(cand);
            if (hit) break;
          }
        }
        if (!hit) {
          const tooFar = distance(eye, { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 }) > WORK_REACH;
          return { ok: false, blocked: blocked(tooFar ? 'out_of_reach' : 'aim_mismatch'), reason: tooFar ? 'out_of_reach' : 'aim_mismatch' };
        }
        aimPoint = hit.point;
        pourCell = targetCell;
      }
    } else if (aimPoint && !isThrowableItem && distance(eye, aimPoint) > WORK_REACH) {
      return { ok: false, blocked: blocked('out_of_reach'), reason: 'out_of_reach' };
    }
    return { ok: true, aimPoint, pourCell };
  };

  let fluidResolved = resolveFluidTarget();
  if (!fluidResolved.ok && fluidResolved.reason === 'out_of_reach' && autoApproach && targetCell) {
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    const approachGoal = isPour
      ? Goals.reachFace([targetCell], 'place', terrain, { leash: buildApproachLeash(bot, targetCell) })
      : Goals.within(targetCell, 3.5, { leash: buildApproachLeash(bot, targetCell) });
    await tryApproachUse(driver, op, approachGoal, approachTimeoutMs, { targetPos: isPour ? null : targetCell });
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    fluidResolved = resolveFluidTarget();
  }
  if (!fluidResolved.ok) return fluidResolved.blocked;
  const { aimPoint, pourCell } = fluidResolved;

  if (pourCell && !sameCell(pourCell, guardCell)) {
    const extraDenied = authUse([pourCell]);
    if (extraDenied) return extraDenied;
  }
  const isPourEmpty = (b: UseTerrainCell) => {
    const canWaterlogPour =
      heldName === 'water_bucket' && !b.isFullBlock && 'waterlogged' in (b.properties ?? {});
    return Boolean(
      b.isReplaceable || b.isAir || b.isLava || b.isWaterVolume || b.isSoftCover || canWaterlogPour
    );
  };
  if (isScoop && targetCell) {
    const scoopDenied = authWrite([targetCell], {
      action: 'dig',
      allowOverwrite: true,
      isEmpty: () => false,
    });
    if (scoopDenied) return scoopDenied;
  }
  if (isPour && pourCell) {
    const pourDenied = authWrite([pourCell], {
      action: 'place',
      isEmpty: isPourEmpty,
    });
    if (pourDenied) return pourDenied;
  }

  const beforeHeldCount = ledgerHeld?.count ?? liveHeld?.count ?? 1;
  const beforeBlock = targetCell ? terrain.at(pourCell ?? targetCell) : null;
  let match: ((obs: ActionTxnObserved) => boolean | { matched: boolean; missing: string[] }) | null = null;
  let writeCells: Vec3Like[] = [];

  if (isScoop && targetCell) {
    writeCells = [targetCell];
    const expectedBucket =
      beforeBlock?.name === 'powder_snow'
        ? 'powder_snow_bucket'
        : beforeBlock?.name === 'lava' || beforeBlock?.name === 'flowing_lava'
          ? 'lava_bucket'
          : beforeBlock?.name === 'water' || beforeBlock?.name === 'flowing_water' || beforeBlock?.properties?.waterlogged
            ? 'water_bucket'
            : null;
    match = (obs: ActionTxnObserved) => {
      const worldOk = obs.changedBlocks.some(
        (b) =>
          sameCell(b.pos, targetCell) &&
          (isAirName(b.afterState) || (beforeBlock?.properties?.waterlogged === true && b.properties?.waterlogged === false))
      );
      const isExpectedFull = (name: string | null | undefined) =>
        expectedBucket ? name === expectedBucket : name === 'water_bucket' || name === 'lava_bucket';
      const slotOk =
        beforeHeldCount <= 1
          ? obs.changedSlots.some(
              (s) => s.slot === activeSlot && s.before?.name === 'bucket' && isExpectedFull(s.after?.name)
            )
          : obs.changedSlots.some((s) => s.slot === activeSlot && s.before?.name === 'bucket' && s.countDelta === -1) &&
            obs.changedSlots.some(
              (s) => s.slot !== activeSlot && s.countDelta >= 1 && isExpectedFull(s.after?.name)
            );
      if (worldOk && slotOk) return true;
      const missing: string[] = [];
      if (!worldOk) missing.push('fluid_source_block');
      if (!slotOk) missing.push('bucket_slot_receipt');
      return { matched: false, missing };
    };
  } else if (isPour && targetCell) {
    const writeAt = pourCell ?? targetCell;
    writeCells = [writeAt];
    const expectedFluid = heldName === 'water_bucket' ? 'water' : heldName === 'powder_snow_bucket' ? 'powder_snow' : 'lava';
    const isLavaSource = beforeBlock?.name === 'lava' && Number(beforeBlock.properties?.level ?? 0) === 0;
    const isFlowingLava =
      beforeBlock?.name === 'flowing_lava' ||
      (beforeBlock?.name === 'lava' && Number(beforeBlock.properties?.level ?? 0) > 0);
    match = (obs: ActionTxnObserved) => {
      const slotOk = obs.changedSlots.some(
        (s) => s.slot === activeSlot && s.before?.name === heldName && s.after?.name === 'bucket' && s.after?.count === 1
      );
      const worldOk = obs.changedBlocks.some((b) => {
        if (!sameCell(b.pos, writeAt)) return false;
        if (expectedFluid === 'water' && isLavaSource) return b.afterState === 'obsidian';
        if (expectedFluid === 'water' && isFlowingLava) return b.afterState === 'cobblestone';
        return (
          b.afterState === expectedFluid ||
          (heldName === 'water_bucket' &&
            (!sameCell(writeAt, targetCell) || beforeBlock?.properties?.waterlogged !== true) &&
            b.properties?.waterlogged === true)
        );
      });
      if (worldOk && slotOk) return true;
      const missing: string[] = [];
      if (!worldOk) missing.push('pour_block_receipt');
      if (!slotOk) missing.push('bucket_slot_receipt');
      return { matched: false, missing };
    };
  }

  try {
    const txn = await driver.actionTxn.run(
      {
        epoch,
        dimension,
        signal,
        softYieldSignal: op.softYieldSignal ?? null,
        mutationRecord: op.mutationRecord,
        guard,
        writeCells,
        watchCells: targetCell && !writeCells.some((p) => sameCell(p, targetCell)) ? [targetCell] : [],
        watchSlots: activeSlot != null ? [activeSlot] : [],
        match,
        timeoutMs,
        beforeSend: async () => {
          if (aimPoint) await lookAtSyncOrWire(driver, op, aimPoint);
          if (isScoop && targetCell) {
            const postScoopDenied = authWrite([targetCell], { action: 'dig', allowOverwrite: true, isEmpty: () => false, skipCache: true });
            if (postScoopDenied) {
              throw new ContractError(E.POLICY_DENIED, postScoopDenied.message ?? 'Scoop denied before dispatch.', {
                details: { dispatch: 'notSent', blockedResult: postScoopDenied },
              });
            }
          }
          if (isPour && pourCell) {
            const postPourDenied = authWrite([pourCell], { action: 'place', isEmpty: isPourEmpty, skipCache: true });
            if (postPourDenied) {
              throw new ContractError(E.POLICY_DENIED, postPourDenied.message ?? 'Pour denied before dispatch.', {
                details: { dispatch: 'notSent', blockedResult: postPourDenied },
              });
            }
          }
        },
      },
      () => dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: true }))
    );
    return txnToUseResult(txn);
  } catch (err: unknown) {
    const details = asRecord((err as { details?: unknown } | null)?.details);
    if (details?.dispatch === 'notSent' && details.blockedResult) return details.blockedResult as UseResult;
    throw err;
  }
}
