import {
  ContractError,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  buildRuntimeSurvivalPolicy,
  classifyReceipt,
  getCapability,
  mergeEffects,
  normalizeError,
} from '../contracts/index.js';
import type { BlueprintManager } from './blueprint-manager.js';
import { finalizeBlueprintSlice, prepareBlueprintSegment } from './mission-blueprint-slicer.js';
import { buildMissionHandle, initMissionState } from './mission-lifecycle.js';
import {
  buildInventorySignature,
  buildSegmentLoopSignature,
  buildStallFingerprint,
  cloneJsonSafe,
  computeWorldRevBucket,
  hasObjectiveCompletionEvidence,
  safeWorldRev,
  ensureFreshObjectiveInventory,
  toClassifiableReceipt,
  type MissionBodyInput,
  type PlaybookReturnObject,
} from './mission-objective-accounting.js';
import {
  DEFAULT_MAX_SEGMENTS,
  buildCompactEscalationReceipt,
  resolveAvoidHeading,
  suggestEscalationDecision,
  type MissionPolicyLike,
  type MissionSegment,
} from './mission-receipt-helpers.js';
import { isAsyncSmeltLoadedReceipt } from './smelt-watch.js';
import {
  buildMissionAggregatedResult,
  buildMissionStoppedResult,
  buildPrimaryMissionSegment,
  clearStallEntry,
  completeMissionStock,
  createSegmentDispatchObserver,
  escalateMissionResult,
  getActiveFailedClusters,
  handleCleanPrimaryCompletion,
  measureHostSegmentProgress,
  mergeMissionSegmentOutput,
  recordStallEntry,
  refreshMissionStock,
} from './mission-stall-ledger.js';
import type {
  ActiveMissionEntry,
  LaunchSegmentOptions,
  MissionCheckpoint,
  MissionDispatchFn,
  MissionHandle,
  MissionInvocation,
  MissionMemoryStoreLike,
  MissionPlanContext,
  MissionPrimaryCheckpoint,
  MissionReceiptCapture,
  MissionRunnerHandle,
  MissionRunnerInput,
  MissionStallRecord,
  MissionStartOptions,
  MissionState,
  MissionSupervisorOptions,
  OverrideLoadedHandler,
  SegmentMergeStats,
  SegmentPhases,
  SegmentResult,
  StallLedgerHost,
} from './mission-types.js';
import { asNumber, asRecord, asString, type SnapshotLike, type UnknownRecord } from './types.js';

export {
  computeWorldRevBucket,
  buildInventorySignature,
  buildStallFingerprint,
  resolveAvoidHeading,
  buildCompactEscalationReceipt,
  suggestEscalationDecision,
};

export type {
  ActiveMissionEntry,
  LaunchSegmentOptions,
  MissionCheckpoint,
  MissionDispatchFn,
  MissionHandle,
  MissionInvocation,
  MissionMemoryStoreLike,
  MissionPlanContext,
  MissionPrimaryCheckpoint,
  MissionReceiptCapture,
  MissionRunnerHandle,
  MissionRunnerInput,
  MissionStallRecord,
  MissionStartOptions,
  MissionState,
  MissionSupervisorOptions,
  OverrideLoadedHandler,
  SegmentMergeStats,
  SegmentPhases,
  SegmentResult,
};

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return Boolean(v) && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function';
}
function isRunnerHandle(v: unknown): v is MissionRunnerHandle {
  const rec = asRecord(v);
  return Boolean(rec && isPromiseLike(rec.done));
}
function isStartRunner(v: unknown): v is { start: (opts: UnknownRecord, dispatchArg?: unknown) => unknown } {
  return Boolean(v) && typeof v === 'object' && typeof (v as { start?: unknown }).start === 'function';
}
function isRunRunner(v: unknown): v is { run: (opts: UnknownRecord, dispatchArg?: unknown) => unknown } {
  return Boolean(v) && typeof v === 'object' && typeof (v as { run?: unknown }).run === 'function';
}

function hasUnknownSegmentEffect(ms: MissionState, segRes: SegmentResult, segDispatchUnknown: boolean): boolean {
  const errDetails = asRecord(segRes.error?.details);
  return Boolean(
    ms.aggEffects === FX.UNKNOWN ||
      segDispatchUnknown ||
      ms.objectiveState?.unresolvedDispatch ||
      classifyReceipt(toClassifiableReceipt(segRes)).isUnknown ||
      classifyReceipt(toClassifiableReceipt(segRes.returned)).isUnknown ||
      !ms.unconfirmedLedger.isEmpty ||
      segRes.error?.code === E.UNCONFIRMED_EFFECT ||
      (segRes.error?.code === 'WRITE_FENCE' &&
        classifyReceipt(toClassifiableReceipt({ ...(errDetails ?? {}), reason: 'write_fence' })).isUnknown),
  );
}

export class MissionSupervisor {
  getRunner: () => MissionRunnerInput;
  getBody: () => MissionBodyInput;
  getPolicy: () => MissionPolicyLike | null | undefined;
  getOverrideDir: () => string | undefined;
  getMemoryStore: () => MissionMemoryStoreLike | null | undefined;
  getBlueprintManager: () => BlueprintManager | null | undefined;
  getWorldKey: () => string;
  onOverrideLoaded: OverrideLoadedHandler | null;
  stallThreshold: number;
  wallMs: number;
  maxWriteCalls: number | undefined;
  maxReadCalls: number | undefined;
  maxSegments: number;
  _activeMission: ActiveMissionEntry | null;
  _localStalls: Map<string, MissionStallRecord>;
  _failedClusters: Map<string, number>;
  _failedClusterEpoch: number | null;
  _stallHost: StallLedgerHost;

  constructor({
    getRunner,
    getBody,
    getPolicy,
    getOverrideDir,
    overrideDir,
    getMemoryStore = null,
    getBlueprintManager = null,
    getWorldKey = null,
    onOverrideLoaded = null,
    stallThreshold = 3,
    wallMs = LIMITS.RUN_SCRIPT_WALL_MS,
    maxWriteCalls,
    maxReadCalls,
    maxSegments = DEFAULT_MAX_SEGMENTS,
  }: MissionSupervisorOptions = {}) {
    this.getRunner = typeof getRunner === 'function' ? getRunner : () => getRunner;
    this.getBody = typeof getBody === 'function' ? getBody : () => getBody;
    this.getPolicy = typeof getPolicy === 'function' ? getPolicy : () => getPolicy ?? {};
    this.getOverrideDir =
      typeof getOverrideDir === 'function'
        ? getOverrideDir
        : () => overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined;
    this.getMemoryStore = typeof getMemoryStore === 'function' ? getMemoryStore : () => getMemoryStore;
    this.getBlueprintManager = typeof getBlueprintManager === 'function' ? getBlueprintManager : () => getBlueprintManager;
    this.getWorldKey = typeof getWorldKey === 'function' ? getWorldKey : () => getWorldKey ?? 'local';
    this.onOverrideLoaded = typeof onOverrideLoaded === 'function' ? onOverrideLoaded : null;
    this.stallThreshold = Number.isSafeInteger(stallThreshold) && stallThreshold >= 2 ? stallThreshold : 3;
    this.wallMs = Math.min(wallMs, LIMITS.RUN_SCRIPT_WALL_MS);
    this.maxWriteCalls = maxWriteCalls;
    this.maxReadCalls = maxReadCalls;
    this.maxSegments = Math.max(2, maxSegments);
    this._activeMission = null;
    this._localStalls = new Map();
    this._failedClusters = new Map();
    this._failedClusterEpoch = null;
    this._stallHost = {
      getBody: () => this.getBody(),
      getMemoryStore: () => this.getMemoryStore(),
      getWorldKey: () => this.getWorldKey(),
      stallThreshold: this.stallThreshold,
      localStalls: this._localStalls,
      failedClusters: this._failedClusters,
      getFailedClusterEpoch: () => this._failedClusterEpoch,
      setFailedClusterEpoch: (epoch) => {
        this._failedClusterEpoch = epoch;
      },
    };
  }

  _resolvedWriteLimit(): number {
    return this.maxWriteCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS;
  }

  _resolvedReadLimit(): number {
    return this.maxReadCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS;
  }

  _safeSnapshot(): SnapshotLike | null {
    try {
      return this.getBody?.()?.snapshot?.() ?? null;
    } catch {
      /* ignore: body may be mid-disconnect when sampling mission snapshot */
      return null;
    }
  }

  _launchSegment({
    segment,
    checkpoint,
    primaryCheckpoint,
    overrideDir,
    dispatch,
    policy,
    snapshot,
    wallMs,
    missionGate,
    onDispatchOutcome,
    getTactical,
    captureReceipt,
  }: LaunchSegmentOptions): MissionRunnerHandle {
    const runner = this.getRunner();
    const remWrite = Math.max(0, checkpoint.budget.writeCalls - checkpoint.budget.usedWriteCalls);
    const remRead = Math.max(0, checkpoint.budget.readCalls - checkpoint.budget.usedReadCalls);
    const segmentWallMs = Math.max(1, Math.min(this.wallMs, wallMs ?? checkpoint.budget.wallMs));
    const cpRef = primaryCheckpoint ?? checkpoint;
    const cpBookState = primaryCheckpoint ? primaryCheckpoint.bookState : undefined;
    const profileHints = {
      home: cloneJsonSafe(policy?.home ?? null),
      ...(!policy?.home && policy?.baseAnchor && { baseAnchor: cloneJsonSafe(policy.baseAnchor) }),
      defensiveEditAllowance: policy?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
    };
    const snapRec = asRecord(snapshot);
    const snapPos = asRecord(snapRec?.pos);

    const runtimeCtx = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      mission: {
        playbook: cpRef.objective.playbook,
        params: cloneJsonSafe(cpRef.objective.params ?? {}),
        attempts: checkpoint.attempts + 1,
        isRecovery: false,
      },
      checkpoint: {
        objective: cloneJsonSafe(cpRef.objective),
        book: segment.playbook,
        confirmed: cloneJsonSafe(cpRef.confirmed),
        ...(checkpoint.uncertain.length ? { uncertain: cloneJsonSafe(checkpoint.uncertain) } : {}),
        ...(cpRef.remaining !== undefined ? { remaining: cloneJsonSafe(cpRef.remaining) } : {}),
        ...(cpBookState ? { bookState: cloneJsonSafe(cpBookState) } : {}),
        attempts: checkpoint.attempts,
        budget: { ...checkpoint.budget },
      },
      policy: {
        ...buildRuntimeSurvivalPolicy(),
        ...profileHints,
        allowAutoDrop: policy?.allowAutoDrop !== false,
        keepItems: Array.isArray(policy?.keepItems) ? [...policy.keepItems] : [],
        cheatShortcuts: Boolean(policy?.cheatShortcuts),
        ...(policy?.worldProfile ? { worldProfile: policy.worldProfile } : {}),
        ...(policy?.dimension ? { dimension: policy.dimension } : {}),
        allowDiamondCraft: Boolean(policy?.allowDiamondCraft),
        ...(Number.isFinite(policy?.regenMinFood) ? { regenMinFood: policy.regenMinFood } : {}),
        ...(segment.playbook === 'gather'
          ? { failedClusters: getActiveFailedClusters(this._stallHost, snapRec?.dimension ?? policy?.dimension) }
          : {}),
      },
      ...(snapRec
        ? {
            snapshot: {
              ...profileHints,
              ...(snapRec.lastDeathHint ? { lastDeathHint: cloneJsonSafe(snapRec.lastDeathHint) } : {}),
              dimension: snapRec.dimension ?? null,
              health: snapRec.health ?? null,
              food: snapRec.food ?? null,
              emptySlots: snapRec.emptySlots ?? null,
              pos: snapPos ? { ...snapPos } : null,
            },
          }
        : {}),
    };

    const segDispatch = (cap: string, args: UnknownRecord, ctx: UnknownRecord = {}): unknown => {
      if (missionGate?.isStopping?.()) throw new ContractError(E.INTERRUPTED, 'Mission stopped.');
      if (missionGate?.isSoftYielded?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission yielded to owner query.', {
          details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'yielded_to_owner', effects: FX.CONFIRMED },
        });
      }
      if (missionGate?.isTimedOut?.() || (missionGate?.deadlineMono !== undefined && performance.now() >= missionGate.deadlineMono)) {
        missionGate?.markTimedOut?.();
        throw new ContractError(E.TIMEOUT, `Mission wall-clock limit (${checkpoint.budget.wallMs}ms) reached.`);
      }
      const kind = getCapability(cap)?.kind;
      if (kind === 'write') {
        if (checkpoint.budget.usedWriteCalls >= checkpoint.budget.writeCalls) {
          throw new ContractError(E.LIMIT_EXCEEDED, `${checkpoint.budget.writeCalls}-write mission budget exhausted.`);
        }
        checkpoint.budget.usedWriteCalls++;
      } else {
        if (checkpoint.budget.usedReadCalls >= checkpoint.budget.readCalls) {
          throw new ContractError(E.LIMIT_EXCEEDED, `${checkpoint.budget.readCalls}-read mission budget exhausted.`);
        }
        checkpoint.budget.usedReadCalls++;
      }
      if (captureReceipt) ctx.captureReceipt = captureReceipt;
      const res = dispatch(cap, args, ctx);
      if (typeof onDispatchOutcome === 'function') {
        if (isPromiseLike(res)) {
          return res.then((resolved: unknown) => {
            onDispatchOutcome(cap, resolved);
            return resolved;
          });
        }
        onDispatchOutcome(cap, res);
      }
      return res;
    };

    const runOpts: UnknownRecord = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      ...(segment.version !== undefined && { version: segment.version }),
      ...(overrideDir !== undefined && { overrideDir }),
      ...(this.onOverrideLoaded && { onOverrideLoaded: this.onOverrideLoaded }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
      getTactical,
      dispatch: segDispatch,
    };
    const dispatchArg = Object.assign((cap: string, args: UnknownRecord, ctx?: UnknownRecord) => segDispatch(cap, args, ctx), {
      dispatch: segDispatch,
      ...(overrideDir !== undefined && { overrideDir }),
      ...(this.onOverrideLoaded && { onOverrideLoaded: this.onOverrideLoaded }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
    });
    const normalizeHandle = (raw: unknown): MissionRunnerHandle => {
      if (isRunnerHandle(raw)) return raw;
      const rec = asRecord(raw);
      return { pid: typeof rec?.pid === 'number' ? rec.pid : null, done: Promise.resolve(raw) as Promise<SegmentResult>, stop: () => Promise.resolve(raw) };
    };
    if (isStartRunner(runner)) return normalizeHandle(runner.start(runOpts, dispatchArg));
    if (isRunRunner(runner)) return normalizeHandle(runner.run(runOpts, dispatchArg));
    throw new ContractError(E.API_UNKNOWN, 'Playbook execution requires ScriptRunner.start/run (M3-B).');
  }

  _checkMissionBoundaryGates(
    ms: MissionState,
    check: (() => void) | null = ms.checkAdmission,
  ): { halt: true; result: SegmentResult } | { halt: false; result?: undefined } {
    if (ms.stopping || ms.softYielded) return { halt: true, result: buildMissionStoppedResult(ms) };
    try {
      check?.();
    } catch (err) {
      const norm = normalizeError(err);
      if (ms.aggEffects === FX.UNKNOWN || !ms.unconfirmedLedger.isEmpty) {
        return { halt: true, result: escalateMissionResult(ms, { reason: norm.code ?? 'admission_aborted', state: J.ERROR, error: norm }) };
      }
      return { halt: true, result: buildMissionAggregatedResult(ms, { state: J.ERROR, error: norm, returned: null }) };
    }
    if (ms.timedOut || performance.now() >= ms.missionDeadlineMono) {
      ms.timedOut = true;
      const err = normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.'));
      if (ms.aggEffects === FX.UNKNOWN || !ms.unconfirmedLedger.isEmpty) {
        return { halt: true, result: escalateMissionResult(ms, { reason: E.TIMEOUT, state: J.ERROR, error: err }) };
      }
      return { halt: true, result: buildMissionAggregatedResult(ms, { state: J.ERROR, error: err, returned: null }) };
    }
    return { halt: false };
  }

  async _runMissionSegment(
    ms: MissionState,
    segment: MissionSegment,
    { onDispatchOutcome }: { onDispatchOutcome?: (cap: string, res: unknown) => void } = {},
  ): Promise<SegmentResult> {
    const remainingWallMs = ms.missionDeadlineMono - performance.now();
    if (ms.stopping || ms.softYielded) {
      return { state: J.STOPPED, effects: FX.CONFIRMED, api_calls: 0, stdout: '', stderr: '', returned: null, truncated: {} };
    }
    if (ms.timedOut || remainingWallMs <= 0) {
      ms.timedOut = true;
      return {
        state: J.ERROR,
        error: normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.')),
        effects: FX.CONFIRMED,
        api_calls: 0,
        stdout: '',
        stderr: '',
        returned: null,
        truncated: {},
      };
    }
    ms.checkpoint.book = segment.playbook;
    ms.checkpoint.attempts += 1;
    let handle: MissionRunnerHandle;
    try {
      handle = this._launchSegment({
        segment,
        checkpoint: ms.checkpoint,
        primaryCheckpoint: ms.primaryCheckpoint,
        overrideDir: ms.overrideDir,
        dispatch: ms.dispatch,
        policy: this.getPolicy?.() ?? {},
        snapshot: this._safeSnapshot(),
        wallMs: remainingWallMs,
        onDispatchOutcome,
        getTactical: ms.getTactical,
        captureReceipt: ms.captureReceipt,
        missionGate: {
          isStopping: () => ms.stopping,
          isSoftYielded: () => ms.softYielded,
          isTimedOut: () => ms.timedOut,
          markTimedOut: () => {
            ms.timedOut = true;
          },
          deadlineMono: ms.missionDeadlineMono,
        },
      });
    } catch (err) {
      return { state: J.ERROR, error: normalizeError(err), effects: FX.CONFIRMED, api_calls: 0, stdout: '', stderr: '', returned: null, truncated: {} };
    }
    ms.currentHandle = handle;
    const onStop = () => {
      handle.stop?.();
    };
    const onSoftYield = (opts: UnknownRecord) => (typeof handle.softYield === 'function' ? handle.softYield(opts) : handle.stop?.());
    ms.stopListeners.add(onStop);
    ms.softYieldListeners.add(onSoftYield);
    if (ms.stopping || ms.timedOut) onStop();
    else if (ms.softYielded) onSoftYield({ reason: 'owner_query_yield' });
    let segRes: SegmentResult;
    try {
      segRes = await Promise.resolve(handle.done).catch((err: unknown): SegmentResult => {
        const errPhases = asRecord(asRecord(err)?.phases) as SegmentPhases | null;
        return { state: ms.stopping || ms.softYielded ? J.STOPPED : J.ERROR, error: normalizeError(err), effects: FX.UNKNOWN, ...(errPhases ? { phases: errPhases } : {}) };
      });
    } finally {
      ms.stopListeners.delete(onStop);
      ms.softYieldListeners.delete(onSoftYield);
      if (ms.currentHandle === handle) ms.currentHandle = null;
    }
    ms.onRunnerPhases?.(segRes.phases);
    return segRes;
  }

  _evaluateSegmentOutcome(
    ms: MissionState,
    segment: MissionSegment,
    segRes: SegmentResult,
    {
      scopeError,
      segStats,
      segHostVerified,
      segDispatchUnknown,
      postSnap,
      postWorldRev,
      stockComplete,
    }: {
      scopeError: unknown;
      segStats: SegmentMergeStats;
      segHostVerified: boolean;
      segDispatchUnknown: boolean;
      postSnap: SnapshotLike | null;
      postWorldRev: number;
      stockComplete: () => boolean;
    },
  ): { done: true; result: SegmentResult } | { done: false; result?: undefined } {
    if (ms.stopping || ms.softYielded) return { done: true, result: buildMissionStoppedResult(ms, segRes) };
    if (segRes.error?.code === E.TIMEOUT && performance.now() >= ms.missionDeadlineMono) ms.timedOut = true;
    const gateAfter = this._checkMissionBoundaryGates(ms, () => {
      if (scopeError) throw scopeError;
    });
    if (gateAfter.halt) return { done: true, result: gateAfter.result };
    if (segRes.state === J.STOPPED) return { done: true, result: buildMissionStoppedResult(ms, segRes) };

    if (hasUnknownSegmentEffect(ms, segRes, segDispatchUnknown)) {
      ms.aggEffects = FX.UNKNOWN;
      const retUnknown = asRecord(segRes.returned);
      if (retUnknown) ms.lastSegRetObj = retUnknown as PlaybookReturnObject;
      const reason = segRes.error?.code ?? asString(retUnknown?.reason) ?? 'unknown_effects';
      return {
        done: true,
        result: escalateMissionResult(ms, {
          reason,
          state: segRes.state === J.ERROR ? J.ERROR : J.OK,
          error: segRes.state === J.ERROR ? (segRes.error ?? null) : null,
          ...(retUnknown?.reason === reason && retUnknown?.decision !== undefined ? { decision: retUnknown.decision } : {}),
        }),
      };
    }

    const ret = segRes.returned;
    const retObj = asRecord(ret) as PlaybookReturnObject | null;
    if (retObj) ms.lastSegRetObj = retObj;
    const retStatus = typeof retObj?.status === 'string' ? retObj.status : null;
    const reason = retObj?.reason ?? asRecord(segRes.error?.details)?.reason;
    const isResumableReflexPause = classifyReceipt(
      toClassifiableReceipt({ ...(retObj ?? {}), effects: mergeEffects(segRes.effects, asString(retObj?.effects)), reason }),
    ).isReflexPause;

    const needsContinuationOrEscalate =
      segRes.state === J.ERROR ||
      isResumableReflexPause ||
      retStatus === 'escalate' ||
      retStatus === 'checkpoint' ||
      retStatus === 'blocked' ||
      retStatus === 'failed' ||
      retStatus === 'partial' ||
      retStatus === 'need_sustain' ||
      retStatus === 'make_room' ||
      retStatus === 'need_room' ||
      retStatus === 'need_tool';

    const isCleanPrimary = segRes.state === J.OK && !segRes.error && !needsContinuationOrEscalate && retObj?.continue !== true;
    if (isAsyncSmeltLoadedReceipt(retObj, segRes, ms.invocation.playbook, ms.invocation.params)) {
      ms.onVerified?.();
      return {
        done: true,
        result: buildMissionAggregatedResult(ms, {
          state: J.OK,
          clearSolvedBlocker: true,
          returned: { ...retObj, phase: 'smelt_loaded', objective_complete: false },
        }),
      };
    }
    if (stockComplete() && (isResumableReflexPause || (segRes.state === J.OK && !segRes.error))) {
      return { done: true, result: completeMissionStock(ms, retObj ?? undefined) };
    }
    const hasObjectiveEvidence =
      !ms.stockGoal &&
      (!ms.invocation.playbook ||
        hasObjectiveCompletionEvidence({
          retObj,
          segRes,
          checkpoint: ms.checkpoint,
          objectivePlaybook: ms.invocation.playbook,
          objectiveParams: ms.invocation.params,
        }));
    if (isCleanPrimary && ((segRes.effects === FX.CONFIRMED && (!ms.invocation.playbook || hasObjectiveEvidence)) || (segRes.effects === FX.PARTIAL && retStatus === 'ok' && hasObjectiveEvidence))) {
      return { done: true, result: handleCleanPrimaryCompletion(ms, segRes, ret, retObj, segDispatchUnknown) };
    }
    if (isCleanPrimary && segRes.effects === FX.CONFIRMED && !hasObjectiveEvidence) {
      return { done: true, result: escalateMissionResult(ms, { reason: asString(retObj?.reason) ?? 'incomplete_objective', decision: retObj?.decision }) };
    }
    const retReasonEarly = asString(retObj?.reason);
    if (retReasonEarly === 'enroute_detour_yield' && !segDispatchUnknown && segRes.effects !== FX.UNKNOWN) {
      return { done: true, result: buildMissionAggregatedResult(ms, { state: J.OK, returned: ret }) };
    }
    if (ms.enrouteDetour && (isResumableReflexPause || retStatus === 'checkpoint' || retStatus === 'partial') && !segDispatchUnknown && segRes.effects !== FX.UNKNOWN) {
      return { done: true, result: buildMissionAggregatedResult(ms, { state: J.OK, returned: ret }) };
    }
    if (isResumableReflexPause) {
      ms.nextSegment = buildPrimaryMissionSegment(ms);
      return { done: false };
    }

    const snap = postSnap ?? this._safeSnapshot();
    const curSegSig = buildSegmentLoopSignature({
      playbook: segment.playbook,
      params: segment.params,
      snapshot: snap,
      worldRev: postWorldRev,
      retObj,
      bookState: ms.primaryCheckpoint.bookState,
    });
    const madeProgress = Boolean(segHostVerified || segStats.segConfirmedGain > 0 || segStats.segRemainingDropped);
    if (madeProgress) {
      clearStallEntry(this._stallHost, { playbook: segment.playbook, params: segment.params, snapshot: snap, worldRev: postWorldRev });
    }
    const retReason = asString(retObj?.reason);
    const stallReason = retReason ?? segRes.error?.code ?? 'blocked';
    const stallEntry = !madeProgress
      ? recordStallEntry(this._stallHost, { playbook: segment.playbook, params: segment.params, snapshot: snap, worldRev: postWorldRev, reason: stallReason })
      : null;
    if (stallEntry?.stalled) {
      const stallCount = asNumber(stallEntry.count) ?? 0;
      return {
        done: true,
        result: escalateMissionResult(ms, {
          reason: 'stall_deferred',
          decision: `Target stalled ${stallCount}x (${stallReason}) with unchanged inventory/world; defer and switch strategy.`,
          stall: {
            fingerprint: stallEntry.fingerprint,
            targetKey: stallEntry.targetKey,
            count: stallCount,
            underlyingReason: stallReason,
            deferred: true,
            deferredUntil: stallEntry.deferredUntil,
          },
        }),
      };
    }

    const isRepeatedZeroProgressLoop = Boolean(!madeProgress && ms.prevZeroProgressPrimarySig !== null && curSegSig === ms.prevZeroProgressPrimarySig);
    const isContinuation =
      segRes.effects === FX.PARTIAL
        ? segHostVerified || Boolean(ms.stockGoal && segStats.segConfirmedGain > 0)
        : retStatus === 'checkpoint' || retObj?.continue === true;
    const hasHardBlocker = Boolean(segStats.unbackedZeroRemaining || segRes.state !== J.OK || Boolean(segRes.error) || retStatus === 'escalate');
    if (isContinuation && !hasHardBlocker) {
      if (isRepeatedZeroProgressLoop) return { done: true, result: escalateMissionResult(ms, { reason: 'zero_progress_loop', decision: retObj?.decision }) };
      ms.prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;
      ms.nextSegment = buildPrimaryMissionSegment(ms);
      return { done: false };
    }
    ms.prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;

    return {
      done: true,
      result: escalateMissionResult(ms, {
        reason:
          segRes.error?.code ??
          (segRes.effects === FX.PARTIAL && (!retReason || retReason === 'budget_slice') ? 'partial_unresolved' : retReason) ??
          (retStatus === 'escalate' ? 'playbook_escalated' : segRes.state === J.ERROR ? 'segment_error' : 'unrecoverable_blocker'),
        state: segRes.state === J.ERROR ? J.ERROR : J.OK,
        error: segRes.state === J.ERROR ? (segRes.error ?? null) : null,
        decision: retObj?.decision,
      }),
    };
  }

  _initMissionState(rawInvocation: MissionInvocation | UnknownRecord, rawOpts: MissionStartOptions | UnknownRecord) {
    return initMissionState(
      {
        wallMs: this.wallMs,
        getBody: () => this.getBody(),
        getOverrideDir: () => this.getOverrideDir(),
        resolvedWriteLimit: () => this._resolvedWriteLimit(),
        resolvedReadLimit: () => this._resolvedReadLimit(),
        setActiveMission: (entry) => {
          this._activeMission = entry;
        },
      },
      rawInvocation,
      rawOpts,
    );
  }

  async _runMissionLoop(
    ms: MissionState,
    activeEntry: ActiveMissionEntry,
    missionTimer: ReturnType<typeof setTimeout>,
    timeoutResolvers: PromiseWithResolvers<void>,
  ): Promise<SegmentResult> {
    const stockComplete = () => Boolean(ms.stockGoal && ms.primaryCheckpoint.remaining === 0);
    const waitWhilePaused = async () => {
      for (let pause: Promise<unknown> | null | undefined; !ms.stopping && !ms.softYielded && !ms.timedOut && (pause = ms.waitForResume?.()); ) {
        await Promise.race([pause, ms.timeoutPromise]);
      }
    };
    const bpDeps = {
      getBlueprintManager: () => this.getBlueprintManager(),
      getWorldKey: () => this.getWorldKey(),
      getBody: () => this.getBody(),
      maxSegments: this.maxSegments,
    };
    try {
      if (ms.stockGoal && ms.objectiveState) {
        await ensureFreshObjectiveInventory(this.getBody(), ms.invocation.playbook, ms.invocation.params).catch(() => {});
      }
      const admissionGate = this._checkMissionBoundaryGates(ms, () => {
        ms.checkAdmission?.();
        refreshMissionStock(ms, this.getBody());
      });
      if (admissionGate.halt) return admissionGate.result;
      if (stockComplete()) return completeMissionStock(ms, { reason: 'already_satisfied' });

      ms.nextSegment = buildPrimaryMissionSegment(ms);
      while (ms.checkpoint.attempts < this.maxSegments) {
        if (ms.checkpoint.attempts > 0) {
          const handoff = this.getRunner()?.waitForHandoff?.();
          if (handoff) await Promise.race([Promise.resolve(handoff).catch(() => {}), new Promise<void>((r) => setTimeout(r, 120))]);
        }
        await waitWhilePaused();
        const gateBefore = this._checkMissionBoundaryGates(ms, () => {
          ms.checkAdmission?.();
          if (ms.checkpoint.attempts > 0 && ms.nextSegment && ms.stockGoal) {
            refreshMissionStock(ms, this.getBody());
            ms.nextSegment = buildPrimaryMissionSegment(ms);
          }
        });
        if (gateBefore.halt) return gateBefore.result;
        if (stockComplete()) return completeMissionStock(ms);

        const segment = ms.nextSegment ?? buildPrimaryMissionSegment(ms);
        const preSnap = this._safeSnapshot();
        ms.activeBlueprintSlice = null;
        const bpPrep = await prepareBlueprintSegment(bpDeps, ms, segment, preSnap);
        if (bpPrep.done) return bpPrep.result;
        const activeSegment = bpPrep.segment;

        const observer = createSegmentDispatchObserver(ms, preSnap);
        const segRes = await this._runMissionSegment(ms, activeSegment, { onDispatchOutcome: observer.onDispatchOutcome });
        await waitWhilePaused();

        const postSnap = this._safeSnapshot();
        const postWorldRev = safeWorldRev(this.getBody?.(), postSnap);
        const segHostVerified = measureHostSegmentProgress(ms, preSnap, postSnap, segRes, observer.state);
        let scopeError: unknown;
        if (!ms.stopping && !ms.softYielded) {
          try {
            ms.checkAdmission?.();
            if (ms.stockGoal && !observer.state.unknown && !ms.objectiveState?.unresolvedDispatch && !classifyReceipt(toClassifiableReceipt(segRes)).isUnknown) {
              refreshMissionStock(ms, this.getBody());
            }
          } catch (err) {
            scopeError = err;
          }
        }
        const segStats = mergeMissionSegmentOutput(this._stallHost, ms, activeSegment, segRes, { hostVerifiedProgress: segHostVerified, postSnap });

        const errDetailsPre = asRecord(segRes.error?.details);
        const retObjPre = asRecord(segRes.returned);
        const isReflexPausePre = classifyReceipt(
          toClassifiableReceipt({ ...(retObjPre ?? {}), effects: mergeEffects(segRes.effects, asString(retObjPre?.effects)), reason: retObjPre?.reason ?? errDetailsPre?.reason }),
        ).isReflexPause;
        const haltedOrFence = Boolean(
          ms.stopping || ms.softYielded || ms.timedOut || scopeError || segRes.state === J.STOPPED || hasUnknownSegmentEffect(ms, segRes, observer.state.unknown) || isReflexPausePre || performance.now() >= ms.missionDeadlineMono,
        );

        const bpFinal = await finalizeBlueprintSlice(bpDeps, ms, segRes, { postSnap, segHostVerified, haltedOrFence });
        if (bpFinal.action === 'continue') continue;
        if (bpFinal.action === 'return') return bpFinal.result;

        const outcome = this._evaluateSegmentOutcome(ms, activeSegment, segRes, {
          scopeError,
          segStats,
          segHostVerified,
          segDispatchUnknown: observer.state.unknown,
          postSnap,
          postWorldRev,
          stockComplete,
        });
        if (outcome.done) return outcome.result;
      }
      return escalateMissionResult(ms, { reason: 'max_segments_reached' });
    } finally {
      clearTimeout(missionTimer);
      timeoutResolvers.resolve();
      if (this._activeMission === activeEntry) this._activeMission = null;
    }
  }

  _buildMissionHandle(ms: MissionState, done: Promise<SegmentResult>, missionTimer: ReturnType<typeof setTimeout>, wakePauseWaiters: () => void): MissionHandle {
    return buildMissionHandle(ms, done, missionTimer, wakePauseWaiters);
  }

  start(invocation: MissionInvocation | UnknownRecord, opts: MissionStartOptions | UnknownRecord = {}): MissionHandle {
    const { ms, activeEntry, missionTimer, timeoutResolvers } = this._initMissionState(invocation, opts);
    const done = this._runMissionLoop(ms, activeEntry, missionTimer, timeoutResolvers);
    return this._buildMissionHandle(ms, done, missionTimer, () => timeoutResolvers.resolve());
  }
}
