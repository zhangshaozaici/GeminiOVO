import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { Goals } from '../navigation/index.js';
import { cell, distance, offset } from '../navigation/terrain.js';
import {
  isOutsidePickupZone,
  itemVariantKey,
  planDiscardCorridor,
  planRoomClear,
  resolveMaxStackSize,
  STORAGE_SLOTS_END,
  STORAGE_SLOTS_START,
} from '../inventory/capacity.js';
import { planMinimalDropClicks } from '../inventory/window-clicks.js';
import { abortReason, check as checkSignal, error, wholeNotSent } from '../world/driver-helpers.js';
import {
  asFiniteNumber,
  asRecord,
  errorCode,
  type ConnectedMineflayerBotLike,
  type MinecraftDataLike,
  type OperationContextLike,
  type SlotItemLike,
  type TerrainCellLike,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from '../protocol/types.js';
import {
  ENTITY_ACTION_1201,
  canWriteClientPacket,
  writeClientPacket,
} from '../protocol/protocol-adapter.js';

const CONTROL_KEYS = new Set(['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']);

interface ControlMutationRecordLike {
  markInput?(): void;
  beginMutation?(meta?: UnknownRecord): unknown;
  confirmMutation?(handle: unknown): void;
}

interface ControlOpLike extends OperationContextLike {
  bot: ConnectedMineflayerBotLike;
  epoch: number;
  signal: AbortSignal;
  guard: () => void;
  wait?<T>(p: Promise<T> | T): Promise<Awaited<T>>;
  _dispatched?: boolean;
  markDispatched?(): void;
  markFirstInput?(): void;
  mutationRecord?: ControlMutationRecordLike;
}

interface ControlTerrainCell extends TerrainCellLike {
  isAir?: boolean;
  isHazard?: boolean;
  isWaterVolume?: boolean;
  isSolidFloor?: boolean;
}

interface ControlTerrainView extends TerrainViewLike {
  at(pos: Vec3Like): ControlTerrainCell;
  clearRay?(a: Vec3Like, b: Vec3Like): boolean;
}

interface DropInventoryScope {
  slot(index: number): SlotItemLike | null;
  cursor(): SlotItemLike | null;
  valid(): boolean;
  sent?: boolean;
  [key: string]: unknown;
}

export interface ObservedDropLike {
  id: number;
  item?: string;
  variantKey?: string;
  count?: number;
  pos?: Vec3Like;
  [key: string]: unknown;
}

interface ControlSessionLike {
  bot?: ConnectedMineflayerBotLike;
  ended?: boolean;
  slotReceipt?: number;
  excludedDropIds: Set<number>;
}

interface ControlDriverLike {
  epoch: number;
  data?: MinecraftDataLike;
  ledger?: unknown;
  session?: ControlSessionLike | null;
  _activeControlKeys?: Set<string>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  operation<T = unknown>(
    ctx: OperationContextLike | null | undefined,
    fn: (op: ControlOpLike) => T,
    cap?: string | null,
    target?: unknown
  ): Promise<Awaited<T>>;
  terrain?(): ControlTerrainView;
  lookAt?(target: Vec3Like, op: OperationContextLike): Promise<unknown>;
  sendLookPacket?(yaw: number, pitch: number, op: OperationContextLike): void;
  aimOnWire?(point: Vec3Like, op: OperationContextLike): Promise<unknown>;
  trackPlayer?(name: string): unknown;
  authoritativeCount(name: string, lastSlot?: number): number;
  inventoryWindow(window: WindowLike | null | undefined, op: OperationContextLike): UnknownRecord;
  inventoryReady?(scope: DropInventoryScope): Promise<boolean>;
  inventoryWaitMs(op: OperationContextLike, maximum?: number): number;
  inventoryClick?(
    scope: DropInventoryScope,
    slot: number,
    button: number,
    mode: number,
    afterSlot: SlotItemLike | null,
    afterCursor: SlotItemLike | null,
    onSend?: () => void
  ): Promise<unknown>;
  _dispatchRawWindowClick?(
    scope: DropInventoryScope,
    slot: number,
    button: number,
    mode: number,
    onSend?: () => void
  ): Promise<unknown>;
  inventoryEvidence?(scope: DropInventoryScope, check: () => boolean): Promise<boolean>;
  waitForCondition(
    op: { guard: () => void; signal: AbortSignal },
    checkFn: () => boolean,
    timeoutMs: number,
    events: readonly (readonly [unknown, string])[]
  ): Promise<boolean>;
  runNavigation?(goal: unknown, spec: unknown, op: OperationContextLike): Promise<UnknownRecord>;
}

interface RoomClearPlanLike {
  ok: boolean;
  reason?: string;
  slot?: number;
  count?: number;
  throwAim?: Vec3Like | null;
  stepAwayPos?: Vec3Like | null;
  selfClearingThrow?: boolean;
}

interface DiscardCorridorLike {
  throwAim?: Vec3Like | null;
  stepAwayPos?: Vec3Like | null;
  selfClearingThrow?: boolean;
}

function blocked(reason: string, extra: UnknownRecord = {}) {
  return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason, ...extra };
}

function isSoftYieldError(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && (value as { _softYield?: unknown })._softYield);
}

function runResolveMaxStackSize(stack: SlotItemLike, data: MinecraftDataLike | null | undefined): number {
  return resolveMaxStackSize(stack, data ?? null);
}

/**
 * Turns the player's camera toward a coordinate, yaw/pitch angles, or visible entity.
 */
export async function executeLook(
  driver: ControlDriverLike,
  args: UnknownRecord = {},
  ctx: OperationContextLike = {}
) {
  const toRec = asRecord(args.to);
  const hasTo = toRec !== null;
  const hasEntity = typeof args.entityId === 'number' && Number.isSafeInteger(args.entityId);
  const hasYaw = typeof args.yaw === 'number' && Number.isFinite(args.yaw);
  const hasPitch = typeof args.pitch === 'number' && Number.isFinite(args.pitch);
  const hasAngles = hasYaw || hasPitch;
  if ([hasTo, hasEntity, hasAngles].filter(Boolean).length !== 1) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Look requires exactly one of { to }, { entityId }, or { yaw/pitch }.', undefined));
  }

  return driver.operation(ctx, async (op: ControlOpLike) => {
    const { bot, guard, signal, wait } = op;
    const isIdleGaze = Boolean(ctx?.isReflex || op.isReflex);
    const instant = args.instant !== undefined ? args.instant !== false : !isIdleGaze;
    if (hasEntity) {
      const entity = bot.entities?.[args.entityId as number];
      if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
      const eyeTarget = offset(entity.position, 0, asFiniteNumber(entity.eyeHeight) ?? (entity.height ?? 1) * 0.5, 0);
      await driver.lookAt?.(eyeTarget, deriveOperationContext(op, { instant }));
    } else if (hasTo && toRec) {
      if (!(['x', 'y', 'z'] as const).every((k) => typeof toRec[k] === 'number' && Number.isFinite(toRec[k]))) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Look { to } requires finite x, y, z.', undefined));
      }
      await driver.lookAt?.({ x: toRec.x as number, y: toRec.y as number, z: toRec.z as number }, deriveOperationContext(op, { instant }));
    } else {
      guard();
      const targetYaw = hasYaw ? (args.yaw as number) : (bot.entity?.yaw ?? 0);
      const targetPitch = hasPitch ? (args.pitch as number) : (bot.entity?.pitch ?? 0);
      if (typeof bot.look === 'function') {
        const initial = bot.entity;
        const initYaw = initial?.yaw;
        const initPitch = initial?.pitch;
        const cancel = () => {
          try {
            const target = bot.entity;
            const cy = target === initial ? (target?.yaw ?? initYaw) : target?.yaw;
            const cp = target === initial ? (target?.pitch ?? initPitch) : target?.pitch;
            if (typeof cy === 'number' && Number.isFinite(cy) && typeof cp === 'number' && Number.isFinite(cp)) {
              Promise.resolve(bot.look?.(cy, cp, true)).catch(() => {});
            }
          } catch { /* ignore: best-effort look restore on abort */ }
        };
        const wasDispatched = Boolean(op._dispatched);
        op.markDispatched?.();
        let onAbort: (() => void) | undefined;
        const aborted = signal
          ? new Promise<never>((_, reject) => {
              onAbort = () => {
                try {
                  cancel();
                } finally {
                  reject(abortReason(signal));
                }
              };
              signal.addEventListener('abort', onAbort, { once: true });
            })
          : null;
        aborted?.catch(() => {});
        try {
          const res: unknown = bot.look(targetYaw, targetPitch, instant);
          if (res === false) {
            if (!wasDispatched) op._dispatched = false;
            guard();
          } else if (res !== undefined) {
            op.markFirstInput?.();
            op.mutationRecord?.markInput?.();
            const p = Promise.resolve(res);
            p.catch(() => {});
            if (signal?.aborted) {
              throw abortReason(signal);
            }
            const awaited = wait ? wait(p) : p;
            await (aborted ? Promise.race([awaited, aborted]) : awaited);
          }
        } finally {
          if (onAbort) signal?.removeEventListener('abort', onAbort);
        }
      }
      guard();
      driver.sendLookPacket?.(targetYaw, targetPitch, op);
    }
    return {
      status: 'ok',
      yaw: bot.entity.yaw,
      pitch: bot.entity.pitch,
      effects: FX.CONFIRMED,
    };
  });
}

/**
 * Executes a bounded in-game movement/posture key press or vehicle dismount.
 */
export async function executeControl(
  driver: ControlDriverLike,
  args: UnknownRecord = {},
  ctx: OperationContextLike = {}
) {
  const action = args.action;
  if (typeof action !== 'string' || (action !== 'dismount' && action !== 'wake' && !CONTROL_KEYS.has(action))) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Unsupported control action "${String(action)}".`, undefined));
  }
  const active = args.active ?? true;
  if (typeof active !== 'boolean') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "active" must be boolean.', undefined));
  }
  const durationMs = args.durationMs ?? 250;
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 5000) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "durationMs" must be integer 0..5000.', undefined));
  }

  return driver.operation(ctx, async (op: ControlOpLike) => {
    const { bot, guard, signal } = op;
    if (action === 'dismount') {
      if (!bot.vehicle) {
        return { status: 'ok', dismounted: false, alreadyDismounted: true, effects: FX.CONFIRMED };
      }
      if (args.force !== true && typeof driver.terrain === 'function' && bot.entity?.position) {
        const t = driver.terrain();
        const cx = Math.floor(bot.entity.position.x);
        const cy = Math.floor(bot.entity.position.y);
        const cz = Math.floor(bot.entity.position.z);
        let sawLoaded = false;
        let sawSafe = false;
        for (let dx = -1; dx <= 1 && !sawSafe; dx++) {
          for (let dz = -1; dz <= 1 && !sawSafe; dz++) {
            const b = t.at({ x: cx + dx, y: cy, z: cz + dz });
            const below = t.at({ x: cx + dx, y: cy - 1, z: cz + dz });
            if (b?.loaded || below?.loaded) sawLoaded = true;
            if (b?.isLava || below?.isLava) continue;
            if (b?.isWaterVolume || below?.isWaterVolume) { sawSafe = true; break; }
            for (let drop = 0; drop <= 3; drop++) {
              const sup = t.at({ x: cx + dx, y: cy - drop - 1, z: cz + dz });
              if (sup?.loaded && sup.isSolidFloor && !sup.isHazard && !sup.isLava) { sawSafe = true; break; }
            }
          }
        }
        if (sawLoaded && !sawSafe) {
          return {
            status: 'blocked',
            dispatch: 'notSent',
            dismounted: false,
            reason: 'unsafe_dismount_location',
            effects: FX.CONFIRMED,
          };
        }
      }
      let sneaking = false;
      try {
        guard();
        if (typeof bot.dismount === 'function') {
          const wasDispatched = Boolean(op._dispatched);
          op.markDispatched?.();
          const dismountRes: unknown = bot.dismount();
          if (dismountRes === false) {
            if (!wasDispatched) op._dispatched = false;
          } else {
            op.markFirstInput?.();
            op.mutationRecord?.markInput?.();
          }
          if (dismountRes !== undefined && op.wait) await op.wait(dismountRes);
        } else if (typeof bot.setControlState === 'function') {
          op.markDispatched?.();
          bot.setControlState('sneak', true);
          sneaking = true;
          op.markFirstInput?.();
          op.mutationRecord?.markInput?.();
        }
        if (bot.vehicle) {
          const deadline = Math.max(500, Math.min(durationMs || 800, 1500));
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onDismount: (() => void) | undefined;
          let onAbort: (() => void) | undefined;
          try {
            await new Promise<void>((resolve, reject) => {
              onDismount = () => {
                if (!bot.vehicle) resolve();
                else queueMicrotask(() => {
                  if (!bot.vehicle) resolve();
                });
              };
              onAbort = () => reject(abortReason(signal));
              if (signal.aborted) {
                onAbort();
                return;
              }
              bot.on?.('dismount', onDismount);
              signal.addEventListener('abort', onAbort, { once: true });
              timer = setTimeout(resolve, deadline);
              if (!bot.vehicle) resolve();
            });
          } finally {
            clearTimeout(timer);
            if (onDismount) bot.off?.('dismount', onDismount);
            if (onAbort) signal.removeEventListener('abort', onAbort);
          }
        }
        return {
          status: bot.vehicle ? 'unconfirmed' : 'ok',
          dismounted: !bot.vehicle,
          effects: bot.vehicle ? FX.UNKNOWN : FX.CONFIRMED,
        };
      } finally {
        if (sneaking) bot.setControlState?.('sneak', false);
      }
    }

    if (action === 'wake') {
      if (!bot.isSleeping) {
        return { status: 'ok', woke: false, alreadyAwake: true, effects: FX.CONFIRMED };
      }
      guard();
      op.markDispatched?.();
      let wakePromise: unknown = undefined;
      if (typeof bot.wake === 'function') {
        wakePromise = bot.wake();
      } else if (canWriteClientPacket(bot) && bot.entity?.id != null) {
        writeClientPacket(bot, 'entity_action', { entityId: bot.entity.id, actionId: ENTITY_ACTION_1201.LEAVE_BED, jumpBoost: 0 });
      }
      op.markFirstInput?.();
      op.mutationRecord?.markInput?.();
      if (wakePromise && typeof (wakePromise as PromiseLike<unknown>).then === 'function') {
        try {
          if (op.wait) await op.wait(wakePromise as Promise<unknown>);
          else await (wakePromise as Promise<unknown>);
        } catch { /* ignore: wake wait falls through to sleeping state check */ }
      }
      if (bot.isSleeping) {
        const deadline = Math.min(Math.max(durationMs || 800, 500), 1500);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onWake: (() => void) | undefined;
        let onAbort: (() => void) | undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            onWake = () => {
              if (!bot.isSleeping) resolve();
              else queueMicrotask(() => { if (!bot.isSleeping) resolve(); });
            };
            onAbort = () => reject(abortReason(signal));
            if (signal.aborted) { onAbort(); return; }
            bot.on?.('wake', onWake);
            signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(resolve, deadline);
            if (!bot.isSleeping) resolve();
          });
        } finally {
          clearTimeout(timer);
          if (onWake) bot.off?.('wake', onWake);
          if (onAbort) signal.removeEventListener('abort', onAbort);
        }
      }
      return {
        status: bot.isSleeping ? 'unconfirmed' : 'ok',
        woke: !bot.isSleeping,
        effects: bot.isSleeping ? FX.UNKNOWN : FX.CONFIRMED,
      };
    }

    guard();
    if (typeof bot.setControlState === 'function') {
      op.markDispatched?.();
      bot.setControlState(action, active);
      op.markFirstInput?.();
      op.mutationRecord?.markInput?.();
    }
    if (!active || durationMs === 0) {
      const keys = (driver._activeControlKeys ??= new Set());
      if (active) keys.add(action);
      else keys.delete(action);
      return { status: 'ok', action, active, durationMs: 0, effects: FX.CONFIRMED };
    }
    try {
      await delay(durationMs, undefined, { signal });
      return { status: 'ok', action, active, durationMs, effects: FX.CONFIRMED };
    } finally {
      driver._activeControlKeys?.delete(action);
      bot.setControlState?.(action, false);
    }
  });
}

/**
 * Packet-free wait for a bounded duration or the next matching server event.
 */
export async function executeWait(
  driver: ControlDriverLike,
  args: UnknownRecord = {},
  ctx: OperationContextLike = {}
) {
  const durationMs = args.durationMs ?? 500;
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 15_000) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Wait durationMs must be integer 0..15000.', undefined));
  }
  const until = args.until ?? null;
  if (until !== null && until !== 'block' && until !== 'inventory' && until !== 'window' && until !== 'drop') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Wait until must be block, inventory, window, or drop.', undefined));
  }

  ctx.guard?.();
  if (ctx.signal) checkSignal(ctx.signal);
  const softYieldSignal = ctx.softYieldSignal instanceof AbortSignal ? ctx.softYieldSignal : null;
  if (softYieldSignal?.aborted) {
    return { status: 'blocked', dispatch: 'notSent', reason: 'yielded_to_owner', waitedMs: 0, event: null, effects: FX.CONFIRMED };
  }
  if (until === 'window' && !driver.session?.bot) {
    return blocked('not_connected');
  }
  const startedAt = Date.now();
  const startEpoch = driver.epoch;
  const softYieldResult = () => ({
    status: 'blocked',
    dispatch: 'notSent',
    reason: 'yielded_to_owner',
    waitedMs: Date.now() - startedAt,
    event: null,
    effects: FX.CONFIRMED,
  });
  const waitController = new AbortController();
  const signal = waitController.signal;
  const ctxSignal = ctx.signal;
  const onCtxAbort = () => { if (ctxSignal) waitController.abort(abortReason(ctxSignal)); };
  const onSoftYield = () => {
    const softErr = Object.assign(error(E.INTERRUPTED, 'Wait yielded to owner.', undefined), { _softYield: true });
    waitController.abort(softErr);
  };
  const onEpoch = (nextEpoch: unknown) => {
    if (nextEpoch !== startEpoch) {
      waitController.abort(error(E.EPOCH_STALE, 'Body generation changed.', undefined));
    }
  };
  if (ctx.signal) {
    if (ctx.signal.aborted) onCtxAbort();
    else ctx.signal.addEventListener('abort', onCtxAbort, { once: true });
  }
  if (softYieldSignal) {
    if (softYieldSignal.aborted) onSoftYield();
    else softYieldSignal.addEventListener('abort', onSoftYield, { once: true });
  }
  driver.on?.('epoch', onEpoch);

  try {
    if (driver.epoch !== startEpoch) throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
    if (isSoftYieldError(signal.reason)) return softYieldResult();
    checkSignal(signal);

    if (!until || durationMs === 0) {
      if (durationMs > 0) {
        try {
          await delay(durationMs, undefined, { signal });
        } catch (err: unknown) {
          if (isSoftYieldError(signal.reason) || isSoftYieldError(err)) return softYieldResult();
          if (err instanceof ContractError) throw err;
          if (signal.aborted) throw abortReason(signal);
          const errName = err && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
          if (errName === 'AbortError' || errorCode(err) === 'ABORT_ERR') {
            throw error(E.INTERRUPTED, 'Wait interrupted.', undefined);
          }
          throw err;
        }
      }
      if (isSoftYieldError(signal.reason)) return softYieldResult();
      ctx.guard?.();
      if (driver.epoch !== startEpoch) throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
      return { status: 'ok', waitedMs: Date.now() - startedAt, event: null, effects: FX.CONFIRMED };
    }

    const eventSource = until === 'window' ? driver.session?.bot : driver;
    const eventName =
      until === 'block'
        ? 'serverBlock'
        : until === 'inventory'
          ? 'serverInventory'
          : until === 'window'
            ? 'windowOpen'
            : 'drop';

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onEvent: ((payload: unknown) => void) | undefined;
    let onAbort: (() => void) | undefined;
    let matched: unknown;
    try {
      matched = await new Promise<unknown>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          if (onEvent) eventSource?.off?.(eventName, onEvent);
          if (onAbort) signal.removeEventListener('abort', onAbort);
        };
        onEvent = (rawPayload: unknown) => {
          const payload = asRecord(rawPayload);
          if (payload?.epoch != null && payload.epoch !== startEpoch) return;
          if (driver.epoch !== startEpoch) {
            cleanup();
            reject(error(E.EPOCH_STALE, 'Body generation changed.', undefined));
            return;
          }
          cleanup();
          resolve(rawPayload ?? { received: true });
        };
        onAbort = () => {
          cleanup();
          reject(isSoftYieldError(signal.reason) ? signal.reason : abortReason(signal));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        eventSource?.on?.(eventName, onEvent);
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          cleanup();
          resolve(null);
        }, durationMs);
      });
    } catch (err: unknown) {
      if (isSoftYieldError(err) || isSoftYieldError(signal.reason)) return softYieldResult();
      throw err;
    } finally {
      clearTimeout(timer);
      if (onEvent) eventSource?.off?.(eventName, onEvent);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    ctx.guard?.();
    if (driver.epoch !== startEpoch) throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);

    return {
      status: 'ok',
      waitedMs: Date.now() - startedAt,
      event: matched ? until : null,
      effects: FX.CONFIRMED,
    };
  } finally {
    ctx.signal?.removeEventListener?.('abort', onCtxAbort);
    softYieldSignal?.removeEventListener?.('abort', onSoftYield);
    driver.off?.('epoch', onEpoch);
  }
}

/**
 * Throws a stack or item count and records only the spawned drop entity ID
 * in pickup exclusions, never creating spatial drop-zone deadlocks.
 */
export async function executeDrop(
  driver: ControlDriverLike,
  args: UnknownRecord = {},
  ctx: OperationContextLike = {}
) {
  const auto = args.auto === true;
  if ((args.toPlayer != null || args.toEntityId != null) && args.stepAway === true) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Params "toPlayer"/"toEntityId" and "stepAway: true" cannot be combined.', undefined));
  }
  if (args.toPlayer != null && args.toEntityId != null) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Params "toPlayer" and "toEntityId" cannot be combined.', undefined));
  }
  let count: number | undefined = typeof args.count === 'number' ? args.count : undefined;
  if (args.count !== undefined || !auto) {
    const rawCount = args.count ?? 1;
    if (typeof rawCount !== 'number' || !Number.isSafeInteger(rawCount) || rawCount < 1 || rawCount > 64) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Drop count must be integer 1..64.', undefined));
    }
    count = rawCount;
  }
  if (!auto && args.slot == null && typeof args.item !== 'string') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Drop requires slot or item name.', undefined));
  }
  if (args.keepItems !== undefined) {
    if (!Array.isArray(args.keepItems) || args.keepItems.some((entry) => typeof entry !== 'string' || !entry.trim())) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "keepItems" must be an array of non-empty strings.', undefined));
    }
  }

  return driver.operation(ctx, async (op: ControlOpLike) => {
    const { bot, epoch } = op;
    const s = driver.session;
    if (!s) throw error(E.NOT_CONNECTED, 'No connected bot.');
    const dimension = bot.game?.dimension ?? 'overworld';
    if (bot.currentWindow || typeof bot.clickWindow !== 'function') {
      return blocked('window_busy');
    }

    const scope = driver.inventoryWindow(bot.inventory, op) as DropInventoryScope;
    if (driver.inventoryReady && !(await driver.inventoryReady(scope))) {
      return blocked('inventory_unconfirmed');
    }

    const terrain = typeof driver.terrain === 'function' ? driver.terrain() : null;
    const strictRetreat = auto && args.stepAway === true;
    const yaw = bot.entity.yaw ?? 0;
    const avoidHeading = args.avoidHeading ?? args.workHeading ?? ctx?.avoidHeading ?? ctx?.workHeading ??
      (strictRetreat ? { x: -Math.sin(yaw), z: -Math.cos(yaw) } : null);
    const normalizeKeepList = (list: unknown): string[] =>
      Array.isArray(list)
        ? list
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map((entry) => entry.trim().replace(/^minecraft:/, ''))
        : [];
    const effectiveKeepItems = [
      ...new Set([...normalizeKeepList(ctx?.keepItems), ...normalizeKeepList(args.keepItems)]),
    ];
    let slot = typeof args.slot === 'number' ? args.slot : undefined;
    let resolvedCount = count ?? 1;
    let throwAim: Vec3Like | null = null;
    let stepAwayPos: Vec3Like | null = null, selfClearingThrow = Boolean(args.selfClearingThrow);
    let dropPlan: Array<{ slot: number; stack: SlotItemLike; count: number }> = [];

    if (auto) {
      const plan = planRoomClear({
        ledger: driver.ledger,
        terrain,
        pos: bot.entity.position,
        allowAutoDrop: typeof ctx.allowAutoDrop === 'boolean' ? ctx.allowAutoDrop : undefined,
        keepItems: effectiveKeepItems,
        data: driver.data,
        requireCorridor: !args.toPlayer,
        requireStepAway: args.stepAway === true && !args.toPlayer,
        avoidHeading,
      }) as RoomClearPlanLike;
      if (!plan.ok || plan.slot == null || plan.count == null) {
        return blocked(plan.reason ?? 'no_droppable_item');
      }
      if (args.count !== undefined && args.count !== plan.count) {
        return blocked('auto_drop_must_free_slot');
      }
      slot = plan.slot;
      resolvedCount = plan.count;
      throwAim = plan.throwAim ?? null;
      stepAwayPos = plan.stepAwayPos ?? null;
      selfClearingThrow = Boolean(args.selfClearingThrow ?? plan.selfClearingThrow);
      const autoStack = scope.slot(slot);
      if (!autoStack || (args.item && autoStack.name !== args.item) || (autoStack.count ?? 0) < resolvedCount) {
        return blocked('missing_item');
      }
      dropPlan = [{ slot, stack: autoStack, count: resolvedCount }];
    } else if (slot == null) {
      const matching: Array<{ slot: number; stack: SlotItemLike; count: number }> = [];
      let total = 0;
      for (let i = STORAGE_SLOTS_START; i <= STORAGE_SLOTS_END; i++) {
        const st = scope.slot(i);
        const stCount = st?.count ?? 0;
        if (st && st.name === args.item && stCount > 0) {
          matching.push({ slot: i, stack: st, count: stCount });
          total += stCount;
        }
      }
      if (total < resolvedCount || matching.length === 0) return blocked('missing_item');
      const exactOrLarger = matching
        .filter((m) => m.count >= resolvedCount)
        .sort((a, b) => a.count - b.count || a.slot - b.slot);
      if (exactOrLarger.length > 0) {
        const chosen = exactOrLarger[0];
        slot = chosen.slot;
        dropPlan = [{ slot: chosen.slot, stack: chosen.stack, count: resolvedCount }];
      } else {
        let rem = resolvedCount;
        const sorted = [...matching].sort((a, b) => a.count - b.count || a.slot - b.slot);
        for (const m of sorted) {
          if (rem <= 0) break;
          const take = Math.min(m.count, rem);
          dropPlan.push({ slot: m.slot, stack: m.stack, count: take });
          rem -= take;
        }
        slot = dropPlan[0].slot;
      }
    } else {
      const explicitStack = scope.slot(slot);
      if (!explicitStack || (args.item && explicitStack.name !== args.item) || (explicitStack.count ?? 0) < resolvedCount) {
        return blocked('missing_item');
      }
      dropPlan = [{ slot, stack: explicitStack, count: resolvedCount }];
    }

    const stack = dropPlan[0].stack;
    const itemName = stack.name ?? '';
    if (args.allowKeepItem !== true && effectiveKeepItems.includes(itemName)) {
      return blocked('keep_item_protected');
    }

    if (typeof args.toPlayer === 'string' && args.toPlayer) {
      const track = driver.trackPlayer?.(args.toPlayer);
      const rawTarget = typeof track === 'function' ? (track as () => unknown)() : track;
      const target = asRecord(rawTarget);
      const targetPos = target?.pos && typeof target.pos === 'object' ? (target.pos as Vec3Like) : null;
      if (!targetPos) return blocked('player_not_visible');
      const playerDist = distance(bot.entity.position, targetPos);
      if (playerDist > 6.0) {
        return blocked('player_too_far', { distance: Number(playerDist.toFixed(2)) });
      }
      const myEye = offset(bot.entity.position, 0, asFiniteNumber(bot.entity.eyeHeight) ?? 1.62, 0);
      const targetEye = offset(targetPos, 0, asFiniteNumber(target?.eyeHeight) ?? 1.5, 0);
      if (terrain && typeof terrain.clearRay === 'function' && !terrain.clearRay(myEye, targetEye)) {
        return blocked('player_line_of_sight_blocked');
      }
      if (terrain && typeof terrain.at === 'function') {
        const footCell = cell(targetPos);
        const atFoot = terrain.at(footCell);
        const belowFoot = terrain.at(offset(footCell, 0, -1, 0));
        let hasFloorBelow = false;
        for (let dy = 0; dy <= 4; dy++) {
          const b = terrain.at(offset(footCell, 0, -dy, 0));
          if (b?.loaded && !b.isAir && !b.isHazard && b.shapes?.length) { hasFloorBelow = true; break; }
        }
        if (atFoot?.isHazard || belowFoot?.isHazard || targetPos.y < -62 || (!hasFloorBelow && atFoot?.loaded && belowFoot?.loaded)) {
          return blocked('unsafe_drop_target');
        }
      }
      await driver.aimOnWire?.(targetEye, op);
    } else if (typeof args.toEntityId === 'number') {
      const entity = bot.entities?.[args.toEntityId];
      if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
      const entDist = distance(bot.entity.position, entity.position);
      if (entDist > 6.0) {
        return blocked('target_too_far', { distance: Number(entDist.toFixed(2)) });
      }
      const myEye = offset(bot.entity.position, 0, asFiniteNumber(bot.entity.eyeHeight) ?? 1.62, 0);
      const targetAim = offset(entity.position, 0, (entity.height ?? 1.8) * 0.55, 0);
      if (terrain && typeof terrain.clearRay === 'function' && !terrain.clearRay(myEye, targetAim)) {
        return blocked('target_line_of_sight_blocked');
      }
      if (terrain && typeof terrain.at === 'function') {
        const footCell = cell(entity.position);
        const atFoot = terrain.at(footCell);
        const belowFoot = terrain.at(offset(footCell, 0, -1, 0));
        let hasFloorBelow = false;
        for (let dy = 0; dy <= 4; dy++) {
          const b = terrain.at(offset(footCell, 0, -dy, 0));
          if (b?.loaded && !b.isAir && !b.isHazard && b.shapes?.length) { hasFloorBelow = true; break; }
        }
        if (atFoot?.isHazard || belowFoot?.isHazard || entity.position.y < -62 || (!hasFloorBelow && atFoot?.loaded && belowFoot?.loaded)) {
          return blocked('unsafe_drop_target');
        }
      }
      await driver.aimOnWire?.(targetAim, op);
    } else {
      const needCorridor = !throwAim || (!auto && args.selfClearingThrow == null);
      const corridor = needCorridor
        ? (planDiscardCorridor(terrain, bot.entity.position, { avoidHeading }) as DiscardCorridorLike | null)
        : null;
      if (corridor && args.selfClearingThrow == null) selfClearingThrow = Boolean(corridor.selfClearingThrow);
      if (!auto && args.stepAway === true && !corridor?.stepAwayPos && !selfClearingThrow) {
        return blocked('no_step_away_exit');
      }
      const aimPoint = throwAim ?? corridor?.throwAim ?? null;
      if (!stepAwayPos && args.stepAway === true && corridor?.stepAwayPos) {
        stepAwayPos = corridor.stepAwayPos;
      }
      if (aimPoint && typeof driver.aimOnWire === 'function' && typeof bot.lookAt === 'function') {
        await driver.aimOnWire(aimPoint, deriveOperationContext(op, { markFirstInput: undefined }));
      }
    }

    const observedDrops = new Map<number, ObservedDropLike>();
    const observedGainById = new Map<number, number>();
    const existing = new Set<number>();
    const existingDropCounts = new Map<number, number>();
    for (const e of Object.values(bot.entities ?? {})) {
      if (e?.id == null) continue;
      existing.add(e.id);
      const getDropped = typeof e.getDroppedItem === 'function' ? (e.getDroppedItem as () => unknown) : null;
      const di = asRecord(getDropped ? getDropped.call(e) : null);
      const prevCnt = asFiniteNumber(di?.count) ?? asFiniteNumber(e.count) ?? 0;
      existingDropCounts.set(e.id, prevCnt);
    }
    const origin = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
    const beforeTotal = driver.authoritativeCount(itemName);
    const variantKey = itemVariantKey(stack);
    let issued = false;
    let slotReceiptConfirmed = false;
    let confirmedDropped = 0;
    const droppedSlots: number[] = [];

    const observedCount = () =>
      [...observedGainById.values()].reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);

    const onDrop = (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!issued || !p || p.epoch !== epoch || driver.session !== s || bot.game?.dimension !== dimension) return;
      const d = asRecord(p.drop) as ObservedDropLike | null;
      if (!d || typeof d.id !== 'number') return;
      if (
        (p.type === 'spawn' || p.type === 'update' || p.type === 'move') &&
        d.item === itemName &&
        (!d.variantKey || d.variantKey === variantKey) &&
        d.pos &&
        distance(d.pos, offset(origin, 0, 1, 0)) <= (selfClearingThrow ? 8.0 : 4.5)
      ) {
        const dCount = typeof d.count === 'number' && Number.isFinite(d.count) ? d.count : null;
        if (!existing.has(d.id)) {
          if (dCount !== null && dCount >= 1 && dCount <= resolvedCount) {
            observedDrops.set(d.id, d);
            observedGainById.set(d.id, dCount);
            s.excludedDropIds.add(d.id);
          }
        } else if (dCount !== null) {
          const prevCnt = existingDropCounts.get(d.id) ?? 0;
          if (dCount > prevCnt) {
            const delta = dCount - prevCnt;
            existingDropCounts.set(d.id, dCount);
            observedDrops.set(d.id, d);
            observedGainById.set(d.id, (observedGainById.get(d.id) ?? 0) + delta);
            s.excludedDropIds.add(d.id);
          }
        }
      }
    };
    driver.on?.('drop', onDrop);
    const arm = () => {
      issued = true;
    };

    try {
      const useRawMinimal = typeof driver._dispatchRawWindowClick === 'function' && typeof driver.inventoryEvidence === 'function';
      const startSlotReceipt = s.slotReceipt ?? 0;
      let allSynced = true;
      for (const entry of dropPlan) {
        const entrySlot = entry.slot;
        const entryStack = entry.stack;
        const entryStackCount = entryStack.count ?? 0;
        const entryCount = entry.count;
        const entrySingleClick = entryCount < entryStackCount && entryCount <= entryStackCount - entryCount;
        if (useRawMinimal && driver._dispatchRawWindowClick && driver.inventoryEvidence) {
          const at = s.slotReceipt ?? 0;
          let mutation: unknown;
          const maxStack = runResolveMaxStackSize(entryStack, driver.data);
          const clicks = planMinimalDropClicks(entryStackCount, entryCount, maxStack);
          const targetCount = entryStackCount - entryCount;
          for (const step of clicks) {
            const targetSlot = step.target === 'outside' ? -999 : entrySlot;
            arm();
            await driver._dispatchRawWindowClick(scope, targetSlot, step.button, step.mode, () => {
              mutation ??= op.mutationRecord?.beginMutation?.({ kind: 'drop', slot: entrySlot });
            });
          }
          const clickSynced = await driver.inventoryEvidence(
            scope,
            () => scope.valid() && (s.slotReceipt ?? 0) > at && (scope.cursor() ?? null) === null && ((scope.slot(entrySlot)?.count ?? 0) === targetCount)
          );
          if (!clickSynced) {
            allSynced = false;
            const dropHead = observedDrops.values().next().value;
            return {
              status: 'unconfirmed',
              effects: FX.UNKNOWN,
              reason: 'discard_unconfirmed',
              slot: entrySlot,
              slots: droppedSlots,
              item: itemName,
              count: confirmedDropped,
              confirmedCount: confirmedDropped,
              remaining: resolvedCount - confirmedDropped,
              failedSlot: entrySlot,
              entityId: dropHead?.id ?? null,
              entityIds: [...observedDrops.keys()],
              ...(dropHead && { drop: dropHead }),
            };
          } else {
            if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
            confirmedDropped += entryCount;
            droppedSlots.push(entrySlot);
          }
        } else if (entryCount === entryStackCount) {
          await driver.inventoryClick?.(scope, entrySlot, 1, 4, null, null, arm);
          confirmedDropped += entryCount;
          droppedSlots.push(entrySlot);
        } else if (entrySingleClick) {
          for (let i = 1; i <= entryCount; i++) {
            const remaining = entryStackCount - i;
            const remainingAfter = remaining === 0 ? null : { ...entryStack, count: remaining };
            await driver.inventoryClick?.(scope, entrySlot, 0, 4, remainingAfter, null, arm);
          }
          confirmedDropped += entryCount;
          droppedSlots.push(entrySlot);
        } else {
          await driver.inventoryClick?.(scope, entrySlot, 0, 0, null, entryStack);
          for (let n = 1; n <= entryStackCount - entryCount; n++) {
            await driver.inventoryClick?.(scope, entrySlot, 1, 0, { ...entryStack, count: n }, { ...entryStack, count: entryStackCount - n });
          }
          await driver.inventoryClick?.(scope, -999, 0, 0, null, null, arm);
          confirmedDropped += entryCount;
          droppedSlots.push(entrySlot);
        }
      }
      slotReceiptConfirmed = Boolean(
        allSynced &&
        confirmedDropped === resolvedCount &&
        (useRawMinimal ? (s.slotReceipt ?? 0) > startSlotReceipt : true)
      );

      const wantStepAway = args.stepAway !== false && (args.auto === true || args.stepAway === true) && !args.toPlayer && args.toEntityId == null;
      const shouldStepAway = wantStepAway && Boolean(stepAwayPos) && args.selfClearingThrow !== true;
      const isSelfClearing = !shouldStepAway && !args.toPlayer && selfClearingThrow &&
        (wantStepAway || args.selfClearingThrow === true);
      const runStepNav = async (targetPos: Vec3Like, radius = 0.35, maxBudgetMs = 4000): Promise<{ reached?: boolean; pos?: Vec3Like }> => {
        if (typeof driver.runNavigation !== 'function') return { reached: false };
        const navTimeoutMs = driver.inventoryWaitMs(op, maxBudgetMs);
        if (navTimeoutMs <= 0) return { reached: false };
        try {
          return (await driver.runNavigation(
            Goals.within(targetPos, radius),
            { mode: 'safe', maxBreak: 0, maxPlace: 0 },
            deriveOperationContext(op, { timeoutMs: navTimeoutMs })
          )) as { reached?: boolean; pos?: Vec3Like };
        } catch (navErr) {
          if (navErr instanceof ContractError && (navErr.code === E.NO_PATH || navErr.code === E.TIMEOUT)) {
            return { reached: false };
          }
          throw navErr;
        }
      };

      const isConfirmed = () => observedCount() >= resolvedCount && driver.authoritativeCount(itemName) === beforeTotal - resolvedCount;
      const clearsSelfZone = () => observedDrops.size > 0 && [...observedDrops.values()].every((d) =>
        d.pos && (
          Math.max(Math.abs(d.pos.x - origin.x), Math.abs(d.pos.z - origin.z)) > 1.425 ||
          d.pos.y < origin.y - 0.75 ||
          d.pos.y > origin.y + 2.3
        )
      );
      const dropWaitBudgetMs = slotReceiptConfirmed ? 350 : 1200;
      let steppedAway = false;
      if (shouldStepAway && stepAwayPos) {
        // Initiate step-away navigation concurrently while drop spawn + debit settle so pickupDelay isn't wasted stationary.
        const confirmPromise = driver.waitForCondition(
          op,
          isConfirmed,
          driver.inventoryWaitMs(op, dropWaitBudgetMs),
          [[driver, 'drop'], [driver, 'serverInventory'], [driver, 'inventoryReceipt']]
        );
        const navPromise = runStepNav(stepAwayPos, 0.35, 4000);
        const [confirmSettled, navSettled] = await Promise.allSettled([confirmPromise, navPromise]);
        checkSignal(op.signal);
        if (driver.epoch !== epoch || driver.session !== s || s.ended) {
          throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
        }
        if (confirmSettled.status === 'rejected') throw confirmSettled.reason;
        if (navSettled.status === 'rejected') throw navSettled.reason;

        const navRes = navSettled.value;
        let navReached = Boolean(navRes?.reached);
        const resolveFinalPos = (res: { pos?: Vec3Like } | null | undefined, fallback: Vec3Like): Vec3Like =>
          res?.pos ?? (distance(origin, bot.entity.position) > 0.1 ? bot.entity.position : fallback);
        let finalPos = navReached ? resolveFinalPos(navRes, stepAwayPos) : bot.entity.position;
        const clearsObserved = (pose: Vec3Like) =>
          [...observedDrops.values()].every((d) => !d.pos || isOutsidePickupZone(pose, d.pos));

        if (!strictRetreat && navReached && !clearsObserved(finalPos)) {
          // Observed drop bounced/landed closer than expected; seek one farther clear cell if reachable.
          const altCorridor = planDiscardCorridor(terrain, finalPos, { avoidHeading }) as DiscardCorridorLike | null;
          const altPos = altCorridor?.stepAwayPos ?? null;
          if (altPos && clearsObserved(altPos)) {
            const altNav = await runStepNav(altPos, 0.3, 1500);
            checkSignal(op.signal);
            if (driver.epoch !== epoch || driver.session !== s || s.ended) {
              throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
            }
            if (altNav?.reached) {
              finalPos = resolveFinalPos(altNav, altPos);
              stepAwayPos = altPos;
            } else {
              navReached = false;
            }
          }
        }
        steppedAway = Boolean(navReached && clearsObserved(finalPos));
      } else {
        await driver.waitForCondition(
          op,
          isConfirmed,
          driver.inventoryWaitMs(op, dropWaitBudgetMs),
          [[driver, 'drop'], [driver, 'serverInventory'], [driver, 'inventoryReceipt']]
        );
        if (isSelfClearing && (isConfirmed() || (slotReceiptConfirmed && observedDrops.size > 0)) && !clearsSelfZone()) {
          await driver.waitForCondition(
            op,
            clearsSelfZone,
            driver.inventoryWaitMs(op, 650),
            [[driver, 'drop']]
          );
        }
      }

      const debited = driver.authoritativeCount(itemName) === beforeTotal - resolvedCount;
      const drop = observedDrops.values().next().value;
      const hasSlotPrimaryProof = Boolean(debited && slotReceiptConfirmed);
      if (!debited || (observedCount() < resolvedCount && !hasSlotPrimaryProof)) {
        if (debited && shouldStepAway && !steppedAway) {
          return {
            status: 'partial',
            effects: FX.PARTIAL,
            reason: 'step_away_failed',
            dispatch: 'sent',
            slot,
            ...(droppedSlots.length > 1 && { slots: droppedSlots }),
            item: itemName,
            count: resolvedCount,
            entityId: drop?.id ?? null,
            entityIds: [...observedDrops.keys()],
            ...(drop && { drop }),
            stepAwayPos,
            steppedAway: false,
          };
        }
        return { status: 'unconfirmed', effects: FX.UNKNOWN, reason: 'discard_unconfirmed' };
      }

      if (isSelfClearing && observedDrops.size > 0 && !clearsSelfZone()) {
        // Drop bounced back within +-1.425m; try fallback step-away if available, else report honest partial.
        if (stepAwayPos) {
          const fallbackNav = await runStepNav(stepAwayPos, 0.35, 2500);
          checkSignal(op.signal);
          if (driver.epoch !== epoch || driver.session !== s || s.ended) {
            throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
          }
          const finalPos = fallbackNav?.pos ?? (fallbackNav?.reached ? stepAwayPos : bot.entity.position);
          const clearedByStep = Boolean(
            fallbackNav?.reached &&
            [...observedDrops.values()].every((d) => !d.pos || isOutsidePickupZone(finalPos, d.pos))
          );
          if (clearedByStep) {
            return {
              status: 'ok',
              effects: FX.CONFIRMED,
              slot,
              ...(droppedSlots.length > 1 && { slots: droppedSlots }),
              item: itemName,
              count: resolvedCount,
              entityId: drop?.id ?? null,
              entityIds: [...observedDrops.keys()],
              ...(drop && { drop }),
              stepAwayPos,
              steppedAway: true,
              selfClearingThrow: true,
            };
          }
        }
        return {
          status: 'partial',
          effects: FX.PARTIAL,
          reason: 'drop_bounced_back',
          slot,
          ...(droppedSlots.length > 1 && { slots: droppedSlots }),
          item: itemName,
          count: resolvedCount,
          entityId: drop?.id ?? null,
          entityIds: [...observedDrops.keys()],
          ...(drop && { drop }),
          selfClearingThrow: true,
          cleared: false,
        };
      }

      if (shouldStepAway && !steppedAway) {
        return {
          status: 'partial',
          effects: FX.PARTIAL,
          reason: 'step_away_failed',
          dispatch: 'sent',
          slot,
          ...(droppedSlots.length > 1 && { slots: droppedSlots }),
          item: itemName,
          count: resolvedCount,
          entityId: drop?.id ?? null,
          entityIds: [...observedDrops.keys()],
          ...(drop && { drop }),
          stepAwayPos,
          steppedAway: false,
        };
      }
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        slot,
        ...(droppedSlots.length > 1 && { slots: droppedSlots }),
        item: itemName,
        count: resolvedCount,
        entityId: drop?.id ?? null,
        entityIds: [...observedDrops.keys()],
        ...(drop && { drop }),
        ...(shouldStepAway && { stepAwayPos, steppedAway }),
        ...(isSelfClearing && { selfClearingThrow: true, cleared: true }),
      };
    } catch (err) {
      checkSignal(op.signal);
      if (driver.epoch !== epoch || driver.session !== s || s.ended) {
        throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
      }
      if (err instanceof ContractError && (err.code === E.INTERRUPTED || err.code === E.EPOCH_STALE)) {
        throw err;
      }
      return scope.sent || issued
        ? { status: 'unconfirmed', effects: FX.UNKNOWN, reason: 'discard_unconfirmed' }
        : blocked('discard_not_sent');
    } finally {
      driver.off?.('drop', onDrop);
    }
  }, 'mc.drop');
}
