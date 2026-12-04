import {
  ContractError,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  PLAYBOOK_CATALOG,
  buildRuntimeSurvivalPolicy,
  classifyReceipt,
  getCapability,
  isValidPoint,
  mergeEffects,
  normalizeError,
  toCellKey,
} from '../contracts/index.js';
import { DiagnosticLedger, classifyDiagnosticRow, readDiagnosticRows } from '../runner/index.js';
// @ts-expect-error zero-import sandbox playbook JS module
import { journeyEditDefaults } from '../runner/playbooks/travel.js';
import {
  BENIGN_COMPLETION_REASONS,
  GENERIC_ITEM_CONFIRMED_KEYS,
  ITEM_OBJECTIVE_PLAYBOOKS,
  buildInventorySignature,
  buildSegmentLoopSignature,
  buildStallFingerprint,
  captureTransfer,
  clipStr,
  cloneJsonSafe,
  computeWorldRevBucket,
  extractObjectiveConfirmed,
  filterObjectiveConfirmed,
  hasObjectiveCompletionEvidence,
  isObjectiveItemMatch,
  isZeroRemaining,
  mergeConfirmedCounts,
  mergeObjectiveCheckpointConfirmed,
  objectiveInventory,
  planStockGoal,
  refreshPlanStock,
  resolveObjectiveRequirements,
  safeWorldRev,
  sumConfirmedNumbers,
} from './mission-objective-accounting.js';
import {
  DEFAULT_FOOD_MIN_HEALTH,
  DEFAULT_FOOD_MIN_LEVEL,
  DEFAULT_MAX_SEGMENTS,
  PHYSICAL_PLAYBOOKS,
  UNRECOVERABLE_REASONS,
  appendBoundedStdout,
  appendSegmentDiagnostics,
  buildCompactEscalationReceipt,
  evaluateRecoveryRule,
  hasAuthorizedFood,
  isMakeRoomAuthorized,
  isRoomAcquiringPlaybook,
  requiresCrossDimension,
  requiresUnauthorizedDiamonds,
  resolveAvoidHeading,
  sanitizeBookState,
  suggestEscalationDecision,
} from './mission-recovery-policy.js';

export {
  computeWorldRevBucket,
  buildInventorySignature,
  buildStallFingerprint,
  resolveAvoidHeading,
  buildCompactEscalationReceipt,
  suggestEscalationDecision,
};

export class MissionSupervisor {
  getRunner: () => any;
  getBody: () => any;
  getPolicy: () => any;
  getOverrideDir: () => string | undefined;
  getMemoryStore: () => any;
  getWorldKey: () => string;
  stallThreshold: number;
  wallMs: number;
  maxWriteCalls: number | undefined;
  maxReadCalls: number | undefined;
  maxSegments: number;
  _activeMission: any;
  _localStalls: Map<string, any>;
  _failedClusters: Map<string, number>;
  _failedClusterEpoch: any;

  constructor({
    getRunner,
    getBody,
    getPolicy,
    getOverrideDir,
    overrideDir,
    getMemoryStore = null,
    getWorldKey = null,
    stallThreshold = 3,
    wallMs = LIMITS.RUN_SCRIPT_WALL_MS,
    maxWriteCalls,
    maxReadCalls,
    maxSegments = DEFAULT_MAX_SEGMENTS,
  }: {
    getRunner?: any;
    getBody?: any;
    getPolicy?: any;
    getOverrideDir?: any;
    overrideDir?: string;
    getMemoryStore?: any;
    getWorldKey?: any;
    stallThreshold?: number;
    wallMs?: number;
    maxWriteCalls?: number;
    maxReadCalls?: number;
    maxSegments?: number;
  } = {}) {
    this.getRunner = typeof getRunner === 'function' ? getRunner : () => getRunner;
    this.getBody = typeof getBody === 'function' ? getBody : () => getBody;
    this.getPolicy = typeof getPolicy === 'function' ? getPolicy : () => (getPolicy ?? {});
    this.getOverrideDir = typeof getOverrideDir === 'function'
      ? getOverrideDir
      : () => (overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined);
    this.getMemoryStore = typeof getMemoryStore === 'function' ? getMemoryStore : () => getMemoryStore;
    this.getWorldKey = typeof getWorldKey === 'function' ? getWorldKey : () => (getWorldKey ?? 'local');
    this.stallThreshold = Number.isSafeInteger(stallThreshold) && stallThreshold >= 2 ? stallThreshold : 3;
    this.wallMs = Math.min(wallMs, LIMITS.RUN_SCRIPT_WALL_MS);
    this.maxWriteCalls = maxWriteCalls;
    this.maxReadCalls = maxReadCalls;
    this.maxSegments = Math.max(2, maxSegments);
    this._activeMission = null;
    this._localStalls = new Map();
    this._failedClusters = new Map();
    this._failedClusterEpoch = null;
  }

  _getActiveFailedClusters(dimension: any, now = Date.now()): string[] {
    const dim = String(dimension ?? 'overworld');
    const curEpoch = this.getBody?.()?.epoch ?? null;
    if (curEpoch != null && this._failedClusterEpoch != null && curEpoch !== this._failedClusterEpoch) {
      this._failedClusters.clear();
    }
    this._failedClusterEpoch = curEpoch;
    const out: string[] = [];
    for (const [k, exp] of this._failedClusters) {
      if (exp <= now) { this._failedClusters.delete(k); continue; }
      if (k.startsWith(`${dim}|`)) out.push(k.slice(dim.length + 1));
    }
    return out.slice(-32);
  }

  _recordFailedClusters(dimension: any, keys: any, ttlMs = 90_000, now = Date.now()): void {
    if (!Array.isArray(keys) || !keys.length) return;
    const dim = String(dimension ?? 'overworld');
    for (const ck of keys) {
      if (typeof ck === 'string' && ck.trim()) {
        this._failedClusters.set(`${dim}|${ck.trim()}`, now + ttlMs);
      }
    }
    while (this._failedClusters.size > 128) {
      const oldest = this._failedClusters.keys().next().value;
      if (oldest === undefined) break;
      this._failedClusters.delete(oldest);
    }
  }

  _recordStall({ playbook, params, snapshot, worldRev, reason }: { playbook?: any; params?: any; snapshot?: any; worldRev?: any; reason?: any }): Record<string, any> {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.recordStall) {
      return store.recordStall({
        worldKey: this.getWorldKey?.() || 'local',
        ...fp,
        reason,
        threshold: this.stallThreshold,
      });
    }
    const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
    const prev = this._localStalls.get(key) ?? { count: 0 };
    const count = prev.count + 1;
    const entry = {
      fingerprint: key,
      ...fp,
      count,
      reason: String(reason ?? 'blocked'),
      stalled: count >= this.stallThreshold,
      deferredUntil: count >= this.stallThreshold ? Date.now() + 5 * 60_000 : 0,
    };
    this._localStalls.set(key, entry);
    if (this._localStalls.size > 128) this._localStalls.delete(this._localStalls.keys().next().value!);
    return entry;
  }

  _checkStallDeferred({ playbook, params, snapshot, worldRev }: { playbook?: any; params?: any; snapshot?: any; worldRev?: any }): Record<string, any> | null {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.isStallDeferred) {
      return store.isStallDeferred({ worldKey: this.getWorldKey?.() || 'local', ...fp });
    }
    const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
    const entry = this._localStalls.get(key);
    return entry?.stalled && entry.deferredUntil > Date.now() ? entry : null;
  }

  _clearStall({ playbook, params, snapshot, worldRev }: { playbook?: any; params?: any; snapshot?: any; worldRev?: any }): void {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.clearStall) {
      store.clearStall({ worldKey: this.getWorldKey?.() || 'local', targetKey: fp.targetKey });
    }
    for (const [k, entry] of this._localStalls.entries()) {
      if (entry.targetKey === fp.targetKey) this._localStalls.delete(k);
    }
  }

  getActiveMissionProgress() {
    const active = this._activeMission;
    if (!active) return null;
    const { invocation, checkpoint, primaryCheckpoint } = active;
    const params = invocation?.params ?? {};
    const target = [params.net_gain, params.count, params.target, params.amount, sumConfirmedNumbers(params.quotas)].find(
      (v) => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    if (!target) return null;
    const item = params.item ?? params.block ?? params.crop ?? params.material ?? params.target_item ?? null;
    const confObj = primaryCheckpoint?.confirmed ?? checkpoint?.confirmed ?? {};
    let confirmedFromMap = 0;
    if (item && typeof confObj[item] === 'number' && Number.isFinite(confObj[item])) {
      confirmedFromMap = Math.max(0, confObj[item]);
    } else {
      for (const k of ['obtained', 'placed', 'planted', 'crafted', 'harvested', 'confirmed']) {
        if (typeof confObj[k] === 'number' && Number.isFinite(confObj[k]) && confObj[k] > 0) {
          confirmedFromMap = Math.max(confirmedFromMap, confObj[k]);
        }
      }
      if (confirmedFromMap === 0) {
        for (const v of Object.values(confObj)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            confirmedFromMap += v;
          }
        }
      }
    }
    const rawRem = primaryCheckpoint?.remaining ?? checkpoint?.remaining;
    let confirmed;
    let remaining;
    if (typeof rawRem === 'number' && Number.isFinite(rawRem)) {
      remaining = Math.max(0, rawRem);
      confirmed = Math.max(0, Math.min(target, confirmedFromMap > 0 ? confirmedFromMap : target - remaining));
    } else {
      confirmed = Math.max(0, Math.min(target, confirmedFromMap));
      remaining = Math.max(0, target - confirmed);
    }
    return {
      playbook: invocation?.playbook ?? checkpoint?.book ?? null,
      item,
      target,
      confirmed,
      remaining,
    };
  }

  _resolvedWriteLimit() {
    return this.maxWriteCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS;
  }

  _resolvedReadLimit() {
    return this.maxReadCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS;
  }

  _safeSnapshots() {
    const body = this.getBody?.();
    let snapshot = null;
    let toolSnapshot = null;
    try { snapshot = body?.snapshot?.() ?? null; } catch {}
    try { toolSnapshot = body?.toolSnapshot?.() ?? null; } catch {}
    return { snapshot, toolSnapshot };
  }

  _isMakeRoomAuthorized(policy: any, objectiveParams: any): boolean {
    return isMakeRoomAuthorized(policy, objectiveParams);
  }

  _evaluateRecoveryRule(opts: any): Record<string, any> {
    return evaluateRecoveryRule(opts);
  }

  _launchSegment({ segment, checkpoint, primaryCheckpoint, overrideDir, dispatch, policy, snapshot, wallMs, missionGate,
    onDispatchOutcome, getTactical, captureReceipt }: {
    segment: any;
    checkpoint: any;
    primaryCheckpoint?: any;
    overrideDir?: string;
    dispatch: any;
    policy: any;
    snapshot: any;
    wallMs?: number;
    missionGate?: any;
    onDispatchOutcome?: any;
    getTactical?: any;
    captureReceipt?: any;
  }) {
    const runner = this.getRunner();
    const remWrite = Math.max(0, checkpoint.budget.writeCalls - checkpoint.budget.usedWriteCalls);
    const remRead = Math.max(0, checkpoint.budget.readCalls - checkpoint.budget.usedReadCalls);
    const segmentWallMs = Math.max(1, Math.min(this.wallMs, wallMs ?? checkpoint.budget.wallMs));
    const cpRef = primaryCheckpoint ?? checkpoint;
    const profileHints = { home: cloneJsonSafe(policy?.home ?? null),
      ...(!policy?.home && policy?.baseAnchor && { baseAnchor: cloneJsonSafe(policy.baseAnchor) }),
      defensiveEditAllowance: policy?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE };

    const runtimeCtx = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      mission: {
        playbook: cpRef.objective.playbook,
        params: cloneJsonSafe(cpRef.objective.params ?? {}),
        attempts: checkpoint.attempts + 1,
        isRecovery: Boolean(segment.isRecovery),
      },
      checkpoint: {
        objective: cloneJsonSafe(cpRef.objective),
        book: segment.playbook,
        confirmed: cloneJsonSafe(cpRef.confirmed),
        ...(checkpoint.uncertain.length ? { uncertain: cloneJsonSafe(checkpoint.uncertain) } : {}),
        ...(cpRef.remaining !== undefined ? { remaining: cloneJsonSafe(cpRef.remaining) } : {}),
        ...(!segment.isRecovery && cpRef.bookState ? { bookState: cloneJsonSafe(cpRef.bookState) } : {}),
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
        ...(segment.playbook === 'gather' ? { failedClusters: this._getActiveFailedClusters(snapshot?.dimension ?? policy?.dimension) } : {}),
      },
      ...(snapshot ? {
        snapshot: {
          ...profileHints,
          ...(snapshot.lastDeathHint && { lastDeathHint: cloneJsonSafe(snapshot.lastDeathHint) }),
          dimension: snapshot.dimension ?? null,
          health: snapshot.health ?? null,
          food: snapshot.food ?? null,
          emptySlots: snapshot.emptySlots ?? null,
          pos: snapshot.pos ? { ...snapshot.pos } : null,
        },
      } : {}),
    };

    const segDispatch = (cap: string, args: any, ctx: Record<string, any> = {}) => {
      if (missionGate?.isStopping?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission stopped.');
      }
      if (missionGate?.isSoftYielded?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission yielded to owner query.', {
          details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'yielded_to_owner', effects: FX.CONFIRMED },
        });
      }
      if (
        missionGate?.isTimedOut?.() ||
        (missionGate?.deadlineMono !== undefined && performance.now() >= missionGate.deadlineMono)
      ) {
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
      if (captureReceipt && !segment.isRecovery) ctx.captureReceipt = captureReceipt;
      const res = dispatch(cap, args, ctx);
      if (typeof onDispatchOutcome === 'function') {
        if (res && typeof res.then === 'function') {
          return res.then((resolved: any) => {
            onDispatchOutcome(cap, resolved);
            return resolved;
          });
        }
        onDispatchOutcome(cap, res);
      }
      return res;
    };

    const runOpts = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      ...(segment.version !== undefined && { version: segment.version }),
      ...(overrideDir !== undefined && { overrideDir }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
      getTactical,
      dispatch: segDispatch,
    };

    // Support both M3-B ScriptRunner.start/run(sourceOrOpts, opts) conventions (function dispatch or { dispatch } opts).
    const dispatchArg = Object.assign((cap: string, args: any, ctx?: any) => segDispatch(cap, args, ctx), {
      dispatch: segDispatch,
      ...(overrideDir !== undefined && { overrideDir }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
    });

    const normalizeHandle = (raw: any) => {
      if (raw && typeof raw.done?.then === 'function') return raw;
      return { pid: raw?.pid ?? null, done: Promise.resolve(raw), stop: () => Promise.resolve(raw) };
    };
    if (typeof runner?.start === 'function') {
      return normalizeHandle(runner.start(runOpts, dispatchArg));
    }
    if (typeof runner?.run === 'function') {
      return normalizeHandle(runner.run(runOpts, dispatchArg));
    }
    throw new ContractError(E.API_UNKNOWN, 'Playbook execution requires ScriptRunner.start/run (M3-B).');
  }

  start(invocation: any, { dispatch, checkAdmission, waitForResume, plan, objectiveState, getTactical, onRunnerPhases, onVerified }: {
    dispatch?: any;
    checkAdmission?: any;
    waitForResume?: any;
    plan?: any;
    objectiveState?: any;
    getTactical?: any;
    onRunnerPhases?: any;
    onVerified?: any;
  } = {}) {
    const startMono = performance.now();
    const missionDeadlineMono = Math.min(startMono + this.wallMs, plan?.deadlineMono ?? Infinity);
    const overrideDir = invocation.overrideDir ?? this.getOverrideDir?.();
    const stockGoal = objectiveState && planStockGoal(invocation.playbook, invocation.params ?? {});
    const captureReceipt = stockGoal?.transferMode && !stockGoal.absolute
      ? (cap: string, args: any) => captureTransfer(this.getBody(), objectiveState, stockGoal, invocation.params, cap, args)
      : null;

    const primaryCheckpoint: Record<string, any> = {
      objective: {
        playbook: invocation.playbook,
        params: cloneJsonSafe(invocation.params ?? {}),
        ...(invocation.version !== undefined && { version: invocation.version }),
      },
      confirmed: Object.create(null),
      remaining: invocation.params?.net_gain ?? invocation.params?.count ??
        (invocation.params?.quotas && sumConfirmedNumbers(invocation.params.quotas)),
      bookState: undefined,
      spentEdits: objectiveState?.spentEdits ?? { broken: 0, placed: 0 },
    };

    const checkpoint: Record<string, any> = {
      objective: primaryCheckpoint.objective,
      book: invocation.playbook,
      confirmed: primaryCheckpoint.confirmed,
      uncertain: [] as any[],
      get remaining() { return primaryCheckpoint.remaining; },
      set remaining(v) { primaryCheckpoint.remaining = v; },
      attempts: 0,
      budget: plan?.budget ?? {
        writeCalls: this._resolvedWriteLimit(),
        readCalls: this._resolvedReadLimit(),
        wallMs: this.wallMs,
        usedWriteCalls: 0,
        usedReadCalls: 0,
      },
    };

    let stopping = false;
    let softYielded = false;
    let timedOut = false;
    let currentHandle: any = null;
    const stopListeners = new Set<() => void>();
    const softYieldListeners = new Set<(opts: any) => void>();
    const activeEntry = { invocation, checkpoint, primaryCheckpoint };
    this._activeMission = activeEntry;
    const missionTimer = setTimeout(() => {
      if (stopping || timedOut) return;
      timedOut = true;
      try { Promise.resolve(currentHandle?.stop?.()).catch(() => {}); } catch {}
    }, Math.max(0, missionDeadlineMono - startMono));
    missionTimer.unref?.();

    const done = (async () => {
      try {
      let aggApiCalls = 0;
      let aggEffects: string = FX.CONFIRMED;
      let aggStdout = '';
      let aggStdoutOmitted = 0;
      let aggStdoutLines = 0;
      const aggLedger = new DiagnosticLedger(LIMITS.STDERR_MAX_CHARS);
      let hasAggregateDiagnostics=false;
      const aggDiagnosticReasons: Record<string, number> = Object.create(null);
      let aggStderrCharsTruncated = 0;
      let aggStderrRecordsTruncated = 0;
      let aggReturnedCharsTruncated = 0;
      let aggCompactEligible = true;
      let aggFirstBlocker: any = null;
      let lastSegProgress: any = null;
      const aggUnconfirmed: any[] = [];
      const unconfirmedSeen = new Set<string>();
      const aggPhases: { action_gaps_ms: number[]; fork_to_ready_ms?: number; first_rpc_ms?: number; prewarm_outcome?: any } = { action_gaps_ms: [] };
      let firstForkRecorded = false;

      const attemptedStrategies = new Set<string>();
      const failedStrategies = new Set<string>();
      let sustainCraftCount = 0;
      let primarySegments = 0;
      let lastProgressScore = 0;
      let lastRemaining = primaryCheckpoint.remaining;
      let prevZeroProgressPrimarySig: string | null = null;

      const recordUnconfirmed = (items: any) => {
        if (items === undefined || items === null) return;
        const list = Array.isArray(items) ? items : [items];
        for (const item of list) {
          const k = JSON.stringify(item);
          if (!unconfirmedSeen.has(k)) {
            unconfirmedSeen.add(k);
            if (aggUnconfirmed.length < 8) aggUnconfirmed.push(item);
            if (checkpoint.uncertain.length < 8) checkpoint.uncertain.push(item);
          }
        }
      };

      const buildAggregatedResult = ({ state, error, returned, clearSolvedBlocker = false }: { state?: any; error?: any; returned?: any; clearSolvedBlocker?: boolean } = {}): Record<string, any> => {
        const stderr = aggLedger.render();
        const truncated = {
          stdout_chars: aggStdoutOmitted,
          stdout_lines: aggStdoutLines,
          stderr_chars: aggStderrCharsTruncated + aggLedger.chars,
          stderr_records: aggStderrRecordsTruncated + aggLedger.omitted,
          returned_chars: aggReturnedCharsTruncated,
        };
        const hasDiagnosticReasons = Object.keys(aggDiagnosticReasons).length > 0;
        const hasProgress =
          Object.keys(checkpoint.confirmed).length > 0 ||
          checkpoint.remaining !== undefined ||
          (!clearSolvedBlocker && aggFirstBlocker) ||
          aggUnconfirmed.length > 0 ||
          hasDiagnosticReasons;
        const progressSummary = hasProgress
          ? {
              ...(Object.keys(checkpoint.confirmed).length && { confirmed: { ...checkpoint.confirmed } }),
              ...(checkpoint.remaining !== undefined && { remaining: checkpoint.remaining }),
              ...(!clearSolvedBlocker && aggFirstBlocker && { first_blocker: aggFirstBlocker }),
              ...(aggUnconfirmed.length && {
                unconfirmed: [...aggUnconfirmed],
                unconfirmed_count: unconfirmedSeen.size,
              }),
              ...(lastSegProgress?.recovered_blocked && {
                recovered_blocked: { ...lastSegProgress.recovered_blocked },
              }),
              ...(hasDiagnosticReasons && { diagnostic_reasons: { ...aggDiagnosticReasons } }),
            }
          : null;

        const out = {
          state,
          ...(error && { error }),
          elapsed_ms: Math.round(performance.now() - startMono),
          api_calls: aggApiCalls,
          effects: aggEffects,
          stdout: aggStdout,
          stderr,
          returned: returned === undefined ? null : returned,
          truncated,
        };
        return Object.defineProperties(out, {
          phases: { value: aggPhases },
          compactEligible: { value: aggCompactEligible },
          progress: { value: progressSummary ?? lastSegProgress },
          stderrRows: { value: aggLedger.records() },
        });
      };

      let lastSegRetObj: Record<string, any> | null = null;
      const resolveEscalationErrorCode = (reason: any): string => {
        if (aggEffects === FX.UNKNOWN || reason === 'unknown_effects' || reason === 'unconfirmed_effect' || reason === E.UNCONFIRMED_EFFECT) {
          return E.UNCONFIRMED_EFFECT;
        }
        const r = String(reason ?? '').toLowerCase();
        if (r === 'protected_region' || reason === E.PROTECTED_REGION) return E.PROTECTED_REGION;
        if (r === 'no_path' || reason === E.NO_PATH) return E.NO_PATH;
        if (r === 'out_of_reach' || reason === E.OUT_OF_REACH) return E.OUT_OF_REACH;
        if (r === 'policy_denied' || reason === E.POLICY_DENIED) return E.POLICY_DENIED;
        if (r === 'timeout' || r === 'wall_clock_exhausted' || reason === E.TIMEOUT) return E.TIMEOUT;
        return E.OBJECTIVE_BLOCKED;
      };

      const escalateResult = ({ reason, state = J.ERROR, error = null, decision, stall = null, readiness, deficits, blocker }: { reason?: any; state?: string; error?: any; decision?: any; stall?: any; readiness?: any; deficits?: any; blocker?: any } = {}): Record<string, any> => {
        aggCompactEligible = false;
        const resolvedState = state === J.OK ? J.ERROR : state;
        const resolvedCode = error?.code && !(error.code === E.UNCONFIRMED_EFFECT && aggEffects !== FX.UNKNOWN)
          ? error.code
          : resolveEscalationErrorCode(reason);
        const resolvedError = error && !(error.code === E.UNCONFIRMED_EFFECT && aggEffects !== FX.UNKNOWN)
          ? error
          : normalizeError(new ContractError(
              resolvedCode,
              `Playbook "${invocation.playbook}" blocked: ${String(reason ?? 'unrecoverable_blocker')}`,
              { details: { playbook: invocation.playbook, reason: String(reason ?? 'unrecoverable_blocker') } }
            ));
        const receipt = buildCompactEscalationReceipt({
          playbook: invocation.playbook,
          checkpoint,
          confirmed: checkpoint.confirmed,
          remaining: checkpoint.remaining,
          reason,
          attempts: checkpoint.attempts,
          decision: decision !== undefined ? decision : suggestEscalationDecision(reason),
          readiness: readiness !== undefined ? readiness : lastSegRetObj?.readiness,
          deficits: deficits !== undefined ? deficits : lastSegRetObj?.deficits,
          blocker: blocker !== undefined ? blocker : (lastSegRetObj?.blocker ?? aggFirstBlocker),
        });
        if (stall) receipt.stall = stall;
        return buildAggregatedResult({
          state: resolvedState,
          error: resolvedError,
          returned: receipt,
          clearSolvedBlocker: false,
        });
      };

      const runOneSegment = async (segment: any, { onDispatchOutcome }: { onDispatchOutcome?: any } = {}): Promise<any> => {
        const remainingWallMs = missionDeadlineMono - performance.now();
        if (stopping || softYielded) {
          return {
            state: J.STOPPED,
            effects: FX.CONFIRMED,
            api_calls: 0,
            stdout: '',
            stderr: '',
            returned: null,
            truncated: {},
          };
        }
        if (timedOut || remainingWallMs <= 0) {
          timedOut = true;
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
        checkpoint.book = segment.playbook;
        checkpoint.attempts += 1;
        const { snapshot } = this._safeSnapshots();
        const policy = this.getPolicy?.() ?? {};
        let handle;
        try {
          handle = this._launchSegment({
            segment,
            checkpoint,
            primaryCheckpoint,
            overrideDir,
            dispatch,
            policy,
            snapshot,
            wallMs: remainingWallMs,
            onDispatchOutcome,
            getTactical,
            captureReceipt,
            missionGate: {
              isStopping: () => stopping,
              isSoftYielded: () => softYielded,
              isTimedOut: () => timedOut,
              markTimedOut: () => { timedOut = true; },
              deadlineMono: missionDeadlineMono,
            },
          });
        } catch (err) {
          return {
            state: J.ERROR,
            error: normalizeError(err),
            effects: FX.CONFIRMED,
            api_calls: 0,
            stdout: '',
            stderr: '',
            returned: null,
            truncated: {},
          };
        }
        currentHandle = handle;
        const onStop = () => handle.stop?.();
        const onSoftYield = (opts: any) => (typeof handle.softYield === 'function' ? handle.softYield(opts) : handle.stop?.());
        stopListeners.add(onStop);
        softYieldListeners.add(onSoftYield);
        if (stopping || timedOut) onStop();
        else if (softYielded) onSoftYield({ reason: 'owner_query_yield' });
        let segRes;
        try {
          segRes = await Promise.resolve(handle.done).catch((err) => ({
            state: stopping || softYielded ? J.STOPPED : J.ERROR,
            error: normalizeError(err),
            effects: FX.UNKNOWN,
            ...(err?.phases ? { phases: err.phases } : {}),
          }));
        } finally {
          stopListeners.delete(onStop);
          softYieldListeners.delete(onSoftYield);
          if (currentHandle === handle) currentHandle = null;
        }
        onRunnerPhases?.(segRes.phases);
        return segRes;
      };

      const mergeSegmentOutput = (segment: any, segRes: any, { hostVerifiedProgress = false, postSnap = null }: { hostVerifiedProgress?: boolean; postSnap?: any } = {}) => {
        aggApiCalls += segRes.api_calls ?? 0;
        aggEffects = mergeEffects(aggEffects, segRes.effects);

        const segPhases = segRes.phases;
        if (segPhases) {
          if (!firstForkRecorded) {
            firstForkRecorded = true;
            if (segPhases.fork_to_ready_ms !== undefined) aggPhases.fork_to_ready_ms = segPhases.fork_to_ready_ms;
            if (segPhases.first_rpc_ms !== undefined) aggPhases.first_rpc_ms = segPhases.first_rpc_ms;
            if (segPhases.prewarm_outcome !== undefined) aggPhases.prewarm_outcome = segPhases.prewarm_outcome;
          }
          if (Array.isArray(segPhases.action_gaps_ms)) {
            aggPhases.action_gaps_ms.push(...segPhases.action_gaps_ms);
          }
        }

        const outJoin = appendBoundedStdout(aggStdout, segRes.stdout);
        aggStdout = outJoin.stdout;
        aggStdoutOmitted += (segRes.truncated?.stdout_chars ?? 0) + outJoin.omitted;
        aggStdoutLines += segRes.truncated?.stdout_lines ?? 0;
        aggStderrCharsTruncated += segRes.truncated?.stderr_chars ?? 0;
        aggStderrRecordsTruncated += segRes.truncated?.stderr_records ?? 0;
        aggReturnedCharsTruncated += segRes.truncated?.returned_chars ?? 0;

        const stderrMerge = appendSegmentDiagnostics(aggLedger, segRes, aggDiagnosticReasons);
        hasAggregateDiagnostics ||= stderrMerge.hasDiagnostic;
        const segHasRecoverableDiagnostic = stderrMerge.hasSoftDiagnostic || Boolean(segRes.progress?.recovered_blocked);
        const segOnlyRecoverablePartial = Boolean(
          segRes.state === J.OK &&
          !segRes.error &&
          segRes.effects !== FX.UNKNOWN &&
          aggEffects !== FX.UNKNOWN &&
          aggUnconfirmed.length === 0 &&
          !stderrMerge.hasHardDiagnostic &&
          segHasRecoverableDiagnostic
        );

        if (
          (segRes.compactEligible === false && !segOnlyRecoverablePartial) ||
          (segRes.effects !== FX.CONFIRMED && !segOnlyRecoverablePartial) ||
          segRes.state !== J.OK ||
          Boolean(segRes.error) ||
          stderrMerge.hasHardDiagnostic ||
          (stderrMerge.hasDiagnostic && !segOnlyRecoverablePartial) ||
          aggStdoutOmitted > 0 ||
          aggStdoutLines > 0 ||
          aggStderrCharsTruncated > 0 ||
          aggStderrRecordsTruncated > 0 ||
          aggLedger.omitted > 0 || aggLedger.chars > 0 ||
          aggReturnedCharsTruncated > 0
        ) {
          aggCompactEligible = false;
        }

        const ret = segRes.returned;
        const retObj = ret && typeof ret === 'object' && !Array.isArray(ret) ? ret : null;
        let segConfirmedGain = 0;
        let segRemainingDropped = false;
        let unbackedZeroRemaining = false;

        if (!segment.isRecovery) {
          primarySegments += 1;
          const prevProgressScore = lastProgressScore;
          const objectiveParams = segment.params
            ? { ...(primaryCheckpoint.objective.params ?? {}), ...segment.params }
            : primaryCheckpoint.objective.params;
          if (!stockGoal) {
            const extractedConfirmed = extractObjectiveConfirmed(segRes, retObj, invocation.playbook, objectiveParams);
            mergeObjectiveCheckpointConfirmed(primaryCheckpoint.confirmed, extractedConfirmed, invocation.playbook);
          }

          const progressScore = sumConfirmedNumbers(primaryCheckpoint.confirmed);
          segConfirmedGain = Math.max(0, progressScore - prevProgressScore);
          const reqCheck = primaryCheckpoint.objective.playbook
            ? resolveObjectiveRequirements(primaryCheckpoint.objective.playbook, objectiveParams)
            : { totalCount: null, byItem: null };
          const reportedZeroRemaining = isZeroRemaining(retObj?.remaining) || isZeroRemaining(segRes.progress?.remaining);
          unbackedZeroRemaining = Boolean(
            reportedZeroRemaining &&
            !hostVerifiedProgress &&
            segConfirmedGain === 0 &&
            reqCheck.totalCount !== null &&
            progressScore < reqCheck.totalCount &&
            !(
              retObj?.reason === 'already_satisfied' ||
              (primaryCheckpoint.objective.playbook === 'gather' &&
                typeof objectiveParams?.target === 'number' &&
                Number.isFinite(retObj?.checkpoint?.initialCount) &&
                retObj.checkpoint.initialCount >= objectiveParams.target)
            )
          );

          if (!stockGoal && !unbackedZeroRemaining) {
            if (retObj?.remaining !== undefined) {
              primaryCheckpoint.remaining = retObj.remaining;
            } else if (segRes.progress?.remaining !== undefined) {
              primaryCheckpoint.remaining = segRes.progress.remaining;
            } else if (typeof primaryCheckpoint.objective.params?.net_gain === 'number') {
              primaryCheckpoint.remaining = Math.max(0, primaryCheckpoint.objective.params.net_gain - progressScore);
            }
          }

          const incomingBookState = retObj?.checkpoint?.bookState ?? retObj?.bookState;
          if (incomingBookState && typeof incomingBookState === 'object' && !Array.isArray(incomingBookState)) {
            const sanitized = sanitizeBookState(incomingBookState, primaryCheckpoint.bookState);
            if (sanitized) primaryCheckpoint.bookState = sanitized;
            if (primaryCheckpoint.objective.playbook === 'gather' && Array.isArray(sanitized?.failedClusters) && sanitized.failedClusters.length) {
              const liveBody = this.getBody?.();
              const dim = postSnap?.dimension ?? liveBody?.snapshot?.()?.dimension ?? liveBody?.dimension?.() ?? liveBody?.worldDimension ?? 'overworld';
              this._recordFailedClusters(dim, sanitized.failedClusters);
            }
          }

          segRemainingDropped =
            !unbackedZeroRemaining &&
            typeof lastRemaining === 'number' &&
            typeof primaryCheckpoint.remaining === 'number' &&
            primaryCheckpoint.remaining < lastRemaining;
          if (progressScore > lastProgressScore || segRemainingDropped || hostVerifiedProgress) {
            lastProgressScore = Math.max(lastProgressScore, progressScore);
            lastRemaining = primaryCheckpoint.remaining;
            attemptedStrategies.clear();
            failedStrategies.clear();
          }
          if (segRes.progress) lastSegProgress = segRes.progress;
        }

        recordUnconfirmed(segRes.progress?.unconfirmed);
        recordUnconfirmed(retObj?.unconfirmed);
        if (segRes.progress?.first_blocker && !aggFirstBlocker) {
          aggFirstBlocker = segRes.progress.first_blocker;
        }
        return { segConfirmedGain, segRemainingDropped, unbackedZeroRemaining };
      };

      const buildStoppedResult = (segRes: any = null) =>
        buildAggregatedResult({
          state: J.STOPPED,
          returned:
            !segRes || checkpoint.attempts === 1
              ? (segRes ? segRes.returned : primaryCheckpoint.confirmed)
              : {
                  status: 'stopped',
                  playbook: invocation.playbook,
                  confirmed: { ...primaryCheckpoint.confirmed },
                  ...(primaryCheckpoint.remaining !== undefined && { remaining: primaryCheckpoint.remaining }),
                  attempts: checkpoint.attempts,
                },
        });

      const checkBoundaryGates = (check: any = checkAdmission): { halt: boolean; result?: any } => {
        if (stopping || softYielded) {
          return { halt: true, result: buildStoppedResult() };
        }
        try {
          check?.();
        } catch (err) {
          const norm = normalizeError(err);
          if (aggEffects === FX.UNKNOWN || aggUnconfirmed.length > 0) {
            return { halt: true, result: escalateResult({ reason: norm.code ?? 'admission_aborted', state: J.ERROR, error: norm }) };
          }
          return { halt: true, result: buildAggregatedResult({ state: J.ERROR, error: norm, returned: null }) };
        }
        if (timedOut || performance.now() >= missionDeadlineMono) {
          timedOut = true;
          const err = normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.'));
          if (aggEffects === FX.UNKNOWN || aggUnconfirmed.length > 0) {
            return { halt: true, result: escalateResult({ reason: E.TIMEOUT, state: J.ERROR, error: err }) };
          }
          return { halt: true, result: buildAggregatedResult({ state: J.ERROR, error: err, returned: null }) };
        }
        return { halt: false };
      };

      const refreshStock = () => {
        if (!stockGoal) return;
        const counts = objectiveInventory(this.getBody(), invocation.playbook, invocation.params);
        const confirmed = refreshPlanStock(objectiveState, stockGoal, counts);
        for (const key of Object.keys(primaryCheckpoint.confirmed)) delete primaryCheckpoint.confirmed[key];
        Object.assign(primaryCheckpoint.confirmed, confirmed);
        primaryCheckpoint.remaining = objectiveState.remaining;
        if (invocation.playbook === 'gather') {
          const baseline = objectiveState.inventoryBaseline;
          primaryCheckpoint.bookState = {
            ...primaryCheckpoint.bookState,
            blocksBrokenUsed: objectiveState.spentEdits.broken,
            blocksPlacedUsed: objectiveState.spentEdits.placed,
            ...(stockGoal.byItem ? { quotaBaseline: Object.fromEntries(Object.keys(stockGoal.byItem).map(item=>[item,baseline[item] ?? 0])) }
              : { inventoryBaseline: sumConfirmedNumbers(baseline) }),
          };
        }
      };

      const buildPrimarySegment = () => {
        const params = cloneJsonSafe(invocation.params ?? {});
        const origNetGain = primaryCheckpoint.objective.params?.net_gain;
        const origCount = primaryCheckpoint.objective.params?.count;
        if (
          typeof origNetGain === 'number' &&
          typeof primaryCheckpoint.remaining === 'number' &&
          primaryCheckpoint.remaining > 0 &&
          primaryCheckpoint.remaining <= origNetGain
        ) {
          params.net_gain = primaryCheckpoint.remaining;
        } else if (
          origNetGain === undefined &&
          typeof origCount === 'number' &&
          typeof primaryCheckpoint.remaining === 'number' &&
          primaryCheckpoint.remaining > 0 &&
          primaryCheckpoint.remaining <= origCount
        ) {
          params.count = primaryCheckpoint.remaining;
        }
        if (stockGoal?.transferMode && !stockGoal.absolute && objectiveState.remaining > 0) {
          delete params.item;
          delete params.count;
          params.items = Object.entries(objectiveState.remainingByItem)
            .filter(([, count]) => (count as number) > 0).map(([item, count]) => ({ item, count }));
        }
        if (invocation.playbook === 'travel') {
          const defaults = journeyEditDefaults(params.intent) as Record<string, any>;
          for (const [limit, edit] of [['maxBreak','broken'],['maxPlace','placed']]) {
            const spent = primaryCheckpoint.spentEdits[edit];
            if (spent > 0) params[limit] = Math.max(0, (params[limit] ?? (params.route==='safe' ? 0 : defaults[limit])) - spent);
          }
        }
        const origMaxBreakBudget = primaryCheckpoint.objective.params?.maxBreakBudget;
        if (typeof origMaxBreakBudget === 'number' && Number.isFinite(origMaxBreakBudget)) {
          params.maxBreakBudget = Math.floor(origMaxBreakBudget);
        }
        return {
          playbook: invocation.playbook,
          params,
          ...(invocation.version !== undefined && { version: invocation.version }),
          isRecovery: false,
        };
      };

      const stockComplete = () => stockGoal && primaryCheckpoint.remaining === 0;
      const completeStock = (retObj: Record<string, any> = {}) => {
        onVerified?.();
        if (aggEffects === FX.PARTIAL && aggUnconfirmed.length === 0 && !objectiveState?.unresolvedDispatch) {
          aggEffects = FX.CONFIRMED;
        }
        const { reason, decision, continue:more, escalation, ...fields } = retObj;
        const confirmedByItem = { ...primaryCheckpoint.confirmed };
        const confirmed = typeof retObj.confirmed === 'object' && retObj.confirmed !== null
          ? confirmedByItem : sumConfirmedNumbers(confirmedByItem);
        return buildAggregatedResult({ state:J.OK, clearSolvedBlocker:true, returned:{
          ...fields,status:'ok',playbook:invocation.playbook,remaining:0,confirmed,confirmedByItem,attempts:checkpoint.attempts,
          ...(objectiveState.remainingByItem && { remainingByItem:{ ...objectiveState.remainingByItem } }),
        } });
      };

      // Admission check (Rule 1 + Rule 3 pre-flight for physical / item-acquiring playbooks).
      const admissionGate = checkBoundaryGates(() => { checkAdmission?.(); refreshStock(); });
      if (admissionGate.halt) return admissionGate.result;
      if (stockComplete()) return completeStock({ reason:'already_satisfied' });

      const needsPreflight =
        PHYSICAL_PLAYBOOKS.has(invocation.playbook) ||
        isRoomAcquiringPlaybook(invocation.playbook, invocation.params);

      let nextSegment: any = buildPrimarySegment();
      const tryScheduleRecovery = ({ ret = null, snapshot, toolSnapshot, policy, apply = true }: { ret?: any; snapshot?: any; toolSnapshot?: any; policy?: any; apply?: boolean } = {}): Record<string, any> => {
        const snaps = snapshot !== undefined || toolSnapshot !== undefined ? { snapshot, toolSnapshot } : this._safeSnapshots();
        const evalRes = this._evaluateRecoveryRule({
          objectivePlaybook: invocation.playbook, objectiveParams: invocation.params, ret,
          snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy: policy ?? (this.getPolicy?.() ?? {}),
          attemptedStrategies, failedStrategies, sustainCraftCount,
        });
        const canSchedule = apply && evalRes.action === 'recover';
        if (canSchedule) {
          attemptedStrategies.add(evalRes.strategyKey);
          if (evalRes.isToolCraft) sustainCraftCount++;
          nextSegment = evalRes.segment;
        }
        return { ...evalRes, scheduled: canSchedule };
      };

      if (needsPreflight) {
        const preflight = tryScheduleRecovery();
        if (preflight.action === 'escalate') {
          return escalateResult({ reason: preflight.reason });
        }
      }

      while (checkpoint.attempts < this.maxSegments) {
        if (checkpoint.attempts > 0) {
          const handoff = this.getRunner()?.waitForHandoff?.();
          if (handoff) await handoff;
        }
        for (let pause; !stopping && !softYielded && (pause = waitForResume?.());) await pause;
        const gateBefore = checkBoundaryGates(() => {
          checkAdmission?.();
          if (checkpoint.attempts > 0 && !nextSegment.isRecovery && stockGoal) {
            refreshStock();
            nextSegment = buildPrimarySegment();
          }
        });
        if (gateBefore.halt) return gateBefore.result;
        if (stockComplete()) return completeStock();

        const segment = nextSegment;
        const preSnap = this._safeSnapshots().snapshot;
        let lastDispatchPos = isValidPoint(preSnap?.pos) ? { ...preSnap.pos } : null;
        let segDispatchItemGain = false;
        let segDispatchRouteProgress = false;
        let segDispatchUnknown = false;

        const onDispatchOutcome = (cap: string, res: any) => {
          if (!res || typeof res !== 'object') return;
          if (classifyReceipt(res).isUnknown ||
              (Array.isArray(res.unconfirmed) ? res.unconfirmed.length > 0 : res.unconfirmed != null)) {
            segDispatchUnknown = true;
            return;
          }
          if (!objectiveState && invocation.playbook === 'travel' && !segment.isRecovery && cap === 'mc.move') {
            for (const key of ['broken','placed']) {
              const count = res.edits?.[key];
              if (Number.isFinite(count) && count > 0) primaryCheckpoint.spentEdits[key] += count;
            }
          }
          for (const key of ['obtained', 'confirmed', 'crafted', 'placed', 'deposited', 'withdrawn', 'collected', 'harvested']) {
            if (typeof res[key] === 'number' && Number.isFinite(res[key]) && res[key] > 0) {
              segDispatchItemGain = true;
              break;
            }
          }
          if (cap === 'mc.move') {
            if (res.reached === true || res.status === 'ok') {
              segDispatchRouteProgress = true;
            } else if (isValidPoint(res.pos)) {
              if (lastDispatchPos) {
                const dist = Math.hypot(
                  res.pos.x - lastDispatchPos.x,
                  res.pos.y - lastDispatchPos.y,
                  res.pos.z - lastDispatchPos.z
                );
                if (dist >= 0.25) segDispatchRouteProgress = true;
              }
              lastDispatchPos = { ...res.pos };
            }
          }
        };

        const segRes = await runOneSegment(segment, { onDispatchOutcome });
        for (let pause; !stopping && !softYielded && (pause = waitForResume?.());) await pause;
        const postSnap = this._safeSnapshots().snapshot;
        const postWorldRev = safeWorldRev(this.getBody?.(), postSnap);
        const hostPoseMoved = Boolean(
          isValidPoint(preSnap?.pos) &&
          isValidPoint(postSnap?.pos) &&
          Math.hypot(
            postSnap.pos.x - preSnap.pos.x,
            postSnap.pos.y - preSnap.pos.y,
            postSnap.pos.z - preSnap.pos.z
          ) >= 0.25
        );
        let hostInvGain = false;
        if (
          preSnap?.inventory &&
          postSnap?.inventory &&
          typeof preSnap.inventory === 'object' &&
          typeof postSnap.inventory === 'object'
        ) {
          const isItemObj = Boolean(invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(invocation.playbook));
          for (const [k, rawAfter] of Object.entries(postSnap.inventory)) {
            const after = typeof rawAfter === 'number' && Number.isFinite(rawAfter) ? rawAfter : 0;
            const before = typeof preSnap.inventory[k] === 'number' && Number.isFinite(preSnap.inventory[k])
              ? preSnap.inventory[k]
              : 0;
            if (after > before) {
              if (!isItemObj || isObjectiveItemMatch(k, invocation.playbook, invocation.params)) {
                hostInvGain = true;
                break;
              }
            }
          }
        }
        const segHostVerified = Boolean(
          !segDispatchUnknown &&
          segRes.effects !== FX.UNKNOWN &&
          aggEffects !== FX.UNKNOWN &&
          aggUnconfirmed.length === 0 &&
          (segDispatchItemGain || segDispatchRouteProgress || hostPoseMoved || hostInvGain)
        );
        let scopeError: any;
        if (!stopping && !softYielded) {
          try {
            checkAdmission?.();
            if (stockGoal && !segDispatchUnknown && !objectiveState.unresolvedDispatch && !classifyReceipt(segRes).isUnknown)
              refreshStock();
          } catch (err) { scopeError = err; }
        }
        const segStats = mergeSegmentOutput(segment, segRes, { hostVerifiedProgress: segHostVerified, postSnap });

        // Rule 1: Stop / soft-yield / epoch / disconnect / wall-clock
        if (stopping || softYielded) {
          return buildStoppedResult(segRes);
        }
        if (segRes.error?.code === E.TIMEOUT && performance.now() >= missionDeadlineMono) timedOut = true;
        const gateAfter = checkBoundaryGates(() => { if (scopeError) throw scopeError; });
        if (gateAfter.halt) return gateAfter.result;
        if (segRes.state === J.STOPPED) {
          return buildStoppedResult(segRes);
        }

        // Rule 2: Unknown effects, fence errors, or unconfirmed cells -> immediate stop & escalate!
        if (
          aggEffects === FX.UNKNOWN || segDispatchUnknown || objectiveState?.unresolvedDispatch ||
          classifyReceipt(segRes).isUnknown || classifyReceipt(segRes.returned).isUnknown ||
          aggUnconfirmed.length > 0 ||
          segRes.error?.code === E.UNCONFIRMED_EFFECT ||
          (segRes.error?.code === 'WRITE_FENCE' && classifyReceipt({ ...segRes.error.details, reason: 'write_fence' }).isUnknown)
        ) {
          aggEffects = FX.UNKNOWN;
          const retUnknown = segRes.returned && typeof segRes.returned === 'object' && !Array.isArray(segRes.returned)
            ? segRes.returned
            : null;
          const reason =
            segRes.error?.code ??
            (typeof retUnknown?.reason === 'string' ? retUnknown.reason : null) ??
            'unknown_effects';
          return escalateResult({
            reason,
            state: segRes.state === J.ERROR ? J.ERROR : J.OK,
            error: segRes.state === J.ERROR ? segRes.error : null,
            ...(retUnknown?.reason === reason && retUnknown?.decision !== undefined ? { decision: retUnknown.decision } : {}),
          });
        }

        const ret = segRes.returned;
        const retObj = ret && typeof ret === 'object' && !Array.isArray(ret) ? ret : null;
        if (retObj) lastSegRetObj = retObj;
        const retStatus = typeof retObj?.status === 'string' ? retObj.status : null;
        const reason = retObj?.reason ?? segRes.error?.details?.reason;
        const isResumableReflexPause = classifyReceipt({ ...retObj, effects: mergeEffects(segRes.effects, retObj?.effects), reason }).isReflexPause;

        const needsRecoverySignal =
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

        // Fast-path clean completion for confirmed or credibly completed partial primary segments (preserving historical aggEffects!).
        const isCleanPrimary = !segment.isRecovery && segRes.state === J.OK && !segRes.error && !needsRecoverySignal && retObj?.continue !== true;
        if (stockComplete() && (isResumableReflexPause || segRes.state === J.OK && !segRes.error)) return completeStock(segment.isRecovery ? undefined : retObj ?? undefined);
        const hasObjectiveEvidence = !stockGoal && (!invocation.playbook || hasObjectiveCompletionEvidence({
          retObj,
          segRes,
          checkpoint,
          objectivePlaybook: invocation.playbook,
          objectiveParams: invocation.params,
        }));
        const isConfirmedComplete = isCleanPrimary && segRes.effects === FX.CONFIRMED && (!invocation.playbook || hasObjectiveEvidence);
        const isPartialComplete = isCleanPrimary && segRes.effects === FX.PARTIAL && retStatus === 'ok' && hasObjectiveEvidence;
        if (isConfirmedComplete || isPartialComplete) {
          if (aggEffects !== FX.UNKNOWN) onVerified?.();
          if (aggEffects === FX.PARTIAL && aggUnconfirmed.length === 0 && !segDispatchUnknown && !objectiveState?.unresolvedDispatch) {
            aggEffects = FX.CONFIRMED;
          }
          const isItemObjective = Boolean(invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(invocation.playbook));
          const filteredRetConfirmed =
            isItemObjective &&
            retObj?.confirmed &&
            typeof retObj.confirmed === 'object' &&
            !Array.isArray(retObj.confirmed)
              ? filterObjectiveConfirmed(retObj.confirmed, invocation.playbook, invocation.params)
              : null;
          const hasRetConfirmedByItem = Boolean(
            (!retObj?.confirmed || typeof retObj.confirmed !== 'object' || Array.isArray(retObj.confirmed)) &&
            retObj?.confirmedByItem &&
            typeof retObj.confirmedByItem === 'object' &&
            !Array.isArray(retObj.confirmedByItem)
          );
          const filteredRetConfirmedByItem =
            isItemObjective && hasRetConfirmedByItem
              ? filterObjectiveConfirmed(retObj.confirmedByItem, invocation.playbook, invocation.params)
              : null;
          const filteredProgressConfirmed =
            isItemObjective &&
            segRes.progress?.confirmed &&
            typeof segRes.progress.confirmed === 'object' &&
            !Array.isArray(segRes.progress.confirmed)
              ? filterObjectiveConfirmed(segRes.progress.confirmed, invocation.playbook, invocation.params)
              : null;
          const hadFilteredOutKeys = Boolean(
            (filteredRetConfirmed &&
              Object.keys(retObj.confirmed).some((k) => !Object.hasOwn(filteredRetConfirmed, k))) ||
            (filteredRetConfirmedByItem &&
              Object.keys(retObj.confirmedByItem).some((k) => !Object.hasOwn(filteredRetConfirmedByItem, k))) ||
            (filteredProgressConfirmed &&
              Object.keys(segRes.progress.confirmed).some((k) => !Object.hasOwn(filteredProgressConfirmed, k)))
          );
          const scalarByItemMismatch = Boolean(
            filteredRetConfirmedByItem &&
            typeof retObj?.confirmed === 'number' &&
            Number.isFinite(retObj.confirmed) &&
            retObj.confirmed !== sumConfirmedNumbers(filteredRetConfirmedByItem)
          );
          if (
            checkpoint.attempts === 1 &&
            segRes.effects === FX.CONFIRMED &&
            aggEffects === FX.CONFIRMED &&
            !hadFilteredOutKeys &&
            !scalarByItemMismatch &&
            !hasAggregateDiagnostics &&
            Object.keys(aggDiagnosticReasons).length === 0
          ) {
            return segRes;
          }
          if (
            checkpoint.attempts === 1 &&
            !hadFilteredOutKeys &&
            !scalarByItemMismatch &&
            aggEffects !== FX.UNKNOWN
          ) {
            return buildAggregatedResult({ state: J.OK, returned: ret, clearSolvedBlocker: true });
          }
          let resolvedConfirmed;
          if (
            typeof retObj?.confirmed === 'number' &&
            Object.keys(checkpoint.confirmed).length === 1 &&
            Object.hasOwn(checkpoint.confirmed, 'confirmed')
          ) {
            resolvedConfirmed = checkpoint.confirmed.confirmed;
          } else if (
            primarySegments === 1 &&
            !hadFilteredOutKeys &&
            !scalarByItemMismatch &&
            typeof retObj?.confirmed === 'number' &&
            Number.isFinite(retObj.confirmed) &&
            filteredRetConfirmedByItem
          ) {
            resolvedConfirmed = retObj.confirmed;
          } else if (Object.keys(checkpoint.confirmed).length > 0) {
            resolvedConfirmed = isItemObjective
              ? { ...filterObjectiveConfirmed(checkpoint.confirmed, invocation.playbook, invocation.params, { deduplicate: false }) }
              : { ...checkpoint.confirmed };
          } else if (isItemObjective) {
            resolvedConfirmed = filteredRetConfirmed
              ? { ...filteredRetConfirmed }
              : (typeof retObj?.confirmed === 'number' ? retObj.confirmed : {});
          } else {
            resolvedConfirmed = retObj?.confirmed;
          }
          let sanitizedConfirmedByItem;
          if (filteredRetConfirmedByItem) {
            if (primarySegments > 1 && resolvedConfirmed && typeof resolvedConfirmed === 'object') {
              const mergedByItem: Record<string, number> = {};
              for (const [k, v] of Object.entries(resolvedConfirmed)) {
                if (!GENERIC_ITEM_CONFIRMED_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
                  mergedByItem[k] = v;
                }
              }
              sanitizedConfirmedByItem = mergedByItem;
            } else {
              sanitizedConfirmedByItem = { ...filteredRetConfirmedByItem };
            }
          }
          const finalReturned = retObj && typeof retObj === 'object'
            ? {
                ...retObj,
                confirmed: resolvedConfirmed,
                ...(sanitizedConfirmedByItem !== undefined && { confirmedByItem: sanitizedConfirmedByItem }),
                attempts: checkpoint.attempts,
              }
            : ret;
          return buildAggregatedResult({ state: J.OK, returned: finalReturned, clearSolvedBlocker: true });
        }
        if (isCleanPrimary && segRes.effects === FX.CONFIRMED && !hasObjectiveEvidence) {
          return escalateResult({
            reason: retObj?.reason ?? 'incomplete_objective',
            decision: retObj?.decision,
          });
        }

        const { snapshot, toolSnapshot } = this._safeSnapshots();
        const policy = this.getPolicy?.() ?? {};

        if (segment.isRecovery) {
          if (isResumableReflexPause) {
            nextSegment = segment;
            continue;
          }
          const recoveryStatus = typeof retObj?.status === 'string' ? retObj.status : null;
          const recoverySucceeded =
            segRes.state === J.OK &&
            !segRes.error &&
            recoveryStatus === 'ok' &&
            (segRes.effects === FX.CONFIRMED ||
              (segRes.effects === FX.PARTIAL &&
                hasObjectiveCompletionEvidence({
                  retObj,
                  segRes,
                  checkpoint,
                  objectivePlaybook: segment.playbook,
                  objectiveParams: segment.params,
                  isRecovery: true,
                })));
          if (!recoverySucceeded) {
            if (segment.strategyKey) failedStrategies.add(segment.strategyKey);
            const isDiamondApprovalBlock =
              retObj?.reason === 'diamond_craft_requires_approval' ||
              retObj?.reason === 'diamond_craft_requires_authorization' ||
              (segment.strategyKey === 'sustain:tool' &&
                segment.needsUnauthorizedDiamonds === true &&
                !segment.toolCraftDisabled &&
                segRes.state !== J.ERROR &&
                (!retObj?.reason || !UNRECOVERABLE_REASONS.has(retObj.reason)));
            if (isDiamondApprovalBlock) {
              return escalateResult({
                reason: 'diamond_craft_requires_approval',
                state: J.OK,
              });
            }
            if (recoveryStatus === 'escalate' || segRes.state === J.ERROR) {
              return escalateResult({
                reason: retObj?.reason ?? segRes.error?.code ?? (recoveryStatus === 'escalate' ? 'recovery_escalated' : 'recovery_failed'),
                state: segRes.state === J.ERROR ? J.ERROR : J.OK,
                ...(segRes.state === J.ERROR && segRes.error ? { error: segRes.error } : {}),
                decision: retObj?.decision,
              });
            }
            if (failedStrategies.size >= 2) {
              return escalateResult({
                reason: retObj?.reason ?? segRes.error?.code ?? 'recovery_failed',
                state: J.OK,
                decision: retObj?.decision,
              });
            }
            const altRecovery = tryScheduleRecovery({ ret: retObj, snapshot, toolSnapshot, policy });
            if (altRecovery.scheduled) continue;
            const altReason = altRecovery.reason ?? retObj?.reason ?? segRes.error?.code ?? 'recovery_failed';
            return escalateResult({
              reason: altReason,
              ...(altReason === retObj?.reason ? { decision: retObj?.decision } : {}),
            });
          }

          // Recovery succeeded -> check if another pre-flight condition holds, else resume primary objective book!
          if (needsPreflight) {
            const followUp = tryScheduleRecovery({ snapshot, toolSnapshot, policy });
            if (followUp.action === 'escalate') {
              return escalateResult({ reason: followUp.reason });
            }
            if (followUp.scheduled) continue;
          }
          nextSegment = buildPrimarySegment();
          continue;
        }

        // Resume against the live pose and the unspent objective budgets.
        if (isResumableReflexPause) {
          if (needsPreflight && tryScheduleRecovery().scheduled) continue;
          nextSegment = buildPrimarySegment();
          continue;
        }

        // Primary segment did not finish cleanly -> evaluate Rule 3 + Rule 4!
        const curSegSig = buildSegmentLoopSignature({
          playbook: segment.playbook,
          params: segment.params,
          snapshot: postSnap ?? snapshot,
          worldRev: postWorldRev,
          retObj,
          bookState: primaryCheckpoint.bookState,
        });
        const madeProgress = Boolean(
          segHostVerified ||
          segStats.segConfirmedGain > 0 ||
          segStats.segRemainingDropped
        );
        if (madeProgress) {
          this._clearStall({
            playbook: segment.playbook,
            params: segment.params,
            snapshot: postSnap ?? snapshot,
            worldRev: postWorldRev,
          });
        }
        const hasHardBlocker = Boolean(
          aggEffects === FX.UNKNOWN ||
          segRes.effects === FX.UNKNOWN ||
          aggUnconfirmed.length > 0 ||
          segRes.state !== J.OK ||
          Boolean(segRes.error) ||
          segStats.unbackedZeroRemaining ||
          (typeof retObj?.reason === 'string' && UNRECOVERABLE_REASONS.has(retObj.reason))
        );
        const stallReason = retObj?.reason ?? segRes.error?.code ?? 'blocked';
        const stallEntry = !madeProgress
          ? this._recordStall({
              playbook: segment.playbook,
              params: segment.params,
              snapshot: postSnap ?? snapshot,
              worldRev: postWorldRev,
              reason: stallReason,
            })
          : null;
        if (stallEntry?.stalled) {
          return escalateResult({
            reason: 'stall_deferred',
            decision: `Target stalled ${stallEntry.count}x (${stallReason}) with unchanged inventory/world; defer and switch strategy.`,
            stall: {
              fingerprint: stallEntry.fingerprint,
              targetKey: stallEntry.targetKey,
              count: stallEntry.count,
              underlyingReason: stallReason,
              deferred: true,
              deferredUntil: stallEntry.deferredUntil,
            },
          });
        }
        const isRepeatedZeroProgressLoop = Boolean(
          !madeProgress &&
          prevZeroProgressPrimarySig !== null &&
          curSegSig === prevZeroProgressPrimarySig
        );

        const evalRes = tryScheduleRecovery({ ret: retObj, snapshot, toolSnapshot, policy, apply: false });

        const requestedContinuation = retStatus === 'checkpoint' || retObj?.continue === true;
        const isContinuation = segRes.effects === FX.PARTIAL
          ? segHostVerified || stockGoal && segStats.segConfirmedGain > 0 : requestedContinuation;
        if (isContinuation && !hasHardBlocker && evalRes.action === 'none') {
          if (isRepeatedZeroProgressLoop) {
            return escalateResult({ reason: 'zero_progress_loop', decision: retObj?.decision });
          }
          prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;
          nextSegment = buildPrimarySegment();
          continue;
        }
        prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;

        // Rule 4: if primary book already failed across 2 distinct recovery strategies without progress -> escalate!
        if (failedStrategies.size >= 2) {
          return escalateResult({
            reason: retObj?.reason ?? segRes.error?.code ?? 'two_strategies_exhausted',
            decision: retObj?.decision,
          });
        }

        if (evalRes.action === 'recover') {
          attemptedStrategies.add(evalRes.strategyKey);
          if (evalRes.isToolCraft) sustainCraftCount++;
          nextSegment = evalRes.segment;
          continue;
        }

        if (evalRes.action === 'escalate') {
          const keepPlaybookDecision =
            evalRes.reason === retObj?.reason ||
            evalRes.reason === 'playbook_escalated';
          return escalateResult({
            reason: evalRes.reason,
            ...(keepPlaybookDecision ? { decision: retObj?.decision } : {}),
          });
        }

        // A partial without a proved residual or a viable recovery rule still needs a decision.
        return escalateResult({
          reason: segRes.error?.code ?? (segRes.effects === FX.PARTIAL && (!retObj?.reason || retObj.reason === 'budget_slice')
            ? 'partial_unresolved' : retObj?.reason) ?? (segRes.state === J.ERROR ? 'segment_error' : 'unrecoverable_blocker'),
          state: segRes.state === J.ERROR ? J.ERROR : J.OK,
          error: segRes.state === J.ERROR ? segRes.error : null,
          decision: retObj?.decision,
        });
      }

      return escalateResult({ reason: 'max_segments_reached' });
      } finally {
        clearTimeout(missionTimer);
        if (this._activeMission === activeEntry) this._activeMission = null;
      }
    })();

    return {
      get pid() { return currentHandle?.pid ?? null; },
      done,
      softYield: (opts: Record<string, any> = {}) => {
        if (!stopping && !softYielded) {
          softYielded = true;
          clearTimeout(missionTimer);
          for (const listener of [...softYieldListeners]) listener(opts);
        }
        return done;
      },
      stop: () => {
        if (!stopping) {
          stopping = true;
          clearTimeout(missionTimer);
          for (const listener of [...stopListeners]) listener();
          currentHandle?.stop?.();
        }
        return done;
      },
    };
  }
}

