import { Vec3 } from 'vec3';
import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import {
  canWriteClientPacket,
  clientChannel,
  writeClientPacket,
} from './protocol-adapter.js';
import type { EntityLike, MineflayerBotLike, UnknownRecord, Vec3Like } from './types.js';

export interface SequenceCounter {
  readonly value: number;
  current(): number;
  next(): number;
  reset(nextInitial?: number): number;
}

export type SequenceCounterInput =
  | SequenceCounter
  | (() => number)
  | { next: () => number }
  | { value: number; next?: () => number }
  | null
  | undefined;

export interface PositionLookSyncOptions {
  position?: Vec3Like | null;
  yaw?: number;
  pitch?: number;
  onGround?: boolean;
}

export interface SendBlockDigOptions {
  status?: number;
  pos?: Vec3Like | null;
  location?: Vec3Like | null;
  face?: number;
  normal?: Vec3Like | null;
  sequence?: number;
  counter?: SequenceCounterInput;
}

export interface SendBlockPlaceOptions {
  pos?: Vec3Like;
  normal?: Vec3Like;
  cursor?: Vec3Like;
  hand?: number;
  insideBlock?: boolean;
  sequence?: number;
  counter?: SequenceCounterInput;
}

export interface SendUseItemOptions {
  hand?: number;
  instant?: boolean;
  sequence?: number;
  counter?: SequenceCounterInput;
}

export interface SendUseEntityOptions {
  hand?: number;
  sneaking?: boolean;
  localPoint?: Vec3Like | null;
}

export interface CancelHeldUseOptions {
  isBow?: boolean;
  hand?: number;
  currentQuickBarSlot?: number | null;
  fallbackQuickBarSlot?: number | null;
}

const connectionSequenceCounters = new WeakMap<object, SequenceCounter>();

/**
 * Creates a monotonic Protocol 763 block/item prediction sequence counter.
 */
export function createSequenceCounter(initial = 0): SequenceCounter {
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
export function nextSequenceId(bot: MineflayerBotLike | object | null | undefined, counter: SequenceCounterInput = null): number {
  if (counter != null) {
    if (typeof counter === 'function') return counter();
    if (typeof counter === 'object' && typeof counter.next === 'function') return counter.next();
    if (typeof counter === 'object' && 'value' in counter && Number.isInteger(counter.value)) {
      const mutable = counter as { value: number };
      mutable.value += 1;
      return mutable.value;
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
export function resetSequenceCounter(bot: MineflayerBotLike | object | null | undefined, initial = 0): boolean {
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
export function faceNormalToDirection(normal: Vec3Like | null | undefined): number {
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
export function computeLookAngles(eyePos: Vec3Like, targetPos: Vec3Like): { yaw: number; pitch: number } {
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
export function toWireDegrees(yaw: number, pitch: number): { yaw: number; pitch: number } {
  return {
    yaw: ((Math.PI - yaw) * 180) / Math.PI,
    pitch: (-pitch * 180) / Math.PI,
  };
}

/**
 * Synchronizes entity orientation and writes an atomic `position_look` packet
 * before a server-raycast `use_item` (such as bucket fill or pour).
 */
export function sendPositionLookSync(
  bot: MineflayerBotLike | null | undefined,
  { position, yaw, pitch, onGround }: PositionLookSyncOptions = {},
): unknown {
  const entity = bot?.entity;
  const pos = position ?? entity?.position;
  if (!pos || typeof yaw !== 'number' || !Number.isFinite(yaw) || typeof pitch !== 'number' || !Number.isFinite(pitch)) {
    throw new ContractError(E.BAD_ARGUMENT, 'position_look requires valid position, yaw, and pitch.');
  }
  bot?.look?.(yaw, pitch, true)?.catch?.(() => {});
  if (entity) {
    entity.yaw = yaw;
    entity.pitch = pitch;
  }
  if (!canWriteClientPacket(bot)) {
    throw new ContractError(E.NOT_CONNECTED, 'Bot client writer is unavailable for position_look.');
  }
  const wire = toWireDegrees(yaw, pitch);
  return writeClientPacket(bot, 'position_look', {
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
  bot: MineflayerBotLike | null | undefined,
  { status, pos = null, location = null, face = undefined, normal = null, sequence = undefined, counter = null }: SendBlockDigOptions = {},
): unknown {
  if (!canWriteClientPacket(bot)) {
    throw new ContractError(E.NOT_CONNECTED, 'Bot client writer is unavailable for block_dig.');
  }
  if (typeof status !== 'number' || !Number.isInteger(status)) {
    throw new ContractError(E.BAD_ARGUMENT, 'block_dig requires an integer status.');
  }
  const src = location ?? pos;
  if (!src || !Number.isFinite(src.x) || !Number.isFinite(src.y) || !Number.isFinite(src.z)) {
    throw new ContractError(E.BAD_ARGUMENT, 'block_dig requires a valid location.');
  }
  const loc = src instanceof Vec3 ? src : new Vec3(src.x, src.y, src.z);
  const resolvedFace = typeof face === 'number' && Number.isInteger(face)
    ? face
    : normal
      ? faceNormalToDirection(normal)
      : 1;
  const seq = sequence !== undefined ? sequence : (status === 5 ? 0 : nextSequenceId(bot, counter));
  return writeClientPacket(bot, 'block_dig', {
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
  bot: MineflayerBotLike | null | undefined,
  { pos, normal, cursor = { x: 0.5, y: 0.5, z: 0.5 }, hand = 0, insideBlock = false, sequence = undefined, counter = null }: SendBlockPlaceOptions = {},
): unknown {
  if (!canWriteClientPacket(bot)) {
    throw new ContractError(E.NOT_CONNECTED, 'Bot client writer is unavailable for block_place.');
  }
  if (!pos) {
    throw new ContractError(E.BAD_ARGUMENT, 'block_place requires a valid location.');
  }
  const direction = faceNormalToDirection(normal);
  const seq = sequence !== undefined ? sequence : nextSequenceId(bot, counter);
  return writeClientPacket(bot, 'block_place', {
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
export function sendUseItem(
  bot: MineflayerBotLike | null | undefined,
  { hand = 0, instant = false, sequence = undefined, counter = null }: SendUseItemOptions = {},
): unknown {
  const offHand = hand === 1;
  const resolveSeq = () => (sequence !== undefined ? sequence : nextSequenceId(bot, counter));
  try {
    const activateItem = typeof bot?.activateItem === 'function'
      ? (bot.activateItem as (offHand?: boolean) => unknown)
      : null;
    if (activateItem && bot) {
      const client = clientChannel(bot);
      if (typeof client?.write === 'function') {
        const desc = Object.getOwnPropertyDescriptor(client, 'write');
        const canWrap = !desc || desc.writable || desc.configurable;
        if (canWrap) {
          const origWrite = client.write as (this: unknown, name: string, params?: UnknownRecord, ...rest: unknown[]) => unknown;
          const patchedWrite = function wrappedSequenceWrite(
            this: unknown,
            type: string,
            data?: UnknownRecord,
            ...rest: unknown[]
          ): unknown {
            if ((type === 'use_item' || type === 'block_place') && data && typeof data === 'object') {
              return origWrite.call(this, type, { ...data, sequence: resolveSeq() }, ...rest);
            }
            return origWrite.call(this, type, data, ...rest);
          };
          client.write = patchedWrite;
          try {
            return activateItem.call(bot, offHand);
          } finally {
            if (client.write === patchedWrite) client.write = origWrite;
          }
        }
      }
      return activateItem.call(bot, offHand);
    }
    if (canWriteClientPacket(bot)) {
      return writeClientPacket(bot, 'use_item', { hand: offHand ? 1 : 0, sequence: resolveSeq() });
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
export function sendUseEntity(
  bot: MineflayerBotLike | null | undefined,
  entity: EntityLike | { id: number } | null | undefined,
  { hand = 0, sneaking = false, localPoint = null }: SendUseEntityOptions = {},
): unknown {
  if (!entity || !Number.isInteger(entity.id)) {
    throw new ContractError(E.BAD_ARGUMENT, 'Valid target entity with integer id is required.');
  }
  const offHand = hand === 1 ? 1 : 0;
  if (canWriteClientPacket(bot)) {
    const payload: UnknownRecord = {
      target: entity.id,
      mouse: localPoint ? 2 : 0,
      ...(localPoint ? { x: localPoint.x, y: localPoint.y, z: localPoint.z } : {}),
      hand: offHand,
      sneaking: Boolean(sneaking),
    };
    return writeClientPacket(bot, 'use_entity', payload);
  }
  if (typeof bot?.useOn === 'function') {
    return bot.useOn(entity as EntityLike);
  }
  throw new ContractError(E.NOT_CONNECTED, 'Neither _client.write nor bot.useOn is available.');
}

/**
 * Safely cancels an active held-item gesture.
 * A drawn bow MUST cancel by switching hotbar slot rather than calling `deactivateItem()`,
 * which would loose an arrow on release.
 */
export function cancelHeldUse(
  bot: MineflayerBotLike | null | undefined,
  { isBow = false, hand = 0, currentQuickBarSlot = null, fallbackQuickBarSlot = null }: CancelHeldUseOptions = {},
): boolean {
  if (!bot) return false;
  if (isBow) {
    if (hand === 1) return false;
    const current = typeof currentQuickBarSlot === 'number' && Number.isInteger(currentQuickBarSlot)
      ? currentQuickBarSlot
      : bot.quickBarSlot;
    if (typeof current !== 'number' || !Number.isInteger(current) || current < 0 || current > 8) return false;
    const nextSlot =
      typeof fallbackQuickBarSlot === 'number' &&
      Number.isInteger(fallbackQuickBarSlot) &&
      fallbackQuickBarSlot !== current &&
      fallbackQuickBarSlot >= 0 &&
      fallbackQuickBarSlot <= 8
        ? fallbackQuickBarSlot
        : (current + 1) % 9;
    if (typeof bot.setQuickBarSlot === 'function') {
      bot.setQuickBarSlot(nextSlot);
      if ('usingHeldItem' in bot) bot.usingHeldItem = false;
      return true;
    }
    if (canWriteClientPacket(bot)) {
      bot.quickBarSlot = nextSlot;
      writeClientPacket(bot, 'held_item_slot', { slotId: nextSlot });
      if ('usingHeldItem' in bot) bot.usingHeldItem = false;
      return true;
    }
    return false;
  }
  if (typeof bot.deactivateItem === 'function') {
    (bot.deactivateItem as () => void).call(bot);
    return true;
  }
  return false;
}

/**
 * Sends MC 1.20.1 arm_animation (hand swing) packet for mainhand (0) or offhand (1).
 */
export function sendArmSwing(bot: MineflayerBotLike | null | undefined, hand: number | string = 0): boolean {
  const handCode = hand === 1 || hand === 'offhand' || hand === 'left' ? 1 : 0;
  if (canWriteClientPacket(bot)) {
    writeClientPacket(bot, 'arm_animation', { hand: handCode });
    return true;
  }
  if (typeof bot?.swingArm === 'function') {
    bot.swingArm(handCode === 1 ? 'left' : 'right');
    return true;
  }
  return false;
}
