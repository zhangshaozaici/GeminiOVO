import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  PLAN_STATES as P,
  classifyReceipt,
} from '../contracts/index.js';
import { REVOKE_REASONS, type ActionArbiter, type ArbiterOpContext, type BodyLease } from './action-arbiter.js';
import { safeBodyDimension } from './body-accessors.js';
import type { DaemonExecutionState, DaemonRuntimeView } from './daemon-host.js';
import type { FlightRecorder } from './flight-recorder.js';
import type { MetricsTracker } from './metrics-tracker.js';
import type { ProjectManager } from './project-manager.js';
import { buildPlanInterleaveStatus, recordQueuedInterleaveCompletion } from './interleave-scheduler.js';
import { recordQueuedDetourJobFinished } from './enroute-detour-scheduler.js';
import type { EnrouteJourneyTracker } from './enroute-detour.js';
import type { SmeltWatchManager } from './smelt-watch.js';
import { buildTransferReconciliationClue } from './transfer-reconciliation.js';
import type { UnresolvedWriteLedger } from './unresolved-writes.js';
import { buildJobReceiptTrace, projectCompactReceipt } from './receipt-projector.js';
import {
  asRecord,
  asString,
  type ActionReceipt,
  type CombatTrack,
  type CommandPolicyLike,
  type DaemonRunnerLike,
  type JobRecord,
  type PlanRecord,
  type ProfileMetaLike,
  type RunnerJobHandle,
  type StopLatchLike,
  type TacticalFrameLike,
  type UnknownRecord,
} from './types.js';

const SOFT_BLOCK_REASONS = new Set([
  'no_targets_found',
  'insufficient_mob_drops',
  'insufficient_food_stock',
  'raw_food_needs_smelt',
  'move_timeout',
  'no_path',
  'out_of_reach',
  'search_budget',
  'no_placement_pose',
  'zero_progress_loop',
  'break_budget_exhausted',
  'missing_coal',
  'no_eligible_mob_killed',
  'dig_confirm_timeout',
  'no_stance',
  'slow_dig_blocked',
]);

export interface JobOwnerChatPort {
  canSpeak: (opts?: { lane?: string; silent?: boolean }) => boolean;
  recordSpeech: (opts: { lane?: string }) => void;
  verifyCommitmentsFromDropReceipt?: (opts: UnknownRecord) => void;
  verifyCommitmentsFromContainerReceipt?: (opts: UnknownRecord) => void;
  handlePostCombat: (remark: UnknownRecord) => void;
  handleTacticalTransition?: (prev: TacticalFrameLike | null | undefined, next: TacticalFrameLike) => void;
  triggerMicroExpression?: (kind: string, opts?: UnknownRecord) => void;
}

export interface JobMissionSupervisorPort {
  start: (invocation: UnknownRecord, opts: UnknownRecord) => RunnerJobHandle;
}

export interface DispatchOpContext extends ArbiterOpContext {
  signal?: AbortSignal;
  captureReceipt?: (cap: string, args: UnknownRecord) => ((receipt: ActionReceipt) => void) | void;
}

export interface JobQueueManagerHost extends DaemonRuntimeView {
  getRunner: () => DaemonRunnerLike;
  getCommandPolicy: () => CommandPolicyLike;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  profileHints: (meta?: ProfileMetaLike | null) => UnknownRecord;
  getPlaybookOverrideDir: () => string | undefined;
  getInstanceId: () => string;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  getBodyReservationMs: () => number;
  isReflexTransition: () => boolean;
  arbiter: ActionArbiter;
  stopLatch: StopLatchLike;
  metrics: MetricsTracker;
  trace: FlightRecorder;
  ownerChat: JobOwnerChatPort;
  projectManager: ProjectManager;
  smeltWatch?: SmeltWatchManager;
  enrouteDetour?: EnrouteJourneyTracker;
  sharedMemoryRecall?: { guardPublicSay?: (opts: { text: string; replyTo?: number | null }) => void } | null;
  missionSupervisor: JobMissionSupervisorPort;
  ready: () => void;
  assertOwnerHaltAcked: (clientAckSeq?: number) => void;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
  hasPendingOwnerDirective: (clientAckSeq?: number) => boolean;
  getLatestDrainAckSeq?: () => number;
  syncLiveContainersToMemory: (worldKey?: string) => void;
  recordPhase: (phase: string, ms: unknown) => void;
  resumeAutonomy: () => void;
  clearWorkAndReturnIntent: (reason: unknown, opts?: { clearWork?: boolean; notifyCommand?: boolean }) => void;
  setWorkAnchor: (pos: unknown, opts?: { epoch?: number; stopGeneration?: number; dimension?: string | null }) => void;
  rememberDiscardedDrops: (ids: unknown, item?: unknown, count?: unknown) => void;
  finalizeCombatTrack: (track: CombatTrack | null, resOrErr?: unknown, opts?: { checkHand?: boolean }) => void;
  tacticalFrame: () => TacticalFrameLike | null;
  compactRuntimeSnapshot: () => UnknownRecord | null;
  getRequestSignature?: (id: string) => string | null;
  unresolvedWrites?: UnresolvedWriteLedger;
  pruneJobs: () => void;
  metricsSnapshot: (opts?: UnknownRecord) => UnknownRecord;
  wakeAdmissionWaiters: () => void;
  bodyNeedsAdmissionWait: (opts?: { yieldCombat?: boolean }) => boolean;
  waitReflexRecoveryStep: (maxMs: number, signal?: AbortSignal) => Promise<void>;
  resumePlan: (command: { plan_id: string; expected_rev: number; [key: string]: unknown }) => PlanRecord;
  createPlanRecord: (
    invocation: UnknownRecord,
    opts?: { queued?: boolean; reclaimablePlanIds?: ReadonlySet<string> },
  ) => { plan: PlanRecord; retired: PlanRecord | undefined };
  publishPlan: (plan: PlanRecord) => void;
  chargePlan: (plan: PlanRecord, kind: string) => void;
  runPlan: (
    job: JobRecord,
    dispatch: unknown,
    getTactical: (initial?: boolean) => TacticalFrameLike | null,
    checkScope: () => void,
  ) => Promise<ActionReceipt>;
}

export function listQueuedJobSummaries(exec: DaemonExecutionState): UnknownRecord[] {
  return exec.jobQueue.map((entry, idx) => {
    const { job } = entry;
    const summary = job.inputSummary;
    return {
      pos: idx + 1,
      job_id: job.id,
      ...(job.requestId ? { request_id: job.requestId } : {}),
      mode: summary?.mode ?? 'code',
      ...(summary?.playbook ? { playbook: summary.playbook } : {}),
      ...(job.intent ? { intent: job.intent } : {}),
      ...(job.reason ? { reason: job.reason } : {}),
      ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, steps: job.plan.steps.length } : {}),
    };
  });
}

export function emitQueueLowWaterEvent(
  exec: DaemonExecutionState,
  host: JobQueueManagerHost,
  job: JobRecord,
  extra: UnknownRecord = {},
): void {
  if (exec.jobQueue.length > 0 || exec.queuePaused) return;
  host.metrics.recordQueueEvent('low_water', { depth: 0 });
  host.events.append(
    'queue_low_water',
    {
      active_job_id: job.id,
      ...(job.intent ? { active_intent: job.intent } : {}),
      ...(job.reason ? { active_reason: job.reason } : {}),
      ...(job.plan
        ? {
            plan_id: job.plan.id,
            plan_rev: job.plan.rev,
            current_step: job.plan.current,
            remaining_steps: Math.max(0, job.plan.steps.length - job.plan.next),
          }
        : {}),
      queue_len: 0,
      ...extra,
    },
    { attentionOnly: true, supersedeKey: 'queue_low_water' },
  );
  host.trace.record({
    cat: 'queue',
    event: 'queue_low_water',
    job_id: job.id,
    plan_id: job.plan?.id ?? null,
    request_id: job.requestId ?? null,
    step_id: job.plan?.current ?? null,
    ok: true,
    detail: { queueLen: 0, ...extra },
  });
}

export function pauseQueueState(
  exec: DaemonExecutionState,
  host: JobQueueManagerHost,
  reason: string,
  {
    job = null,
    plan = null,
    querySeq = null,
    stall = null,
  }: {
    job?: JobRecord | null;
    plan?: PlanRecord | null;
    querySeq?: number | null;
    stall?: UnknownRecord | null;
    result?: ActionReceipt | null;
  } = {},
): boolean {
  if (!exec.jobQueue.length || exec.queuePaused) return false;
  exec.queuePaused = true;
  exec.queuePauseReason = reason;
  host.metrics.recordQueueEvent('pause', { depth: exec.jobQueue.length });
  host.events.append('queue_paused', {
    reason,
    queue_len: exec.jobQueue.length,
    head_job_id: exec.jobQueue[0]?.job.id ?? null,
    queued_jobs: listQueuedJobSummaries(exec),
    ...(job ? { trigger_job_id: job.id } : {}),
    ...(plan ? { plan_id: plan.id, plan_rev: plan.rev } : {}),
    ...(querySeq != null ? { query_seq: querySeq } : {}),
    ...(stall ? { stall } : {}),
  });
  host.trace.record({
    cat: 'queue',
    event: 'queue_paused',
    level: 'warn',
    job_id: job?.id ?? null,
    plan_id: plan?.id ?? null,
    request_id: job?.requestId ?? null,
    step_id: plan?.current ?? null,
    ok: false,
    reason,
    detail: { queueLen: exec.jobQueue.length },
  });
  host.projectManager?.updateTurnState?.({
    worldKey: host.activeWorldKey(),
    phase: 'needs_decision',
    trigger: 'queue_paused',
    queueLen: exec.jobQueue.length,
    queuePaused: true,
    activeJobId: exec.active?.id ?? null,
  });
  return true;
}

export function publishJobReceiptFlow(
  exec: DaemonExecutionState,
  host: JobQueueManagerHost,
  job: JobRecord,
  result: ActionReceipt,
  {
    compactEligible,
    diagnosticRows,
    cancelAsyncLowWater,
    onDrainQueue,
  }: {
    compactEligible?: boolean;
    diagnosticRows?: unknown[] | null;
    cancelAsyncLowWater: () => void;
    onDrainQueue: () => void;
  },
): ActionReceipt {
  cancelAsyncLowWater();
  const { id, plan } = job;
  if (plan) plan.finishing = false;
  const planInterleave = plan ? buildPlanInterleaveStatus(plan) : null;
  const interleavedSteps = Array.isArray(planInterleave?.settled_steps) ? planInterleave.settled_steps : [];
  const unknownEffects = result?.effects === FX.UNKNOWN || classifyReceipt(result).isUnknown;
  const reconciliation = unknownEffects
    ? (plan?.reconciliation ?? buildTransferReconciliationClue({ job, plan, invocation: job.invocation, result, body: host.getBody() }))
    : null;
  const receipt: ActionReceipt = {
    ...result,
    daemon_instance_id: host.getInstanceId(),
    job_id: id,
    ...(job.interleaved ? { interleaved: true, ...(job.interleaveMeta ? { interleave: job.interleaveMeta } : {}) } : {}),
    ...(reconciliation ? { reconciliation: structuredClone(reconciliation) } : {}),
    ...(plan
      ? {
          plan_id: plan.id,
          plan_rev: plan.rev,
          plan_state: plan.state,
          blocker: plan.blocker,
          ...(plan.lastRemainingNeed ? { remaining_need: structuredClone(plan.lastRemainingNeed) } : {}),
          ...(interleavedSteps.length ? { interleaved_steps: interleavedSteps } : {}),
          ...(planInterleave ? { interleave: planInterleave } : {}),
        }
      : {}),
  };
  const isAlive = !host.isClosed() && !host.isDisconnecting();
  const retObj = asRecord(result?.returned);
  const retEsc = asRecord(retObj?.escalation);
  const errObj = asRecord(result?.error);
  const errDetails = asRecord(errObj?.details);
  const stall = asRecord(retObj?.stall ?? plan?.blocker?.stall);
  const jobLease = job.lease as BodyLease | null | undefined;
  const activeWriteFence = Boolean(host.arbiter.dirty || host.arbiter.hasActiveWriteFence?.(jobLease?.mutationRecord ?? null));
  const escalated = retObj?.status === 'escalate' || retObj?.escalation != null || result?.escalation != null;
  const planBlocked = Boolean(plan && (plan.state === P.NEEDS_ATTENTION || plan.state === P.OWNER_HOLD));
  const yielded = result?.reason === 'owner_query_yield' || job.yieldRequested;
  const preemptedByVitalEscape = Boolean(
    !unknownEffects &&
      !activeWriteFence &&
      !host.stopLatch.halted &&
      (job.revokeReason === REVOKE_REASONS.PREEMPTED || asString(result?.reason) === REVOKE_REASONS.PREEMPTED),
  );
  const stoppedUnexpected = result?.state === J.STOPPED && !job.explicitStop && !preemptedByVitalEscape;
  const stalled = Boolean(stall || retObj?.reason === 'stall_deferred' || plan?.blocker?.reason === 'stall_deferred');
  const fatalError = result?.state === J.ERROR;
  const errCode = asString(errObj?.code);
  const retReason = asString(retEsc?.reason) ?? asString(retObj?.reason);
  const blockReason =
    retReason ?? asString(errDetails?.reason) ?? asString(plan?.blocker?.reason) ?? asString(result?.reason);
  const isHardApprovalEscalation =
    retReason === 'owner_halt_unacknowledged' ||
    retReason === 'diamond_craft_requires_approval' ||
    retReason === 'cross_dimension_forbidden' ||
    retReason === 'protected_region' ||
    retReason === 'policy_denied';
  const isHardErrorCode =
    errCode === E.NOT_CONNECTED ||
    errCode === E.EPOCH_STALE ||
    errCode === E.BODY_DIRTY ||
    errCode === E.UNCONFIRMED_EFFECT;
  const isSoftBlockReason = Boolean(
    (blockReason && SOFT_BLOCK_REASONS.has(blockReason)) || (errCode === E.TIMEOUT && blockReason === 'move_timeout'),
  );
  const isSoftObjectiveBlocked = Boolean(
    !unknownEffects &&
      !activeWriteFence &&
      !stalled &&
      !yielded &&
      !stoppedUnexpected &&
      !isHardApprovalEscalation &&
      !isHardErrorCode &&
      (isSoftBlockReason || errCode === E.OBJECTIVE_BLOCKED || (escalated && (!errCode || errCode === E.OBJECTIVE_BLOCKED))),
  );
  const nextQueued = exec.jobQueue[0];
  const nextQueuedCmd = asRecord(nextQueued?.invocation?.command);
  const nextDependsOnPlan = Boolean(plan && nextQueuedCmd?.op === 'resume' && nextQueuedCmd?.plan_id === plan.id);
  const planOnBlock = asString(plan?.on_block);
  const planHasUnfinishedChain = Boolean(
    plan && (plan.steps.length > 1 || plan.next < plan.steps.length || plan.blocker?.requires_revision === true),
  );
  const planBlocksQueue = Boolean(
    planBlocked &&
      (plan?.state === P.OWNER_HOLD ||
        nextDependsOnPlan ||
        planOnBlock === 'pause' ||
        (!isSoftObjectiveBlocked && planOnBlock !== 'continue') ||
        (planOnBlock !== 'continue' && planHasUnfinishedChain)),
  );
  const shouldPauseQueue = Boolean(
    unknownEffects ||
      activeWriteFence ||
      stoppedUnexpected ||
      planBlocksQueue ||
      yielded ||
      stalled ||
      ((fatalError || escalated) && !isSoftObjectiveBlocked),
  );
  if (exec.jobQueue.length === 0 && exec.queuePaused) {
    exec.queuePaused = false;
    exec.queuePauseReason = null;
  }
  const willPauseQueue = exec.jobQueue.length > 0 && (exec.queuePaused || (isAlive && shouldPauseQueue));
  const event = host.events.append('job_finished', {
    ...receipt,
    queue_remaining: exec.jobQueue.length,
    queue_paused: willPauseQueue,
    ...(escalated ? { escalated: true } : {}),
  });
  host.trace.record({
    ...buildJobReceiptTrace(id, plan?.id ?? null, result),
    request_id: job.requestId ?? null,
    step_id: plan?.current ?? null,
  });
  job.receipt = { ...receipt, final_event_seq: event.seq };
  job.compactReceipt = projectCompactReceipt(job.receipt, compactEligible, diagnosticRows);
  const jobLeaseForEpoch = job.lease as BodyLease | null | undefined;
  const capturedWorldKey = job.worldKey ?? plan?.worldKey ?? host.activeWorldKey();
  if (unknownEffects) {
    const signature = job.dedupSig ?? (job.requestId ? host.getRequestSignature?.(job.requestId) ?? null : null);
    if (host.unresolvedWrites?.hasUnresolvedForJob(id)) {
      host.unresolvedWrites.attachJobReceipt(id, {
        requestId: job.requestId ?? null,
        signature,
        reconciliation,
        receipt: job.receipt,
        compactReceipt: job.compactReceipt,
      });
    } else if (job.hasLocalUnknownWrite || !(plan && host.unresolvedWrites?.hasUnresolvedForPlan(plan.id))) {
      host.unresolvedWrites?.record({
        requestId: job.requestId ?? null,
        signature,
        jobId: id,
        planId: plan?.id ?? null,
        planRev: plan?.rev ?? null,
        stepId: plan?.current ?? null,
        worldKey: capturedWorldKey,
        epoch: job.epoch ?? jobLeaseForEpoch?.epoch ?? host.getEpoch(),
        reconciliation,
        receipt: job.receipt,
        compactReceipt: job.compactReceipt,
      });
    }
  }
  if (plan) {
    plan.finalSeq = event.seq;
    host.publishPlan(plan);
  }
  delete job.handle;
  delete job.lease;
  if (exec.active === job) exec.active = null;
  if (isAlive) {
    if (!plan) {
      recordQueuedDetourJobFinished(job, result, host.enrouteDetour, host.events);
      recordQueuedInterleaveCompletion(job, result, host.events);
      const bodyDim = host.getState() === C.READY ? safeBodyDimension(host.getBody()) : null;
      host.smeltWatch?.recordFromReceipt({
        worldKey: capturedWorldKey,
        dimension: bodyDim,
        jobId: id,
        receiptId: id,
        invocation: job.invocation ?? null,
        receipt,
      });
    }
    const isReady = host.getState() === C.READY;
    if (isReady) host.syncLiveContainersToMemory();
    const snapshot = isReady
      ? (() => {
          try {
            return host.getBody()?.snapshot?.() ?? null;
          } catch {
            return null;
          }
        })()
      : null;
    let pausedNow = false;
    if (exec.jobQueue.length > 0 && !exec.queuePaused && shouldPauseQueue) {
      const pauseReason = yielded
        ? 'owner_query_yield'
        : unknownEffects
          ? 'unknown_effects'
          : stalled
            ? 'stall_deferred'
            : stoppedUnexpected
              ? (asString(result?.reason) ?? 'job_stopped')
              : planBlocked
                ? (plan?.blocker?.reason ?? plan?.state ?? 'plan_blocked')
                : escalated
                  ? (asString(retObj?.reason) ?? 'escalated')
                  : (asString(errObj?.code) ?? 'job_error');
      pausedNow = pauseQueueState(exec, host, pauseReason, { job, plan, stall, result });
    }
    const emitEvent = Boolean(pausedNow || stalled || planBlocked || (escalated && exec.jobQueue.length === 0));
    host.projectManager.onJobCompleted({
      worldKey: host.activeWorldKey(),
      job,
      result,
      plan,
      snapshot,
      hasPendingOwnerDirective: host.hasPendingOwnerDirective(),
      stall,
      emitEvent,
      queueLen: exec.jobQueue.length,
      queuePaused: exec.queuePaused,
      trigger: pausedNow ? 'queue_paused' : undefined,
    });
    if (
      !exec.active &&
      !exec.queuePaused &&
      exec.jobQueue.length > 0 &&
      host.getState() === C.READY &&
      !host.stopLatch.halted &&
      !host.arbiter.dirty
    ) {
      exec.lastQueueFinishMono = performance.now();
      const handoff = host.getRunner()?.waitForHandoff?.();
      if (handoff) {
        void Promise.race([
          handoff.catch(() => {}),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 120);
            t.unref?.();
          }),
        ]).then(onDrainQueue);
      } else {
        queueMicrotask(onDrainQueue);
      }
    }
  }
  host.pruneJobs();
  host.metrics.scheduleFlush(() => host.metricsSnapshot({ includeDiagnosis: false }));
  return job.receipt;
}
