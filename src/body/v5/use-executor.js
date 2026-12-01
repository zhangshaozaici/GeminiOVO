import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, LIMITS } from '../../contracts/index.js';
import { isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../../policy/index.js';
import { isCreeperFusing } from '../combat/targeting.js';
import {
  BOW_FULL_SPEED,
  CROSSBOW_FIREWORK_SPEED,
  CROSSBOW_SPEED,
  ProjectileShotTracker,
  bowSpeedForChargeMs,
  collectOtherPlayers,
  crossbowLoadTimeMs,
  findPlayerInProjectileArc,
  hasAvailableAmmo,
  hasMultishotEnchant,
  isCrossbowLoaded,
  readCrossbowProjectileName,
  solveBallisticAim,
} from '../combat/projectile-763.js';
import { ALWAYS_EDIBLE_FOODS } from '../survival/food-catalog.js';
import { blockProperties, cell, distance, hasSturdySupport, key, offset } from '../navigation/terrain.js';
import { Goals } from '../navigation/goals.js';
import { doorUseCells } from '../navigation/executor.js';
import {
  hasExposedSurface,
  raycastFirstHit,
  WorldGeometry,
} from '../navigation/work-geometry.js';
import { handSlot } from '../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../inventory/capacity.js';
import { verifyItemRef } from '../inventory/item-ref.js';
import { occupiedByEntity } from '../placement-verifier.js';
import {
  compilePlacementSpec,
  isPlaceableBlockItem,
  isTransformToolItem,
  resolveItemToPlacementBlocks,
  resolveToolTransformSpec,
} from '../world/placement-spec.js';
import { check as checkSignal, error, isInteractiveBlock, isWindowBlock, wholeNotSent } from '../world/driver-helpers.js';
import {
  cancelHeldUse,
  computeLookAngles,
  sendBlockPlace,
  sendPositionLookSync,
  sendUseEntity,
  sendUseItem,
} from '../protocol/input-763.js';

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const MAX_HOLD_MS = 15_000;
const WORK_REACH = LIMITS.BUILD_SMALL_MAX_REACH;
const PORTAL_SCAN_LIMIT = 441;
export const SHIELD_WARMUP_MS = 250;

/**
 * Returns true if the session shield is raised AND has completed the MC 1.20.1 250ms (5-tick) warm-up.
 */
export function isShieldBlocking(session, now = Date.now()) {
  if (!session?.shieldRaised) return false;
  if (!Number.isFinite(session.shieldRaisedAt)) return true;
  const warmupMs = Number.isFinite(session.shieldWarmupMs) ? session.shieldWarmupMs : SHIELD_WARMUP_MS;
  return now - session.shieldRaisedAt >= warmupMs;
}
const INTERACTABLE_OBJECT_NAMES = new Set([
  'boat',
  'chest_boat',
  'minecart',
  'chest_minecart',
  'furnace_minecart',
  'hopper_minecart',
  'tnt_minecart',
  'command_block_minecart',
  'spawner_minecart',
  'item_frame',
  'glow_item_frame',
  'armor_stand',
  'leash_knot',
  'interaction',
]);

const NON_MOUNT_WINDOW_ENTITIES = new Set([
  'villager',
  'wandering_trader',
  'chest_minecart',
  'hopper_minecart',
]);
const MOUNTABLE_WINDOW_ENTITIES = new Set([
  'chest_boat',
  'horse',
  'donkey',
  'mule',
  'llama',
  'trader_llama',
  'camel',
]);

function blockWindowFamily(name) {
  if (!name) return null;
  if (name === 'chest' || name === 'trapped_chest' || name === 'ender_chest' || name === 'barrel') {
    return 'chest_9x';
  }
  if (name === 'shulker_box' || name.endsWith('_shulker_box')) return 'shulker_box';
  if (name === 'dispenser' || name === 'dropper') return 'generic_3x3';
  if (name === 'anvil' || name === 'chipped_anvil' || name === 'damaged_anvil') return 'anvil';
  if (name === 'crafting_table') return 'crafting';
  if (name === 'enchanting_table') return 'enchantment';
  if (name === 'cartography_table') return 'cartography';
  if (name === 'smithing_table') return 'smithing';
  return name;
}

function entityWindowFamily(name) {
  if (!name) return null;
  if (name === 'villager' || name === 'wandering_trader') return 'villager';
  if (name === 'chest_boat' || name === 'chest_minecart') return 'chest_9x';
  if (name === 'hopper_minecart') return 'hopper';
  if (
    name === 'horse' ||
    name === 'donkey' ||
    name === 'mule' ||
    name === 'llama' ||
    name === 'trader_llama' ||
    name === 'camel'
  ) {
    return 'horse';
  }
  return name;
}

function closeAmbiguousWindow(driver, bot, windowOpened) {
  const targetWin =
    bot?.currentWindow && (!windowOpened || bot.currentWindow.id === windowOpened.id)
      ? bot.currentWindow
      : null;
  const closed = targetWin ? driver.closeWindowSafely?.(driver.session, bot, targetWin) : false;
  if (!closed) {
    if (windowOpened?.id != null) {
      driver.closeAbandonedPacketWindow?.(driver.session, bot, windowOpened.id);
    }
    if (targetWin && bot.currentWindow === targetWin) {
      bot.currentWindow = null;
      driver.ledger?.close?.(targetWin);
    }
  }
}

async function prepareWindowOpenSafety(driver, op, { targetFamily, isSameTarget, timeoutMs }) {
  const s = driver.session;
  const { bot, epoch } = op;
  if (!s) return { ambiguousSameFamily: false, blockedResult: null };

  const prior = s.abandonedWindowOpen;
  if (!prior || prior.epoch !== epoch || Date.now() > prior.expiresAt) {
    if (prior && (prior.epoch !== epoch || Date.now() > prior.expiresAt)) {
      s.abandonedWindowOpen = null;
    }
    return { ambiguousSameFamily: false, blockedResult: null };
  }

  if (isSameTarget(prior)) {
    s.abandonedWindowOpen = null;
    s.closingOrphanWindow = null;
    return { ambiguousSameFamily: false, blockedResult: null };
  }

  if (prior.family != null && prior.family !== targetFamily) {
    return { ambiguousSameFamily: false, blockedResult: null };
  }

  // Different target of the same family while an earlier open is unresolved:
  // flush TCP order via _syncWindow before setting expectingWindowOpen = true.
  const syncBudget = Math.min(250, Math.max(0, timeoutMs));
  if (typeof bot?._syncWindow === 'function' && bot.inventory && syncBudget > 0) {
    const syncRes = await driver.syncWindowOnce(bot.inventory, op, syncBudget);
    if (bot.currentWindow) {
      return { ambiguousSameFamily: false, blockedResult: blocked('window_busy') };
    }
    if (!syncRes?.timedOut && !syncRes?.failed && !s.closingOrphanWindow) {
      s.abandonedWindowOpen = null;
      return { ambiguousSameFamily: false, blockedResult: null };
    }
  }

  return { ambiguousSameFamily: true, blockedResult: null };
}

function windowMatchesBlock(blockName, rawWindowType) {
  if (rawWindowType == null) return true;
  const winType = String(rawWindowType).replace(/^minecraft:/, '');
  if (!winType) return true;
  if (!blockName) return false;
  const family = blockWindowFamily(blockName);
  if (family === 'chest_9x') {
    return winType.startsWith('generic_9x') || winType === 'chest' || winType === 'container' || winType === blockName;
  }
  if (family === 'shulker_box') {
    return winType === 'shulker_box' || winType.startsWith('generic_9x');
  }
  if (family === 'generic_3x3') {
    return winType === 'generic_3x3' || winType === blockName;
  }
  if (family === 'anvil') return winType === 'anvil';
  return winType === family || winType === blockName;
}

function inspectChestWindowCapacity(bot, winOpened) {
  if (!winOpened) return { isDouble: false, explicitlySingle: false };
  const winType = typeof winOpened.type === 'string' ? winOpened.type.replace(/^minecraft:/, '') : null;
  const liveWin =
    bot?.currentWindow && (winOpened.id == null || bot.currentWindow.id === winOpened.id)
      ? bot.currentWindow
      : null;
  const invStart = liveWin?.inventoryStart;
  const slotCount = winOpened.slotCount;
  const explicitlySingle =
    winType === 'generic_9x3' ||
    (Number.isInteger(invStart) && invStart < 54) ||
    (Number.isInteger(slotCount) && slotCount < 90);
  const isDouble =
    winType === 'generic_9x6' ||
    (Number.isInteger(invStart) && invStart >= 54) ||
    (Number.isInteger(slotCount) && slotCount >= 90);
  return { isDouble, explicitlySingle };
}

function rawTerrainOf(driver) {
  return driver._rawTerrain?.() ?? driver.terrain();
}

function rawGeometryOf(driver) {
  return driver.geometry(rawTerrainOf(driver));
}

async function runWindowOpenTxn(
  driver,
  op,
  {
    isWindowOpen,
    targetFamily,
    isSameTarget,
    abandonedMeta,
    matchesExpectedWindow = null,
    timeoutMs,
    txnOpts,
    sendFn,
    partnerPos = null,
    resolvePartnerPos = null,
    onConfirmedWindowOpen = null,
  }
) {
  const { bot, epoch } = op;
  let ambiguousSameFamily = false;
  if (isWindowOpen) {
    const safety = await prepareWindowOpenSafety(driver, op, {
      targetFamily,
      isSameTarget,
      timeoutMs,
    });
    if (safety.blockedResult) return safety.blockedResult;
    ambiguousSameFamily = safety.ambiguousSameFamily;
    if (driver.session) driver.session.expectingWindowOpen = true;
  }
  let txn;
  try {
    txn = await driver.actionTxn.run(
      { ...txnOpts, mutationRecord: op.mutationRecord, softYieldSignal: txnOpts?.softYieldSignal ?? op.softYieldSignal ?? null },
      sendFn
    );
  } finally {
    if (isWindowOpen && driver.session) driver.session.expectingWindowOpen = false;
  }
  const winOpened = txn.observed?.windowOpened ?? null;
  if (
    isWindowOpen &&
    ambiguousSameFamily &&
    winOpened &&
    (!matchesExpectedWindow || matchesExpectedWindow(winOpened))
  ) {
    closeAmbiguousWindow(driver, bot, winOpened);
    if (driver.session) driver.session.abandonedWindowOpen = null;
    return normalizeUseResult({
      ...txn,
      window: null,
      status: 'unconfirmed',
      effects: FX.UNKNOWN,
      confirmed: false,
      reason: 'ambiguous_window_open',
    });
  }
  const effectivePartnerPos = winOpened
    ? (typeof resolvePartnerPos === 'function' ? resolvePartnerPos(winOpened) : partnerPos)
    : null;
  const windowResult = winOpened
    ? { ...winOpened, ...(effectivePartnerPos ? { partnerPos: { ...effectivePartnerPos } } : {}) }
    : null;
  const res = txnToUseResult(
    txn,
    { window: windowResult },
    { allowWindowNotOpened: isWindowOpen }
  );
  if (isWindowOpen && winOpened && res.effects === FX.CONFIRMED && driver.session) {
    onConfirmedWindowOpen?.(winOpened, effectivePartnerPos);
  }
  if (isWindowOpen && res.reason === 'window_not_opened' && driver.session) {
    driver.session.abandonedWindowOpen = {
      epoch,
      family: targetFamily,
      ...abandonedMeta,
      expiresAt: Date.now() + 2500,
    };
  }
  return res;
}

function emptyObserved() {
  return {
    changedBlocks: [],
    changedSlots: [],
    windowOpened: null,
    windowOpenPending: false,
    vitalsDelta: null,
    entityDelta: null,
    truncated: false,
  };
}

function normalizeUseResult(res) {
  return {
    observed: emptyObserved(),
    missingEvidence: [],
    fencedCells: [],
    ...res,
    confirmed: res.confirmed ?? res.effects === FX.CONFIRMED,
  };
}

function txnToUseResult(txn, extra = {}, { allowWindowNotOpened = false } = {}) {
  const isBlocked = txn.dispatch === 'notSent' || txn.status === 'blocked';
  if (txn.rejected === true || txn.reason === 'rejected_by_server') {
    return normalizeUseResult({
      ...txn,
      ...extra,
      status: 'blocked',
      dispatch: txn.dispatch ?? 'sent',
      effects: FX.CONFIRMED,
      confirmed: false,
      fencedCells: [],
      reason: 'rejected_by_server',
    });
  }
  if (!isBlocked && txn.observed?.windowOpenPending && !txn.observed?.windowOpened) {
    return normalizeUseResult({
      ...txn,
      ...extra,
      status: 'unconfirmed',
      effects: FX.UNKNOWN,
      confirmed: false,
      reason: 'window_open_pending',
    });
  }
  if (
    !isBlocked &&
    allowWindowNotOpened &&
    !txn.observed?.windowOpenPending &&
    !txn.observed?.windowOpened &&
    !txn.observed?.changedBlocks?.length &&
    !txn.observed?.changedSlots?.length &&
    !txn.observed?.vitalsDelta &&
    !txn.observed?.entityDelta
  ) {
    const unknown = txn.effects === FX.UNKNOWN;
    return normalizeUseResult({
      ...txn,
      ...extra,
      status: unknown ? 'unconfirmed' : 'blocked',
      dispatch: txn.dispatch ?? 'sent',
      effects: unknown ? FX.UNKNOWN : txn.effects,
      confirmed: false,
      ...(unknown ? {} : { fencedCells: [] }),
      reason: 'window_not_opened',
    });
  }
  const confirmed = !isBlocked && txn.effects === FX.CONFIRMED && txn.goalMet !== false;
  return normalizeUseResult({
    ...txn,
    ...extra,
    status: isBlocked ? 'blocked' : confirmed ? 'ok' : 'unconfirmed',
    confirmed,
  });
}

function blocked(reason, extra = {}) {
  return {
    status: 'blocked',
    dispatch: 'notSent',
    confirmed: false,
    effects: FX.CONFIRMED,
    observed: emptyObserved(),
    missingEvidence: [],
    fencedCells: [],
    reason,
    ...extra,
  };
}

function isInteractableEntity(entity) {
  if (!entity || typeof entity !== 'object' || entity.isValid === false) return false;
  if (INTERACTABLE_OBJECT_NAMES.has(entity.name)) return true;
  if (isNonCombatEntity(entity)) return false;
  return true;
}

function dedupeCells(cells) {
  const byKey = new Map();
  for (const p of cells) {
    if (!isFiniteIntPos(p)) continue;
    const k = key(p);
    if (!byKey.has(k)) byKey.set(k, { x: p.x, y: p.y, z: p.z });
  }
  return [...byKey.values()];
}

const TWO_TALL_PLACEABLES = new Set([
  'tall_grass',
  'large_fern',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'pitcher_plant',
  'armor_stand',
]);

/**
 * Converts Mineflayer radian yaw (`atan2(-dx, -dz)`: 0=north, pi=south, -pi/2=east, +pi/2=west)
 * into the nearest horizontal cardinal facing.
 */
function yawToHorizontalFacing(yaw) {
  if (!Number.isFinite(yaw)) return 'north';
  const dx = -Math.sin(yaw);
  const dz = -Math.cos(yaw);
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz <= 0 ? 'north' : 'south';
}

function needsFacingCheck(data, blockName, spec = null) {
  if (spec?.footprint?.some((f) => f.expectedProps && ('facing' in f.expectedProps || 'rotation' in f.expectedProps))) {
    return true;
  }
  const states = data?.blocksByName?.[blockName]?.states;
  if (Array.isArray(states)) {
    return states.some((s) => s.name === 'facing' || s.name === 'horizontal_facing' || s.name === 'rotation');
  }
  return Boolean(
    blockName &&
      /_(bed|door|trapdoor|stairs|chest|furnace|smoker|gate|anvil|banner|skull|head|sign|terracotta|repeater|comparator|observer|piston|dispenser|dropper|hopper|lectern|loom|beehive|bee_nest|stonecutter|grindstone)$/.test(
        blockName
      )
  );
}

function resolvePlaceableFootprint(terrain, bot, adjPlacePos, heldName, { yawHint, data = null } = {}) {
  const effectiveYaw = Number.isFinite(yawHint) ? yawHint : (bot.entity?.yaw ?? 0);
  const rawFacing = yawToHorizontalFacing(effectiveYaw);
  const candidates = resolveItemToPlacementBlocks(data, heldName);
  const blockName = candidates[0] ?? heldName;
  try {
    const props = blockName.endsWith('_bed')
      ? { facing: rawFacing }
      : {};
    const spec = compilePlacementSpec(terrain, { pos: adjPlacePos, block: blockName, props });
    const plannedFacing = needsFacingCheck(data, blockName, spec) ? rawFacing : null;
    return { cells: spec.footprint.map((f) => f.pos), spec, plannedFacing };
  } catch {
    const plannedFacing = needsFacingCheck(data, blockName, null) ? rawFacing : null;
    if (TWO_TALL_PLACEABLES.has(blockName)) {
      return { cells: [adjPlacePos, offset(adjPlacePos, 0, 1, 0)], spec: null, plannedFacing };
    }
    return { cells: [adjPlacePos], spec: null, plannedFacing };
  }
}

function findOccupiedFootprintCell(driver, footprint) {
  for (const fp of footprint) {
    const states = fp.allowedStateIds?.length
      ? [...fp.allowedStateIds].map((stateId) => ({ stateId }))
      : fp.expectedStates.map((name) => ({ name, properties: fp.expectedProps }));
    if (states.some((s) => occupiedByEntity(driver, fp.pos, s))) return fp.pos;
  }
  return null;
}

function sameCell(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
}

function isAirName(name) {
  return AIR_NAMES.has(name);
}

function hasUnbreaking(item) {
  if (!item) return false;
  if (Array.isArray(item.enchants)) {
    return item.enchants.some((e) => String(e?.name ?? e?.id ?? '').includes('unbreaking'));
  }
  const list = item.nbt?.value?.Enchantments?.value?.value;
  if (Array.isArray(list)) {
    return list.some((e) => String(e?.id?.value ?? e?.id ?? '').includes('unbreaking'));
  }
  return false;
}

function matchesProps(expected, actual) {
  if (!expected) return true;
  for (const [k, v] of Object.entries(expected)) {
    if (actual?.[k] !== v) return false;
  }
  return true;
}

function dispatchSyncOrAsync(op, fn) {
  op.guard();
  const wasDispatched = Boolean(op._dispatched);
  op._dispatched = true;
  op.markDispatched?.();
  const result = fn();
  if (result === false) {
    if (!wasDispatched) op._dispatched = false;
  } else {
    op.markFirstInput?.();
    op.mutationRecord?.markInput?.();
  }
  return result;
}

function isFiniteIntPos(p) {
  return Boolean(p && ['x', 'y', 'z'].every((k) => Number.isSafeInteger(p[k])));
}

function eyePosOf(bot) {
  const p = bot.entity.position;
  return { x: p.x, y: p.y + (bot.entity.eyeHeight ?? 1.62), z: p.z };
}

function isUnitNormal(n) {
  return Boolean(n && isFiniteIntPos(n) && Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z) === 1);
}

function isPointInVoxel(pt, voxel, eps = 1e-3) {
  if (!pt || !voxel) return false;
  return ['x', 'y', 'z'].every(
    (k) => Number.isFinite(pt[k]) && pt[k] >= voxel[k] - eps && pt[k] <= voxel[k] + 1 + eps
  );
}

function shapeUnionBounds(shapes) {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    return { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const s of shapes) {
    if (s[0] < minX) minX = s[0];
    if (s[1] < minY) minY = s[1];
    if (s[2] < minZ) minZ = s[2];
    if (s[3] > maxX) maxX = s[3];
    if (s[4] > maxY) maxY = s[4];
    if (s[5] > maxZ) maxZ = s[5];
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

function resolveBlockHit(driver, bot, targetPos, aim = {}, { sneak = false } = {}) {
  if (aim?.normal !== undefined) {
    if (!isFiniteIntPos(aim.normal) || !isUnitNormal(aim.normal)) return null;
  }
  const pose = bot?.entity?.position
    ? WorldGeometry.pose(bot.entity, { sneak })
    : driver.workPose();
  const hitOpts = {
    ...(aim?.normal && { normal: aim.normal }),
    ...(aim?.cursor && { delta: aim.cursor }),
    sneak,
  };
  return rawGeometryOf(driver).hit('use', pose, targetPos, hitOpts);
}

/**
 * Flood-fills an enclosed air/fire cavity bounded by obsidian in XY or ZY plane
 * to compute the exact nether portal interior footprint before igniting.
 */
function detectNetherPortalInterior(terrain, start) {
  const startBlock = terrain.at(start);
  if (!startBlock.loaded || (!startBlock.isAir && startBlock.name !== 'fire')) return null;

  for (const axes of [
    [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]],
    [[0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]],
  ]) {
    const queue = [start];
    const visited = new Map([[key(start), start]]);
    let enclosed = true;
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i];
      for (const [dx, dy, dz] of axes) {
        const next = offset(cur, dx, dy, dz);
        const nk = key(next);
        if (visited.has(nk)) continue;
        const nb = terrain.at(next);
        if (!nb.loaded) {
          enclosed = false;
          break;
        }
        if (nb.name === 'obsidian') continue;
        if (nb.isAir || nb.name === 'fire' || nb.name === 'nether_portal') {
          visited.set(nk, next);
          if (visited.size > PORTAL_SCAN_LIMIT) {
            enclosed = false;
            break;
          }
          queue.push(next);
          continue;
        }
        enclosed = false;
        break;
      }
      if (!enclosed) break;
    }
    if (enclosed && visited.size >= 6) {
      return [...visited.values()];
    }
  }
  return null;
}

function authorizeCells(driver, policy, profileName, dimension, cells, { bufferRadius = 1, cache = null, skipCache = false } = {}) {
  for (const pos of cells) {
    const k = key(pos);
    const cacheKey = `${k}:${bufferRadius}`;
    if (!skipCache && (cache?.has(cacheKey) || (bufferRadius === 0 && cache?.has(`${k}:1`)))) continue;
    if (driver.isProtectedCell?.(pos, dimension)) {
      return blocked('protected_region', { pos });
    }
    const verdict = policy.checkUse({ worldProfile: profileName, dimension, pos, bufferRadius });
    if (!verdict.allowed) {
      return blocked(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
        pos,
        message: verdict.reason,
      });
    }
    cache?.add(cacheKey);
    if (bufferRadius === 1) cache?.add(`${k}:0`);
  }
  return null;
}

function authorizeWriteCells(
  driver,
  policy,
  profileName,
  dimension,
  terrain,
  cells,
  { action = 'place', allowOverwrite = false, isEmpty = null, useCache = null, writeCache = null } = {}
) {
  const useDenied = authorizeCells(driver, policy, profileName, dimension, cells, { bufferRadius: 1, cache: useCache });
  if (useDenied) return useDenied;
  for (const pos of cells) {
    const k = `${action}:${allowOverwrite ? 1 : 0}:${key(pos)}`;
    if (!isEmpty && writeCache?.has(k)) continue;
    const b = terrain.at(pos);
    const isTargetEmpty = isEmpty ? Boolean(isEmpty(b, pos)) : Boolean(b.isReplaceable ?? b.isAir);
    const verdict = policy.checkWrite({
      action,
      worldProfile: profileName,
      dimension,
      pos,
      isTargetEmpty,
      allowOverwrite,
    });
    if (!verdict.allowed) {
      return blocked(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
        pos,
        message: verdict.reason,
      });
    }
    if (!isEmpty) writeCache?.add(k);
  }
  return null;
}

const CHEST_PARTNER_OFFSETS = Object.freeze({
  north: Object.freeze({ left: [1, 0, 0], right: [-1, 0, 0] }),
  south: Object.freeze({ left: [-1, 0, 0], right: [1, 0, 0] }),
  west: Object.freeze({ left: [0, 0, -1], right: [0, 0, 1] }),
  east: Object.freeze({ left: [0, 0, 1], right: [0, 0, -1] }),
});

function doubleChestPartnerPos(driver, pos, topBlock) {
  const name = topBlock?.name;
  if (name !== 'chest' && name !== 'trapped_chest') return null;
  const raw = driver.rawBlock?.(pos);
  let props =
    topBlock?.getProperties?.() ??
    topBlock?.properties ??
    raw?.getProperties?.() ??
    raw?.properties ??
    null;
  if (
    (!props?.type || props.type === 'single') &&
    Number.isInteger(raw?.metadata) &&
    !raw?.properties &&
    !Number.isInteger(raw?.stateId)
  ) {
    const def = driver.data?.blocksByName?.[name];
    if (def && Number.isInteger(def.minStateId)) {
      const sid = def.minStateId + raw.metadata;
      if (sid <= def.maxStateId) props = blockProperties(def, sid);
    }
  }
  const type = props?.type;
  const facing = props?.facing;
  if (type !== 'left' && type !== 'right') return null;
  const delta = CHEST_PARTNER_OFFSETS[facing]?.[type];
  return delta ? offset(pos, delta[0], delta[1], delta[2]) : null;
}

function buildApproachLeash(bot, targetPos) {
  const pos = targetPos ?? bot?.entity?.position;
  if (!pos) return undefined;
  const dist = bot?.entity?.position ? distance(bot.entity.position, pos) : 0;
  return {
    pos: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 },
    radius: Math.max(16, Math.ceil(dist) + 12),
  };
}

async function tryApproachUse(driver, op, goal, approachTimeoutMs, { targetPos = null, normal = null } = {}) {
  if (typeof driver.runNavigation !== 'function' || !goal) return false;
  if (targetPos && !hasExposedSurface(rawTerrainOf(driver), targetPos, { normal, eye: eyePosOf(op.bot) })) {
    return false;
  }
  const searchTimeoutMs = Math.min(700, approachTimeoutMs);
  try {
    const nav = await driver.runNavigation(
      goal,
      { mode: 'safe', maxBreak: 0, maxPlace: 0, searchTimeoutMs },
      { ...op, timeoutMs: approachTimeoutMs }
    );
    op.guard();
    return Boolean(nav?.reached);
  } catch (err) {
    op.guard();
    if (err?.code === E.NO_PATH || err?.code === E.TIMEOUT || err?.code === E.OUT_OF_REACH) {
      return false;
    }
    throw err;
  }
}

function setSessionShieldState(driver, raised, now = Date.now()) {
  if (!driver?.session) return;
  driver.session.shieldRaised = Boolean(raised);
  driver.session.shieldWarmupMs = SHIELD_WARMUP_MS;
  driver.session.shieldRaisedAt = raised ? now : null;
}

function resolveAimPointFromArgs(bot, aim = {}, data = null) {
  if (aim.point) return aim.point;
  if (isFiniteIntPos(aim.pos)) return offset(aim.pos, 0.5, 0.5, 0.5);
  if (Number.isSafeInteger(aim.entityId)) {
    const liveTarget = bot?.entities?.[aim.entityId];
    if (liveTarget && liveTarget.isValid !== false && liveTarget.position) {
      if (
        liveTarget.name === 'creeper' &&
        !isCreeperFusing(liveTarget, data) &&
        distance(bot.entity.position, liveTarget.position) > 6.5
      ) {
        return null;
      }
      const eyeY = liveTarget.eyeHeight ?? (liveTarget.height ?? 1.8) * 0.85;
      return offset(liveTarget.position, 0, eyeY, 0);
    }
  }
  return null;
}

function resolveHeldSnapshotItem(heldName, ledgerHeld, liveHeld) {
  if (!heldName && !ledgerHeld && !liveHeld) return null;
  return {
    ...(liveHeld && typeof liveHeld === 'object' ? liveHeld : null),
    ...(ledgerHeld && typeof ledgerHeld === 'object' ? ledgerHeld : null),
    name: heldName ?? ledgerHeld?.name ?? liveHeld?.name ?? null,
    nbt: ledgerHeld?.nbt ?? liveHeld?.nbt ?? null,
    enchants: liveHeld?.enchants ?? ledgerHeld?.enchants ?? null,
  };
}

function recordFiredShot(driver, bot, op, { weaponName, item, targetId = null, targetUuid = null, multishot = false } = {}) {
  const s = driver?.session;
  if (!s) return null;
  const shooterEntityId = bot?.entity?.id ?? null;
  if (!s.shotTracker) {
    s.shotTracker = new ProjectileShotTracker({ epoch: op.epoch, shooterEntityId });
  } else if (s.shotTracker.epoch !== op.epoch) {
    s.shotTracker.setEpoch(op.epoch);
  }
  if (s.shotTracker.shooterEntityId == null && shooterEntityId != null) {
    s.shotTracker.shooterEntityId = shooterEntityId;
  }
  const projName = weaponName === 'crossbow' ? (readCrossbowProjectileName(item) ?? 'arrow') : 'arrow';
  const shot = s.shotTracker.recordShot({
    epoch: op.epoch,
    shooterEntityId,
    targetId,
    targetUuid,
    projectileName: projName,
    weaponName,
    multishot,
  });
  if (s.combat?.tracker && typeof s.combat.tracker.recordShot === 'function') {
    s.combat.tracker.recordShot({
      epoch: op.epoch,
      shooterEntityId,
      targetId,
      targetUuid,
      projectileName: projName,
      weaponName,
      multishot,
    });
  }
  return shot;
}

async function lookAtSyncOrWire(driver, op, point) {
  const { bot } = op;
  if (typeof bot?._client?.write === 'function') {
    const { yaw, pitch } = computeLookAngles(eyePosOf(bot), point);
    sendPositionLookSync(bot, {
      position: bot.entity.position,
      yaw,
      pitch,
      onGround: bot.entity.onGround === true,
    });
    return;
  }
  await driver.aimOnWire(point, op);
}

async function lookYawPitchSyncOrWire(driver, op, yaw, pitch) {
  const { bot } = op;
  if (typeof bot?._client?.write === 'function') {
    sendPositionLookSync(bot, {
      position: bot.entity.position,
      yaw,
      pitch,
      onGround: bot.entity.onGround === true,
    });
    return;
  }
  const eye = eyePosOf(bot);
  const cosP = Math.cos(pitch);
  const targetPt = {
    x: eye.x - Math.sin(yaw) * cosP * 4,
    y: eye.y + Math.sin(pitch) * 4,
    z: eye.z - Math.cos(yaw) * cosP * 4,
  };
  await driver.aimOnWire(targetPt, op, { yawHint: yaw, pitchHint: pitch });
}

async function executeProjectileShot(
  driver,
  op,
  { heldName, heldItem, activeSlot, handWire, aim, holdMs, timeoutMs, terrain, authUse, isTapLoadedCrossbow = false }
) {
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
  const denied = authUse([guardCell]);
  if (denied) return denied;

  if (!loadedCrossbow && !hasAvailableAmmo(bot, driver.ledger, { weaponName: heldName, item: heldItem })) {
    return blocked('missing_ammo');
  }

  const readLatestItem = () => {
    const lItem = activeSlot != null ? driver.ledger.item(activeSlot) : null;
    const bItem = handWire === 1 ? bot.inventory?.slots?.[OFFHAND_SLOT] : bot.heldItem;
    return resolveHeldSnapshotItem(heldName, lItem, bItem);
  };

  const evaluateAimAndSafety = (chargeMs, currentItem) => {
    let target = null;
    let targetPos = null;
    let targetVelocity = null;
    let targetWidth = 0.6;
    let targetHeight = 1.8;
    let targetOnGround = true;

    if (Number.isSafeInteger(aim.entityId)) {
      target = bot.entities?.[aim.entityId] ?? null;
      if (!target || target.isValid === false || !target.position) {
        return { blockedRes: blocked('target_changed') };
      }
      if (isPlayerEntity(target)) {
        return { playerError: wholeNotSent(new ContractError(E.POLICY_DENIED, 'Players are never valid combat targets.')) };
      }
      targetPos = target.position;
      targetVelocity = target.velocity ?? null;
      targetWidth = Number.isFinite(target.width) && target.width > 0 ? target.width : 0.6;
      targetHeight = Number.isFinite(target.height) && target.height > 0 ? target.height : 1.8;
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
      });
      if (sol.blockedByPlayer) {
        return { playerError: new ContractError(E.POLICY_DENIED, 'Player in bow line of fire.') };
      }
      if (sol.obstructed) {
        return { blockedRes: blocked('line_of_fire_blocked') };
      }
      return { target, plan: sol, multishot, speed, gravity };
    }

    const yaw = Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
    const pitch = Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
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

  const holdState = {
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
          bot.deactivateItem?.();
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
        bot.deactivateItem?.();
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
    bot.deactivateItem?.();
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
  } catch (err) {
    if (err?.name === 'AbortError' || signal.aborted) {
      throw signal.reason instanceof ContractError ? signal.reason : error(E.INTERRUPTED, 'Held use interrupted.');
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
        bot.deactivateItem?.();
      }
    }
  }
}

/**
 * Executes a unified vanilla MC 1.20.1 player right-click (`mc.use` core).
 */
export async function executeUse(driver, args = {}, ctx = {}) {
  const via = args.via;
  if (!['held', 'block', 'entity'].includes(via)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "via" must be held, block, or entity.'));
  }
  const hand = args.hand ?? 'main';
  if (!['main', 'off'].includes(hand)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "hand" must be main or off.'));
  }
  const explicitPosture = args.posture != null;
  if (args.posture !== undefined && !['stand', 'sneak'].includes(args.posture)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "posture" must be stand or sneak.'));
  }
  const posture = args.posture ?? 'stand';
  const gesture = args.gesture ?? 'tap';
  if (!['tap', 'hold', 'release', 'cancel', 'fire'].includes(gesture)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "gesture" must be tap, hold, release, cancel, or fire.'));
  }
  const holdMs = args.holdMs ?? 0;
  if (!Number.isSafeInteger(holdMs) || holdMs < 0 || holdMs > MAX_HOLD_MS) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Param "holdMs" must be an integer 0..${MAX_HOLD_MS}.`));
  }
  const timeoutMs = args.timeoutMs ?? 1500;
  const approachTimeoutMs = Math.max(4000, Math.min(15_000, args.timeoutMs ?? 10_000));
  const handWire = hand === 'off' ? 1 : 0;
  const aim = args.aim ?? {};
  const want = args.want ?? {};

  return driver.operation(ctx, async (op) => {
    const { bot, guard, signal, epoch } = op;
    const autoApproach = args.autoApproach === true && !op.isReflex;
    const dimension = bot.game?.dimension ?? 'overworld';
    const policy = driver.navigationPort?.blockPolicy ?? driver.blockPolicy;
    const profileName = driver.navigationPort?.profile ?? driver.profile?.name;
    const terrain = rawTerrainOf(driver);
    const useAuthCache = new Set();
    const writeAuthCache = new Set();
    const authUse = (cells, opts = {}) =>
      authorizeCells(driver, policy, profileName, dimension, cells, { ...opts, skipCache: opts.skipCache === true, cache: useAuthCache });
    const authWrite = (cells, opts = {}) =>
      authorizeWriteCells(driver, policy, profileName, dimension, terrain, cells, {
        ...opts,
        useCache: useAuthCache,
        writeCache: writeAuthCache,
      });

    if (gesture !== 'release' && gesture !== 'cancel' && bot.currentWindow) {
      return blocked('window_busy');
    }

    let prepMutated = false;
    if (Array.isArray(args.prep) && args.prep.length > 0 && typeof driver.executePrepSteps === 'function') {
      const prepRes = await driver.executePrepSteps(op, args.prep);
      prepMutated = Boolean(prepRes.mutated);
      if (!prepRes.ok) {
        return {
          status: prepRes.status,
          dispatch: prepRes.dispatch,
          effects: prepRes.effects,
          confirmed: false,
          observed: emptyObserved(),
          missingEvidence: [prepRes.reason],
          fencedCells: [],
          reason: prepRes.reason,
          prepFailedStep: prepRes.prepFailedStep,
        };
      }
    }

    const activeSlot = handWire === 1 ? OFFHAND_SLOT : handSlot(bot);
    const ledgerHeld = activeSlot != null ? driver.ledger.item(activeSlot) : null;
    const liveHeld = handWire === 1 ? bot.inventory?.slots?.[OFFHAND_SLOT] : bot.heldItem;
    const heldName = ledgerHeld?.name ?? liveHeld?.name ?? null;
    const heldItemSnapshot = resolveHeldSnapshotItem(heldName, ledgerHeld, liveHeld);
    if (args.itemRef !== undefined) {
      const refCheck = verifyItemRef(args.itemRef, ledgerHeld ?? liveHeld, {
        epoch,
        containerRev: driver.ledger.seq,
        windowId: 0,
        slot: activeSlot,
        registryData: driver.data,
      });
      if (!refCheck.ok) {
        return prepMutated
          ? { status: 'blocked', dispatch: 'sent', effects: FX.PARTIAL, confirmed: false, observed: emptyObserved(), missingEvidence: [refCheck.reason], fencedCells: [], reason: refCheck.reason }
          : blocked(refCheck.reason);
      }
    }
    if (args.held !== undefined && args.held !== heldName) {
      return prepMutated
        ? { status: 'blocked', dispatch: 'sent', effects: FX.PARTIAL, confirmed: false, observed: emptyObserved(), missingEvidence: ['held_item_mismatch'], fencedCells: [], reason: 'held_item_mismatch' }
        : blocked('held_item_mismatch');
    }

    // Release stale raised shield before non-shield actions (edible/bow/bucket/block/entity).
    const keepingShieldHold = via === 'held' && gesture === 'hold' && heldName === 'shield';
    if (
      gesture !== 'release' &&
      gesture !== 'cancel' &&
      !keepingShieldHold &&
      driver.session?.shieldRaised
    ) {
      if (driver._activeHold?.itemName === 'shield') driver._activeHold = null;
      bot.deactivateItem?.();
      setSessionShieldState(driver, false);
    }

    // 1. Held release / cancel / fire / bounded hold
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
      const holdState = {
        epoch,
        hand: handWire,
        slot: activeSlot,
        itemName: heldName,
        isBow,
        quickBarSlot: bot.quickBarSlot,
      };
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

      if (isEdible) {
        driver._activeHold = holdState;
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
              match: (obs) => {
                const consumed = obs.changedSlots.some(
                  (s) =>
                    s.slot === activeSlot &&
                    s.before?.name === heldName &&
                    (s.countDelta === -1 || (s.transformed && s.after?.name !== heldName))
                );
                const foodOk = !ALWAYS_EDIBLE_FOODS.has(heldName)
                  ? obs.vitalsDelta?.foodAfter > obs.vitalsDelta?.foodBefore
                  : true;
                if (consumed && foodOk) return true;
                const missing = [];
                if (!consumed) missing.push('food_consume_receipt');
                if (!foodOk) missing.push('food_vitals_receipt');
                return { matched: false, missing };
              },
            },
            () => dispatchSyncOrAsync(op, () => sendUseItem(bot, { hand: handWire, instant: false }))
          );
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
      } catch (err) {
        if (err?.name === 'AbortError' || signal.aborted) {
          throw signal.reason instanceof ContractError ? signal.reason : error(E.INTERRUPTED, 'Held use interrupted.');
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
      const isPour = (heldName === 'water_bucket' || heldName === 'lava_bucket') && targetCell != null;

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
            const tryPourRay = (pt) => {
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
                const plane = (axis, n) => targetCell[axis] + (n > 0 ? 0 : n < 0 ? 1 : 0.5);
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
        } else if (aimPoint && distance(eye, aimPoint) > WORK_REACH) {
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
          isEmpty: (b) => {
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
          beforeBlock?.name === 'lava' || beforeBlock?.name === 'flowing_lava'
            ? 'lava_bucket'
            : beforeBlock?.name === 'water' || beforeBlock?.name === 'flowing_water' || beforeBlock?.properties?.waterlogged
              ? 'water_bucket'
              : null;
        match = (obs) => {
          const worldOk = obs.changedBlocks.some(
            (b) =>
              sameCell(b.pos, targetCell) &&
              (isAirName(b.afterState) || (beforeBlock?.properties?.waterlogged === true && b.properties?.waterlogged === false))
          );
          const isExpectedFull = (name) =>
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
          const missing = [];
          if (!worldOk) missing.push('fluid_source_block');
          if (!slotOk) missing.push('bucket_slot_receipt');
          return { matched: false, missing };
        };
      } else if (isPour) {
        const writeAt = pourCell ?? targetCell;
        writeCells = [writeAt];
        const expectedFluid = heldName === 'water_bucket' ? 'water' : 'lava';
        const isLavaSource = beforeBlock?.name === 'lava' && Number(beforeBlock.properties?.level ?? 0) === 0;
        const isFlowingLava =
          beforeBlock?.name === 'flowing_lava' ||
          (beforeBlock?.name === 'lava' && Number(beforeBlock.properties?.level ?? 0) > 0);
        match = (obs) => {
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

    // 3. Entity interaction (`via === 'entity'`)
    if (via === 'entity') {
      if (!Number.isSafeInteger(aim.entityId)) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Entity use requires integer aim.entityId.'));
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
          isSameTarget: (prior) => prior.entityId != null && prior.entityId === entity.id,
          abandonedMeta: { entityId: entity.id },
          timeoutMs,
          txnOpts: {
            epoch,
            dimension,
            signal,
            guard,
            writeCells: [],
            watchSlots: activeSlot != null ? [activeSlot] : [],
            match: want.window ? (obs) => Boolean(obs.windowOpened) : null,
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
      } catch (err) {
        if (err?.details?.dispatch === 'notSent' && err.details?.blockedResult) return err.details.blockedResult;
        if (err?.details?.dispatch === 'notSent' && err.code === E.OUT_OF_REACH) return blocked('out_of_reach');
        throw err;
      } finally {
        if (sneaking) bot.setControlState?.('sneak', false);
      }
    }

    // 4. Block right-click (`via === 'block'`)
    if (!isFiniteIntPos(aim.pos)) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Block use requires integer aim.pos.'));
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
      if (isToolTransformWithWantBlock && topBlock?.loaded) {
        if (aim.normal !== undefined && !isUnitNormal(aim.normal)) {
          return blocked('aim_mismatch');
        }
        const previewTransform = !isInteractiveBlock(topBlock.name)
          ? resolveToolTransformSpec(heldName, topBlock.name, want.block)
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
      if (want.block && !isToolTransformWithWantBlock) {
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
        const fpCells = spec.footprint.map((f) => f.pos);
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
        if ((needsSturdySupport || spec.kind === 'crop') && fpCells.some((c) => {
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

        const effectiveAllowSupport = (target, support) => {
          if (!spec.allowSupport(target, support)) return false;
          if (hasExplicitNormal && !spec.inPlaceMerge && !sameCell(support, targetPos)) return false;
          if (!needsSturdySupport) return true;
          const n = { x: target.x - support.x, y: target.y - support.y, z: target.z - support.z };
          return hasSturdySupport(terrain.at(support), n);
        };
        const explicitAcceptHit = (hasExplicitNormal && !spec.inPlaceMerge)
          ? (cand) => sameCell(cand.support, targetPos) && sameCell(cand.normal, aim.normal)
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

        const tryPlaceHit = (sneakFlag, jumpFlag) => {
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
          const lockSameFace = (c) => sameCell(c.support, hit.support) && sameCell(c.normal, hit.normal);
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
        if (hit.support && !sameCell(hit.support, targetPos) && !fpCells.some((c) => sameCell(c, hit.support))) {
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
                  : (cand) => sameCell(cand.support, hit.support) && sameCell(cand.normal, hit.normal);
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
                const isValidWitness = (cand) => Boolean(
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
            match: (obs) => {
              const allBlocks = spec.footprint.every((fp) =>
                obs.changedBlocks.some(
                  (b) =>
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
            match: (obs) => {
              const worldOk = expectPortal
                ? portalCells.every((pc) => obs.changedBlocks.some((b) => sameCell(b.pos, pc) && b.afterState === 'nether_portal'))
                : obs.changedBlocks.some(
                    (b) =>
                      (sameCell(b.pos, ignitePos) && (b.afterState === 'fire' || b.afterState === 'nether_portal')) ||
                      (sameCell(b.pos, targetPos) && b.properties?.lit === true)
                  );
              const itemOk =
                heldName === 'fire_charge'
                  ? obs.changedSlots.some((s) => s.slot === activeSlot && s.before?.name === 'fire_charge' && s.countDelta === -1)
                  : unbreaking ||
                    obs.changedSlots.some(
                      (s) =>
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

      const findPlaceableOccupant = (cells, spec) =>
        spec
          ? findOccupiedFootprintCell(driver, spec.footprint)
          : driver.data?.blocksByName?.[heldName]
            ? cells.find((c) => occupiedByEntity(driver, c, { name: heldName })) ?? null
            : null;
      let placeCells = [];
      let genericSpec = null;
      let plannedFacing = null;
      let adjPlacePos = null;
      let isGenericBlockPlace = false;
      let expectedPlacedBlocks = [];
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

      const writeCells = (isWindowOpen || isNonMutatingProbe)
        ? []
        : doorParts
          ? doorParts.map((d) => d.pos)
          : isGenericBlockPlace
            ? [...placeCells]
            : [targetPos];
      const watchCells = (isWindowOpen || isGenericBlockPlace || isNonMutatingProbe) ? [targetPos] : [];
      const orientationIndependentPlace = isGenericBlockPlace && !needsFacingCheck(driver.data, genericSpec?.block ?? heldName, genericSpec);

      let toggleMatch = null;
      if (isSimpleToggle) {
        const bp = liveBlock.properties ?? {};
        if (isDoor || (bName.endsWith('_trapdoor') && bName !== 'iron_trapdoor') || bName.endsWith('_fence_gate')) {
          const prev = bp.open;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (prev !== undefined ? b.properties?.open === !prev : typeof b.properties?.open === 'boolean')
          );
        } else if (bName === 'lever') {
          const prev = bp.powered;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (prev !== undefined ? b.properties?.powered === !prev : typeof b.properties?.powered === 'boolean')
          );
        } else if (bName.endsWith('_button')) {
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && b.properties?.powered === true
          );
        } else if (bName === 'repeater') {
          const prevDelay = bp.delay;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (prevDelay != null ? b.properties?.delay === (prevDelay % 4) + 1 : b.properties?.delay != null)
          );
        } else if (bName === 'comparator') {
          const prevMode = bp.mode;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (prevMode ? b.properties?.mode === (prevMode === 'compare' ? 'subtract' : 'compare') : b.properties?.mode != null)
          );
        } else if (bName === 'daylight_detector') {
          const prevInv = bp.inverted;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (prevInv !== undefined ? b.properties?.inverted === !prevInv : typeof b.properties?.inverted === 'boolean')
          );
        } else if (bName === 'composter') {
          const prevLvl = bp.level;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (prevLvl != null ? b.properties?.level !== prevLvl : typeof b.properties?.level === 'number')
          );
        } else if (bName === 'cake' || bName.endsWith('_candle_cake')) {
          const prevBites = bp.bites;
          toggleMatch = (obs) => obs.changedBlocks.some((b) =>
            sameCell(b.pos, targetPos) && (
              isAirName(b.afterState) ||
              b.afterState === 'cake' ||
              (prevBites != null ? b.properties?.bites > prevBites : typeof b.properties?.bites === 'number')
            )
          );
        }
      }

      const match = want.window
        ? (obs) => {
            if (!obs.windowOpened) return { matched: false, missing: ['window_open_receipt'] };
            if (isWindowOpen && !windowMatchesBlock(liveBlock.name, obs.windowOpened.type)) {
              return { matched: false, missing: ['window_type_mismatch'] };
            }
            return true;
          }
        : want.targetProps
          ? (obs) =>
              writeCells.every((c) =>
                obs.changedBlocks.some((b) => sameCell(b.pos, c) && matchesProps(want.targetProps, b.properties))
              )
          : isGenericBlockPlace
            ? (obs) => {
                const blockOk = genericSpec
                  ? genericSpec.footprint.every((fp) =>
                      obs.changedBlocks.some(
                        (b) => sameCell(b.pos, fp.pos) && fp.expectedStates.includes(b.afterState)
                      )
                    )
                  : placeCells.every((c) =>
                      obs.changedBlocks.some((b) => sameCell(b.pos, c) && expectedPlacedBlocks.includes(b.afterState))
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
                : null;

      const abortPreSend = (code, message, blockedResult) => {
        throw new ContractError(code, message, {
          details: { dispatch: 'notSent', blockedResult },
        });
      };

      let activeHit = hit;
      let liveChestPartner = chestPartner;
      let authorizedChestPartner = null;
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
      const verifyDoubleChestPartner = (winOpened) => {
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
        ? (pkt) => pkt.stateId === liveBlock.stateId
        : undefined;
      return await runWindowOpenTxn(driver, op, {
        isWindowOpen,
        targetFamily: blockWindowFamily(liveBlock.name),
        isSameTarget: (prior) => Boolean(prior.pos && sameCell(prior.pos, targetPos)),
        abandonedMeta: { pos: { ...targetPos } },
        matchesExpectedWindow: (winOpened) => windowMatchesBlock(liveBlock.name, winOpened.type),
        timeoutMs,
        resolvePartnerPos: (winOpened) => verifyDoubleChestPartner(winOpened).partner,
        txnOpts: {
          epoch,
          dimension,
          signal,
          guard,
          writeCells,
          watchCells,
          watchSlots: activeSlot != null ? [activeSlot] : [],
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
                E.BLOCK_CHANGED ?? E.BAD_ARGUMENT,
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
                  postFootprint.cells.some((c, idx) => !sameCell(c, placeCells[idx]));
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
        onConfirmedWindowOpen: (winOpened, effectivePartnerPos) => {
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
    } catch (err) {
      checkSignal(signal);
      if (err?.details?.dispatch === 'notSent' && err.details?.blockedResult) return err.details.blockedResult;
      if (err?.details?.dispatch === 'notSent' && err.code === E.OUT_OF_REACH) return blocked('out_of_reach');
      throw err;
    } finally {
      if (sneaking) bot.setControlState?.('sneak', false);
    }
  },'mc.use',args.aim?.pos);
}
