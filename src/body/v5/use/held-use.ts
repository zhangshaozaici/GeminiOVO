import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../../contracts/index.js';
import {
  BOW_FULL_SPEED,
  findPlayerInProjectileArc,
  hasMultishotEnchant,
  isCrossbowLoaded,
} from '../../combat/projectile-763.js';
import { ALWAYS_EDIBLE_FOODS } from '../../survival/food-catalog.js';
import { isCreeperFusing } from '../../combat/targeting.js';
import { cell, distance, offset } from '../../navigation/terrain.js';
import { Goals } from '../../navigation/goals.js';
import { raycastFirstHit } from '../../navigation/work-geometry.js';
import { check as checkSignal, error, wholeNotSent } from '../../world/driver-helpers.js';
import { cancelHeldUse, sendUseItem } from '../../protocol/input-763.js';
import {
  DRINKABLE_CONSUMABLES,
  SHIELD_WARMUP_MS,
  WORK_REACH,
  blocked,
  buildApproachLeash,
  dispatchSyncOrAsync,
  emptyObserved,
  eyePosOf,
  hasUnbreaking,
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
} from './shared.js';
import { executeProjectileShot } from './projectile-use.js';

export async function executeHeldUse(driver: any, op: any, state: any) {
  const { bot, guard, signal, epoch } = op;
  const {
    args, via, handWire, gesture, holdMs, timeoutMs, approachTimeoutMs, aim, want,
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
            hand: activeHold.hand ?? handWire,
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
      bot.deactivateItem?.();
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
        hand: holdState?.hand ?? handWire,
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
    let prevalidatedBucket = null;
    if (via === 'held' && isBucket) {
      const rawPoint = aim.point;
      if (rawPoint && !['x', 'y', 'z'].every((k) => Number.isFinite(rawPoint[k]))) {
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
      const denied = authUse([guardCell]);
      if (denied) return denied;
      const aimPt = resolveAimPointFromArgs(bot, aim, driver.data);

      const isBow = heldName === 'bow';
      const isEdible = Boolean(heldName && driver.data?.foodsByName?.[heldName]);
      const isDrinkable = Boolean(heldName && DRINKABLE_CONSUMABLES.has(heldName));
      const isConsumable = isEdible || isDrinkable;
      const holdState = {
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
            hand: driver._activeHold.hand,
            currentQuickBarSlot: driver._activeHold.quickBarSlot ?? bot.quickBarSlot,
          });
        } else {
          bot.deactivateItem?.();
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
        const requiresFoodGain = isEdible && !ALWAYS_EDIBLE_FOODS.has(heldName) && !isDrinkable;
        if (requiresFoodGain && Number.isFinite(bot.food) && bot.food >= 20) {
          return blocked('already_full_food');
        }
        driver._activeHold = holdState;
        const eatStartedAt = Date.now();
        const eatWindowMs = Math.max(holdMs, 1600);
        const beforeSlotEntry = activeSlot != null ? driver.ledger.item(activeSlot) : null;
        const beforeSlotCount = beforeSlotEntry?.count ?? null;
        const beforeFood = Number.isFinite(bot.food) ? bot.food : null;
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
              match: (obs: any) => {
                const consumed = obs.changedSlots.some(
                  (s: any) =>
                    s.slot === activeSlot &&
                    s.before?.name === heldName &&
                    (s.countDelta === -1 || (s.after?.name !== heldName && (s.transformed || s.after == null || s.after?.name === 'glass_bottle' || s.after?.name === 'bucket')))
                );
                const foodOk = requiresFoodGain
                  ? obs.vitalsDelta?.foodAfter > obs.vitalsDelta?.foodBefore
                  : true;
                if (consumed && foodOk) return true;
                const missing = [];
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
              bot.deactivateItem?.();
            }
            const elapsedMs = Date.now() - eatStartedAt;
            let unchangedAfterSettle = elapsedMs < Math.max(0, eatWindowMs - 250);
            if (!unchangedAfterSettle) {
              let settledDelay = true;
              try {
                await delay(100, undefined, driver.controls?.signal ? { signal: driver.controls.signal } : undefined);
              } catch {
                settledDelay = false;
              }
              if (settledDelay && !driver.controls?.signal?.aborted) {
                const afterSlotEntry = activeSlot != null ? driver.ledger.item(activeSlot) : null;
                const afterSlotCount = afterSlotEntry?.count ?? null;
                const afterFood = Number.isFinite(bot.food) ? bot.food : null;
                if (
                  driver.epoch === epoch &&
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
              (holdTxn as any)._settleAbortedClean?.();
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
            bot.deactivateItem?.();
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
        if (heldName === 'shield' && Number.isSafeInteger(aim.entityId)) {
          const deadline = Date.now() + holdMs;
          while (Date.now() < deadline) {
            const liveTarget = bot.entities?.[aim.entityId];
            if (!liveTarget || liveTarget.isValid === false || !liveTarget.position) break;
            if (liveTarget.name === 'creeper') {
              const dist = distance(bot.entity.position, liveTarget.position);
              if (!isCreeperFusing(liveTarget, driver.data) && dist > 6.5) break;
            }
            const trackPt = offset(liveTarget.position, 0, liveTarget.eyeHeight ?? (liveTarget.height ?? 1) * 0.6, 0);
            await lookAtSyncOrWire(driver, op, trackPt);
            const stepMs = Math.min(100, Math.max(0, deadline - Date.now()));
            if (stepMs > 0) await delay(stepMs, undefined, { signal });
          }
        } else {
          await delay(holdMs, undefined, { signal });
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal.aborted) {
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
            bot.deactivateItem?.();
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
    if (via === 'held') {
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
      const rawPoint = prevalidatedBucket ? prevalidatedBucket.rawPoint : aim.point;
      if (!prevalidatedBucket && rawPoint && !['x', 'y', 'z'].every((k) => Number.isFinite(rawPoint[k]))) {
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
      if (rawPoint && targetCell && !isPointInVoxel(rawPoint, targetCell)) {
        return blocked('aim_mismatch');
      }
      const isScoop = heldName === 'bucket' && targetCell != null;
      const isPour = (heldName === 'water_bucket' || heldName === 'lava_bucket' || heldName === 'powder_snow_bucket') && targetCell != null;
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
      const preDenied = authUse([guardCell]);
      if (preDenied) return preDenied;

      const resolveFluidTarget = () => {
        const targetBlock = targetCell ? terrain.at(targetCell) : null;
        const eye = eyePosOf(bot);
        let aimPoint = rawPoint ?? (targetCell ? { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 } : null);
        let pourCell = targetCell;

        if (isScoop) {
          aimPoint = rawPoint ?? { x: targetCell.x + 0.5, y: targetCell.y + 8 / 9, z: targetCell.z + 0.5 };
          if (distance(eye, aimPoint) > WORK_REACH) {
            return { ok: false, blocked: blocked('out_of_reach'), reason: 'out_of_reach' };
          }
          const hit = raycastFirstHit(terrain, eye, aimPoint, { stopAtFluid: true, maxDist: WORK_REACH });
          const isFluidTarget = Boolean(
            targetBlock &&
              targetBlock.loaded &&
              (targetBlock.isWaterVolume || targetBlock.isWaterlogged || targetBlock.isLava || targetBlock.name === 'powder_snow')
          );
          if (!hit) {
            const reason = isFluidTarget ? 'out_of_reach' : 'aim_mismatch';
            return { ok: false, blocked: blocked(reason), reason };
          }
          if (!sameCell(hit.pos, targetCell) || (targetBlock?.loaded && !isFluidTarget)) {
            return { ok: false, blocked: blocked('aim_mismatch'), reason: 'aim_mismatch' };
          }
          if (targetBlock?.loaded && !targetBlock.isWaterlogged && targetBlock.name !== 'powder_snow') {
            const lvl = Number(targetBlock.properties?.level ?? 0);
            if (targetBlock.name === 'flowing_water' || targetBlock.name === 'flowing_lava' || (Number.isFinite(lvl) && lvl !== 0)) {
              return { ok: false, blocked: blocked('not_fluid_source'), reason: 'not_fluid_source' };
            }
          }
          pourCell = targetCell;
        } else if (isPour) {
          const canWaterlogTarget = Boolean(
            heldName === 'water_bucket' &&
              targetBlock &&
              !targetBlock.isFullBlock &&
              'waterlogged' in (targetBlock.properties ?? {}) &&
              targetBlock.properties?.waterlogged !== true
          );
          if (targetBlock && targetBlock.shapes?.length > 0) {
            let hitPoint;
            if (rawPoint) {
              hitPoint = rawPoint;
            } else if (aim.normal && isFiniteIntPos(aim.normal)) {
              if (!isUnitNormal(aim.normal)) return { ok: false, blocked: blocked('aim_mismatch'), reason: 'aim_mismatch' };
              const bounds = shapeUnionBounds(targetBlock.shapes);
              hitPoint = {
                x: targetCell.x + (aim.normal.x === 0 ? (bounds.minX + bounds.maxX) / 2 : aim.normal.x > 0 ? bounds.maxX : bounds.minX),
                y: targetCell.y + (aim.normal.y === 0 ? (bounds.minY + bounds.maxY) / 2 : aim.normal.y > 0 ? bounds.maxY : bounds.minY),
                z: targetCell.z + (aim.normal.z === 0 ? (bounds.minZ + bounds.maxZ) / 2 : aim.normal.z > 0 ? bounds.maxZ : bounds.minZ),
              };
            } else {
              const bounds = shapeUnionBounds(targetBlock.shapes);
              hitPoint = driver.workHit('use', targetCell, bot)?.point ?? {
                x: targetCell.x + (bounds.minX + bounds.maxX) / 2,
                y: targetCell.y + (bounds.minY + bounds.maxY) / 2,
                z: targetCell.z + (bounds.minZ + bounds.maxZ) / 2,
              };
            }
            if (distance(eye, hitPoint) > WORK_REACH) {
              return { ok: false, blocked: blocked('out_of_reach'), reason: 'out_of_reach' };
            }
            const hit = raycastFirstHit(terrain, eye, hitPoint, { stopAtFluid: false, maxDist: WORK_REACH });
            if (!hit || !sameCell(hit.pos, targetCell)) {
              const reason = hit ? 'aim_mismatch' : 'out_of_reach';
              return { ok: false, blocked: blocked(reason), reason };
            }
            if (aim.normal && isFiniteIntPos(aim.normal) && !sameCell(hit.normal, aim.normal)) {
              return { ok: false, blocked: blocked('aim_mismatch'), reason: 'aim_mismatch' };
            }
            aimPoint = hit.point;
            pourCell =
              heldName === 'water_bucket' && canWaterlogTarget
                ? targetCell
                : offset(hit.pos, hit.normal.x, hit.normal.y, hit.normal.z);
          } else {
            const tryPourRay = (pt: any) => {
              const h = raycastFirstHit(terrain, eye, pt, { stopAtFluid: false, maxDist: WORK_REACH, extendToMaxDist: true });
              return h && sameCell(offset(h.pos, h.normal.x, h.normal.y, h.normal.z), targetCell) ? h : null;
            };
            let hit = null;
            if (rawPoint) {
              hit = tryPourRay(rawPoint);
            } else {
              const candidates = [{ x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 }];
              const baseNormals = [
                [0, 1, 0],
                [1, 0, 0],
                [-1, 0, 0],
                [0, 0, 1],
                [0, 0, -1],
                [0, -1, 0],
              ];
              const normals = isUnitNormal(aim.normal)
                ? [
                    [aim.normal.x, aim.normal.y, aim.normal.z],
                    ...baseNormals.filter(([x, y, z]) => x !== aim.normal.x || y !== aim.normal.y || z !== aim.normal.z),
                  ]
                : baseNormals;
              for (const [nx, ny, nz] of normals) {
                const support = offset(targetCell, -nx, -ny, -nz);
                const sb = terrain.at(support);
                if (!sb.loaded || !sb.shapes?.length) continue;
                const plane = (axis: any, n: any) => targetCell[axis] + (n > 0 ? 0 : n < 0 ? 1 : 0.5);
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
              const tooFar = targetCell && distance(eye, { x: targetCell.x + 0.5, y: targetCell.y + 0.5, z: targetCell.z + 0.5 }) > WORK_REACH;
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
      if (isPour && pourCell) {
        const pourDenied = authWrite([pourCell], {
          action: 'place',
          isEmpty: (b: any) => {
            const canWaterlogPour =
              heldName === 'water_bucket' && !b.isFullBlock && 'waterlogged' in (b.properties ?? {});
            return Boolean(
              b.isReplaceable || b.isAir || b.isLava || b.isWaterVolume || b.isSoftCover || canWaterlogPour
            );
          },
        });
        if (pourDenied) return pourDenied;
      }

      const beforeHeldCount = ledgerHeld?.count ?? liveHeld?.count ?? 1;
      const beforeBlock = targetCell ? terrain.at(pourCell ?? targetCell) : null;
      let match = null;
      let writeCells = [];

      if (isScoop) {
        writeCells = [targetCell];
        const expectedBucket =
          beforeBlock?.name === 'powder_snow'
            ? 'powder_snow_bucket'
            : beforeBlock?.name === 'lava' || beforeBlock?.name === 'flowing_lava'
              ? 'lava_bucket'
              : beforeBlock?.name === 'water' || beforeBlock?.name === 'flowing_water' || beforeBlock?.properties?.waterlogged
                ? 'water_bucket'
                : null;
        match = (obs: any) => {
          const worldOk = obs.changedBlocks.some(
            (b: any) =>
              sameCell(b.pos, targetCell) &&
              (isAirName(b.afterState) || (beforeBlock?.properties?.waterlogged === true && b.properties?.waterlogged === false))
          );
          const isExpectedFull = (name: any) =>
            expectedBucket ? name === expectedBucket : name === 'water_bucket' || name === 'lava_bucket';
          const slotOk =
            beforeHeldCount <= 1
              ? obs.changedSlots.some(
                  (s: any) => s.slot === activeSlot && s.before?.name === 'bucket' && isExpectedFull(s.after?.name)
                )
              : obs.changedSlots.some((s: any) => s.slot === activeSlot && s.before?.name === 'bucket' && s.countDelta === -1) &&
                obs.changedSlots.some(
                  (s: any) => s.slot !== activeSlot && s.countDelta >= 1 && isExpectedFull(s.after?.name)
                );
          if (worldOk && slotOk) return true;
          const missing = [];
          if (!worldOk) missing.push('fluid_source_block');
          if (!slotOk) missing.push('bucket_slot_receipt');
          return { matched: false, missing };
        };
      } else if (isPour) {
        const writeAt = pourCell ?? targetCell;
        writeCells = [writeAt];
        const expectedFluid = heldName === 'water_bucket' ? 'water' : heldName === 'powder_snow_bucket' ? 'powder_snow' : 'lava';
        const isLavaSource = beforeBlock?.name === 'lava' && Number(beforeBlock.properties?.level ?? 0) === 0;
        const isFlowingLava =
          beforeBlock?.name === 'flowing_lava' ||
          (beforeBlock?.name === 'lava' && Number(beforeBlock.properties?.level ?? 0) > 0);
        match = (obs: any) => {
          const slotOk = obs.changedSlots.some(
            (s: any) => s.slot === activeSlot && s.before?.name === heldName && s.after?.name === 'bucket' && s.after?.count === 1
          );
          const worldOk = obs.changedBlocks.some((b: any) => {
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
          const missing = [];
          if (!worldOk) missing.push('pour_block_receipt');
          if (!slotOk) missing.push('bucket_slot_receipt');
          return { matched: false, missing };
        };
      }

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
          },
        },
        () => dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: true }))
      );
      return txnToUseResult(txn);
    }
}
