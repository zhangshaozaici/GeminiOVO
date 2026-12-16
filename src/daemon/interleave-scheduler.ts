import { EFFECT_CERTAINTY as FX, JOB_STATES as J, classifyReceipt } from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import type { ActionArbiter, BodyLease } from './action-arbiter.js';
import { safeBodyDimension } from './body-accessors.js';
import type { DaemonExecutionState } from './daemon-host.js';
import type { EventLog } from './event-log.js';
import {
  checkCleanTaskSwitchState,
  collectMainTaskReservations,
  evaluateInterleaveCandidate,
  floorPoint3,
  readInterleaveSlotInfo,
  samePoint3,
  type InterleaveCandidateVerdict,
} from './interleave-eligibility.js';
import {
  collectSpeculativeForwardSteps,
  getSatisfiedStepIds,
  recordStepCompletedInPass,
} from './plan-branching.js';
import { buildPlanFailureBlocker } from './plan-trip-ledger.js';
import { SMELT_PHASES, type SmeltWatchManager, type SmeltWatchRecord } from './smelt-watch.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type DaemonBodyPortLike,
  type JobQueueEntry,
  type JobRecord,
  type PlanBlocker,
  type PlanFact,
  type PlanInterleaveDecisionRecord,
  type PlanInterleaveState,
  type PlanRecord,
  type PlanStepCheckpoint,
  type PlanStepRecord,
  type ProfileMetaLike,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

export {
  checkCleanTaskSwitchState,
  collectMainTaskReservations,
  estimateInterleaveTimeMs,
  evaluateInterleaveCandidate,
  resolveContainerPartnerPos,
  type CleanSwitchCheckOptions,
  type CleanSwitchResult,
  type InterleaveCandidateInput,
  type InterleaveCandidateVerdict,
  type InterleaveScreenContext,
  type InterleaveTimeEstimate,
  type MainTaskReservationSummary,
} from './interleave-eligibility.js';

export { collectPendingReconciliations, type TransferReconciliationClue } from './transfer-reconciliation.js';

export interface PlanInterleaveHostPort {
  getBody: () => DaemonBodyPortLike;
  getProfile?: () => string | null | undefined;
  getProfileMeta?: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getEpoch: () => number;
  arbiter: ActionArbiter;
  events: EventLog;
  smeltWatch?: SmeltWatchManager;
  stopLatch?: StopLatchLike;
  hasPendingOwnerDirective?: () => boolean;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
}

export type PlanSmeltWaitAction =
  | { kind: 'proceed' }
  | { kind: 'block'; blocker: PlanBlocker; retryIndex: number | null }
  | {
      kind: 'interleave';
      candidateIndex: number;
      candidateStep: PlanStepRecord;
      candidateInvocation: UnknownRecord;
      watch: SmeltWatchRecord;
      decision: Extract<InterleaveCandidateVerdict, { eligible: true }>;
    };

export type QueueDrainSelection =
  | { kind: 'launch'; index: number; entry: JobQueueEntry; interleaved: boolean; watch?: SmeltWatchRecord }
  | { kind: 'pause'; reason: string; detail?: UnknownRecord }
  | { kind: 'empty' };

export function ensureInterleaveState(plan: PlanRecord): PlanInterleaveState {
  if (!plan.interleaveState) {
    plan.interleaveState = {
      activeStepId: null,
      blockedStepId: null,
      activeWatchId: null,
      settledSteps: {},
      partialSteps: {},
      attemptedWatchByStep: {},
      lastDecision: null,
    };
  }
  return plan.interleaveState;
}

/**
 * Single settlement seam shared by smelt-wait interleaving and en-route detours.
 * Prevents duplicate execution while refusing to settle reused IDs after a mid-flight revision.
 */
export function settleEarlyExecutedPlanStep(opts: {
  plan: PlanRecord;
  stepId: string;
  revisedInFlight: boolean;
  effects: string;
  confirmed?: unknown;
  fact: PlanFact | null;
  now: number;
  watchId?: string;
  journeyId?: string;
}): boolean {
  const { plan, stepId, revisedInFlight, effects, confirmed, fact, now, watchId, journeyId } = opts;
  const idReusedInRevisedTail = revisedInFlight && plan.steps.slice(plan.next).some((s) => s.id === stepId);
  if (idReusedInRevisedTail) return false;
  const state = ensureInterleaveState(plan);
  delete state.partialSteps[stepId];
  state.settledSteps[stepId] = {
    step_id: stepId,
    status: 'completed',
    interleaved: true,
    ...(watchId ? { watch_id: watchId } : {}),
    ...(confirmed !== undefined ? { confirmed } : {}),
    remaining: 0,
    at: now,
  };
  plan.outputs.set(stepId, {
    effects,
    ...(confirmed !== undefined ? { confirmed } : {}),
    fact,
    ...(journeyId ? { enroute_detour: true, journey_id: journeyId } : { interleaved: true }),
  });
  recordStepCompletedInPass(plan, stepId);
  return true;
}

function findWaitingCollectWatch(
  smeltWatch: SmeltWatchManager,
  invocation: UnknownRecord,
  worldKey: string,
  planScope: { planId?: string | null; planRev?: number | null; dimension?: string | null },
  now: number,
): SmeltWatchRecord | null {
  const matched = smeltWatch.findActiveWatchForCollect(invocation, worldKey, planScope);
  if (!matched || matched.phase !== SMELT_PHASES.SMELT_LOADED) return null;
  const params = asRecord(invocation.params);
  const reqPos = floorPoint3(params?.stationPos ?? params?.furnacePos ?? params?.pos);
  if (reqPos && !samePoint3(matched.furnacePos, reqPos)) return null;
  return matched.dueAt !== null && now < matched.dueAt ? matched : null;
}

export function skipSettledInterleaveStep(
  plan: PlanRecord,
  job: JobRecord,
  index: number,
  events: EventLog,
): boolean {
  const step = plan.steps[index];
  if (!step || !plan.interleaveState?.settledSteps[step.id]) return false;
  if (plan.completedInPass && !plan.completedInPass.has(step.id)) return false;
  events.append(
    'plan_progress',
    { plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: step.id, skipped_already_interleaved: true },
    { noise: true, foldKey: `plan:${plan.id}` },
  );
  plan.retry = null;
  plan.next = Math.max(plan.next, index + 1);
  return true;
}

export function applyInterleaveSelection(
  plan: PlanRecord,
  job: JobRecord,
  blockedIndex: number,
  action: Extract<PlanSmeltWaitAction, { kind: 'interleave' }>,
): {
  step: PlanStepRecord;
  index: number;
  invocation: UnknownRecord;
  checkpoint: PlanStepCheckpoint;
  interleavedFromIndex: number;
  interleavedWatch: SmeltWatchRecord;
} {
  const step = action.candidateStep;
  const index = action.candidateIndex;
  plan.activeIndex = index;
  plan.current = step.id;
  const checkpoint: PlanStepCheckpoint = (step.checkpoint = {
    spentEdits: { broken: 0, placed: 0, opened: 0 },
    dispatched: false,
    unresolvedDispatch: false,
    reflexPaused: false,
  });
  job.stepCheckpoint = checkpoint;
  return {
    step,
    index,
    invocation: action.candidateInvocation,
    checkpoint,
    interleavedFromIndex: blockedIndex,
    interleavedWatch: action.watch,
  };
}

export function clearPlanActiveInterleave(plan: PlanRecord): void {
  if (!plan.interleaveState) return;
  plan.interleaveState.activeStepId = null;
  plan.interleaveState.blockedStepId = null;
  plan.interleaveState.activeWatchId = null;
}

export function resetPlanInterleaveOnRevise(plan: PlanRecord, revisedTailIds?: ReadonlySet<string>): void {
  const st = plan.interleaveState;
  if (!st) return;
  clearPlanActiveInterleave(plan);
  st.attemptedWatchByStep = {};
  if (revisedTailIds && revisedTailIds.size > 0) {
    for (const id of revisedTailIds) {
      delete st.settledSteps[id];
      delete st.partialSteps[id];
      const out = asRecord(plan.outputs.get(id));
      if (out?.interleaved === true || out?.enroute_detour === true) {
        plan.outputs.delete(id);
      }
    }
  }
}

export function evaluatePlanSmeltWait(opts: {
  plan: PlanRecord;
  job: JobRecord;
  index: number;
  step: PlanStepRecord;
  invocation: UnknownRecord;
  resolveStep: (step: PlanStepRecord) => UnknownRecord;
  host: PlanInterleaveHostPort;
  lease: BodyLease;
}): PlanSmeltWaitAction {
  const { plan, job, index, step, invocation, resolveStep, host, lease } = opts;
  const smeltWatch = host.smeltWatch;
  if (!smeltWatch) return { kind: 'proceed' };

  if (host.stopLatch?.halted || job.stopping || job.planCancelled) {
    return { kind: 'block', retryIndex: index, blocker: { reason: 'stopped', requires_revision: false } };
  }
  if (job.yieldRequested || host.hasPendingOwnerDirective?.()) {
    return { kind: 'block', retryIndex: index, blocker: { reason: 'owner_query_yield', requires_revision: false } };
  }

  const now = host.events.clock();
  smeltWatch.evaluateDueWatches(now);

  const body = host.getBody();
  const worldKey = host.activeWorldKey();
  const dimension = safeBodyDimension(body);
  const currentEpoch = host.getEpoch();

  const smeltBlock = smeltWatch.findBlockingWatchForStep(invocation, body?.slotSnapshot?.(), worldKey, { dimension });
  const collectWaitWatch = !smeltBlock
    ? findWaitingCollectWatch(smeltWatch, invocation, worldKey, { planId: plan.id, planRev: plan.rev, dimension }, now)
    : null;
  if (!smeltBlock && !collectWaitWatch) return { kind: 'proceed' };

  const waitWatch = smeltBlock?.watch ?? collectWaitWatch!;
  const isReconcile = waitWatch.phase === SMELT_PHASES.RECONCILE_REQUIRED;
  const remainingWaitMs = waitWatch.dueAt !== null ? waitWatch.dueAt - now : null;
  const canTryInterleave =
    !isReconcile &&
    waitWatch.phase === SMELT_PHASES.SMELT_LOADED &&
    remainingWaitMs !== null &&
    remainingWaitMs > 0 &&
    index + 1 < plan.steps.length;

  let skipReason: string | null = null;
  const candidateReports: Array<{ step_id: string; eligible: boolean; reason?: string }> = [];

  if (canTryInterleave) {
    const cleanCheck = checkCleanTaskSwitchState({
      body, arbiter: host.arbiter, lease, plan, job, stopLatch: host.stopLatch, currentEpoch,
      hasPendingOwnerDirective: host.hasPendingOwnerDirective?.() ?? false,
    });
    if (!cleanCheck.clean) {
      skipReason = cleanCheck.reason;
    } else {
      const state = ensureInterleaveState(plan);
      const settledIds = new Set(Object.keys(state.settledSteps));
      const completedIds = getSatisfiedStepIds(plan);
      const slotInfo = readInterleaveSlotInfo(body, currentEpoch);
      const profile = host.getProfile?.();
      const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;

      for (const { index: k, step: candStep } of collectSpeculativeForwardSteps(plan, index)) {
        if (state.attemptedWatchByStep[candStep.id] === waitWatch.watchId) {
          candidateReports.push({ step_id: candStep.id, eligible: false, reason: 'already_attempted_in_wait' });
          continue;
        }
        let candInv: UnknownRecord;
        try {
          candInv = candStep.mode === 'branch' ? { mode: 'branch' } : resolveStep(candStep);
        } catch {
          candidateReports.push({ step_id: candStep.id, eligible: false, reason: 'unresolved_step_dependency' });
          continue;
        }

        const mainInvs: UnknownRecord[] = [invocation];
        for (let m = index + 1; m < k; m++) {
          const mid = plan.steps[m];
          if (mid.mode === 'playbook') mainInvs.push({ stepId: mid.id, playbook: mid.playbook, params: mid.params ?? {} });
        }
        const reservations = collectMainTaskReservations({
          watches: [waitWatch],
          mainInvocations: mainInvs,
          profileMeta,
          inventoryCounts: slotInfo.ok ? slotInfo.counts : {},
        });

        const verdict = evaluateInterleaveCandidate(
          {
            id: candStep.id,
            mode: candStep.mode,
            invocation: candInv,
            strictOrder: candStep.strict_order === true,
            refs: candStep.refs,
            after: candStep.after,
            hasControlFlow: candStep.branch !== undefined || candStep.next !== undefined,
          },
          {
            body, currentEpoch, worldKey, worldProfile: profile, dimension, now,
            availableWindowMs: remainingWaitMs,
            returnPos: waitWatch.furnacePos,
            smeltWatch,
            reservedItems: reservations.reservedItems,
            reservedTools: reservations.reservedTools,
            requiredFreeSlots: reservations.requiredFreeSlots,
            unknownMaterialDemands: reservations.unknownMaterialDemands,
            completedStepIds: completedIds,
            planStrictOrder: plan.strictOrder === true,
            settledIds,
          },
        );

        if (verdict.eligible) {
          candidateReports.push({ step_id: candStep.id, eligible: true });
          state.activeStepId = candStep.id;
          state.blockedStepId = step.id;
          state.activeWatchId = waitWatch.watchId;
          state.lastDecision = {
            blocked_step_id: step.id, watch_id: waitWatch.watchId, outcome: 'selected',
            selected_step_id: candStep.id, reason: 'eligible', candidates: candidateReports, at: now,
          };
          host.events.append('interleave_started', {
            plan_id: plan.id, plan_rev: plan.rev, job_id: job.id,
            step_id: candStep.id, original_index: k, blocked_step_id: step.id, watch_id: waitWatch.watchId,
            remaining_wait_ms: remainingWaitMs, estimated_ms: verdict.estimate.totalEstimatedMs,
            reserved_items: verdict.reservedItems, reserved_free_slots: verdict.requiredFreeSlots,
          });
          return { kind: 'interleave', candidateIndex: k, candidateStep: candStep, candidateInvocation: verdict.dispatchInvocation, watch: waitWatch, decision: verdict };
        }
        candidateReports.push({ step_id: candStep.id, eligible: false, reason: verdict.reason });
      }
      skipReason = candidateReports.find((c) => c.reason && c.reason !== 'already_settled')?.reason ?? 'no_eligible_candidate';
    }

    const state = ensureInterleaveState(plan);
    const decision: PlanInterleaveDecisionRecord = {
      blocked_step_id: step.id, watch_id: waitWatch.watchId, outcome: 'skipped', reason: skipReason,
      ...(candidateReports.length ? { candidates: candidateReports } : {}), at: now,
    };
    state.lastDecision = decision;
    host.events.append('interleave_skipped', {
      plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, blocked_step_id: step.id,
      watch_id: waitWatch.watchId, reason: skipReason,
      ...(candidateReports.length ? { candidates: candidateReports } : {}),
    });
  }

  if (smeltBlock) {
    return {
      kind: 'block',
      retryIndex: isReconcile ? null : index,
      blocker: {
        reason: isReconcile ? 'smelt_reconcile_required' : 'awaiting_smelt_output',
        requires_revision: isReconcile,
        detail: {
          watch_id: smeltBlock.watch.watchId, item: smeltBlock.item, required: smeltBlock.required,
          owned: smeltBlock.owned, remaining: smeltBlock.remaining, furnace_pos: smeltBlock.watch.furnacePos,
          due_at: smeltBlock.watch.dueAt, phase: smeltBlock.phase,
          ...(skipReason ? { interleave_skipped_reason: skipReason } : {}),
          ...(candidateReports.length ? { interleave_candidates: candidateReports } : {}),
        },
      },
    };
  }
  return {
    kind: 'block',
    retryIndex: index,
    blocker: {
      reason: 'awaiting_smelt_checkback',
      requires_revision: false,
      detail: {
        watch_id: waitWatch.watchId, item: waitWatch.outputItem, remaining: waitWatch.remaining,
        furnace_pos: waitWatch.furnacePos, due_at: waitWatch.dueAt, remaining_wait_ms: remainingWaitMs, phase: waitWatch.phase,
        ...(skipReason ? { interleave_skipped_reason: skipReason } : {}),
        ...(candidateReports.length ? { interleave_candidates: candidateReports } : {}),
      },
    },
  };
}

export function finalizeInterleavedPlanStep(opts: {
  plan: PlanRecord;
  job: JobRecord;
  candStep: PlanStepRecord;
  candInvocation: UnknownRecord;
  blockedIndex: number;
  planRevBefore?: number;
  planRevisedRevBefore?: number;
  watch: SmeltWatchRecord;
  verified: boolean;
  result: ActionReceipt;
  fact: PlanFact | null;
  effects: string;
  reason: string | undefined;
  checkpoint: PlanStepCheckpoint;
  host: PlanInterleaveHostPort;
}): 'continue' | 'break' {
  const { plan, job, candStep, candInvocation, blockedIndex, planRevBefore, planRevisedRevBefore, watch, verified, result, fact, effects, reason, checkpoint, host } = opts;
  const state = ensureInterleaveState(plan);
  const now = host.events.clock();
  const retObj = asRecord(result.returned);
  const progObj = asRecord(result.progress);
  const confirmed = retObj?.confirmedByItem ?? retObj?.confirmed ?? progObj?.confirmed;
  const remaining = asNumber(retObj?.remaining) ?? null;
  const revisedInFlight = planRevisedRevBefore !== undefined
    ? (plan.revisedRev ?? 1) !== planRevisedRevBefore
    : (planRevBefore !== undefined && plan.rev !== planRevBefore);

  clearPlanActiveInterleave(plan);
  if (!revisedInFlight) {
    plan.retry = blockedIndex;
  }

  if (checkpoint.unresolvedDispatch || effects === FX.UNKNOWN) {
    plan.effects = FX.UNKNOWN;
    job.planBlocker = buildPlanFailureBlocker({
      plan, job, step: candStep, invocation: candInvocation, result, body: host.getBody(), currentEpoch: host.getEpoch(),
      unresolved: true, effects: FX.UNKNOWN, reason: reason ?? 'unconfirmed_effect', requiresRevision: true, stall: null,
    });
    return 'break';
  }

  const isPartial = retObj?.status === 'partial' || (remaining !== null && remaining > 0);
  const settledCleanUnderInterrupt = Boolean(
    (job.stopping || job.yieldRequested) &&
      !checkpoint.unresolvedDispatch &&
      effects !== FX.UNKNOWN &&
      !classifyReceipt(result).isUnknown &&
      !hasUnconfirmedEvidence(result) &&
      !result.error &&
      (result.state === J.OK || result.state === J.STOPPED) &&
      retObj?.status === 'ok' &&
      !isPartial,
  );
  const settledCompleted = (verified || settledCleanUnderInterrupt) && !isPartial;

  if (settledCompleted) {
    settleEarlyExecutedPlanStep({
      plan,
      stepId: candStep.id,
      revisedInFlight,
      effects: asString(result.effects) ?? FX.CONFIRMED,
      confirmed,
      fact,
      now,
      watchId: watch.watchId,
    });
    host.events.append('interleave_completed', {
      plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: candStep.id, watch_id: watch.watchId,
      status: 'completed', ...(confirmed !== undefined ? { confirmed } : {}),
    });
    host.events.append(
      'plan_progress',
      { plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: candStep.id, interleaved: true },
      { noise: true, foldKey: `plan:${plan.id}` },
    );
    if (job.stopping || job.yieldRequested || job.planCancelled) return 'break';
    return 'continue';
  }

  if (job.stopping || job.yieldRequested || job.planCancelled) {
    if (confirmed !== undefined || (remaining !== null && remaining > 0)) {
      state.partialSteps[candStep.id] = {
        step_id: candStep.id, status: 'partial', interleaved: true, watch_id: watch.watchId,
        confirmed, remaining, reason: job.stopping ? 'stopped' : 'yielded_to_owner', at: now,
      };
    }
    return 'break';
  }

  state.attemptedWatchByStep[candStep.id] = watch.watchId;
  state.partialSteps[candStep.id] = {
    step_id: candStep.id, status: 'partial', interleaved: true, watch_id: watch.watchId,
    ...(confirmed !== undefined ? { confirmed } : {}), remaining,
    reason: asString(retObj?.reason) ?? reason ?? 'partial', at: now,
  };
  host.events.append('interleave_partial', {
    plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: candStep.id, watch_id: watch.watchId,
    status: 'partial', ...(confirmed !== undefined ? { confirmed } : {}),
    ...(remaining !== null ? { remaining } : {}),
    reason: asString(retObj?.reason) ?? reason ?? 'partial',
  });
  return 'continue';
}

export function selectNextQueueEntryWithInterleave(
  exec: DaemonExecutionState,
  host: PlanInterleaveHostPort,
): QueueDrainSelection {
  if (exec.jobQueue.length === 0) return { kind: 'empty' };
  const smeltWatch = host.smeltWatch;
  if (!smeltWatch) return { kind: 'launch', index: 0, entry: exec.jobQueue[0], interleaved: false };

  const now = host.events.clock();
  smeltWatch.evaluateDueWatches(now);

  const head = exec.jobQueue[0];
  if (head.invocation.mode !== 'playbook') return { kind: 'launch', index: 0, entry: head, interleaved: false };

  const body = host.getBody();
  const worldKey = host.activeWorldKey();
  const dimension = safeBodyDimension(body);
  const currentEpoch = host.getEpoch();

  const smeltBlock = smeltWatch.findBlockingWatchForStep(head.invocation, body?.slotSnapshot?.(), worldKey, { dimension });
  const headPlan = head.job.plan;
  const collectWaitWatch = !smeltBlock
    ? findWaitingCollectWatch(
        smeltWatch,
        head.invocation,
        worldKey,
        { planId: headPlan?.id ?? null, planRev: headPlan?.rev ?? null, dimension },
        now,
      )
    : null;
  if (!smeltBlock && !collectWaitWatch) return { kind: 'launch', index: 0, entry: head, interleaved: false };

  const waitWatch = smeltBlock?.watch ?? collectWaitWatch!;
  const isReconcile = waitWatch.phase === SMELT_PHASES.RECONCILE_REQUIRED;
  const remainingWaitMs = waitWatch.dueAt !== null ? waitWatch.dueAt - now : null;
  const pauseReason = isReconcile ? 'smelt_reconcile_required' : smeltBlock ? 'awaiting_smelt_output' : 'awaiting_smelt_checkback';
  if (isReconcile || waitWatch.phase !== SMELT_PHASES.SMELT_LOADED || remainingWaitMs === null || remainingWaitMs <= 0) {
    return { kind: 'pause', reason: pauseReason, detail: { watch_id: waitWatch.watchId } };
  }

  const cleanCheck = checkCleanTaskSwitchState({
    body, arbiter: host.arbiter, stopLatch: host.stopLatch, currentEpoch,
    hasPendingOwnerDirective: host.hasPendingOwnerDirective?.() ?? false,
  });
  if (!cleanCheck.clean) {
    host.events.append('interleave_skipped', { blocked_job_id: head.job.id, watch_id: waitWatch.watchId, reason: cleanCheck.reason });
    return { kind: 'pause', reason: pauseReason, detail: { watch_id: waitWatch.watchId, interleave_skipped_reason: cleanCheck.reason } };
  }

  const slotInfo = readInterleaveSlotInfo(body, currentEpoch);
  const profile = host.getProfile?.();
  const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;
  const candidateReports: Array<{ job_id: string; eligible: boolean; reason?: string }> = [];

  for (let k = 1; k < exec.jobQueue.length; k++) {
    const entry = exec.jobQueue[k];
    const mainInvs: UnknownRecord[] = [];
    for (let m = 0; m < k; m++) {
      if (exec.jobQueue[m].invocation.mode === 'playbook') mainInvs.push(exec.jobQueue[m].invocation);
    }
    const reservations = collectMainTaskReservations({
      watches: [waitWatch], mainInvocations: mainInvs, profileMeta, inventoryCounts: slotInfo.ok ? slotInfo.counts : {},
    });
    const verdict = evaluateInterleaveCandidate(
      { id: entry.job.id, mode: asString(entry.invocation.mode), invocation: entry.invocation, strictOrder: entry.job.strictOrder === true },
      {
        body, currentEpoch, worldKey, worldProfile: profile, dimension, now,
        availableWindowMs: remainingWaitMs, returnPos: waitWatch.furnacePos, smeltWatch,
        reservedItems: reservations.reservedItems, reservedTools: reservations.reservedTools,
        requiredFreeSlots: reservations.requiredFreeSlots,
        unknownMaterialDemands: reservations.unknownMaterialDemands,
      },
    );
    if (verdict.eligible) {
      entry.invocation = verdict.dispatchInvocation;
      entry.job.interleaved = true;
      entry.job.interleaveMeta = {
        watch_id: waitWatch.watchId, blocked_job_id: head.job.id, original_queue_pos: k + 1,
        estimated_ms: verdict.estimate.totalEstimatedMs, reserved_free_slots: verdict.requiredFreeSlots,
      };
      host.events.append('interleave_started', {
        job_id: entry.job.id, blocked_job_id: head.job.id, original_queue_pos: k + 1, watch_id: waitWatch.watchId,
        remaining_wait_ms: remainingWaitMs, estimated_ms: verdict.estimate.totalEstimatedMs,
        reserved_items: verdict.reservedItems, reserved_free_slots: verdict.requiredFreeSlots,
      });
      return { kind: 'launch', index: k, entry, interleaved: true, watch: waitWatch };
    }
    candidateReports.push({ job_id: entry.job.id, eligible: false, reason: verdict.reason });
  }

  const skipReason = candidateReports[0]?.reason ?? 'no_eligible_candidate';
  host.events.append('interleave_skipped', {
    blocked_job_id: head.job.id, watch_id: waitWatch.watchId, reason: skipReason,
    ...(candidateReports.length ? { candidates: candidateReports } : {}),
  });
  return { kind: 'pause', reason: pauseReason, detail: { watch_id: waitWatch.watchId, interleave_skipped_reason: skipReason } };
}

export function buildPlanInterleaveStatus(plan: PlanRecord): UnknownRecord | null {
  const st = plan.interleaveState;
  if (!st) return null;
  const partialKeys = Object.keys(st.partialSteps);
  return {
    ...(st.activeStepId ? { active_step_id: st.activeStepId } : {}),
    ...(st.blockedStepId ? { blocked_step_id: st.blockedStepId } : {}),
    ...(st.activeWatchId ? { active_watch_id: st.activeWatchId } : {}),
    settled_steps: Object.keys(st.settledSteps),
    ...(partialKeys.length ? { partial_steps: structuredClone(st.partialSteps) } : {}),
    ...(st.lastDecision ? { last_decision: structuredClone(st.lastDecision) } : {}),
  };
}

export function buildActiveInterleaveSummary(activeJob: JobRecord | null | undefined): UnknownRecord | null {
  if (!activeJob) return null;
  const st = activeJob.plan?.interleaveState;
  if (st?.activeStepId) {
    return {
      job_id: activeJob.id, plan_id: activeJob.plan!.id, step_id: st.activeStepId,
      blocked_step_id: st.blockedStepId, watch_id: st.activeWatchId,
    };
  }
  if (activeJob.interleaved && activeJob.interleaveMeta) {
    return { job_id: activeJob.id, ...activeJob.interleaveMeta };
  }
  return null;
}

export function recordQueuedInterleaveCompletion(
  job: JobRecord,
  result: ActionReceipt,
  events: EventLog,
): void {
  if (!job.interleaved || job.plan) return;
  if (asRecord(job.interleaveMeta)?.enroute_detour === true) return;
  const retObj = asRecord(result.returned);
  const confirmed = retObj?.confirmedByItem ?? retObj?.confirmed;
  const remaining = asNumber(retObj?.remaining) ?? null;
  const watchId = asString(job.interleaveMeta?.watch_id) ?? null;
  const isOk = result.state === 'ok' && result.effects !== FX.UNKNOWN && retObj?.status !== 'partial' && !(remaining !== null && remaining > 0);
  events.append(isOk ? 'interleave_completed' : 'interleave_partial', {
    job_id: job.id, ...(watchId ? { watch_id: watchId } : {}),
    status: isOk ? 'completed' : 'partial',
    ...(confirmed !== undefined ? { confirmed } : {}),
    ...(remaining !== null ? { remaining } : {}),
    ...(!isOk ? { reason: asString(retObj?.reason) ?? asString(result.reason) ?? 'incomplete' } : {}),
  });
}
