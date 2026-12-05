import { ContractError, ERROR_CODES as E } from '../../../contracts/index.js';
import { hasSturdySupport, offset } from '../../navigation/terrain.js';
import { Goals } from '../../navigation/goals.js';
import { WorldGeometry } from '../../navigation/work-geometry.js';
import { compilePlacementSpec } from '../../world/placement-spec.js';
import { isInteractiveBlock } from '../../world/driver-helpers.js';
import { sendBlockPlace } from '../../protocol/input-763.js';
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
} from './shared.js';

/**
 * 4A. Explicit block placement (`want.block` without transform tool).
 */
export async function executeExplicitBlockPlace(driver: any, op: any, ctx: any) {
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
  const liveTargetAtPos = terrain.at(targetPos);
  const isDoubleSlabMergeAttempt = Boolean(
    want.block.endsWith('_slab') &&
    want.props?.type === 'double' &&
    liveTargetAtPos?.loaded &&
    liveTargetAtPos.name === want.block &&
    (liveTargetAtPos.properties?.type === 'bottom' || liveTargetAtPos.properties?.type === 'top')
  );
  const placePos = (hasExplicitNormal && !isDoubleSlabMergeAttempt)
    ? offset(targetPos, aim.normal.x, aim.normal.y, aim.normal.z)
    : targetPos;
  const spec = compilePlacementSpec(terrain, { pos: placePos, block: want.block, props: want.props ?? {} });
  const fpCells = spec.footprint.map((f: any) => f.pos);
  const fpDenied = authWrite(fpCells, {
    action: 'place',
    ...(spec.inPlaceMerge && { allowOverwrite: true }),
  });
  if (fpDenied) return fpDenied;
  if (driver.authoritativeCount(spec.expectedItem) < 1) return blocked('missing_material');
  if (heldName !== spec.expectedItem) return blocked('held_item_mismatch');
  const findOccupiedCell = () => findOccupiedFootprintCell(driver, spec.footprint);
  let preOcc = findOccupiedCell();
  if (preOcc) return blocked('occupied_by_entity', { pos: preOcc });

  const FRAGILE_STURDY_KINDS = new Set(['torch', 'door', 'attachable', 'floor']);
  const FRAGILE_STURDY_BLOCKS = new Set(['ladder', 'rail', 'powered_rail', 'detector_rail', 'activator_rail', 'redstone_wire', 'repeater', 'comparator']);
  const needsSturdySupport = FRAGILE_STURDY_KINDS.has(spec.kind) || FRAGILE_STURDY_BLOCKS.has(spec.block) ||
    spec.block?.endsWith('_pressure_plate') || spec.block?.endsWith('_button');
  const cannotPlaceInWater = spec.kind === 'torch' || spec.kind === 'crop' || spec.block === 'redstone_wire' ||
    spec.block === 'repeater' || spec.block === 'comparator' || spec.block?.endsWith('_carpet') ||
    spec.block === 'lever' || spec.block?.endsWith('_button');
  if (cannotPlaceInWater && fpCells.some((c: any) => {
    const b = terrain.at(c);
    return b.isWater || b.isLava;
  })) {
    return blocked('unsupported_face', { pos: placePos });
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

  if (hasExplicitNormal && !spec.inPlaceMerge) {
    const supportBlock = terrain.at(targetPos);
    if (!spec.allowSupport(placePos, targetPos)) {
      return blocked('unsupported_face', { pos: targetPos });
    }
    if (needsSturdySupport) {
      if (!hasSturdySupport(supportBlock, aim.normal)) {
        return blocked('unsupported_face', { pos: targetPos });
      }
    } else if (
      supportBlock.loaded &&
      (supportBlock.isAir || supportBlock.isReplaceable || supportBlock.isSoftCover || !supportBlock.shapes?.length)
    ) {
      return blocked('unsupported_face', { pos: targetPos });
    }
    if (!explicitPosture && isInteractiveBlock(supportBlock?.name)) {
      willSneak = true;
    }
  }

  const effectiveAllowSupport = (target: any, support: any) => {
    if (!spec.allowSupport(target, support)) return false;
    if (hasExplicitNormal && !spec.inPlaceMerge && !sameCell(support, targetPos)) return false;
    if (!needsSturdySupport) return true;
    const n = { x: target.x - support.x, y: target.y - support.y, z: target.z - support.z };
    return hasSturdySupport(terrain.at(support), n);
  };
  const explicitAcceptHit = (hasExplicitNormal && !spec.inPlaceMerge)
    ? (cand: any) => sameCell(cand.support, targetPos) && sameCell(cand.normal, aim.normal)
    : undefined;
  const hitOpts = {
    placementSpec: spec,
    clickHeight: spec.clickHeight,
    yawHint: spec.yawHint,
    pitchHint: spec.pitchHint,
    allowReplaceable: true,
    ...(spec.inPlaceMerge && { allowOverwrite: true }),
    ...(hasExplicitNormal && aim.normal && { normal: aim.normal }),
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

  const tryPlaceHit = (sneakFlag: any, jumpFlag: any) => {
    const fromDriver = driver.placeHit(placePos, bot, effectiveAllowSupport, sneakFlag, undefined, {
      ...hitOpts,
      jump: jumpFlag,
    });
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
  if (!hit && autoApproach) {
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    await tryApproachUse(
      driver,
      op,
      Goals.reachFace([placePos], 'place', terrain, {
        allowSupport: effectiveAllowSupport,
        ...hitOpts,
        sneak: willSneak,
        jump: false,
        leash: buildApproachLeash(bot, placePos),
      }),
      approachTimeoutMs,
      {
        targetPos: hasExplicitNormal && !spec.inPlaceMerge ? targetPos : placePos,
        normal: hasExplicitNormal && !spec.inPlaceMerge ? aim.normal : null,
      }
    );
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    hit = tryPlaceHit(willSneak, false);
  }
  if (!hit) {
    hit = tryPlaceHit(willSneak, true);
  }
  if (hit && !explicitPosture && !willSneak && !spec.inPlaceMerge && isInteractiveBlock(terrain.at(hit.support)?.name)) {
    willSneak = true;
    const lockSameFace = (c: any) => sameCell(c.support, hit.support) && sameCell(c.normal, hit.normal);
    let resampled =
      driver.placeHit(placePos, bot, effectiveAllowSupport, true, undefined, {
        ...hitOpts,
        jump: Boolean(hit.jumping),
        acceptHit: lockSameFace,
      }) ?? tryPlaceHit(true, Boolean(hit.jumping));
    if (!resampled && autoApproach) {
      if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
      await tryApproachUse(
        driver,
        op,
        Goals.reachFace([placePos], 'place', terrain, {
          allowSupport: effectiveAllowSupport,
          ...hitOpts,
          sneak: true,
          jump: false,
          leash: buildApproachLeash(bot, placePos),
        }),
        approachTimeoutMs,
        {
          targetPos: hasExplicitNormal && !spec.inPlaceMerge ? targetPos : placePos,
          normal: hasExplicitNormal && !spec.inPlaceMerge ? aim.normal : null,
        }
      );
      if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
      resampled = tryPlaceHit(true, false) ?? tryPlaceHit(true, true);
    }
    hit = resampled;
  }
  if (!hit) return blocked('out_of_reach');
  preOcc = findOccupiedCell();
  if (preOcc) return blocked('occupied_by_entity', { pos: preOcc });
  if (hit.support && !sameCell(hit.support, targetPos) && !fpCells.some((c: any) => sameCell(c, hit.support))) {
    const supportDenied = authUse([hit.support]);
    if (supportDenied) return supportDenied;
  }

  if (willSneak) enableSneak();

  const orientationIndependent = !needsFacingCheck(driver.data, want.block, spec);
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
      watchSlots: activeSlot != null ? [activeSlot] : [],
      timeoutMs,
      beforeSend: async () => {
        await driver.aimOnWire(activeHit.point, op, activeHit);
        const acceptHit = (hasExplicitNormal && !spec.inPlaceMerge)
          ? explicitAcceptHit
          : orientationIndependent
            ? undefined
            : (cand: any) => sameCell(cand.support, hit.support) && sameCell(cand.normal, hit.normal);
        const useJump = Boolean(activeHit.jumping);
        const sneakingNow = isSneaking();
        const verifyOpts = {
          ...hitOpts,
          jump: useJump,
          ...(acceptHit && { acceptHit }),
        };
        const verifyHit = useJump
          ? (driver.placeHit(placePos, bot, effectiveAllowSupport, sneakingNow, undefined, verifyOpts) ??
              rawGeometryOf(driver).ready(
                'place',
                bot?.entity?.position ? WorldGeometry.pose(bot.entity, { sneak: sneakingNow }) : driver.workPose(),
                placePos,
                { ...verifyOpts, allowSupport: effectiveAllowSupport, sneak: sneakingNow }
              ))
          : driver.placeHit(placePos, bot, effectiveAllowSupport, sneakingNow, undefined, verifyOpts);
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
          const isValidWitness = (cand: any) => Boolean(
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
                ? jumpRes.hit
                : jumpRes;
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
      },
      match: (obs: any) => {
        const allBlocks = spec.footprint.every((fp: any) =>
          obs.changedBlocks.some(
            (b: any) =>
              sameCell(b.pos, fp.pos) &&
              fp.expectedStates.includes(b.afterState) &&
              (!fp.allowedStateIds?.length || fp.allowedStateIds.includes(b.afterStateId)) &&
              matchesProps(fp.expectedProps, b.properties)
          )
        );
        if (allBlocks) return true;
        return { matched: false, missing: ['placement_block_receipt'] };
      },
    },
    () =>
      dispatchSyncOrAsync(op, () =>
        sendBlockPlace(bot, { pos: activeHit.support, normal: activeHit.normal, cursor: activeHit.delta, hand: handWire })
      )
  );
  await reconcilePlacementSlot(driver, op, txn, { activeSlot, heldName });
  return txnToUseResult(txn, { pos: placePos, block: want.block });
}
