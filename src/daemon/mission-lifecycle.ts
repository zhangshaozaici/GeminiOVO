import {
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  LIMITS,
} from '../contracts/index.js';
import { DiagnosticLedger, UnconfirmedEvidenceCollector } from '../runner/index.js';
import {
  captureTransfer,
  cloneJsonSafe,
  planStockGoal,
  sumConfirmedNumbers,
  type MissionBodyInput,
  type MissionObjectiveState,
} from './mission-objective-accounting.js';
import type {
  ActiveMissionEntry,
  MissionCheckpoint,
  MissionDispatchFn,
  MissionHandle,
  MissionInvocation,
  MissionPlanContext,
  MissionPrimaryCheckpoint,
  MissionReceiptCapture,
  MissionStartOptions,
  MissionState,
  SegmentPhases,
  SegmentResult,
} from './mission-types.js';
import {
  asNumber,
  asRecord,
  asString,
  type PlanBudget,
  type TacticalFrameLike,
  type UnknownRecord,
} from './types.js';

function normalizeMissionInvocation(raw: MissionInvocation | UnknownRecord): MissionInvocation {
  const params = asRecord(raw.params) ?? undefined;
  const version = asNumber(raw.version);
  const overrideDir = asString(raw.overrideDir);
  return {
    ...raw,
    playbook: asString(raw.playbook) ?? '',
    ...(params !== undefined ? { params } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(overrideDir !== undefined ? { overrideDir } : {}),
  };
}

function isPlanBudget(v: unknown): v is PlanBudget {
  const rec = asRecord(v);
  return Boolean(
    rec &&
      typeof rec.wallMs === 'number' &&
      typeof rec.writeCalls === 'number' &&
      typeof rec.readCalls === 'number' &&
      typeof rec.usedWriteCalls === 'number' &&
      typeof rec.usedReadCalls === 'number',
  );
}

function normalizeMissionStartOptions(raw: MissionStartOptions | UnknownRecord): MissionStartOptions {
  const rec = asRecord(raw);
  if (!rec) return {};
  const planRec = asRecord(rec.plan);
  const plan: MissionPlanContext | null = planRec
    ? {
        ...(isPlanBudget(planRec.budget) ? { budget: planRec.budget } : {}),
        deadlineMono: typeof planRec.deadlineMono === 'number' ? planRec.deadlineMono : null,
      }
    : null;
  const objectiveStateRec = asRecord(rec.objectiveState);
  return {
    dispatch: typeof rec.dispatch === 'function' ? (rec.dispatch as MissionDispatchFn) : undefined,
    checkAdmission: typeof rec.checkAdmission === 'function' ? (rec.checkAdmission as () => void) : null,
    waitForResume:
      typeof rec.waitForResume === 'function'
        ? (rec.waitForResume as () => Promise<unknown> | null | undefined)
        : null,
    plan,
    objectiveState: objectiveStateRec ? (objectiveStateRec as MissionObjectiveState) : null,
    getTactical:
      typeof rec.getTactical === 'function'
        ? (rec.getTactical as () => TacticalFrameLike | UnknownRecord | null | undefined)
        : null,
    onRunnerPhases:
      typeof rec.onRunnerPhases === 'function'
        ? (rec.onRunnerPhases as (phases: SegmentPhases | undefined) => void)
        : null,
    onVerified: typeof rec.onVerified === 'function' ? (rec.onVerified as () => void) : null,
  };
}

export function initMissionState(
  deps: {
    wallMs: number;
    getBody: () => MissionBodyInput;
    getOverrideDir: () => string | undefined;
    resolvedWriteLimit: () => number;
    resolvedReadLimit: () => number;
    setActiveMission: (entry: ActiveMissionEntry) => void;
  },
  rawInvocation: MissionInvocation | UnknownRecord,
  rawOpts: MissionStartOptions | UnknownRecord,
): {
  ms: MissionState;
  activeEntry: ActiveMissionEntry;
  missionTimer: ReturnType<typeof setTimeout>;
  timeoutResolvers: PromiseWithResolvers<void>;
} {
  const invocation = normalizeMissionInvocation(rawInvocation);
  const {
    dispatch,
    checkAdmission = null,
    waitForResume = null,
    plan = null,
    objectiveState = null,
    getTactical = null,
    onRunnerPhases = null,
    onVerified = null,
  } = normalizeMissionStartOptions(rawOpts);
  const startMono = performance.now();
  const missionDeadlineMono = Math.min(startMono + deps.wallMs, plan?.deadlineMono ?? Infinity);
  const overrideDir = invocation.overrideDir ?? deps.getOverrideDir?.();
  const stockGoal = objectiveState ? planStockGoal(invocation.playbook, invocation.params ?? {}) : null;
  const captureReceipt: MissionReceiptCapture | null =
    stockGoal?.transferMode && !stockGoal.absolute && objectiveState
      ? (cap: string, args: UnknownRecord) => captureTransfer(deps.getBody(), objectiveState, stockGoal, invocation.params, cap, args)
      : null;

  const primaryCheckpoint: MissionPrimaryCheckpoint = {
    objective: {
      playbook: invocation.playbook,
      params: cloneJsonSafe(invocation.params ?? {}),
      ...(invocation.version !== undefined && { version: invocation.version }),
    },
    confirmed: Object.create(null),
    remaining:
      invocation.params?.net_gain ??
      invocation.params?.count ??
      (invocation.params?.quotas ? sumConfirmedNumbers(invocation.params.quotas) : undefined),
    bookState: undefined,
    spentEdits: objectiveState?.spentEdits ?? { broken: 0, placed: 0 },
  };
  const checkpoint: MissionCheckpoint = {
    objective: primaryCheckpoint.objective,
    book: invocation.playbook,
    confirmed: primaryCheckpoint.confirmed,
    uncertain: [],
    get remaining(): unknown {
      return primaryCheckpoint.remaining;
    },
    set remaining(v: unknown) {
      primaryCheckpoint.remaining = v;
    },
    attempts: 0,
    budget: plan?.budget ?? {
      writeCalls: deps.resolvedWriteLimit(),
      readCalls: deps.resolvedReadLimit(),
      wallMs: deps.wallMs,
      usedWriteCalls: 0,
      usedReadCalls: 0,
    },
  };
  const timeoutResolvers = Promise.withResolvers<void>();
  const resolvedDispatch: MissionDispatchFn =
    dispatch ??
    (() => {
      throw new ContractError(E.API_UNKNOWN, 'Mission dispatch is required.');
    });
  const ms: MissionState = {
    invocation,
    dispatch: resolvedDispatch,
    checkAdmission,
    waitForResume,
    objectiveState,
    getTactical,
    onRunnerPhases,
    onVerified,
    startMono,
    missionDeadlineMono,
    overrideDir,
    stockGoal,
    captureReceipt,
    primaryCheckpoint,
    checkpoint,
    stopping: false,
    softYielded: false,
    timedOut: false,
    currentHandle: null,
    stopListeners: new Set<() => void>(),
    softYieldListeners: new Set<(opts: UnknownRecord) => void>(),
    aggApiCalls: 0,
    aggEffects: FX.CONFIRMED,
    aggStdout: '',
    aggStdoutOmitted: 0,
    aggStdoutLines: 0,
    aggLedger: new DiagnosticLedger(LIMITS.STDERR_MAX_CHARS),
    hasAggregateDiagnostics: false,
    aggDiagnosticReasons: Object.create(null) as Record<string, number>,
    aggStderrCharsTruncated: 0,
    aggStderrRecordsTruncated: 0,
    aggReturnedCharsTruncated: 0,
    aggCompactEligible: true,
    aggFirstBlocker: null,
    lastSegProgress: null,
    aggUnconfirmed: [],
    unconfirmedSeen: new Set<string>(),
    unconfirmedLedger: new UnconfirmedEvidenceCollector(),
    aggPhases: { action_gaps_ms: [] },
    firstForkRecorded: false,
    primarySegments: 0,
    lastProgressScore: 0,
    lastRemaining: primaryCheckpoint.remaining,
    prevZeroProgressPrimarySig: null,
    lastSegRetObj: null,
    nextSegment: null,
    activeBlueprintSlice: null,
    enrouteDetour: asRecord(rawOpts)?.enrouteDetour === true,
    timeoutPromise: timeoutResolvers.promise,
  };
  const activeEntry: ActiveMissionEntry = { invocation, checkpoint, primaryCheckpoint };
  deps.setActiveMission(activeEntry);
  const missionTimer = setTimeout(() => {
    if (ms.stopping || ms.timedOut) return;
    ms.timedOut = true;
    timeoutResolvers.resolve();
    try {
      Promise.resolve(ms.currentHandle?.stop?.()).catch(() => {});
    } catch {
      /* ignore: handle.stop() failed during wall-clock timeout teardown */
    }
  }, Math.max(0, missionDeadlineMono - startMono));
  missionTimer.unref?.();
  return { ms, activeEntry, missionTimer, timeoutResolvers };
}

export function buildMissionHandle(
  ms: MissionState,
  done: Promise<SegmentResult>,
  missionTimer: ReturnType<typeof setTimeout>,
  wakePauseWaiters: () => void,
): MissionHandle {
  return {
    get pid() {
      return ms.currentHandle?.pid ?? null;
    },
    done,
    softYield: (opts: UnknownRecord = {}) => {
      if (!ms.stopping && !ms.softYielded) {
        ms.softYielded = true;
        clearTimeout(missionTimer);
        wakePauseWaiters();
        for (const listener of [...ms.softYieldListeners]) listener(opts);
      }
      return done;
    },
    stop: () => {
      if (!ms.stopping) {
        ms.stopping = true;
        clearTimeout(missionTimer);
        wakePauseWaiters();
        for (const listener of [...ms.stopListeners]) listener();
        ms.currentHandle?.stop?.();
      }
      return done;
    },
  };
}
