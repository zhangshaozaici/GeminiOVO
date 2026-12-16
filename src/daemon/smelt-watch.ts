import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  classifyReceipt,
  type ActionReceipt as ContractActionReceipt,
} from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import { observeFromSlotSnapshot } from './inventory-observation.js';
import {
  ACTIVE_WATCH_PHASES,
  SMELT_PHASES,
  TERMINAL_WATCH_PHASES,
  countOwnedFromSlotSnapshot,
  extractCollectedDelta,
  extractReconciliation,
  furnaceLocationKey,
  isAsyncSmeltLoadedReceipt,
  requiredCountForStep,
  resolveSmeltStationPos,
  selectMatchingSmeltWatches,
  stripPrefix,
  type SmeltReconciliationClue,
  type SmeltWatchMatchKind,
  type SmeltWatchMatchResult,
  type SmeltWatchPhase,
  type SmeltWatchRecord,
} from './smelt-watch-helpers.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonEventRecord,
  type Point3,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

export {
  SMELT_PHASES,
  isAsyncSmeltLoadedReceipt,
  type SmeltReconciliationClue,
  type SmeltWatchMatchKind,
  type SmeltWatchMatchResult,
  type SmeltWatchPhase,
  type SmeltWatchRecord,
};

export interface SmeltStepDependencyBlock {
  watch: SmeltWatchRecord;
  item: string;
  required: number;
  owned: number;
  remaining: number;
  phase: SmeltWatchPhase;
}

export interface SmeltReminderToken {
  watchId: string;
  planId?: string | null;
  planRev?: number | null;
  epoch?: number;
  stopGeneration?: number;
  now?: number;
}

export type SmeltReminderResult =
  | { accepted: true; watch: SmeltWatchRecord; event: DaemonEventRecord | null }
  | { accepted: false; reason: string; watch?: SmeltWatchRecord };

export interface SmeltEventLogPort {
  append: (type: string, data?: UnknownRecord, opts?: UnknownRecord) => DaemonEventRecord;
}

export interface SmeltWatchManagerOptions {
  events?: SmeltEventLogPort | null;
  getEpoch?: () => number;
  getState?: () => string;
  getStopLatch?: () => StopLatchLike | null | undefined;
  isClosed?: () => boolean;
  isDisconnecting?: () => boolean;
  hasPendingOwnerDirective?: () => boolean;
  isPlanCurrent?: (planId: string, planRev: number) => boolean;
  clock?: () => number;
}

const MAX_RETAINED_COMPLETED_WATCHES = 24;
const DEFAULT_STATUS_RECENT_COMPLETED = 3;
const MAX_APPLIED_RECEIPT_DEDUP = 256;

/**
 * Tracks asynchronous smelting sessions (`smelt_loaded` -> `due_for_check` ->
 * `smelt_collected` / `shortfall` / `reconcile_required`) separately from
 * `ProjectManager`'s regular wait specs.
 *
 * Timers ONLY surface `smelt_check_due` events — they never mark delivery complete,
 * never reload feedstock/fuel, and never execute actions after stop/disconnect/revise.
 */
export class SmeltWatchManager {
  readonly #events: SmeltEventLogPort | null;
  readonly #getEpoch: () => number;
  readonly #getState: () => string;
  readonly #getStopLatch: () => StopLatchLike | null | undefined;
  readonly #isClosed: () => boolean;
  readonly #isDisconnecting: () => boolean;
  readonly #hasPendingOwnerDirective: () => boolean;
  readonly #isPlanCurrent: ((planId: string, planRev: number) => boolean) | null;
  readonly #clock: () => number;
  readonly #watches = new Map<string, SmeltWatchRecord>();
  readonly #byLocation = new Map<string, Set<string>>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #completedTotalByWorld = new Map<string, number>();
  readonly #appliedReceipts = new Map<string, string>();
  #seq = 0;

  constructor({
    events = null,
    getEpoch = () => 0,
    getState = () => C.READY,
    getStopLatch = () => null,
    isClosed = () => false,
    isDisconnecting = () => false,
    hasPendingOwnerDirective = () => false,
    isPlanCurrent = undefined,
    clock = Date.now,
  }: SmeltWatchManagerOptions = {}) {
    this.#events = events;
    this.#getEpoch = getEpoch;
    this.#getState = getState;
    this.#getStopLatch = getStopLatch;
    this.#isClosed = isClosed;
    this.#isDisconnecting = isDisconnecting;
    this.#hasPendingOwnerDirective = hasPendingOwnerDirective;
    this.#isPlanCurrent = typeof isPlanCurrent === 'function' ? isPlanCurrent : null;
    this.#clock = clock;
  }

  #stopGeneration(): number {
    return this.#getStopLatch()?.stopGeneration ?? 0;
  }

  #isHalted(): boolean {
    return Boolean(this.#getStopLatch()?.halted);
  }

  #clearTimer(watchId: string): void {
    const timer = this.#timers.get(watchId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(watchId);
    }
  }

  #scheduleTimer(watch: SmeltWatchRecord): void {
    this.#clearTimer(watch.watchId);
    if (watch.phase !== SMELT_PHASES.SMELT_LOADED || watch.dueAt === null) return;
    if (this.#isClosed() || this.#isDisconnecting() || this.#isHalted()) return;
    const delayMs = Math.max(10, Math.min(2_147_483_000, watch.dueAt - this.#clock()));
    const token: SmeltReminderToken = {
      watchId: watch.watchId,
      planId: watch.planId,
      planRev: watch.planRev,
      epoch: watch.epoch,
      stopGeneration: watch.stopGeneration,
    };
    const timer = setTimeout(() => {
      this.#timers.delete(watch.watchId);
      this.deliverReminder(token);
    }, delayMs);
    timer.unref?.();
    this.#timers.set(watch.watchId, timer);
  }

  #addLocationIndex(locKey: string, watchId: string): void {
    let ids = this.#byLocation.get(locKey);
    if (!ids) {
      ids = new Set<string>();
      this.#byLocation.set(locKey, ids);
    }
    ids.add(watchId);
  }

  #removeLocationIndex(locKey: string, watchId: string): void {
    const ids = this.#byLocation.get(locKey);
    if (!ids) return;
    ids.delete(watchId);
    if (ids.size === 0) this.#byLocation.delete(locKey);
  }

  #rememberReceipt(dedupKey: string | null, watchId: string): void {
    if (!dedupKey) return;
    this.#appliedReceipts.set(dedupKey, watchId);
    if (this.#appliedReceipts.size > MAX_APPLIED_RECEIPT_DEDUP) {
      const oldest = this.#appliedReceipts.keys().next().value;
      if (oldest !== undefined) this.#appliedReceipts.delete(oldest);
    }
  }

  recordFromReceipt({
    worldKey = 'local',
    dimension: explicitDimension = null,
    jobId = null,
    planId = null,
    planRev = null,
    receiptId = null,
    invocation = null,
    receipt = null,
  }: {
    worldKey?: string;
    dimension?: string | null;
    jobId?: string | null;
    planId?: string | null;
    planRev?: number | null;
    receiptId?: string | null;
    invocation?: UnknownRecord | null;
    receipt?: UnknownRecord | null;
  }): SmeltWatchRecord | null {
    const inv = asRecord(invocation);
    const params = asRecord(inv?.params);
    const playbook = asString(inv?.playbook) ?? asString(asRecord(receipt?.returned)?.playbook);
    if (playbook !== 'produce') return null;

    const method = asString(params?.method) ?? asString(asRecord(receipt?.returned)?.methodUsed);
    const isAsyncLoad = params?.wait === false;
    const isCollectOnly = params?.collectOnly === true;
    const retObj = asRecord(receipt?.returned);
    const retReason = asString(retObj?.reason);
    const retPhase = asString(retObj?.phase);
    const isSmelt = method === 'smelt' || retReason === 'smelt_loaded' || isCollectOnly || retPhase === 'smelt_collected' || retPhase === 'shortfall' || retPhase === 'reconcile_required';
    if (!isSmelt) return null;
    if (!isAsyncLoad && !isCollectOnly && retReason !== 'smelt_loaded' && retPhase !== 'reconcile_required') return null;

    const isUnknown =
      receipt?.effects === FX.UNKNOWN ||
      classifyReceipt(receipt as ContractActionReceipt).isUnknown ||
      classifyReceipt(retObj as ContractActionReceipt).isUnknown ||
      hasUnconfirmedEvidence(retObj) ||
      retPhase === SMELT_PHASES.RECONCILE_REQUIRED;

    const opKind = isUnknown ? 'unknown' : isCollectOnly ? 'collect' : 'load';
    const rawDedupId = receiptId ?? (jobId ? `job:${jobId}` : null);
    const dedupKey = rawDedupId ? `${worldKey}|${opKind}|${rawDedupId}` : null;
    if (dedupKey) {
      const prevWatchId = this.#appliedReceipts.get(dedupKey);
      if (prevWatchId) {
        const prev = this.#watches.get(prevWatchId);
        return prev ? structuredClone(prev) : null;
      }
    }

    const now = this.#clock();
    const epoch = this.#getEpoch();
    const stopGeneration = this.#stopGeneration();
    const furnacePos = resolveSmeltStationPos(params, retObj);
    const dimension =
      asString(retObj?.dimension) ??
      asString(asRecord(retObj?.furnace)?.dimension) ??
      asString(explicitDimension) ??
      asString(params?.dimension) ??
      'overworld';
    const outputItem = stripPrefix(retObj?.item ?? params?.output ?? params?.item) || 'unknown_item';
    const inputItem = stripPrefix(retObj?.inputItem ?? params?.input) || null;
    const itemConstraint = outputItem !== 'unknown_item' ? outputItem : null;

    if (isUnknown) {
      const existingMatch = isCollectOnly
        ? this.#findMatchingWatch({
            worldKey,
            dimension,
            furnacePos,
            outputItem: itemConstraint,
            planId,
            planRev,
            activeOnly: true,
            excludeReconcileRequired: true,
            allowLocationFallbackWhenItemUnknown: outputItem === 'unknown_item',
            allowUnownedFallback: true,
          })
        : planId
          ? this.#findMatchingWatch({
              worldKey,
              dimension,
              furnacePos,
              outputItem: itemConstraint,
              planId,
              planRev,
              activeOnly: true,
              excludeReconcileRequired: true,
              allowLocationFallbackWhenItemUnknown: outputItem === 'unknown_item',
              requireExactPlanOwnership: true,
            })
          : { kind: 'none' as const, watch: null, candidates: [] };
      const existing = existingMatch.kind === 'unique' ? existingMatch.watch : null;
      const rec = extractReconciliation(retObj, params, isCollectOnly ? 'smelt_collect' : 'smelt_load');
      const pos = furnacePos ?? rec.stationPos ?? existing?.furnacePos ?? { x: 0, y: 0, z: 0 };
      const watchId = existing?.watchId ?? `sw_${++this.#seq}`;
      this.#clearTimer(watchId);
      const targetCount = existing?.targetCount ?? Math.max(1, Math.floor(asNumber(retObj?.targetCount) ?? asNumber(params?.count) ?? 1));
      const collectedCount = existing?.collectedCount ?? 0;
      const watch: SmeltWatchRecord = {
        watchId,
        worldKey,
        dimension: rec.dimension ?? existing?.dimension ?? dimension,
        furnacePos: pos,
        furnaceType: asString(retObj?.furnaceType) ?? existing?.furnaceType ?? 'furnace',
        inputItem: rec.inputItem ?? existing?.inputItem ?? inputItem,
        outputItem: rec.item ?? existing?.outputItem ?? outputItem,
        targetCount,
        collectedCount,
        remaining: Math.max(0, targetCount - collectedCount),
        loadedInput: existing?.loadedInput ?? 0,
        fuelUnits: existing?.fuelUnits ?? 0,
        cookTicks: existing?.cookTicks ?? 200,
        dueAt: null,
        phase: SMELT_PHASES.RECONCILE_REQUIRED,
        objectiveComplete: false,
        shortfallReason: asString(retObj?.reason) ?? 'unconfirmed_effect',
        stillSmelting: false,
        furnaceSnapshot: asRecord(retObj?.furnace) ? structuredClone(asRecord(retObj?.furnace)!) : (existing?.furnaceSnapshot ?? null),
        reconciliation: rec,
        planId: planId ?? existing?.planId ?? null,
        planRev: planRev ?? existing?.planRev ?? null,
        jobId: jobId ?? existing?.jobId ?? null,
        epoch,
        stopGeneration,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        dueTriggeredAt: existing?.dueTriggeredAt ?? null,
        dueEventSeq: existing?.dueEventSeq ?? null,
      };
      this.#watches.set(watchId, watch);
      this.#addLocationIndex(furnaceLocationKey(worldKey, watch.dimension, pos), watchId);
      this.#rememberReceipt(dedupKey, watchId);
      return structuredClone(watch);
    }

    if (!furnacePos) return null;

    if (isAsyncSmeltLoadedReceipt(retObj, receipt as { state?: string; error?: unknown; effects?: string }, playbook, params)) {
      const targetCount = Math.max(1, Math.floor(asNumber(retObj?.targetCount) ?? asNumber(params?.count) ?? 1));
      const collectedNow = extractCollectedDelta(retObj, outputItem);
      const remaining = Math.max(0, asNumber(retObj?.remaining) ?? (targetCount - collectedNow));
      const expectedReadyMs = Math.max(1000, Math.floor(asNumber(retObj?.expectedReadyMs) ?? Math.max(1000, remaining * 10_000)));
      const stalePlan = Boolean(planId && planRev != null && this.#isPlanCurrent && !this.#isPlanCurrent(planId, planRev));
      const samePlanMatch =
        !stalePlan && planId
          ? this.#findMatchingWatch({
              worldKey,
              dimension,
              furnacePos,
              outputItem: itemConstraint,
              planId,
              planRev,
              activeOnly: true,
              excludeReconcileRequired: true,
              requireExactPlanOwnership: true,
            })
          : { kind: 'none' as const, watch: null, candidates: [] };
      const existing =
        samePlanMatch.kind === 'unique' && samePlanMatch.watch?.phase === SMELT_PHASES.SMELT_LOADED
          ? samePlanMatch.watch
          : null;
      const watchId = existing ? existing.watchId : `sw_${++this.#seq}`;
      const watch: SmeltWatchRecord = {
        watchId,
        worldKey,
        dimension,
        furnacePos,
        furnaceType: asString(retObj?.furnaceType) ?? 'furnace',
        inputItem,
        outputItem,
        targetCount,
        collectedCount: collectedNow,
        remaining,
        loadedInput: Math.max(0, Math.floor(asNumber(retObj?.loadedInput) ?? remaining)),
        fuelUnits: Math.max(0, asNumber(retObj?.fuelUnits) ?? 0),
        cookTicks: Math.max(1, Math.floor(asNumber(retObj?.cookTicks) ?? 200)),
        dueAt: stalePlan ? null : now + expectedReadyMs,
        phase: stalePlan ? SMELT_PHASES.CANCELLED : SMELT_PHASES.SMELT_LOADED,
        objectiveComplete: false,
        shortfallReason: stalePlan ? 'stale_plan_rev' : null,
        stillSmelting: !stalePlan,
        furnaceSnapshot: null,
        reconciliation: null,
        planId,
        planRev,
        jobId,
        epoch,
        stopGeneration,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        dueTriggeredAt: null,
        dueEventSeq: null,
        ...(stalePlan ? { suppressed: true } : {}),
      };
      this.#watches.set(watchId, watch);
      this.#addLocationIndex(furnaceLocationKey(worldKey, dimension, furnacePos), watchId);
      if (stalePlan) this.#pruneTerminalHistory();
      else this.#scheduleTimer(watch);
      this.#rememberReceipt(dedupKey, watchId);
      return structuredClone(watch);
    }

    if (isCollectOnly) {
      const match = this.#findMatchingWatch({
        worldKey,
        dimension,
        furnacePos,
        outputItem: itemConstraint,
        planId,
        planRev,
        activeOnly: true,
        excludeReconcileRequired: true,
        requirePositiveRemaining: true,
        allowLocationFallbackWhenItemUnknown: outputItem === 'unknown_item',
        allowUnownedFallback: true,
      });
      if (match.kind === 'ambiguous') return null;
      const existing = match.kind === 'unique' ? match.watch : null;
      const watchId = existing?.watchId ?? `sw_${++this.#seq}`;
      this.#clearTimer(watchId);
      const targetCount = existing?.targetCount ?? Math.max(1, Math.floor(asNumber(params?.count) ?? 1));
      const deltaCollected = extractCollectedDelta(retObj, existing?.outputItem ?? outputItem);
      const totalCollected = Math.min(targetCount, (existing?.collectedCount ?? 0) + deltaCollected);
      const remaining = Math.max(0, targetCount - totalCollected);
      const stillSmelting = retObj?.stillSmelting === true && remaining > 0;
      const expectedReadyMs = asNumber(retObj?.expectedReadyMs);
      const nextPhase: SmeltWatchPhase = remaining === 0
        ? SMELT_PHASES.SMELT_COLLECTED
        : (stillSmelting && expectedReadyMs !== undefined && expectedReadyMs > 0
            ? SMELT_PHASES.SMELT_LOADED
            : SMELT_PHASES.SHORTFALL);
      const watch: SmeltWatchRecord = {
        watchId,
        worldKey,
        dimension: existing?.dimension ?? dimension,
        furnacePos,
        furnaceType: asString(asRecord(retObj?.furnace)?.furnaceType) ?? existing?.furnaceType ?? 'furnace',
        inputItem: existing?.inputItem ?? inputItem,
        outputItem: existing?.outputItem ?? outputItem,
        targetCount,
        collectedCount: totalCollected,
        remaining,
        loadedInput: asNumber(asRecord(retObj?.furnace)?.inputCount) ?? existing?.loadedInput ?? 0,
        fuelUnits: asNumber(asRecord(retObj?.furnace)?.fuelUnits) ?? existing?.fuelUnits ?? 0,
        cookTicks: asNumber(asRecord(retObj?.furnace)?.cookTicks) ?? existing?.cookTicks ?? 200,
        dueAt: nextPhase === SMELT_PHASES.SMELT_LOADED && expectedReadyMs ? now + Math.max(1000, Math.floor(expectedReadyMs)) : null,
        phase: nextPhase,
        objectiveComplete: remaining === 0,
        shortfallReason: remaining === 0 ? null : (retReason ?? 'shortfall'),
        stillSmelting,
        furnaceSnapshot: asRecord(retObj?.furnace) ? structuredClone(asRecord(retObj?.furnace)!) : null,
        reconciliation: null,
        planId: planId ?? existing?.planId ?? null,
        planRev: planRev ?? existing?.planRev ?? null,
        jobId: jobId ?? existing?.jobId ?? null,
        epoch,
        stopGeneration,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        dueTriggeredAt: nextPhase === SMELT_PHASES.SMELT_LOADED ? null : (existing?.dueTriggeredAt ?? null),
        dueEventSeq: nextPhase === SMELT_PHASES.SMELT_LOADED ? null : (existing?.dueEventSeq ?? null),
      };
      this.#watches.set(watchId, watch);
      this.#addLocationIndex(furnaceLocationKey(worldKey, watch.dimension, furnacePos), watchId);
      if (nextPhase === SMELT_PHASES.SMELT_LOADED) this.#scheduleTimer(watch);
      else if (nextPhase === SMELT_PHASES.SMELT_COLLECTED) {
        if (!existing || existing.phase !== SMELT_PHASES.SMELT_COLLECTED) {
          this.#completedTotalByWorld.set(worldKey, (this.#completedTotalByWorld.get(worldKey) ?? 0) + 1);
        }
        this.#pruneTerminalHistory();
      }
      this.#rememberReceipt(dedupKey, watchId);
      return structuredClone(watch);
    }

    return null;
  }

  deliverReminder(token: SmeltReminderToken): SmeltReminderResult {
    const now = token.now ?? this.#clock();
    if (this.#isClosed() || this.#isDisconnecting() || this.#getState() !== C.READY) {
      return { accepted: false, reason: 'not_ready' };
    }
    if (this.#isHalted()) return { accepted: false, reason: 'halted' };
    if (this.#hasPendingOwnerDirective()) return { accepted: false, reason: 'owner_directive_pending' };

    const watch = this.#watches.get(token.watchId);
    if (!watch) return { accepted: false, reason: 'unknown_watch' };
    if (watch.phase === SMELT_PHASES.SMELT_COLLECTED) {
      return { accepted: false, reason: 'already_collected', watch: structuredClone(watch) };
    }
    if (watch.phase === SMELT_PHASES.RECONCILE_REQUIRED) {
      return { accepted: false, reason: 'reconcile_required', watch: structuredClone(watch) };
    }
    if (watch.phase === SMELT_PHASES.CANCELLED || watch.suppressed === true) {
      return { accepted: false, reason: 'watch_cancelled', watch: structuredClone(watch) };
    }

    const currentEpoch = this.#getEpoch();
    const currentStopGen = this.#stopGeneration();
    if (watch.epoch !== currentEpoch || (token.epoch !== undefined && token.epoch !== currentEpoch)) {
      this.#clearTimer(watch.watchId);
      watch.phase = SMELT_PHASES.CANCELLED;
      watch.suppressed = true;
      watch.dueAt = null;
      watch.updatedAt = now;
      return { accepted: false, reason: 'stale_epoch', watch: structuredClone(watch) };
    }
    if (watch.stopGeneration !== currentStopGen || (token.stopGeneration !== undefined && token.stopGeneration !== currentStopGen)) {
      this.#clearTimer(watch.watchId);
      watch.phase = SMELT_PHASES.CANCELLED;
      watch.suppressed = true;
      watch.dueAt = null;
      watch.updatedAt = now;
      return { accepted: false, reason: 'stale_stop_generation', watch: structuredClone(watch) };
    }
    if (
      (token.planId !== undefined && token.planId !== watch.planId) ||
      (token.planRev !== undefined && token.planRev !== watch.planRev) ||
      (watch.planId && watch.planRev !== null && this.#isPlanCurrent && !this.#isPlanCurrent(watch.planId, watch.planRev))
    ) {
      this.#clearTimer(watch.watchId);
      watch.phase = SMELT_PHASES.CANCELLED;
      watch.suppressed = true;
      watch.dueAt = null;
      watch.updatedAt = now;
      return { accepted: false, reason: 'stale_plan_rev', watch: structuredClone(watch) };
    }
    if (watch.phase === SMELT_PHASES.DUE_FOR_CHECK || watch.dueEventSeq !== null) {
      return { accepted: false, reason: 'duplicate_reminder', watch: structuredClone(watch) };
    }
    if (watch.phase !== SMELT_PHASES.SMELT_LOADED) {
      return { accepted: false, reason: 'watch_not_waiting', watch: structuredClone(watch) };
    }
    if (watch.dueAt === null || now < watch.dueAt) {
      return { accepted: false, reason: 'not_due_yet', watch: structuredClone(watch) };
    }

    this.#clearTimer(watch.watchId);
    watch.phase = SMELT_PHASES.DUE_FOR_CHECK;
    watch.dueTriggeredAt = now;
    watch.updatedAt = now;
    let ev: DaemonEventRecord | null = null;
    if (this.#events) {
      ev = this.#events.append('smelt_check_due', {
        watch_id: watch.watchId,
        phase: SMELT_PHASES.DUE_FOR_CHECK,
        worldKey: watch.worldKey,
        dimension: watch.dimension,
        furnace_pos: { ...watch.furnacePos },
        furnace_type: watch.furnaceType,
        item: watch.outputItem,
        ...(watch.inputItem ? { input_item: watch.inputItem } : {}),
        target_count: watch.targetCount,
        confirmed_collected: watch.collectedCount,
        remaining: watch.remaining,
        loaded_input: watch.loadedInput,
        due_at: watch.dueAt,
        epoch: watch.epoch,
        stop_generation: watch.stopGeneration,
        action_required: 'check_furnace',
        objective_complete: false,
        ...(watch.planId ? { plan_id: watch.planId, plan_rev: watch.planRev } : {}),
      });
      watch.dueEventSeq = ev.seq;
    }
    return { accepted: true, watch: structuredClone(watch), event: ev };
  }

  evaluateDueWatches(now: number = this.#clock()): number {
    if (this.#isClosed() || this.#isDisconnecting() || this.#getState() !== C.READY) return 0;
    if (this.#isHalted() || this.#hasPendingOwnerDirective()) return 0;

    let triggered = 0;
    for (const watch of this.#watches.values()) {
      if (watch.phase !== SMELT_PHASES.SMELT_LOADED) continue;
      const res = this.deliverReminder({
        watchId: watch.watchId,
        planId: watch.planId,
        planRev: watch.planRev,
        epoch: watch.epoch,
        stopGeneration: watch.stopGeneration,
        now,
      });
      if (res.accepted) triggered += 1;
    }
    return triggered;
  }

  findBlockingWatchForStep(
    invocation: UnknownRecord | null | undefined,
    slotSnapshot: unknown,
    worldKey?: string,
    opts?: { dimension?: string | null },
  ): SmeltStepDependencyBlock | null {
    const inv = asRecord(invocation);
    if (!inv) return null;
    const params = asRecord(inv.params);
    if (inv.playbook === 'produce' && params?.collectOnly === true) return null;

    const currentEpoch = this.#getEpoch();
    const currentStopGen = this.#stopGeneration();
    for (const watch of this.#watches.values()) {
      if (!ACTIVE_WATCH_PHASES.has(watch.phase) || watch.remaining <= 0) continue;
      if (worldKey && watch.worldKey !== worldKey) continue;
      if (opts?.dimension && watch.dimension !== opts.dimension) continue;
      if (watch.epoch !== currentEpoch || watch.stopGeneration !== currentStopGen) continue;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        if (watch.suppressed === true) continue;
        if (watch.planId && watch.planRev !== null && this.#isPlanCurrent && !this.#isPlanCurrent(watch.planId, watch.planRev)) {
          continue;
        }
      }
      const obs = observeFromSlotSnapshot(slotSnapshot, currentEpoch);
      const required = requiredCountForStep(inv, watch.outputItem, obs.knownCounts);
      if (required <= 0) continue;
      const owned = countOwnedFromSlotSnapshot(slotSnapshot, watch.outputItem, currentEpoch);
      if (owned === null || owned < required) {
        return {
          watch: structuredClone(watch),
          item: watch.outputItem,
          required,
          owned: owned ?? 0,
          remaining: watch.remaining,
          phase: watch.phase,
        };
      }
    }
    return null;
  }

  #pruneTerminalHistory(): void {
    const terminalIds: string[] = [];
    for (const [id, w] of this.#watches) if (TERMINAL_WATCH_PHASES.has(w.phase)) terminalIds.push(id);
    const excess = terminalIds.length - MAX_RETAINED_COMPLETED_WATCHES;
    for (let i = 0; i < excess; i++) {
      const id = terminalIds[i];
      const w = this.#watches.get(id);
      if (!w || !TERMINAL_WATCH_PHASES.has(w.phase)) continue;
      this.#clearTimer(id);
      this.#watches.delete(id);
      this.#removeLocationIndex(furnaceLocationKey(w.worldKey, w.dimension, w.furnacePos), id);
    }
  }

  getWatch(watchId: string): SmeltWatchRecord | null {
    const w = this.#watches.get(watchId);
    return w ? structuredClone(w) : null;
  }

  listActiveWatches(worldKey?: string, opts?: { dimension?: string | null }): SmeltWatchRecord[] {
    const out: SmeltWatchRecord[] = [];
    for (const w of this.#watches.values()) {
      if (!ACTIVE_WATCH_PHASES.has(w.phase) || (worldKey && w.worldKey !== worldKey)) continue;
      if (opts?.dimension && w.dimension !== opts.dimension) continue;
      out.push(structuredClone(w));
    }
    return out;
  }

  listStatusWatches(worldKey?: string, { maxRecentCompleted = DEFAULT_STATUS_RECENT_COMPLETED }: { maxRecentCompleted?: number } = {}): {
    watches: SmeltWatchRecord[];
    omittedCompletedCount: number;
  } {
    const active: SmeltWatchRecord[] = [];
    const done: SmeltWatchRecord[] = [];
    for (const w of this.#watches.values()) {
      if (worldKey && w.worldKey !== worldKey) continue;
      if (ACTIVE_WATCH_PHASES.has(w.phase)) active.push(structuredClone(w));
      else if (w.phase === SMELT_PHASES.SMELT_COLLECTED) done.push(w);
    }
    const cap = Math.max(0, Math.floor(maxRecentCompleted));
    const kept = cap > 0 ? done.slice(-cap).map((w) => structuredClone(w)) : [];
    let totalDone = done.length;
    if (worldKey) totalDone = Math.max(totalDone, this.#completedTotalByWorld.get(worldKey) ?? 0);
    else {
      let sum = 0;
      for (const n of this.#completedTotalByWorld.values()) sum += n;
      totalDone = Math.max(totalDone, sum);
    }
    return { watches: [...active, ...kept], omittedCompletedCount: Math.max(0, totalDone - kept.length) };
  }

  listWatches(worldKey?: string): SmeltWatchRecord[] {
    const out: SmeltWatchRecord[] = [];
    for (const watch of this.#watches.values()) {
      if (worldKey && watch.worldKey !== worldKey) continue;
      out.push(structuredClone(watch));
    }
    return out;
  }

  onPlanAppended(planId: string, prevRev: number, nextRev: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      if (watch.planId !== planId || watch.planRev !== prevRev) continue;
      if (watch.suppressed === true || !ACTIVE_WATCH_PHASES.has(watch.phase)) continue;
      watch.planRev = nextRev;
      watch.updatedAt = now;
      if (watch.phase === SMELT_PHASES.SMELT_LOADED && watch.dueAt !== null) {
        this.#clearTimer(watch.watchId);
        this.#scheduleTimer(watch);
      }
    }
  }

  #findMatchingWatch(opts: {
    worldKey?: string;
    dimension?: string | null;
    furnacePos?: Point3 | null;
    outputItem?: string | null;
    planId?: string | null;
    planRev?: number | null;
    activeOnly?: boolean;
    excludeReconcileRequired?: boolean;
    requirePositiveRemaining?: boolean;
    allowLocationFallbackWhenItemUnknown?: boolean;
    allowUnownedFallback?: boolean;
    requireExactPlanOwnership?: boolean;
  }): SmeltWatchMatchResult<SmeltWatchRecord> {
    let source: Iterable<SmeltWatchRecord> = this.#watches.values();
    if (opts.worldKey && opts.dimension && opts.furnacePos) {
      const locIds = this.#byLocation.get(furnaceLocationKey(opts.worldKey, opts.dimension, opts.furnacePos));
      if (!locIds || locIds.size === 0) return { kind: 'none', watch: null, candidates: [] };
      const narrowed: SmeltWatchRecord[] = [];
      for (const id of locIds) {
        const w = this.#watches.get(id);
        if (w) narrowed.push(w);
      }
      source = narrowed;
    }
    return selectMatchingSmeltWatches({
      watches: source,
      worldKey: opts.worldKey,
      dimension: opts.dimension,
      furnacePos: opts.furnacePos,
      outputItem: opts.outputItem,
      planId: opts.planId,
      planRev: opts.planRev,
      currentEpoch: this.#getEpoch(),
      currentStopGen: this.#stopGeneration(),
      isPlanCurrent: this.#isPlanCurrent,
      activeOnly: opts.activeOnly,
      excludeReconcileRequired: opts.excludeReconcileRequired,
      requirePositiveRemaining: opts.requirePositiveRemaining,
      allowLocationFallbackWhenItemUnknown: opts.allowLocationFallbackWhenItemUnknown,
      allowUnownedFallback: opts.allowUnownedFallback,
      requireExactPlanOwnership: opts.requireExactPlanOwnership,
    });
  }

  matchActiveWatchForCollect(
    invocation: UnknownRecord | null | undefined,
    worldKey?: string,
    planScope?: { planId?: string | null; planRev?: number | null; dimension?: string | null },
  ): SmeltWatchMatchResult<SmeltWatchRecord> {
    const inv = asRecord(invocation);
    const params = asRecord(inv?.params);
    if (!inv || inv.playbook !== 'produce' || params?.collectOnly !== true) {
      return { kind: 'none', watch: null, candidates: [] };
    }
    const furnacePos = resolveSmeltStationPos(params, null);
    const item = stripPrefix(params.item ?? params.output);
    const dimension = asString(planScope?.dimension) ?? asString(params.dimension) ?? null;
    const res = this.#findMatchingWatch({
      worldKey,
      dimension,
      furnacePos,
      outputItem: item || null,
      planId: planScope?.planId ?? null,
      planRev: planScope?.planRev ?? null,
      activeOnly: true,
      excludeReconcileRequired: true,
      requirePositiveRemaining: true,
      allowLocationFallbackWhenItemUnknown: !item,
      allowUnownedFallback: true,
    });
    return {
      kind: res.kind,
      watch: res.watch ? structuredClone(res.watch) : null,
      candidates: res.candidates.map((w) => structuredClone(w)),
    };
  }

  findActiveWatchForCollect(
    invocation: UnknownRecord | null | undefined,
    worldKey?: string,
    planScope?: { planId?: string | null; planRev?: number | null; dimension?: string | null },
  ): SmeltWatchRecord | null {
    const res = this.matchActiveWatchForCollect(invocation, worldKey, planScope);
    return res.kind === 'unique' ? res.watch : null;
  }

  onStop(_reason: string, stopGeneration: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? `stopped_gen_${stopGeneration}`;
      }
    }
    this.#pruneTerminalHistory();
  }

  onDisconnect(_nextEpoch: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? 'disconnected';
      }
    }
  }

  onPlanCancelled(planId: string): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      if (watch.planId !== planId) continue;
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? 'plan_cancelled';
      }
    }
  }

  onPlanRevised(planId: string, newRev: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      if (watch.planId !== planId || watch.planRev === newRev) continue;
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? 'plan_revised';
      }
    }
  }

  close(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}
