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
  journeyEditDefaults,
  mergeEffects,
  normalizeError,
  toCellKey,
} from '../contracts/index.js';
import { DiagnosticLedger, classifyDiagnosticRow, readDiagnosticRows } from '../runner/index.js';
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
  onOverrideLoaded: ((details: Array<{ name: string; path: string; sha256: string }>) => void) | null;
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
    onOverrideLoaded = null,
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
    onOverrideLoaded?: ((details: Array<{ name: string; path: string; sha256: string }>) => void) | null;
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
      ...(this.onOverrideLoaded && { onOverrideLoaded: this.onOverrideLoaded }),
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
      ...(this.onOverrideLoaded && { onOverrideLoaded: this.onOverrideLoaded }),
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

  _recordMissionUnconfirmed(ms: any, items: any) {
    if (items === undefined || items === null) return;
    const list = Array.isArray(items) ? items : [items];
    for (const item of list) {
      const k = JSON.stringify(item);
      if (!ms.unconfirmedSeen.has(k)) {
        ms.unconfirmedSeen.add(k);
        if (ms.aggUnconfirmed.length < 8) ms.aggUnconfirmed.push(item);
        if (ms.checkpoint.uncertain.length < 8) ms.checkpoint.uncertain.push(item);
      }
    }
  }

  _buildMissionAggregatedResult(
    ms: any,
    { state, error, returned, clearSolvedBlocker = false }: { state?: any; error?: any; returned?: any; clearSolvedBlocker?: boolean } = {}
  ): Record<string, any> {
    const stderr = ms.aggLedger.render();
    const truncated = {
      stdout_chars: ms.aggStdoutOmitted,
      stdout_lines: ms.aggStdoutLines,
      stderr_chars: ms.aggStderrCharsTruncated + ms.aggLedger.chars,
      stderr_records: ms.aggStderrRecordsTruncated + ms.aggLedger.omitted,
      returned_chars: ms.aggReturnedCharsTruncated,
    };
    const hasDiagnosticReasons = Object.keys(ms.aggDiagnosticReasons).length > 0;
    const hasProgress =
      Object.keys(ms.checkpoint.confirmed).length > 0 ||
      ms.checkpoint.remaining !== undefined ||
      (!clearSolvedBlocker && ms.aggFirstBlocker) ||
      ms.aggUnconfirmed.length > 0 ||
      hasDiagnosticReasons;
    const progressSummary = hasProgress
      ? {
          ...(Object.keys(ms.checkpoint.confirmed).length && { confirmed: { ...ms.checkpoint.confirmed } }),
          ...(ms.checkpoint.remaining !== undefined && { remaining: ms.checkpoint.remaining }),
          ...(!clearSolvedBlocker && ms.aggFirstBlocker && { first_blocker: ms.aggFirstBlocker }),
          ...(ms.aggUnconfirmed.length && {
            unconfirmed: [...ms.aggUnconfirmed],
            unconfirmed_count: ms.unconfirmedSeen.size,
          }),
          ...(ms.lastSegProgress?.recovered_blocked && {
            recovered_blocked: { ...ms.lastSegProgress.recovered_blocked },
          }),
          ...(hasDiagnosticReasons && { diagnostic_reasons: { ...ms.aggDiagnosticReasons } }),
        }
      : null;

    const out = {
      state,
      ...(error && { error }),
      elapsed_ms: Math.round(performance.now() - ms.startMono),
      api_calls: ms.aggApiCalls,
      effects: ms.aggEffects,
      stdout: ms.aggStdout,
      stderr,
      returned: returned === undefined ? null : returned,
      truncated,
    };
    return Object.defineProperties(out, {
      phases: { value: ms.aggPhases },
      compactEligible: { value: ms.aggCompactEligible },
      progress: { value: progressSummary ?? ms.lastSegProgress },
      stderrRows: { value: ms.aggLedger.records() },
    });
  }

  _resolveEscalationErrorCode(aggEffects: string, reason: any): string {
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
  }

  _escalateMissionResult(
    ms: any,
    { reason, state = J.ERROR, error = null, decision, stall = null, readiness, deficits, blocker }: { reason?: any; state?: string; error?: any; decision?: any; stall?: any; readiness?: any; deficits?: any; blocker?: any } = {}
  ): Record<string, any> {
    ms.aggCompactEligible = false;
    const resolvedState = state === J.OK ? J.ERROR : state;
    const resolvedCode = error?.code && !(error.code === E.UNCONFIRMED_EFFECT && ms.aggEffects !== FX.UNKNOWN)
      ? error.code
      : this._resolveEscalationErrorCode(ms.aggEffects, reason);
    const resolvedError = error && !(error.code === E.UNCONFIRMED_EFFECT && ms.aggEffects !== FX.UNKNOWN)
      ? error
      : normalizeError(new ContractError(
          resolvedCode,
          `Playbook "${ms.invocation.playbook}" blocked: ${String(reason ?? 'unrecoverable_blocker')}`,
          { details: { playbook: ms.invocation.playbook, reason: String(reason ?? 'unrecoverable_blocker') } }
        ));
    const receipt = buildCompactEscalationReceipt({
      playbook: ms.invocation.playbook,
      checkpoint: ms.checkpoint,
      confirmed: ms.checkpoint.confirmed,
      remaining: ms.checkpoint.remaining,
      reason,
      attempts: ms.checkpoint.attempts,
      decision: decision !== undefined ? decision : suggestEscalationDecision(reason),
      readiness: readiness !== undefined ? readiness : ms.lastSegRetObj?.readiness,
      deficits: deficits !== undefined ? deficits : ms.lastSegRetObj?.deficits,
      blocker: blocker !== undefined ? blocker : (ms.lastSegRetObj?.blocker ?? ms.aggFirstBlocker),
    });
    if (stall) receipt.stall = stall;
    return this._buildMissionAggregatedResult(ms, {
      state: resolvedState,
      error: resolvedError,
      returned: receipt,
      clearSolvedBlocker: false,
    });
  }

  _buildMissionStoppedResult(ms: any, segRes: any = null) {
    return this._buildMissionAggregatedResult(ms, {
      state: J.STOPPED,
      returned:
        !segRes || ms.checkpoint.attempts === 1
          ? (segRes ? segRes.returned : ms.primaryCheckpoint.confirmed)
          : {
              status: 'stopped',
              playbook: ms.invocation.playbook,
              confirmed: { ...ms.primaryCheckpoint.confirmed },
              ...(ms.primaryCheckpoint.remaining !== undefined && { remaining: ms.primaryCheckpoint.remaining }),
              attempts: ms.checkpoint.attempts,
            },
    });
  }

  _checkMissionBoundaryGates(ms: any, check: any = ms.checkAdmission): { halt: boolean; result?: any } {
    if (ms.stopping || ms.softYielded) {
      return { halt: true, result: this._buildMissionStoppedResult(ms) };
    }
    try {
      check?.();
    } catch (err) {
      const norm = normalizeError(err);
      if (ms.aggEffects === FX.UNKNOWN || ms.aggUnconfirmed.length > 0) {
        return { halt: true, result: this._escalateMissionResult(ms, { reason: norm.code ?? 'admission_aborted', state: J.ERROR, error: norm }) };
      }
      return { halt: true, result: this._buildMissionAggregatedResult(ms, { state: J.ERROR, error: norm, returned: null }) };
    }
    if (ms.timedOut || performance.now() >= ms.missionDeadlineMono) {
      ms.timedOut = true;
      const err = normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.'));
      if (ms.aggEffects === FX.UNKNOWN || ms.aggUnconfirmed.length > 0) {
        return { halt: true, result: this._escalateMissionResult(ms, { reason: E.TIMEOUT, state: J.ERROR, error: err }) };
      }
      return { halt: true, result: this._buildMissionAggregatedResult(ms, { state: J.ERROR, error: err, returned: null }) };
    }
    return { halt: false };
  }

  _refreshMissionStock(ms: any) {
    if (!ms.stockGoal) return;
    const counts = objectiveInventory(this.getBody(), ms.invocation.playbook, ms.invocation.params);
    const confirmed = refreshPlanStock(ms.objectiveState, ms.stockGoal, counts);
    for (const key of Object.keys(ms.primaryCheckpoint.confirmed)) delete ms.primaryCheckpoint.confirmed[key];
    Object.assign(ms.primaryCheckpoint.confirmed, confirmed);
    ms.primaryCheckpoint.remaining = ms.objectiveState.remaining;
    if (ms.invocation.playbook === 'gather') {
      const baseline = ms.objectiveState.inventoryBaseline;
      ms.primaryCheckpoint.bookState = {
        ...ms.primaryCheckpoint.bookState,
        blocksBrokenUsed: ms.objectiveState.spentEdits.broken,
        blocksPlacedUsed: ms.objectiveState.spentEdits.placed,
        ...(ms.stockGoal.byItem
          ? { quotaBaseline: Object.fromEntries(Object.keys(ms.stockGoal.byItem).map(item => [item, baseline[item] ?? 0])) }
          : { inventoryBaseline: sumConfirmedNumbers(baseline) }),
      };
    }
  }

  _buildPrimaryMissionSegment(ms: any) {
    const params = cloneJsonSafe(ms.invocation.params ?? {});
    const origNetGain = ms.primaryCheckpoint.objective.params?.net_gain;
    const origCount = ms.primaryCheckpoint.objective.params?.count;
    if (
      typeof origNetGain === 'number' &&
      typeof ms.primaryCheckpoint.remaining === 'number' &&
      ms.primaryCheckpoint.remaining > 0 &&
      ms.primaryCheckpoint.remaining <= origNetGain
    ) {
      params.net_gain = ms.primaryCheckpoint.remaining;
    } else if (
      origNetGain === undefined &&
      typeof origCount === 'number' &&
      typeof ms.primaryCheckpoint.remaining === 'number' &&
      ms.primaryCheckpoint.remaining > 0 &&
      ms.primaryCheckpoint.remaining <= origCount
    ) {
      params.count = ms.primaryCheckpoint.remaining;
    }
    if (ms.stockGoal?.transferMode && !ms.stockGoal.absolute && ms.objectiveState.remaining > 0) {
      delete params.item;
      delete params.count;
      params.items = Object.entries(ms.objectiveState.remainingByItem)
        .filter(([, count]) => (count as number) > 0).map(([item, count]) => ({ item, count }));
    }
    if (ms.invocation.playbook === 'travel') {
      const defaults = journeyEditDefaults(params.intent) as Record<string, any>;
      for (const [limit, edit] of [['maxBreak', 'broken'], ['maxPlace', 'placed']]) {
        const spent = ms.primaryCheckpoint.spentEdits[edit];
        if (spent > 0) params[limit] = Math.max(0, (params[limit] ?? (params.route === 'safe' ? 0 : defaults[limit])) - spent);
      }
    }
    const origMaxBreakBudget = ms.primaryCheckpoint.objective.params?.maxBreakBudget;
    if (typeof origMaxBreakBudget === 'number' && Number.isFinite(origMaxBreakBudget)) {
      params.maxBreakBudget = Math.floor(origMaxBreakBudget);
    }
    return {
      playbook: ms.invocation.playbook,
      params,
      ...(ms.invocation.version !== undefined && { version: ms.invocation.version }),
      isRecovery: false,
    };
  }

  _completeMissionStock(ms: any, retObj: Record<string, any> = {}) {
    ms.onVerified?.();
    if (ms.aggEffects === FX.PARTIAL && ms.aggUnconfirmed.length === 0 && !ms.objectiveState?.unresolvedDispatch) {
      ms.aggEffects = FX.CONFIRMED;
    }
    const { reason, decision, continue: more, escalation, ...fields } = retObj;
    const confirmedByItem = { ...ms.primaryCheckpoint.confirmed };
    const confirmed = typeof retObj.confirmed === 'object' && retObj.confirmed !== null
      ? confirmedByItem : sumConfirmedNumbers(confirmedByItem);
    return this._buildMissionAggregatedResult(ms, {
      state: J.OK,
      clearSolvedBlocker: true,
      returned: {
        ...fields,
        status: 'ok',
        playbook: ms.invocation.playbook,
        remaining: 0,
        confirmed,
        confirmedByItem,
        attempts: ms.checkpoint.attempts,
        ...(ms.objectiveState.remainingByItem && { remainingByItem: { ...ms.objectiveState.remainingByItem } }),
      },
    });
  }

  _tryScheduleMissionRecovery(
    ms: any,
    { ret = null, snapshot, toolSnapshot, policy, apply = true }: { ret?: any; snapshot?: any; toolSnapshot?: any; policy?: any; apply?: boolean } = {}
  ): Record<string, any> {
    const snaps = snapshot !== undefined || toolSnapshot !== undefined ? { snapshot, toolSnapshot } : this._safeSnapshots();
    const evalRes = this._evaluateRecoveryRule({
      objectivePlaybook: ms.invocation.playbook,
      objectiveParams: ms.invocation.params,
      ret,
      snapshot: snaps.snapshot,
      toolSnapshot: snaps.toolSnapshot,
      policy: policy ?? (this.getPolicy?.() ?? {}),
      attemptedStrategies: ms.attemptedStrategies,
      failedStrategies: ms.failedStrategies,
      sustainCraftCount: ms.sustainCraftCount,
    });
    const canSchedule = apply && evalRes.action === 'recover';
    if (canSchedule) {
      ms.attemptedStrategies.add(evalRes.strategyKey);
      if (evalRes.isToolCraft) ms.sustainCraftCount++;
      ms.nextSegment = evalRes.segment;
    }
    return { ...evalRes, scheduled: canSchedule };
  }

  /**
   * Segment execution helper: launches a single bounded playbook segment and wires cancellation/yield hooks.
   */
  async _runMissionSegment(ms: any, segment: any, { onDispatchOutcome }: { onDispatchOutcome?: any } = {}): Promise<any> {
    const remainingWallMs = ms.missionDeadlineMono - performance.now();
    if (ms.stopping || ms.softYielded) {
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
    const { snapshot } = this._safeSnapshots();
    const policy = this.getPolicy?.() ?? {};
    let handle;
    try {
      handle = this._launchSegment({
        segment,
        checkpoint: ms.checkpoint,
        primaryCheckpoint: ms.primaryCheckpoint,
        overrideDir: ms.overrideDir,
        dispatch: ms.dispatch,
        policy,
        snapshot,
        wallMs: remainingWallMs,
        onDispatchOutcome,
        getTactical: ms.getTactical,
        captureReceipt: ms.captureReceipt,
        missionGate: {
          isStopping: () => ms.stopping,
          isSoftYielded: () => ms.softYielded,
          isTimedOut: () => ms.timedOut,
          markTimedOut: () => { ms.timedOut = true; },
          deadlineMono: ms.missionDeadlineMono,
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
    ms.currentHandle = handle;
    const onStop = () => handle.stop?.();
    const onSoftYield = (opts: any) => (typeof handle.softYield === 'function' ? handle.softYield(opts) : handle.stop?.());
    ms.stopListeners.add(onStop);
    ms.softYieldListeners.add(onSoftYield);
    if (ms.stopping || ms.timedOut) onStop();
    else if (ms.softYielded) onSoftYield({ reason: 'owner_query_yield' });
    let segRes;
    try {
      segRes = await Promise.resolve(handle.done).catch((err) => ({
        state: ms.stopping || ms.softYielded ? J.STOPPED : J.ERROR,
        error: normalizeError(err),
        effects: FX.UNKNOWN,
        ...(err?.phases ? { phases: err.phases } : {}),
      }));
    } finally {
      ms.stopListeners.delete(onStop);
      ms.softYieldListeners.delete(onSoftYield);
      if (ms.currentHandle === handle) ms.currentHandle = null;
    }
    ms.onRunnerPhases?.(segRes.phases);
    return segRes;
  }

  /**
   * Result aggregation helper: merges segment counters, diagnostics, effects, and confirmed checkpoint progress.
   */
  _mergeMissionSegmentOutput(
    ms: any,
    segment: any,
    segRes: any,
    { hostVerifiedProgress = false, postSnap = null }: { hostVerifiedProgress?: boolean; postSnap?: any } = {}
  ) {
    ms.aggApiCalls += segRes.api_calls ?? 0;
    ms.aggEffects = mergeEffects(ms.aggEffects, segRes.effects);

    const segPhases = segRes.phases;
    if (segPhases) {
      if (!ms.firstForkRecorded) {
        ms.firstForkRecorded = true;
        if (segPhases.fork_to_ready_ms !== undefined) ms.aggPhases.fork_to_ready_ms = segPhases.fork_to_ready_ms;
        if (segPhases.first_rpc_ms !== undefined) ms.aggPhases.first_rpc_ms = segPhases.first_rpc_ms;
        if (segPhases.prewarm_outcome !== undefined) ms.aggPhases.prewarm_outcome = segPhases.prewarm_outcome;
      }
      if (Array.isArray(segPhases.action_gaps_ms)) {
        ms.aggPhases.action_gaps_ms.push(...segPhases.action_gaps_ms);
      }
    }

    const outJoin = appendBoundedStdout(ms.aggStdout, segRes.stdout);
    ms.aggStdout = outJoin.stdout;
    ms.aggStdoutOmitted += (segRes.truncated?.stdout_chars ?? 0) + outJoin.omitted;
    ms.aggStdoutLines += segRes.truncated?.stdout_lines ?? 0;
    ms.aggStderrCharsTruncated += segRes.truncated?.stderr_chars ?? 0;
    ms.aggStderrRecordsTruncated += segRes.truncated?.stderr_records ?? 0;
    ms.aggReturnedCharsTruncated += segRes.truncated?.returned_chars ?? 0;

    const stderrMerge = appendSegmentDiagnostics(ms.aggLedger, segRes, ms.aggDiagnosticReasons);
    ms.hasAggregateDiagnostics ||= stderrMerge.hasDiagnostic;
    const segHasRecoverableDiagnostic = stderrMerge.hasSoftDiagnostic || Boolean(segRes.progress?.recovered_blocked);
    const segOnlyRecoverablePartial = Boolean(
      segRes.state === J.OK &&
      !segRes.error &&
      segRes.effects !== FX.UNKNOWN &&
      ms.aggEffects !== FX.UNKNOWN &&
      ms.aggUnconfirmed.length === 0 &&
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
      ms.aggStdoutOmitted > 0 ||
      ms.aggStdoutLines > 0 ||
      ms.aggStderrCharsTruncated > 0 ||
      ms.aggStderrRecordsTruncated > 0 ||
      ms.aggLedger.omitted > 0 || ms.aggLedger.chars > 0 ||
      ms.aggReturnedCharsTruncated > 0
    ) {
      ms.aggCompactEligible = false;
    }

    const ret = segRes.returned;
    const retObj = ret && typeof ret === 'object' && !Array.isArray(ret) ? ret : null;
    let segConfirmedGain = 0;
    let segRemainingDropped = false;
    let unbackedZeroRemaining = false;

    if (!segment.isRecovery) {
      ms.primarySegments += 1;
      const prevProgressScore = ms.lastProgressScore;
      const objectiveParams = segment.params
        ? { ...(ms.primaryCheckpoint.objective.params ?? {}), ...segment.params }
        : ms.primaryCheckpoint.objective.params;
      if (!ms.stockGoal) {
        const extractedConfirmed = extractObjectiveConfirmed(segRes, retObj, ms.invocation.playbook, objectiveParams);
        mergeObjectiveCheckpointConfirmed(ms.primaryCheckpoint.confirmed, extractedConfirmed, ms.invocation.playbook);
      }

      const progressScore = sumConfirmedNumbers(ms.primaryCheckpoint.confirmed);
      segConfirmedGain = Math.max(0, progressScore - prevProgressScore);
      const reqCheck = ms.primaryCheckpoint.objective.playbook
        ? resolveObjectiveRequirements(ms.primaryCheckpoint.objective.playbook, objectiveParams)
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
          (ms.primaryCheckpoint.objective.playbook === 'gather' &&
            typeof objectiveParams?.target === 'number' &&
            Number.isFinite(retObj?.checkpoint?.initialCount) &&
            retObj.checkpoint.initialCount >= objectiveParams.target)
        )
      );

      if (!ms.stockGoal && !unbackedZeroRemaining) {
        if (retObj?.remaining !== undefined) {
          ms.primaryCheckpoint.remaining = retObj.remaining;
        } else if (segRes.progress?.remaining !== undefined) {
          ms.primaryCheckpoint.remaining = segRes.progress.remaining;
        } else if (typeof ms.primaryCheckpoint.objective.params?.net_gain === 'number') {
          ms.primaryCheckpoint.remaining = Math.max(0, ms.primaryCheckpoint.objective.params.net_gain - progressScore);
        }
      }

      const incomingBookState = retObj?.checkpoint?.bookState ?? retObj?.bookState;
      if (incomingBookState && typeof incomingBookState === 'object' && !Array.isArray(incomingBookState)) {
        const sanitized = sanitizeBookState(incomingBookState, ms.primaryCheckpoint.bookState);
        if (sanitized) ms.primaryCheckpoint.bookState = sanitized;
        if (ms.primaryCheckpoint.objective.playbook === 'gather' && Array.isArray(sanitized?.failedClusters) && sanitized.failedClusters.length) {
          const liveBody = this.getBody?.();
          const dim = postSnap?.dimension ?? liveBody?.snapshot?.()?.dimension ?? liveBody?.dimension?.() ?? liveBody?.worldDimension ?? 'overworld';
          this._recordFailedClusters(dim, sanitized.failedClusters);
        }
      }

      segRemainingDropped =
        !unbackedZeroRemaining &&
        typeof ms.lastRemaining === 'number' &&
        typeof ms.primaryCheckpoint.remaining === 'number' &&
        ms.primaryCheckpoint.remaining < ms.lastRemaining;
      if (progressScore > ms.lastProgressScore || segRemainingDropped || hostVerifiedProgress) {
        ms.lastProgressScore = Math.max(ms.lastProgressScore, progressScore);
        ms.lastRemaining = ms.primaryCheckpoint.remaining;
        ms.attemptedStrategies.clear();
        ms.failedStrategies.clear();
      }
      if (segRes.progress) ms.lastSegProgress = segRes.progress;
    }

    this._recordMissionUnconfirmed(ms, segRes.progress?.unconfirmed);
    this._recordMissionUnconfirmed(ms, retObj?.unconfirmed);
    if (segRes.progress?.first_blocker && !ms.aggFirstBlocker) {
      ms.aggFirstBlocker = segRes.progress.first_blocker;
    }
    return { segConfirmedGain, segRemainingDropped, unbackedZeroRemaining };
  }

  /**
   * Result aggregation helper for clean primary completion with item-objective confirmation filtering.
   */
  _handleCleanPrimaryCompletion(ms: any, segRes: any, ret: any, retObj: any, segDispatchUnknown: boolean) {
    if (ms.aggEffects !== FX.UNKNOWN) ms.onVerified?.();
    if (ms.aggEffects === FX.PARTIAL && ms.aggUnconfirmed.length === 0 && !segDispatchUnknown && !ms.objectiveState?.unresolvedDispatch) {
      ms.aggEffects = FX.CONFIRMED;
    }
    const isItemObjective = Boolean(ms.invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(ms.invocation.playbook));
    const filteredRetConfirmed =
      isItemObjective &&
      retObj?.confirmed &&
      typeof retObj.confirmed === 'object' &&
      !Array.isArray(retObj.confirmed)
        ? filterObjectiveConfirmed(retObj.confirmed, ms.invocation.playbook, ms.invocation.params)
        : null;
    const hasRetConfirmedByItem = Boolean(
      (!retObj?.confirmed || typeof retObj.confirmed !== 'object' || Array.isArray(retObj.confirmed)) &&
      retObj?.confirmedByItem &&
      typeof retObj.confirmedByItem === 'object' &&
      !Array.isArray(retObj.confirmedByItem)
    );
    const filteredRetConfirmedByItem =
      isItemObjective && hasRetConfirmedByItem
        ? filterObjectiveConfirmed(retObj.confirmedByItem, ms.invocation.playbook, ms.invocation.params)
        : null;
    const filteredProgressConfirmed =
      isItemObjective &&
      segRes.progress?.confirmed &&
      typeof segRes.progress.confirmed === 'object' &&
      !Array.isArray(segRes.progress.confirmed)
        ? filterObjectiveConfirmed(segRes.progress.confirmed, ms.invocation.playbook, ms.invocation.params)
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
      ms.checkpoint.attempts === 1 &&
      segRes.effects === FX.CONFIRMED &&
      ms.aggEffects === FX.CONFIRMED &&
      !hadFilteredOutKeys &&
      !scalarByItemMismatch &&
      !ms.hasAggregateDiagnostics &&
      Object.keys(ms.aggDiagnosticReasons).length === 0
    ) {
      return segRes;
    }
    if (
      ms.checkpoint.attempts === 1 &&
      !hadFilteredOutKeys &&
      !scalarByItemMismatch &&
      ms.aggEffects !== FX.UNKNOWN
    ) {
      return this._buildMissionAggregatedResult(ms, { state: J.OK, returned: ret, clearSolvedBlocker: true });
    }
    let resolvedConfirmed;
    if (
      typeof retObj?.confirmed === 'number' &&
      Object.keys(ms.checkpoint.confirmed).length === 1 &&
      Object.hasOwn(ms.checkpoint.confirmed, 'confirmed')
    ) {
      resolvedConfirmed = ms.checkpoint.confirmed.confirmed;
    } else if (
      ms.primarySegments === 1 &&
      !hadFilteredOutKeys &&
      !scalarByItemMismatch &&
      typeof retObj?.confirmed === 'number' &&
      Number.isFinite(retObj.confirmed) &&
      filteredRetConfirmedByItem
    ) {
      resolvedConfirmed = retObj.confirmed;
    } else if (Object.keys(ms.checkpoint.confirmed).length > 0) {
      resolvedConfirmed = isItemObjective
        ? { ...filterObjectiveConfirmed(ms.checkpoint.confirmed, ms.invocation.playbook, ms.invocation.params, { deduplicate: false }) }
        : { ...ms.checkpoint.confirmed };
    } else if (isItemObjective) {
      resolvedConfirmed = filteredRetConfirmed
        ? { ...filteredRetConfirmed }
        : (typeof retObj?.confirmed === 'number' ? retObj.confirmed : {});
    } else {
      resolvedConfirmed = retObj?.confirmed;
    }
    let sanitizedConfirmedByItem;
    if (filteredRetConfirmedByItem) {
      if (ms.primarySegments > 1 && resolvedConfirmed && typeof resolvedConfirmed === 'object') {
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
          attempts: ms.checkpoint.attempts,
        }
      : ret;
    return this._buildMissionAggregatedResult(ms, { state: J.OK, returned: finalReturned, clearSolvedBlocker: true });
  }

  /**
   * Failure recovery helper for recovery-segment outcomes. Returns `{ done: true, result }` or `{ done: false }`.
   */
  _handleRecoverySegmentOutcome(
    ms: any,
    segment: any,
    segRes: any,
    retObj: any,
    isResumableReflexPause: boolean,
    snaps: { snapshot: any; toolSnapshot: any },
    policy: any
  ): { done: boolean; result?: any } {
    if (isResumableReflexPause) {
      ms.nextSegment = segment;
      return { done: false };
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
            checkpoint: ms.checkpoint,
            objectivePlaybook: segment.playbook,
            objectiveParams: segment.params,
            isRecovery: true,
          })));
    if (!recoverySucceeded) {
      if (segment.strategyKey) ms.failedStrategies.add(segment.strategyKey);
      const isDiamondApprovalBlock =
        retObj?.reason === 'diamond_craft_requires_approval' ||
        retObj?.reason === 'diamond_craft_requires_authorization' ||
        (segment.strategyKey === 'sustain:tool' &&
          segment.needsUnauthorizedDiamonds === true &&
          !segment.toolCraftDisabled &&
          segRes.state !== J.ERROR &&
          (!retObj?.reason || !UNRECOVERABLE_REASONS.has(retObj.reason)));
      if (isDiamondApprovalBlock) {
        return { done: true, result: this._escalateMissionResult(ms, { reason: 'diamond_craft_requires_approval', state: J.OK }) };
      }
      if (recoveryStatus === 'escalate' || segRes.state === J.ERROR) {
        return {
          done: true,
          result: this._escalateMissionResult(ms, {
            reason: retObj?.reason ?? segRes.error?.code ?? (recoveryStatus === 'escalate' ? 'recovery_escalated' : 'recovery_failed'),
            state: segRes.state === J.ERROR ? J.ERROR : J.OK,
            ...(segRes.state === J.ERROR && segRes.error ? { error: segRes.error } : {}),
            decision: retObj?.decision,
          }),
        };
      }
      if (ms.failedStrategies.size >= 2) {
        return {
          done: true,
          result: this._escalateMissionResult(ms, {
            reason: retObj?.reason ?? segRes.error?.code ?? 'recovery_failed',
            state: J.OK,
            decision: retObj?.decision,
          }),
        };
      }
      const altRecovery = this._tryScheduleMissionRecovery(ms, { ret: retObj, snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy });
      if (altRecovery.scheduled) return { done: false };
      const altReason = altRecovery.reason ?? retObj?.reason ?? segRes.error?.code ?? 'recovery_failed';
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: altReason,
          ...(altReason === retObj?.reason ? { decision: retObj?.decision } : {}),
        }),
      };
    }

    if (ms.needsPreflight) {
      const followUp = this._tryScheduleMissionRecovery(ms, { snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy });
      if (followUp.action === 'escalate') {
        return { done: true, result: this._escalateMissionResult(ms, { reason: followUp.reason }) };
      }
      if (followUp.scheduled) return { done: false };
    }
    ms.nextSegment = this._buildPrimaryMissionSegment(ms);
    return { done: false };
  }

  /**
   * Failure recovery & stall backoff helper for incomplete primary segments.
   */
  _handlePrimaryRecoveryAndBackoff(
    ms: any,
    segment: any,
    segRes: any,
    retObj: any,
    retStatus: string | null,
    segStats: any,
    segHostVerified: boolean,
    postSnap: any,
    postWorldRev: number,
    snaps: { snapshot: any; toolSnapshot: any },
    policy: any
  ): { done: boolean; result?: any } {
    const curSegSig = buildSegmentLoopSignature({
      playbook: segment.playbook,
      params: segment.params,
      snapshot: postSnap ?? snaps.snapshot,
      worldRev: postWorldRev,
      retObj,
      bookState: ms.primaryCheckpoint.bookState,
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
        snapshot: postSnap ?? snaps.snapshot,
        worldRev: postWorldRev,
      });
    }
    const hasHardBlocker = Boolean(
      ms.aggEffects === FX.UNKNOWN ||
      segRes.effects === FX.UNKNOWN ||
      ms.aggUnconfirmed.length > 0 ||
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
          snapshot: postSnap ?? snaps.snapshot,
          worldRev: postWorldRev,
          reason: stallReason,
        })
      : null;
    if (stallEntry?.stalled) {
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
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
        }),
      };
    }
    const isRepeatedZeroProgressLoop = Boolean(
      !madeProgress &&
      ms.prevZeroProgressPrimarySig !== null &&
      curSegSig === ms.prevZeroProgressPrimarySig
    );

    const evalRes = this._tryScheduleMissionRecovery(ms, { ret: retObj, snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy, apply: false });

    const requestedContinuation = retStatus === 'checkpoint' || retObj?.continue === true;
    const isContinuation = segRes.effects === FX.PARTIAL
      ? segHostVerified || (ms.stockGoal && segStats.segConfirmedGain > 0) : requestedContinuation;
    if (isContinuation && !hasHardBlocker && evalRes.action === 'none') {
      if (isRepeatedZeroProgressLoop) {
        return { done: true, result: this._escalateMissionResult(ms, { reason: 'zero_progress_loop', decision: retObj?.decision }) };
      }
      ms.prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;
      ms.nextSegment = this._buildPrimaryMissionSegment(ms);
      return { done: false };
    }
    ms.prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;

    if (ms.failedStrategies.size >= 2) {
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: retObj?.reason ?? segRes.error?.code ?? 'two_strategies_exhausted',
          decision: retObj?.decision,
        }),
      };
    }

    if (evalRes.action === 'recover') {
      ms.attemptedStrategies.add(evalRes.strategyKey);
      if (evalRes.isToolCraft) ms.sustainCraftCount++;
      ms.nextSegment = evalRes.segment;
      return { done: false };
    }

    if (evalRes.action === 'escalate') {
      const keepPlaybookDecision =
        evalRes.reason === retObj?.reason ||
        evalRes.reason === 'playbook_escalated';
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: evalRes.reason,
          ...(keepPlaybookDecision ? { decision: retObj?.decision } : {}),
        }),
      };
    }

    return {
      done: true,
      result: this._escalateMissionResult(ms, {
        reason: segRes.error?.code ?? (segRes.effects === FX.PARTIAL && (!retObj?.reason || retObj.reason === 'budget_slice')
          ? 'partial_unresolved' : retObj?.reason) ?? (segRes.state === J.ERROR ? 'segment_error' : 'unrecoverable_blocker'),
        state: segRes.state === J.ERROR ? J.ERROR : J.OK,
        error: segRes.state === J.ERROR ? segRes.error : null,
        decision: retObj?.decision,
      }),
    };
  }

  _initMissionState(
    invocation: any,
    {
      dispatch,
      checkAdmission,
      waitForResume,
      plan,
      objectiveState,
      getTactical,
      onRunnerPhases,
      onVerified,
    }: {
      dispatch?: any;
      checkAdmission?: any;
      waitForResume?: any;
      plan?: any;
      objectiveState?: any;
      getTactical?: any;
      onRunnerPhases?: any;
      onVerified?: any;
    },
  ) {
    const startMono = performance.now();
    const missionDeadlineMono = Math.min(startMono + this.wallMs, plan?.deadlineMono ?? Infinity);
    const overrideDir = invocation.overrideDir ?? this.getOverrideDir?.();
    const stockGoal = objectiveState && planStockGoal(invocation.playbook, invocation.params ?? {});
    const captureReceipt =
      stockGoal?.transferMode && !stockGoal.absolute
        ? (cap: string, args: any) => captureTransfer(this.getBody(), objectiveState, stockGoal, invocation.params, cap, args)
        : null;

    const primaryCheckpoint: Record<string, any> = {
      objective: {
        playbook: invocation.playbook,
        params: cloneJsonSafe(invocation.params ?? {}),
        ...(invocation.version !== undefined && { version: invocation.version }),
      },
      confirmed: Object.create(null),
      remaining:
        invocation.params?.net_gain ??
        invocation.params?.count ??
        (invocation.params?.quotas && sumConfirmedNumbers(invocation.params.quotas)),
      bookState: undefined,
      spentEdits: objectiveState?.spentEdits ?? { broken: 0, placed: 0 },
    };

    const checkpoint: Record<string, any> = {
      objective: primaryCheckpoint.objective,
      book: invocation.playbook,
      confirmed: primaryCheckpoint.confirmed,
      uncertain: [] as any[],
      get remaining() {
        return primaryCheckpoint.remaining;
      },
      set remaining(v) {
        primaryCheckpoint.remaining = v;
      },
      attempts: 0,
      budget: plan?.budget ?? {
        writeCalls: this._resolvedWriteLimit(),
        readCalls: this._resolvedReadLimit(),
        wallMs: this.wallMs,
        usedWriteCalls: 0,
        usedReadCalls: 0,
      },
    };

    const timeoutResolvers = Promise.withResolvers<void>();
    const ms: Record<string, any> = {
      invocation,
      dispatch,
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
      currentHandle: null as any,
      stopListeners: new Set<() => void>(),
      softYieldListeners: new Set<(opts: any) => void>(),
      aggApiCalls: 0,
      aggEffects: FX.CONFIRMED as string,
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
      aggFirstBlocker: null as any,
      lastSegProgress: null as any,
      aggUnconfirmed: [] as any[],
      unconfirmedSeen: new Set<string>(),
      aggPhases: { action_gaps_ms: [] } as {
        action_gaps_ms: number[];
        fork_to_ready_ms?: number;
        first_rpc_ms?: number;
        prewarm_outcome?: any;
      },
      firstForkRecorded: false,
      attemptedStrategies: new Set<string>(),
      failedStrategies: new Set<string>(),
      sustainCraftCount: 0,
      primarySegments: 0,
      lastProgressScore: 0,
      lastRemaining: primaryCheckpoint.remaining,
      prevZeroProgressPrimarySig: null as string | null,
      lastSegRetObj: null as Record<string, any> | null,
      needsPreflight:
        PHYSICAL_PLAYBOOKS.has(invocation.playbook) || isRoomAcquiringPlaybook(invocation.playbook, invocation.params),
      nextSegment: null as any,
      timeoutPromise: timeoutResolvers.promise,
    };

    const activeEntry = { invocation, checkpoint, primaryCheckpoint };
    this._activeMission = activeEntry;
    const missionTimer = setTimeout(() => {
      if (ms.stopping || ms.timedOut) return;
      ms.timedOut = true;
      timeoutResolvers.resolve();
      try {
        Promise.resolve(ms.currentHandle?.stop?.()).catch(() => {});
      } catch {}
    }, Math.max(0, missionDeadlineMono - startMono));
    missionTimer.unref?.();

    return { ms, activeEntry, missionTimer, timeoutResolvers };
  }

  _createSegmentDispatchObserver(ms: Record<string, any>, segment: any, preSnap: any) {
    const state = {
      lastDispatchPos: isValidPoint(preSnap?.pos) ? { ...preSnap.pos } : null,
      itemGain: false,
      routeProgress: false,
      unknown: false,
    };
    const onDispatchOutcome = (cap: string, res: any) => {
      if (!res || typeof res !== 'object') return;
      if (
        classifyReceipt(res).isUnknown ||
        (Array.isArray(res.unconfirmed) ? res.unconfirmed.length > 0 : res.unconfirmed != null)
      ) {
        state.unknown = true;
        return;
      }
      if (!ms.objectiveState && ms.invocation.playbook === 'travel' && !segment.isRecovery && cap === 'mc.move') {
        for (const key of ['broken', 'placed']) {
          const count = res.edits?.[key];
          if (Number.isFinite(count) && count > 0) ms.primaryCheckpoint.spentEdits[key] += count;
        }
      }
      for (const key of ['obtained', 'confirmed', 'crafted', 'placed', 'deposited', 'withdrawn', 'collected', 'harvested']) {
        if (typeof res[key] === 'number' && Number.isFinite(res[key]) && res[key] > 0) {
          state.itemGain = true;
          break;
        }
      }
      if (cap === 'mc.move') {
        if (res.reached === true || res.status === 'ok') {
          state.routeProgress = true;
        } else if (isValidPoint(res.pos)) {
          if (state.lastDispatchPos) {
            const dist = Math.hypot(
              res.pos.x - state.lastDispatchPos.x,
              res.pos.y - state.lastDispatchPos.y,
              res.pos.z - state.lastDispatchPos.z,
            );
            if (dist >= 0.25) state.routeProgress = true;
          }
          state.lastDispatchPos = { ...res.pos };
        }
      }
    };
    return { state, onDispatchOutcome };
  }

  _measureHostSegmentProgress(ms: Record<string, any>, preSnap: any, postSnap: any, segRes: any, dispatchState: any): boolean {
    const hostPoseMoved = Boolean(
      isValidPoint(preSnap?.pos) &&
        isValidPoint(postSnap?.pos) &&
        Math.hypot(postSnap.pos.x - preSnap.pos.x, postSnap.pos.y - preSnap.pos.y, postSnap.pos.z - preSnap.pos.z) >= 0.25,
    );
    let hostInvGain = false;
    if (
      preSnap?.inventory &&
      postSnap?.inventory &&
      typeof preSnap.inventory === 'object' &&
      typeof postSnap.inventory === 'object'
    ) {
      const isItemObj = Boolean(ms.invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(ms.invocation.playbook));
      for (const [k, rawAfter] of Object.entries(postSnap.inventory)) {
        const after = typeof rawAfter === 'number' && Number.isFinite(rawAfter) ? rawAfter : 0;
        const before = typeof preSnap.inventory[k] === 'number' && Number.isFinite(preSnap.inventory[k]) ? preSnap.inventory[k] : 0;
        if (after > before && (!isItemObj || isObjectiveItemMatch(k, ms.invocation.playbook, ms.invocation.params))) {
          hostInvGain = true;
          break;
        }
      }
    }
    return Boolean(
      !dispatchState.unknown &&
        segRes.effects !== FX.UNKNOWN &&
        ms.aggEffects !== FX.UNKNOWN &&
        ms.aggUnconfirmed.length === 0 &&
        (dispatchState.itemGain || dispatchState.routeProgress || hostPoseMoved || hostInvGain),
    );
  }

  _evaluateSegmentOutcome(
    ms: Record<string, any>,
    segment: any,
    segRes: any,
    {
      scopeError,
      segStats,
      segHostVerified,
      segDispatchUnknown,
      postSnap,
      postWorldRev,
      stockComplete,
    }: {
      scopeError: any;
      segStats: any;
      segHostVerified: boolean;
      segDispatchUnknown: boolean;
      postSnap: any;
      postWorldRev: any;
      stockComplete: () => boolean;
    },
  ): { done: boolean; result?: any } {
    // Rule 1: Stop / soft-yield / epoch / disconnect / wall-clock
    if (ms.stopping || ms.softYielded) return { done: true, result: this._buildMissionStoppedResult(ms, segRes) };
    if (segRes.error?.code === E.TIMEOUT && performance.now() >= ms.missionDeadlineMono) ms.timedOut = true;
    const gateAfter = this._checkMissionBoundaryGates(ms, () => {
      if (scopeError) throw scopeError;
    });
    if (gateAfter.halt) return { done: true, result: gateAfter.result };
    if (segRes.state === J.STOPPED) return { done: true, result: this._buildMissionStoppedResult(ms, segRes) };

    // Rule 2: Unknown effects, fence errors, or unconfirmed cells -> immediate stop & escalate!
    if (
      ms.aggEffects === FX.UNKNOWN ||
      segDispatchUnknown ||
      ms.objectiveState?.unresolvedDispatch ||
      classifyReceipt(segRes).isUnknown ||
      classifyReceipt(segRes.returned).isUnknown ||
      ms.aggUnconfirmed.length > 0 ||
      segRes.error?.code === E.UNCONFIRMED_EFFECT ||
      (segRes.error?.code === 'WRITE_FENCE' && classifyReceipt({ ...segRes.error.details, reason: 'write_fence' }).isUnknown)
    ) {
      ms.aggEffects = FX.UNKNOWN;
      const retUnknown =
        segRes.returned && typeof segRes.returned === 'object' && !Array.isArray(segRes.returned) ? segRes.returned : null;
      const reason = segRes.error?.code ?? (typeof retUnknown?.reason === 'string' ? retUnknown.reason : null) ?? 'unknown_effects';
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason,
          state: segRes.state === J.ERROR ? J.ERROR : J.OK,
          error: segRes.state === J.ERROR ? segRes.error : null,
          ...(retUnknown?.reason === reason && retUnknown?.decision !== undefined ? { decision: retUnknown.decision } : {}),
        }),
      };
    }

    const ret = segRes.returned;
    const retObj = ret && typeof ret === 'object' && !Array.isArray(ret) ? ret : null;
    if (retObj) ms.lastSegRetObj = retObj;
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

    const isCleanPrimary = !segment.isRecovery && segRes.state === J.OK && !segRes.error && !needsRecoverySignal && retObj?.continue !== true;
    if (stockComplete() && (isResumableReflexPause || (segRes.state === J.OK && !segRes.error))) {
      return { done: true, result: this._completeMissionStock(ms, segment.isRecovery ? undefined : retObj ?? undefined) };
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
    const isConfirmedComplete = isCleanPrimary && segRes.effects === FX.CONFIRMED && (!ms.invocation.playbook || hasObjectiveEvidence);
    const isPartialComplete = isCleanPrimary && segRes.effects === FX.PARTIAL && retStatus === 'ok' && hasObjectiveEvidence;
    if (isConfirmedComplete || isPartialComplete) {
      return { done: true, result: this._handleCleanPrimaryCompletion(ms, segRes, ret, retObj, segDispatchUnknown) };
    }
    if (isCleanPrimary && segRes.effects === FX.CONFIRMED && !hasObjectiveEvidence) {
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: retObj?.reason ?? 'incomplete_objective',
          decision: retObj?.decision,
        }),
      };
    }

    const snaps = this._safeSnapshots();
    const policy = this.getPolicy?.() ?? {};

    if (segment.isRecovery) {
      return this._handleRecoverySegmentOutcome(ms, segment, segRes, retObj, isResumableReflexPause, snaps, policy);
    }

    if (isResumableReflexPause) {
      if (ms.needsPreflight && this._tryScheduleMissionRecovery(ms).scheduled) return { done: false };
      ms.nextSegment = this._buildPrimaryMissionSegment(ms);
      return { done: false };
    }

    return this._handlePrimaryRecoveryAndBackoff(
      ms,
      segment,
      segRes,
      retObj,
      retStatus,
      segStats,
      segHostVerified,
      postSnap,
      postWorldRev,
      snaps,
      policy,
    );
  }

  async _runMissionLoop(
    ms: Record<string, any>,
    activeEntry: Record<string, any>,
    missionTimer: ReturnType<typeof setTimeout>,
    timeoutResolvers: PromiseWithResolvers<void>,
  ) {
    const stockComplete = () => Boolean(ms.stockGoal && ms.primaryCheckpoint.remaining === 0);
    const waitWhilePaused = async () => {
      for (let pause; !ms.stopping && !ms.softYielded && !ms.timedOut && (pause = ms.waitForResume?.()); ) {
        await Promise.race([pause, ms.timeoutPromise]);
      }
    };
    try {
      const admissionGate = this._checkMissionBoundaryGates(ms, () => {
        ms.checkAdmission?.();
        this._refreshMissionStock(ms);
      });
      if (admissionGate.halt) return admissionGate.result;
      if (stockComplete()) return this._completeMissionStock(ms, { reason: 'already_satisfied' });

      ms.nextSegment = this._buildPrimaryMissionSegment(ms);
      if (ms.needsPreflight) {
        const preflight = this._tryScheduleMissionRecovery(ms);
        if (preflight.action === 'escalate') {
          return this._escalateMissionResult(ms, { reason: preflight.reason });
        }
      }

      while (ms.checkpoint.attempts < this.maxSegments) {
        if (ms.checkpoint.attempts > 0) {
          const handoff = this.getRunner()?.waitForHandoff?.();
          if (handoff) await handoff;
        }
        await waitWhilePaused();
        const gateBefore = this._checkMissionBoundaryGates(ms, () => {
          ms.checkAdmission?.();
          if (ms.checkpoint.attempts > 0 && !ms.nextSegment.isRecovery && ms.stockGoal) {
            this._refreshMissionStock(ms);
            ms.nextSegment = this._buildPrimaryMissionSegment(ms);
          }
        });
        if (gateBefore.halt) return gateBefore.result;
        if (stockComplete()) return this._completeMissionStock(ms);

        const segment = ms.nextSegment;
        const preSnap = this._safeSnapshots().snapshot;
        const observer = this._createSegmentDispatchObserver(ms, segment, preSnap);
        const segRes = await this._runMissionSegment(ms, segment, { onDispatchOutcome: observer.onDispatchOutcome });
        await waitWhilePaused();

        const postSnap = this._safeSnapshots().snapshot;
        const postWorldRev = safeWorldRev(this.getBody?.(), postSnap);
        const segHostVerified = this._measureHostSegmentProgress(ms, preSnap, postSnap, segRes, observer.state);
        let scopeError: any;
        if (!ms.stopping && !ms.softYielded) {
          try {
            ms.checkAdmission?.();
            if (ms.stockGoal && !observer.state.unknown && !ms.objectiveState.unresolvedDispatch && !classifyReceipt(segRes).isUnknown) {
              this._refreshMissionStock(ms);
            }
          } catch (err) {
            scopeError = err;
          }
        }
        const segStats = this._mergeMissionSegmentOutput(ms, segment, segRes, { hostVerifiedProgress: segHostVerified, postSnap });
        const outcome = this._evaluateSegmentOutcome(ms, segment, segRes, {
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

      return this._escalateMissionResult(ms, { reason: 'max_segments_reached' });
    } finally {
      clearTimeout(missionTimer);
      timeoutResolvers.resolve();
      if (this._activeMission === activeEntry) this._activeMission = null;
    }
  }

  _buildMissionHandle(
    ms: Record<string, any>,
    done: Promise<any>,
    missionTimer: ReturnType<typeof setTimeout>,
    wakePauseWaiters: () => void,
  ) {
    return {
      get pid() {
        return ms.currentHandle?.pid ?? null;
      },
      done,
      softYield: (opts: Record<string, any> = {}) => {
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

  start(
    invocation: any,
    opts: {
      dispatch?: any;
      checkAdmission?: any;
      waitForResume?: any;
      plan?: any;
      objectiveState?: any;
      getTactical?: any;
      onRunnerPhases?: any;
      onVerified?: any;
    } = {},
  ) {
    const { ms, activeEntry, missionTimer, timeoutResolvers } = this._initMissionState(invocation, opts);
    const done = this._runMissionLoop(ms, activeEntry, missionTimer, timeoutResolvers);
    return this._buildMissionHandle(ms, done, missionTimer, () => timeoutResolvers.resolve());
  }
}

