import {
  ContractError,
  ERROR_CODES as E,
  EFFECT_CERTAINTY as FX,
  getEntitySaddleState,
  getVillagerData,
  isEntityBaby,
} from '../../../contracts/index.js';
import { checkPiglinSensitivity, isHostileEntity, isPlayerEntity, isTamedEntity } from '../../../policy/index.js';
import { cell, hasSturdySupport, offset } from '../../navigation/terrain.js';
import { Goals } from '../../navigation/goals.js';
import { doorUseCells } from '../../navigation/executor.js';
import {
  isPlaceableBlockItem,
  isTransformToolItem,
  resolveItemToPlacementBlocks,
  resolveToolTransformSpec,
} from '../../world/placement-spec.js';
import { check as checkSignal, error, isInteractiveBlock, isWindowBlock, wholeNotSent } from '../../world/driver-helpers.js';
import { computeLookAngles, sendBlockPlace, sendUseEntity } from '../../protocol/input-763.js';
import { asRecord, errorCode, type UnknownRecord, type Vec3Like } from '../../protocol/types.js';
import {
  NON_MOUNT_WINDOW_ENTITIES,
  MOUNTABLE_WINDOW_ENTITIES,
  blocked,
  buildApproachLeash,
  dedupeCells,
  dispatchSyncOrAsync,
  doubleChestPartnerPos,
  eyePosOf,
  findOccupiedFootprintCell,
  isAirName,
  isCellOccupiedByEntity,
  isFiniteIntPos,
  isInteractableEntity,
  isToggleableInteractiveBlock,
  isUnitNormal,
  normalizeUseResult,
  matchesProps,
  needsFacingCheck,
  rawGeometryOf,
  reconcilePlacementSlot,
  resolveBlockHit,
  resolvePlaceableFootprint,
  sameCell,
  tryApproachUse,
  yawToHorizontalFacing,
  type AbandonedWindowOpenMeta,
  type ActionTxnObserved,
  type ActionTxnWindowOpened,
  type BlockUseSubContext,
  type PlacementSpecLike,
  type UseDriverLike,
  type UseOpLike,
  type UseResult,
  type UseState,
  type UseTerrainCell,
  type UseTerrainView,
  type UseWantArgs,
} from './shared.js';
import { executeExplicitBlockPlace } from './block-place-use.js';
import { executeBlockIgnition } from './block-ignition-use.js';
import {
  blockWindowFamily,
  entityWindowFamily,
  inspectChestWindowCapacity,
  runWindowOpenTxn,
  windowMatchesBlock,
} from './window-open.js';

const BED_FACING_OFFSETS: Record<string, { x: number; z: number }> = {
  north: { x: 0, z: -1 },
  south: { x: 0, z: 1 },
  west: { x: -1, z: 0 },
  east: { x: 1, z: 0 },
};

/**
 * Resolve the true MC 1.20.1 bed head voxel (`part === 'head'`) from either half of a bed.
 */
function resolveBedHeadPos(terrain: UseTerrainView | null | undefined, pos: Vec3Like): Vec3Like {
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

function resolveBedCells(terrain: UseTerrainView | null | undefined, pos: Vec3Like): Vec3Like[] {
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

function isWithinBedHeadBox(botPos: Vec3Like | null | undefined, headPos: Vec3Like | null | undefined): boolean {
  if (!botPos || !headPos) return false;
  return (
    Math.abs(botPos.x - (headPos.x + 0.5)) <= 2.0 &&
    Math.abs(botPos.z - (headPos.z + 0.5)) <= 2.0 &&
    Math.abs(botPos.y - headPos.y) <= 1.0
  );
}

interface ToolTransformSpecLike {
  expectedBlock: string;
  expectedProps?: UnknownRecord;
  requiresEmptyAbove?: boolean;
}

function lookupToolTransformSpec(
  heldName: string | null | undefined,
  targetBlockName: string | null | undefined,
  wantBlock: string | null | undefined
): ToolTransformSpecLike | null {
  return (resolveToolTransformSpec(heldName, targetBlockName, wantBlock ?? null) as ToolTransformSpecLike | null) ?? null;
}

function extractBlockedDetails(err: unknown): { dispatch?: unknown; blockedResult?: UseResult } | null {
  if (!err || typeof err !== 'object') return null;
  const details = asRecord((err as { details?: unknown }).details);
  if (!details) return null;
  return {
    dispatch: details.dispatch,
    blockedResult: details.blockedResult as UseResult | undefined,
  };
}

export async function executeEntityUse(
  driver: UseDriverLike,
  op: UseOpLike,
  state: UseState
): Promise<UseResult> {
  const { bot, guard, signal, epoch } = op;
  const {
    handWire, posture, timeoutMs, approachTimeoutMs, aim, want,
    autoApproach, dimension, terrain, authUse, activeSlot, heldName,
  } = state;

  if (typeof aim.entityId !== 'number' || !Number.isSafeInteger(aim.entityId)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Entity use requires integer aim.entityId.', undefined));
  }
  const targetEntityId = aim.entityId;
  let entity = bot.entities?.[targetEntityId];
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
          const live = bot.entities?.[targetEntityId];
          return live && live.isValid !== false ? live : null;
        },
        terrain,
        { min: 0, max: 2.5, visible: true, combat: false }
      ),
      approachTimeoutMs
    );
    if (op.softYieldSignal?.aborted) return blocked('yielded_to_owner');
    entity = bot.entities?.[targetEntityId];
    if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
    if (isPlayerEntity(entity)) return blocked('player_protected');
    const reDenied = authUse([cell(entity.position)]);
    if (reDenied) return reDenied;
    g = rawGeometryOf(driver).entityDistance(driver.workPose(), entity);
  }
  if (!g.visible || g.distance > 3.0) return blocked('out_of_reach');

  const entityName = entity.name ?? '';
  const isEntityWindowOpen = Boolean(
    want.window &&
      (NON_MOUNT_WINDOW_ENTITIES.has(entityName) ||
        (posture === 'sneak' && MOUNTABLE_WINDOW_ENTITIES.has(entityName)))
  );
  if (isEntityWindowOpen && bot?.currentWindow) return blocked('window_busy');

  // #78: Guard against opening trade windows on baby, unemployed (0), or nitwit (11) villagers
  if (entity.name === 'villager' && want.window !== false) {
    const isBaby = isEntityBaby(entity);
    const vData = asRecord(getVillagerData(entity));
    const rawProf = vData?.villagerProfession ?? vData?.profession ?? entity.profession ?? null;
    const nonTradableProf = rawProf === 0 || rawProf === 11 || rawProf === 'none' || rawProf === 'nitwit' ||
      rawProf === 'minecraft:none' || rawProf === 'minecraft:nitwit';
    if (isBaby || nonTradableProf) {
      return blocked('villager_not_tradable', { entityId: entity.id });
    }
  }
  // #98: Precondition guard for untamed mount inventory or unsaddled pig/strider
  if (MOUNTABLE_WINDOW_ENTITIES.has(entityName) && posture === 'sneak' && !isTamedEntity(entity)) {
    return blocked('mount_not_tamed', { entityId: entity.id });
  }
  if ((entity.name === 'pig' || entity.name === 'strider') && posture !== 'sneak') {
    if (getEntitySaddleState(entity) === false) {
      return blocked('mount_missing_saddle', { entityId: entity.id });
    }
  }

  const targetEntity = entity;
  let sneaking = false;
  try {
    if (posture === 'sneak') {
      dispatchSyncOrAsync(op, () => bot.setControlState?.('sneak', true));
      sneaking = true;
    }
    return await runWindowOpenTxn(driver, op, {
      isWindowOpen: isEntityWindowOpen,
      targetFamily: entityWindowFamily(targetEntity.name),
      isSameTarget: (prior: AbandonedWindowOpenMeta) => prior.entityId != null && prior.entityId === targetEntity.id,
      abandonedMeta: { entityId: targetEntity.id },
      timeoutMs,
      txnOpts: {
        epoch,
        dimension,
        signal,
        guard,
        writeCells: [],
        watchSlots: !isEntityWindowOpen && activeSlot != null ? [activeSlot] : [],
        ...(isEntityWindowOpen && { trackInventory: false, nonDestructive: true, kind: 'window_open' }),
        match: want.window ? (obs: ActionTxnObserved) => Boolean(obs.windowOpened) : null,
        timeoutMs,
        beforeSend: async () => {
          const targetPoint = {
            x: targetEntity.position.x,
            y: targetEntity.position.y + (targetEntity.height ?? 1) * 0.5,
            z: targetEntity.position.z,
          };
          await driver.aimOnWire(targetPoint, op);
          if (isEntityWindowOpen && bot?.currentWindow) {
            throw new ContractError(E.BODY_BUSY, 'A window is already open.', {
              details: { dispatch: 'notSent', blockedResult: blocked('window_busy') },
            });
          }
          const live = bot.entities?.[targetEntityId];
          if (!live || live !== targetEntity || live.isValid === false || !live.position) {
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
          const liveDenied = authUse([cell(live.position)], { skipCache: true });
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
          sendUseEntity(bot, targetEntity, { hand: handWire, sneaking, localPoint: aim.localPoint ?? null })
        ),
    });
  } catch (err: unknown) {
    const details = extractBlockedDetails(err);
    if (details?.dispatch === 'notSent' && details.blockedResult) return details.blockedResult;
    if (details?.dispatch === 'notSent' && errorCode(err) === E.OUT_OF_REACH) return blocked('out_of_reach');
    throw err;
  } finally {
    if (sneaking) bot.setControlState?.('sneak', false);
  }
}

function buildSimpleToggleMatch(
  bName: string,
  isDoor: boolean,
  bp: UnknownRecord,
  targetPos: Vec3Like
): ((obs: ActionTxnObserved) => boolean) | null {
  if (isDoor || (bName.endsWith('_trapdoor') && bName !== 'iron_trapdoor') || bName.endsWith('_fence_gate')) {
    const prev = bp.open;
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && (prev !== undefined ? b.properties?.open === !prev : typeof b.properties?.open === 'boolean')
    );
  }
  if (bName === 'lever') {
    const prev = bp.powered;
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && (prev !== undefined ? b.properties?.powered === !prev : typeof b.properties?.powered === 'boolean')
    );
  }
  if (bName.endsWith('_button')) {
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && b.properties?.powered === true
    );
  }
  if (bName === 'repeater') {
    const prevDelay = typeof bp.delay === 'number' ? bp.delay : null;
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && (prevDelay != null ? b.properties?.delay === (prevDelay % 4) + 1 : b.properties?.delay != null)
    );
  }
  if (bName === 'comparator') {
    const prevMode = bp.mode;
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && (prevMode ? b.properties?.mode === (prevMode === 'compare' ? 'subtract' : 'compare') : b.properties?.mode != null)
    );
  }
  if (bName === 'daylight_detector') {
    const prevInv = bp.inverted;
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && (prevInv !== undefined ? b.properties?.inverted === !prevInv : typeof b.properties?.inverted === 'boolean')
    );
  }
  if (bName === 'composter') {
    const prevLvl = bp.level;
    return (obs) => obs.changedBlocks.some((b) =>
      sameCell(b.pos, targetPos) && (prevLvl != null ? b.properties?.level !== prevLvl : typeof b.properties?.level === 'number')
    );
  }
  if (bName === 'cake' || bName.endsWith('_candle_cake')) {
    const prevBites = typeof bp.bites === 'number' ? bp.bites : null;
    return (obs) => obs.changedBlocks.some((b) => {
      const nextBites = b.properties?.bites;
      return sameCell(b.pos, targetPos) && (
        isAirName(b.afterState) ||
        b.afterState === 'cake' ||
        (prevBites != null ? typeof nextBites === 'number' && nextBites > prevBites : typeof nextBites === 'number')
      );
    });
  }
  return null;
}

/**
 * 4C. Generic block right-click (containers, doors, buttons, levers, beds, tools, generic placement).
 */
async function executeGenericBlockInteract(
  driver: UseDriverLike,
  op: UseOpLike,
  ctx: BlockUseSubContext
): Promise<UseResult> {
  const { bot, guard, signal, epoch } = op;
  const {
    state, targetPos, effectiveWant, isSameBlockToggle, isTransformToolHeld,
    isToolTransformWithWantBlock, enableSneak, isSneaking,
  } = ctx;
  const {
    handWire, posture, timeoutMs, approachTimeoutMs, aim, want,
    autoApproach, dimension, terrain, authUse, authWrite, activeSlot, heldName,
  } = state;

  const willSneak = posture === 'sneak';
  const offhandName = driver.ledger?.item?.(45)?.name ?? bot.inventory?.slots?.[45]?.name ?? null;
  const sneakingWithItem = Boolean(willSneak && (heldName || offhandName));
  const preBlock = terrain.at(targetPos);
  const isBedTarget = Boolean(!sneakingWithItem && preBlock?.name?.endsWith('_bed'));
  if (isBedTarget && driver.bedWorks?.() === false) {
    return blocked('bed_explodes_in_dimension', { dimension });
  }
  const isUnsafeAnchor = (blk: UseTerrainCell | null | undefined) => Boolean(
    !sneakingWithItem &&
    blk?.name === 'respawn_anchor' &&
    driver.respawnAnchorWorks?.() === false &&
    (Number(blk.properties?.charges ?? 0) > 0 || heldName !== 'glowstone')
  );
  if (isUnsafeAnchor(preBlock)) {
    return blocked('respawn_anchor_explodes_in_dimension', { dimension });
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
  const initialHit = hit;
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

  if (!sneakingWithItem && liveBlock.name?.endsWith('_bed') && driver.bedWorks?.() === false) {
    return blocked('bed_explodes_in_dimension', { dimension });
  }
  if (isUnsafeAnchor(liveBlock)) {
    return blocked('respawn_anchor_explodes_in_dimension', { dimension });
  }

  const isDoor = Boolean(!sneakingWithItem && liveBlock.isWoodenDoorLike && liveBlock.name?.endsWith('_door'));
  const doorParts = isDoor ? doorUseCells(terrain, targetPos) : null;
  if (isDoor && !doorParts) return blocked('target_changed');
  if (doorParts) {
    const doorDenied = authUse(doorParts.map((d) => d.pos));
    if (doorDenied) return doorDenied;
  }

  const isOpeningContainer = Boolean(!sneakingWithItem && isWindowBlock(liveBlock.name));
  const isWindowOpen = Boolean(want.window && isOpeningContainer);
  if (isWindowOpen && bot?.currentWindow) return blocked('window_busy');
  const chestPartner = !sneakingWithItem && (liveBlock.name === 'chest' || liveBlock.name === 'trapped_chest')
    ? doubleChestPartnerPos(driver, targetPos, liveBlock)
    : null;
  if (isOpeningContainer && (liveBlock.name === 'chest' || liveBlock.name === 'trapped_chest')) {
    const isChestRoofBlocking = (pos: Vec3Like): boolean => {
      const above = terrain.at(offset(pos, 0, 1, 0));
      if (!above?.loaded || !above.isFullBlock) return false;
      const n = above.name ?? '';
      if (n.endsWith('glass') || n.endsWith('_leaves') || n === 'ice' || n === 'packed_ice' || n === 'blue_ice' ||
          n === 'glowstone' || n === 'sea_lantern' || n === 'slime_block' || n === 'honey_block' ||
          n === 'tnt' || n === 'beacon' || n === 'redstone_lamp') return false;
      return true;
    };
    if (isChestRoofBlocking(targetPos)) {
      return blocked('chest_blocked_above', { pos: offset(targetPos, 0, 1, 0) });
    }
    if (chestPartner && isChestRoofBlocking(chestPartner)) {
      return blocked('chest_blocked_above', { pos: offset(chestPartner, 0, 1, 0) });
    }
  }
  if (isOpeningContainer && state.args?.ignorePiglinGuard !== true) {
    const piglinVerdict = checkPiglinSensitivity({
      action: 'open_container',
      blockName: liveBlock.name,
      dimension,
      pos: targetPos,
      nearbyEntities: Object.values(bot.entities ?? {}),
    });
    if (!piglinVerdict.allowed) {
      return blocked(piglinVerdict.reason ?? 'piglin_guarded_container', {
        ...(piglinVerdict.piglinId != null ? { piglinId: piglinVerdict.piglinId } : {}),
      });
    }
  }
  if (chestPartner) {
    const livePartnerDenied = authUse([chestPartner], { bufferRadius: isWindowOpen ? 0 : 1 });
    if (livePartnerDenied) return livePartnerDenied;
  }

  if (willSneak) enableSneak();
  const sneaking = isSneaking();

  const findPlaceableOccupant = (cells: Vec3Like[], spec: PlacementSpecLike | null): Vec3Like | null =>
    spec
      ? findOccupiedFootprintCell(driver, spec.footprint)
      : heldName && driver.data?.blocksByName?.[heldName]
        ? cells.find((c) => isCellOccupiedByEntity(driver, c, { name: heldName })) ?? null
        : null;
  let placeCells: Vec3Like[] = [];
  let genericSpec: PlacementSpecLike | null = null;
  let plannedFacing: string | null = null;
  let adjPlacePos: Vec3Like | null = null;
  let isGenericBlockPlace = false;
  let expectedPlacedBlocks: string[] = [];
  if (!isWindowOpen && heldName && (sneaking || !isInteractiveBlock(liveBlock.name)) && isPlaceableBlockItem(driver.data, heldName)) {
    adjPlacePos = offset(targetPos, hit.normal.x, hit.normal.y, hit.normal.z);
    expectedPlacedBlocks = resolveItemToPlacementBlocks(driver.data, heldName);
    const footprintInfo = resolvePlaceableFootprint(terrain, bot, adjPlacePos, heldName, {
      yawHint: sendYaw,
      data: driver.data ?? null,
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
      const fluidBlocked = placeCells.some((c) => {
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
      const fluidBlocked = placeCells.some((c) => {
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
      ? lookupToolTransformSpec(heldName, liveBlock.name, want.block ?? null)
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
  const writeCells: Vec3Like[] = (isWindowOpen || isNonMutatingProbe)
    ? []
    : doorParts
      ? doorParts.map((d) => d.pos)
      : isGenericBlockPlace
        ? [...placeCells]
        : [targetPos];
  const watchCells: Vec3Like[] = isBedUse
    ? resolveBedCells(terrain, targetPos)
    : (isWindowOpen || isGenericBlockPlace || isNonMutatingProbe) ? [targetPos] : [];
  const orientationIndependentPlace = isGenericBlockPlace && !needsFacingCheck(driver.data, genericSpec?.block ?? heldName, genericSpec);

  const toggleMatch = isSimpleToggle ? buildSimpleToggleMatch(bName, isDoor, liveBlock.properties ?? {}, targetPos) : null;

  const match: ((obs: ActionTxnObserved) => boolean | { matched: boolean; missing: string[] }) | null = effectiveWant.window
    ? (obs) => {
        if (!obs.windowOpened) return { matched: false, missing: ['window_open_receipt'] };
        if (isWindowOpen && !windowMatchesBlock(liveBlock.name, obs.windowOpened.type)) {
          return { matched: false, missing: ['window_type_mismatch'] };
        }
        return true;
      }
    : effectiveWant.targetProps
      ? (obs) =>
          writeCells.every((c) =>
            obs.changedBlocks.some((b) => sameCell(b.pos, c) && matchesProps(effectiveWant.targetProps, b.properties))
          )
      : isGenericBlockPlace
        ? (obs) => {
            const blockOk = genericSpec
              ? genericSpec.footprint.every((fp) =>
                  obs.changedBlocks.some(
                    (b) => sameCell(b.pos, fp.pos) && typeof b.afterState === 'string' && fp.expectedStates.includes(b.afterState)
                  )
                )
              : placeCells.every((c) =>
                  obs.changedBlocks.some((b) => sameCell(b.pos, c) && typeof b.afterState === 'string' && expectedPlacedBlocks.includes(b.afterState))
                );
            if (blockOk) return true;
            return { matched: false, missing: ['placement_block_receipt'] };
          }
        : toggleMatch
          ? toggleMatch
          : isToolTransform
            ? (obs) =>
                obs.changedBlocks.some((b) => {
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
              ? (obs) => Boolean(obs.slept)
              : null;

  const abortPreSend = (code: string, message: string, blockedResult: UseResult): never => {
    throw new ContractError(code, message, {
      details: { dispatch: 'notSent', blockedResult },
    });
  };

  let activeHit = hit;
  let liveChestPartner = chestPartner;
  let authorizedChestPartner: Vec3Like | null = null;
  const isChestWindow = liveBlock.name === 'chest' || liveBlock.name === 'trapped_chest';
  const readReceiptChestPartner = (): Vec3Like | null => {
    const liveTerrain = (terrain ?? driver.terrain?.()) as UseTerrainView | undefined;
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
  const verifyDoubleChestPartner = (winOpened: ActionTxnWindowOpened | null | undefined): { unverified: boolean; partner: Vec3Like | null } => {
    if (!isWindowOpen || !isChestWindow || !winOpened) return { unverified: false, partner: null };
    const { isDouble, explicitlySingle } = inspectChestWindowCapacity(bot, winOpened);
    if (!isDouble) return { unverified: false, partner: null };
    const receiptPartner = readReceiptChestPartner();
    const liveWin =
      bot?.currentWindow && (winOpened.id == null || bot.currentWindow.id === winOpened.id)
        ? bot.currentWindow
        : null;
    const liveWinPartner = liveWin?.partnerPos;
    const winPartner = (winOpened.partnerPos ?? (liveWinPartner && typeof liveWinPartner === 'object' ? liveWinPartner : null)) as Vec3Like | null;
    const verified = Boolean(
      authorizedChestPartner &&
        receiptPartner &&
        sameCell(receiptPartner, authorizedChestPartner) &&
        (winPartner == null || sameCell(winPartner, receiptPartner))
    );
    if (!verified) return { unverified: true, partner: null };
    return { unverified: false, partner: explicitlySingle ? null : receiptPartner };
  };
  const isPureNoInvAction = isWindowOpen || isBedUse || isNonMutatingProbe || (isSimpleToggle && bName !== 'composter');
  const isNonDestructiveUse = isWindowOpen || isBedUse || isNonMutatingProbe;
  const fenceTtlMs = isSimpleToggle ? 600 : undefined;
  const onLateRollback = isSimpleToggle && typeof liveBlock.stateId === 'number' && Number.isInteger(liveBlock.stateId)
    ? (pkt: UnknownRecord) => pkt.stateId === liveBlock.stateId
    : undefined;
  const useRes = await runWindowOpenTxn(driver, op, {
    isWindowOpen,
    targetFamily: blockWindowFamily(liveBlock.name),
    isSameTarget: (prior: AbandonedWindowOpenMeta) => Boolean(prior.pos && sameCell(prior.pos, targetPos)),
    abandonedMeta: { pos: { ...targetPos } },
    matchesExpectedWindow: (winOpened: ActionTxnWindowOpened) => windowMatchesBlock(liveBlock.name, winOpened.type),
    timeoutMs,
    resolvePartnerPos: (winOpened: ActionTxnWindowOpened) =>
      isWindowOpen ? verifyDoubleChestPartner(winOpened).partner : (readReceiptChestPartner() ?? liveChestPartner ?? chestPartner),
    txnOpts: {
      epoch,
      dimension,
      signal,
      guard,
      writeCells,
      watchCells,
      watchSlots: !isPureNoInvAction && activeSlot != null ? [activeSlot] : [],
      ...(isPureNoInvAction && { trackInventory: false }),
      ...(isNonDestructiveUse && { nonDestructive: true }),
      ...(isWindowOpen && { kind: 'window_open' }),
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
            ? { ...aim, normal: aim.normal ?? initialHit.normal }
            : aim;
        let recheckHit = resolveBlockHit(driver, bot, targetPos, recheckAim, { sneak: isSneaking() });
        if (!recheckHit && placeCells.length === 0 && (aim.normal !== undefined || aim.cursor !== undefined)) {
          recheckHit = resolveBlockHit(driver, bot, targetPos, { ...aim, normal: undefined, cursor: undefined }, { sneak: isSneaking() });
        }
        if (!recheckHit) {
          throw new ContractError(E.OUT_OF_REACH, 'Target face moved out of reach.');
        }
        activeHit = recheckHit;
        const postBlock = terrain.at(targetPos);
        if (isWindowOpen && postBlock.name !== liveBlock.name) {
          abortPreSend(
            (E as Record<string, string>).BLOCK_CHANGED ?? E.BAD_ARGUMENT,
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
        liveChestPartner = !sneakingWithItem && (postBlock.name === 'chest' || postBlock.name === 'trapped_chest')
          ? doubleChestPartnerPos(driver, targetPos, postBlock)
          : null;
        if (liveChestPartner) {
          const postPartnerDenied = authUse([liveChestPartner], { bufferRadius: reauthBuffer, skipCache: true });
          if (postPartnerDenied) abortPreSend(E.POLICY_DENIED, 'Double-chest partner denied before dispatch.', postPartnerDenied);
          authorizedChestPartner = { ...liveChestPartner };
        }
        if (isToolTransform) {
          const postToolDenied = authWrite([targetPos], { action: 'place', allowOverwrite: true, skipCache: true });
          if (postToolDenied) abortPreSend(E.POLICY_DENIED, 'Tool transform denied before dispatch.', postToolDenied);
        }
        if (placeCells.length > 0) {
          const postPlaceDenied = authWrite(placeCells, { action: 'place', skipCache: true });
          if (postPlaceDenied) abortPreSend(E.POLICY_DENIED, 'Block placement denied before dispatch.', postPlaceDenied);
          const isDirectionalOrMultiCell = placeCells.length > 1 || !orientationIndependentPlace;
          if (!sameCell(recheckHit.normal, initialHit.normal)) {
            const driftedAdj = offset(targetPos, recheckHit.normal.x, recheckHit.normal.y, recheckHit.normal.z);
            const stillSamePlaceCell = Boolean(!isDirectionalOrMultiCell && adjPlacePos && sameCell(driftedAdj, adjPlacePos));
            if (!stillSamePlaceCell) abortPreSend(E.NO_PLACEMENT_POSE, 'Placement target face changed before dispatch.', blocked('aim_mismatch'));
          }
          if (isDirectionalOrMultiCell && plannedFacing !== null && adjPlacePos && heldName) {
            const postYaw = bot.entity?.yaw;
            if (typeof postYaw !== 'number' || !Number.isFinite(postYaw) || yawToHorizontalFacing(postYaw) !== plannedFacing) {
              abortPreSend(E.NO_PLACEMENT_POSE, 'Post-aim facing does not match planned placement footprint.', blocked('aim_mismatch'));
            }
            const postFootprint = resolvePlaceableFootprint(terrain, bot, adjPlacePos, heldName, { yawHint: postYaw, data: driver.data ?? null });
            const footprintMismatch = postFootprint.cells.length !== placeCells.length || postFootprint.cells.some((c, idx) => !sameCell(c, placeCells[idx]));
            if (footprintMismatch) abortPreSend(E.NO_PLACEMENT_POSE, 'Post-aim placement footprint changed before dispatch.', blocked('aim_mismatch'));
          }
          const postOcc = findPlaceableOccupant(placeCells, genericSpec);
          if (postOcc) abortPreSend(E.BODY_BUSY, 'An entity occupies the placement footprint.', blocked('occupied_by_entity', { pos: postOcc }));
        }
      },
    },
    sendFn: () =>
      dispatchSyncOrAsync(op, () =>
        sendBlockPlace(bot, { pos: targetPos, normal: activeHit.normal, cursor: aim.cursor ?? activeHit.delta, hand: handWire })
      ),
    onConfirmedWindowOpen: (winOpened, effectivePartnerPos) => {
      if (!driver.session) return;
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
  if (isBedUse) {
    if (useRes.confirmed === true || useRes.observed?.slept === true) {
      return { ...useRes, bedStatus: 'slept' };
    }
    const headPos = resolveBedHeadPos(terrain, targetPos);
    const defs = driver.data?.entitiesByName;
    const hasNearbyMonster = Object.values(bot.entities ?? {}).some((e) =>
      Boolean(
        e && e !== bot.entity && e.isValid !== false && e.position && isHostileEntity(e, defs) &&
        Math.abs(e.position.x - (headPos.x + 0.5)) <= 8 &&
        Math.abs(e.position.z - (headPos.z + 0.5)) <= 8 &&
        Math.abs(e.position.y - headPos.y) <= 5
      )
    );
    const isDayClear = bot.time?.isDay === true && !((bot.thunderState ?? 0) > 0);
    const bedStatus = hasNearbyMonster ? 'monsters_nearby' : (isDayClear ? 'respawn_set_only' : 'not_possible_now');
    return {
      ...useRes,
      bedStatus,
      ...(useRes.status !== 'ok' && {
        status: bedStatus === 'respawn_set_only' ? 'ok' : 'blocked',
        reason: bedStatus,
        effects: FX.CONFIRMED,
      }),
    };
  }
  return useRes;
}

export async function executeBlockUse(
  driver: UseDriverLike,
  op: UseOpLike,
  state: UseState
): Promise<UseResult> {
  const { bot, signal } = op;
  const {
    explicitPosture, posture, aim, want, terrain, authUse, heldName,
  } = state;
  // 4. Block right-click (`via === 'block'`)
  if (!isFiniteIntPos(aim.pos)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Block use requires integer aim.pos.', undefined));
  }
  const targetPos: Vec3Like = { x: aim.pos.x, y: aim.pos.y, z: aim.pos.z };
  const topBlock = terrain.at(targetPos);
  const topOffhand = driver.ledger?.item?.(45)?.name ?? bot.inventory?.slots?.[45]?.name ?? null;
  const topSneakingWithItem = Boolean(posture === 'sneak' && (heldName || topOffhand));
  const isWindowOpenAttempt = Boolean(want.window && !topSneakingWithItem && isWindowBlock(topBlock?.name));
  const topBuffer = isWindowOpenAttempt ? 0 : 1;
  const partnerPos = !topSneakingWithItem && !(want.block && !explicitPosture)
    ? doubleChestPartnerPos(driver, targetPos, topBlock)
    : null;
  const topCells = partnerPos ? [targetPos, partnerPos] : [targetPos];
  const topDenied = authUse(topCells, { bufferRadius: topBuffer });
  if (topDenied) return topDenied;

  let sneaking = false;
  const enableSneak = () => {
    if (!sneaking) {
      dispatchSyncOrAsync(op, () => bot.setControlState?.('sneak', true));
      sneaking = true;
    }
  };
  const isSneaking = () => sneaking;
  try {
    const isTransformToolHeld = isTransformToolItem(heldName);
    const isToolTransformWithWantBlock = Boolean(
      want.block &&
      isTransformToolHeld &&
      !isWindowOpenAttempt
    );
    let effectiveWant: UseWantArgs = want;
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
        ? lookupToolTransformSpec(heldName, topBlock.name, effectiveWant.block)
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

    const subCtx: BlockUseSubContext = {
      state,
      targetPos,
      effectiveWant,
      isSameBlockToggle,
      isTransformToolHeld,
      isToolTransformWithWantBlock,
      enableSneak,
      isSneaking,
    };

    // 4A. Explicit block placement (`want.block`)
    if (effectiveWant.block && !isToolTransformWithWantBlock) {
      return await executeExplicitBlockPlace(driver, op, subCtx);
    }

    // 4B. Ignition & Nether Portal (`flint_and_steel` / `fire_charge`)
    // Only route to ignition when target is NOT a normal interactive block (e.g. chest/furnace/door),
    // or when explicitly sneaking / lighting a portal / campfire / candle / TNT.
    const isExplicitIgniteTarget = Boolean(
      posture === 'sneak' ||
      want.portalFrame ||
      want.block === 'fire' ||
      want.block === 'soul_fire' ||
      topBlock?.name === 'tnt' ||
      topBlock?.name === 'campfire' ||
      topBlock?.name === 'soul_campfire' ||
      topBlock?.name === 'candle' ||
      topBlock?.name?.endsWith('_candle') ||
      topBlock?.name?.endsWith('_candle_cake')
    );
    if ((heldName === 'flint_and_steel' || heldName === 'fire_charge') &&
        (!isInteractiveBlock(topBlock?.name) || isExplicitIgniteTarget)) {
      return await executeBlockIgnition(driver, op, subCtx);
    }

    // 4C. Generic block right-click (containers, doors, buttons, levers, beds, tools, generic placement)
    return await executeGenericBlockInteract(driver, op, subCtx);
  } catch (err: unknown) {
    checkSignal(signal);
    const details = extractBlockedDetails(err);
    if (details?.dispatch === 'notSent' && details.blockedResult) return details.blockedResult;
    if (details?.dispatch === 'notSent' && errorCode(err) === E.OUT_OF_REACH) return blocked('out_of_reach');
    throw err;
  } finally {
    if (sneaking) bot.setControlState?.('sneak', false);
  }
}
