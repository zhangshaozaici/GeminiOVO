import { ContractError, EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../../contracts/index.js';
import { handSlot } from '../../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../../inventory/capacity.js';
import { hasSturdySupport, offset } from '../../navigation/terrain.js';
import { Goals } from '../../navigation/goals.js';
import { WorldGeometry } from '../../navigation/work-geometry.js';
import { compilePlacementSpec } from '../../world/placement-spec.js';
import { isInteractiveBlock } from '../../world/driver-helpers.js';
import { sendBlockPlace } from '../../protocol/input-763.js';
import type { UnknownRecord, Vec3Like } from '../../protocol/types.js';
import {
  blocked,
  buildApproachLeash,
  dispatchSyncOrAsync,
  findOccupiedFootprintCell,
  isUnitNormal,
  matchesProps,
  needsFacingCheck,
  rawGeometryOf,
  reconcilePlacementSlot,
  sameCell,
  tryApproachUse,
  txnToUseResult,
  type ActionTxnObserved,
  type BlockUseSubContext,
  type PlacementSpecLike,
  type UseDriverLike,
  type UseHit,
  type UseOpLike,
  type UseResult,
} from './shared.js';

/**
 * 4A. Explicit block placement (`want.block` without transform tool).
 */
export async function executeExplicitBlockPlace(
  driver: UseDriverLike,
  op: UseOpLike,
  ctx: BlockUseSubContext
): Promise<UseResult> {
  const { bot, guard, signal, epoch } = op;
  const {
    state, targetPos, enableSneak, isSneaking,
  } = ctx;
  const {
    handWire, explicitPosture, posture, timeoutMs, approachTimeoutMs, aim, want,
    autoApproach, dimension, terrain, authUse, authWrite, activeSlot, heldName,
  } = state;

  const hasExplicitNormal = aim.normal !== undefined;
  if (hasExplicitNormal && !isUnitNormal(aim.normal)) {
    return blocked('aim_mismatch');
  }
  const explicitNormal = hasExplicitNormal ? aim.normal : undefined;
  const wantBlock = want.block ?? '';
  const liveTargetAtPos = terrain.at(targetPos);
  const isDoubleSlabMergeAttempt = Boolean(
    wantBlock.endsWith('_slab') &&
    want.props?.type === 'double' &&
    liveTargetAtPos?.loaded &&
    liveTargetAtPos.name === wantBlock &&
    (liveTargetAtPos.properties?.type === 'bottom' || liveTargetAtPos.properties?.type === 'top')
  );
  const placePos = (explicitNormal && !isDoubleSlabMergeAttempt)
    ? offset(targetPos, explicitNormal.x, explicitNormal.y, explicitNormal.z)
    : targetPos;
  const spec = compilePlacementSpec(terrain, { pos: placePos, block: wantBlock, props: want.props ?? {} }) as PlacementSpecLike;
  const fpCells = spec.footprint.map((f) => f.pos);
  const fpDenied = authWrite(fpCells, {
    action: 'place',
    ...(spec.inPlaceMerge && { allowOverwrite: true }),
  });
  if (fpDenied) return fpDenied;
  if (!spec.expectedItem || driver.authoritativeCount(spec.expectedItem) < 1) return blocked('missing_material');
  let resolvedActiveSlot = activeSlot;
  let resolvedHeldName = heldName;
  let prepMutated = false;
  const blockedHere = (reason: string, extra: Record<string, unknown> = {}) =>
    prepMutated ? { ...blocked(reason, extra), effects: FX.PARTIAL, dispatch: 'sent' as const, wholeCallNotSent: false } : blocked(reason, extra);
  if (resolvedHeldName !== spec.expectedItem) {
    if (typeof driver.executePrepSteps === 'function') {
      const prepRes = await driver.executePrepSteps(op, [{ op: handWire === 1 ? 'offhand' : 'equip', item: spec.expectedItem }]);
      if (prepRes?.effects === FX.UNKNOWN) {
        return { ...blocked(prepRes.reason ?? 'held_item_mismatch'), status: 'unconfirmed', effects: FX.UNKNOWN, dispatch: 'inDoubt' as const, wholeCallNotSent: false };
      }
      if (prepRes?.mutated) prepMutated = true;
      resolvedActiveSlot = handWire === 1 ? OFFHAND_SLOT : handSlot(bot);
      const ledgerAfter = resolvedActiveSlot != null ? driver.ledger?.item(resolvedActiveSlot) ?? null : null;
      const liveAfter = handWire === 1 ? bot.inventory?.slots?.[OFFHAND_SLOT] : bot.heldItem;
      resolvedHeldName = ledgerAfter?.name ?? liveAfter?.name ?? null;
    }
  }
  if (resolvedHeldName !== spec.expectedItem) return blockedHere('held_item_mismatch');
  const findOccupiedCell = () => findOccupiedFootprintCell(driver, spec.footprint);
  let preOcc = findOccupiedCell();
  if (preOcc) return blockedHere('occupied_by_entity', { pos: preOcc });

  const FRAGILE_STURDY_KINDS = new Set(['torch', 'door', 'attachable', 'floor']);
  const FRAGILE_STURDY_BLOCKS = new Set(['ladder', 'rail', 'powered_rail', 'detector_rail', 'activator_rail', 'redstone_wire', 'repeater', 'comparator']);
  const needsSturdySupport = Boolean(
    (spec.kind && FRAGILE_STURDY_KINDS.has(spec.kind)) ||
    FRAGILE_STURDY_BLOCKS.has(spec.block) ||
    spec.block?.endsWith('_pressure_plate') ||
    spec.block?.endsWith('_button')
  );
  const cannotPlaceInWater = Boolean(
    spec.kind === 'torch' ||
    spec.kind === 'crop' ||
    spec.block === 'redstone_wire' ||
    spec.block === 'repeater' ||
    spec.block === 'comparator' ||
    spec.block?.endsWith('_carpet') ||
    spec.block === 'lever' ||
    spec.block?.endsWith('_button')
  );
  if (cannotPlaceInWater && fpCells.some((c) => {
    const b = terrain.at(c);
    return b.isWater || b.isLava;
  })) {
    return blockedHere('unsupported_face', { pos: placePos });
  }

  let willSneak = posture === 'sneak' || Boolean(
    spec.requireSneakIfAdjacentChest &&
    [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
    ].some(([dx, dy, dz]) => terrain.at(offset(placePos, dx, dy, dz)).name === spec.block)
  );

  if (explicitNormal && !spec.inPlaceMerge) {
    const supportBlock = terrain.at(targetPos);
    if (!spec.allowSupport(placePos, targetPos)) {
      return blockedHere('unsupported_face', { pos: targetPos });
    }
    if (needsSturdySupport) {
      if (!hasSturdySupport(supportBlock, explicitNormal)) {
        return blockedHere('unsupported_face', { pos: targetPos });
      }
    } else if (
      supportBlock.loaded &&
      (supportBlock.isAir || supportBlock.isReplaceable || supportBlock.isSoftCover || !supportBlock.shapes?.length)
    ) {
      return blockedHere('unsupported_face', { pos: targetPos });
    }
    if (!explicitPosture && isInteractiveBlock(supportBlock?.name)) {
      willSneak = true;
    }
  }

  const effectiveAllowSupport = (target: Vec3Like, support: Vec3Like): boolean => {
    if (!spec.allowSupport(target, support)) return false;
    if (hasExplicitNormal && !spec.inPlaceMerge && !sameCell(support, targetPos)) return false;
    if (!needsSturdySupport) return true;
    const n = { x: target.x - support.x, y: target.y - support.y, z: target.z - support.z };
    return hasSturdySupport(terrain.at(support), n);
  };
  const explicitAcceptHit = (explicitNormal && !spec.inPlaceMerge)
    ? (cand: UseHit) => sameCell(cand.support, targetPos) && sameCell(cand.normal, explicitNormal)
    : undefined;
  const hitOpts: UnknownRecord = {
    placementSpec: spec,
    clickHeight: spec.clickHeight,
    yawHint: spec.yawHint,
    pitchHint: spec.pitchHint,
    allowReplaceable: true,
    ...(spec.inPlaceMerge && { allowOverwrite: true }),
    ...(explicitNormal && { normal: explicitNormal }),
    ...(aim.cursor && { delta: aim.cursor }),
    ...(explicitAcceptHit && { acceptHit: explicitAcceptHit }),
  };

  if (!hasExplicitNormal) {
    let hasAnySupport = false;
    for (const _ of rawGeometryOf(driver).surfaces('place', placePos, { ...hitOpts, allowSupport: effectiveAllowSupport })) {
      hasAnySupport = true;
      break;
    }
    if (!hasAnySupport) {
      return blocked('unsupported_face', { pos: placePos });
    }
  }

  const tryPlaceHit = (sneakFlag: boolean, jumpFlag: boolean): UseHit | null => {
    const fromDriver = driver.placeHit?.(placePos, bot, effectiveAllowSupport, sneakFlag, undefined, {
      ...hitOpts,
      jump: jumpFlag,
    }) ?? null;
    if (fromDriver || !jumpFlag) return fromDriver;
    const pose = bot?.entity?.position
      ? WorldGeometry.pose(bot.entity, { sneak: sneakFlag })
      : driver.workPose();
    return rawGeometryOf(driver).ready('place', pose, placePos, {
      ...hitOpts,
      allowSupport: effectiveAllowSupport,
      sneak: sneakFlag,
      jump: true,
    });
  };

  let hit = tryPlaceHit(willSneak, false);
  let approachReason: string | undefined;
  if (!hit && autoApproach) {
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    const approachRes = await tryApproachUse(
      driver,
      op,
      Goals.reachFace([placePos], 'place', terrain, {
        allowSupport: effectiveAllowSupport,
        ...hitOpts,
        sneak: willSneak,
        jump: true,
        leash: buildApproachLeash(bot, placePos),
      }),
      approachTimeoutMs,
      {
        targetPos: hasExplicitNormal && !spec.inPlaceMerge ? targetPos : placePos,
        normal: explicitNormal && !spec.inPlaceMerge ? explicitNormal : null,
      }
    );
    approachReason = approachRes.reason;
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    hit = tryPlaceHit(willSneak, false);
  }
  if (!hit) {
    hit = tryPlaceHit(willSneak, true);
  }
  if (hit && !explicitPosture && !willSneak && !spec.inPlaceMerge && hit.support && isInteractiveBlock(terrain.at(hit.support)?.name)) {
    willSneak = true;
    const prevHit = hit;
    const lockSameFace = (c: UseHit) => sameCell(c.support, prevHit.support) && sameCell(c.normal, prevHit.normal);
    let resampled =
      driver.placeHit?.(placePos, bot, effectiveAllowSupport, true, undefined, {
        ...hitOpts,
        jump: Boolean(prevHit.jumping),
        acceptHit: lockSameFace,
      }) ?? tryPlaceHit(true, Boolean(prevHit.jumping));
    if (!resampled && autoApproach) {
      if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
      const sneakApproach = await tryApproachUse(
        driver,
        op,
        Goals.reachFace([placePos], 'place', terrain, {
          allowSupport: effectiveAllowSupport,
          ...hitOpts,
          sneak: true,
          jump: true,
          leash: buildApproachLeash(bot, placePos),
        }),
        approachTimeoutMs,
        {
          targetPos: hasExplicitNormal && !spec.inPlaceMerge ? targetPos : placePos,
          normal: explicitNormal && !spec.inPlaceMerge ? explicitNormal : null,
        }
      );
      if (sneakApproach.reason) approachReason = sneakApproach.reason;
      if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
      resampled = tryPlaceHit(true, false) ?? tryPlaceHit(true, true);
    }
    hit = resampled;
  }
  if (!hit) {
    const reason = approachReason === 'no_path' || approachReason === 'move_timeout' ? approachReason : 'out_of_reach';
    return blockedHere(reason);
  }
  preOcc = findOccupiedCell();
  if (preOcc) return blocked('occupied_by_entity', { pos: preOcc });
  if (hit.support && !sameCell(hit.support, targetPos) && !fpCells.some((c) => sameCell(c, hit.support))) {
    const supportDenied = authUse([hit.support]);
    if (supportDenied) return supportDenied;
  }

  if (willSneak) enableSneak();

  const orientationIndependent = !needsFacingCheck(driver.data, wantBlock, spec);
  const isDirectionalOrMultiCell = spec.footprint.length > 1 || !orientationIndependent;
  const lockedHit = hit;
  let activeHit = hit;
  const txn = await driver.actionTxn.run(
    {
      epoch,
      dimension,
      signal,
      softYieldSignal: op.softYieldSignal ?? null,
      mutationRecord: op.mutationRecord,
      guard,
      writeCells: fpCells,
      watchSlots: resolvedActiveSlot != null ? [resolvedActiveSlot] : [],
      timeoutMs,
      beforeSend: async () => {
        await driver.aimOnWire(activeHit.point, op, activeHit);
        const acceptHit = (hasExplicitNormal && !spec.inPlaceMerge)
          ? explicitAcceptHit
          : !isDirectionalOrMultiCell
            ? undefined
            : (cand: UseHit) => sameCell(cand.support, lockedHit.support) && sameCell(cand.normal, lockedHit.normal);
        const useJump = Boolean(activeHit.jumping);
        const sneakingNow = isSneaking();
        const verifyOpts: UnknownRecord = {
          ...hitOpts,
          jump: useJump,
          ...(acceptHit && { acceptHit }),
        };
        const runVerify = (opts: UnknownRecord, allowSup: (target: Vec3Like, support: Vec3Like) => boolean) =>
          useJump
            ? (driver.placeHit?.(placePos, bot, allowSup, sneakingNow, undefined, opts) ??
                rawGeometryOf(driver).ready(
                  'place',
                  bot?.entity?.position ? WorldGeometry.pose(bot.entity, { sneak: sneakingNow }) : driver.workPose(),
                  placePos,
                  { ...opts, allowSupport: allowSup, sneak: sneakingNow }
                ))
            : (driver.placeHit?.(placePos, bot, allowSup, sneakingNow, undefined, opts) ?? null);
        let verifyHit = runVerify(verifyOpts, effectiveAllowSupport);
        if (!verifyHit && !isDirectionalOrMultiCell && !spec.inPlaceMerge) {
          const relaxedAllowSupport = (target: Vec3Like, support: Vec3Like): boolean => {
            if (!spec.allowSupport(target, support)) return false;
            if (!needsSturdySupport) return true;
            const n = { x: target.x - support.x, y: target.y - support.y, z: target.z - support.z };
            return hasSturdySupport(terrain.at(support), n);
          };
          const relaxedOpts: UnknownRecord = {
            ...hitOpts,
            jump: useJump,
            normal: undefined,
            delta: undefined,
            acceptHit: undefined,
          };
          verifyHit = runVerify(relaxedOpts, relaxedAllowSupport);
        }
        if (!verifyHit) throw new ContractError(E.OUT_OF_REACH, 'Placement face moved out of reach.');
        activeHit = verifyHit;
        if (activeHit.jumping && typeof driver.prepareJumpPlacement === 'function') {
          const jumpRes = await driver.prepareJumpPlacement(op, activeHit, {
            placePos,
            targetPos,
            hitOpts: verifyOpts,
            allowSupport: effectiveAllowSupport,
            sneaking: sneakingNow,
          });
          const isValidWitness = (cand: UseHit | null | undefined): cand is UseHit => Boolean(
            cand &&
            cand.support &&
            cand.normal &&
            effectiveAllowSupport(placePos, cand.support) &&
            (acceptHit ? acceptHit(cand) : true)
          );
          if (jumpRes === undefined) {
            if (!isValidWitness(activeHit)) {
              throw new ContractError(
                E.OUT_OF_REACH,
                'Airborne placement face could not satisfy requested support/normal.'
              );
            }
          } else {
            const cand =
              jumpRes && typeof jumpRes === 'object' && Object.hasOwn(jumpRes, 'hit') && !jumpRes.support
                ? (jumpRes as { hit?: UseHit }).hit
                : (jumpRes as UseHit);
            if (!isValidWitness(cand)) {
              throw new ContractError(
                E.OUT_OF_REACH,
                'Airborne placement face could not satisfy requested support/normal.'
              );
            }
            activeHit = cand;
          }
        }
        const postOcc = findOccupiedCell();
        if (postOcc) {
          throw new ContractError(E.BODY_BUSY, 'An entity occupies the placement footprint.', {
            details: { dispatch: 'notSent', reason: 'occupied_by_entity', pos: postOcc },
          });
        }
        const postWriteDenied = authWrite(fpCells, {
          action: 'place',
          allowOverwrite: Boolean(spec.inPlaceMerge),
          skipCache: true,
        });
        if (postWriteDenied) {
          throw new ContractError(E.POLICY_DENIED, postWriteDenied.message ?? 'Placement denied before dispatch.', {
            details: { dispatch: 'notSent', blockedResult: postWriteDenied },
          });
        }
        if (activeHit.support && !sameCell(activeHit.support, targetPos) && !fpCells.some((c) => sameCell(c, activeHit.support))) {
          const postSupportDenied = authUse([activeHit.support], { skipCache: true });
          if (postSupportDenied) {
            throw new ContractError(E.POLICY_DENIED, postSupportDenied.message ?? 'Support block denied before dispatch.', {
              details: { dispatch: 'notSent', blockedResult: postSupportDenied },
            });
          }
        }
      },
      match: (obs: ActionTxnObserved) => {
        const allBlocks = spec.footprint.every((fp) => {
          const allowedIds = fp.allowedStateIds;
          const allowedList = Array.isArray(allowedIds)
            ? allowedIds
            : allowedIds instanceof Set
              ? [...allowedIds]
              : null;
          return obs.changedBlocks.some(
            (b) =>
              sameCell(b.pos, fp.pos) &&
              typeof b.afterState === 'string' &&
              fp.expectedStates.includes(b.afterState) &&
              (!allowedList?.length || (typeof b.afterStateId === 'number' && allowedList.includes(b.afterStateId))) &&
              matchesProps(fp.expectedProps, b.properties)
          );
        });
        if (allBlocks) return true;
        return { matched: false, missing: ['placement_block_receipt'] };
      },
    },
    () =>
      dispatchSyncOrAsync(op, () =>
        sendBlockPlace(bot, { pos: activeHit.support, normal: activeHit.normal, cursor: activeHit.delta, hand: handWire })
      )
  );
  await reconcilePlacementSlot(driver, op, txn, { activeSlot: resolvedActiveSlot, heldName: resolvedHeldName });
  return txnToUseResult(txn, { pos: placePos, block: wantBlock });
}
