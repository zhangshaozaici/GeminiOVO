import { randomUUID } from 'node:crypto';
import {
  CONNECTION_STATES as C,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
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
  normalizeRunScriptInvocation,
} from '../contracts/index.js';
import { AUTONOMY_TIERS } from '../body/autonomy-stack.js';
import { DiagnosticLedger, classifyDiagnosticRow, readDiagnosticRows, renderDiagnosticRows } from '../runner/index.js';
import { REVOKE_REASONS, withMutationEvidence } from './action-arbiter.js';
import { buildStallFingerprint } from './mission-supervisor.js';
import {
  bad,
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
} from './receipt-projector.js';
import type { DaemonHost } from './daemon-host.js';

export const jobQueueManagerMethods = {
  _buildJobMeta(this: DaemonHost, invocation: any, plan: any) {
    const isPlaybook=invocation?.mode==='playbook';
    const inputSummary=plan ? { mode:'pipeline',plan_id:plan.id,plan_rev:plan.rev } : isPlaybook
      ? {
          mode:'playbook',
          playbook:invocation.playbook,
          ...(invocation.params && Object.keys(invocation.params).length ? { params:JSON.parse(JSON.stringify(invocation.params)) } : {}),
          ...(invocation.version!==undefined ? { version:invocation.version } : {}),
        }
      : { mode:'code', code_chars:String(invocation?.code ?? '').length };
    const scriptSourceChars=plan ? JSON.stringify(invocation.command).length : isPlaybook
      ? JSON.stringify({
          playbook:invocation.playbook,
          ...(invocation.params && Object.keys(invocation.params).length ? { params:invocation.params } : {}),
          ...(invocation.version!==undefined ? { version:invocation.version } : {}),
        }).length
      : String(invocation?.code ?? '').length;
    return { inputSummary, scriptSourceChars };
  },

  _removeQueuedAt(this: DaemonHost, idx: number, reason = 'stopped') {
    if (idx<0 || idx>=this.jobQueue.length) return null;
    const [entry]=this.jobQueue.splice(idx,1);
    const { job, doneDeferred }=entry;
    job.queued=false;
    job.stopping=true;
    const { plan }=job;
    if (plan && plan.state!==P.COMPLETED && plan.state!==P.CANCELLED) {
      plan.steps=plan.steps.slice(0,plan.next);
      plan.retry=null;
      plan.state=P.CANCELLED;
      plan.blocker=null;
      this._publishPlan(plan);
    }
    const receipt={
      state:J.STOPPED,
      effects:FX.CONFIRMED,
      dispatch:'notSent',
      reason,
      elapsed_ms:0,
      api_calls:0,
      daemon_instance_id:this.instanceId,
      job_id:job.id,
      ...(plan && { plan_id:plan.id, plan_rev:plan.rev, plan_state:plan.state, blocker:null }),
    };
    job.receipt=receipt;
    job.compactReceipt=projectCompactReceipt(receipt, undefined, undefined);
    doneDeferred.resolve(receipt);
    this.projectManager?.updateTurnState?.({
      worldKey:this._activeWorldKey(),
      queueLen:this.jobQueue.length,
      queuePaused:this.queuePaused,
      activeJobId:this.active?.id ?? null,
    });
    this._pruneJobs();
    return receipt;
  },

  _clearJobQueue(this: DaemonHost, reason = 'stopped') {
    const count=this.jobQueue.length;
    while (this.jobQueue.length>0) {
      this._removeQueuedAt(0,reason);
    }
    this.queuePaused=false;
    this.queuePauseReason=null;
    return count;
  },

  _pauseQueue(this: DaemonHost, reason: string, { job = null, plan = null, querySeq = null, stall = null, result = null }: { job?: any; plan?: any; querySeq?: any; stall?: any; result?: any } = {}) {
    if (!this.jobQueue.length || this.queuePaused) return false;
    this.queuePaused=true;
    this.queuePauseReason=reason;
    const advisories=this._adviseForEvent('queue_paused',{
      failureReason:reason,
      playbook:job?.inputSummary?.playbook ?? result?.returned?.playbook ?? null,
      params:job?.inputSummary?.params ?? null,
      result,
      stall,
    });
    this.events.append('queue_paused',{
      reason,
      queue_len:this.jobQueue.length,
      head_job_id:this.jobQueue[0]?.job.id ?? null,
      ...(job && { trigger_job_id:job.id }),
      ...(plan && { plan_id:plan.id, plan_rev:plan.rev }),
      ...(querySeq!=null && { query_seq:querySeq }),
      ...(stall && { stall }),
      ...(advisories && { advisories }),
    });
    this.trace.record({
      cat:'queue', event:'queue_paused', level:'warn',
      job_id:job?.id ?? null, plan_id:plan?.id ?? null,
      request_id:job?.requestId ?? null, step_id:plan?.current ?? null,
      ok:false, reason, detail:{ queueLen:this.jobQueue.length },
    });
    this.projectManager?.updateTurnState?.({
      worldKey:this._activeWorldKey(),
      phase:'needs_decision',
      trigger:'queue_paused',
      queueLen:this.jobQueue.length,
      queuePaused:true,
      activeJobId:this.active?.id ?? null,
    });
    return true;
  },

  _enqueueJob(this: DaemonHost, invocation: any, { client = 'local', clientAckSeq = 0, intent = null, reason = null, requestId = null }: { client?: string; clientAckSeq?: number; intent?: string | null; reason?: string | null; requestId?: string | null } = {}) {
    this.ready();
    this._assertOwnerHaltAcked(clientAckSeq);
    if (this.jobQueue.length>=this.maxQueueDepth) {
      throw new ContractError(E.BODY_BUSY,'Foreground script queue is full.');
    }
    let plan=null, retired=null;
    if (invocation?.mode==='pipeline') {
      if (invocation.command.op==='resume') {
        plan=this._resumePlan(invocation.command);
      } else {
        ({ plan, retired }=this._createPlanRecord(invocation,{ queued:true }));
      }
    }
    const { inputSummary, scriptSourceChars }=this._buildJobMeta(invocation,plan);
    const id=randomUUID();
    const doneDeferred=Promise.withResolvers();
    doneDeferred.promise.catch(()=>{});
    const job={
      id,queued:true,stopping:false,receipt:null,synced:false,startedAt:null,queuedAt:Date.now(),
      inputSummary,plan,intent:intent ?? null,reason:reason ?? null,requestId:requestId ?? null,done:doneDeferred.promise,
      ...(plan && { stepSilent:plan.silent }),
    };
    if (plan) {
      plan.state=P.QUEUED; plan.jobId=id; plan.finalSeq=null; plan.blocker=null;
      if (retired) this.plans.delete(retired.id);
      this.plans.set(plan.id,plan);
    }
    const entry={ job,invocation,scriptSourceChars,client,clientAckSeq,doneDeferred };
    this.jobQueue.push(entry);
    this.jobs.set(id,job);
    this.trace.record({
      cat:'queue', event:'enqueue', job_id:id, plan_id:plan?.id ?? null,
      request_id:requestId ?? null, step_id:plan?.current ?? null, ok:true,
      detail:{ mode:invocation?.mode ?? null, playbook:invocation?.playbook ?? null, queueLen:this.jobQueue.length },
    });
    this.projectManager?.updateTurnState?.({
      worldKey:this._activeWorldKey(),
      queueLen:this.jobQueue.length,
      queuePaused:this.queuePaused,
      activeJobId:this.active?.id ?? null,
    });
    return job;
  },

  _launchQueuedEntry(this: DaemonHost, entry: any) {
    const { job, invocation, scriptSourceChars, doneDeferred }=entry;
    job.queued=false;
    job.startedAt=Date.now();
    const { plan }=job;
    if (plan) {
      if (plan.epoch!==this.epoch || plan.dimension!==this._safeBodyDimension()) {
        const err=new ContractError(E.EPOCH_STALE,'Pipeline belongs to a previous connection epoch or dimension.');
        const res={ state:J.STOPPED,effects:FX.CONFIRMED,dispatch:'notSent',elapsed_ms:0,api_calls:0,error:normalizeError(err) };
        plan.state=P.CANCELLED; plan.blocker=null;
        const receipt=this._publishJobReceipt(job,res);
        doneDeferred.resolve(receipt);
        return;
      }
      if (plan.deadlineMono==null) plan.deadlineMono=performance.now()+plan.budget.wallMs;
      plan.state=P.RUNNING; plan.jobId=job.id; plan.finalSeq=null; plan.blocker=null;
    }
    const admissionStarted=performance.now();
    let waitingForBody=false;
    try {
      waitingForBody=this._bodyNeedsAdmissionWait();
    } catch {
      waitingForBody=true;
    }
    let acquiredLease: any = null;
    const launch=()=>{
      if (job.stopping || job.yieldRequested || job.receipt) {
        const code=job.revokeReason===REVOKE_REASONS.STALE ? E.EPOCH_STALE : E.INTERRUPTED;
        throw new ContractError(code,job.yieldRequested ? 'Queued job yielded before launch.' : 'Queued job stopped before launch.');
      }
      const lease=this.arbiter.acquire(job.id,this.epoch,AUTONOMY_TIERS.COGNITIVE_TASK);
      acquiredLease=lease;
      job.lease=lease;
      delete job.reservation;
      const admissionElapsed=performance.now()-admissionStarted;
      const done=this._runJob(job,invocation,lease,scriptSourceChars,null);
      this.recordPhase('admission_wait_ms',admissionElapsed);
      return done;
    };
    this.active=job;
    this.projectManager?.updateTurnState?.({
      worldKey:this._activeWorldKey(),
      phase:'acting',
      ...(job.intent ? { intent:job.intent } : {}),
      ...(job.reason ? { reason:job.reason } : {}),
      activeJobId:job.id,
      queueLen:this.jobQueue.length,
      queuePaused:this.queuePaused,
      persistIntent:Boolean(job.intent || job.reason),
    });
    const runPromise=waitingForBody
      ? (() => {
          job.reservation={ epoch:this.epoch, stopGeneration:this.stopLatch.stopGeneration, controller:new AbortController(),
            deadline:Math.min(performance.now()+this.bodyReservationMs,plan?.deadlineMono ?? Infinity) };
          this._wakeAdmissionWaiters();
          return Promise.resolve().then(()=>this._runReservedJob(job,launch,invocation.mode,scriptSourceChars,admissionStarted));
        })()
      : new Promise((resolve)=>resolve(launch()));
    runPromise.then(
      (receipt: any)=>doneDeferred.resolve(receipt),
      async (err: any)=>{
        delete job.reservation;
        const leaseToRelease=job.lease ?? acquiredLease;
        if (leaseToRelease && this.arbiter.lease===leaseToRelease) {
          await this.arbiter.revoke(leaseToRelease,{
            preserveOverlay:Boolean(job.preserveOverlay),
            reason:job.revokeReason ?? REVOKE_REASONS.STOPPED,
          }).catch(()=>{});
        }
        if (job.receipt) {
          if (this.active===job) this.active=null;
          doneDeferred.resolve(job.receipt);
          return;
        }
        const yielded=job.yieldRequested && !job.stopping;
        const stopped=yielded || job.stopping || [E.INTERRUPTED,E.EPOCH_STALE,E.NOT_CONNECTED].includes(err?.code);
        const result: Record<string, any>={
          state:stopped ? J.STOPPED : J.ERROR,
          effects:FX.CONFIRMED,
          dispatch:'notSent',
          elapsed_ms:Math.max(0,Date.now()-job.startedAt),
          api_calls:0,
          ...(yielded ? { reason:'owner_query_yield' } : { error:normalizeError(err) }),
        };
        if (plan) {
          plan.state=job.planCancelled ? P.CANCELLED : yielded ? P.OWNER_HOLD : P.NEEDS_ATTENTION;
          plan.blocker=job.planCancelled ? null : {
            step_id:plan.current,
            plan_rev:plan.rev,
            ...(yielded && { query_seq:job.yieldQuerySeq }),
            reason:result.reason ?? result.error.code,
            requires_revision:false,
          };
        }
        this.metrics.recordJob({
          jobId:job.id, effects:result.effects, state:result.state, sourceMode:invocation.mode, scriptSourceChars,
          synced:job.synced, elapsedMs:result.elapsed_ms, apiCalls:0, hadInput:false, issue:result.error?.code,
          countError:result.state===J.ERROR && !job.callErrored,
        });
        const receipt=this._publishJobReceipt(job,result);
        doneDeferred.resolve(receipt);
      },
    );
  },

  _drainQueue(this: DaemonHost, clientAckSeq = 0) {
    if (this._drainingQueue || this.active || this.queuePaused || !this.jobQueue.length ||
        this._closed || this.disconnecting || this.state!==C.READY || this.stopLatch.halted || this.arbiter.dirty) {
      return;
    }
    if (this._hasPendingOwnerDirective(clientAckSeq)) {
      this._pauseQueue('owner_query_yield');
      return;
    }
    this._drainingQueue=true;
    try {
      const entry=this.jobQueue.shift();
      if (entry) this._launchQueuedEntry(entry);
    } finally {
      this._drainingQueue=false;
    }
  },

  _handleQueueControl(this: DaemonHost, action: string, { clientAckSeq = 0, renderRuntime }: { clientAckSeq?: number; renderRuntime?: () => Record<string, any> } = {}) {
    if (action==='clear') {
      const clearedCount=this._clearJobQueue('queue_cleared');
      const turn=this.projectManager.updateTurnState({
        worldKey:this._activeWorldKey(),
        phase:this.active ? 'acting' : 'idle',
        trigger:'queue_cleared',
        queueLen:0,
        queuePaused:false,
        activeJobId:this.active?.id ?? null,
      });
      return { queue:'cleared', cleared_count:clearedCount, queue_len:0, queue_paused:false, turn, ...renderRuntime!() };
    }
    this.ready();
    this._assertOwnerHaltAcked(clientAckSeq);
    this.queuePaused=false;
    this.queuePauseReason=null;
    if (!this.active && this.jobQueue.length>0) {
      this._drainQueue(clientAckSeq);
    }
    const turn=this.projectManager.updateTurnState({
      worldKey:this._activeWorldKey(),
      phase:this.active ? 'acting' : 'idle',
      trigger:'queue_resumed',
      queueLen:this.jobQueue.length,
      queuePaused:this.queuePaused,
      activeJobId:this.active?.id ?? null,
    });
    return {
      queue:'resumed',
      queue_len:this.jobQueue.length,
      queue_paused:this.queuePaused,
      ...(this.active && { active_job:this.active.id }),
      turn,
      ...renderRuntime!(),
    };
  },

  startJob(this: DaemonHost, invocationOrCode: any, { handoverSince = null, clientAckSeq = 0, plan = null,
    waitingForBody = false, admissionStarted = performance.now(), intent = null, reason = null, requestId = null }: {
    handoverSince?: number | null;
    clientAckSeq?: number;
    plan?: any;
    waitingForBody?: boolean;
    admissionStarted?: number;
    intent?: string | null;
    reason?: string | null;
    requestId?: string | null;
  } = {}) {
    this.ready();
    this._assertOwnerHaltAcked(clientAckSeq);
    if (this.active) throw new ContractError(E.BODY_BUSY,'Previous job has not released its Runner and body.');
    const invocation=typeof invocationOrCode==='string'
      ? { mode:'code', code:invocationOrCode, keyParts:['code',invocationOrCode] }
      : invocationOrCode;
    const { inputSummary, scriptSourceChars }=this._buildJobMeta(invocation,plan);
    const pendingHandover=handoverSince ?? (
      this.handoverSince!==null && !this.stopLatch.halted && !this._reflexTransition &&
      !this.arbiter.lease && !this.arbiter.revoking && !this.arbiter.dirty
        ? this.handoverSince
        : null
    );
    this.handoverSince=null;
    const id=randomUUID();
    const job: Record<string, any>={ id,queued:false,stopping:false,receipt:null,synced:true,startedAt:Date.now(),inputSummary,plan,
      intent:intent ?? null,reason:reason ?? null,requestId:requestId ?? null,
      ...(plan && { stepSilent:plan.silent }) };
    if (plan) {
      if (plan.deadlineMono==null) plan.deadlineMono=performance.now()+plan.budget.wallMs;
      plan.state=P.RUNNING; plan.jobId=id; plan.finalSeq=null; plan.blocker=null;
    }
    const launch=()=>{
      const lease=this.arbiter.acquire(id,this.epoch,AUTONOMY_TIERS.COGNITIVE_TASK);
      delete job.reservation;
      const admissionElapsed=performance.now()-admissionStarted;
      const done=this._runJob(job,invocation,lease,scriptSourceChars,pendingHandover);
      this.recordPhase('admission_wait_ms',admissionElapsed);
      return done;
    };
    if (waitingForBody) {
      job.reservation={ epoch:this.epoch, stopGeneration:this.stopLatch.stopGeneration, controller:new AbortController(),
        deadline:Math.min(performance.now()+this.bodyReservationMs,plan?.deadlineMono ?? Infinity) };
      job.done=Promise.resolve().then(()=>this._runReservedJob(job,launch,invocation.mode,scriptSourceChars,admissionStarted));
    } else {
      job.done=launch();
    }
    this.jobs.set(id,job); this.active=job;
    this.projectManager?.updateTurnState?.({
      worldKey:this._activeWorldKey(),
      phase:'acting',
      ...(job.intent ? { intent:job.intent } : {}),
      ...(job.reason ? { reason:job.reason } : {}),
      activeJobId:id,
      queueLen:this.jobQueue.length,
      queuePaused:this.queuePaused,
      persistIntent:Boolean(job.intent || job.reason),
    });
    if (waitingForBody) this._wakeAdmissionWaiters();
    return job;
  },

  async _runReservedJob(this: DaemonHost, job: any, launch: () => any, sourceMode: string, scriptSourceChars: number, admissionStarted: number) {
    const { epoch,stopGeneration,controller,deadline }=job.reservation;
    try {
      for (;;) {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (this.epoch!==epoch) throw new ContractError(E.EPOCH_STALE,'Connection changed before body grant.');
        if (this.stopLatch.stopGeneration!==stopGeneration) throw new ContractError(E.INTERRUPTED,'Foreground work has been halted.');
        this.ready();
        const remaining=deadline-performance.now();
        if (remaining<=0) throw new ContractError(E.TIMEOUT,'Body reservation expired.');
        if (!this._bodyNeedsAdmissionWait({ yieldCombat:true })) return launch();
        await this._waitReflexRecoveryStep(remaining,controller.signal);
      }
    } catch (err: any) {
      delete job.reservation;
      const yielded=job.yieldRequested && !job.stopping;
      const stopped=yielded || job.stopping || [E.INTERRUPTED,E.EPOCH_STALE,E.NOT_CONNECTED].includes(err.code);
      const result: Record<string, any>={ state:stopped ? J.STOPPED : J.ERROR,effects:FX.CONFIRMED,dispatch:'notSent',
        elapsed_ms:Date.now()-job.startedAt,api_calls:0,
        ...(yielded ? { reason:'owner_query_yield' } : { error:normalizeError(err) }) };
      const { plan }=job;
      if (plan) {
        plan.state=job.planCancelled ? P.CANCELLED : yielded ? P.OWNER_HOLD : P.NEEDS_ATTENTION;
        plan.blocker=job.planCancelled ? null : { step_id:plan.current,plan_rev:plan.rev,
          ...(yielded && { query_seq:job.yieldQuerySeq }),
          reason:result.reason ?? result.error.code,requires_revision:false };
      }
      this.recordPhase('admission_wait_ms',performance.now()-admissionStarted);
      this.metrics.recordJob({ jobId:job.id,effects:result.effects,state:result.state,sourceMode,scriptSourceChars,
        synced:job.synced,elapsedMs:result.elapsed_ms,apiCalls:0,hadInput:false,issue:result.error?.code,
        countError:result.state===J.ERROR && !job.callErrored });
      return this._publishJobReceipt(job,result);
    }
  },

  _publishJobReceipt(this: DaemonHost, job: any, result: any, compactEligible?: any, diagnosticRows?: any) {
    const { id,plan }=job;
    if (plan) plan.finishing=false;
    const receipt={ ...result,daemon_instance_id:this.instanceId,job_id:id,
      ...(plan && { plan_id:plan.id,plan_rev:plan.rev,plan_state:plan.state,blocker:plan.blocker }) };
    const event=this.events.append('job_finished',receipt);
    this.trace.record({
      ...buildJobReceiptTrace(id, plan?.id ?? null, result),
      request_id: job.requestId ?? null,
      step_id: plan?.current ?? null,
    });
    job.receipt={ ...receipt,final_event_seq:event.seq };
    job.compactReceipt=projectCompactReceipt(job.receipt,compactEligible,diagnosticRows);
    if (plan) {
      plan.finalSeq=event.seq;
      this._publishPlan(plan);
    }
    delete job.handle; delete job.lease;
    if (this.active===job) this.active=null;
    if (!this._closed && !this.disconnecting) {
      if (this.state===C.READY) this._syncLiveContainersToMemory();
      const snapshot=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
      const stall=result?.returned?.stall ?? plan?.blocker?.stall ?? null;
      const unknownEffects=result?.effects===FX.UNKNOWN || classifyReceipt(result).isUnknown;
      const escalated=result?.returned?.status==='escalate' || result?.returned?.escalation!=null || result?.escalation!=null;
      const planBlocked=Boolean(plan && (plan.state===P.NEEDS_ATTENTION || plan.state===P.OWNER_HOLD));
      const yielded=result?.reason==='owner_query_yield' || job.yieldRequested;
      const stoppedUnexpected=result?.state===J.STOPPED && !job.explicitStop;
      const stalled=Boolean(stall || result?.returned?.reason==='stall_deferred' || plan?.blocker?.reason==='stall_deferred');
      const fatalError=result?.state===J.ERROR;
      let pausedNow=false;
      if (this.jobQueue.length>0 && !this.queuePaused && (unknownEffects || fatalError || stoppedUnexpected || escalated || planBlocked || yielded || stalled)) {
        const pauseReason=yielded ? 'owner_query_yield'
          : unknownEffects ? 'unknown_effects'
            : stalled ? 'stall_deferred'
              : stoppedUnexpected ? (result?.reason ?? 'job_stopped')
                : planBlocked ? (plan.blocker?.reason ?? plan.state)
                  : escalated ? (result?.returned?.reason ?? 'escalated')
                    : (result?.error?.code ?? 'job_error');
        pausedNow=this._pauseQueue(pauseReason,{ job,plan,stall,result });
      }
      const hasProjectMilestones=Boolean(this.projectManager?.getStatus?.({ worldKey:this._activeWorldKey() })?.milestones?.length);
      const emitEvent=Boolean(
        pausedNow ||
        stalled ||
        (!job.synced && this.jobQueue.length===0) ||
        hasProjectMilestones
      );
      const decisionAdvisories=emitEvent ? this._adviseForEvent('decision_needed',{
        snapshot,
        result,
        stall,
        playbook:job.inputSummary?.playbook ?? result?.returned?.playbook ?? null,
        params:job.inputSummary?.params ?? null,
        failureReason:stall?.reason ?? result?.returned?.reason ?? result?.error?.code ?? null,
      }) : undefined;
      this.projectManager.onJobCompleted({
        worldKey:this._activeWorldKey(),
        job,
        result,
        plan,
        snapshot,
        hasPendingOwnerDirective:this._hasPendingOwnerDirective(),
        stall,
        advisories:decisionAdvisories,
        emitEvent,
        queueLen:this.jobQueue.length,
        queuePaused:this.queuePaused,
        trigger:pausedNow ? 'queue_paused' : undefined,
      });
      if (!this.active && !this.queuePaused && this.jobQueue.length>0 &&
          this.state===C.READY && !this.stopLatch.halted && !this.arbiter.dirty) {
        queueMicrotask(()=>this._drainQueue());
      }
    }
    this._pruneJobs();
    this.metrics.scheduleFlush(()=>this.metricsSnapshot({ includeDiagnosis:false }));
    return job.receipt;
  },

  _runJob(this: DaemonHost, job: any, invocation: any, lease: any, scriptSourceChars: number, pendingHandover: number | null) {
    const { id,plan }=job;
    const isPlaybook=invocation.mode==='playbook';
    job.lease=lease;
    const acquiredAt=performance.now();
    let firstRpc=true, firstInput=true;
    const markFirstInput=()=>{
      if (!firstInput) return;
      firstInput=false;
      this.recordPhase('lease_to_first_input_ms',performance.now()-acquiredAt);
    };
    this.recordBodyState('planning');
    if (this._bodyReadiness==='ready/recovering') {
      this._bodyReadiness='ready/available';
      this._bodyReadinessReason=null;
      this.events.append('readiness',{
        state:'ready/available',
        connectionEpoch:this.epoch,
      },{ noise:true, foldKey:JSON.stringify(['readiness','ready/available',null]) });
    }
    this._resumeAutonomy();
    this.stopLatch.allowCognitiveTask();
    this._cancelPendingOwnerAcks({ clearAll:true });
    this._clearWorkAndReturnIntent('new_command',{ clearWork:true, notifyCommand:true });
    const profileMeta=this.profile ? this._getProfileMeta(this.profile) : null;
    const profileHints=this._profileHints(profileMeta);
    const allowAutoDrop=profileMeta?.allowAutoDrop!==undefined ? profileMeta.allowAutoDrop : true;
    const keepItems=Array.isArray(profileMeta?.keepItems) ? [...profileMeta.keepItems] : [];
    const stopGeneration=this.stopLatch.stopGeneration;
    const checkScope=()=>{
      lease.guard();
      this.ready();
      if (plan?.dimension!=null && plan.dimension!==this._safeBodyDimension())
        throw new ContractError(E.EPOCH_STALE,'Pipeline dimension changed.');
      if (stopGeneration!==this.stopLatch.stopGeneration || !this.stopLatch.cognitiveAllowed)
        throw new ContractError(E.INTERRUPTED,'Foreground work has been halted.');
    };
    let tactical: any;
    const getTactical=(initial?: boolean)=>initial || tactical===undefined ? (tactical=this._tacticalFrame()) : tactical;
    const jobCapCounts=new Map<string, number>();
    let jobTopIssue: any=null;
    let jobSayCalls=0, objectiveVerified=false;
    const dispatchCapability=(cap: string, args: any, op: { signal?: AbortSignal; captureReceipt?: any; mutationRecord?: any } = {})=>{
      const { signal,captureReceipt }=op;
      if (firstRpc) {
        firstRpc=false;
        this.recordPhase('lease_to_first_rpc_ms',performance.now()-acquiredAt);
      }
      const spec=capabilities.get(cap);
      if (!spec) throw new ContractError(E.API_UNKNOWN,'Unknown capability.');
      if (plan) {
        if (job.stepCheckpoint.unresolvedDispatch)
          throw new ContractError(E.UNCONFIRMED_EFFECT,'Pipeline fenced after an unconfirmed write.',{ details:{ wholeCallNotSent:true } });
        if (job.yieldRequested)
          throw new ContractError(E.INTERRUPTED,'Pipeline yielded to owner query.',{ details:{ dispatch:'notSent',wholeCallNotSent:true,reason:'yielded_to_owner',effects:FX.CONFIRMED } });
        if (!job.stepPlaybook) this._chargePlan(plan,spec.kind);
      }
      if (cap==='mc.say') {
        lease.guard();
        if (signal?.aborted) throw new ContractError(E.INTERRUPTED,'Script aborted.');
        this.ready();
        const rawText=typeof args?.text==='string' ? args.text : '';
        if (job.yieldRequested || lease.softYieldSignal?.aborted) {
          return { status:'blocked',sent:false,dispatch:'notSent',text:rawText,effects:FX.CONFIRMED,reason:'yielded_to_owner' };
        }
        jobCapCounts.set(cap,(jobCapCounts.get(cap)??0)+1);
        const capStartMono=performance.now();
        const recordSay=(errorCode: any,reason: any)=>this.metrics.recordCapability({
          id:cap, sub:null, kind:'read', durationMs:Math.max(0,performance.now()-capStartMono),
          startedAt:capStartMono, endedAt:performance.now(),
          errorCode, outcome:reason ? { blocked:true } : null,
          effects:FX.CONFIRMED, reason, jobId:id,
        });
        if ((isPlaybook || plan) && !(this.ownerChat.canSpeak?.({ lane:'playbook',
          silent:Boolean(job.stepSilent || invocation.params?.silent) }) ?? this.ownerChat.canNarrate())) {
          const reason=job.stepSilent || invocation.params?.silent ? 'silent' : 'companion_pacing';
          recordSay(null,reason);
          return { status:'blocked',sent:false,text:rawText,effects:FX.CONFIRMED,reason };
        }
        if (jobSayCalls>=LIMITS.SCRIPT_MAX_SAY_CALLS) {
          recordSay(null,'say_limit');
          return { status:'blocked',sent:false,text:rawText,effects:FX.CONFIRMED,reason:'say_limit' };
        }
        let safeText;
        try {
          safeText=this.commandPolicy.validatePlainChat(args?.text);
        } catch (err) {
          const norm=normalizeError(err);
          const sayReason=norm.code===E.LIMIT_EXCEEDED ? 'rate_limited'
            : norm.code===E.POLICY_DENIED ? 'policy_denied'
            : norm.code===E.BAD_ARGUMENT ? 'bad_argument' : null;
          if (!sayReason) { recordSay(norm.code,null); throw err; }
          recordSay(null,sayReason);
          return { status:'blocked',sent:false,text:rawText,effects:FX.CONFIRMED,reason:sayReason };
        }
        jobSayCalls++;
        this._cancelPendingOwnerAcks({ clearAll:true });
        this.ownerChat.recordSpeech({ lane:'playbook' });
        return (async()=>{
          let sayErr=null;
          try {
            await Promise.resolve(this.body.chat(safeText));
            this.metrics?.recordCompanionChat?.({ kind:'playbook_narration' });
            return { status:'ok',sent:true,text:safeText,effects:FX.CONFIRMED };
          } catch (err) {
            sayErr=normalizeError(err).code;
            throw err;
          } finally {
            recordSay(sayErr,null);
          }
        })();
      }
      jobCapCounts.set(cap,(jobCapCounts.get(cap)??0)+1);
      let capStart=Date.now(), capStartMono=performance.now(), capEndMono=capStartMono;
      let capErr=null, capOutcome=null;
      let capDispatch=null, capEffects=null, capReason=null, capMissing=null;
      let capFenced=false, capCursorUnknown=false, capGoalMet=null, capConfirmed=null, capDiagnosis=null;
      let capTiming=null;
      const onRunnerAbort=()=>{
        const preserveOverlay=Boolean(job.preserveOverlay || (!job.stopping && this.arbiter.pausedLease===lease && this.arbiter.lease && this.arbiter.lease!==lease));
        this.arbiter.revoke(lease,{ preserveOverlay, reason:job.revokeReason ?? (this.epoch!==lease.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.STOPPED) }).catch(()=>{});
      };
      if (signal) {
        if (signal.aborted) onRunnerAbort();
        else signal.addEventListener('abort',onRunnerAbort,{ once:true });
      }
      return (async()=>{
        let combatTrack: any=null,bodyCalled=false;
        try {
          const res=await this.arbiter.execute(lease,spec.kind==='write',async (ctx: any)=>{
            if (plan) {
              checkScope();
              job.checkPlanFacts?.();
              if (spec.kind==='write' && job.stepCheckpoint.unresolvedDispatch)
                throw new ContractError(E.UNCONFIRMED_EFFECT,'Pipeline fenced after an unconfirmed write.',{ details:{ wholeCallNotSent:true } });
            }
            capStart=Date.now();
            capStartMono=performance.now();
            if (spec.kind==='write') lease.action=cap;
            if (cap==='mc.attack') {
              combatTrack={ lastHand:this._safeHandItem(), swaps:0 };
              this._combatTrack=combatTrack;
            }
            const execCtx={
              ...ctx,
              ...profileHints,
              stopGeneration,
              softYieldSignal:ctx.softYieldSignal ?? lease.softYieldSignal ?? null,
              markFirstInput,
              allowAutoDrop,
              keepItems,
              ...(this.profile && { worldProfile:this.profile }),
              ...(signal && {signal:AbortSignal.any([ctx.signal,signal])}),
            };
            try {
              const observeReceipt=captureReceipt?.(cap,args);
              bodyCalled=true;
              let receipt=await this.body.execute(cap,args,{...execCtx,recordPhase:this.recordPhase});
              if (spec.kind==='write') receipt=withMutationEvidence(receipt,ctx);
              if (cap==='mc.observe' && args.what==='state') receipt={ ...receipt,...profileHints };
              // Fence before a paused lease wakes any other queued write admissions.
              if (plan && spec.kind==='write') job.stepCheckpoint.unresolvedDispatch ||= planWriteProof(receipt, undefined).isUnknown;
              observeReceipt?.(receipt);
              return receipt;
            } catch (err: any) {
              if (plan && spec.kind==='write' && bodyCalled) {
                const checkpoint=job.stepCheckpoint;
                const proof=planWriteProof(withMutationEvidence(err?.details,ctx),err?.code);
                checkpoint.unresolvedDispatch ||= proof.isUnknown || err?.code===E.UNCONFIRMED_EFFECT;
                checkpoint.dispatched ||= !proof.isNotSent;
              }
              throw err;
            } finally {
              capEndMono=performance.now();
              if (spec.kind==='write') lease.action=null;
              this._finalizeCombatTrack(combatTrack,undefined);
            }
          },op);
          if (capEndMono<capStartMono) capEndMono=performance.now();
          if (cap==='mc.dig' && res && typeof res==='object') {
            const obtained=Number.isFinite(res.obtained) && res.obtained>0 ? res.obtained : 0;
            const uncollected=Array.isArray(res.uncollected)
              ? res.uncollected.length
              : (Number.isFinite(res.uncollected) && res.uncollected>0 ? res.uncollected : 0);
            if (obtained>0 || uncollected>0) {
              this.metrics.recordLootCollection({ digObtained:obtained, digUncollected:uncollected });
            }
          } else if (cap==='mc.drop' && res && typeof res==='object' && (res.status==='ok' || res.status==='partial')) {
            const droppedCount=Number.isFinite(res.count) && res.count>0 ? res.count : 0;
            if (droppedCount>0) this.metrics.recordDiscard({ count:droppedCount, stacks:1 });
            const droppedIds=Array.isArray(res.entityIds) ? res.entityIds : (res.entityId!=null ? [res.entityId] : []);
            this._rememberDiscardedDrops(droppedIds,res.item,droppedCount || 1);
            if (res.status==='ok' && res.effects===FX.CONFIRMED && typeof args?.toPlayer==='string' && args.toPlayer.trim()) {
              this.ownerChat?.verifyCommitmentsFromDropReceipt?.({
                toPlayer:args.toPlayer,
                item:res.item,
                count:droppedCount,
                status:res.status,
                effects:res.effects,
              });
            }
          } else if (cap==='mc.window' && res && typeof res==='object' && res.status==='ok' && res.effects===FX.CONFIRMED) {
            if ((res.containerKey || res.containerPos) && (res.deltaByItem || res.containerDelta)) {
              this.ownerChat?.verifyCommitmentsFromContainerReceipt?.({
                containerKey:res.containerKey,
                pos:res.containerPos,
                dimension:res.dimension ?? this._safeBodyDimension() ?? 'overworld',
                deltaByItem:res.deltaByItem ?? res.containerDelta,
                confirmedWrite:true,
              });
            }
          } else if (cap==='mc.attack' && combatTrack) {
            this._finalizeCombatTrack(combatTrack,res,{ checkHand:false });
          }
          capOutcome=classifyCapabilityOutcome(res);
          if (plan && spec.kind==='write') {
            recordPlanWrite(job.stepCheckpoint,res,bodyCalled,null,op.mutationRecord);
          }
          if (res && typeof res==='object') {
            capDispatch=res.dispatch ?? null;
            capEffects=res.effects ?? null;
            capReason=typeof res.reason==='string' ? res.reason : null;
            capMissing=Array.isArray(res.missingEvidence) ? res.missingEvidence : null;
            capFenced=res.fenced===true || Boolean(res.fencedCells?.length);
            capCursorUnknown=res.cursorUnknown===true;
            capGoalMet=typeof res.goalMet==='boolean' ? res.goalMet : null;
            capConfirmed=res.confirmed ?? null;
            capDiagnosis=res.diagnosis ?? null;
            capTiming=res.timing ?? null;
          }
          if (capOutcome?.blocked || capOutcome?.unconfirmed || capOutcome?.knownRejected) {
            this._lastIssueReason=capReason ?? (capOutcome.unconfirmed ? 'unconfirmed' : capOutcome.knownRejected ? 'rejected' : 'blocked');
            this._lastIssueAt=Date.now();
          } else if (spec.kind==='write' && res?.effects===FX.CONFIRMED && !capOutcome) {
            this._lastIssueReason=null;
          }
          if (this.epoch===lease.epoch && !lease.signal.aborted) {
            if (cap==='mc.attack' && res?.killed===true && res.status==='ok' && res.effects===FX.CONFIRMED && !capOutcome) {
              this.ownerChat.handlePostCombat({ target:res.target,killed:true,killCredit:res.killCredit,
                episode:args.targetId ?? `${id}:${jobCapCounts.get(cap)}` });
            }
          }
          if (spec.kind==='write' && res && typeof res==='object' &&
              this.epoch===lease.epoch && !this.stopLatch.halted && !lease.signal.aborted &&
              !capOutcome?.unconfirmed && res.status!=='blocked' && res.status!=='unconfirmed' &&
              res.confirmed!==false && res.reached!==false) {
            const hasConfirmedWork=res.effects===FX.CONFIRMED || (res.confirmed ?? 0)>0 || (res.confirmedBlocks ?? 0)>0 ||
              (res.placed ?? 0)>0 || (res.broken ?? 0)>0 || (res.obtained ?? 0)>0 || res.reached===true;
            if (hasConfirmedWork) {
              const candidatePos=res.workAnchor?.pos ?? res.workAnchor ?? this._safeBodyPos() ?? res.anchorPos ?? res.pos;
              if (isValidPoint(candidatePos)) {
                this._setWorkAnchor(candidatePos,{ epoch:lease.epoch, stopGeneration:this.stopLatch.stopGeneration });
              }
            }
          }
          return res;
        } catch (err: any) {
          capEndMono=Math.max(capEndMono,performance.now());
          this._finalizeCombatTrack(combatTrack,err,{ checkHand:false });
          capErr=normalizeError(err).code;
          capDispatch=err?.details?.dispatch ?? null;
          capEffects=err?.details?.effects ?? null;
          capReason=typeof err?.details?.reason==='string' ? err.details.reason :
            (cap==='mc.move' && capErr===E.TIMEOUT ? 'move_timeout' : null);
          capFenced=err?.details?.fenced===true || Boolean(err?.details?.fencedCells?.length);
          capCursorUnknown=err?.details?.cursorUnknown===true;
          capConfirmed=err?.details?.confirmed ?? null;
          capDiagnosis=err?.details?.diagnosis ?? null;
          capTiming=err?.details?.timing ?? null;
          if (plan && spec.kind==='write') {
            recordPlanWrite(job.stepCheckpoint,err?.details,bodyCalled,capErr,op.mutationRecord);
          }
          this._lastIssueReason=capReason ?? capErr;
          this._lastIssueAt=Date.now();
          throw err;
        } finally {
          signal?.removeEventListener('abort',onRunnerAbort);
          if (!jobTopIssue) {
            jobTopIssue=capErr ?? capReason ?? (capOutcome?.unconfirmed ? 'unconfirmed' : capOutcome?.knownRejected ? 'rejected' : capOutcome?.blocked ? 'blocked' : null);
          }
          const capDurationMs=Math.max(0,capEndMono-capStartMono);
          const capSub=extractCapSubAction(cap,args);
          this.metrics.recordCapability({
            id:cap, sub:capSub, kind:spec.kind,
            durationMs:capDurationMs, startedAt:capStartMono, endedAt:capEndMono,
            errorCode:capErr, outcome:capOutcome,
            phases:navigationPhases(capTiming),
            confirmMs:(cap==='mc.use' || cap==='mc.dig') && !capErr && capReason!=='paused_by_reflex' ? capDurationMs : null,
            dispatch:capDispatch, effects:capEffects, reason:capReason, missingEvidence:capMissing,
            fenced:capFenced, cursorUnknown:capCursorUnknown, goalMet:capGoalMet,
            confirmed:capConfirmed, diagnosis:capDiagnosis, jobId:id,
            foregroundMode:bodyCalled && spec.kind==='write' ? (isPlaybook || job.stepPlaybook ? 'playbook' : 'code') : null,
          });
          const capUnknown=capEffects===FX.UNKNOWN || Boolean(capOutcome?.unconfirmed);
          const capOk=!capErr && !capUnknown && !capOutcome?.blocked && !capOutcome?.knownRejected;
          this.trace.record({
            cat:capFenced || capUnknown ? 'txn' : cap==='mc.move' ? 'nav' : 'rpc',
            event:cap,
            level:(capErr || capUnknown || capFenced) ? 'error' : !capOk ? 'warn' : 'info',
            job_id:id,
            plan_id:plan?.id ?? null,
            request_id:job.requestId ?? null,
            step_id:plan?.current ?? null,
            ms:capDurationMs,
            ok:capOk,
            reason:capFenced ? 'write_fence' : (capReason ?? capErr),
            urgent:capFenced || capUnknown,
            detail:{
              ...(capSub ? { sub:capSub } : {}),
              ...(capEffects ? { effects:capEffects } : {}),
              ...(capDispatch ? { dispatch:capDispatch } : {}),
              ...(capFenced ? { fenced:true } : {}),
              ...(capDiagnosis ? { diagnosis:capDiagnosis } : {}),
            },
          });
        }
      })();
    };
    const dispatch=async (cap: string, args: any, ctx?: any)=>{
      getTactical();
      try { return await dispatchCapability(cap,args,ctx); }
      finally {
        if (this.epoch===lease.epoch && !lease.signal.aborted) {
          const prevTactical=tactical, nextTactical=this._tacticalFrame();
          tactical=nextTactical;
          if (nextTactical && (prevTactical?.rev!==nextTactical.rev || prevTactical?.epoch!==nextTactical.epoch ||
              prevTactical?.dimension!==nextTactical.dimension)) {
            try { this.ownerChat?.handleTacticalTransition?.(prevTactical,nextTactical); }
            catch (err) { console.warn('Owner chat tactical transition failed:',err); }
          }
        }
      }
    };
    const runtimeSnapshot=!isPlaybook && !plan ? this._compactRuntimeSnapshot() : null;
    try {
      job.handle=plan
        ? {
            done:Promise.resolve().then(()=>this._runPlan(job,dispatch,getTactical,checkScope)),
            stop:()=>job.stepHandle?.stop(),
          }
        : isPlaybook
        ? this.missionSupervisor.start(invocation,{
            dispatch,getTactical,checkAdmission:checkScope,
            waitForResume:()=>lease.pausePromise,
            onRunnerPhases:(phases: any)=>this.metrics.recordRunnerPhases(phases),
            onVerified:()=>{ objectiveVerified=true; },
          })
        : this.runner.start(invocation.code,dispatch,{
            getTactical,
            includePlaybooks:/\blib\b/.test(invocation.code),
            ...(this.playbookOverrideDir!==undefined ? { overrideDir:this.playbookOverrideDir } : {}),
            ...(runtimeSnapshot ? { runtimeCtx:{ snapshot:runtimeSnapshot } } : {}),
          });
    } catch(err) { this.arbiter.release(lease); throw err; }
    if (pendingHandover!==null) this.recordPhase('handover_gap_ms',acquiredAt-pendingHandover);
    return job.handle.done.catch((err: any)=>({
      state:J.ERROR,
      error:normalizeError(err),
      effects:FX.UNKNOWN,
      ...(err?.phases ? { phases:err.phases } : {}),
      ...(err?.prewarm_outcome ? { prewarm_outcome:err.prewarm_outcome } : {}),
    })).then(async (result: any)=>{
      const compactEligible=result?.compactEligible, diagnosticRows=result?.stderrRows;
      const phases=result.phases??{};
      if (!plan && !isPlaybook) this.metrics.recordRunnerPhases(phases);
      let yielded=Boolean(job.yieldRequested && !job.stopping);
      const isCleanObjectiveBlocked=Boolean(
        result.state===J.ERROR &&
        result.effects!==FX.UNKNOWN &&
        !lease.write &&
        !job.stopping &&
        !yielded &&
        (result.error?.code===E.OBJECTIVE_BLOCKED || result.returned?.status==='escalate')
      );
      let needRevoke=(result.state!==J.OK && !yielded && !isCleanObjectiveBlocked) || job.stopping || Boolean(lease.write);
      if (!needRevoke && this.arbiter.lease===lease) {
        try {
          let rel=this.body.releaseControlKeys?.();
          if (rel && typeof rel.then==='function') rel=await rel;
          if (rel===false) needRevoke=true;
        } catch {
          needRevoke=true;
        }
      }
      if (needRevoke) {
        const revokeReason=job.stopping ? (job.revokeReason ?? REVOKE_REASONS.STOPPED) : (yielded ? REVOKE_REASONS.STOPPED : (this.epoch!==lease.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.PHYSICAL_FAILURE));
        const preserveOverlay=Boolean(job.preserveOverlay || (!job.stopping && this.arbiter.pausedLease===lease && this.arbiter.lease && this.arbiter.lease!==lease));
        try { await this.arbiter.revoke(lease,{ preserveOverlay, reason:revokeReason }); }
        catch(err) { result={ ...result,state:J.ERROR,error:normalizeError(err),effects:FX.UNKNOWN }; }
      } else {
        this.arbiter.release(lease);
      }
      yielded ||= Boolean(plan && job.yieldRequested && !job.stopping);
      if ((job.stopping || yielded) && !this.arbiter.dirty)
        result={ ...result,state:J.STOPPED,...(yielded && { reason:'owner_query_yield' }) };
      if (lease.mutationRecord && (lease.mutationRecord.hasPendingMutation() || this.arbiter.hasActiveWriteFence(lease.mutationRecord)))
        result={ ...result,effects:FX.UNKNOWN };
      const detail=lease.lastWriteError?.details;
      const isCleanYieldDetail=Boolean(yielded && detail?.reason==='yielded_to_owner' && detail?.dispatch==='notSent');
      const detailMatters=Boolean(detail && !isCleanYieldDetail && (job.stopping || detail.effects===FX.UNKNOWN));
      const runnerProgress=result?.progress ?? null;
      const includeProgress=Boolean(detailMatters ||
        result.state!==J.OK || result.effects!==FX.CONFIRMED || job.stopping || yielded);
      const bodyProgress=includeProgress ? buildCompactBodyProgress(
        detailMatters ? detail : null,
        runnerProgress
      ) : null;
      if (detailMatters)
        result={ ...result,effects:this.arbiter.dirty ? FX.UNKNOWN : mergeEffects(result.effects,detail.effects),...(bodyProgress && { body_progress:bodyProgress }) };
      else if (bodyProgress)
        result={ ...result,body_progress:bodyProgress };
      if (bodyProgress || runnerProgress) {
        this.metrics.recordProgressReport(summarizeProgressMetrics(bodyProgress,runnerProgress));
      }
      this.active=null;
      if (yielded && !job.stepSilent && invocation.params?.silent!==true && !this.stopLatch.halted && this.state===C.READY &&
          !this.active && !this.arbiter.lease && !this.arbiter.revoking && !this.arbiter.dirty) {
        this.ownerChat?.triggerMicroExpression?.('turn',{ ownerName:job.yieldOwnerName ?? null });
      }
      const markHandover=()=>{
        if ((result.state!==J.OK && !isCleanObjectiveBlocked) || job.stopping || this.epoch!==lease.epoch || this.state!==C.READY ||
            this.stopLatch.halted || this.active || this._reflexTransition ||
            this.arbiter.lease || this.arbiter.revoking || this.arbiter.dirty) return;
        this.handoverSince=performance.now();
        this.recordBodyState('handover');
      };
      // Receipt timing stays unchanged if a concurrent revoke is still releasing controls.
      if (lease.cleanup && this.arbiter.lease===lease) lease.cleanup.then(markHandover,()=>{});
      else markHandover();
      if (plan) {
        plan.effects=mergeEffects(plan.effects,result.effects);
        plan.state=job.planCancelled ? P.CANCELLED : result.effects===FX.UNKNOWN ? P.NEEDS_ATTENTION :
          yielded ? P.OWNER_HOLD : job.planBlocker || result.state!==J.OK ? P.NEEDS_ATTENTION : P.COMPLETED;
        plan.blocker=plan.state===P.OWNER_HOLD || plan.state===P.NEEDS_ATTENTION ? {
          step_id:plan.current,
          plan_rev:plan.rev,
          ...(yielded && { query_seq:job.yieldQuerySeq }),
          reason:result.effects===FX.UNKNOWN ? 'unknown_effects' :
            yielded ? 'owner_query_yield' : job.planBlocker?.reason ?? result.error?.code ?? job.revokeReason ?? 'pipeline_interrupted',
          ...(job.planBlocker?.stall && { stall:job.planBlocker.stall }),
          requires_revision:result.effects===FX.UNKNOWN || job.planBlocker?.requires_revision===true,
        } : null;
        if (plan.state===P.NEEDS_ATTENTION && result.state===J.OK) {
          const isUnknownPlanBlocker=result.effects===FX.UNKNOWN || plan.blocker?.reason==='unknown_effects';
          const blockerCode=isUnknownPlanBlocker ? E.UNCONFIRMED_EFFECT : E.OBJECTIVE_BLOCKED;
          result={ ...result,state:J.ERROR,
            error:normalizeError(new ContractError(
              blockerCode,
              isUnknownPlanBlocker
                ? 'Pipeline did not verify the current objective.'
                : `Pipeline objective blocked: ${plan.blocker?.reason ?? 'objective_unverified'}.`,
              { details:plan.blocker }
            )) };
        }
      } else if (objectiveVerified && result.state===J.OK && result.effects!==FX.UNKNOWN) {
        this.ownerChat.handleMilestone({ playbook:invocation.playbook, episode:id, phase:'verified', silent:invocation.params?.silent===true });
      }
      const isCleanDeclarativeEscalation=Boolean(isCleanObjectiveBlocked && result.returned?.status==='escalate');
      const countError=result.state===J.ERROR && !job.callErrored && !isCleanDeclarativeEscalation;
      if (countError) job.erroredCounted=true;
      let topCap=null, topCapCalls=0;
      for (const [k,v] of jobCapCounts) { if (v>topCapCalls) { topCap=k; topCapCalls=v; } }
      const retJson=JSON.stringify(result.returned??null);
      this.metrics.recordJob({
        jobId:id, effects:result.effects ?? null, topCap, issue:result.error?.code ?? jobTopIssue ?? null,
        prewarmOutcome:phases.prewarm_outcome ?? result.prewarm_outcome,
        phases:{fork_to_ready_ms:phases.fork_to_ready_ms,first_rpc_ms:phases.first_rpc_ms},
        sourceMode:invocation.mode, scriptSourceChars,
        stderrGeneratedChars:(result.stderr??'').length,
        returnedCharsSent:retJson.length, returnedBytesSent:Buffer.byteLength(retJson,'utf8'),
        synced:job.synced, elapsedMs:result.elapsed_ms ?? (Date.now()-job.startedAt),
        apiCalls:result.api_calls ?? 0, truncated:result.truncated, state:result.state,
        hadInput:!firstInput,
        countError,
      });
      if (isPlaybook) {
        this.metrics.recordMission({
          escalated:result.returned?.status==='escalate',
          segments:Number.isFinite(result.returned?.attempts) ? result.returned.attempts : 1,
          completed:result.state===J.OK && result.returned?.status!=='escalate',
        });
      }
      if (!plan) this.metrics.recordForegroundStep(invocation.mode,result.state!==J.OK || isPlaybook && !objectiveVerified);
      for (const ms of phases.action_gaps_ms??[]) this.recordPhase('action_gap_ms',ms);
      return this._publishJobReceipt(job,result,compactEligible,diagnosticRows);
    });
  },
  cancel(this: DaemonHost, job: any, { preserveOverlay = false, reason = REVOKE_REASONS.STOPPED }: { preserveOverlay?: boolean; reason?: string } = {}) {
    if (!job.stopping && !job.receipt) {
      job.stopping=true;
      job.preserveOverlay=Boolean(preserveOverlay);
      job.revokeReason=reason;
      // Revoke synchronously, then kill the worker without awaiting a hung physical callback.
      if (job.reservation) {
        const code=reason===REVOKE_REASONS.STALE ? E.EPOCH_STALE : E.INTERRUPTED;
        job.reservation.controller.abort(new ContractError(code,'Body reservation canceled before dispatch.'));
        if (!preserveOverlay && this.arbiter.lease) this.arbiter.revoke(this.arbiter.lease,{ reason }).catch(()=>{});
      } else {
        if (job.lease) this.arbiter.revoke(job.lease,{ preserveOverlay:job.preserveOverlay, reason }).catch(()=>{});
        else if (!preserveOverlay && this.arbiter.lease) this.arbiter.revoke(this.arbiter.lease,{ reason }).catch(()=>{});
        Promise.resolve(job.handle?.stop?.()).catch(()=>{});
      }
    } else if (!preserveOverlay && this.arbiter.lease && this.arbiter.lease!==job.lease) {
      this.arbiter.revoke(this.arbiter.lease,{ reason }).catch(()=>{});
    }
    return job.done;
  },
  _requestOwnerSoftYield(this: DaemonHost, job: any, event: any, msg: { name?: string | null } = {}) {
    if (!job || job.stopping || job.receipt || job.yieldRequested) return;
    job.yieldRequested=true;
    job.yieldQuerySeq=event?.seq ?? null;
    job.yieldOwnerName=msg?.name ?? null;
    if (job.reservation) {
      job.reservation.controller.abort(new ContractError(E.INTERRUPTED,'Body reservation yielded to owner order.'));
      return;
    }
    // Soft-yield NEVER engages persistent StopLatch.
    if (job.lease) {
      this.arbiter.requestSoftYield(job.lease,{ reason:'owner_query_yield', querySeq:job.yieldQuerySeq });
    }
    const handle=job.plan ? job.stepHandle : job.handle;
    if (typeof handle?.softYield==='function') {
      Promise.resolve(handle.softYield({ reason:'owner_query_yield', querySeq:job.yieldQuerySeq })).catch(()=>{});
      return;
    }
    const pendingWrite=job.lease?.write;
    if (!pendingWrite) {
      Promise.resolve(handle?.stop?.()).catch(()=>{});
      return;
    }
    const stopAfterWrite=()=>{
      if (!job.receipt && !job.stopping) {
        Promise.resolve(handle?.stop?.()).catch(()=>{});
      }
    };
    pendingWrite.then(stopAfterWrite,stopAfterWrite);
  }
};
