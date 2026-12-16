import { randomUUID } from 'node:crypto';
import {
  AUTONOMY_TIERS,
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  PLAN_STATES as P,
  ContractError,
  normalizeError,
} from '../contracts/index.js';
import { REVOKE_REASONS, type BodyLease } from './action-arbiter.js';
import { safeBodyDimension } from './body-accessors.js';
import type { DaemonExecutionState } from './daemon-host.js';
import { selectNextQueueEntryWithDetour } from './enroute-detour-scheduler.js';
import {
  emitQueueLowWaterEvent,
  listQueuedJobSummaries,
  pauseQueueState,
  publishJobReceiptFlow,
  type DispatchOpContext,
  type JobMissionSupervisorPort,
  type JobOwnerChatPort,
  type JobQueueManagerHost,
} from './queue-events.js';
import { runJobExecution, runReservedJobExecution } from './queue-execution.js';
import { projectCompactReceipt } from './receipt-projector.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type DaemonEventRecord,
  type JobQueueEntry,
  type JobRecord,
  type PlanRecord,
  type UnknownRecord,
} from './types.js';

export type { DispatchOpContext, JobMissionSupervisorPort, JobOwnerChatPort, JobQueueManagerHost };

export class JobQueueManager {
  private readonly exec: DaemonExecutionState;
  private readonly host: JobQueueManagerHost;
  private asyncLowWaterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(exec: DaemonExecutionState, host: JobQueueManagerHost) {
    this.exec = exec;
    this.host = host;
  }

  cancelAsyncLowWater(): void {
    if (this.asyncLowWaterTimer) {
      clearTimeout(this.asyncLowWaterTimer);
      this.asyncLowWaterTimer = null;
    }
  }

  scheduleAsyncLowWater(job: JobRecord, delayMs: number): void {
    this.cancelAsyncLowWater();
    if (
      !Number.isFinite(delayMs) ||
      delayMs < 0 ||
      job.plan ||
      job.queued ||
      job.receipt ||
      job.stopping ||
      job.inputSummary?.playbook === 'survey' ||
      this.exec.jobQueue.length > 0 ||
      this.exec.queuePaused
    ) {
      return;
    }
    const elapsed = job.startedAt ? Math.max(0, Date.now() - job.startedAt) : 0;
    const waitMs = Math.max(0, Math.round(delayMs - elapsed));
    const fire = () => {
      this.asyncLowWaterTimer = null;
      if (
        this.host.isClosed() ||
        this.host.isDisconnecting() ||
        !Object.is(this.exec.active, job) ||
        job.receipt ||
        job.stopping ||
        this.exec.jobQueue.length > 0 ||
        this.exec.queuePaused
      ) {
        return;
      }
      this.emitQueueLowWater(job, { trigger: 'async_running' });
    };
    if (waitMs === 0) {
      fire();
      return;
    }
    this.asyncLowWaterTimer = setTimeout(fire, waitMs);
    this.asyncLowWaterTimer.unref?.();
  }

  buildJobMeta(
    invocation: UnknownRecord | null | undefined,
    plan: PlanRecord | null | undefined,
  ): { inputSummary: UnknownRecord; scriptSourceChars: number } {
    const isPlaybook = invocation?.mode === 'playbook';
    const invParams = asRecord(invocation?.params);
    const inputSummary: UnknownRecord = plan
      ? { mode: 'pipeline', plan_id: plan.id, plan_rev: plan.rev }
      : isPlaybook
        ? {
            mode: 'playbook',
            playbook: invocation?.playbook,
            ...(invParams && Object.keys(invParams).length ? { params: JSON.parse(JSON.stringify(invParams)) } : {}),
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
    return listQueuedJobSummaries(this.exec);
  }

  emitQueueLowWater(job: JobRecord, extra: UnknownRecord = {}): void {
    emitQueueLowWaterEvent(this.exec, this.host, job, extra);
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
    this.cancelAsyncLowWater();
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
    opts: {
      job?: JobRecord | null;
      plan?: PlanRecord | null;
      querySeq?: number | null;
      stall?: UnknownRecord | null;
      result?: ActionReceipt | null;
    } = {},
  ): boolean {
    return pauseQueueState(this.exec, this.host, reason, opts);
  }

  enqueueJob(
    invocation: UnknownRecord,
    {
      client = 'local',
      clientAckSeq = 0,
      intent = null,
      reason = null,
      requestId = null,
      dedupSig = null,
      queueMode = 'append',
    }: {
      client?: string;
      clientAckSeq?: number;
      intent?: string | null;
      reason?: string | null;
      requestId?: string | null;
      dedupSig?: string | null;
      queueMode?: 'append' | 'front' | 'replace';
    } = {},
  ): JobRecord {
    this.cancelAsyncLowWater();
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
      worldKey: this.host.activeWorldKey(),
      invocation,
      inputSummary,
      plan,
      intent: intent ?? null,
      reason: reason ?? null,
      requestId: requestId ?? null,
      dedupSig: dedupSig ?? null,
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
      dedupSig = null,
    }: { client?: string; clientAckSeq?: number; intent?: string | null; reason?: string | null; requestId?: string | null; dedupSig?: string | null } = {},
  ): JobRecord {
    this.cancelAsyncLowWater();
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
      worldKey: this.host.activeWorldKey(),
      invocation,
      inputSummary,
      plan,
      intent: intent ?? null,
      reason: reason ?? null,
      requestId: requestId ?? null,
      dedupSig: dedupSig ?? null,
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
      detail: {
        replacedJobId: replaceJobId,
        pos: idx + 1,
        mode: invocation?.mode ?? null,
        playbook: invocation?.playbook ?? null,
        queueLen: this.exec.jobQueue.length,
      },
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
        this.exec.lastQueueFinishMono !== null ? Math.max(0, performance.now() - this.exec.lastQueueFinishMono) : undefined;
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
          return Promise.resolve().then(() => this.runReservedJob(job, launch, sourceMode, scriptSourceChars, admissionStarted));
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
        const stopped =
          yielded ||
          Boolean(job.stopping) ||
          Boolean(errCode && ([E.INTERRUPTED, E.EPOCH_STALE, E.NOT_CONNECTED] as string[]).includes(errCode));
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
          plan.pausedAt = job.planCancelled ? null : Date.now();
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
      const pick = selectNextQueueEntryWithDetour(this.exec, this.host);
      if (pick.kind === 'pause') {
        this.pauseQueue(pick.reason);
      } else if (pick.kind === 'launch') {
        const [entry] = this.exec.jobQueue.splice(pick.index, 1);
        launchedEntry = entry;
        if (entry) this.launchQueuedEntry(entry);
      }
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
      dedupSig = null,
    }: {
      handoverSince?: number | null;
      clientAckSeq?: number;
      plan?: PlanRecord | null;
      waitingForBody?: boolean;
      admissionStarted?: number;
      intent?: string | null;
      reason?: string | null;
      requestId?: string | null;
      dedupSig?: string | null;
    } = {},
  ): JobRecord {
    this.cancelAsyncLowWater();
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
      worldKey: this.host.activeWorldKey(),
      invocation,
      inputSummary,
      plan,
      intent: intent ?? null,
      reason: reason ?? null,
      requestId: requestId ?? null,
      dedupSig: dedupSig ?? null,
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
      job.done = Promise.resolve().then(() => this.runReservedJob(job, launch, sourceMode, scriptSourceChars, admissionStarted));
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

  runReservedJob(
    job: JobRecord,
    launch: () => Promise<ActionReceipt>,
    sourceMode: string,
    scriptSourceChars: number,
    admissionStarted: number,
  ): Promise<ActionReceipt> {
    return runReservedJobExecution(this.host, job, launch, sourceMode, scriptSourceChars, admissionStarted, (j, r, c, d) =>
      this.publishJobReceipt(j, r, c, d),
    );
  }

  publishJobReceipt(
    job: JobRecord,
    result: ActionReceipt,
    compactEligible?: boolean,
    diagnosticRows?: unknown[] | null,
  ): ActionReceipt {
    return publishJobReceiptFlow(this.exec, this.host, job, result, {
      compactEligible,
      diagnosticRows,
      cancelAsyncLowWater: () => this.cancelAsyncLowWater(),
      onDrainQueue: () => this.drainQueue(),
    });
  }

  runJob(
    job: JobRecord,
    invocation: UnknownRecord,
    lease: BodyLease,
    scriptSourceChars: number,
    pendingHandover: number | null,
  ): Promise<ActionReceipt> {
    return runJobExecution(this.exec, this.host, job, invocation, lease, scriptSourceChars, pendingHandover, (j, r, c, d) =>
      this.publishJobReceipt(j, r, c, d),
    );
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

  requestOwnerSoftYield(
    job: JobRecord | null | undefined,
    event: DaemonEventRecord | UnknownRecord | null | undefined,
    msg: { name?: string | null } = {},
  ): void {
    if (!job || job.stopping || job.receipt || job.yieldRequested) return;
    job.yieldRequested = true;
    job.yieldQuerySeq = asNumber(event?.seq) ?? null;
    job.yieldOwnerName = msg?.name ?? null;
    if (job.reservation) {
      job.reservation.controller.abort(new ContractError(E.INTERRUPTED, 'Body reservation yielded to owner order.'));
      return;
    }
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
