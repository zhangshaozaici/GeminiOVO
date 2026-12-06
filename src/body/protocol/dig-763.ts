import { performance } from 'node:perf_hooks';
import { Vec3 } from 'vec3';
import {
  AIR_BLOCKS,
  BROKEN_REPLACEMENT_BLOCKS,
  ContractError,
  ERROR_CODES as E,
  EFFECT_CERTAINTY as FX,
  LAVA_BLOCKS,
  isAirBlockName,
  isWaterBlock,
} from '../../contracts/index.js';
import {
  heldToolSnapshot,
  isCompatibleHeldTool,
  type HeldToolSnapshot,
  type PlayerSlotsLedgerLike,
} from '../inventory/player-slots.js';
import {
  faceNormalToDirection,
  nextSequenceId,
  sendBlockDig,
  type SequenceCounterInput,
} from './input-763.js';
import {
  asRecord,
  errorMessage,
  type BlockLike,
  type EventSourceLike,
  type MineflayerBotLike,
  type UnknownRecord,
  type Vec3Like,
} from './types.js';

export const DIG_STATES = Object.freeze({
  PREPARED: 'prepared',
  STARTED: 'started',
  FINISHED: 'finished',
  MATCHED: 'matched',
  REJECTED: 'rejected',
  UNKNOWN: 'unknown',
  CANCELLED: 'cancelled',
  ABORTED: 'aborted',
});

export type DigState = (typeof DIG_STATES)[keyof typeof DIG_STATES];

export const BROKEN_BLOCK_NAMES = BROKEN_REPLACEMENT_BLOCKS;

const ALLOWED_TRANSITIONS: Readonly<Record<DigState, ReadonlySet<DigState>>> = Object.freeze({
  [DIG_STATES.PREPARED]: new Set<DigState>([DIG_STATES.STARTED, DIG_STATES.REJECTED, DIG_STATES.UNKNOWN, DIG_STATES.ABORTED]),
  [DIG_STATES.STARTED]: new Set<DigState>([DIG_STATES.FINISHED, DIG_STATES.CANCELLED]),
  [DIG_STATES.FINISHED]: new Set<DigState>([DIG_STATES.MATCHED, DIG_STATES.REJECTED, DIG_STATES.UNKNOWN]),
  [DIG_STATES.MATCHED]: new Set<DigState>(),
  [DIG_STATES.REJECTED]: new Set<DigState>(),
  [DIG_STATES.UNKNOWN]: new Set<DigState>(),
  [DIG_STATES.CANCELLED]: new Set<DigState>(),
  [DIG_STATES.ABORTED]: new Set<DigState>(),
});

const DEFAULT_CONFIRM_TIMEOUT_MS = 1500;
const DEFAULT_SWING_INTERVAL_MS = 350;

export type DigFaceInput = 'auto' | 'raycast' | Vec3Like | null | undefined;

export interface DigBodyLike extends EventSourceLike {
  epoch?: number;
  telemetryData?: { serverTpsSamples?: number[] };
}

export interface Dig763Options {
  ledger?: PlayerSlotsLedgerLike | null;
  body?: DigBodyLike | null;
  getEpoch?: () => number;
  getDimension?: () => string | null | undefined;
  sequenceCounter?: SequenceCounterInput;
  confirmTimeoutMs?: number;
  swingIntervalMs?: number;
}

export interface DigReceipt {
  state: DigState | null;
  transitions: DigState[];
  pos: { x: number; y: number; z: number };
  face: number;
  startSeq: number | null;
  finishSeq: number | null;
  cancelSeq: number | null;
  ackWatermark: number;
  epoch: number;
  dimension: string | null | undefined;
  reason?: string | null;
  rawReason?: string;
  effects?: string;
  dispatch?: string;
  abortedClean?: boolean;
  error?: ContractError;
  blockChange?: { pos: { x: number; y: number; z: number }; stateId: number | null; state: string | null };
  [key: string]: unknown;
}

export interface DigSessionHandle {
  readonly state: DigState | null;
  readonly transitions: DigState[];
  readonly pos: { x: number; y: number; z: number };
  readonly face: number;
  readonly startSeq: number | null;
  readonly finishSeq: number | null;
  readonly cancelSeq: number | null;
  readonly promise: Promise<DigReceipt>;
  cancel(reason?: string): boolean;
}

export interface DigRunOptions {
  signal?: AbortSignal | null;
  softYieldSignal?: AbortSignal | null;
  onTransition?: ((next: DigState, session: DigSessionHandle) => void) | null;
  confirmTimeoutMs?: number | null;
}

export interface Dig763Controller {
  readonly ackWatermark: number;
  readonly activeSession: DigSessionHandle | null;
  startDig(block: BlockLike | null | undefined, forceLook?: boolean | 'ignore', digFace?: DigFaceInput, runOpts?: DigRunOptions): DigSessionHandle;
  dig(block: BlockLike | null | undefined, forceLook?: boolean | 'ignore', digFace?: DigFaceInput | ((...args: unknown[]) => void), runOpts?: DigRunOptions): Promise<DigReceipt>;
  stopDigging(): void;
  canDigBlock(block: BlockLike | null | undefined): boolean;
  digTime(block: BlockLike | null | undefined): number;
  getBlockAtEyeLevel(): BlockLike | null;
  destroy(): void;
}

interface RaycastHitLike {
  position: Vec3Like;
  intersect: Vec3Like;
  face: number;
}

function toCellPos(pos: Vec3Like): { x: number; y: number; z: number } {
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
  };
}

function sameBlockPos(a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): boolean {
  return Boolean(a && b) &&
    Math.floor(a!.x) === Math.floor(b!.x) &&
    Math.floor(a!.y) === Math.floor(b!.y) &&
    Math.floor(a!.z) === Math.floor(b!.z);
}

function normalToFace(digFace: Vec3Like | null | undefined): number {
  if (!digFace || typeof digFace !== 'object') return 1;
  const x = Number(digFace.x ?? 0);
  const y = Number(digFace.y ?? 0);
  const z = Number(digFace.z ?? 0);
  if (x === 0 && y === 0 && z === 0) return 1;
  return faceNormalToDirection({ x, y, z });
}

function parseMultiBlockEntries(packet: unknown): Array<{ pos: { x: number; y: number; z: number }; stateId: number | null }> {
  const pkt = asRecord(packet);
  const c = asRecord(pkt?.chunkCoordinates);
  const records = pkt?.records;
  if (!c || typeof c.x !== 'number' || typeof c.y !== 'number' || typeof c.z !== 'number' || !Array.isArray(records)) return [];
  const out: Array<{ pos: { x: number; y: number; z: number }; stateId: number | null }> = [];
  for (const record of records) {
    if (typeof record === 'bigint' || typeof record === 'number') {
      const r = BigInt(record);
      const lx = Number((r >> 8n) & 15n);
      const lz = Number((r >> 4n) & 15n);
      const ly = Number(r & 15n);
      out.push({
        pos: { x: c.x * 16 + lx, y: c.y * 16 + ly, z: c.z * 16 + lz },
        stateId: Number(r >> 12n),
      });
    } else {
      const rec = asRecord(record);
      if (rec && typeof rec.horizontalPos === 'number' && typeof rec.y === 'number') {
        const lx = (rec.horizontalPos >> 4) & 0x0f;
        const lz = rec.horizontalPos & 0x0f;
        const ly = rec.y;
        const stateId = typeof rec.blockId === 'number' ? rec.blockId : (typeof rec.stateId === 'number' ? rec.stateId : null);
        out.push({
          pos: { x: c.x * 16 + lx, y: ly, z: c.z * 16 + lz },
          stateId,
        });
      }
    }
  }
  return out;
}

function resolveBlockName(bot: MineflayerBotLike | null | undefined, stateId: number | null): string | null {
  if (stateId === 0) return 'air';
  if (stateId == null) return null;
  const entry = bot?.registry?.blocksByStateId?.[stateId];
  return typeof entry?.name === 'string' ? entry.name : null;
}

function isBrokenState(bot: MineflayerBotLike | null | undefined, stateId: number | null, prevStateId: number | null): boolean {
  const name = resolveBlockName(bot, stateId);
  if (name != null) {
    if (!BROKEN_BLOCK_NAMES.has(name)) return false;
    return prevStateId == null || stateId !== prevStateId || isAirBlockName(name);
  }
  return stateId === 0;
}

function makeBlockPosVec(pos: Vec3Like): Vec3 {
  return pos instanceof Vec3 ? pos : new Vec3(pos.x, pos.y, pos.z);
}

/**
 * Resolves the protocol block face (0..5) and performs lookAt when `forceLook !== 'ignore'`.
 */
export async function resolveDigFace(
  bot: MineflayerBotLike,
  block: BlockLike,
  forceLook: boolean | 'ignore' = true,
  digFace: DigFaceInput = 'auto',
): Promise<{ face: number }> {
  const bPos = makeBlockPosVec(block.position);
  let face = 1;

  if (forceLook === 'ignore') {
    if (typeof digFace === 'object' && digFace !== null) {
      face = normalToFace(digFace);
    }
    return { face };
  }

  if (typeof digFace === 'object' && digFace !== null && (digFace.x || digFace.y || digFace.z)) {
    face = normalToFace(digFace);
    const target = bPos.offset(
      0.5 + (digFace.x ?? 0) * 0.5,
      0.5 + (digFace.y ?? 0) * 0.5,
      0.5 + (digFace.z ?? 0) * 0.5
    );
    await bot.lookAt?.(target, forceLook);
    return { face };
  }

  const raycastFn = typeof bot?.world?.raycast === 'function'
    ? (bot.world.raycast as (origin: Vec3, dir: Vec3, range: number) => RaycastHitLike | null | undefined)
    : null;
  if (digFace === 'raycast' && bot?.entity?.position && raycastFn) {
    const eyeHeight = typeof bot.entity.eyeHeight === 'number' ? bot.entity.eyeHeight : 1.62;
    const eyePos = new Vec3(bot.entity.position.x, bot.entity.position.y + eyeHeight, bot.entity.position.z);
    const dx = eyePos.x - (bPos.x + 0.5);
    const dy = eyePos.y - (bPos.y + 0.5);
    const dz = eyePos.z - (bPos.z + 0.5);
    const visibleAxes = {
      y: Math.sign(Math.abs(dy) > 0.5 ? dy : 0),
      x: Math.sign(Math.abs(dx) > 0.5 ? dx : 0),
      z: Math.sign(Math.abs(dz) > 0.5 ? dz : 0),
    };
    const validFaces: Array<{ face: number; targetPos: Vec3 }> = [];
    const closerBlocks: RaycastHitLike[] = [];
    for (const axis of ['y', 'x', 'z'] as const) {
      const sign = visibleAxes[axis];
      if (!sign) continue;
      const targetPos = bPos.offset(
        0.5 + (axis === 'x' ? sign * 0.5 : 0),
        0.5 + (axis === 'y' ? sign * 0.5 : 0),
        0.5 + (axis === 'z' ? sign * 0.5 : 0)
      );
      const dir = targetPos.minus(eyePos).normalize();
      const rayBlock = raycastFn.call(bot.world, eyePos, dir, 5);
      if (!rayBlock) continue;
      const intersectVec = makeBlockPosVec(rayBlock.intersect);
      if (eyePos.distanceTo(intersectVec) < eyePos.distanceTo(targetPos)) {
        closerBlocks.push(rayBlock);
        continue;
      }
      if (sameBlockPos(rayBlock.position, bPos)) {
        validFaces.push({ face: rayBlock.face, targetPos: intersectVec });
      }
    }
    if (validFaces.length > 0) {
      validFaces.sort((a, b) => eyePos.distanceSquared(a.targetPos) - eyePos.distanceSquared(b.targetPos));
      await bot.lookAt?.(validFaces[0].targetPos, forceLook);
      return { face: validFaces[0].face };
    }
    if (closerBlocks.length === 0 && (block.shapes?.length ?? 0) === 0) {
      await bot.lookAt?.(bPos.offset(0.5, 0.5, 0.5), forceLook);
      return { face: 1 };
    }
    throw new ContractError(E.OUT_OF_REACH, 'Block not in view.');
  }

  await bot.lookAt?.(bPos.offset(0.5, 0.5, 0.5), forceLook);
  return { face: 1 };
}

function notSentError(err: unknown): ContractError {
  if (err instanceof ContractError) {
    err.details = { ...(asRecord(err.details) ?? {}), dispatch: 'notSent' };
    return err;
  }
  return new ContractError(E.INTERRUPTED, (err ? errorMessage(err) : '') || 'Dig aborted before dispatch.', {
    details: { dispatch: 'notSent' },
  });
}

/**
 * Creates a self-contained Protocol 763 dig controller for `bot` with explicit
 * `prepared -> started -> finished -> matched | rejected | unknown` state transitions
 * (with `cancelled` reachable ONLY from `started`), monotonic per-connection sequences,
 * `acknowledge_player_digging` watermark tracking, zero fake local air writes, and
 * authoritative PlayerSlots tool-break/swap protection.
 */
export function createDig763Controller(bot: MineflayerBotLike, options: Dig763Options = {}): Dig763Controller {
  if (!bot || typeof bot !== 'object') {
    throw new ContractError(E.BAD_ARGUMENT, 'createDig763Controller requires a bot object.');
  }

  const {
    ledger = null,
    body = null,
    getEpoch = () => body?.epoch ?? 0,
    getDimension = () => bot?.game?.dimension ?? null,
    sequenceCounter = null,
    confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
    swingIntervalMs = DEFAULT_SWING_INTERVAL_MS,
  } = options;

  let ackWatermark = 0;
  let activeStartedSession: DigSessionHandle | null = null;
  let destroyed = false;

  const onAckPacket = (rawPkt: unknown) => {
    const pkt = asRecord(rawPkt);
    const seqId = pkt?.sequenceId ?? pkt?.sequence;
    if (typeof seqId === 'number' && Number.isInteger(seqId) && seqId > ackWatermark) {
      ackWatermark = seqId;
    }
  };
  bot._client?.on?.('acknowledge_player_digging', onAckPacket);

  function computeDigTime(block: BlockLike | null | undefined): number {
    if (!block) return Infinity;
    const tool = heldToolSnapshot(bot, ledger);
    const toolType = tool.type ?? tool.itemId ?? null;
    let enchantments = Array.isArray(tool.enchants) ? [...tool.enchants] : [];

    const getEquipDestSlot = typeof bot.getEquipmentDestSlot === 'function'
      ? (bot.getEquipmentDestSlot as (dest: string) => number)
      : null;
    const headSlotIdx = getEquipDestSlot ? getEquipDestSlot.call(bot, 'head') : 5;
    const headLedger = ledger?.item?.(headSlotIdx);
    const headItem = headLedger ?? bot.inventory?.slots?.[headSlotIdx] ?? null;
    if (Array.isArray(headItem?.enchants)) {
      enchantments = enchantments.concat(
        headItem.enchants.map((e) => ({ name: String(e.name ?? e.id ?? ''), lvl: Number(e.lvl ?? e.level ?? 1) }))
      );
    }

    const creative = bot.game?.gameMode === 'creative';
    const getEyeBlock = typeof bot._getBlockAtEyeLevel === 'function'
      ? (bot._getBlockAtEyeLevel as () => BlockLike | null)
      : null;
    const eyeBlock = getEyeBlock ? getEyeBlock.call(bot) : undefined;
    const inWater = isWaterBlock(eyeBlock);
    const notOnGround = bot.entity?.onGround === false;

    const blockDigTime = typeof block.digTime === 'function'
      ? (block.digTime as (
          toolType: number | null,
          creative: boolean,
          inWater: boolean,
          notOnGround: boolean,
          enchantments: Array<{ name: string; lvl: number }>,
          effects: UnknownRecord,
        ) => number)
      : null;
    if (blockDigTime) {
      return blockDigTime.call(
        block,
        toolType,
        creative,
        inWater,
        notOnGround,
        enchantments,
        bot.entity?.effects ?? {}
      );
    }
    if (block.diggable === false) return Infinity;
    return 0;
  }

  function canDigBlock(block: BlockLike | null | undefined): boolean {
    if (!block || !block.diggable || !block.position || !bot.entity?.position) return false;
    const eye = new Vec3(bot.entity.position.x, bot.entity.position.y + 1.65, bot.entity.position.z);
    const center = new Vec3(block.position.x + 0.5, block.position.y + 0.5, block.position.z + 0.5);
    return center.distanceTo(eye) <= 5.1;
  }

  function getBlockAtEyeLevel(): BlockLike | null {
    if (!bot.entity?.position || typeof bot.blockAt !== 'function') return null;
    const eyeHeight = typeof bot.entity.eyeHeight === 'number' ? bot.entity.eyeHeight : 1.62;
    return bot.blockAt(new Vec3(bot.entity.position.x, bot.entity.position.y + eyeHeight, bot.entity.position.z));
  }

  function startDig(
    block: BlockLike | null | undefined,
    forceLook: boolean | 'ignore' = true,
    digFace: DigFaceInput = 'auto',
    runOpts: DigRunOptions = {},
  ): DigSessionHandle {
    if (destroyed) {
      throw notSentError(new ContractError(E.NOT_CONNECTED, 'Dig controller is destroyed.'));
    }
    if (block === null || block === undefined || !block.position) {
      throw notSentError(new ContractError(E.BAD_ARGUMENT, 'dig was called with an undefined or null block.'));
    }

    const {
      signal = null,
      softYieldSignal = null,
      onTransition = null,
      confirmTimeoutMs: overrideConfirmMs = null,
    } = runOpts;

    const pos = toCellPos(block.position);
    const prevStateId = typeof block.stateId === 'number' && Number.isInteger(block.stateId) ? block.stateId : null;
    const startEpoch = getEpoch();
    const startDimension = getDimension();
    const effectiveConfirmMs = Math.max(1, overrideConfirmMs ?? confirmTimeoutMs);

    const { promise, resolve } = Promise.withResolvers<DigReceipt>();
    const transitions: DigState[] = [];
    let state: DigState | null = null;
    let face = 1;
    let startSeq: number | null = null;
    let finishSeq: number | null = null;
    let cancelSeq: number | null = null;
    let swingInterval: ReturnType<typeof setInterval> | null = null;
    let mediumCheckInterval: ReturnType<typeof setInterval> | null = null;
    let waitTimeout: ReturnType<typeof setTimeout> | null = null;
    let confirmTimer: ReturnType<typeof setTimeout> | null = null;
    let listenersCleaned = false;
    let toolWatcherCleaned = false;
    let initialTool: HeldToolSnapshot | null = null;
    let onPreStartSoftYield: (() => void) | null = null;
    const detachSoftYield = () => {
      if (onPreStartSoftYield) {
        softYieldSignal?.removeEventListener?.('abort', onPreStartSoftYield);
        onPreStartSoftYield = null;
      }
    };

    const transition = (next: DigState) => {
      if (state !== null) {
        const allowed = ALLOWED_TRANSITIONS[state];
        if (!allowed?.has(next)) {
          throw new Error(`Invalid dig-763 transition: ${state} -> ${next}`);
        }
      }
      state = next;
      transitions.push(next);
      onTransition?.(next, session);
    };

    const clearDigTimers = () => {
      if (swingInterval) {
        clearInterval(swingInterval);
        swingInterval = null;
      }
      if (mediumCheckInterval) {
        clearInterval(mediumCheckInterval);
        mediumCheckInterval = null;
      }
      if (waitTimeout) {
        clearTimeout(waitTimeout);
        waitTimeout = null;
      }
    };

    const clearConfirmTimer = () => {
      if (confirmTimer) {
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }
    };

    const clearTargetRefs = () => {
      if (bot.targetDigBlock === block) {
        bot.targetDigBlock = null;
        bot.targetDigFace = null;
      }
      if (activeStartedSession === session) {
        activeStartedSession = null;
      }
      bot.lastDigTime = performance.now();
    };

    const makeReceipt = (extra: Partial<DigReceipt> = {}): DigReceipt => ({
      state,
      transitions: [...transitions],
      pos,
      face,
      startSeq,
      finishSeq,
      cancelSeq,
      ackWatermark,
      epoch: startEpoch,
      dimension: startDimension,
      ...extra,
    });

    const onHeldToolCheck = () => {
      if (state !== DIG_STATES.STARTED) return;
      const nextTool = heldToolSnapshot(bot, ledger);
      if (!isCompatibleHeldTool(initialTool, nextTool)) {
        cancel('tool_changed');
      }
    };

    const onSlotPacket = () => {
      if (state !== DIG_STATES.STARTED) return;
      queueMicrotask(() => {
        if (state === DIG_STATES.STARTED) onHeldToolCheck();
      });
    };

    const detachToolWatchers = () => {
      if (toolWatcherCleaned) return;
      toolWatcherCleaned = true;
      bot.off?.('heldItemChanged', onHeldToolCheck);
      bot._client?.off?.('held_item_slot', onHeldToolCheck);
      bot._client?.off?.('set_slot', onSlotPacket);
      bot._client?.off?.('window_items', onSlotPacket);
      body?.off?.('serverInventory', onHeldToolCheck);
    };

    const handleBlockState = (cellPos: Vec3Like, stateId: number | null, pktMeta: UnknownRecord | null = null) => {
      if (state !== DIG_STATES.STARTED && state !== DIG_STATES.FINISHED) return;
      if (!sameBlockPos(cellPos, pos)) return;
      if (pktMeta?.epoch != null && pktMeta.epoch !== startEpoch) return;
      if (pktMeta?.dimension != null && startDimension != null && pktMeta.dimension !== startDimension) return;
      if (getEpoch() !== startEpoch) {
        if (state === DIG_STATES.FINISHED) settleTerminal(DIG_STATES.UNKNOWN, { reason: 'epoch_changed' });
        return;
      }
      if (startDimension != null && getDimension() !== startDimension) {
        if (state === DIG_STATES.FINISHED) settleTerminal(DIG_STATES.UNKNOWN, { reason: 'dimension_changed' });
        return;
      }

      const broken = isBrokenState(bot, stateId, prevStateId);
      if (state === DIG_STATES.STARTED) {
        if (!broken) return; // Ignore non-broken block updates while actively digging.
        clearDigTimers();
        detachToolWatchers();
        clearTargetRefs();
        transition(DIG_STATES.FINISHED);
        settleTerminal(DIG_STATES.MATCHED, {
          reason: null,
          blockChange: { pos: { ...pos }, stateId, state: resolveBlockName(bot, stateId) },
        });
        return;
      }

      // State is FINISHED: status 2 already sent.
      if (broken) {
        settleTerminal(DIG_STATES.MATCHED, {
          reason: null,
          blockChange: { pos: { ...pos }, stateId, state: resolveBlockName(bot, stateId) },
        });
      } else {
        settleTerminal(DIG_STATES.REJECTED, {
          reason: 'rejected_by_server',
          blockChange: { pos: { ...pos }, stateId, state: resolveBlockName(bot, stateId) },
        });
      }
    };

    const onBlockChange = (rawPkt: unknown) => {
      const pkt = asRecord(rawPkt);
      const loc = asRecord(pkt?.location);
      if (!loc || typeof loc.x !== 'number' || typeof loc.y !== 'number' || typeof loc.z !== 'number') return;
      const stateId = typeof pkt?.type === 'number' ? pkt.type : null;
      handleBlockState({ x: loc.x, y: loc.y, z: loc.z }, stateId, pkt);
    };

    const onMultiBlockChange = (rawPkt: unknown) => {
      const pkt = asRecord(rawPkt);
      for (const entry of parseMultiBlockEntries(rawPkt)) {
        handleBlockState(entry.pos, entry.stateId, pkt);
        if (state !== DIG_STATES.STARTED && state !== DIG_STATES.FINISHED) break;
      }
    };

    const onScopeInvalidated = (reason = 'scope_changed') => {
      if (state === DIG_STATES.STARTED) {
        if (reason === 'death') {
          cancel(reason);
        } else {
          // On connection drop/respawn/epoch shift, cancel locally without writing to stale world.
          clearDigTimers();
          detachToolWatchers();
          clearTargetRefs();
          cleanupAllListeners();
          transition(DIG_STATES.CANCELLED);
          bot.emit?.('diggingAborted', block);
          resolve(makeReceipt({ reason }));
        }
      } else if (state === DIG_STATES.FINISHED) {
        settleTerminal(DIG_STATES.UNKNOWN, { reason });
      }
    };

    const onEpochChanged = (nextEpoch: unknown) => {
      if (nextEpoch !== startEpoch) onScopeInvalidated('epoch_changed');
    };
    const onDeath = () => onScopeInvalidated('death');
    const onRespawn = () => {
      if (startDimension != null && getDimension() !== startDimension) onScopeInvalidated('dimension_changed');
      else onScopeInvalidated('respawn');
    };
    const onEnd = () => onScopeInvalidated('disconnected');
    const onLifecycle = (rawEv: unknown) => {
      const ev = asRecord(rawEv);
      if (ev?.type === 'death') onScopeInvalidated('death');
      else if (ev?.type === 'dimension' || ev?.type === 'respawn') onScopeInvalidated(ev.type);
    };
    const onForcedMove = () => {
      if (state !== DIG_STATES.STARTED || !bot.entity?.position) return;
      const eyeHeight = typeof bot.entity.eyeHeight === 'number' ? bot.entity.eyeHeight : 1.62;
      const eye = new Vec3(bot.entity.position.x, bot.entity.position.y + eyeHeight, bot.entity.position.z);
      const center = new Vec3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5);
      if (center.distanceTo(eye) > 6.0) {
        cancel('forced_move_out_of_reach');
      }
    };
    const getEffectiveTps = () => {
      const samples = body?.telemetryData?.serverTpsSamples;
      if (!Array.isArray(samples) || samples.length === 0) return 20;
      const recent = samples.slice(-5).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      if (recent.length === 0) return 20;
      const avg = recent.reduce((sum: number, v: number) => sum + v, 0) / recent.length;
      return Math.min(20, Math.max(5, avg));
    };
    const onAbortSignal = () => {
      if (state === DIG_STATES.PREPARED) {
        cleanupAllListeners();
        transition(DIG_STATES.REJECTED);
        resolve(makeReceipt({
          reason: 'pre_send_aborted',
          error: notSentError(new ContractError(E.INTERRUPTED, 'Dig aborted before start.')),
        }));
      } else if (state === DIG_STATES.STARTED) {
        cancel('aborted');
      } else if (state === DIG_STATES.FINISHED) {
        settleTerminal(DIG_STATES.UNKNOWN, { reason: 'aborted' });
      }
    };

    const cleanupAllListeners = () => {
      if (listenersCleaned) return;
      listenersCleaned = true;
      clearDigTimers();
      clearConfirmTimer();
      detachToolWatchers();
      bot._client?.off?.('block_change', onBlockChange);
      bot._client?.off?.('multi_block_change', onMultiBlockChange);
      bot._client?.off?.('respawn', onRespawn);
      bot.off?.('death', onDeath);
      bot.off?.('respawn', onRespawn);
      bot.off?.('end', onEnd);
      bot.off?.('forcedMove', onForcedMove);
      body?.off?.('epoch', onEpochChanged);
      body?.off?.('lifecycle', onLifecycle);
      signal?.removeEventListener?.('abort', onAbortSignal);
      detachSoftYield();
    };

    function settleTerminal(terminalState: DigState, extra: Partial<DigReceipt> = {}) {
      if (state !== DIG_STATES.FINISHED && state !== DIG_STATES.PREPARED) return;
      clearDigTimers();
      clearConfirmTimer();
      detachToolWatchers();
      clearTargetRefs();
      cleanupAllListeners();
      transition(terminalState);
      if (terminalState === DIG_STATES.MATCHED) {
        const name = extra.blockChange?.state ?? 'air';
        const stateId = extra.blockChange?.stateId ?? 0;
        bot.emit?.('diggingCompleted', { position: makeBlockPosVec(pos), name, stateId, type: stateId });
      }
      resolve(makeReceipt(extra));
    }

    let stopSent = false;
    let wasInstantDig = false;

    function cancel(reason = 'cancelled'): boolean {
      if (state !== DIG_STATES.STARTED) return false;
      clearDigTimers();
      detachToolWatchers();
      clearTargetRefs();
      cleanupAllListeners();
      let abortSent = false;
      try {
        cancelSeq = nextSequenceId(bot, sequenceCounter);
        const written = sendBlockDig(bot, {
          status: 1,
          location: makeBlockPosVec(pos),
          face,
          sequence: cancelSeq,
        });
        abortSent = written !== false;
      } catch {
        cancelSeq = null;
        abortSent = false;
      }
      transition(DIG_STATES.CANCELLED);
      bot.emit?.('diggingAborted', block);
      const isCleanPreCommitAbort = !wasInstantDig && !stopSent && abortSent;
      resolve(makeReceipt(
        isCleanPreCommitAbort
          ? { reason: 'aborted_clean', rawReason: reason, effects: FX.CONFIRMED, abortedClean: true }
          : { reason, effects: FX.UNKNOWN }
      ));
      return true;
    }

    function finishDigging() {
      if (state !== DIG_STATES.STARTED) return;
      clearDigTimers();
      detachToolWatchers();
      clearTargetRefs();
      // NEVER write fake local air via bot._updateBlockState(pos, 0).
      try {
        stopSent = true;
        finishSeq = nextSequenceId(bot, sequenceCounter);
        const written = sendBlockDig(bot, {
          status: 2,
          location: makeBlockPosVec(pos),
          face,
          sequence: finishSeq,
        });
        if (written === false) {
          cleanupAllListeners();
          transition(DIG_STATES.FINISHED);
          settleTerminal(DIG_STATES.UNKNOWN, { reason: 'send_declined' });
          return;
        }
      } catch (err: unknown) {
        cleanupAllListeners();
        transition(DIG_STATES.FINISHED);
        settleTerminal(DIG_STATES.UNKNOWN, { reason: (err ? errorMessage(err) : '') || 'finish_send_failed' });
        return;
      }
      transition(DIG_STATES.FINISHED);
      if (signal?.aborted) {
        settleTerminal(DIG_STATES.UNKNOWN, { reason: 'aborted' });
        return;
      }
      if (getEpoch() !== startEpoch || (startDimension != null && getDimension() !== startDimension)) {
        settleTerminal(DIG_STATES.UNKNOWN, { reason: 'scope_changed' });
        return;
      }
      const tps = getEffectiveTps();
      const tpsScale = tps < 19 ? (20 / tps) : 1;
      const scaledConfirmMs = Math.ceil(effectiveConfirmMs * tpsScale);
      confirmTimer = setTimeout(() => {
        if (state === DIG_STATES.FINISHED) {
          settleTerminal(DIG_STATES.UNKNOWN, { reason: 'confirm_timeout' });
        }
      }, scaledConfirmMs);
    }

    const abortPreStartYield = () => {
      if (state !== DIG_STATES.PREPARED) return false;
      detachSoftYield();
      cleanupAllListeners();
      transition(DIG_STATES.ABORTED);
      const err = notSentError(new ContractError(E.INTERRUPTED, 'Dig yielded to owner before start.', {
        details: {
          reason: 'yielded_to_owner',
          dispatch: 'notSent',
          wholeCallNotSent: true,
          effects: FX.CONFIRMED,
        },
      }));
      resolve(makeReceipt({ reason: 'yielded_to_owner', dispatch: 'notSent', effects: FX.CONFIRMED, error: err }));
      return true;
    };

    const enterStarted = (waitTime: number, resolvedFace: number) => {
      if (state !== DIG_STATES.PREPARED) return;
      if (softYieldSignal?.aborted) {
        abortPreStartYield();
        return;
      }
      detachSoftYield();
      if (signal?.aborted || getEpoch() !== startEpoch || (startDimension != null && getDimension() !== startDimension)) {
        const err = notSentError(new ContractError(
          signal?.aborted ? E.INTERRUPTED : E.EPOCH_STALE,
          signal?.aborted ? 'Dig aborted before start.' : 'Dig scope changed before start.'
        ));
        cleanupAllListeners();
        transition(DIG_STATES.REJECTED);
        resolve(makeReceipt({ reason: 'pre_send_aborted', error: err }));
        return;
      }

      if (activeStartedSession && activeStartedSession.state === DIG_STATES.STARTED) {
        activeStartedSession.cancel('superseded_by_new_dig');
      }

      face = resolvedFace;
      initialTool = heldToolSnapshot(bot, ledger);

      bot._client?.on?.('block_change', onBlockChange);
      bot._client?.on?.('multi_block_change', onMultiBlockChange);
      bot._client?.on?.('respawn', onRespawn);
      bot.on?.('death', onDeath);
      bot.on?.('respawn', onRespawn);
      bot.on?.('end', onEnd);
      bot.on?.('forcedMove', onForcedMove);
      body?.on?.('epoch', onEpochChanged);
      body?.on?.('lifecycle', onLifecycle);
      signal?.removeEventListener?.('abort', onAbortSignal);
      signal?.addEventListener?.('abort', onAbortSignal, { once: true });

      bot.on?.('heldItemChanged', onHeldToolCheck);
      bot._client?.on?.('held_item_slot', onHeldToolCheck);
      bot._client?.on?.('set_slot', onSlotPacket);
      bot._client?.on?.('window_items', onSlotPacket);
      body?.on?.('serverInventory', onHeldToolCheck);

      let sentStart: unknown;
      try {
        startSeq = nextSequenceId(bot, sequenceCounter);
        sentStart = sendBlockDig(bot, {
          status: 0,
          location: makeBlockPosVec(pos),
          face,
          sequence: startSeq,
        });
      } catch (err) {
        cleanupAllListeners();
        const notSent = notSentError(err);
        transition(DIG_STATES.REJECTED);
        resolve(makeReceipt({ reason: 'send_failed', error: notSent }));
        return;
      }
      if (sentStart === false) {
        cleanupAllListeners();
        const declined = notSentError(new ContractError(E.BODY_BUSY, 'Dig start packet declined.'));
        transition(DIG_STATES.REJECTED);
        resolve(makeReceipt({ reason: 'send_declined', error: declined }));
        return;
      }

      bot.targetDigBlock = block;
      bot.targetDigFace = face;
      activeStartedSession = session;
      transition(DIG_STATES.STARTED);

      const startedAtMono = performance.now();
      const startTps = getEffectiveTps();
      const startTpsScale = startTps < 19 ? (20 / startTps) : 1;
      let plannedDelayMs = Math.max(0, Number.isFinite(waitTime) ? Math.ceil(waitTime * startTpsScale) : 0);
      wasInstantDig = !(Number.isFinite(waitTime) && waitTime > 0);
      let initialNotOnGround = bot.entity?.onGround === false;
      const getEyeBlock = typeof bot._getBlockAtEyeLevel === 'function'
        ? (bot._getBlockAtEyeLevel as () => BlockLike | null)
        : null;
      let initialInWater = isWaterBlock(getEyeBlock ? getEyeBlock.call(bot) : undefined);

      bot.swingArm?.();
      swingInterval = setInterval(() => {
        if (state !== DIG_STATES.STARTED) return;
        bot.swingArm?.();
      }, swingIntervalMs);
      swingInterval.unref?.();

      // Sample onGround / underwater eye state every tick (50ms), decoupled from 350ms arm swing.
      if (plannedDelayMs > 0) {
        mediumCheckInterval = setInterval(() => {
          if (state !== DIG_STATES.STARTED) return;
          const curNotOnGround = bot.entity?.onGround === false;
          const curInWater = isWaterBlock(getEyeBlock ? getEyeBlock.call(bot) : undefined);
          if ((curNotOnGround && !initialNotOnGround) || (curInWater && !initialInWater)) {
            initialNotOnGround = initialNotOnGround || curNotOnGround;
            initialInWater = initialInWater || curInWater;
            const recomputed = typeof bot.digTime === 'function' ? bot.digTime(block) : computeDigTime(block);
            if (Number.isFinite(recomputed) && recomputed > plannedDelayMs) {
              plannedDelayMs = Math.min(recomputed, plannedDelayMs * 5 + 200);
              const rem = Math.max(50, plannedDelayMs - (performance.now() - startedAtMono));
              if (waitTimeout) clearTimeout(waitTimeout);
              waitTimeout = setTimeout(finishDigging, rem);
            }
          }
        }, 50);
        mediumCheckInterval.unref?.();
      }

      waitTimeout = setTimeout(finishDigging, plannedDelayMs);
    };

    const session: DigSessionHandle = {
      get state() {
        return state;
      },
      get transitions() {
        return [...transitions];
      },
      pos,
      get face() {
        return face;
      },
      get startSeq() {
        return startSeq;
      },
      get finishSeq() {
        return finishSeq;
      },
      get cancelSeq() {
        return cancelSeq;
      },
      promise,
      cancel: (reason = 'cancelled') => cancel(reason),
    };

    transition(DIG_STATES.PREPARED);

    if (softYieldSignal?.aborted) {
      abortPreStartYield();
      return session;
    }

    const waitTime = typeof bot.digTime === 'function' ? bot.digTime(block) : computeDigTime(block);
    if (waitTime === Infinity) {
      const err = notSentError(new ContractError(E.BAD_ARGUMENT, `dig time for ${block?.name ?? String(block)} is Infinity`));
      transition(DIG_STATES.REJECTED);
      resolve(makeReceipt({ reason: 'unbreakable', error: err }));
      return session;
    }

    if (forceLook === 'ignore') {
      const resolvedFace = typeof digFace === 'object' && digFace !== null ? normalToFace(digFace) : 1;
      enterStarted(waitTime, resolvedFace);
    } else {
      if (signal?.aborted) {
        const err = notSentError(new ContractError(E.INTERRUPTED, 'Dig aborted before start.'));
        transition(DIG_STATES.REJECTED);
        resolve(makeReceipt({ reason: 'pre_send_aborted', error: err }));
        return session;
      }
      signal?.addEventListener?.('abort', onAbortSignal, { once: true });
      if (softYieldSignal) {
        onPreStartSoftYield = () => { abortPreStartYield(); };
        softYieldSignal.addEventListener?.('abort', onPreStartSoftYield, { once: true });
      }
      resolveDigFace(bot, block, forceLook, digFace)
        .then(({ face: resolvedFace }) => {
          if (state !== DIG_STATES.PREPARED) {
            detachSoftYield();
            return;
          }
          const updatedWait = typeof bot.digTime === 'function' ? bot.digTime(block) : computeDigTime(block);
          if (updatedWait === Infinity) {
            cleanupAllListeners();
            const err = notSentError(new ContractError(E.BAD_ARGUMENT, `dig time for ${block?.name ?? String(block)} is Infinity`));
            transition(DIG_STATES.REJECTED);
            resolve(makeReceipt({ reason: 'unbreakable', error: err }));
            return;
          }
          enterStarted(updatedWait, resolvedFace);
        })
        .catch((err) => {
          cleanupAllListeners();
          if (state === DIG_STATES.PREPARED) {
            transition(DIG_STATES.REJECTED);
            resolve(makeReceipt({ reason: 'prepare_failed', error: notSentError(err) }));
          }
        });
    }

    return session;
  }

  async function dig(
    block: BlockLike | null | undefined,
    forceLook: boolean | 'ignore' = true,
    digFace: DigFaceInput | ((...args: unknown[]) => void) = 'auto',
    runOpts: DigRunOptions = {},
  ): Promise<DigReceipt> {
    const resolvedDigFace: DigFaceInput = typeof digFace === 'function' || !digFace ? 'auto' : digFace;
    const session = startDig(block, forceLook, resolvedDigFace, runOpts);
    const receipt = await session.promise;
    if (receipt.state === DIG_STATES.MATCHED) {
      return receipt;
    }
    if (receipt.error) {
      throw receipt.error;
    }
    if (receipt.state === DIG_STATES.ABORTED) {
      throw notSentError(new ContractError(E.INTERRUPTED, 'Digging yielded before start.', {
        details: { dispatch: 'notSent', wholeCallNotSent: true, effects: FX.CONFIRMED, state: receipt.state, pos: receipt.pos, reason: receipt.reason ?? 'yielded_to_owner' },
      }));
    }
    if (receipt.state === DIG_STATES.CANCELLED) {
      if (receipt.abortedClean === true && receipt.effects === FX.CONFIRMED) {
        throw new ContractError(E.INTERRUPTED, 'Digging aborted cleanly before finish.', {
          details: {
            dispatch: 'sent',
            effects: FX.CONFIRMED,
            state: receipt.state,
            pos: receipt.pos,
            reason: 'aborted_clean',
            ...(receipt.rawReason ? { rawReason: receipt.rawReason } : {}),
          },
        });
      }
      throw new ContractError(E.INTERRUPTED, 'Digging aborted.', {
        details: { dispatch: 'sent', effects: FX.UNKNOWN, state: receipt.state, pos: receipt.pos, reason: receipt.reason },
      });
    }
    if (receipt.state === DIG_STATES.REJECTED) {
      throw new ContractError(E.POLICY_DENIED, receipt.reason || 'Dig rejected by server.', {
        details: {
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          rejected: true,
          state: receipt.state,
          pos: receipt.pos,
          reason: receipt.reason || 'rejected_by_server',
        },
      });
    }
    throw new ContractError(E.UNCONFIRMED_EFFECT, receipt.reason || 'Dig not confirmed by server.', {
      details: {
        dispatch: 'sent',
        effects: FX.UNKNOWN,
        state: receipt.state,
        pos: receipt.pos,
        reason: receipt.reason,
      },
    });
  }

  function stopDigging() {
    if (activeStartedSession && activeStartedSession.state === DIG_STATES.STARTED) {
      activeStartedSession.cancel('stopDigging');
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopDigging();
    bot._client?.off?.('acknowledge_player_digging', onAckPacket);
  }

  return {
    get ackWatermark() {
      return ackWatermark;
    },
    get activeSession() {
      return activeStartedSession;
    },
    startDig,
    dig,
    stopDigging,
    canDigBlock,
    digTime: computeDigTime,
    getBlockAtEyeLevel,
    destroy,
  };
}

/**
 * Installs the Protocol 763 dig state machine onto a Mineflayer `bot` instance.
 */
export function installDig763(bot: MineflayerBotLike, options: Dig763Options = {}): Dig763Controller {
  const controller = createDig763Controller(bot, options);
  bot.targetDigBlock = null;
  bot.targetDigFace = null;
  bot.lastDigTime = null;
  bot._getBlockAtEyeLevel = controller.getBlockAtEyeLevel;
  Reflect.set(bot, 'dig', controller.dig);
  bot.stopDigging = controller.stopDigging;
  bot.canDigBlock = controller.canDigBlock;
  bot.digTime = controller.digTime;
  bot.dig763 = controller;
  return controller;
}

/**
 * Mineflayer plugin factory replacing the legacy string-patching plugin.
 */
export function createDig763Plugin(options: Dig763Options = {}) {
  return function dig763Plugin(bot: MineflayerBotLike, pluginOptions: Dig763Options = {}): Dig763Controller {
    return installDig763(bot, { ...options, ...pluginOptions });
  };
}
