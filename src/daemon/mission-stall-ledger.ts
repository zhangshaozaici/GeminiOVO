import {
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  classifyReceipt,
  isValidPoint,
  journeyEditDefaults,
  mergeEffects,
  normalizeError,
  type NormalizedError,
} from '../contracts/index.js';
import {
  attachInternalUnconfirmedEvidence,
  canonicalUnconfirmedKey,
  hasUnconfirmedEvidence,
} from '../runner/index.js';
import {
  GENERIC_ITEM_CONFIRMED_KEYS,
  ITEM_OBJECTIVE_PLAYBOOKS,
  buildStallFingerprint,
  cloneJsonSafe,
  extractObjectiveConfirmed,
  filterObjectiveConfirmed,
  isObjectiveItemMatch,
  isZeroRemaining,
  mergeObjectiveCheckpointConfirmed,
  objectiveInventory,
  refreshPlanStock,
  resolveObjectiveRequirements,
  sumConfirmedNumbers,
  toClassifiableReceipt,
  type MissionBodyInput,
  type ObjectiveParams,
  type PlaybookReturnObject,
} from './mission-objective-accounting.js';
import {
  appendBoundedStdout,
  appendSegmentDiagnostics,
  buildCompactEscalationReceipt,
  resolveEscalationErrorCode,
  sanitizeBookState,
  suggestEscalationDecision,
  type MissionSegment,
} from './mission-receipt-helpers.js';
import type {
  MissionStallRecord,
  MissionState,
  SegmentDispatchObserverState,
  SegmentMergeStats,
  SegmentProgress,
  SegmentResult,
  SegmentTruncated,
  StallLedgerHost,
} from './mission-types.js';
import { asNumber, asRecord, asString, isRecord, type SnapshotLike, type UnknownRecord } from './types.js';

export function getActiveFailedClusters(host: StallLedgerHost, dimension: unknown, now = Date.now()): string[] {
  const dim = String(dimension ?? 'overworld');
  const curEpoch = host.getBody?.()?.epoch ?? null;
  const prevEpoch = host.getFailedClusterEpoch();
  if (curEpoch != null && prevEpoch != null && curEpoch !== prevEpoch) {
    host.failedClusters.clear();
  }
  host.setFailedClusterEpoch(curEpoch);
  const out: string[] = [];
  for (const [k, exp] of host.failedClusters) {
    if (exp <= now) {
      host.failedClusters.delete(k);
      continue;
    }
    if (k.startsWith(`${dim}|`)) out.push(k.slice(dim.length + 1));
  }
  return out.slice(-32);
}

function recordFailedClusters(
  host: StallLedgerHost,
  dimension: unknown,
  keys: unknown,
  ttlMs = 90_000,
  now = Date.now(),
): void {
  if (!Array.isArray(keys) || !keys.length) return;
  const dim = String(dimension ?? 'overworld');
  for (const ck of keys) {
    if (typeof ck === 'string' && ck.trim()) {
      host.failedClusters.set(`${dim}|${ck.trim()}`, now + ttlMs);
    }
  }
  while (host.failedClusters.size > 128) {
    const oldest = host.failedClusters.keys().next().value;
    if (oldest === undefined) break;
    host.failedClusters.delete(oldest);
  }
}

export function recordStallEntry(
  host: StallLedgerHost,
  {
    playbook,
    params,
    snapshot,
    worldRev,
    reason,
  }: {
    playbook?: string | null;
    params?: ObjectiveParams | null;
    snapshot?: SnapshotLike | UnknownRecord | null;
    worldRev?: number | null;
    reason?: unknown;
  },
): UnknownRecord {
  const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
  const store = host.getMemoryStore?.();
  if (store?.recordStall) {
    return store.recordStall({
      worldKey: host.getWorldKey?.() || 'local',
      ...fp,
      reason: typeof reason === 'string' ? reason : String(reason ?? 'blocked'),
      threshold: host.stallThreshold,
    });
  }
  const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
  const prev = host.localStalls.get(key) ?? { count: 0 };
  const count = prev.count + 1;
  const entry: MissionStallRecord = {
    fingerprint: key,
    ...fp,
    count,
    reason: String(reason ?? 'blocked'),
    stalled: count >= host.stallThreshold,
    deferredUntil: count >= host.stallThreshold ? Date.now() + 5 * 60_000 : 0,
  };
  host.localStalls.set(key, entry);
  if (host.localStalls.size > 128) {
    const oldest = host.localStalls.keys().next().value;
    if (oldest !== undefined) host.localStalls.delete(oldest);
  }
  return entry;
}

export function clearStallEntry(
  host: StallLedgerHost,
  {
    playbook,
    params,
    snapshot,
    worldRev,
  }: {
    playbook?: string | null;
    params?: ObjectiveParams | null;
    snapshot?: SnapshotLike | UnknownRecord | null;
    worldRev?: number | null;
  },
): void {
  const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
  const store = host.getMemoryStore?.();
  if (store?.clearStall) {
    store.clearStall({ worldKey: host.getWorldKey?.() || 'local', targetKey: fp.targetKey });
  }
  for (const [k, entry] of host.localStalls.entries()) {
    if (entry.targetKey === fp.targetKey) host.localStalls.delete(k);
  }
}

function recordMissionUnconfirmed(ms: MissionState, source: unknown, { isContainer = false } = {}): void {
  if (source === undefined || source === null) return;
  if (isContainer) ms.unconfirmedLedger.addFromContainer(source);
  else ms.unconfirmedLedger.add(source);
  const sample = ms.unconfirmedLedger.sampleItems();
  ms.aggUnconfirmed.length = 0;
  ms.aggUnconfirmed.push(...sample);
  ms.checkpoint.uncertain.length = 0;
  ms.checkpoint.uncertain.push(...sample);
  for (const item of sample) ms.unconfirmedSeen.add(canonicalUnconfirmedKey(item));
}

export function buildMissionAggregatedResult(
  ms: MissionState,
  {
    state,
    error,
    returned,
    clearSolvedBlocker = false,
  }: {
    state?: string;
    error?: NormalizedError | null;
    returned?: unknown;
    clearSolvedBlocker?: boolean;
  } = {},
): SegmentResult {
  const stderr = ms.aggLedger.render();
  const truncated: SegmentTruncated = {
    stdout_chars: ms.aggStdoutOmitted,
    stdout_lines: ms.aggStdoutLines,
    stderr_chars: ms.aggStderrCharsTruncated + ms.aggLedger.chars,
    stderr_records: ms.aggStderrRecordsTruncated + ms.aggLedger.omitted,
    returned_chars: ms.aggReturnedCharsTruncated,
  };
  const hasDiagnosticReasons = Object.keys(ms.aggDiagnosticReasons).length > 0;
  const hasUnconfirmed = !ms.unconfirmedLedger.isEmpty;
  const hasProgress =
    Object.keys(ms.checkpoint.confirmed).length > 0 ||
    ms.checkpoint.remaining !== undefined ||
    (!clearSolvedBlocker && Boolean(ms.aggFirstBlocker)) ||
    hasUnconfirmed ||
    hasDiagnosticReasons;
  const progressSummary: SegmentProgress | null = hasProgress
    ? {
        ...(Object.keys(ms.checkpoint.confirmed).length && { confirmed: { ...ms.checkpoint.confirmed } }),
        ...(ms.checkpoint.remaining !== undefined && { remaining: ms.checkpoint.remaining }),
        ...(!clearSolvedBlocker && ms.aggFirstBlocker ? { first_blocker: ms.aggFirstBlocker } : {}),
        ...ms.unconfirmedLedger.project(),
        ...(ms.lastSegProgress?.recovered_blocked && {
          recovered_blocked: { ...ms.lastSegProgress.recovered_blocked },
        }),
        ...(hasDiagnosticReasons && { diagnostic_reasons: { ...ms.aggDiagnosticReasons } }),
      }
    : null;
  if (progressSummary && hasUnconfirmed) {
    attachInternalUnconfirmedEvidence(progressSummary, ms.unconfirmedLedger.internalSnapshot());
  }

  const out: SegmentResult = {
    state: state ?? J.ERROR,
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

export function escalateMissionResult(
  ms: MissionState,
  {
    reason,
    state = J.ERROR,
    error = null,
    decision,
    stall = null,
    readiness,
    deficits,
    blocker,
  }: {
    reason?: string | null;
    state?: string;
    error?: NormalizedError | null;
    decision?: unknown;
    stall?: UnknownRecord | null;
    readiness?: unknown;
    deficits?: unknown;
    blocker?: unknown;
  } = {},
): SegmentResult {
  ms.aggCompactEligible = false;
  const resolvedState = state === J.OK ? J.ERROR : state;
  const resolvedCode =
    error?.code && !(error.code === E.UNCONFIRMED_EFFECT && ms.aggEffects !== FX.UNKNOWN)
      ? error.code
      : resolveEscalationErrorCode(ms.aggEffects, reason);
  const resolvedError =
    error && !(error.code === E.UNCONFIRMED_EFFECT && ms.aggEffects !== FX.UNKNOWN)
      ? error
      : normalizeError(
          new ContractError(
            resolvedCode,
            `Playbook "${ms.invocation.playbook}" blocked: ${String(reason ?? 'unrecoverable_blocker')}`,
            { details: { playbook: ms.invocation.playbook, reason: String(reason ?? 'unrecoverable_blocker') } },
          ),
        );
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
  if (ms.invocation.playbook === 'produce' && ms.lastSegRetObj) {
    for (const key of ['phase', 'stationPos', 'dimension', 'shortfall', 'furnace', 'reconciliation', 'stillSmelting', 'expectedReadyMs', 'actualBlock', 'partial', 'objective_complete'] as const) {
      if (ms.lastSegRetObj[key] !== undefined) receipt[key] = cloneJsonSafe(ms.lastSegRetObj[key]);
    }
  }
  return buildMissionAggregatedResult(ms, {
    state: resolvedState,
    error: resolvedError,
    returned: receipt,
    clearSolvedBlocker: false,
  });
}

export function buildMissionStoppedResult(ms: MissionState, segRes: SegmentResult | null = null): SegmentResult {
  return buildMissionAggregatedResult(ms, {
    state: J.STOPPED,
    returned:
      !segRes || ms.checkpoint.attempts === 1
        ? segRes
          ? segRes.returned
          : ms.primaryCheckpoint.confirmed
        : {
            status: 'stopped',
            playbook: ms.invocation.playbook,
            confirmed: { ...ms.primaryCheckpoint.confirmed },
            ...(ms.primaryCheckpoint.remaining !== undefined && { remaining: ms.primaryCheckpoint.remaining }),
            attempts: ms.checkpoint.attempts,
          },
  });
}

export function refreshMissionStock(ms: MissionState, body: MissionBodyInput): void {
  if (!ms.stockGoal || !ms.objectiveState) return;
  const counts = objectiveInventory(body, ms.invocation.playbook, ms.invocation.params);
  const confirmed = refreshPlanStock(ms.objectiveState, ms.stockGoal, counts);
  for (const key of Object.keys(ms.primaryCheckpoint.confirmed)) delete ms.primaryCheckpoint.confirmed[key];
  Object.assign(ms.primaryCheckpoint.confirmed, confirmed);
  ms.primaryCheckpoint.remaining = ms.objectiveState.remaining;
  if (ms.invocation.playbook === 'gather') {
    const baseline = ms.objectiveState.inventoryBaseline ?? {};
    const spentEdits = ms.objectiveState.spentEdits ?? { broken: 0, placed: 0 };
    ms.primaryCheckpoint.bookState = {
      ...ms.primaryCheckpoint.bookState,
      blocksBrokenUsed: spentEdits.broken,
      blocksPlacedUsed: spentEdits.placed,
      ...(ms.stockGoal.byItem
        ? { quotaBaseline: Object.fromEntries(Object.keys(ms.stockGoal.byItem).map((item) => [item, baseline[item] ?? 0])) }
        : { inventoryBaseline: sumConfirmedNumbers(baseline) }),
    };
  }
}

export function buildPrimaryMissionSegment(ms: MissionState): MissionSegment {
  const params: ObjectiveParams = cloneJsonSafe(ms.invocation.params ?? {});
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
  if (
    ms.stockGoal?.transferMode &&
    !ms.stockGoal.absolute &&
    (ms.objectiveState?.remaining ?? 0) > 0 &&
    ms.objectiveState?.remainingByItem
  ) {
    delete params.item;
    delete params.count;
    params.items = Object.entries(ms.objectiveState.remainingByItem)
      .filter(([, count]) => count > 0)
      .map(([item, count]) => ({ item, count }));
  }
  if (ms.invocation.playbook === 'travel') {
    const defaults = journeyEditDefaults(asString(params.intent));
    const editPairs: ReadonlyArray<readonly ['maxBreak' | 'maxPlace', 'broken' | 'placed']> = [
      ['maxBreak', 'broken'],
      ['maxPlace', 'placed'],
    ];
    for (const [limit, edit] of editPairs) {
      const spent = ms.primaryCheckpoint.spentEdits[edit];
      if (spent > 0) {
        const baseLimit = asNumber(params[limit]) ?? (params.route === 'safe' ? 0 : defaults[limit]);
        params[limit] = Math.max(0, baseLimit - spent);
      }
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

export function completeMissionStock(ms: MissionState, retObj: PlaybookReturnObject = {}): SegmentResult {
  ms.onVerified?.();
  if (ms.aggEffects === FX.PARTIAL && ms.unconfirmedLedger.isEmpty && !ms.objectiveState?.unresolvedDispatch) {
    ms.aggEffects = FX.CONFIRMED;
  }
  const { reason: _reason, decision: _decision, continue: _more, escalation: _escalation, ...fields } = retObj;
  const confirmedByItem = { ...ms.primaryCheckpoint.confirmed };
  const confirmed =
    typeof retObj.confirmed === 'object' && retObj.confirmed !== null
      ? confirmedByItem
      : sumConfirmedNumbers(confirmedByItem);
  return buildMissionAggregatedResult(ms, {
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
      ...(ms.objectiveState?.remainingByItem && { remainingByItem: { ...ms.objectiveState.remainingByItem } }),
    },
  });
}

export function mergeMissionSegmentOutput(
  host: StallLedgerHost,
  ms: MissionState,
  segment: MissionSegment,
  segRes: SegmentResult,
  { hostVerifiedProgress = false, postSnap = null }: { hostVerifiedProgress?: boolean; postSnap?: SnapshotLike | null } = {},
): SegmentMergeStats {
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
    if (Array.isArray(segPhases.action_gaps_ms)) ms.aggPhases.action_gaps_ms.push(...segPhases.action_gaps_ms);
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
      ms.unconfirmedLedger.isEmpty &&
      !stderrMerge.hasHardDiagnostic &&
      segHasRecoverableDiagnostic,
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
    ms.aggLedger.omitted > 0 ||
    ms.aggLedger.chars > 0 ||
    ms.aggReturnedCharsTruncated > 0
  ) {
    ms.aggCompactEligible = false;
  }

  const retObj = asRecord(segRes.returned) as PlaybookReturnObject | null;
  ms.primarySegments += 1;
  const prevProgressScore = ms.lastProgressScore;
  const objectiveParams: ObjectiveParams = segment.params
    ? { ...(ms.primaryCheckpoint.objective.params ?? {}), ...segment.params }
    : ms.primaryCheckpoint.objective.params;
  if (!ms.stockGoal) {
    const extractedConfirmed = extractObjectiveConfirmed(segRes, retObj, ms.invocation.playbook, objectiveParams);
    mergeObjectiveCheckpointConfirmed(ms.primaryCheckpoint.confirmed, extractedConfirmed, ms.invocation.playbook);
  }

  const progressScore = sumConfirmedNumbers(ms.primaryCheckpoint.confirmed);
  const segConfirmedGain = Math.max(0, progressScore - prevProgressScore);
  const reqCheck = ms.primaryCheckpoint.objective.playbook
    ? resolveObjectiveRequirements(ms.primaryCheckpoint.objective.playbook, objectiveParams)
    : { totalCount: null, byItem: null };
  const reportedZeroRemaining = isZeroRemaining(retObj?.remaining) || isZeroRemaining(segRes.progress?.remaining);
  const retCpInitialCount = asNumber(asRecord(retObj?.checkpoint)?.initialCount);
  const paramTarget = asNumber(objectiveParams?.target);
  const unbackedZeroRemaining = Boolean(
    reportedZeroRemaining &&
      !hostVerifiedProgress &&
      segConfirmedGain === 0 &&
      reqCheck.totalCount !== null &&
      progressScore < reqCheck.totalCount &&
      !(
        retObj?.reason === 'already_satisfied' ||
        (ms.primaryCheckpoint.objective.playbook === 'gather' &&
          paramTarget !== undefined &&
          retCpInitialCount !== undefined &&
          retCpInitialCount >= paramTarget)
      ),
  );

  if (!ms.stockGoal && !unbackedZeroRemaining) {
    const origNetGain = asNumber(ms.primaryCheckpoint.objective.params?.net_gain);
    if (retObj?.remaining !== undefined) ms.primaryCheckpoint.remaining = retObj.remaining;
    else if (segRes.progress?.remaining !== undefined) ms.primaryCheckpoint.remaining = segRes.progress.remaining;
    else if (origNetGain !== undefined) ms.primaryCheckpoint.remaining = Math.max(0, origNetGain - progressScore);
  }

  const incomingBookState = asRecord(retObj?.checkpoint)?.bookState ?? retObj?.bookState;
  if (isRecord(incomingBookState)) {
    const sanitized = sanitizeBookState(incomingBookState, ms.primaryCheckpoint.bookState);
    if (sanitized) ms.primaryCheckpoint.bookState = sanitized;
    if (
      ms.primaryCheckpoint.objective.playbook === 'gather' &&
      Array.isArray(sanitized?.failedClusters) &&
      sanitized.failedClusters.length
    ) {
      const liveBody = host.getBody?.();
      const liveWorldDim = asString(asRecord(liveBody)?.worldDimension);
      const dim = postSnap?.dimension ?? liveBody?.snapshot?.()?.dimension ?? liveBody?.dimension?.() ?? liveWorldDim ?? 'overworld';
      recordFailedClusters(host, dim, sanitized.failedClusters);
    }
  }

  const segRemainingDropped =
    !unbackedZeroRemaining &&
    typeof ms.lastRemaining === 'number' &&
    typeof ms.primaryCheckpoint.remaining === 'number' &&
    ms.primaryCheckpoint.remaining < ms.lastRemaining;
  if (progressScore > ms.lastProgressScore || segRemainingDropped || hostVerifiedProgress) {
    ms.lastProgressScore = Math.max(ms.lastProgressScore, progressScore);
    ms.lastRemaining = ms.primaryCheckpoint.remaining;
  }
  if (segRes.progress) ms.lastSegProgress = segRes.progress;

  if (segRes.progress) recordMissionUnconfirmed(ms, segRes.progress, { isContainer: true });
  if (retObj) recordMissionUnconfirmed(ms, retObj, { isContainer: true });
  if (segRes.progress?.first_blocker && !ms.aggFirstBlocker) ms.aggFirstBlocker = segRes.progress.first_blocker;
  return { segConfirmedGain, segRemainingDropped, unbackedZeroRemaining };
}

export function handleCleanPrimaryCompletion(
  ms: MissionState,
  segRes: SegmentResult,
  ret: unknown,
  retObj: PlaybookReturnObject | null,
  segDispatchUnknown: boolean,
): SegmentResult {
  if (ms.aggEffects !== FX.UNKNOWN) ms.onVerified?.();
  if (ms.aggEffects === FX.PARTIAL && ms.unconfirmedLedger.isEmpty && !segDispatchUnknown && !ms.objectiveState?.unresolvedDispatch) {
    ms.aggEffects = FX.CONFIRMED;
  }
  const isItemObjective = Boolean(ms.invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(ms.invocation.playbook));
  const retConfirmedObj = isRecord(retObj?.confirmed) ? retObj.confirmed : null;
  const filteredRetConfirmed =
    isItemObjective && retConfirmedObj ? filterObjectiveConfirmed(retConfirmedObj, ms.invocation.playbook, ms.invocation.params) : null;
  const retConfirmedByItemObj = isRecord(retObj?.confirmedByItem) ? retObj.confirmedByItem : null;
  const hasRetConfirmedByItem = Boolean(!retConfirmedObj && retConfirmedByItemObj);
  const filteredRetConfirmedByItem =
    isItemObjective && hasRetConfirmedByItem && retConfirmedByItemObj
      ? filterObjectiveConfirmed(retConfirmedByItemObj, ms.invocation.playbook, ms.invocation.params)
      : null;
  const progressConfirmedObj = isRecord(segRes.progress?.confirmed) ? segRes.progress.confirmed : null;
  const filteredProgressConfirmed =
    isItemObjective && progressConfirmedObj
      ? filterObjectiveConfirmed(progressConfirmedObj, ms.invocation.playbook, ms.invocation.params)
      : null;
  const hadFilteredOutKeys = Boolean(
    (filteredRetConfirmed && retConfirmedObj && Object.keys(retConfirmedObj).some((k) => !Object.hasOwn(filteredRetConfirmed, k))) ||
      (filteredRetConfirmedByItem &&
        retConfirmedByItemObj &&
        Object.keys(retConfirmedByItemObj).some((k) => !Object.hasOwn(filteredRetConfirmedByItem, k))) ||
      (filteredProgressConfirmed &&
        progressConfirmedObj &&
        Object.keys(progressConfirmedObj).some((k) => !Object.hasOwn(filteredProgressConfirmed, k))),
  );
  const scalarByItemMismatch = Boolean(
    filteredRetConfirmedByItem &&
      typeof retObj?.confirmed === 'number' &&
      Number.isFinite(retObj.confirmed) &&
      retObj.confirmed !== sumConfirmedNumbers(filteredRetConfirmedByItem),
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
  if (ms.checkpoint.attempts === 1 && !hadFilteredOutKeys && !scalarByItemMismatch && ms.aggEffects !== FX.UNKNOWN) {
    return buildMissionAggregatedResult(ms, { state: J.OK, returned: ret, clearSolvedBlocker: true });
  }
  let resolvedConfirmed: unknown;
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
    resolvedConfirmed = filteredRetConfirmed ? { ...filteredRetConfirmed } : typeof retObj?.confirmed === 'number' ? retObj.confirmed : {};
  } else {
    resolvedConfirmed = retObj?.confirmed;
  }
  let sanitizedConfirmedByItem: Record<string, number> | undefined;
  if (filteredRetConfirmedByItem) {
    if (ms.primarySegments > 1 && isRecord(resolvedConfirmed)) {
      const mergedByItem: Record<string, number> = {};
      for (const [k, v] of Object.entries(resolvedConfirmed)) {
        if (!GENERIC_ITEM_CONFIRMED_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) mergedByItem[k] = v;
      }
      sanitizedConfirmedByItem = mergedByItem;
    } else {
      sanitizedConfirmedByItem = { ...filteredRetConfirmedByItem };
    }
  }
  const finalReturned = retObj
    ? {
        ...retObj,
        confirmed: resolvedConfirmed,
        ...(sanitizedConfirmedByItem !== undefined && { confirmedByItem: sanitizedConfirmedByItem }),
        attempts: ms.checkpoint.attempts,
      }
    : ret;
  return buildMissionAggregatedResult(ms, { state: J.OK, returned: finalReturned, clearSolvedBlocker: true });
}

export function createSegmentDispatchObserver(
  ms: MissionState,
  preSnap: SnapshotLike | null,
): { state: SegmentDispatchObserverState; onDispatchOutcome: (cap: string, res: unknown) => void } {
  const state: SegmentDispatchObserverState = {
    lastDispatchPos: isValidPoint(preSnap?.pos) ? { ...preSnap.pos } : null,
    itemGain: false,
    routeProgress: false,
    unknown: false,
  };
  const onDispatchOutcome = (cap: string, res: unknown) => {
    const resRec = asRecord(res);
    if (!resRec) return;
    if (
      classifyReceipt(toClassifiableReceipt(resRec)).isUnknown ||
      hasUnconfirmedEvidence(resRec)
    ) {
      state.unknown = true;
      return;
    }
    if (!ms.objectiveState && ms.invocation.playbook === 'travel' && cap === 'mc.move') {
      const edits = asRecord(resRec.edits);
      for (const key of ['broken', 'placed'] as const) {
        const count = asNumber(edits?.[key]);
        if (count !== undefined && count > 0) ms.primaryCheckpoint.spentEdits[key] += count;
      }
    }
    for (const key of ['obtained', 'confirmed', 'crafted', 'placed', 'deposited', 'withdrawn', 'collected', 'harvested']) {
      const val = resRec[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        state.itemGain = true;
        break;
      }
    }
    if (cap === 'mc.move') {
      if (resRec.reached === true || resRec.status === 'ok') state.routeProgress = true;
      else if (isValidPoint(resRec.pos)) {
        if (state.lastDispatchPos) {
          const dist = Math.hypot(
            resRec.pos.x - state.lastDispatchPos.x,
            resRec.pos.y - state.lastDispatchPos.y,
            resRec.pos.z - state.lastDispatchPos.z,
          );
          if (dist >= 0.25) state.routeProgress = true;
        }
        state.lastDispatchPos = { ...resRec.pos };
      }
    }
  };
  return { state, onDispatchOutcome };
}

export function measureHostSegmentProgress(
  ms: MissionState,
  preSnap: SnapshotLike | null,
  postSnap: SnapshotLike | null,
  segRes: SegmentResult,
  dispatchState: SegmentDispatchObserverState,
): boolean {
  const hostPoseMoved = Boolean(
    isValidPoint(preSnap?.pos) &&
      isValidPoint(postSnap?.pos) &&
      Math.hypot(postSnap.pos.x - preSnap.pos.x, postSnap.pos.y - preSnap.pos.y, postSnap.pos.z - preSnap.pos.z) >= 0.25,
  );
  let hostInvGain = false;
  const preInv = asRecord(preSnap?.inventory);
  const postInv = asRecord(postSnap?.inventory);
  if (preInv && postInv) {
    const isItemObj = Boolean(ms.invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(ms.invocation.playbook));
    for (const [k, rawAfter] of Object.entries(postInv)) {
      const after = typeof rawAfter === 'number' && Number.isFinite(rawAfter) ? rawAfter : 0;
      const rawBefore = preInv[k];
      const before = typeof rawBefore === 'number' && Number.isFinite(rawBefore) ? rawBefore : 0;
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
      ms.unconfirmedLedger.isEmpty &&
      (dispatchState.itemGain || dispatchState.routeProgress || hostPoseMoved || hostInvGain),
  );
}
