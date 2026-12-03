import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, LIMITS, isAirBlockName } from '../../../contracts/index.js';
import { isNonCombatEntity } from '../../../policy/index.js';
import { deriveOperationContext } from '../../action-txn.js';
import { isCreeperFusing } from '../../combat/targeting.js';
import { ProjectileShotTracker, readCrossbowProjectileName } from '../../combat/projectile-763.js';
import { blockProperties, cell, distance, key, offset } from '../../navigation/terrain.js';
import { WorldGeometry, hasExposedSurface, raycastFirstHit } from '../../navigation/work-geometry.js';
import { occupiedByEntity } from '../../placement-verifier.js';
import { compilePlacementSpec, resolveItemToPlacementBlocks } from '../../world/placement-spec.js';
import { computeLookAngles, sendPositionLookSync } from '../../protocol/input-763.js';

export const DRINKABLE_CONSUMABLES = new Set(['potion', 'milk_bucket', 'honey_bottle']);
export const MAX_HOLD_MS = 15_000;
export const WORK_REACH = LIMITS.BUILD_SMALL_MAX_REACH;
export const PORTAL_SCAN_LIMIT = 441;
export const SHIELD_WARMUP_MS = 250;

export function isToggleableInteractiveBlock(name: any) {
  if (!name) return false;
  return (
    (name.endsWith('_door') && name !== 'iron_door') ||
    (name.endsWith('_trapdoor') && name !== 'iron_trapdoor') ||
    name.endsWith('_fence_gate') ||
    name === 'lever' ||
    name.endsWith('_button') ||
    name === 'repeater' ||
    name === 'comparator' ||
    name === 'daylight_detector'
  );
}

export async function reconcilePlacementSlot(driver: any, op: any, txn: any, { activeSlot, heldName }: Record<string, any>) {
  if (!txn || txn.effects !== FX.CONFIRMED || txn.goalMet === false) return;
  if (activeSlot == null || !heldName) return;
  const bot = op?.bot;
  if (bot?.game?.gameMode === 'creative') return;
  const waitMs = Number.isFinite(driver?.placementSlotReconcileMs) ? driver.placementSlotReconcileMs : 60;
  if (waitMs <= 0) return;
  const alreadyObserved = txn.observed?.changedSlots?.some(
    (s: any) => s.slot === activeSlot && s.before?.name === heldName && (s.countDelta < 0 || s.after?.name !== heldName)
  );
  if (alreadyObserved) return;
  const beforeItem = driver.ledger?.item?.(activeSlot) ?? null;
  if (!beforeItem || beforeItem.name !== heldName) return;
  const client = bot?._client;
  if (typeof client?.on !== 'function' || typeof client?.off !== 'function') return;
  const startSeq = driver.session?.slotReceipt ?? 0;
  const beforeCount = beforeItem.count;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.off('set_slot', onPacket);
      client.off('window_items', onPacket);
      op.signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    const onPacket = (pkt: any) => {
      if (pkt?.windowId !== 0 && pkt?.windowId !== -2) return;
      const cur = driver.ledger?.item?.(activeSlot) ?? null;
      if (!cur || cur.name !== heldName || cur.count < beforeCount || (driver.session?.slotReceipt ?? 0) > startSeq) {
        finish();
      }
    };
    const timer = setTimeout(finish, waitMs);
    client.on('set_slot', onPacket);
    client.on('window_items', onPacket);
    op.signal?.addEventListener?.('abort', finish, { once: true });
  });
}

export function isShieldBlocking(session: any, now = Date.now()) {
  if (!session?.shieldRaised) return false;
  if (!Number.isFinite(session.shieldRaisedAt)) return true;
  const warmupMs = Number.isFinite(session.shieldWarmupMs) ? session.shieldWarmupMs : SHIELD_WARMUP_MS;
  return now - session.shieldRaisedAt >= warmupMs;
}

export const INTERACTABLE_OBJECT_NAMES = new Set([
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

export const NON_MOUNT_WINDOW_ENTITIES = new Set([
  'villager',
  'wandering_trader',
  'chest_minecart',
  'hopper_minecart',
]);

export const MOUNTABLE_WINDOW_ENTITIES = new Set([
  'chest_boat',
  'horse',
  'donkey',
  'mule',
  'llama',
  'trader_llama',
  'camel',
]);

export function rawTerrainOf(driver: any) {
  return driver._rawTerrain?.() ?? driver.terrain();
}

export function rawGeometryOf(driver: any) {
  return driver.geometry(rawTerrainOf(driver));
}

export function emptyObserved() {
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

export function normalizeUseResult(res: any) {
  return {
    observed: emptyObserved(),
    missingEvidence: [],
    fencedCells: [],
    ...res,
    confirmed: res.confirmed ?? res.effects === FX.CONFIRMED,
  };
}

export function txnToUseResult(txn: any, extra: Record<string, any> = {}, { allowWindowNotOpened = false }: Record<string, any> = {}) {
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

export function blocked(reason: any, extra: Record<string, any> = {}) {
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

export function isInteractableEntity(entity: any, _entitiesByName?: any, _heldName?: any) {
  if (!entity || typeof entity !== 'object' || entity.isValid === false) return false;
  if (INTERACTABLE_OBJECT_NAMES.has(entity.name)) return true;
  if (isNonCombatEntity(entity)) return false;
  return true;
}

export function dedupeCells(cells: any) {
  const byKey = new Map();
  for (const p of cells) {
    if (!isFiniteIntPos(p)) continue;
    const k = key(p);
    if (!byKey.has(k)) byKey.set(k, { x: p.x, y: p.y, z: p.z });
  }
  return [...byKey.values()];
}

export const TWO_TALL_PLACEABLES = new Set([
  'tall_grass',
  'large_fern',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'pitcher_plant',
  'armor_stand',
]);

export function yawToHorizontalFacing(yaw: any) {
  if (!Number.isFinite(yaw)) return 'north';
  const dx = -Math.sin(yaw);
  const dz = -Math.cos(yaw);
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz <= 0 ? 'north' : 'south';
}

export function needsFacingCheck(data: any, blockName: any, spec: any = null) {
  if (spec?.footprint?.some((f: any) => f.expectedProps && ('facing' in f.expectedProps || 'rotation' in f.expectedProps))) {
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

export function resolvePlaceableFootprint(terrain: any, bot: any, adjPlacePos: any, heldName: any, { yawHint, data = null }: Record<string, any> = {}) {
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
    return { cells: spec.footprint.map((f: any) => f.pos), spec, plannedFacing };
  } catch {
    const plannedFacing = needsFacingCheck(data, blockName, null) ? rawFacing : null;
    if (TWO_TALL_PLACEABLES.has(blockName)) {
      return { cells: [adjPlacePos, offset(adjPlacePos, 0, 1, 0)], spec: null, plannedFacing };
    }
    return { cells: [adjPlacePos], spec: null, plannedFacing };
  }
}

export function findOccupiedFootprintCell(driver: any, footprint: any) {
  for (const fp of footprint) {
    const states = fp.allowedStateIds?.length
      ? [...fp.allowedStateIds].map((stateId) => ({ stateId }))
      : fp.expectedStates.map((name: any) => ({ name, properties: fp.expectedProps }));
    if (states.some((s: any) => occupiedByEntity(driver, fp.pos, s))) return fp.pos;
  }
  return null;
}

export function sameCell(a: any, b: any) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
}

export function isAirName(name: any) {
  return isAirBlockName(name);
}

export function hasUnbreaking(item: any) {
  if (!item) return false;
  if (Array.isArray(item.enchants)) {
    return item.enchants.some((e: any) => String(e?.name ?? e?.id ?? '').includes('unbreaking'));
  }
  const list = item.nbt?.value?.Enchantments?.value?.value;
  if (Array.isArray(list)) {
    return list.some((e) => String(e?.id?.value ?? e?.id ?? '').includes('unbreaking'));
  }
  return false;
}

export function matchesProps(expected: any, actual: any) {
  if (!expected) return true;
  for (const [k, v] of Object.entries(expected)) {
    if (actual?.[k] !== v) return false;
  }
  return true;
}

export function dispatchSyncOrAsync(op: any, fn: any) {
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

export function isFiniteIntPos(p: any) {
  return Boolean(p && ['x', 'y', 'z'].every((k) => Number.isSafeInteger(p[k])));
}

export function eyePosOf(bot: any) {
  const p = bot.entity.position;
  return { x: p.x, y: p.y + (bot.entity.eyeHeight ?? 1.62), z: p.z };
}

export function isUnitNormal(n: any) {
  return Boolean(n && isFiniteIntPos(n) && Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z) === 1);
}

export function isPointInVoxel(pt: any, voxel: any, eps = 1e-3) {
  if (!pt || !voxel) return false;
  return ['x', 'y', 'z'].every(
    (k) => Number.isFinite(pt[k]) && pt[k] >= voxel[k] - eps && pt[k] <= voxel[k] + 1 + eps
  );
}

export function shapeUnionBounds(shapes: any) {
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

export function resolveBlockHit(driver: any, bot: any, targetPos: any, aim: Record<string, any> = {}, { sneak = false }: Record<string, any> = {}) {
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

export function detectNetherPortalInterior(terrain: any, start: any) {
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

export function authorizeCells(driver: any, policy: any, profileName: any, dimension: any, cells: any, { bufferRadius = 1, cache = null, skipCache = false }: Record<string, any> = {}) {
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

export function authorizeWriteCells(
  driver: any,
  policy: any,
  profileName: any,
  dimension: any,
  terrain: any,
  cells: any,
  { action = 'place', allowOverwrite = false, isEmpty = null, useCache = null, writeCache = null }: Record<string, any> = {}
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

export const CHEST_PARTNER_OFFSETS = Object.freeze({
  north: Object.freeze({ left: [1, 0, 0], right: [-1, 0, 0] }),
  south: Object.freeze({ left: [-1, 0, 0], right: [1, 0, 0] }),
  west: Object.freeze({ left: [0, 0, -1], right: [0, 0, 1] }),
  east: Object.freeze({ left: [0, 0, 1], right: [0, 0, -1] }),
});

export function doubleChestPartnerPos(driver: any, pos: any, topBlock: any) {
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
  const delta = (CHEST_PARTNER_OFFSETS as Record<string, Record<string, readonly number[]>>)[facing]?.[type];
  return delta ? offset(pos, delta[0], delta[1], delta[2]) : null;
}

export function buildApproachLeash(bot: any, targetPos: any) {
  const pos = targetPos ?? bot?.entity?.position;
  if (!pos) return undefined;
  const dist = bot?.entity?.position ? distance(bot.entity.position, pos) : 0;
  return {
    pos: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 },
    radius: Math.max(16, Math.ceil(dist) + 12),
  };
}

export async function tryApproachUse(driver: any, op: any, goal: any, approachTimeoutMs: any, { targetPos = null, normal = null }: Record<string, any> = {}) {
  if (typeof driver.runNavigation !== 'function' || !goal) return false;
  if (targetPos && !hasExposedSurface(rawTerrainOf(driver), targetPos, { normal, eye: eyePosOf(op.bot) })) {
    return false;
  }
  const searchTimeoutMs = Math.min(700, approachTimeoutMs);
  try {
    const nav = await driver.runNavigation(
      goal,
      { mode: 'safe', maxBreak: 0, maxPlace: 0, searchTimeoutMs },
      deriveOperationContext(op, { timeoutMs: approachTimeoutMs })
    );
    op.guard();
    return Boolean(nav?.reached);
  } catch (err: any) {
    op.guard();
    if (err?.code === E.NO_PATH || err?.code === E.TIMEOUT || err?.code === E.OUT_OF_REACH) {
      return false;
    }
    throw err;
  }
}

export function setSessionShieldState(driver: any, raised: any, now = Date.now()) {
  if (!driver?.session) return;
  driver.session.shieldRaised = Boolean(raised);
  driver.session.shieldWarmupMs = SHIELD_WARMUP_MS;
  driver.session.shieldRaisedAt = raised ? now : null;
}

export function resolveAimPointFromArgs(bot: any, aim: Record<string, any> = {}, data = null) {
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

export function resolveHeldSnapshotItem(heldName: any, ledgerHeld: any, liveHeld: any) {
  if (!heldName && !ledgerHeld && !liveHeld) return null;
  return {
    ...(liveHeld && typeof liveHeld === 'object' ? liveHeld : null),
    ...(ledgerHeld && typeof ledgerHeld === 'object' ? ledgerHeld : null),
    name: heldName ?? ledgerHeld?.name ?? liveHeld?.name ?? null,
    nbt: ledgerHeld?.nbt ?? liveHeld?.nbt ?? null,
    enchants: liveHeld?.enchants ?? ledgerHeld?.enchants ?? null,
  };
}

export function recordFiredShot(driver: any, bot: any, op: any, { weaponName, item, targetId = null, targetUuid = null, multishot = false }: Record<string, any> = {}) {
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

export async function lookAtSyncOrWire(driver: any, op: any, point: any) {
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

export async function lookYawPitchSyncOrWire(driver: any, op: any, yaw: any, pitch: any) {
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
