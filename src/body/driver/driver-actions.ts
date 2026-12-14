import { ERROR_CODES as E } from '../../contracts/index.js';
import { deriveOperationContext, type MutationRecord } from '../action-txn.js';
import { cancelHeldUse, sendArmSwing, sendBlockPlace } from '../protocol/input-763.js';
import { dropApproachKey } from '../inventory/pickup.js';
import { AUTONOMY_TIERS as T } from '../autonomy-stack.js';
import { runCombatEncounter } from '../combat/encounter.js';
import {
  abortable,
  abortReason,
  check,
  dispatchInput,
  error,
  interrupted,
  lookAngles,
  preserveOrAnnotateAbort,
  vec,
  viewCosine,
} from '../world/driver-helpers.js';
import type {
  DriverActiveHold,
  DriverActiveWriteLease,
  DriverOperationHandle,
  DriverSession,
  MineflayerDriverHost,
  Vec3Like,
} from '../driver-types.js';
import {
  asForegroundRetreatKind,
  asNumber,
  asRecord,
  asString,
  isVec3Like,
  type MineflayerBotLike,
  type OperationContextLike,
  type UnknownRecord,
} from '../protocol/types.js';

export interface DriverActionsHost extends MineflayerDriverHost {
  readonly reflexObserver: {
    canRunCosmeticGaze(s: DriverSession, bot: MineflayerBotLike, opts?: { allowExpressLease?: boolean }): boolean;
    startSmoothGaze(s: DriverSession, bot: MineflayerBotLike, opts: UnknownRecord): boolean;
  };
  combatStepEvaluator: Parameters<typeof runCombatEncounter>[0]['combatStepEvaluator'];
  geometry: Parameters<typeof runCombatEncounter>[0]['geometry'];
  v5Use(args: UnknownRecord, ctx?: OperationContextLike): Promise<UnknownRecord>;
  _navigationTimingCtx(ctx?: UnknownRecord): UnknownRecord;
  _releaseControlKeysOnly(bot: MineflayerBotLike | null | undefined): void;
}

export function driverExpress(
  driver: DriverActionsHost,
  kind: string,
  { entityId = null, targetPos = null }: { entityId?: number | null; targetPos?: Vec3Like | null } = {},
) {
  const s = driver.session;
  const bot = s?.bot;
  if (!s || !bot || !driver.reflexObserver.canRunCosmeticGaze(s, bot, { allowExpressLease: true })) return false;
  const ent = entityId != null ? bot.entities?.[entityId] : null;
  const pt = ent?.position
    ? vec(ent.position).offset(0, ent.eyeHeight ?? (ent.height ?? 1) * 0.85, 0)
    : (targetPos ? vec(targetPos) : null);
  const applyGaze = (yaw: number, pitch: number) =>
    driver.reflexObserver.startSmoothGaze(s, bot, { targetId: ent?.position ? entityId : null, yaw, pitch, stepImmediately: true, allowExpressLease: true });
  if (kind === 'wave') {
    if (pt) {
      const [yaw, pitch] = lookAngles(bot.entity, pt);
      applyGaze(yaw, pitch);
    }
    return Boolean(sendArmSwing(bot, 0));
  }
  if (kind === 'turn') {
    const [yaw, pitch] = pt
      ? lookAngles(bot.entity, pt)
      : [(bot.entity.yaw ?? 0) + 0.5, bot.entity.pitch ?? 0];
    return applyGaze(yaw, pitch);
  }
  if (kind === 'nod') {
    const curYaw = bot.entity.yaw ?? 0;
    const curPitch = bot.entity.pitch ?? 0;
    const nodPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, curPitch + 0.25));
    return applyGaze(curYaw, nodPitch);
  }
  return false;
}

export function driverLookAt(driver: MineflayerDriverHost, point: Vec3Like, ctx: OperationContextLike = {}) {
  return driver.operation(ctx, async (op) => {
    const { bot, signal, guard, isReflex } = op;
    const wait = op.wait as <T>(p: Promise<T> | T) => Promise<T>;
    guard();
    if (signal.aborted) throw abortReason(signal);
    const reflex = ctx?.isReflex ?? isReflex;
    const instant = ctx?.instant !== undefined ? ctx.instant !== false : !reflex;
    const s = driver.session;
    if (reflex && s) s.idleGaze = true;
    const cancel = () => {
      try {
        const cur = bot.entity;
        if (cur) Promise.resolve(bot.look?.(cur.yaw ?? 0, cur.pitch ?? 0, true)).catch(() => {});
      } catch { /* ignore: best-effort look restore on abort */ }
    };
    try {
      guard();
      if (signal.aborted) throw abortReason(signal);
      const smoothReflex = reflex && !instant;
      let onAbort = cancel;
      let aborted: Promise<never> | undefined;
      if (smoothReflex) {
        aborted = new Promise<never>((_, reject) => {
          onAbort = () => { try { cancel(); } finally { reject(abortReason(signal)); } };
        });
        aborted.catch(() => {});
      }
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const p = Promise.resolve(dispatchInput(op, () => bot.lookAt?.(vec(point), instant)));
        p.catch(() => {});
        if (smoothReflex && aborted) {
          if (signal.aborted) onAbort();
          await Promise.race([p, aborted]);
        } else {
          await wait(p);
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
      if (!smoothReflex) {
        guard();
        if (instant && bot.entity) {
          const [tyaw, tpitch] = lookAngles(bot.entity, point);
          driver.sendLookPacket?.(tyaw, tpitch, deriveOperationContext(op, { markFirstInput: undefined }));
        }
      }
      guard();
      const self = bot.entity;
      return viewCosine({ position: self.position, yaw: self.yaw ?? NaN, pitch: self.pitch ?? NaN, eyeHeight: self.eyeHeight }, point) >= Math.cos(Math.PI / 90);
    } finally {
      if (reflex && s) s.idleGaze = false;
    }
  });
}

export function driverOperation<T = unknown>(
  driver: DriverActionsHost,
  ctx: OperationContextLike | null | undefined,
  fn: (op: DriverOperationHandle) => T,
  cap: string | null = null,
  target: unknown = null,
): Promise<Awaited<T>> {
  ctx?.guard?.();
  const s = driver.session;
  const bot = driver.bot;
  if (!s) throw error(E.NOT_CONNECTED, 'No connected bot.');
  if (s.fallWater?.lease) throw error(E.BODY_BUSY, 'Fall-water owns the body.');
  const epoch = driver.epoch;
  const signal = AbortSignal.any([driver.controls.signal, ...(ctx?.signal ? [ctx.signal] : [])]);
  const guard = () => {
    check(signal);
    ctx?.guard?.();
    if (epoch !== driver.epoch || driver.session !== s || !s || s.ended) throw error(E.EPOCH_STALE, 'Body generation changed.');
  };
  guard();
  const isReflex = Boolean(ctx?.isReflex || ctx?.jobId === 'reflex');
  const reflexHazard = asString(ctx?.reflexHazard);
  const reflexExitKey = ctx?.reflexExitKey ?? null;
  const reflexIntent = ctx?.reflexIntent ?? null;
  const prevWrite = s.activeWrite;
  const tier = asNumber(ctx?.tier) ?? prevWrite?.tier ?? (isReflex ? (reflexHazard ? T.VITAL_ESCAPE : T.IDLE_AUTONOMY) : T.COGNITIVE_TASK);
  const softYieldSignal = ctx?.softYieldSignal instanceof AbortSignal ? ctx.softYieldSignal : null;
  const stopGeneration = asNumber(ctx?.stopGeneration) ?? driver.stopGeneration;
  const rawRetreat = !isReflex && tier === T.COGNITIVE_TASK ? asForegroundRetreatKind(ctx?.foregroundRetreat) : null;
  const writeLease: DriverActiveWriteLease = {
    epoch,
    signal,
    softYieldSignal,
    tier,
    generation: ++s.writeGeneration,
    stopGeneration,
    dimension: bot.game?.dimension ?? s.dimension ?? null,
    isReflex,
    jobId: asString(ctx?.jobId),
    foregroundRetreat: rawRetreat,
  };
  s.activeWrite = writeLease;
  if (rawRetreat) {
    (s.foregroundRetreats ??= new Set()).add(writeLease);
  }
  driver._cancelSmoothGaze(s);
  const wait = <W>(promise: Promise<W> | W) => {
    if (promise && typeof (promise as PromiseLike<W>).then === 'function') {
      void Promise.resolve(promise).catch(() => {});
    }
    return driver.track(abortable(promise, signal));
  };
  const timing = driver._navigationTimingCtx(ctx ?? {});
  const op = deriveOperationContext({
    ...timing,
    bot,
    session: s,
    guard,
    check: () => check(signal),
    signal,
    softYieldSignal: ctx?.softYieldSignal ?? null,
    wait,
    epoch,
    isReflex,
    reflexHazard,
    mutationRecord: ctx?.mutationRecord,
    _dispatched: false,
    _mutated: false,
    _trackMutationOnly: false,
    ...(reflexExitKey != null && { reflexExitKey }),
    ...(reflexIntent != null && { reflexIntent }),
  }) as DriverOperationHandle;
  const tactical = s.tactical;
  const dimension = bot.game?.dimension;
  const record = (reason: unknown, pos: unknown) => {
    if (cap && driver.session === s && driver.epoch === epoch && !s.ended && s.tactical === tactical && bot.game?.dimension === dimension) {
      tactical.record?.(cap, reason, isVec3Like(pos) ? pos : bot.entity?.position, Date.now());
    }
  };
  const task: Promise<Awaited<T>> = Promise.resolve().then(() => fn(op)) as Promise<Awaited<T>>;
  const observed = cap
    ? task.then(result => {
        const rec = asRecord(result);
        const diag = asRecord(rec?.diagnosis);
        if (rec?.reason && typeof rec.status === 'string' && ['blocked', 'partial', 'unconfirmed'].includes(rec.status)) {
          record(rec.reason, target ?? diag?.blocker ?? rec.pos);
        }
        return result;
      })
    : task;
  const work = observed
    .catch((err: unknown) => {
      const errRec = asRecord(err);
      const errDetails = asRecord(errRec?.details);
      if (!signal.aborted) record(errDetails?.reason ?? errRec?.code, target);
      if (signal.aborted) throw preserveOrAnnotateAbort(signal, op, err);
      throw err;
    })
    .finally(() => {
      if (rawRetreat) s.foregroundRetreats?.delete(writeLease);
      if (s.activeWrite === writeLease) s.activeWrite = prevWrite;
    });
  return driver.track(work);
}

export function driverAttackEntity(driver: DriverActionsHost, opts: UnknownRecord = {}, ctx: OperationContextLike = {}) {
  return driver.operation(ctx, async (op) => {
    op._trackMutationOnly = true;
    const derived = deriveOperationContext(op, {
      stopGeneration: ctx.stopGeneration ?? driver.stopGeneration,
    });
    const rawMut = derived.mutationRecord;
    const mutationRecord = rawMut && typeof (rawMut as Partial<MutationRecord>).markInput === 'function'
      ? (rawMut as MutationRecord)
      : null;
    const rawLeash = opts.leash ?? ctx?.leash;
    const leash = rawLeash && typeof rawLeash === 'object' && 'pos' in rawLeash && 'radius' in rawLeash
      ? (rawLeash as { pos: Vec3Like; radius: number })
      : null;
    const rawTargetId = op.isReflex ? ctx?.targetId : undefined;
    const reflexTargetId = typeof rawTargetId === 'number' || typeof rawTargetId === 'string' ? rawTargetId : undefined;
    return runCombatEncounter(driver, { ...derived, mutationRecord }, {
      ...opts,
      leash,
      reflexTargetId,
      ...(Boolean(ctx?.ownerDefense ?? opts?.ownerDefense) && { ownerDefense: true }),
      ...(Boolean(ctx?.bypassWorkLeash ?? opts?.bypassWorkLeash) && { bypassWorkLeash: true }),
    });
  });
}

export function driverReleaseActiveHold(
  driver: MineflayerDriverHost,
  session: DriverSession | null,
  bot: MineflayerBotLike | null | undefined,
  activeHold: DriverActiveHold | null = driver._activeHold,
  hadShield = Boolean(session?.shieldRaised),
) {
  if (driver._activeHold === activeHold) driver._activeHold = null;
  if (session) {
    session.shieldRaised = false;
    session.shieldRaisedAt = null;
  }
  if ((activeHold?.isBow || (bot?.usingHeldItem && !hadShield && bot?.heldItem?.name === 'bow')) && bot) {
    if (!cancelHeldUse(bot, { isBow: true, currentQuickBarSlot: activeHold?.quickBarSlot ?? bot.quickBarSlot })) return false;
  } else if (activeHold?.release) {
    return activeHold.release() !== false;
  } else if (activeHold || hadShield || bot?.usingHeldItem) {
    bot?.deactivateItem?.();
  }
  return true;
}

export function driverReleaseControlKeysOnly(driver: MineflayerDriverHost, bot: MineflayerBotLike | null | undefined) {
  const keys = [...driver._activeControlKeys];
  driver._activeControlKeys.clear();
  for (const keyName of keys) bot?.setControlState?.(keyName, false);
  if (bot?.jumpQueued) bot.jumpQueued = false;
}

export function driverReleaseControlKeys(driver: DriverActionsHost, { abortDig = false }: { abortDig?: boolean } = {}) {
  const session = driver.session;
  const bot = session?.bot;
  driver._releaseControlKeysOnly(bot);
  if (abortDig && bot?.targetDigBlock) bot.stopDigging?.();
  const holdOk = driver._releaseActiveHold(session, bot);
  return Boolean(holdOk && !bot?.targetDigBlock && !bot?.currentWindow && !driver.prepared && !(session?.playerCursor || bot?.inventory?.selectedItem || bot?.currentWindow?.selectedItem));
}

export async function driverStopControls(driver: DriverActionsHost) {
  const controller = driver.controls;
  const session = driver.session;
  const bot = session?.bot;
  const activeHold = driver._activeHold;
  driver._activeHold = null;
  const hadShield = Boolean(session?.shieldRaised);
  if (session) {
    driver._cancelSmoothGaze(session);
    session.shieldRaised = false;
    session.buoyancyOwnsJump = false;
    session.buoyancyAllowedDuringDig = false;
    session.writeGeneration++;
    session.activeWrite = null;
    session.foregroundRetreats?.clear();
  }
  if (session?.fallWater?.lease || driver.stopLatch?.halted) {
    session?.fallWater?.interrupt?.('controls_stopped');
  }
  controller.abort(interrupted());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const runStops = async (passActiveHold: DriverActiveHold | null, passHadShield: boolean) => {
      const stops: Array<() => unknown> = [
        () => driver.prepared?.release?.(),
        () => bot?.stopDigging?.(),
        () => driver._releaseControlKeysOnly(bot),
        () => bot?.clearControlStates?.(),
        () => {
          if (passActiveHold || passHadShield || driver._activeHold || session?.shieldRaised || bot?.usingHeldItem) {
            if (!driver._releaseActiveHold(session, bot, passActiveHold ?? driver._activeHold, Boolean(passHadShield || session?.shieldRaised))) return false;
          }
          const winClosed = driver.closeWindowSafely(session, bot, bot?.currentWindow);
          if (winClosed === false) return false;
          return undefined;
        },
      ];
      if (bot?.jumpQueued) bot.jumpQueued = false;
      return Promise.all(stops.map(async stop => stop()));
    };
    const quiet = (async () => {
      const firstResults = await runStops(activeHold, hadShield);
      await Promise.allSettled([...driver.pending]);
      if (timedOut || driver.controls !== controller || driver.session !== session) return false;
      const finalResults = await runStops(null, false);
      return !firstResults.includes(false) && !finalResults.includes(false) &&
        !bot?.targetDigBlock && !bot?.currentWindow && !driver.prepared &&
        !(session?.playerCursor || bot?.inventory?.selectedItem || bot?.currentWindow?.selectedItem);
    })().catch(() => false);
    return await Promise.race([quiet, new Promise<boolean>(resolve => {
      timer = setTimeout(() => { timedOut = true; resolve(false); }, 1500);
      timer?.unref?.();
    })]);
  } catch { return false; }
  finally {
    clearTimeout(timer);
    if (driver.controls === controller) driver.controls = new AbortController();
  }
}

export function driverRecordReflexOutcome(driver: MineflayerDriverHost, entry: UnknownRecord = {}) {
  const entryArgs = asRecord(entry.args);
  const entryHazard = asString(entry.hazard);
  const meta = driver.reflexContext(entry.id, entryArgs, { ...entry, ...(entryHazard ? { reflexHazard: entryHazard } : {}) });
  const entryResult = asRecord(entry.result);
  const entryError = asRecord(entry.error);
  const entryErrorDetails = asRecord(entryError?.details);
  const reason = asString(entry.reason) ?? asString(entryResult?.reason) ?? asString(entryErrorDetails?.reason) ?? null;
  const rawPos = entry.pos ?? meta?.pos ?? driver.session?.bot?.entity?.position ?? null;
  const entryPos = isVec3Like(rawPos) ? rawPos : null;
  const localSectionRev = asNumber(entry.localSectionRev) ?? asNumber(meta?.localSectionRev) ?? (entryPos ? driver.worldQuery?.localSectionRev?.(entryPos, 1) : null) ?? driver.worldQuery?.sectionRev ?? 0;
  const rawTargetId = entry.targetId ?? meta?.targetId ?? entryArgs?.entityId ?? null;
  const targetId = typeof rawTargetId === 'number' || typeof rawTargetId === 'string' ? rawTargetId : null;
  const rawDropPos = entry.dropPos ?? meta?.dropPos ?? null;
  const dropPos = isVec3Like(rawDropPos) ? rawDropPos : null;
  const metaDropPos = isVec3Like(meta?.dropPos) ? meta.dropPos : null;
  return driver.autonomy.recordReflexOutcome({
    ...meta,
    ...entry,
    reason,
    targetId,
    dropPos,
    ...((entry.ruleId ?? meta?.ruleId) === 'idle_pickup' && metaDropPos && driver.session?.bot?.entity?.position && {
      dropApproach: dropApproachKey(driver.terrain(), driver.bot.entity.position, metaDropPos),
    }),
    emptySlots: asNumber(entry.emptySlots) ?? asNumber(meta?.emptySlots) ?? driver.session?.bot?.inventory?.emptySlotCount?.() ?? null,
    item: asString(entry.item) ?? asString(meta?.item) ?? asString(entryArgs?.held) ?? asString(entryArgs?.item) ?? null,
    slot: asNumber(entry.slot) ?? asNumber(meta?.slot) ?? null,
    foodLevel: asNumber(entry.foodLevel) ?? asNumber(meta?.foodLevel) ?? driver.session?.bot?.food ?? null,
    epoch: asNumber(entry.epoch) ?? driver.epoch,
    stopGeneration: asNumber(entry.stopGeneration) ?? driver.stopGeneration,
    now: asNumber(entry.now) ?? asNumber(entry.at) ?? Date.now(),
    pos: entryPos,
    localSectionRev,
    sectionRev: asNumber(entry.sectionRev) ?? asNumber(meta?.sectionRev) ?? driver.worldQuery.sectionRev ?? 0,
  });
}

export function driverUseInput(
  bot: Parameters<typeof sendBlockPlace>[0],
  pos: Vec3Like,
  { normal, delta }: Record<string, unknown>,
) {
  return sendBlockPlace(bot, {
    pos,
    normal: isVec3Like(normal) ? normal : undefined,
    cursor: isVec3Like(delta) ? delta : undefined,
  });
}
