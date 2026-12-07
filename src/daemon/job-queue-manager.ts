import { randomUUID } from 'node:crypto';
import {
  AUTONOMY_TIERS,
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  PLAN_STATES as P,
  ContractError,
  classifyReceipt,
  isValidPoint,
  mergeEffects,
  normalizeError,
} from '../contracts/index.js';
import { REVOKE_REASONS, withMutationEvidence, type ActionArbiter, type ArbiterOpContext, type BodyLease, type BodyWriteContext } from './action-arbiter.js';
import { safeBodyDimension, safeBodyPos, safeHandItem } from './body-accessors.js';
import type { DaemonExecutionState, DaemonRuntimeView } from './daemon-host.js';
import type { FlightRecorder } from './flight-recorder.js';
import type { MetricsTracker } from './metrics-tracker.js';
import type { ProjectManager } from './project-manager.js';
import {
  buildCompactBodyProgress,
  buildJobReceiptTrace,
  capabilities,
  classifyCapabilityOutcome,
  extractCapSubAction,
  navigationPhases,
  planWriteProof,
  projectCompactReceipt,
  recordPlanWrite,
  summarizeProgressMetrics,
  type PlanCheckpoint,
} from './receipt-projector.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type CombatTrack,
  type CommandPolicyLike,
  type DaemonEventRecord,
  type DaemonRunnerLike,
  type JobQueueEntry,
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
]);

export interface JobOwnerChatPort {
  canSpeak?: (opts: { lane?: string; silent?: boolean }) => boolean;
  canNarrate: () => boolean;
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
  missionSupervisor: JobMissionSupervisorPort;
  ready: () => void;
  assertOwnerHaltAcked: (clientAckSeq?: number) => void;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
  hasPendingOwnerDirective: (clientAckSeq?: number) => boolean;
  getLatestDrainAckSeq?: () => number;
  syncLiveContainersToMemory: (worldKey?: string) => void;
  adviseForEvent: (eventType: string, extra?: UnknownRecord) => { id: string; tip: string; src?: string }[] | undefined;
  recordPhase: (phase: string, ms: unknown) => void;
  recordBodyState: (state: string) => void;
  resumeAutonomy: () => void;
  cancelPendingOwnerAcks: (opts?: UnknownRecord) => void;
  clearWorkAndReturnIntent: (reason: unknown, opts?: { clearWork?: boolean; notifyCommand?: boolean }) => void;
  setWorkAnchor: (pos: unknown, opts?: { epoch?: number; stopGeneration?: number; dimension?: string | null }) => void;
  rememberDiscardedDrops: (ids: unknown, item?: unknown, count?: unknown) => void;
  finalizeCombatTrack: (track: CombatTrack | null, resOrErr?: unknown, opts?: { checkHand?: boolean }) => void;
  tacticalFrame: () => TacticalFrameLike | null;
  compactRuntimeSnapshot: () => UnknownRecord | null;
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
  runPlan: (job: JobRecord, dispatch: unknown, getTactical: (initial?: boolean) => TacticalFrameLike | null, checkScope: () => void) => Promise<ActionReceipt>;
}

export class JobQueueManager {
  private readonly exec: DaemonExecutionState;
  private readonly host: JobQueueManagerHost;

  constructor(exec: DaemonExecutionState, host: JobQueueManagerHost) {
    this.exec = exec;
    this.host = host;
  }

  buildJobMeta(invocation: UnknownRecord | null | undefined, plan: PlanRecord | null | undefined): { inputSummary: UnknownRecord; scriptSourceChars: number } {
    const isPlaybook = invocation?.mode === 'playbook';
    const invParams = asRecord(invocation?.params);
    const inputSummary: UnknownRecord = plan
      ? { mode: 'pipeline', plan_id: plan.id, plan_rev: plan.rev }
      : isPlaybook
        ? {
            mode: 'playbook',
            playbook: invocation?.playbook,
            ...(invParams && Object.keys(invParams).length
              ? { params: JSON.parse(JSON.stringify(invParams)) }
              : {}),
            ...(invocation?.version !== undefined ? { version: invocation.version } : {}),
          }
        : { mode: 'code', code_chars: String(invocation?.code ?? '').length };
    const scriptSourceChars = plan
      ? JSON.stringify(invocation?.command).length
      : isPlaybook
        ? JSON.stringify({
            playbook: invocation?.playbook,
            ...(invParams && Object.keys(invParams).length ? { params: invParams } : {}),
            ...(invocation?.version !== undefined ? { version: invocation.version } : {}),
          }).length
        : String(invocation?.code ?? '').length;
    return { inputSummary, scriptSourceChars };
  }

  listQueuedJobs(): UnknownRecord[] {
    return this.exec.jobQueue.map((entry, idx) => {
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

  emitQueueLowWater(job: JobRecord, extra: UnknownRecord = {}): void {
    if (this.exec.jobQueue.length > 0 || this.exec.queuePaused) return;
    this.host.metrics.recordQueueEvent('low_water', { depth: 0 });
    this.host.events.append(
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
    this.host.trace.record({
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

  removeQueuedAt(idx: number, reason = 'stopped'): ActionReceipt | null {
    if (idx < 0 || idx >= this.exec.jobQueue.length) return null;
    const [entry] = this.exec.jobQueue.splice(idx, 1);
    const { job, doneDeferred } = entry;
    job.queued = false;
    job.stopping = true;
    const { plan } = job;
    if (plan && plan.state !== P.COMPLETED && plan.state !== P.CANCELLED) {
      plan.steps = plan.steps.slice(0, plan.next);
      plan.retry = null;
      plan.state = P.CANCELLED;
      plan.blocker = null;
      this.host.publishPlan(plan);
    }
    const receipt: ActionReceipt = {
      state: J.STOPPED,
      effects: FX.CONFIRMED,
      dispatch: 'notSent',
      reason,
      elapsed_ms: 0,
      api_calls: 0,
      daemon_instance_id: this.host.getInstanceId(),
      job_id: job.id,
      ...(plan ? { plan_id: plan.id, plan_rev: plan.rev, plan_state: plan.state, blocker: null } : {}),
    };
    job.receipt = receipt;
    job.compactReceipt = projectCompactReceipt(receipt, undefined, undefined);
    doneDeferred.resolve(receipt);
    if (this.exec.jobQueue.length === 0 && this.exec.queuePaused) {
      this.exec.queuePaused = false;
      this.exec.queuePauseReason = null;
    }
    this.host.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      queueLen: this.exec.jobQueue.length,
      queuePaused: this.exec.queuePaused,
      activeJobId: this.exec.active?.id ?? null,
    });
    this.host.pruneJobs();
    return receipt;
  }

  clearJobQueue(reason = 'stopped'): number {
    const count = this.exec.jobQueue.length;
    while (this.exec.jobQueue.length > 0) {
      this.removeQueuedAt(0, reason);
    }
    this.exec.queuePaused = false;
    this.exec.queuePauseReason = null;
    return count;
  }

  pauseQueue(
    reason: string,
    {
      job = null,
      plan = null,
      querySeq = null,
      stall = null,
      result = null,
    }: {
      job?: JobRecord | null;
      plan?: PlanRecord | null;
      querySeq?: number | null;
      stall?: UnknownRecord | null;
      result?: ActionReceipt | null;
    } = {},
  ): boolean {
    if (!this.exec.jobQueue.length || this.exec.queuePaused) return false;
    this.exec.queuePaused = true;
    this.exec.queuePauseReason = reason;
    const retObj = asRecord(result?.returned);
    const advisories = this.host.adviseForEvent('queue_paused', {
      failureReason: reason,
      playbook: job?.inputSummary?.playbook ?? retObj?.playbook ?? null,
      params: job?.inputSummary?.params ?? null,
      result,
      stall,
    });
    this.host.metrics.recordQueueEvent('pause', { depth: this.exec.jobQueue.length });
    this.host.events.append('queue_paused', {
      reason,
      queue_len: this.exec.jobQueue.length,
      head_job_id: this.exec.jobQueue[0]?.job.id ?? null,
      queued_jobs: this.listQueuedJobs(),
      ...(job ? { trigger_job_id: job.id } : {}),
      ...(plan ? { plan_id: plan.id, plan_rev: plan.rev } : {}),
      ...(querySeq != null ? { query_seq: querySeq } : {}),
      ...(stall ? { stall } : {}),
      ...(advisories ? { advisories } : {}),
    });
    this.host.trace.record({
      cat: 'queue',
      event: 'queue_paused',
      level: 'warn',
      job_id: job?.id ?? null,
      plan_id: plan?.id ?? null,
      request_id: job?.requestId ?? null,
      step_id: plan?.current ?? null,
      ok: false,
      reason,
      detail: { queueLen: this.exec.jobQueue.length },
    });
    this.host.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      phase: 'needs_decision',
      trigger: 'queue_paused',
      queueLen: this.exec.jobQueue.length,
      queuePaused: true,
      activeJobId: this.exec.active?.id ?? null,
    });
    return true;
  }

  enqueueJob(
    invocation: UnknownRecord,
    {
      client = 'local',
      clientAckSeq = 0,
      intent = null,
      reason = null,
      requestId = null,
      queueMode = 'append',
    }: {
      client?: string;
      clientAckSeq?: number;
      intent?: string | null;
      reason?: string | null;
      requestId?: string | null;
      queueMode?: 'append' | 'front' | 'replace';
    } = {},
  ): JobRecord {
    this.host.ready();
    this.host.assertOwnerHaltAcked(clientAckSeq);
    if (queueMode !== 'replace' && this.exec.jobQueue.length >= this.exec.maxQueueDepth) {
      throw new ContractError(E.BODY_BUSY, 'Foreground script queue is full.');
    }
    let plan: PlanRecord | null = null;
    let retired: PlanRecord | undefined = undefined;
    const reclaimablePlanIds =
      queueMode === 'replace'
        ? new Set(this.exec.jobQueue.map((e) => e.job.plan?.id).filter((id): id is string => Boolean(id)))
        : undefined;
    if (invocation?.mode === 'pipeline') {
      const cmd = asRecord(invocation.command);
      if (cmd?.op === 'resume') {
        plan = this.host.resumePlan(cmd as { plan_id: string; expected_rev: number; [key: string]: unknown });
      } else {
        ({ plan, retired } = this.host.createPlanRecord(invocation, { queued: true, reclaimablePlanIds }));
      }
    }
    if (queueMode === 'replace') {
      const cleared = this.clearJobQueue('queue_replaced');
      if (cleared > 0) this.host.metrics.recordQueueEvent('replace', { depth: 0 });
    }
    const { inputSummary, scriptSourceChars } = this.buildJobMeta(invocation, plan);
    const id = randomUUID();
    const doneDeferred = Promise.withResolvers<ActionReceipt>();
    doneDeferred.promise.catch(() => {});
    const job: JobRecord = {
      id,
      queued: true,
      stopping: false,
      receipt: null,
      synced: false,
      startedAt: null,
      queuedAt: Date.now(),
      inputSummary,
      plan,
      intent: intent ?? null,
      reason: reason ?? null,
      requestId: requestId ?? null,
      done: doneDeferred.promise,
      ...(plan ? { stepSilent: plan.silent } : {}),
    };
    if (plan) {
      plan.state = P.QUEUED;
      plan.jobId = id;
      plan.finalSeq = null;
      plan.blocker = null;
      if (retired) this.exec.plans.delete(retired.id);
      this.exec.plans.set(plan.id, plan);
    }
    const entry: JobQueueEntry = { job, invocation, scriptSourceChars, client, clientAckSeq, doneDeferred };
    if (queueMode === 'front') this.exec.jobQueue.unshift(entry);
    else this.exec.jobQueue.push(entry);
    this.exec.jobs.set(id, job);
    this.host.metrics.recordQueueEvent('enqueue', { depth: this.exec.jobQueue.length });
    this.host.trace.record({
      cat: 'queue',
      event: 'enqueue',
      job_id: id,
      plan_id: plan?.id ?? null,
      request_id: requestId ?? null,
      step_id: plan?.current ?? null,
      ok: true,
      detail: { mode: invocation?.mode ?? null, playbook: invocation?.playbook ?? null, queueMode, queueLen: this.exec.jobQueue.length },
    });
    this.host.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      queueLen: this.exec.jobQueue.length,
      queuePaused: this.exec.queuePaused,
      activeJobId: this.exec.active?.id ?? null,
    });
    return job;
  }

  replaceQueuedJob(
    replaceJobId: string,
    invocation: UnknownRecord,
    {
      client = 'local',
      clientAckSeq = 0,
      intent = null,
      reason = null,
      requestId = null,
    }: { client?: string; clientAckSeq?: number; intent?: string | null; reason?: string | null; requestId?: string | null } = {},
  ): JobRecord {
    this.host.ready();
    this.host.assertOwnerHaltAcked(clientAckSeq);
    const idx = this.exec.jobQueue.findIndex((e) => e.job.id === replaceJobId);
    if (idx < 0) {
      const existing = this.exec.jobs.get(replaceJobId);
      if (existing) {
        throw new ContractError(E.REQUEST_CONFLICT, 'Target job is no longer queued.', {
          details: {
            job_id: replaceJobId,
            state: existing.receipt?.state ?? (existing.stopping ? 'stopping' : J.RUNNING),
          },
        });
      }
      throw new ContractError(E.BAD_ARGUMENT, 'Unknown queued job_id.');
    }
    let plan: PlanRecord | null = null;
    let retired: PlanRecord | undefined = undefined;
    const targetPlanId = this.exec.jobQueue[idx]?.job.plan?.id;
    const reclaimablePlanIds = targetPlanId ? new Set([targetPlanId]) : undefined;
    if (invocation?.mode === 'pipeline') {
      const cmd = asRecord(invocation.command);
      if (cmd?.op === 'resume') {
        plan = this.host.resumePlan(cmd as { plan_id: string; expected_rev: number; [key: string]: unknown });
      } else {
        ({ plan, retired } = this.host.createPlanRecord(invocation, { queued: true, reclaimablePlanIds }));
      }
    }
    const { inputSummary, scriptSourceChars } = this.buildJobMeta(invocation, plan);
    const id = randomUUID();
    const doneDeferred = Promise.withResolvers<ActionReceipt>();
    doneDeferred.promise.catch(() => {});
    const job: JobRecord = {
      id,
      queued: true,
      stopping: false,
      receipt: null,
      synced: false,
      startedAt: null,
      queuedAt: Date.now(),
      inputSummary,
      plan,
      intent: intent ?? null,
      reason: reason ?? null,
      requestId: requestId ?? null,
      done: doneDeferred.promise,
      ...(plan ? { stepSilent: plan.silent } : {}),
    };
    if (plan) {
      plan.state = P.QUEUED;
      plan.jobId = id;
      plan.finalSeq = null;
      plan.blocker = null;
      if (retired) this.exec.plans.delete(retired.id);
      this.exec.plans.set(plan.id, plan);
    }
    this.removeQueuedAt(idx, 'queue_replaced');
    const entry: JobQueueEntry = { job, invocation, scriptSourceChars, client, clientAckSeq, doneDeferred };
    this.exec.jobQueue.splice(idx, 0, entry);
    this.exec.jobs.set(id, job);
    this.host.metrics.recordQueueEvent('replace', { depth: this.exec.jobQueue.length });
    this.host.trace.record({
      cat: 'queue',
      event: 'replace',
      job_id: id,
      plan_id: plan?.id ?? null,
      request_id: requestId ?? null,
      step_id: plan?.current ?? null,
      ok: true,
      detail: { replacedJobId: replaceJobId, pos: idx + 1, mode: invocation?.mode ?? null, playbook: invocation?.playbook ?? null, queueLen: this.exec.jobQueue.length },
    });
    this.host.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      queueLen: this.exec.jobQueue.length,
      queuePaused: this.exec.queuePaused,
      activeJobId: this.exec.active?.id ?? null,
    });
    return job;
  }

  launchQueuedEntry(entry: JobQueueEntry): void {
    const { job, invocation, scriptSourceChars, doneDeferred } = entry;
    job.queued = false;
    job.startedAt = Date.now();
    const { plan } = job;
    if (plan) {
      if (plan.epoch !== this.host.getEpoch() || plan.dimension !== safeBodyDimension(this.host.getBody())) {
        const err = new ContractError(E.EPOCH_STALE, 'Pipeline belongs to a previous connection epoch or dimension.');
        const res = { state: J.STOPPED, effects: FX.CONFIRMED, dispatch: 'notSent', elapsed_ms: 0, api_calls: 0, error: normalizeError(err) };
        plan.state = P.CANCELLED;
        plan.blocker = null;
        const receipt = this.publishJobReceipt(job, res);
        doneDeferred.resolve(receipt);
        return;
      }
      if (plan.deadlineMono == null) plan.deadlineMono = performance.now() + plan.budget.wallMs;
      plan.state = P.RUNNING;
      plan.jobId = job.id;
      plan.finalSeq = null;
      plan.blocker = null;
    }
    const admissionStarted = performance.now();
    let waitingForBody = false;
    try {
      waitingForBody = this.host.bodyNeedsAdmissionWait();
    } catch {
      waitingForBody = true;
    }
    let acquiredLease: BodyLease | null = null;
    const launch = () => {
      if (job.stopping || job.yieldRequested || job.receipt) {
        const code = job.revokeReason === REVOKE_REASONS.STALE ? E.EPOCH_STALE : E.INTERRUPTED;
        throw new ContractError(code, job.yieldRequested ? 'Queued job yielded before launch.' : 'Queued job stopped before launch.');
      }
      const lease = this.host.arbiter.acquire(job.id, this.host.getEpoch(), AUTONOMY_TIERS.COGNITIVE_TASK);
      acquiredLease = lease;
      job.lease = lease;
      delete job.reservation;
      const admissionElapsed = performance.now() - admissionStarted;
      const queueHandoffMs =
        this.exec.lastQueueFinishMono !== null
          ? Math.max(0, performance.now() - this.exec.lastQueueFinishMono)
          : undefined;
      this.exec.lastQueueFinishMono = null;
      this.host.metrics.recordQueueEvent('drain', { depth: this.exec.jobQueue.length, handoffMs: queueHandoffMs });
      const done = this.runJob(job, invocation, lease, scriptSourceChars, null);
      this.host.recordPhase('admission_wait_ms', admissionElapsed);
      return done;
    };
    this.exec.active = job;
    this.host.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      phase: 'acting',
      ...(job.intent ? { intent: job.intent } : {}),
      ...(job.reason ? { reason: job.reason } : {}),
      activeJobId: job.id,
      queueLen: this.exec.jobQueue.length,
      queuePaused: this.exec.queuePaused,
      persistIntent: Boolean(job.intent || job.reason),
    });
    const sourceMode = asString(invocation.mode) ?? 'code';
    const runPromise: Promise<ActionReceipt> = waitingForBody
      ? (() => {
          job.reservation = {
            epoch: this.host.getEpoch(),
            stopGeneration: this.host.stopLatch.stopGeneration,
            controller: new AbortController(),
            deadline: Math.min(performance.now() + this.host.getBodyReservationMs(), plan?.deadlineMono ?? Infinity),
          };
          this.host.wakeAdmissionWaiters();
          return Promise.resolve().then(() =>
            this.runReservedJob(job, launch, sourceMode, scriptSourceChars, admissionStarted),
          );
        })()
      : new Promise<ActionReceipt>((resolve) => resolve(launch()));
    runPromise.then(
      (receipt: ActionReceipt) => doneDeferred.resolve(receipt),
      async (err: unknown) => {
        delete job.reservation;
        const leaseToRelease = (job.lease as BodyLease | null | undefined) ?? acquiredLease;
        if (leaseToRelease && this.host.arbiter.lease === leaseToRelease) {
          await this.host.arbiter
            .revoke(leaseToRelease, {
              preserveOverlay: Boolean(job.preserveOverlay),
              reason: job.revokeReason ?? REVOKE_REASONS.STOPPED,
            })
            .catch(() => {});
        }
        if (job.receipt) {
          if (this.exec.active === job) this.exec.active = null;
          doneDeferred.resolve(job.receipt);
          return;
        }
        const errCode = asString(asRecord(err)?.code);
        const yielded = Boolean(job.yieldRequested && !job.stopping);
        const stopped = yielded || Boolean(job.stopping) || Boolean(errCode && ([E.INTERRUPTED, E.EPOCH_STALE, E.NOT_CONNECTED] as string[]).includes(errCode));
        const normErr = yielded ? null : normalizeError(err);
        const result: ActionReceipt = {
          state: stopped ? J.STOPPED : J.ERROR,
          effects: FX.CONFIRMED,
          dispatch: 'notSent',
          elapsed_ms: Math.max(0, Date.now() - (job.startedAt ?? Date.now())),
          api_calls: 0,
          ...(yielded ? { reason: 'owner_query_yield' } : { error: normErr }),
        };
        if (plan) {
          plan.state = job.planCancelled ? P.CANCELLED : yielded ? P.OWNER_HOLD : P.NEEDS_ATTENTION;
          plan.blocker = job.planCancelled
            ? null
            : {
                step_id: plan.current,
                plan_rev: plan.rev,
                ...(yielded ? { query_seq: job.yieldQuerySeq } : {}),
                reason: asString(result.reason) ?? normErr?.code,
                requires_revision: false,
              };
        }
        this.host.metrics.recordJob({
          jobId: job.id,
          effects: result.effects,
          state: result.state,
          sourceMode,
          scriptSourceChars,
          synced: job.synced,
          elapsedMs: result.elapsed_ms,
          apiCalls: 0,
          hadInput: false,
          issue: normErr?.code,
          countError: result.state === J.ERROR && !job.callErrored,
        });
        const receipt = this.publishJobReceipt(job, result);
        doneDeferred.resolve(receipt);
      },
    );
  }

  drainQueue(clientAckSeq = 0): void {
    if (
      this.exec.drainingQueue ||
      this.exec.active ||
      this.exec.queuePaused ||
      !this.exec.jobQueue.length ||
      this.host.isClosed() ||
      this.host.isDisconnecting() ||
      this.host.getState() !== C.READY ||
      this.host.stopLatch.halted ||
      this.host.arbiter.dirty
    ) {
      return;
    }
    const nextEntryAck = this.exec.jobQueue[0]?.clientAckSeq ?? 0;
    const latestAck = this.host.getLatestDrainAckSeq?.() ?? 0;
    const effectiveAckSeq = Math.max(
      Number.isFinite(clientAckSeq) ? clientAckSeq : 0,
      Number.isFinite(nextEntryAck) ? nextEntryAck : 0,
      Number.isFinite(latestAck) ? latestAck : 0,
    );
    if (this.host.hasPendingOwnerDirective(effectiveAckSeq)) {
      this.pauseQueue('owner_query_yield');
      return;
    }
    this.exec.drainingQueue = true;
    let launchedEntry: JobQueueEntry | undefined;
    try {
      const entry = this.exec.jobQueue.shift();
      launchedEntry = entry;
      if (entry) this.launchQueuedEntry(entry);
    } finally {
      this.exec.drainingQueue = false;
    }
    if (
      launchedEntry &&
      Object.is(this.exec.active, launchedEntry.job) &&
      !launchedEntry.job.receipt &&
      !launchedEntry.job.plan &&
      this.exec.jobQueue.length === 0 &&
      !this.exec.queuePaused
    ) {
      this.emitQueueLowWater(launchedEntry.job);
    }
  }

  handleQueueControl(
    action: string,
    { clientAckSeq = 0, renderRuntime }: { clientAckSeq?: number; renderRuntime?: () => UnknownRecord } = {},
  ): UnknownRecord {
    if (action === 'clear') {
      const clearedCount = this.clearJobQueue('queue_cleared');
      const turn = this.host.projectManager.updateTurnState({
        worldKey: this.host.activeWorldKey(),
        phase: this.exec.active ? 'acting' : 'idle',
        trigger: 'queue_cleared',
        queueLen: 0,
        queuePaused: false,
        activeJobId: this.exec.active?.id ?? null,
      });
      return { queue: 'cleared', cleared_count: clearedCount, queue_len: 0, queue_paused: false, turn, ...renderRuntime!() };
    }
    this.host.ready();
    this.host.assertOwnerHaltAcked(clientAckSeq);
    if (this.host.stopLatch.halted) {
      this.host.resumeAutonomy();
      this.host.stopLatch.allowCognitiveTask?.();
    }
    this.exec.queuePaused = false;
    this.exec.queuePauseReason = null;
    if (!this.exec.active && this.exec.jobQueue.length > 0) {
      this.drainQueue(clientAckSeq);
    }
    const turn = this.host.projectManager.updateTurnState({
      worldKey: this.host.activeWorldKey(),
      phase: this.exec.active ? 'acting' : 'idle',
      trigger: 'queue_resumed',
      queueLen: this.exec.jobQueue.length,
      queuePaused: this.exec.queuePaused,
      activeJobId: this.exec.active?.id ?? null,
    });
    return {
      queue: 'resumed',
      queue_len: this.exec.jobQueue.length,
      queue_paused: this.exec.queuePaused,
      ...(this.exec.active ? { active_job: this.exec.active.id } : {}),
      turn,
      ...renderRuntime!(),
    };
  }

  startJob(
    invocationOrCode: UnknownRecord | string,
    {
      handoverSince = null,
      clientAckSeq = 0,
      plan = null,
      waitingForBody = false,
      admissionStarted = performance.now(),
      intent = null,
      reason = null,
      requestId = null,
    }: {
      handoverSince?: number | null;
      clientAckSeq?: number;
      plan?: PlanRecord | null;
      waitingForBody?: boolean;
      admissionStarted?: number;
      intent?: string | null;
      reason?: string | null;
      requestId?: string | null;
    } = {},
  ): JobRecord {
    this.host.ready();
    this.host.assertOwnerHaltAcked(clientAckSeq);
    if (this.exec.active) throw new ContractError(E.BODY_BUSY, 'Previous job has not released its Runner and body.');
    const invocation: UnknownRecord =
      typeof invocationOrCode === 'string'
        ? { mode: 'code', code: invocationOrCode, keyParts: ['code', invocationOrCode] }
        : invocationOrCode;
    const { inputSummary, scriptSourceChars } = this.buildJobMeta(invocation, plan);
    const pendingHandover =
      handoverSince ??
      (this.exec.handoverSince !== null &&
      !this.host.stopLatch.halted &&
      !this.host.isReflexTransition() &&
      !this.host.arbiter.lease &&
      !this.host.arbiter.revoking &&
      !this.host.arbiter.dirty
        ? this.exec.handoverSince
        : null);
    this.exec.handoverSince = null;
    const id = randomUUID();
    const job: JobRecord = {
      id,
      queued: false,
      stopping: false,
      receipt: null,
      synced: true,
      startedAt: Date.now(),
      inputSummary,
      plan,
      intent: intent ?? null,
      reason: reason ?? null,
      requestId: requestId ?? null,
      ...(plan ? { stepSilent: plan.silent } : {}),
    };
    if (plan) {
      if (plan.deadlineMono == null) plan.deadlineMono = performance.now() + plan.budget.wallMs;
      plan.state = P.RUNNING;
      plan.jobId = id;
      plan.finalSeq = null;
      plan.blocker = null;
    }
    const launch = () => {
      const lease = this.host.arbiter.acquire(id, this.host.getEpoch(), AUTONOMY_TIERS.COGNITIVE_TASK);
      delete job.reservation;
      const admissionElapsed = performance.now() - admissionStarted;
      const done = this.runJob(job, invocation, lease, scriptSourceChars, pendingHandover);
      this.host.recordPhase('admission_wait_ms', admissionElapsed);
      return done;
    };
    const sourceMode = asString(invocation.mode) ?? 'code';
    if (waitingForBody) {
      job.reservation = {
        epoch: this.host.getEpoch(),
        stopGeneration: this.host.stopLatch.stopGeneration,
        controller: new AbortController(),
        deadline: Math.min(performance.now() + this.host.getBodyReservationMs(), plan?.deadlineMono ?? Infinity),
      };
      job.done = Promise.resolve().then(() =>
        this.runReservedJob(job, launch, sourceMode, scriptSourceChars, admissionStarted),
      );
    } else {
      job.done = launch();
    }
    this.exec.jobs.set(id, job);
    this.exec.active = job;
    this.host.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      phase: 'acting',
      ...(job.intent ? { intent: job.intent } : {}),
      ...(job.reason ? { reason: job.reason } : {}),
      activeJobId: id,
      queueLen: this.exec.jobQueue.length,
      queuePaused: this.exec.queuePaused,
      persistIntent: Boolean(job.intent || job.reason),
    });
    if (waitingForBody) this.host.wakeAdmissionWaiters();
    return job;
  }

  async runReservedJob(
    job: JobRecord,
    launch: () => Promise<ActionReceipt>,
    sourceMode: string,
    scriptSourceChars: number,
    admissionStarted: number,
  ): Promise<ActionReceipt> {
    const { epoch, stopGeneration, controller, deadline } = job.reservation!;
    try {
      for (;;) {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (this.host.getEpoch() !== epoch) throw new ContractError(E.EPOCH_STALE, 'Connection changed before body grant.');
        if (this.host.stopLatch.stopGeneration !== stopGeneration) {
          throw new ContractError(E.INTERRUPTED, 'Foreground work has been halted.');
        }
        this.host.ready();
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new ContractError(E.TIMEOUT, 'Body reservation expired.');
        if (!this.host.bodyNeedsAdmissionWait({ yieldCombat: true })) return launch();
        await this.host.waitReflexRecoveryStep(remaining, controller.signal);
      }
    } catch (err: unknown) {
      delete job.reservation;
      const errCode = asString(asRecord(err)?.code);
      const yielded = Boolean(job.yieldRequested && !job.stopping);
      const stopped = yielded || Boolean(job.stopping) || Boolean(errCode && ([E.INTERRUPTED, E.EPOCH_STALE, E.NOT_CONNECTED] as string[]).includes(errCode));
      const normErr = yielded ? null : normalizeError(err);
      const result: ActionReceipt = {
        state: stopped ? J.STOPPED : J.ERROR,
        effects: FX.CONFIRMED,
        dispatch: 'notSent',
        elapsed_ms: Date.now() - (job.startedAt ?? Date.now()),
        api_calls: 0,
        ...(yielded ? { reason: 'owner_query_yield' } : { error: normErr }),
      };
      const { plan } = job;
      if (plan) {
        plan.state = job.planCancelled ? P.CANCELLED : yielded ? P.OWNER_HOLD : P.NEEDS_ATTENTION;
        plan.blocker = job.planCancelled
          ? null
          : {
              step_id: plan.current,
              plan_rev: plan.rev,
              ...(yielded ? { query_seq: job.yieldQuerySeq } : {}),
              reason: asString(result.reason) ?? normErr?.code,
              requires_revision: false,
            };
      }
      this.host.recordPhase('admission_wait_ms', performance.now() - admissionStarted);
      this.host.metrics.recordJob({
        jobId: job.id,
        effects: result.effects,
        state: result.state,
        sourceMode,
        scriptSourceChars,
        synced: job.synced,
        elapsedMs: result.elapsed_ms,
        apiCalls: 0,
        hadInput: false,
        issue: normErr?.code,
        countError: result.state === J.ERROR && !job.callErrored,
      });
      return this.publishJobReceipt(job, result);
    }
  }

  publishJobReceipt(
    job: JobRecord,
    result: ActionReceipt,
    compactEligible?: boolean,
    diagnosticRows?: unknown[] | null,
  ): ActionReceipt {
    const { id, plan } = job;
    if (plan) plan.finishing = false;
    const receipt: ActionReceipt = {
      ...result,
      daemon_instance_id: this.host.getInstanceId(),
      job_id: id,
      ...(plan ? { plan_id: plan.id, plan_rev: plan.rev, plan_state: plan.state, blocker: plan.blocker } : {}),
    };
    const isAlive = !this.host.isClosed() && !this.host.isDisconnecting();
    const retObj = asRecord(result?.returned);
    const retEsc = asRecord(retObj?.escalation);
    const errObj = asRecord(result?.error);
    const errDetails = asRecord(errObj?.details);
    const stall = asRecord(retObj?.stall ?? plan?.blocker?.stall);
    const unknownEffects = result?.effects === FX.UNKNOWN || classifyReceipt(result).isUnknown;
    const jobLease = job.lease as BodyLease | null | undefined;
    const activeWriteFence = Boolean(this.host.arbiter.dirty || this.host.arbiter.hasActiveWriteFence?.(jobLease?.mutationRecord ?? null));
    const escalated = retObj?.status === 'escalate' || retObj?.escalation != null || result?.escalation != null;
    const planBlocked = Boolean(plan && (plan.state === P.NEEDS_ATTENTION || plan.state === P.OWNER_HOLD));
    const yielded = result?.reason === 'owner_query_yield' || job.yieldRequested;
    const preemptedByVitalEscape = Boolean(
      !unknownEffects &&
      !activeWriteFence &&
      !this.host.stopLatch.halted &&
      (job.revokeReason === REVOKE_REASONS.PREEMPTED || asString(result?.reason) === REVOKE_REASONS.PREEMPTED),
    );
    const stoppedUnexpected = result?.state === J.STOPPED && !job.explicitStop && !preemptedByVitalEscape;
    const stalled = Boolean(stall || retObj?.reason === 'stall_deferred' || plan?.blocker?.reason === 'stall_deferred');
    const fatalError = result?.state === J.ERROR;
    const errCode = asString(errObj?.code);
    const retReason = asString(retEsc?.reason) ?? asString(retObj?.reason);
    const blockReason =
      retReason ??
      asString(errDetails?.reason) ??
      asString(plan?.blocker?.reason) ??
      asString(result?.reason);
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
      (blockReason && SOFT_BLOCK_REASONS.has(blockReason)) ||
      (errCode === E.TIMEOUT && blockReason === 'move_timeout'),
    );
    const isSoftObjectiveBlocked = Boolean(
      !unknownEffects &&
        !activeWriteFence &&
        !stalled &&
        !yielded &&
        !stoppedUnexpected &&
        !isHardApprovalEscalation &&
        !isHardErrorCode &&
        (isSoftBlockReason ||
          errCode === E.OBJECTIVE_BLOCKED ||
          (escalated && (!errCode || errCode === E.OBJECTIVE_BLOCKED))),
    );
    const nextQueued = this.exec.jobQueue[0];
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
    if (this.exec.jobQueue.length === 0 && this.exec.queuePaused) {
      this.exec.queuePaused = false;
      this.exec.queuePauseReason = null;
    }
    const willPauseQueue =
      this.exec.jobQueue.length > 0 &&
      (this.exec.queuePaused || (isAlive && shouldPauseQueue));
    const event = this.host.events.append('job_finished', {
      ...receipt,
      queue_remaining: this.exec.jobQueue.length,
      queue_paused: willPauseQueue,
      ...(escalated ? { escalated: true } : {}),
    });
    this.host.trace.record({
      ...buildJobReceiptTrace(id, plan?.id ?? null, result),
      request_id: job.requestId ?? null,
      step_id: plan?.current ?? null,
    });
    job.receipt = { ...receipt, final_event_seq: event.seq };
    job.compactReceipt = projectCompactReceipt(job.receipt, compactEligible, diagnosticRows);
    if (plan) {
      plan.finalSeq = event.seq;
      this.host.publishPlan(plan);
    }
    delete job.handle;
    delete job.lease;
    if (this.exec.active === job) this.exec.active = null;
    if (isAlive) {
      const isReady = this.host.getState() === C.READY;
      if (isReady) this.host.syncLiveContainersToMemory();
      const snapshot = isReady
        ? (() => {
            try {
              return this.host.getBody()?.snapshot?.() ?? null;
            } catch {
              return null;
            }
          })()
        : null;
      let pausedNow = false;
      if (this.exec.jobQueue.length > 0 && !this.exec.queuePaused && shouldPauseQueue) {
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
        pausedNow = this.pauseQueue(pauseReason, { job, plan, stall, result });
      }
      const emitEvent = Boolean(
        pausedNow ||
          stalled ||
          planBlocked ||
          (escalated && this.exec.jobQueue.length === 0),
      );
      const decisionAdvisories = emitEvent
        ? this.host.adviseForEvent('decision_needed', {
            snapshot,
            result,
            stall,
            playbook: job.inputSummary?.playbook ?? retObj?.playbook ?? null,
            params: job.inputSummary?.params ?? null,
            failureReason: asString(stall?.reason) ?? asString(retObj?.reason) ?? asString(errObj?.code) ?? null,
          })
        : undefined;
      this.host.projectManager.onJobCompleted({
        worldKey: this.host.activeWorldKey(),
        job,
        result,
        plan,
        snapshot,
        hasPendingOwnerDirective: this.host.hasPendingOwnerDirective(),
        stall,
        advisories: decisionAdvisories,
        emitEvent,
        queueLen: this.exec.jobQueue.length,
        queuePaused: this.exec.queuePaused,
        trigger: pausedNow ? 'queue_paused' : undefined,
      });
      if (
        !this.exec.active &&
        !this.exec.queuePaused &&
        this.exec.jobQueue.length > 0 &&
        this.host.getState() === C.READY &&
        !this.host.stopLatch.halted &&
        !this.host.arbiter.dirty
      ) {
        this.exec.lastQueueFinishMono = performance.now();
        const handoff = this.host.getRunner()?.waitForHandoff?.();
        if (handoff) {
          void Promise.race([
            handoff.catch(() => {}),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 120);
              t.unref?.();
            }),
          ]).then(() => this.drainQueue());
        } else {
          queueMicrotask(() => this.drainQueue());
        }
      }
    }
    this.host.pruneJobs();
    this.host.metrics.scheduleFlush(() => this.host.metricsSnapshot({ includeDiagnosis: false }));
    return job.receipt;
  }

  runJob(
    job: JobRecord,
    invocation: UnknownRecord,
    lease: BodyLease,
    scriptSourceChars: number,
    pendingHandover: number | null,
  ): Promise<ActionReceipt> {
    const { id, plan } = job;
    const isPlaybook = invocation.mode === 'playbook';
    const invParams = asRecord(invocation.params);
    job.lease = lease;
    const acquiredAt = performance.now();
    let firstRpc = true;
    let firstInput = true;
    const markFirstInput = () => {
      if (!firstInput) return;
      firstInput = false;
      this.host.recordPhase('lease_to_first_input_ms', performance.now() - acquiredAt);
    };
    this.host.recordBodyState('planning');
    if (this.exec.bodyReadiness === 'ready/recovering') {
      this.exec.bodyReadiness = 'ready/available';
      this.exec.bodyReadinessReason = null;
      this.host.events.append(
        'readiness',
        { state: 'ready/available', connectionEpoch: this.host.getEpoch() },
        { noise: true, foldKey: JSON.stringify(['readiness', 'ready/available', null]) },
      );
    }
    this.host.resumeAutonomy();
    this.host.stopLatch.allowCognitiveTask?.();
    this.host.cancelPendingOwnerAcks({ clearAll: true });
    this.host.clearWorkAndReturnIntent('new_command', { clearWork: true, notifyCommand: true });
    const profile = this.host.getProfile();
    const profileMeta = profile ? this.host.getProfileMeta(profile) : null;
    const profileHints = this.host.profileHints(profileMeta);
    const allowAutoDrop = profileMeta?.allowAutoDrop !== undefined ? profileMeta.allowAutoDrop : true;
    const keepItems = Array.isArray(profileMeta?.keepItems) ? [...profileMeta.keepItems] : [];
    const stopGeneration = this.host.stopLatch.stopGeneration;
    const checkScope = () => {
      lease.guard();
      this.host.ready();
      if (plan?.dimension != null && plan.dimension !== safeBodyDimension(this.host.getBody())) {
        throw new ContractError(E.EPOCH_STALE, 'Pipeline dimension changed.');
      }
      if (stopGeneration !== this.host.stopLatch.stopGeneration || !this.host.stopLatch.cognitiveAllowed) {
        throw new ContractError(E.INTERRUPTED, 'Foreground work has been halted.');
      }
    };
    let tactical: TacticalFrameLike | null | undefined;
    const getTactical = (initial?: boolean) =>
      initial || tactical === undefined ? (tactical = this.host.tacticalFrame()) : tactical;
    const jobCapCounts = new Map<string, number>();
    let jobTopIssue: string | null = null;
    let jobSayCalls = 0;
    let objectiveVerified = false;

    const dispatchCapability = (
      cap: string,
      args: UnknownRecord = {},
      op: DispatchOpContext = {},
    ): ActionReceipt | Promise<ActionReceipt> => {
      const { signal, captureReceipt } = op;
      if (firstRpc) {
        firstRpc = false;
        this.host.recordPhase('lease_to_first_rpc_ms', performance.now() - acquiredAt);
      }
      const spec = capabilities.get(cap);
      if (!spec) throw new ContractError(E.API_UNKNOWN, 'Unknown capability.');
      if (plan) {
        if (job.stepCheckpoint?.unresolvedDispatch) {
          throw new ContractError(E.UNCONFIRMED_EFFECT, 'Pipeline fenced after an unconfirmed write.', {
            details: { wholeCallNotSent: true },
          });
        }
        if (job.yieldRequested) {
          throw new ContractError(E.INTERRUPTED, 'Pipeline yielded to owner query.', {
            details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'yielded_to_owner', effects: FX.CONFIRMED },
          });
        }
        if (!job.stepPlaybook) this.host.chargePlan(plan, spec.kind);
      }
      if (cap === 'mc.say') {
        lease.guard();
        if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Script aborted.');
        this.host.ready();
        const rawText = typeof args?.text === 'string' ? args.text : '';
        if (job.yieldRequested || lease.softYieldSignal?.aborted) {
          return { status: 'blocked', sent: false, dispatch: 'notSent', text: rawText, effects: FX.CONFIRMED, reason: 'yielded_to_owner' };
        }
        jobCapCounts.set(cap, (jobCapCounts.get(cap) ?? 0) + 1);
        const capStartMono = performance.now();
        const recordSay = (errorCode: string | null, reason: string | null) =>
          this.host.metrics.recordCapability({
            id: cap,
            sub: null,
            kind: 'read',
            durationMs: Math.max(0, performance.now() - capStartMono),
            startedAt: capStartMono,
            endedAt: performance.now(),
            errorCode,
            outcome: reason ? { blocked: true } : null,
            effects: FX.CONFIRMED,
            reason,
            jobId: id,
          });
        if (
          (isPlaybook || plan) &&
          !(
            this.host.ownerChat.canSpeak?.({
              lane: 'ambient',
              silent: Boolean(job.stepSilent || invParams?.silent),
            }) ?? this.host.ownerChat.canNarrate()
          )
        ) {
          const reason = job.stepSilent || invParams?.silent ? 'silent' : 'companion_pacing';
          recordSay(null, reason);
          return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason };
        }
        if (jobSayCalls >= LIMITS.SCRIPT_MAX_SAY_CALLS) {
          recordSay(null, 'say_limit');
          return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason: 'say_limit' };
        }
        let safeText: string;
        try {
          safeText = this.host.getCommandPolicy().validatePlainChat!(args?.text);
        } catch (err) {
          const norm = normalizeError(err);
          const sayReason =
            norm.code === E.LIMIT_EXCEEDED
              ? 'rate_limited'
              : norm.code === E.POLICY_DENIED
                ? 'policy_denied'
                : norm.code === E.BAD_ARGUMENT
                  ? 'bad_argument'
                  : null;
          if (!sayReason) {
            recordSay(norm.code, null);
            throw err;
          }
          recordSay(null, sayReason);
          return { status: 'blocked', sent: false, text: rawText, effects: FX.CONFIRMED, reason: sayReason };
        }
        jobSayCalls++;
        this.host.cancelPendingOwnerAcks({ clearAll: true });
        this.host.ownerChat.recordSpeech({ lane: 'script' });
        return (async () => {
          let sayErr: string | null = null;
          try {
            await Promise.resolve(this.host.getBody().chat?.(safeText));
            this.host.metrics?.recordCompanionChat?.({ kind: 'playbook_narration' });
            return { status: 'ok', sent: true, text: safeText, effects: FX.CONFIRMED };
          } catch (err) {
            sayErr = normalizeError(err).code;
            throw err;
          } finally {
            recordSay(sayErr, null);
          }
        })();
      }
      jobCapCounts.set(cap, (jobCapCounts.get(cap) ?? 0) + 1);
      let capStart = Date.now();
      let capStartMono = performance.now();
      let capEndMono = capStartMono;
      let capErr: string | null = null;
      let capOutcome: ReturnType<typeof classifyCapabilityOutcome> = null;
      let capDispatch: string | null = null;
      let capEffects: string | null = null;
      let capReason: string | null = null;
      let capMissing: unknown[] | null = null;
      let capFenced = false;
      let capCursorUnknown = false;
      let capGoalMet: boolean | null = null;
      let capConfirmed: unknown = null;
      let capDiagnosis: unknown = null;
      let capTiming: unknown = null;
      const onRunnerAbort = () => {
        const preserveOverlay = Boolean(
          job.preserveOverlay ||
            (!job.stopping && this.host.arbiter.pausedLease === lease && this.host.arbiter.lease && this.host.arbiter.lease !== lease),
        );
        this.host.arbiter
          .revoke(lease, {
            preserveOverlay,
            reason: job.revokeReason ?? (this.host.getEpoch() !== lease.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.STOPPED),
          })
          .catch(() => {});
      };
      if (signal) {
        if (signal.aborted) onRunnerAbort();
        else signal.addEventListener('abort', onRunnerAbort, { once: true });
      }
      return (async () => {
        let combatTrack: CombatTrack | null = null;
        let bodyCalled = false;
        try {
          const rawRes = await this.host.arbiter.execute(
            lease,
            spec.kind === 'write',
            async (ctx: BodyWriteContext) => {
              if (plan) {
                checkScope();
                job.checkPlanFacts?.();
                if (spec.kind === 'write' && job.stepCheckpoint?.unresolvedDispatch) {
                  throw new ContractError(E.UNCONFIRMED_EFFECT, 'Pipeline fenced after an unconfirmed write.', {
                    details: { wholeCallNotSent: true },
                  });
                }
              }
              capStart = Date.now();
              capStartMono = performance.now();
              if (spec.kind === 'write') lease.action = cap;
              const body = this.host.getBody();
              if (cap === 'mc.attack') {
                combatTrack = { lastHand: safeHandItem(body), swaps: 0 };
                this.exec.combatTrack = combatTrack;
              }
              const curProfile = this.host.getProfile();
              const execCtx: UnknownRecord = {
                ...ctx,
                ...profileHints,
                stopGeneration,
                softYieldSignal: ctx.softYieldSignal ?? lease.softYieldSignal ?? null,
                markFirstInput,
                allowAutoDrop,
                keepItems,
                ...(curProfile ? { worldProfile: curProfile } : {}),
                ...(signal ? { signal: AbortSignal.any([ctx.signal, signal]) } : {}),
              };
              try {
                const observeReceipt = captureReceipt?.(cap, args);
                bodyCalled = true;
                let receipt: ActionReceipt = await body.execute!(cap, args, { ...execCtx, recordPhase: this.host.recordPhase });
                if (spec.kind === 'write') receipt = withMutationEvidence(receipt, ctx) as ActionReceipt;
                if (cap === 'mc.observe' && args.what === 'state') receipt = { ...receipt, ...profileHints };
                // Fence before a paused lease wakes any other queued write admissions.
                if (plan && spec.kind === 'write' && job.stepCheckpoint) {
                  job.stepCheckpoint.unresolvedDispatch ||= planWriteProof(receipt, undefined).isUnknown;
                }
                observeReceipt?.(receipt);
                return receipt;
              } catch (err: unknown) {
                if (plan && spec.kind === 'write' && bodyCalled && job.stepCheckpoint) {
                  const checkpoint = job.stepCheckpoint;
                  const errRec = asRecord(err);
                  const errCode = asString(errRec?.code);
                  const proof = planWriteProof(withMutationEvidence(errRec?.details, ctx), errCode);
                  checkpoint.unresolvedDispatch ||= proof.isUnknown || errCode === E.UNCONFIRMED_EFFECT;
                  checkpoint.dispatched ||= !proof.isNotSent;
                }
                throw err;
              } finally {
                capEndMono = performance.now();
                if (spec.kind === 'write') lease.action = null;
                this.host.finalizeCombatTrack(combatTrack, undefined);
              }
            },
            op,
          );
          const res = asRecord(rawRes) ?? {};
          if (capEndMono < capStartMono) capEndMono = performance.now();
          if (cap === 'mc.dig' && rawRes && typeof rawRes === 'object') {
            const obtained = typeof res.obtained === 'number' && Number.isFinite(res.obtained) && res.obtained > 0 ? res.obtained : 0;
            const uncollected = Array.isArray(res.uncollected)
              ? res.uncollected.length
              : typeof res.uncollected === 'number' && Number.isFinite(res.uncollected) && res.uncollected > 0
                ? res.uncollected
                : 0;
            if (obtained > 0 || uncollected > 0) {
              this.host.metrics.recordLootCollection({ digObtained: obtained, digUncollected: uncollected });
            }
          } else if (cap === 'mc.drop' && (res.status === 'ok' || res.status === 'partial')) {
            const droppedCount = typeof res.count === 'number' && Number.isFinite(res.count) && res.count > 0 ? res.count : 0;
            if (droppedCount > 0) this.host.metrics.recordDiscard({ count: droppedCount, stacks: 1 });
            const droppedIds = Array.isArray(res.entityIds) ? res.entityIds : res.entityId != null ? [res.entityId] : [];
            this.host.rememberDiscardedDrops(droppedIds, res.item, droppedCount || 1);
            if (res.status === 'ok' && res.effects === FX.CONFIRMED && typeof args?.toPlayer === 'string' && args.toPlayer.trim()) {
              this.host.ownerChat?.verifyCommitmentsFromDropReceipt?.({
                toPlayer: args.toPlayer,
                item: res.item,
                count: droppedCount,
                status: res.status,
                effects: res.effects,
              });
            }
          } else if (cap === 'mc.window' && res.status === 'ok' && res.effects === FX.CONFIRMED) {
            if ((res.containerKey || res.containerPos) && (res.deltaByItem || res.containerDelta)) {
              this.host.ownerChat?.verifyCommitmentsFromContainerReceipt?.({
                containerKey: res.containerKey,
                pos: res.containerPos,
                dimension: res.dimension ?? safeBodyDimension(this.host.getBody()) ?? 'overworld',
                deltaByItem: res.deltaByItem ?? res.containerDelta,
                confirmedWrite: true,
              });
            }
          } else if (cap === 'mc.attack' && combatTrack) {
            this.host.finalizeCombatTrack(combatTrack, res, { checkHand: false });
          }
          capOutcome = classifyCapabilityOutcome(res);
          if (plan && spec.kind === 'write' && job.stepCheckpoint) {
            recordPlanWrite(job.stepCheckpoint as PlanCheckpoint, res, bodyCalled, null, op.mutationRecord);
          }
          if (rawRes && typeof rawRes === 'object') {
            capDispatch = asString(res.dispatch) ?? null;
            capEffects = asString(res.effects) ?? null;
            capReason = typeof res.reason === 'string' ? res.reason : null;
            capMissing = Array.isArray(res.missingEvidence) ? res.missingEvidence : null;
            capFenced = res.fenced === true || (Array.isArray(res.fencedCells) && res.fencedCells.length > 0);
            capCursorUnknown = res.cursorUnknown === true;
            capGoalMet = typeof res.goalMet === 'boolean' ? res.goalMet : null;
            capConfirmed = res.confirmed ?? null;
            capDiagnosis = res.diagnosis ?? null;
            capTiming = res.timing ?? null;
          }
          if (capOutcome?.blocked || capOutcome?.unconfirmed || capOutcome?.knownRejected) {
            this.exec.lastIssueReason =
              capReason ?? (capOutcome.unconfirmed ? 'unconfirmed' : capOutcome.knownRejected ? 'rejected' : 'blocked');
            this.exec.lastIssueAt = Date.now();
          } else if (spec.kind === 'write' && res?.effects === FX.CONFIRMED && !capOutcome) {
            this.exec.lastIssueReason = null;
          }
          if (this.host.getEpoch() === lease.epoch && !lease.signal.aborted) {
            if (cap === 'mc.attack' && res?.killed === true && res.status === 'ok' && res.effects === FX.CONFIRMED && !capOutcome) {
              this.host.ownerChat.handlePostCombat({
                target: res.target,
                killed: true,
                killCredit: res.killCredit,
                episode: args.targetId ?? `${id}:${jobCapCounts.get(cap)}`,
              });
            }
          }
          if (
            spec.kind === 'write' &&
            rawRes &&
            typeof rawRes === 'object' &&
            this.host.getEpoch() === lease.epoch &&
            !this.host.stopLatch.halted &&
            !lease.signal.aborted &&
            !capOutcome?.unconfirmed &&
            res.status !== 'blocked' &&
            res.status !== 'unconfirmed' &&
            res.confirmed !== false &&
            res.reached !== false
          ) {
            const hasConfirmedWork =
              res.effects === FX.CONFIRMED ||
              (asNumber(res.confirmed) ?? 0) > 0 ||
              (asNumber(res.confirmedBlocks) ?? 0) > 0 ||
              (asNumber(res.placed) ?? 0) > 0 ||
              (asNumber(res.broken) ?? 0) > 0 ||
              (asNumber(res.obtained) ?? 0) > 0 ||
              res.reached === true;
            if (hasConfirmedWork) {
              const workAnchorObj = asRecord(res.workAnchor);
              const candidatePos = workAnchorObj?.pos ?? res.workAnchor ?? safeBodyPos(this.host.getBody()) ?? res.anchorPos ?? res.pos;
              if (isValidPoint(candidatePos)) {
                this.host.setWorkAnchor(candidatePos, {
                  epoch: lease.epoch,
                  stopGeneration: this.host.stopLatch.stopGeneration,
                });
              }
            }
          }
          return rawRes;
        } catch (err: unknown) {
          capEndMono = Math.max(capEndMono, performance.now());
          this.host.finalizeCombatTrack(combatTrack, err, { checkHand: false });
          capErr = normalizeError(err).code;
          const errDetails = asRecord(asRecord(err)?.details);
          capDispatch = asString(errDetails?.dispatch) ?? null;
          capEffects = asString(errDetails?.effects) ?? null;
          capReason =
            typeof errDetails?.reason === 'string'
              ? errDetails.reason
              : cap === 'mc.move' && capErr === E.TIMEOUT
                ? 'move_timeout'
                : null;
          capFenced = errDetails?.fenced === true || (Array.isArray(errDetails?.fencedCells) && errDetails.fencedCells.length > 0);
          capCursorUnknown = errDetails?.cursorUnknown === true;
          capConfirmed = errDetails?.confirmed ?? null;
          capDiagnosis = errDetails?.diagnosis ?? null;
          capTiming = errDetails?.timing ?? null;
          if (plan && spec.kind === 'write' && job.stepCheckpoint) {
            recordPlanWrite(job.stepCheckpoint as PlanCheckpoint, errDetails, bodyCalled, capErr, op.mutationRecord);
          }
          this.exec.lastIssueReason = capReason ?? capErr;
          this.exec.lastIssueAt = Date.now();
          throw err;
        } finally {
          signal?.removeEventListener('abort', onRunnerAbort);
          if (!jobTopIssue) {
            jobTopIssue =
              capErr ??
              capReason ??
              (capOutcome?.unconfirmed ? 'unconfirmed' : capOutcome?.knownRejected ? 'rejected' : capOutcome?.blocked ? 'blocked' : null);
          }
          const capDurationMs = Math.max(0, capEndMono - capStartMono);
          const capSub = extractCapSubAction(cap, args);
          this.host.metrics.recordCapability({
            id: cap,
            sub: capSub,
            kind: spec.kind,
            durationMs: capDurationMs,
            startedAt: capStartMono,
            endedAt: capEndMono,
            errorCode: capErr,
            outcome: capOutcome,
            phases: navigationPhases(capTiming),
            confirmMs: (cap === 'mc.use' || cap === 'mc.dig') && !capErr && capReason !== 'paused_by_reflex' ? capDurationMs : null,
            dispatch: capDispatch,
            effects: capEffects,
            reason: capReason,
            missingEvidence: capMissing,
            fenced: capFenced,
            cursorUnknown: capCursorUnknown,
            goalMet: capGoalMet,
            confirmed: capConfirmed,
            diagnosis: capDiagnosis,
            jobId: id,
            foregroundMode: bodyCalled && spec.kind === 'write' ? (isPlaybook || job.stepPlaybook ? 'playbook' : 'code') : null,
          });
          const capUnknown = capEffects === FX.UNKNOWN || Boolean(capOutcome?.unconfirmed);
          const capOk = !capErr && !capUnknown && !capOutcome?.blocked && !capOutcome?.knownRejected;
          this.host.trace.record({
            cat: capFenced || capUnknown ? 'txn' : cap === 'mc.move' ? 'nav' : 'rpc',
            event: cap,
            level: capErr || capUnknown || capFenced ? 'error' : !capOk ? 'warn' : 'info',
            job_id: id,
            plan_id: plan?.id ?? null,
            request_id: job.requestId ?? null,
            step_id: plan?.current ?? null,
            ms: capDurationMs,
            ok: capOk,
            reason: capFenced ? 'write_fence' : (capReason ?? capErr),
            urgent: capFenced || capUnknown,
            detail: {
              ...(capSub ? { sub: capSub } : {}),
              ...(capEffects ? { effects: capEffects } : {}),
              ...(capDispatch ? { dispatch: capDispatch } : {}),
              ...(capFenced ? { fenced: true } : {}),
              ...(capDiagnosis ? { diagnosis: capDiagnosis } : {}),
            },
          });
        }
      })();
    };

    const dispatch = async (cap: string, args: UnknownRecord, ctx?: DispatchOpContext): Promise<ActionReceipt> => {
      getTactical();
      try {
        return await dispatchCapability(cap, args, ctx);
      } finally {
        if (this.host.getEpoch() === lease.epoch && !lease.signal.aborted) {
          const prevTactical = tactical;
          const nextTactical = this.host.tacticalFrame();
          tactical = nextTactical;
          if (
            nextTactical &&
            (prevTactical?.rev !== nextTactical.rev ||
              prevTactical?.epoch !== nextTactical.epoch ||
              prevTactical?.dimension !== nextTactical.dimension)
          ) {
            try {
              this.host.ownerChat?.handleTacticalTransition?.(prevTactical, nextTactical);
            } catch (err) {
              console.warn('Owner chat tactical transition failed:', err);
            }
          }
        }
      }
    };

    const runtimeSnapshot = !isPlaybook && !plan ? this.host.compactRuntimeSnapshot() : null;
    const overrideDir = this.host.getPlaybookOverrideDir();
    try {
      const codeStr = asString(invocation.code) ?? '';
      job.handle = plan
        ? {
            done: Promise.resolve().then(() => this.host.runPlan(job, dispatch, getTactical, checkScope)),
            stop: () => job.stepHandle?.stop?.(),
          }
        : isPlaybook
          ? this.host.missionSupervisor.start(invocation, {
              dispatch,
              getTactical,
              checkAdmission: checkScope,
              waitForResume: () => lease.pausePromise,
              onRunnerPhases: (phases: UnknownRecord) => this.host.metrics.recordRunnerPhases(phases),
              onVerified: () => {
                objectiveVerified = true;
              },
            })
          : this.host.getRunner().start!(codeStr, dispatch, {
              getTactical,
              includePlaybooks: /\blib\b/.test(codeStr),
              ...(overrideDir !== undefined ? { overrideDir } : {}),
              ...(runtimeSnapshot ? { runtimeCtx: { snapshot: runtimeSnapshot } } : {}),
            });
    } catch (err) {
      this.host.arbiter.release(lease);
      throw err;
    }
    if (pendingHandover !== null) this.host.recordPhase('handover_gap_ms', acquiredAt - pendingHandover);
    return job.handle.done
      .catch((err: unknown): ActionReceipt => {
        const errRec = asRecord(err);
        return {
          state: J.ERROR,
          error: normalizeError(err),
          effects: FX.UNKNOWN,
          ...(errRec?.phases ? { phases: errRec.phases } : {}),
          ...(errRec?.prewarm_outcome ? { prewarm_outcome: errRec.prewarm_outcome } : {}),
        };
      })
      .then(async (initialResult: ActionReceipt): Promise<ActionReceipt> => {
        let result: ActionReceipt = initialResult;
        const compactEligible = typeof result?.compactEligible === 'boolean' ? result.compactEligible : undefined;
        const diagnosticRows = Array.isArray(result?.stderrRows) ? result.stderrRows : null;
        const phases = asRecord(result.phases) ?? {};
        if (!plan && !isPlaybook) this.host.metrics.recordRunnerPhases(phases);
        let yielded = Boolean(job.yieldRequested && !job.stopping);
        const resultErrObj = asRecord(result.error);
        const resultRetObj = asRecord(result.returned);
        const isCleanObjectiveBlocked = Boolean(
          result.state === J.ERROR &&
            result.effects !== FX.UNKNOWN &&
            !lease.write &&
            !job.stopping &&
            !yielded &&
            (resultErrObj?.code === E.OBJECTIVE_BLOCKED || resultRetObj?.status === 'escalate'),
        );
        let needRevoke = (result.state !== J.OK && !yielded && !isCleanObjectiveBlocked) || Boolean(job.stopping) || Boolean(lease.write);
        if (!needRevoke && this.host.arbiter.lease === lease) {
          try {
            let rel: unknown = this.host.getBody().releaseControlKeys?.();
            if (rel && typeof (rel as PromiseLike<unknown>).then === 'function') rel = await (rel as PromiseLike<unknown>);
            if (rel === false) needRevoke = true;
          } catch {
            needRevoke = true;
          }
        }
        if (needRevoke) {
          const resultErrCode = asString(resultErrObj?.code);
          const isNonPhysicalError = Boolean(
            result.effects !== FX.UNKNOWN &&
              !this.host.arbiter.dirty &&
              (resultErrCode === E.BAD_ARGUMENT ||
                resultErrCode === E.OBJECTIVE_BLOCKED ||
                resultErrCode === E.LIMIT_EXCEEDED ||
                resultErrCode === E.POLICY_DENIED ||
                resultErrCode === E.PROTECTED_REGION ||
                resultErrCode === E.CHEAT_DISABLED ||
                resultErrCode === E.API_UNKNOWN ||
                resultErrCode === E.INTERRUPTED ||
                resultErrCode === E.OUT_OF_REACH ||
                resultErrCode === E.NO_PATH ||
                resultErrCode === E.NO_PLACEMENT_POSE ||
                resultRetObj?.status === 'escalate'),
          );
          const revokeReason = job.stopping
            ? (job.revokeReason ?? REVOKE_REASONS.STOPPED)
            : yielded
              ? REVOKE_REASONS.STOPPED
              : this.host.getEpoch() !== lease.epoch || resultErrCode === E.EPOCH_STALE
                ? REVOKE_REASONS.STALE
                : resultErrCode === E.TIMEOUT
                  ? REVOKE_REASONS.TIMEOUT
                  : result.state === J.STOPPED || isNonPhysicalError
                    ? REVOKE_REASONS.STOPPED
                    : REVOKE_REASONS.PHYSICAL_FAILURE;
          const preserveOverlay = Boolean(
            job.preserveOverlay ||
              (!job.stopping && this.host.arbiter.pausedLease === lease && this.host.arbiter.lease && this.host.arbiter.lease !== lease),
          );
          try {
            await this.host.arbiter.revoke(lease, { preserveOverlay, reason: revokeReason });
          } catch (err) {
            result = { ...result, state: J.ERROR, error: normalizeError(err), effects: FX.UNKNOWN };
          }
        } else {
          this.host.arbiter.release(lease);
        }
        yielded ||= Boolean(plan && job.yieldRequested && !job.stopping);
        if ((job.stopping || yielded) && !this.host.arbiter.dirty) {
          result = { ...result, state: J.STOPPED, ...(yielded ? { reason: 'owner_query_yield' } : {}) };
        }
        if (
          lease.mutationRecord &&
          (lease.mutationRecord.hasPendingMutation() || this.host.arbiter.hasActiveWriteFence(lease.mutationRecord))
        ) {
          result = { ...result, effects: FX.UNKNOWN };
        }
        const detail = asRecord(asRecord(lease.lastWriteError)?.details);
        const isCleanYieldDetail = Boolean(yielded && detail?.reason === 'yielded_to_owner' && detail?.dispatch === 'notSent');
        const detailMatters = Boolean(detail && !isCleanYieldDetail && (job.stopping || detail.effects === FX.UNKNOWN));
        const runnerProgress = result?.progress ?? null;
        const includeProgress = Boolean(
          detailMatters || result.state !== J.OK || result.effects !== FX.CONFIRMED || job.stopping || yielded,
        );
        const bodyProgress = includeProgress ? buildCompactBodyProgress(detailMatters ? detail : null, runnerProgress) : null;
        if (detailMatters) {
          result = {
            ...result,
            effects: this.host.arbiter.dirty ? FX.UNKNOWN : mergeEffects(asString(result.effects), asString(detail?.effects)),
            ...(bodyProgress ? { body_progress: bodyProgress } : {}),
          };
        } else if (bodyProgress) {
          result = { ...result, body_progress: bodyProgress };
        }
        if (bodyProgress || runnerProgress) {
          this.host.metrics.recordProgressReport(summarizeProgressMetrics(bodyProgress, runnerProgress));
        }
        this.exec.active = null;
        if (
          yielded &&
          !job.stepSilent &&
          invParams?.silent !== true &&
          !this.host.stopLatch.halted &&
          this.host.getState() === C.READY &&
          !this.exec.active &&
          !this.host.arbiter.lease &&
          !this.host.arbiter.revoking &&
          !this.host.arbiter.dirty
        ) {
          this.host.ownerChat?.triggerMicroExpression?.('turn', { ownerName: job.yieldOwnerName ?? null });
        }
        const markHandover = () => {
          if (
            (result.state !== J.OK && !isCleanObjectiveBlocked) ||
            job.stopping ||
            this.host.getEpoch() !== lease.epoch ||
            this.host.getState() !== C.READY ||
            this.host.stopLatch.halted ||
            this.exec.active ||
            this.host.isReflexTransition() ||
            this.host.arbiter.lease ||
            this.host.arbiter.revoking ||
            this.host.arbiter.dirty
          ) {
            return;
          }
          this.exec.handoverSince = performance.now();
          this.host.recordBodyState('handover');
        };
        // Receipt timing stays unchanged if a concurrent revoke is still releasing controls.
        if (lease.cleanup && this.host.arbiter.lease === lease) lease.cleanup.then(markHandover, () => {});
        else markHandover();
        const finalErrObj = asRecord(result.error);
        const finalRetObj = asRecord(result.returned);
        if (plan) {
          plan.effects = mergeEffects(plan.effects, asString(result.effects));
          plan.state = job.planCancelled
            ? P.CANCELLED
            : result.effects === FX.UNKNOWN
              ? P.NEEDS_ATTENTION
              : yielded
                ? P.OWNER_HOLD
                : job.planBlocker || result.state !== J.OK
                  ? P.NEEDS_ATTENTION
                  : P.COMPLETED;
          plan.blocker =
            plan.state === P.OWNER_HOLD || plan.state === P.NEEDS_ATTENTION
              ? {
                  step_id: plan.current,
                  plan_rev: plan.rev,
                  ...(yielded ? { query_seq: job.yieldQuerySeq } : {}),
                  reason:
                    result.effects === FX.UNKNOWN
                      ? 'unknown_effects'
                      : yielded
                        ? 'owner_query_yield'
                        : job.planBlocker?.reason ?? asString(finalErrObj?.code) ?? job.revokeReason ?? 'pipeline_interrupted',
                  ...(job.planBlocker?.stall ? { stall: job.planBlocker.stall } : {}),
                  requires_revision: result.effects === FX.UNKNOWN || job.planBlocker?.requires_revision === true,
                }
              : null;
          if (plan.state === P.NEEDS_ATTENTION && result.state === J.OK) {
            const isUnknownPlanBlocker = result.effects === FX.UNKNOWN || plan.blocker?.reason === 'unknown_effects';
            const blockerCode = isUnknownPlanBlocker ? E.UNCONFIRMED_EFFECT : E.OBJECTIVE_BLOCKED;
            result = {
              ...result,
              state: J.ERROR,
              error: normalizeError(
                new ContractError(
                  blockerCode,
                  isUnknownPlanBlocker
                    ? 'Pipeline did not verify the current objective.'
                    : `Pipeline objective blocked: ${plan.blocker?.reason ?? 'objective_unverified'}.`,
                  { details: plan.blocker },
                ),
              ),
            };
          }
        }
        const postPlanErrObj = asRecord(result.error);
        const isCleanDeclarativeEscalation = Boolean(isCleanObjectiveBlocked && finalRetObj?.status === 'escalate');
        const countError = result.state === J.ERROR && !job.callErrored && !isCleanDeclarativeEscalation;
        if (countError) job.erroredCounted = true;
        let topCap: string | null = null;
        let topCapCalls = 0;
        for (const [k, v] of jobCapCounts) {
          if (v > topCapCalls) {
            topCap = k;
            topCapCalls = v;
          }
        }
        const retJson = JSON.stringify(result.returned ?? null);
        const stderrStr = asString(result.stderr) ?? '';
        const modeStr = asString(invocation.mode) ?? 'code';
        this.host.metrics.recordJob({
          jobId: id,
          effects: result.effects ?? null,
          topCap,
          issue: asString(postPlanErrObj?.code) ?? jobTopIssue ?? null,
          prewarmOutcome: phases.prewarm_outcome ?? result.prewarm_outcome,
          phases: { fork_to_ready_ms: phases.fork_to_ready_ms, first_rpc_ms: phases.first_rpc_ms },
          sourceMode: modeStr,
          scriptSourceChars,
          stderrGeneratedChars: stderrStr.length,
          returnedCharsSent: retJson.length,
          returnedBytesSent: Buffer.byteLength(retJson, 'utf8'),
          synced: job.synced,
          elapsedMs: asNumber(result.elapsed_ms) ?? (Date.now() - (job.startedAt ?? Date.now())),
          apiCalls: asNumber(result.api_calls) ?? 0,
          truncated: result.truncated,
          state: result.state,
          hadInput: !firstInput,
          countError,
        });
        if (isPlaybook) {
          const attempts = asNumber(finalRetObj?.attempts);
          this.host.metrics.recordMission({
            escalated: finalRetObj?.status === 'escalate',
            segments: attempts !== undefined ? attempts : 1,
            completed: result.state === J.OK && finalRetObj?.status !== 'escalate',
          });
        }
        if (!plan) {
          this.host.metrics.recordForegroundStep(modeStr, result.state !== J.OK || (isPlaybook && !objectiveVerified));
        }
        const actionGaps = Array.isArray(phases.action_gaps_ms) ? phases.action_gaps_ms : [];
        for (const ms of actionGaps) this.host.recordPhase('action_gap_ms', ms);
        return this.publishJobReceipt(job, result, compactEligible, diagnosticRows);
      });
  }

  cancel(
    job: JobRecord,
    { preserveOverlay = false, reason = REVOKE_REASONS.STOPPED }: { preserveOverlay?: boolean; reason?: string } = {},
  ): Promise<ActionReceipt> {
    const jobLease = job.lease as BodyLease | null | undefined;
    if (!job.stopping && !job.receipt) {
      job.stopping = true;
      job.preserveOverlay = Boolean(preserveOverlay);
      job.revokeReason = reason;
      // Revoke synchronously, then kill the worker without awaiting a hung physical callback.
      if (job.reservation) {
        const code = reason === REVOKE_REASONS.STALE ? E.EPOCH_STALE : E.INTERRUPTED;
        job.reservation.controller.abort(new ContractError(code, 'Body reservation canceled before dispatch.'));
        if (!preserveOverlay && this.host.arbiter.lease) {
          this.host.arbiter.revoke(this.host.arbiter.lease, { reason }).catch(() => {});
        }
      } else {
        if (jobLease) this.host.arbiter.revoke(jobLease, { preserveOverlay: job.preserveOverlay, reason }).catch(() => {});
        else if (!preserveOverlay && this.host.arbiter.lease) {
          this.host.arbiter.revoke(this.host.arbiter.lease, { reason }).catch(() => {});
        }
        Promise.resolve(job.handle?.stop?.()).catch(() => {});
      }
    } else if (!preserveOverlay && this.host.arbiter.lease && this.host.arbiter.lease !== jobLease) {
      this.host.arbiter.revoke(this.host.arbiter.lease, { reason }).catch(() => {});
    }
    return job.done!;
  }

  requestOwnerSoftYield(job: JobRecord | null | undefined, event: DaemonEventRecord | UnknownRecord | null | undefined, msg: { name?: string | null } = {}): void {
    if (!job || job.stopping || job.receipt || job.yieldRequested) return;
    job.yieldRequested = true;
    job.yieldQuerySeq = asNumber(event?.seq) ?? null;
    job.yieldOwnerName = msg?.name ?? null;
    if (job.reservation) {
      job.reservation.controller.abort(new ContractError(E.INTERRUPTED, 'Body reservation yielded to owner order.'));
      return;
    }
    // Soft-yield NEVER engages persistent StopLatch.
    const jobLease = job.lease as BodyLease | null | undefined;
    if (jobLease) {
      this.host.arbiter.requestSoftYield(jobLease, { reason: 'owner_query_yield', querySeq: job.yieldQuerySeq });
    }
    const handle = job.plan ? job.stepHandle : job.handle;
    if (typeof handle?.softYield === 'function') {
      Promise.resolve(handle.softYield({ reason: 'owner_query_yield', querySeq: job.yieldQuerySeq })).catch(() => {});
      return;
    }
    const pendingWrite = jobLease?.write;
    if (!pendingWrite) {
      Promise.resolve(handle?.stop?.()).catch(() => {});
      return;
    }
    const stopAfterWrite = () => {
      if (!job.receipt && !job.stopping) {
        Promise.resolve(handle?.stop?.()).catch(() => {});
      }
    };
    pendingWrite.then(stopAfterWrite, stopAfterWrite);
  }
}
