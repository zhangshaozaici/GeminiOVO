import { Vec3 } from 'vec3';
import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';

const connectionSequenceCounters = new WeakMap();

/**
 * Creates a monotonic Protocol 763 block/item prediction sequence counter.
 */
export function createSequenceCounter(initial = 0) {
  let value = Number.isInteger(initial) && initial >= 0 ? initial : 0;
  return {
    get value() {
      return value;
    },
    current() {
      return value;
    },
    next() {
      value += 1;
      return value;
    },
    reset(nextInitial = 0) {
      value = Number.isInteger(nextInitial) && nextInitial >= 0 ? nextInitial : 0;
      return value;
    },
  };
}

/**
 * Advances and returns the per-connection monotonic sequence ID for `bot`
 * (or the explicitly supplied `counter`), independent of business epochs.
 */
export function nextSequenceId(bot: any, counter: any = null) {
  if (counter != null) {
    if (typeof counter.next === 'function') return counter.next();
    if (typeof counter === 'function') return counter();
    if (typeof counter === 'object' && Number.isInteger(counter.value)) {
      counter.value += 1;
      return counter.value;
    }
    throw new ContractError(E.BAD_ARGUMENT, 'Invalid Protocol 763 sequence counter.');
  }
  if (!bot || typeof bot !== 'object') {
    throw new ContractError(E.BAD_ARGUMENT, 'Bot or sequence counter is required for sequence id.');
  }
  let entry = connectionSequenceCounters.get(bot);
  if (!entry) {
    entry = createSequenceCounter(0);
    connectionSequenceCounters.set(bot, entry);
  }
  return entry.next();
}

/**
 * Resets the per-connection monotonic sequence counter for a fresh connection.
 */
export function resetSequenceCounter(bot: any, initial = 0) {
  if (!bot || typeof bot !== 'object') return false;
  let entry = connectionSequenceCounters.get(bot);
  if (!entry) {
    entry = createSequenceCounter(initial);
    connectionSequenceCounters.set(bot, entry);
  } else {
    entry.reset(initial);
  }
  return true;
}

/**
 * Maps a unit face normal vector to the MC 1.20.1 (protocol 763) block face index.
 */
export function faceNormalToDirection(normal: any) {
  if (!normal || typeof normal !== 'object') {
    throw new ContractError(E.BAD_ARGUMENT, 'Face normal is required.');
  }
  if (normal.y < 0) return 0;
  if (normal.y > 0) return 1;
  if (normal.z < 0) return 2;
  if (normal.z > 0) return 3;
  if (normal.x < 0) return 4;
  if (normal.x > 0) return 5;
  throw new ContractError(E.BAD_ARGUMENT, 'Invalid zero face normal.');
}

/**
 * Computes Mineflayer radian yaw and pitch from an eye position toward a target point.
 */
export function computeLookAngles(eyePos: any, targetPos: any) {
  const dx = targetPos.x - eyePos.x;
  const dy = targetPos.y - eyePos.y;
  const dz = targetPos.z - eyePos.z;
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: Math.atan2(dy, Math.hypot(dx, dz)),
  };
}

/**
 * Converts Mineflayer radians to Notchian 763 wire degrees.
 */
export function toWireDegrees(yaw: any, pitch: any) {
  return {
    yaw: ((Math.PI - yaw) * 180) / Math.PI,
    pitch: (-pitch * 180) / Math.PI,
  };
}

/**
 * Synchronizes entity orientation and writes an atomic `position_look` packet
 * before a server-raycast `use_item` (such as bucket fill or pour).
 */
export function sendPositionLookSync(bot: any, { position, yaw, pitch, onGround }: Record<string, any> = {}) {
  const entity = bot?.entity;
  const pos = position ?? entity?.position;
  if (!pos || !Number.isFinite(yaw) || !Number.isFinite(pitch)) {
    throw new ContractError(E.BAD_ARGUMENT, 'position_look requires valid position, yaw, and pitch.');
  }
  bot.look?.(yaw, pitch, true)?.catch?.(() => {});
  if (entity) {
    entity.yaw = yaw;
    entity.pitch = pitch;
  }
  if (typeof bot?._client?.write !== 'function') {
    throw new ContractError(E.NOT_CONNECTED, 'Bot client writer is unavailable for position_look.');
  }
  const wire = toWireDegrees(yaw, pitch);
  return bot._client.write('position_look', {
    x: pos.x,
    y: pos.y,
    z: pos.z,
    yaw: wire.yaw,
    pitch: wire.pitch,
    onGround: onGround !== undefined ? Boolean(onGround) : entity?.onGround === true,
  });
}

/**
 * Writes a raw 763 `block_dig` packet with face and monotonic connection `sequence`.
 */
export function sendBlockDig(
  bot: any,
  { status, pos = null, location = null, face = undefined, normal = null, sequence = undefined, counter = null }: Record<string, any> = {}
) {
  if (typeof bot?._client?.write !== 'function') {
    throw new ContractError(E.NOT_CONNECTED, 'Bot client writer is unavailable for block_dig.');
  }
  if (!Number.isInteger(status)) {
    throw new ContractError(E.BAD_ARGUMENT, 'block_dig requires an integer status.');
  }
  const src = location ?? pos;
  if (!src || !['x', 'y', 'z'].every((k) => Number.isFinite(src[k]))) {
    throw new ContractError(E.BAD_ARGUMENT, 'block_dig requires a valid location.');
  }
  const loc = src instanceof Vec3 ? src : new Vec3(src.x, src.y, src.z);
  const resolvedFace = Number.isInteger(face)
    ? face
    : normal
      ? faceNormalToDirection(normal)
      : 1;
  const seq = sequence !== undefined ? sequence : (status === 5 ? 0 : nextSequenceId(bot, counter));
  return bot._client.write('block_dig', {
    status,
    location: loc,
    face: resolvedFace,
    sequence: seq,
  });
}

/**
 * Writes a raw 763 `block_place` packet for right-clicking a block face.
 */
export function sendBlockPlace(
  bot: any,
  { pos, normal, cursor = { x: 0.5, y: 0.5, z: 0.5 }, hand = 0, insideBlock = false, sequence = undefined, counter = null }: Record<string, any> = {}
) {
  if (typeof bot?._client?.write !== 'function') {
    throw new ContractError(E.NOT_CONNECTED, 'Bot client writer is unavailable for block_place.');
  }
  const direction = faceNormalToDirection(normal);
  const seq = sequence !== undefined ? sequence : nextSequenceId(bot, counter);
  return bot._client.write('block_place', {
    location: new Vec3(pos.x, pos.y, pos.z),
    direction,
    hand: hand === 1 ? 1 : 0,
    cursorX: cursor.x,
    cursorY: cursor.y,
    cursorZ: cursor.z,
    insideBlock: Boolean(insideBlock),
    sequence: seq,
  });
}

/**
 * Activates the held item (`use_item`). Attaches the per-connection monotonic `sequence`
 * when writing on the wire, while preserving `bot.activateItem` hook compatibility.
 * For instant single-tick items like buckets, resets `bot.usingHeldItem` immediately in `finally`.
 */
export function sendUseItem(bot: any, { hand = 0, instant = false, sequence = undefined, counter = null }: Record<string, any> = {}) {
  const offHand = hand === 1;
  const resolveSeq = () => (sequence !== undefined ? sequence : nextSequenceId(bot, counter));
  try {
    if (typeof bot?.activateItem === 'function') {
      const client = bot._client;
      if (typeof client?.write === 'function') {
        const desc = Object.getOwnPropertyDescriptor(client, 'write');
        const canWrap = !desc || desc.writable || desc.configurable;
        if (canWrap) {
          const origWrite = client.write;
          const patchedWrite = function wrappedSequenceWrite(this: any, type: any, data: any, ...rest: any[]) {
            if ((type === 'use_item' || type === 'block_place') && data && typeof data === 'object') {
              return origWrite.call(this, type, { ...data, sequence: resolveSeq() }, ...rest);
            }
            return origWrite.call(this, type, data, ...rest);
          };
          client.write = patchedWrite;
          try {
            return bot.activateItem(offHand);
          } finally {
            if (client.write === patchedWrite) client.write = origWrite;
          }
        }
      }
      return bot.activateItem(offHand);
    }
    if (typeof bot?._client?.write === 'function') {
      return bot._client.write('use_item', { hand: offHand ? 1 : 0, sequence: resolveSeq() });
    }
    throw new ContractError(E.NOT_CONNECTED, 'Neither bot.activateItem nor _client.write is available.');
  } finally {
    if (instant && bot) {
      bot.usingHeldItem = false;
    }
  }
}

/**
 * Interacts with a non-player entity via 763 `use_entity`, preserving off-hand and sneaking flags.
 */
export function sendUseEntity(bot: any, entity: any, { hand = 0, sneaking = false, localPoint = null }: Record<string, any> = {}) {
  if (!entity || !Number.isInteger(entity.id)) {
    throw new ContractError(E.BAD_ARGUMENT, 'Valid target entity with integer id is required.');
  }
  const offHand = hand === 1 ? 1 : 0;
  if (typeof bot?._client?.write === 'function') {
    const payload = {
      target: entity.id,
      mouse: localPoint ? 2 : 0,
      ...(localPoint ? { x: localPoint.x, y: localPoint.y, z: localPoint.z } : {}),
      hand: offHand,
      sneaking: Boolean(sneaking),
    };
    return bot._client.write('use_entity', payload);
  }
  if (typeof bot?.useOn === 'function') {
    return bot.useOn(entity);
  }
  throw new ContractError(E.NOT_CONNECTED, 'Neither _client.write nor bot.useOn is available.');
}

/**
 * Safely cancels an active held-item gesture.
 * A drawn bow MUST cancel by switching hotbar slot rather than calling `deactivateItem()`,
 * which would loose an arrow on release.
 */
export function cancelHeldUse(bot: any, { isBow = false, hand = 0, currentQuickBarSlot = null, fallbackQuickBarSlot = null }: Record<string, any> = {}) {
  if (!bot) return false;
  if (isBow) {
    if (hand === 1) return false;
    const current = Number.isInteger(currentQuickBarSlot) ? currentQuickBarSlot : bot.quickBarSlot;
    if (!Number.isInteger(current) || current < 0 || current > 8) return false;
    const nextSlot = Number.isInteger(fallbackQuickBarSlot) && fallbackQuickBarSlot !== current &&
      fallbackQuickBarSlot >= 0 && fallbackQuickBarSlot <= 8
      ? fallbackQuickBarSlot
      : (current + 1) % 9;
    if (typeof bot.setQuickBarSlot === 'function') {
      bot.setQuickBarSlot(nextSlot);
      if ('usingHeldItem' in bot) bot.usingHeldItem = false;
      return true;
    }
    if (typeof bot._client?.write === 'function') {
      bot.quickBarSlot = nextSlot;
      bot._client.write('held_item_slot', { slotId: nextSlot });
      if ('usingHeldItem' in bot) bot.usingHeldItem = false;
      return true;
    }
    return false;
  }
  if (typeof bot.deactivateItem === 'function') {
    bot.deactivateItem();
    return true;
  }
  return false;
}

/**
 * Sends MC 1.20.1 arm_animation (hand swing) packet for mainhand (0) or offhand (1).
 */
export function sendArmSwing(bot: any, hand: number | string = 0) {
  const handCode = hand === 1 || hand === 'offhand' || hand === 'left' ? 1 : 0;
  if (typeof bot?._client?.write === 'function') {
    bot._client.write('arm_animation', { hand: handCode });
    return true;
  }
  if (typeof bot?.swingArm === 'function') {
    bot.swingArm(handCode === 1 ? 'left' : 'right');
    return true;
  }
  return false;
}
