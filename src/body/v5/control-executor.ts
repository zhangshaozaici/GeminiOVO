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
import { abortReason, check as checkSignal, error, vec, wholeNotSent } from '../world/driver-helpers.js';

const CONTROL_KEYS = new Set(['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']);

function blocked(reason: any, extra: Record<string, any> = {}) {
  return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason, ...extra };
}

/**
 * Turns the player's camera toward a coordinate, yaw/pitch angles, or visible entity.
 */
export async function executeLook(driver: any, args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
  const hasTo = args.to && typeof args.to === 'object';
  const hasEntity = Number.isSafeInteger(args.entityId);
  const hasYaw = Number.isFinite(args.yaw);
  const hasPitch = Number.isFinite(args.pitch);
  const hasAngles = hasYaw || hasPitch;
  if ([hasTo, hasEntity, hasAngles].filter(Boolean).length !== 1) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Look requires exactly one of { to }, { entityId }, or { yaw/pitch }.', undefined));
  }

  return driver.operation(ctx, async (op: any) => {
    const { bot, guard, signal, wait } = op;
    const isIdleGaze = Boolean(ctx?.isReflex || op.isReflex);
    const instant = args.instant !== undefined ? args.instant !== false : !isIdleGaze;
    if (hasEntity) {
      const entity = bot.entities?.[args.entityId];
      if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
      const eyeTarget = offset(entity.position, 0, entity.eyeHeight ?? (entity.height ?? 1) * 0.5, 0);
      await driver.lookAt(eyeTarget, deriveOperationContext(op, { instant }));
    } else if (hasTo) {
      if (!['x', 'y', 'z'].every((k) => Number.isFinite(args.to[k]))) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, 'Look { to } requires finite x, y, z.', undefined));
      }
      await driver.lookAt(args.to, deriveOperationContext(op, { instant }));
    } else {
      guard();
      const targetYaw = hasYaw ? args.yaw : (bot.entity?.yaw ?? 0);
      const targetPitch = hasPitch ? args.pitch : (bot.entity?.pitch ?? 0);
      if (typeof bot.look === 'function') {
        const initial = bot.entity;
        const initYaw = initial?.yaw;
        const initPitch = initial?.pitch;
        const cancel = () => {
          try {
            const target = bot.entity;
            const cy = target === initial ? (target?.yaw ?? initYaw) : target?.yaw;
            const cp = target === initial ? (target?.pitch ?? initPitch) : target?.pitch;
            if (Number.isFinite(cy) && Number.isFinite(cp)) {
              Promise.resolve(bot.look?.(cy, cp, true)).catch(() => {});
            }
          } catch {}
        };
        const wasDispatched = Boolean(op._dispatched);
        op.markDispatched?.();
        let onAbort;
        const aborted = signal
          ? new Promise((_, reject) => {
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
          const res = bot.look(targetYaw, targetPitch, instant);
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
export async function executeControl(driver: any, args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
  const action = args.action;
  if (action !== 'dismount' && action !== 'wake' && !CONTROL_KEYS.has(action)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Unsupported control action "${action}".`, undefined));
  }
  const active = args.active ?? true;
  if (typeof active !== 'boolean') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "active" must be boolean.', undefined));
  }
  const durationMs = args.durationMs ?? 250;
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 5000) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "durationMs" must be integer 0..5000.', undefined));
  }

  return driver.operation(ctx, async (op: any) => {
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
          const dismountRes = bot.dismount();
          if (dismountRes === false) {
            if (!wasDispatched) op._dispatched = false;
          } else {
            op.markFirstInput?.();
            op.mutationRecord?.markInput?.();
          }
          if (dismountRes !== undefined) await op.wait(dismountRes);
        } else if (typeof bot.setControlState === 'function') {
          op.markDispatched?.();
          bot.setControlState('sneak', true);
          sneaking = true;
          op.markFirstInput?.();
          op.mutationRecord?.markInput?.();
        }
        if (bot.vehicle) {
          const deadline = Math.max(500, Math.min(durationMs || 800, 1500));
          let timer;
          let onDismount;
          let onAbort;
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
      let wakePromise: any = undefined;
      if (typeof bot.wake === 'function') {
        wakePromise = bot.wake();
      } else if (typeof bot._client?.write === 'function' && bot.entity?.id != null) {
        bot._client.write('entity_action', { entityId: bot.entity.id, actionId: 2, jumpBoost: 0 });
      }
      op.markFirstInput?.();
      op.mutationRecord?.markInput?.();
      if (wakePromise && typeof wakePromise.then === 'function') {
        try { await op.wait(wakePromise); } catch {}
      }
      if (bot.isSleeping) {
        const deadline = Math.min(Math.max(durationMs || 800, 500), 1500);
        let timer: any;
        let onWake: any;
        let onAbort: any;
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
export async function executeWait(driver: any, args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
  const durationMs = args.durationMs ?? 500;
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 15_000) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Wait durationMs must be integer 0..15000.', undefined));
  }
  const until = args.until ?? null;
  if (until !== null && !['block', 'inventory', 'window', 'drop'].includes(until)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Wait until must be block, inventory, window, or drop.', undefined));
  }

  ctx.guard?.();
  if (ctx.signal) checkSignal(ctx.signal);
  if (ctx.softYieldSignal?.aborted) {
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
  const onCtxAbort = () => waitController.abort(abortReason(ctx.signal));
  const onSoftYield = () => {
    const err: any = error(E.INTERRUPTED, 'Wait yielded to owner.', undefined);
    err._softYield = true;
    waitController.abort(err);
  };
  const onEpoch = (nextEpoch: any) => {
    if (nextEpoch !== startEpoch) {
      waitController.abort(error(E.EPOCH_STALE, 'Body generation changed.', undefined));
    }
  };
  if (ctx.signal) {
    if (ctx.signal.aborted) onCtxAbort();
    else ctx.signal.addEventListener('abort', onCtxAbort, { once: true });
  }
  if (ctx.softYieldSignal) {
    if (ctx.softYieldSignal.aborted) onSoftYield();
    else ctx.softYieldSignal.addEventListener('abort', onSoftYield, { once: true });
  }
  driver.on?.('epoch', onEpoch);

  try {
    if (driver.epoch !== startEpoch) throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
    if (signal.reason?._softYield) return softYieldResult();
    checkSignal(signal);

    if (!until || durationMs === 0) {
      if (durationMs > 0) {
        try {
          await delay(durationMs, undefined, { signal });
        } catch (err: any) {
          if (signal.reason?._softYield || err?._softYield) return softYieldResult();
          if (err instanceof ContractError) throw err;
          if (signal.aborted) throw abortReason(signal);
          if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            throw error(E.INTERRUPTED, 'Wait interrupted.', undefined);
          }
          throw err;
        }
      }
      if (signal.reason?._softYield) return softYieldResult();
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

    let timer: any;
    let onEvent: any;
    let onAbort: any;
    let matched;
    try {
      matched = await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          if (onEvent) eventSource?.off?.(eventName, onEvent);
          if (onAbort) signal.removeEventListener('abort', onAbort);
        };
        onEvent = (payload: any) => {
          if (payload?.epoch != null && payload.epoch !== startEpoch) return;
          if (driver.epoch !== startEpoch) {
            cleanup();
            reject(error(E.EPOCH_STALE, 'Body generation changed.', undefined));
            return;
          }
          cleanup();
          resolve(payload ?? { received: true });
        };
        onAbort = () => {
          cleanup();
          reject(signal.reason?._softYield ? signal.reason : abortReason(signal));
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
    } catch (err: any) {
      if (err?._softYield || signal.reason?._softYield) return softYieldResult();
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
    ctx.softYieldSignal?.removeEventListener?.('abort', onSoftYield);
    driver.off?.('epoch', onEpoch);
  }
}

/**
 * Throws a stack or item count and records only the spawned drop entity ID
 * in pickup exclusions, never creating spatial drop-zone deadlocks.
 */
export async function executeDrop(driver: any, args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
  const auto = args.auto === true;
  if ((args.toPlayer != null || args.toEntityId != null) && args.stepAway === true) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Params "toPlayer"/"toEntityId" and "stepAway: true" cannot be combined.', undefined));
  }
  if (args.toPlayer != null && args.toEntityId != null) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Params "toPlayer" and "toEntityId" cannot be combined.', undefined));
  }
  let count = args.count;
  if (count !== undefined || !auto) {
    count = count ?? 1;
    if (!Number.isSafeInteger(count) || count < 1 || count > 64) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Drop count must be integer 1..64.', undefined));
    }
  }
  if (!auto && args.slot == null && typeof args.item !== 'string') {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Drop requires slot or item name.', undefined));
  }
  if (args.keepItems !== undefined) {
    if (!Array.isArray(args.keepItems) || args.keepItems.some((entry) => typeof entry !== 'string' || !entry.trim())) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "keepItems" must be an array of non-empty strings.', undefined));
    }
  }

  return driver.operation(ctx, async (op: any) => {
    const { bot, epoch } = op;
    const s = driver.session;
    const dimension = bot.game?.dimension ?? 'overworld';
    if (bot.currentWindow || typeof bot.clickWindow !== 'function') {
      return blocked('window_busy');
    }

    const scope = driver.inventoryWindow(bot.inventory, op);
    if (!(await driver.inventoryReady(scope))) {
      return blocked('inventory_unconfirmed');
    }

    const terrain = typeof driver.terrain === 'function' ? driver.terrain() : null;
    const strictRetreat=auto && args.stepAway===true;
    const yaw=bot.entity.yaw??0;
    const avoidHeading=args.avoidHeading??args.workHeading??ctx?.avoidHeading??ctx?.workHeading??
      (strictRetreat ? {x:-Math.sin(yaw),z:-Math.cos(yaw)} : null);
    const normalizeKeepList = (list: any) =>
      Array.isArray(list)
        ? list
            .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
            .map((entry) => entry.trim().replace(/^minecraft:/, ''))
        : [];
    const effectiveKeepItems = [
      ...new Set([...normalizeKeepList(ctx?.keepItems), ...normalizeKeepList(args.keepItems)]),
    ];
    let slot = args.slot;
    let throwAim = null;
    let stepAwayPos = null, selfClearingThrow=Boolean(args.selfClearingThrow);
    let dropPlan: Array<{ slot: number; stack: any; count: number }> = [];

    if (auto) {
      const plan = planRoomClear({
        ledger: driver.ledger,
        terrain,
        pos: bot.entity.position,
        allowAutoDrop: ctx.allowAutoDrop,
        keepItems: effectiveKeepItems,
        data: driver.data,
        requireCorridor: !args.toPlayer,
        requireStepAway: args.stepAway === true && !args.toPlayer,
        avoidHeading,
      });
      if (!plan.ok) {
        return blocked(plan.reason);
      }
      if (args.count !== undefined && args.count !== plan.count) {
        return blocked('auto_drop_must_free_slot');
      }
      slot = plan.slot;
      count = plan.count;
      throwAim = plan.throwAim ?? null;
      stepAwayPos = plan.stepAwayPos ?? null;
      selfClearingThrow=Boolean(args.selfClearingThrow??plan.selfClearingThrow);
      const autoStack = scope.slot(slot);
      if (!autoStack || (args.item && autoStack.name !== args.item) || autoStack.count < count) {
        return blocked('missing_item');
      }
      dropPlan = [{ slot, stack: autoStack, count }];
    } else if (slot == null) {
      const matching: Array<{ slot: number; stack: any }> = [];
      let total = 0;
      for (let i = STORAGE_SLOTS_START; i <= STORAGE_SLOTS_END; i++) {
        const st = scope.slot(i);
        if (st && st.name === args.item && st.count > 0) {
          matching.push({ slot: i, stack: st });
          total += st.count;
        }
      }
      if (total < count || matching.length === 0) return blocked('missing_item');
      const exactOrLarger = matching
        .filter((m) => m.stack.count >= count)
        .sort((a, b) => a.stack.count - b.stack.count || a.slot - b.slot);
      if (exactOrLarger.length > 0) {
        const chosen = exactOrLarger[0];
        slot = chosen.slot;
        dropPlan = [{ slot: chosen.slot, stack: chosen.stack, count }];
      } else {
        let rem = count;
        const sorted = [...matching].sort((a, b) => a.stack.count - b.stack.count || a.slot - b.slot);
        for (const m of sorted) {
          if (rem <= 0) break;
          const take = Math.min(m.stack.count, rem);
          dropPlan.push({ slot: m.slot, stack: m.stack, count: take });
          rem -= take;
        }
        slot = dropPlan[0].slot;
      }
    } else {
      const explicitStack = scope.slot(slot);
      if (!explicitStack || (args.item && explicitStack.name !== args.item) || explicitStack.count < count) {
        return blocked('missing_item');
      }
      dropPlan = [{ slot, stack: explicitStack, count }];
    }

    const stack = dropPlan[0].stack;
    const itemName = stack.name;
    if (args.allowKeepItem !== true && effectiveKeepItems.includes(itemName)) {
      return blocked('keep_item_protected');
    }

    if (args.toPlayer) {
      const track = driver.trackPlayer?.(args.toPlayer);
      const target = typeof track === 'function' ? track() : track;
      if (!target?.pos) return blocked('player_not_visible');
      const playerDist = distance(bot.entity.position, target.pos);
      if (playerDist > 6.0) {
        return blocked('player_too_far', { distance: Number(playerDist.toFixed(2)) });
      }
      const myEye = offset(bot.entity.position, 0, bot.entity.eyeHeight ?? 1.62, 0);
      const targetEye = offset(target.pos, 0, target.eyeHeight ?? 1.5, 0);
      if (terrain && typeof terrain.clearRay === 'function' && !terrain.clearRay(myEye, targetEye)) {
        return blocked('player_line_of_sight_blocked');
      }
      if (terrain && typeof terrain.at === 'function') {
        const footCell = cell(target.pos);
        const atFoot = terrain.at(footCell);
        const belowFoot = terrain.at(offset(footCell, 0, -1, 0));
        let hasFloorBelow = false;
        for (let dy = 0; dy <= 4; dy++) {
          const b = terrain.at(offset(footCell, 0, -dy, 0));
          if (b?.loaded && !b.isAir && !b.isHazard && b.shapes?.length) { hasFloorBelow = true; break; }
        }
        if (atFoot?.isHazard || belowFoot?.isHazard || target.pos.y < -62 || (!hasFloorBelow && atFoot?.loaded && belowFoot?.loaded)) {
          return blocked('unsafe_drop_target');
        }
      }
      await driver.aimOnWire(targetEye, op);
    } else if (args.toEntityId != null) {
      const entity = bot.entities?.[args.toEntityId];
      if (!entity || entity.isValid === false || !entity.position) return blocked('target_changed');
      const entDist = distance(bot.entity.position, entity.position);
      if (entDist > 6.0) {
        return blocked('target_too_far', { distance: Number(entDist.toFixed(2)) });
      }
      const myEye = offset(bot.entity.position, 0, bot.entity.eyeHeight ?? 1.62, 0);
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
      await driver.aimOnWire(targetAim, op);
    } else {
      const needCorridor = !throwAim || !auto && args.selfClearingThrow==null;
      const corridor = needCorridor
        ? planDiscardCorridor(terrain, bot.entity.position, { avoidHeading })
        : null;
      if (corridor && args.selfClearingThrow==null) selfClearingThrow=Boolean(corridor.selfClearingThrow);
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

    const observedDrops = new Map<number, any>();
    const observedGainById = new Map<number, number>();
    const existing = new Set<number>();
    const existingDropCounts = new Map<number, number>();
    for (const e of Object.values(bot.entities ?? {}) as any[]) {
      if (e?.id == null) continue;
      existing.add(e.id);
      const di = typeof e.getDroppedItem === 'function' ? e.getDroppedItem() : null;
      const prevCnt = Number.isFinite(di?.count) ? di.count : (Number.isFinite(e.count) ? e.count : 0);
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

    const onDrop = (p: any) => {
      if (!issued || p.epoch !== epoch || driver.session !== s || bot.game?.dimension !== dimension) return;
      const d = p.drop;
      if (!d || d.id == null) return;
      if (
        (p.type === 'spawn' || p.type === 'update' || p.type === 'move') &&
        d.item === itemName &&
        (!d.variantKey || d.variantKey === variantKey) &&
        d.pos &&
        distance(d.pos, offset(origin, 0, 1, 0)) <= (selfClearingThrow ? 8.0 : 4.5)
      ) {
        if (!existing.has(d.id)) {
          if (d.count >= 1 && d.count <= count) {
            observedDrops.set(d.id, d);
            observedGainById.set(d.id, Number.isFinite(d.count) ? d.count : 0);
            s.excludedDropIds.add(d.id);
          }
        } else if (Number.isFinite(d.count)) {
          const prevCnt = existingDropCounts.get(d.id) ?? 0;
          if (d.count > prevCnt) {
            const delta = d.count - prevCnt;
            existingDropCounts.set(d.id, d.count);
            observedDrops.set(d.id, d);
            observedGainById.set(d.id, (observedGainById.get(d.id) ?? 0) + delta);
            s.excludedDropIds.add(d.id);
          }
        }
      }
    };
    driver.on('drop', onDrop);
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
        const entryCount = entry.count;
        const entrySingleClick = entryCount < entryStack.count && entryCount <= entryStack.count - entryCount;
        if (useRawMinimal) {
          const at = s.slotReceipt ?? 0;
          let mutation;
          const maxStack = resolveMaxStackSize(entryStack, driver.data);
          const clicks = planMinimalDropClicks(entryStack.count, entryCount, maxStack);
          const targetCount = entryStack.count - entryCount;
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
              remaining: count - confirmedDropped,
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
        } else if (entryCount === entryStack.count) {
          await driver.inventoryClick(scope, entrySlot, 1, 4, null, null, arm);
          confirmedDropped += entryCount;
          droppedSlots.push(entrySlot);
        } else if (entrySingleClick) {
          for (let i = 1; i <= entryCount; i++) {
            const remaining = entryStack.count - i;
            const remainingAfter = remaining === 0 ? null : { ...entryStack, count: remaining };
            await driver.inventoryClick(scope, entrySlot, 0, 4, remainingAfter, null, arm);
          }
          confirmedDropped += entryCount;
          droppedSlots.push(entrySlot);
        } else {
          await driver.inventoryClick(scope, entrySlot, 0, 0, null, entryStack);
          for (let n = 1; n <= entryStack.count - entryCount; n++) {
            await driver.inventoryClick(scope, entrySlot, 1, 0, { ...entryStack, count: n }, { ...entryStack, count: entryStack.count - n });
          }
          await driver.inventoryClick(scope, -999, 0, 0, null, null, arm);
          confirmedDropped += entryCount;
          droppedSlots.push(entrySlot);
        }
      }
      slotReceiptConfirmed = Boolean(
        allSynced &&
        confirmedDropped === count &&
        (useRawMinimal ? (s.slotReceipt ?? 0) > startSlotReceipt : true)
      );

      const wantStepAway = args.stepAway !== false && (args.auto === true || args.stepAway === true) && !args.toPlayer && args.toEntityId == null;
      const shouldStepAway = wantStepAway && Boolean(stepAwayPos) && args.selfClearingThrow !== true;
      const isSelfClearing = !shouldStepAway && !args.toPlayer && selfClearingThrow &&
        (wantStepAway || args.selfClearingThrow === true);
      const runStepNav = async (targetPos: any, radius = 0.35, maxBudgetMs = 4000) => {
        if (typeof driver.runNavigation !== 'function') return { reached: false };
        const navTimeoutMs = driver.inventoryWaitMs(op, maxBudgetMs);
        if (navTimeoutMs <= 0) return { reached: false };
        try {
          return await driver.runNavigation(
            Goals.within(targetPos, radius),
            { mode: 'safe', maxBreak: 0, maxPlace: 0 },
            deriveOperationContext(op, { timeoutMs: navTimeoutMs })
          );
        } catch (navErr) {
          if (navErr instanceof ContractError && (navErr.code === E.NO_PATH || navErr.code === E.TIMEOUT)) {
            return { reached: false };
          }
          throw navErr;
        }
      };

      const isConfirmed = () => observedCount() >= count && driver.authoritativeCount(itemName) === beforeTotal - count;
      const clearsSelfZone = () => observedDrops.size > 0 && [...observedDrops.values()].every((d) =>
        d.pos && (
          Math.max(Math.abs(d.pos.x - origin.x), Math.abs(d.pos.z - origin.z)) > 1.425 ||
          d.pos.y < origin.y - 0.75 ||
          d.pos.y > origin.y + 2.3
        )
      );
      const dropWaitBudgetMs = slotReceiptConfirmed ? 350 : 1200;
      let steppedAway = false;
      if (shouldStepAway) {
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
        const resolveFinalPos = (res: any, fallback: any) =>
          res?.pos ?? (distance(origin, bot.entity.position) > 0.1 ? bot.entity.position : fallback);
        let finalPos = navReached ? resolveFinalPos(navRes, stepAwayPos) : bot.entity.position;
        const clearsObserved = (pose: any) =>
          [...observedDrops.values()].every((d) => !d.pos || isOutsidePickupZone(pose, d.pos));

        if (!strictRetreat && navReached && !clearsObserved(finalPos)) {
          // Observed drop bounced/landed closer than expected; seek one farther clear cell if reachable.
          const altCorridor = planDiscardCorridor(terrain, finalPos, { avoidHeading });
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

      const debited = driver.authoritativeCount(itemName) === beforeTotal - count;
      const drop = observedDrops.values().next().value;
      const hasSlotPrimaryProof = Boolean(debited && slotReceiptConfirmed);
      if (!debited || (observedCount() < count && !hasSlotPrimaryProof)) {
        if (debited && shouldStepAway && !steppedAway) {
          return {
            status: 'partial',
            effects: FX.PARTIAL,
            reason: 'step_away_failed',
            dispatch: 'sent',
            slot,
            ...(droppedSlots.length > 1 && { slots: droppedSlots }),
            item: itemName,
            count,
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
              count,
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
          count,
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
          count,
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
        count,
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
      driver.off('drop', onDrop);
    }
  },'mc.drop');
}
