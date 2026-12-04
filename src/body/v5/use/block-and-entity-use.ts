import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../../contracts/index.js';
import { isHostileEntity, isPlayerEntity } from '../../../policy/index.js';
import { blockProperties, cell, distance, hasSturdySupport, key, offset } from '../../navigation/terrain.js';

const BED_FACING_OFFSETS: Record<string, { x: number; z: number }> = {
  north: { x: 0, z: -1 },
  south: { x: 0, z: 1 },
  west: { x: -1, z: 0 },
  east: { x: 1, z: 0 },
};

/**
 * Resolve the true MC 1.20.1 bed head voxel (`part === 'head'`) from either half of a bed.
 */
export function resolveBedHeadPos(terrain: any, pos: any) {
  const b = terrain?.at?.(pos);
  if (!b?.name?.endsWith('_bed')) return pos;
  const props = b.properties ?? {};
  if (props.part === 'foot' && typeof props.facing === 'string' && Object.hasOwn(BED_FACING_OFFSETS, props.facing)) {
    const dir = BED_FACING_OFFSETS[props.facing];
    const head = offset(pos, dir.x, 0, dir.z);
    const hb = terrain?.at?.(head);
    if (hb?.name === b.name && hb?.properties?.part !== 'foot') {
      return head;
    }
  }
  return pos;
}

function resolveBedCells(terrain: any, pos: any) {
  const b = terrain?.at?.(pos);
  if (!b?.name?.endsWith('_bed')) return [pos];
  const props = b.properties ?? {};
  if (typeof props.facing === 'string' && Object.hasOwn(BED_FACING_OFFSETS, props.facing)) {
    const dir = BED_FACING_OFFSETS[props.facing];
    const other =
      props.part === 'foot'
        ? offset(pos, dir.x, 0, dir.z)
        : props.part === 'head'
          ? offset(pos, -dir.x, 0, -dir.z)
          : null;
    if (other) {
      const ob = terrain?.at?.(other);
      if (!ob || ob.loaded === false || ob.name === b.name) {
        return dedupeCells([pos, other]);
      }
    }
  }
  return [pos];
}

function isWithinBedHeadBox(botPos: any, headPos: any) {
  if (!botPos || !headPos) return false;
  return (
    Math.abs(botPos.x - (headPos.x + 0.5)) <= 2.0 &&
    Math.abs(botPos.z - (headPos.z + 0.5)) <= 2.0 &&
    Math.abs(botPos.y - headPos.y) <= 1.0
  );
}
import { Goals } from '../../navigation/goals.js';
import { doorUseCells } from '../../navigation/executor.js';
import { WorldGeometry } from '../../navigation/work-geometry.js';
import { occupiedByEntity } from '../../placement-verifier.js';
import {
  compilePlacementSpec,
  isPlaceableBlockItem,
  isTransformToolItem,
  resolveItemToPlacementBlocks,
  resolveToolTransformSpec,
} from '../../world/placement-spec.js';
import { check as checkSignal, error, isInteractiveBlock, isWindowBlock, wholeNotSent } from '../../world/driver-helpers.js';
import { computeLookAngles, sendBlockPlace, sendUseEntity } from '../../protocol/input-763.js';
import {
  NON_MOUNT_WINDOW_ENTITIES,
  MOUNTABLE_WINDOW_ENTITIES,
  WORK_REACH,
  blocked,
  buildApproachLeash,
  dedupeCells,
  detectNetherPortalInterior,
  dispatchSyncOrAsync,
  doubleChestPartnerPos,
  eyePosOf,
  findOccupiedFootprintCell,
  hasUnbreaking,
  isAirName,
  isFiniteIntPos,
  isInteractableEntity,
  isPointInVoxel,
  isToggleableInteractiveBlock,
  isUnitNormal,
  normalizeUseResult,
  matchesProps,
  needsFacingCheck,
  rawGeometryOf,
  rawTerrainOf,
  reconcilePlacementSlot,
  resolveBlockHit,
  resolvePlaceableFootprint,
  sameCell,
  shapeUnionBounds,
  tryApproachUse,
  txnToUseResult,
  yawToHorizontalFacing,
} from './shared.js';
import {
  blockWindowFamily,
  entityWindowFamily,
  inspectChestWindowCapacity,
  runWindowOpenTxn,
  windowMatchesBlock,
} from './window-open.js';

export async function executeEntityUse(driver: any, op: any, state: any) {
  const { bot, guard, signal, epoch } = op;
  const {
    via, handWire, posture, timeoutMs, approachTimeoutMs, aim, want,
    autoApproach, dimension, terrain, authUse, activeSlot, heldName,
  } = state;
    if (via === 'entity') {
      if (!Number.isSafeInteger(aim.entityId)) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Entity use requires integer aim.entityId.', undefined));
      }
      let entity = bot.entities?.[aim.entityId];
      if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
      if (isPlayerEntity(entity)) return blocked('player_protected');
      if (!isInteractableEntity(entity, driver.data?.entitiesByName, heldName)) {
        return blocked('non_interactable_entity');
      }
      const denied = authUse([cell(entity.position)]);
      if (denied) return denied;
      let g = rawGeometryOf(driver).entityDistance(driver.workPose(), entity);
      if ((!g.visible || g.distance > 3.0) && autoApproach) {
        if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
        await tryApproachUse(
          driver,
          op,
          Goals.entityBand(
            () => {
              const live = bot.entities?.[aim.entityId];
              return live && live.isValid !== false ? live : null;
            },
            terrain,
            { min: 0, max: 2.5, visible: true }
          ),
          approachTimeoutMs
        );
        if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
        entity = bot.entities?.[aim.entityId];
        if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
        if (isPlayerEntity(entity)) return blocked('player_protected');
        const reDenied = authUse([cell(entity.position)]);
        if (reDenied) return reDenied;
        g = rawGeometryOf(driver).entityDistance(driver.workPose(), entity);
      }
      if (!g.visible || g.distance > 3.0) return blocked('out_of_reach');

      const isEntityWindowOpen = Boolean(
        want.window &&
          (NON_MOUNT_WINDOW_ENTITIES.has(entity?.name) ||
            (posture === 'sneak' && MOUNTABLE_WINDOW_ENTITIES.has(entity?.name)))
      );
      if (isEntityWindowOpen && bot?.currentWindow) return blocked('window_busy');

      let sneaking = false;
      try {
        if (posture === 'sneak') {
          dispatchSyncOrAsync(op, () => bot.setControlState?.('sneak', true));
          sneaking = true;
        }
        return await runWindowOpenTxn(driver, op, {
          isWindowOpen: isEntityWindowOpen,
          targetFamily: entityWindowFamily(entity?.name),
          isSameTarget: (prior: any) => prior.entityId != null && prior.entityId === entity.id,
          abandonedMeta: { entityId: entity.id },
          timeoutMs,
          txnOpts: {
            epoch,
            dimension,
            signal,
            guard,
            writeCells: [],
            watchSlots: activeSlot != null ? [activeSlot] : [],
            match: want.window ? (obs: any) => Boolean(obs.windowOpened) : null,
            timeoutMs,
            beforeSend: async () => {
              const targetPoint = {
                x: entity.position.x,
                y: entity.position.y + (entity.height ?? 1) * 0.5,
                z: entity.position.z,
              };
              await driver.aimOnWire(targetPoint, op);
              if (isEntityWindowOpen && bot?.currentWindow) {
                throw new ContractError(E.BODY_BUSY, 'A window is already open.', {
                  details: { dispatch: 'notSent', blockedResult: blocked('window_busy') },
                });
              }
              const live = bot.entities?.[aim.entityId];
              if (!live || live !== entity || live.isValid === false || !live.position) {
                throw new ContractError(E.OUT_OF_REACH, 'Target entity changed.');
              }
              if (isPlayerEntity(live)) {
                throw new ContractError(E.POLICY_DENIED, 'Players are protected from entity use.', {
                  details: { dispatch: 'notSent', blockedResult: blocked('player_protected') },
                });
              }
              if (!isInteractableEntity(live, driver.data?.entitiesByName, heldName)) {
                throw new ContractError(E.POLICY_DENIED, 'Entity is not interactable.', {
                  details: { dispatch: 'notSent', blockedResult: blocked('non_interactable_entity') },
                });
              }
              const liveDenied = authUse([cell(live.position)]);
              if (liveDenied) {
                const code = liveDenied.reason === 'protected_region' ? E.PROTECTED_REGION : E.POLICY_DENIED;
                throw new ContractError(code, liveDenied.message ?? 'Target entity entered restricted region.', {
                  details: { dispatch: 'notSent', blockedResult: liveDenied },
                });
              }
              const checkDist = rawGeometryOf(driver).entityDistance(driver.workPose(), live);
              if (!checkDist.visible || checkDist.distance > 3.0) {
                throw new ContractError(E.OUT_OF_REACH, 'Target entity moved out of reach.');
              }
            },
          },
          sendFn: () =>
            dispatchSyncOrAsync(op, () =>
              sendUseEntity(bot, entity, { hand: handWire, sneaking, localPoint: aim.localPoint ?? null })
            ),
        });
      } catch (err: any) {
        if (err?.details?.dispatch === 'notSent' && err.details?.blockedResult) return err.details.blockedResult;
        if (err?.details?.dispatch === 'notSent' && err.code === E.OUT_OF_REACH) return blocked('out_of_reach');
        throw err;
      } finally {
        if (sneaking) bot.setControlState?.('sneak', false);
      }
    }
}

export async function executeBlockUse(driver: any, op: any, state: any) {
  const { bot, guard, signal, epoch } = op;
  const {
    args, handWire, explicitPosture, posture, timeoutMs, approachTimeoutMs, aim, want,
    autoApproach, dimension, terrain, authUse, authWrite,
    activeSlot, ledgerHeld, liveHeld, heldName,
  } = state;
    // 4. Block right-click (`via === 'block'`)
    if (!isFiniteIntPos(aim.pos)) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Block use requires integer aim.pos.', undefined));
    }
    const targetPos = { x: aim.pos.x, y: aim.pos.y, z: aim.pos.z };
    const topBlock = terrain.at(targetPos);
    const isWindowOpenAttempt = Boolean(want.window && posture !== 'sneak' && isWindowBlock(topBlock?.name));
    const topBuffer = isWindowOpenAttempt ? 0 : 1;
    const partnerPos = posture !== 'sneak' && !(want.block && !explicitPosture)
      ? doubleChestPartnerPos(driver, targetPos, topBlock)
      : null;
    const topCells = partnerPos ? [targetPos, partnerPos] : [targetPos];
    const topDenied = authUse(topCells, { bufferRadius: topBuffer });
    if (topDenied) return topDenied;

    let sneaking = false;
    try {
      const isTransformToolHeld = isTransformToolItem(heldName);
      const isToolTransformWithWantBlock = Boolean(
        want.block &&
        isTransformToolHeld &&
        !isWindowOpenAttempt
      );
      let effectiveWant: Record<string, any> = want;
      const isSameBlockToggle = Boolean(
        want.block &&
        !want.window &&
        posture !== 'sneak' &&
        !isToolTransformWithWantBlock &&
        topBlock?.loaded &&
        topBlock.name === want.block &&
        want.props &&
        isToggleableInteractiveBlock(topBlock.name)
      );
      if (isSameBlockToggle) {
        effectiveWant = {
          ...want,
          targetProps: { ...(want.targetProps ?? {}), ...want.props },
        };
        delete effectiveWant.block;
        delete effectiveWant.props;
      }
      if (isToolTransformWithWantBlock && topBlock?.loaded) {
        if (aim.normal !== undefined && !isUnitNormal(aim.normal)) {
          return blocked('aim_mismatch');
        }
        const previewTransform = !isInteractiveBlock(topBlock.name)
          ? resolveToolTransformSpec(heldName, topBlock.name, effectiveWant.block)
          : null;
        if (!previewTransform) {
          return blocked('unsupported_face', { pos: targetPos });
        }
        if (previewTransform.requiresEmptyAbove) {
          const aboveTop = terrain.at(offset(targetPos, 0, 1, 0));
          if (aboveTop?.loaded && !aboveTop.isAir && !aboveTop.isReplaceable) {
            return blocked('unsupported_face', { pos: targetPos });
          }
        }
      }

      // 4A. Explicit block placement (`want.block`)
      if (effectiveWant.block && !isToolTransformWithWantBlock) {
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

        const needsSturdySupport = spec.kind === 'torch';
        if ((needsSturdySupport || spec.kind === 'crop') && fpCells.some((c: any) => {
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
        // If grounded placement (+ approach) failed, try jump: true fallback.
        if (!hit) {
          hit = tryPlaceHit(willSneak, true);
        }
        // Upgrade to sneak if auto-selected support face is an interactive block (do NOT sneak before walking!).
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

        // Toggle physical sneak ONLY after approach finishes, right before aimOnWire + send.
        if (willSneak && !sneaking) {
          dispatchSyncOrAsync(op, () => bot.setControlState?.('sneak', true));
          sneaking = true;
        }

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
              const verifyOpts = {
                ...hitOpts,
                jump: useJump,
                ...(acceptHit && { acceptHit }),
              };
              const verifyHit = useJump
                ? (driver.placeHit(placePos, bot, effectiveAllowSupport, sneaking, undefined, verifyOpts) ??
                    rawGeometryOf(driver).ready(
                      'place',
                      bot?.entity?.position ? WorldGeometry.pose(bot.entity, { sneak: sneaking }) : driver.workPose(),
                      placePos,
                      { ...verifyOpts, allowSupport: effectiveAllowSupport, sneak: sneaking }
                    ))
                : driver.placeHit(placePos, bot, effectiveAllowSupport, sneaking, undefined, verifyOpts);
              if (!verifyHit) throw new ContractError(E.OUT_OF_REACH, 'Placement face moved out of reach.');
              activeHit = verifyHit;
              if (activeHit.jumping && typeof driver.prepareJumpPlacement === 'function') {
                const jumpRes = await driver.prepareJumpPlacement(op, activeHit, {
                  placePos,
                  targetPos,
                  hitOpts: verifyOpts,
                  allowSupport: effectiveAllowSupport,
                  sneaking,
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

      // 4B. Ignition & Nether Portal (`flint_and_steel` / `fire_charge`)
      if (heldName === 'flint_and_steel' || heldName === 'fire_charge') {
        const willSneak = posture === 'sneak';
        let hit = resolveBlockHit(driver, bot, targetPos, aim, { sneak: willSneak });
        if (!hit && autoApproach) {
          if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
          await tryApproachUse(
            driver,
            op,
            Goals.reachFace([targetPos], 'use', terrain, {
              ...(aim.normal && { normal: aim.normal }),
              ...(aim.cursor && { delta: aim.cursor }),
              sneak: willSneak,
              leash: buildApproachLeash(bot, targetPos),
            }),
            approachTimeoutMs,
            { targetPos, normal: aim.normal ?? null }
          );
          if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
          hit = resolveBlockHit(driver, bot, targetPos, aim, { sneak: willSneak });
        }
        if (!hit) return blocked('out_of_reach');
        const clicked = terrain.at(targetPos);
        const isClickedIgnitionBlock = Boolean(
          clicked.name === 'campfire' ||
            clicked.name === 'soul_campfire' ||
            clicked.name === 'candle' ||
            clicked.name?.endsWith('_candle') ||
            clicked.name === 'candle_cake' ||
            clicked.name?.endsWith('_candle_cake')
        );
        const ignitePos = isClickedIgnitionBlock
          ? targetPos
          : offset(targetPos, hit.normal.x, hit.normal.y, hit.normal.z);

        const maxFence = driver.verifier?.maxFencedCells ?? 128;
        const explicitPortal = Array.isArray(want.portalFrame) ? dedupeCells(want.portalFrame) : [];
        if (explicitPortal.length > maxFence) {
          return blocked('portal_too_large');
        }
        const realPortalCells = detectNetherPortalInterior(terrain, ignitePos) ?? [];
        const portalCells = realPortalCells.length
          ? dedupeCells([...realPortalCells, ...explicitPortal])
          : explicitPortal;
        const writeCells = dedupeCells([ignitePos, ...portalCells]);
        const watchCells = writeCells.some((c) => sameCell(c, targetPos)) ? [] : [targetPos];
        if (portalCells.length > maxFence || writeCells.length > maxFence) {
          return blocked('portal_too_large');
        }
        const ignitionDenied = authUse(dedupeCells([targetPos, ...writeCells]));
        if (ignitionDenied) return ignitionDenied;
        const placeDenied = authWrite(writeCells, {
          action: 'place',
          allowOverwrite: true,
        });
        if (placeDenied) return placeDenied;

        if (willSneak && !sneaking) {
          dispatchSyncOrAsync(op, () => bot.setControlState?.('sneak', true));
          sneaking = true;
        }

        const beforeHeld = ledgerHeld ?? liveHeld;
        const unbreaking = heldName === 'flint_and_steel' && hasUnbreaking(beforeHeld);
        const expectPortal = Boolean(portalCells.length);
        let activeHit = hit;
        const txn = await driver.actionTxn.run(
          {
            epoch,
            dimension,
            signal,
            softYieldSignal: op.softYieldSignal ?? null,
            mutationRecord: op.mutationRecord,
            guard,
            writeCells,
            watchCells,
            watchSlots: activeSlot != null ? [activeSlot] : [],
            timeoutMs,
            beforeSend: async () => {
              await driver.aimOnWire(activeHit.point, op);
              const recheck = resolveBlockHit(driver, bot, targetPos, { ...aim, normal: aim.normal ?? hit.normal }, { sneak: sneaking });
              if (!recheck) throw new ContractError(E.OUT_OF_REACH, 'Ignition face moved out of reach.');
              activeHit = recheck;
            },
            match: (obs: any) => {
              const worldOk = expectPortal
                ? portalCells.every((pc) => obs.changedBlocks.some((b: any) => sameCell(b.pos, pc) && b.afterState === 'nether_portal'))
                : obs.changedBlocks.some(
                    (b: any) =>
                      (sameCell(b.pos, ignitePos) && (b.afterState === 'fire' || b.afterState === 'nether_portal')) ||
                      (sameCell(b.pos, targetPos) && b.properties?.lit === true)
                  );
              const itemOk =
                heldName === 'fire_charge'
                  ? obs.changedSlots.some((s: any) => s.slot === activeSlot && s.before?.name === 'fire_charge' && s.countDelta === -1)
                  : unbreaking ||
                    obs.changedSlots.some(
                      (s: any) =>
                        s.slot === activeSlot &&
                        s.before?.name === 'flint_and_steel' &&
                        ((s.after === null && s.countDelta === -1) ||
                          (s.after?.name === 'flint_and_steel' && Number.isInteger(s.damageDelta) && s.damageDelta >= 1))
                    );
              if (worldOk && itemOk) return true;
              const missing = [];
              if (!worldOk) missing.push(expectPortal ? 'portal_ignition_receipt' : 'fire_block_receipt');
              if (!itemOk) missing.push('ignition_item_receipt');
              return { matched: false, missing };
            },
          },
          () =>
            dispatchSyncOrAsync(op, () =>
              sendBlockPlace(bot, { pos: targetPos, normal: activeHit.normal, cursor: aim.cursor ?? activeHit.delta, hand: handWire })
            )
        );
        return txnToUseResult(txn, {
          portal: expectPortal && txn.dispatch !== 'notSent' && txn.effects === FX.CONFIRMED && txn.goalMet !== false,
        });
      }

      // 4C. Generic block right-click (containers, doors, buttons, levers, tools, unknown)
      const willSneak = posture === 'sneak';
      const preBlock = terrain.at(targetPos);
      const isBedTarget = Boolean(!willSneak && preBlock?.name?.endsWith('_bed'));
      if (isBedTarget && driver.bedWorks?.() === false) {
        return blocked('bed_explodes_in_dimension', { dimension });
      }
      if (isBedTarget && autoApproach) {
        const bedHeadPos = resolveBedHeadPos(terrain, targetPos);
        if (!isWithinBedHeadBox(bot?.entity?.position, bedHeadPos)) {
          if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
          await tryApproachUse(
            driver,
            op,
            Goals.within(bedHeadPos, 1.8),
            approachTimeoutMs,
            { targetPos: bedHeadPos, normal: null }
          );
          if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
        }
      }
      let hit = resolveBlockHit(driver, bot, targetPos, aim, { sneak: willSneak });
      if (!hit && autoApproach) {
        if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
        await tryApproachUse(
          driver,
          op,
          Goals.reachFace([targetPos], 'use', terrain, {
            ...(aim.normal && { normal: aim.normal }),
            ...(aim.cursor && { delta: aim.cursor }),
            sneak: willSneak,
            leash: buildApproachLeash(bot, targetPos),
          }),
          approachTimeoutMs,
          { targetPos, normal: aim.normal ?? null }
        );
        if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
        hit = resolveBlockHit(driver, bot, targetPos, aim, { sneak: willSneak });
      }
      if (!hit) return blocked('out_of_reach');
      const { yaw: sendYaw } = computeLookAngles(eyePosOf(bot), hit.point);
      const liveBlock = terrain.at(targetPos);
      if (isSameBlockToggle && matchesProps(effectiveWant.targetProps, liveBlock.properties)) {
        return normalizeUseResult({
          status: 'ok',
          dispatch: 'notSent',
          confirmed: true,
          effects: FX.CONFIRMED,
          reason: 'already_satisfied',
        });
      }

      // P0 Dimension Bed Safety Rail: prevent Nether/End bed explosions before sending click
      if (!willSneak && liveBlock.name?.endsWith('_bed') && driver.bedWorks?.() === false) {
        return blocked('bed_explodes_in_dimension', { dimension });
      }

      const isDoor = !willSneak && liveBlock.isWoodenDoorLike && liveBlock.name.endsWith('_door');
      const doorParts = isDoor ? doorUseCells(terrain, targetPos) : null;
      if (isDoor && !doorParts) return blocked('target_changed');
      if (doorParts) {
        const doorDenied = authUse(doorParts.map((d) => d.pos));
        if (doorDenied) return doorDenied;
      }

      const isWindowOpen = Boolean(want.window && !willSneak && isWindowBlock(liveBlock.name));
      if (isWindowOpen && bot?.currentWindow) return blocked('window_busy');
      const chestPartner = !willSneak && (liveBlock.name === 'chest' || liveBlock.name === 'trapped_chest')
        ? doubleChestPartnerPos(driver, targetPos, liveBlock)
        : null;
      if (chestPartner) {
        const livePartnerDenied = authUse([chestPartner], { bufferRadius: isWindowOpen ? 0 : 1 });
        if (livePartnerDenied) return livePartnerDenied;
      }

      if (willSneak && !sneaking) {
        dispatchSyncOrAsync(op, () => bot.setControlState?.('sneak', true));
        sneaking = true;
      }

      const findPlaceableOccupant = (cells: any, spec: any) =>
        spec
          ? findOccupiedFootprintCell(driver, spec.footprint)
          : driver.data?.blocksByName?.[heldName]
            ? cells.find((c: any) => occupiedByEntity(driver, c, { name: heldName })) ?? null
            : null;
      let placeCells = [];
      let genericSpec = null;
      let plannedFacing = null;
      let adjPlacePos = null;
      let isGenericBlockPlace = false;
      let expectedPlacedBlocks: any[] = [];
      if (!isWindowOpen && heldName && (sneaking || !isInteractiveBlock(liveBlock.name)) && isPlaceableBlockItem(driver.data, heldName)) {
        adjPlacePos = offset(targetPos, hit.normal.x, hit.normal.y, hit.normal.z);
        expectedPlacedBlocks = resolveItemToPlacementBlocks(driver.data, heldName);
        const footprintInfo = resolvePlaceableFootprint(terrain, bot, adjPlacePos, heldName, {
          yawHint: sendYaw,
          data: driver.data,
        });
        placeCells = footprintInfo.cells;
        genericSpec = footprintInfo.spec;
        plannedFacing = footprintInfo.plannedFacing;
        const placeDenied = authWrite(placeCells, { action: 'place' });
        if (placeDenied) return placeDenied;
        const occPos = findPlaceableOccupant(placeCells, genericSpec);
        if (occPos) return blocked('occupied_by_entity', { pos: occPos });
        isGenericBlockPlace = expectedPlacedBlocks.length > 0;
        if (isGenericBlockPlace && genericSpec?.kind === 'torch') {
          const fluidBlocked = placeCells.some((c: any) => {
            const cb = terrain.at(c);
            return cb.isWater || cb.isLava;
          });
          if (
            fluidBlocked ||
            !genericSpec.allowSupport(adjPlacePos, targetPos) ||
            !hasSturdySupport(liveBlock, hit.normal)
          ) {
            return blocked('unsupported_face', { pos: targetPos });
          }
        } else if (isGenericBlockPlace && genericSpec?.kind === 'crop') {
          const fluidBlocked = placeCells.some((c: any) => {
            const cb = terrain.at(c);
            return cb.isWater || cb.isLava;
          });
          if (
            fluidBlocked ||
            !sameCell(hit.normal, { x: 0, y: 1, z: 0 }) ||
            !genericSpec.allowSupport(adjPlacePos, targetPos)
          ) {
            return blocked('unsupported_face', { pos: targetPos });
          }
        }
      }
      const toolTransformSpec =
        !isWindowOpen &&
        !isGenericBlockPlace &&
        isTransformToolHeld &&
        !isInteractiveBlock(liveBlock.name)
          ? resolveToolTransformSpec(heldName, liveBlock.name, want.block ?? null)
          : null;
      if (isToolTransformWithWantBlock) {
        if (isInteractiveBlock(liveBlock.name) || !toolTransformSpec) {
          return blocked('unsupported_face', { pos: targetPos });
        }
        if (toolTransformSpec.requiresEmptyAbove) {
          const aboveLive = terrain.at(offset(targetPos, 0, 1, 0));
          if (aboveLive?.loaded && !aboveLive.isAir && !aboveLive.isReplaceable) {
            return blocked('unsupported_face', { pos: targetPos });
          }
        }
      }
      const isToolTransform = Boolean(
        !isWindowOpen &&
        !isGenericBlockPlace &&
        isTransformToolHeld &&
        !isInteractiveBlock(liveBlock.name) &&
        (!want.block || toolTransformSpec)
      );
      if (isToolTransform) {
        const toolDenied = authWrite([targetPos], {
          action: 'place',
          allowOverwrite: true,
        });
        if (toolDenied) return toolDenied;
      }

      const bName = liveBlock.name ?? '';
      const isSimpleToggle = Boolean(
        !isWindowOpen &&
        !isGenericBlockPlace &&
        !sneaking &&
        (
          isDoor ||
          (bName.endsWith('_trapdoor') && bName !== 'iron_trapdoor') ||
          bName.endsWith('_fence_gate') ||
          bName === 'lever' ||
          bName.endsWith('_button') ||
          bName === 'repeater' ||
          bName === 'comparator' ||
          bName === 'daylight_detector' ||
          bName === 'composter' ||
          bName === 'cake' ||
          bName.endsWith('_candle_cake')
        )
      );
      const isNonMutatingProbe = Boolean(
        !isWindowOpen &&
        !isGenericBlockPlace &&
        !isDoor &&
        !isSimpleToggle &&
        !isToolTransform &&
        (
          (!sneaking && (bName.endsWith('_bed') || bName === 'bell' || bName === 'note_block' || bName === 'lectern')) ||
          !isInteractiveBlock(bName)
        )
      );

      const isBedUse = Boolean(!willSneak && !isWindowOpen && !isGenericBlockPlace && bName.endsWith('_bed'));
      const writeCells = (isWindowOpen || isNonMutatingProbe)
        ? []
        : doorParts
          ? doorParts.map((d) => d.pos)
          : isGenericBlockPlace
            ? [...placeCells]
            : [targetPos];
      const watchCells = isBedUse
        ? resolveBedCells(terrain, targetPos)
        : (isWindowOpen || isGenericBlockPlace || isNonMutatingProbe) ? [targetPos] : [];
      const orientationIndependentPlace = isGenericBlockPlace && !needsFacingCheck(driver.data, genericSpec?.block ?? heldName, genericSpec);

      let toggleMatch = null;
      if (isSimpleToggle) {
        const bp = liveBlock.properties ?? {};
        if (isDoor || (bName.endsWith('_trapdoor') && bName !== 'iron_trapdoor') || bName.endsWith('_fence_gate')) {
          const prev = bp.open;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (prev !== undefined ? b.properties?.open === !prev : typeof b.properties?.open === 'boolean')
          );
        } else if (bName === 'lever') {
          const prev = bp.powered;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (prev !== undefined ? b.properties?.powered === !prev : typeof b.properties?.powered === 'boolean')
          );
        } else if (bName.endsWith('_button')) {
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && b.properties?.powered === true
          );
        } else if (bName === 'repeater') {
          const prevDelay = bp.delay;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (prevDelay != null ? b.properties?.delay === (prevDelay % 4) + 1 : b.properties?.delay != null)
          );
        } else if (bName === 'comparator') {
          const prevMode = bp.mode;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (prevMode ? b.properties?.mode === (prevMode === 'compare' ? 'subtract' : 'compare') : b.properties?.mode != null)
          );
        } else if (bName === 'daylight_detector') {
          const prevInv = bp.inverted;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (prevInv !== undefined ? b.properties?.inverted === !prevInv : typeof b.properties?.inverted === 'boolean')
          );
        } else if (bName === 'composter') {
          const prevLvl = bp.level;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (prevLvl != null ? b.properties?.level !== prevLvl : typeof b.properties?.level === 'number')
          );
        } else if (bName === 'cake' || bName.endsWith('_candle_cake')) {
          const prevBites = bp.bites;
          toggleMatch = (obs: any) => obs.changedBlocks.some((b: any) =>
            sameCell(b.pos, targetPos) && (
              isAirName(b.afterState) ||
              b.afterState === 'cake' ||
              (prevBites != null ? b.properties?.bites > prevBites : typeof b.properties?.bites === 'number')
            )
          );
        }
      }

      const match = effectiveWant.window
        ? (obs: any) => {
            if (!obs.windowOpened) return { matched: false, missing: ['window_open_receipt'] };
            if (isWindowOpen && !windowMatchesBlock(liveBlock.name, obs.windowOpened.type)) {
              return { matched: false, missing: ['window_type_mismatch'] };
            }
            return true;
          }
        : effectiveWant.targetProps
          ? (obs: any) =>
              writeCells.every((c) =>
                obs.changedBlocks.some((b: any) => sameCell(b.pos, c) && matchesProps(effectiveWant.targetProps, b.properties))
              )
          : isGenericBlockPlace
            ? (obs: any) => {
                const blockOk = genericSpec
                  ? genericSpec.footprint.every((fp: any) =>
                      obs.changedBlocks.some(
                        (b: any) => sameCell(b.pos, fp.pos) && fp.expectedStates.includes(b.afterState)
                      )
                    )
                  : placeCells.every((c: any) =>
                      obs.changedBlocks.some((b: any) => sameCell(b.pos, c) && expectedPlacedBlocks.includes(b.afterState))
                    );
                if (blockOk) return true;
                return { matched: false, missing: ['placement_block_receipt'] };
              }
            : toggleMatch
              ? toggleMatch
              : isToolTransform
                ? (obs: any) =>
                    obs.changedBlocks.some((b: any) => {
                      if (!sameCell(b.pos, targetPos)) return false;
                      if (toolTransformSpec) {
                        if (b.afterState !== toolTransformSpec.expectedBlock) return false;
                        if (toolTransformSpec.expectedProps) {
                          for (const [k, v] of Object.entries(toolTransformSpec.expectedProps)) {
                            if (b.properties?.[k] !== v) return false;
                          }
                        }
                        if (want.props) {
                          for (const [k, v] of Object.entries(want.props)) {
                            if (b.properties?.[k] !== v) return false;
                          }
                        }
                        return true;
                      }
                      if (want.block) return false;
                      return b.afterState !== bName || b.properties?.lit === false;
                    })
                : isBedUse
                  ? (obs: any) => Boolean(obs.slept)
                  : null;

      const abortPreSend = (code: any, message: any, blockedResult: any) => {
        throw new ContractError(code, message, {
          details: { dispatch: 'notSent', blockedResult },
        });
      };

      let activeHit = hit;
      let liveChestPartner = chestPartner;
      let authorizedChestPartner: any = null;
      const isChestWindow = liveBlock.name === 'chest' || liveBlock.name === 'trapped_chest';
      const readReceiptChestPartner = () => {
        const liveTerrain = terrain ?? driver.terrain?.();
        const receiptBlock = liveTerrain?.at?.(targetPos) ?? null;
        if (!receiptBlock || receiptBlock.loaded === false) return null;
        if (receiptBlock.name !== liveBlock.name) return null;
        const partner = doubleChestPartnerPos(driver, targetPos, receiptBlock);
        if (!partner) return null;
        const partnerBlock = liveTerrain?.at?.(partner) ?? null;
        if (!partnerBlock || partnerBlock.loaded === false) return null;
        if (partnerBlock.name !== liveBlock.name) return null;
        const backPos = doubleChestPartnerPos(driver, partner, partnerBlock);
        if (!backPos || !sameCell(backPos, targetPos)) return null;
        return partner;
      };
      const verifyDoubleChestPartner = (winOpened: any) => {
        if (!isWindowOpen || !isChestWindow || !winOpened) return { unverified: false, partner: null };
        const { isDouble, explicitlySingle } = inspectChestWindowCapacity(bot, winOpened);
        if (!isDouble) return { unverified: false, partner: null };
        const receiptPartner = readReceiptChestPartner();
        const liveWin =
          bot?.currentWindow && (winOpened.id == null || bot.currentWindow.id === winOpened.id)
            ? bot.currentWindow
            : null;
        const winPartner = winOpened.partnerPos ?? liveWin?.partnerPos ?? null;
        const verified = Boolean(
          authorizedChestPartner &&
            receiptPartner &&
            sameCell(receiptPartner, authorizedChestPartner) &&
            (winPartner == null || sameCell(winPartner, receiptPartner))
        );
        if (!verified) return { unverified: true, partner: null };
        return { unverified: false, partner: explicitlySingle ? null : receiptPartner };
      };
      const fenceTtlMs = isSimpleToggle ? 600 : undefined;
      const onLateRollback = isSimpleToggle && Number.isInteger(liveBlock.stateId)
        ? (pkt: any) => pkt.stateId === liveBlock.stateId
        : undefined;
      const useRes = await runWindowOpenTxn(driver, op, {
        isWindowOpen,
        targetFamily: blockWindowFamily(liveBlock.name),
        isSameTarget: (prior: any) => Boolean(prior.pos && sameCell(prior.pos, targetPos)),
        abandonedMeta: { pos: { ...targetPos } },
        matchesExpectedWindow: (winOpened: any) => windowMatchesBlock(liveBlock.name, winOpened.type),
        timeoutMs,
        resolvePartnerPos: (winOpened: any) => verifyDoubleChestPartner(winOpened).partner,
        txnOpts: {
          epoch,
          dimension,
          signal,
          guard,
          writeCells,
          watchCells,
          watchSlots: activeSlot != null ? [activeSlot] : [],
          ...(isBedUse && { trackSleep: true, settleMs: 350 }),
          ...(fenceTtlMs != null && { fenceTtlMs }),
          ...(onLateRollback && { onLateRollback }),
          match,
          timeoutMs,
          beforeSend: async () => {
            await driver.aimOnWire(
              activeHit.point,
              op,
              placeCells.length > 0 && plannedFacing !== null && typeof bot?.look === 'function'
                ? { yawHint: sendYaw }
                : undefined
            );
            if (isWindowOpen && bot?.currentWindow) {
              abortPreSend(E.BODY_BUSY, 'A window is already open.', blocked('window_busy'));
            }
            const recheckAim =
              placeCells.length > 0
                ? { ...aim, normal: aim.normal ?? hit.normal }
                : aim;
            const recheckHit = resolveBlockHit(driver, bot, targetPos, recheckAim, { sneak: sneaking });
            if (!recheckHit) {
              throw new ContractError(E.OUT_OF_REACH, 'Target face moved out of reach.');
            }
            activeHit = recheckHit;
            const postBlock = terrain.at(targetPos);
            if (isWindowOpen && postBlock.name !== liveBlock.name) {
              abortPreSend(
                (E as any).BLOCK_CHANGED ?? E.BAD_ARGUMENT,
                'Window block changed before dispatch.',
                blocked('target_changed')
              );
            }
            authorizedChestPartner = null;
            const reauthBuffer = isWindowOpen ? 0 : 1;
            const postTargetDenied = authUse([targetPos], { bufferRadius: reauthBuffer, skipCache: true });
            if (postTargetDenied) {
              abortPreSend(E.POLICY_DENIED, 'Target block denied before dispatch.', postTargetDenied);
            }
            liveChestPartner = !willSneak && (postBlock.name === 'chest' || postBlock.name === 'trapped_chest')
              ? doubleChestPartnerPos(driver, targetPos, postBlock)
              : null;
            if (liveChestPartner) {
              const postPartnerDenied = authUse([liveChestPartner], { bufferRadius: reauthBuffer, skipCache: true });
              if (postPartnerDenied) {
                abortPreSend(E.POLICY_DENIED, 'Double-chest partner denied before dispatch.', postPartnerDenied);
              }
              authorizedChestPartner = { ...liveChestPartner };
            }
            if (placeCells.length > 0) {
              if (!sameCell(recheckHit.normal, hit.normal)) {
                abortPreSend(E.NO_PLACEMENT_POSE, 'Placement target face changed before dispatch.', blocked('aim_mismatch'));
              }
              if (!orientationIndependentPlace && plannedFacing !== null) {
                const postYaw = bot.entity?.yaw;
                if (!Number.isFinite(postYaw) || yawToHorizontalFacing(postYaw) !== plannedFacing) {
                  abortPreSend(
                    E.NO_PLACEMENT_POSE,
                    'Post-aim facing does not match planned placement footprint.',
                    blocked('aim_mismatch')
                  );
                }
                const postFootprint = resolvePlaceableFootprint(terrain, bot, adjPlacePos, heldName, {
                  yawHint: postYaw,
                  data: driver.data,
                });
                const footprintMismatch =
                  postFootprint.cells.length !== placeCells.length ||
                  postFootprint.cells.some((c: any, idx: any) => !sameCell(c, placeCells[idx]));
                if (footprintMismatch) {
                  abortPreSend(
                    E.NO_PLACEMENT_POSE,
                    'Post-aim placement footprint changed before dispatch.',
                    blocked('aim_mismatch')
                  );
                }
              }
              const postOcc = findPlaceableOccupant(placeCells, genericSpec);
              if (postOcc) {
                abortPreSend(
                  E.BODY_BUSY,
                  'An entity occupies the placement footprint.',
                  blocked('occupied_by_entity', { pos: postOcc })
                );
              }
            }
          },
        },
        sendFn: () =>
          dispatchSyncOrAsync(op, () =>
            sendBlockPlace(bot, { pos: targetPos, normal: activeHit.normal, cursor: aim.cursor ?? activeHit.delta, hand: handWire })
          ),
        onConfirmedWindowOpen: (winOpened: any, effectivePartnerPos: any) => {
          driver.session.lastOpenedContainer = {
            epoch,
            dimension,
            pos: { ...targetPos },
            partnerPos: effectivePartnerPos ? { ...effectivePartnerPos } : null,
            block: liveBlock.name,
            windowId: winOpened.id ?? null,
            generation: winOpened.generation ?? null,
            openedAt: Date.now(),
          };
        },
      });
      if (isGenericBlockPlace) {
        await reconcilePlacementSlot(driver, op, useRes, { activeSlot, heldName });
      }
      return useRes;
    } catch (err: any) {
      checkSignal(signal);
      if (err?.details?.dispatch === 'notSent' && err.details?.blockedResult) return err.details.blockedResult;
      if (err?.details?.dispatch === 'notSent' && err.code === E.OUT_OF_REACH) return blocked('out_of_reach');
      throw err;
    } finally {
      if (sneaking) bot.setControlState?.('sneak', false);
    }
}
