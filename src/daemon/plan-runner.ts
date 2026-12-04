import { randomUUID } from 'node:crypto';
import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  PLAN_STATES as P,
  ContractError,
  checkPipelineTail,
  classifyReceipt,
  isValidPoint,
  mapPipelineRefs,
  mergeEffects,
  normalizeError,
  normalizePipelineExpect,
  normalizeRunScriptInvocation,
} from '../contracts/index.js';
import { buildStallFingerprint } from './mission-supervisor.js';
import { bad, recordPlanWrite } from './receipt-projector.js';
import type { DaemonHost } from './daemon-host.js';

export const planRunnerMethods = {
  _getPlan(this: DaemonHost, id: string) {
    const plan=this.plans.get(id);
    if (!plan) bad('Unknown plan_id.');
    return plan;
  },

  _planStatus(this: DaemonHost, plan: any) {
    const { budget }=plan;
    return structuredClone({
      plan_id:plan.id, plan_rev:plan.rev, job_id:plan.jobId, state:plan.state, effects:plan.effects,
      current_step:plan.current,
      confirmed_outputs:Object.fromEntries([...plan.outputs].map(([id,{ fact,...output }])=>
        [id,{ ...output,...(fact && { [fact.key]:fact.value }) }])),
       remaining_tail:plan.steps.slice(plan.next).map(({ refs, mode, checkpoint, ...step }: any)=>step), blocker:plan.blocker,
      remaining_budget:{
        wall_ms:plan.deadlineMono==null ? budget.wallMs : Math.max(0,Math.floor(plan.deadlineMono-performance.now())),
        writes:budget.writeCalls-budget.usedWriteCalls, reads:budget.readCalls-budget.usedReadCalls,
      },
    });
  },

  _planForCommand(this: DaemonHost, { plan_id, expected_rev }: { plan_id: string; expected_rev: number }) {
    const plan=this._getPlan(plan_id);
    if (plan.rev!==expected_rev)
      throw new ContractError(E.REQUEST_CONFLICT,'Pipeline revision changed.',{ details:{ plan_rev:plan.rev } });
    if (plan.state===P.COMPLETED || plan.state===P.CANCELLED || plan.finishing || (this.active?.plan===plan && this.active.stopping))
      bad('Pipeline is closed.');
    return plan;
  },

  _revisePlan(this: DaemonHost, command: any) {
    const plan=this._planForCommand(command);
    const cutIndex=plan.activeIndex!==null && plan.activeIndex!==undefined ? plan.activeIndex+1 : plan.next;
    const prefix=plan.steps.slice(0,cutIndex);
    checkPipelineTail(prefix,command.tail);
    if (plan.blocker?.requires_revision && !command.tail.length) bad('Provide a recovery step or cancel the pipeline.');
    plan.steps=[...prefix,...command.tail];
    plan.rev++;
    if (plan.activeIndex==null) plan.retry=null;
    return { plan_id:plan.id,plan_rev:plan.rev,job_id:plan.jobId,state:plan.state };
  },

  _appendPlan(this: DaemonHost, command: any) {
    const plan=this._planForCommand(command);
    checkPipelineTail(plan.steps,command.steps);
    plan.steps=[...plan.steps,...command.steps];
    plan.rev++;
    return { plan_id:plan.id,plan_rev:plan.rev,job_id:plan.jobId,state:plan.state,total_steps:plan.steps.length };
  },

  _resumePlan(this: DaemonHost, command: any) {
    const plan=this._planForCommand(command);
    if (plan.state!==P.NEEDS_ATTENTION && plan.state!==P.OWNER_HOLD) bad('Pipeline is not paused.');
    if (plan.epoch!==this.epoch || plan.dimension!==this._safeBodyDimension())
      throw new ContractError(E.EPOCH_STALE,'Pipeline belongs to a previous connection epoch or dimension.');
    if (plan.blocker?.requires_revision && plan.blocker.plan_rev===plan.rev)
      bad('Revise the tail with a recovery step before resuming.');
    this._planTime(plan);
    return plan;
  },

  _createPlanRecord(this: DaemonHost, invocation: any, { queued = false }: { queued?: boolean } = {}) {
    let retired: any;
    if (this.plans.size>=LIMITS.SCRIPT_PIPELINE_MAX_PLANS) {
      retired=[...this.plans.values()].find(p=>p.state===P.COMPLETED || p.state===P.CANCELLED);
      if (!retired) throw new ContractError(E.LIMIT_EXCEEDED,'Too many retained pipelines; cancel a paused plan first.');
    }
    const wallMs=LIMITS.RUN_SCRIPT_WALL_MS, { steps,silent }=invocation.command;
    const plan={
      id:randomUUID(),rev:1,state:queued ? P.QUEUED : P.READY,effects:FX.CONFIRMED,epoch:this.epoch,dimension:this._safeBodyDimension(),
      steps:[...steps],silent,next:0,retry:null,activeIndex:null,finishing:false,current:null,blocker:null,outputs:new Map(),
      deadlineMono:queued ? null : performance.now()+wallMs,
      budget:{ wallMs,writeCalls:LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,readCalls:LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
        usedWriteCalls:0,usedReadCalls:0 },
    };
    return { plan, retired };
  },

  _startPlan(this: DaemonHost, invocation: any, admission: any) {
    if (invocation.command.op==='resume')
      return this.startJob(invocation,{ ...admission, plan:this._resumePlan(invocation.command) });
    const { plan, retired }=this._createPlanRecord(invocation,{ queued:false });
    const job=this.startJob(invocation,{ ...admission,plan });
    if (retired) this.plans.delete(retired.id);
    this.plans.set(plan.id,plan);
    return job;
  },

  _planTime(this: DaemonHost, plan: any): number {
    if (plan.deadlineMono==null) return plan.budget.wallMs;
    const left=plan.deadlineMono-performance.now();
    if (left<=0) throw new ContractError(E.TIMEOUT,'Pipeline wall-clock budget exhausted.',{ details:{ wholeCallNotSent:true } });
    return left;
  },

  _chargePlan(this: DaemonHost, plan: any, kind: string): void {
    this._planTime(plan);
    const budget=plan.budget;
    const [used,limit]=kind==='write' ? ['usedWriteCalls','writeCalls'] : ['usedReadCalls','readCalls'];
    if (budget[used]>=budget[limit])
      throw new ContractError(E.LIMIT_EXCEEDED,`Pipeline ${kind} budget exhausted.`,{ details:{ wholeCallNotSent:true } });
    budget[used]++;
  },

  _observePlanFact(this: DaemonHost, plan: any, expect: any) {
    this._chargePlan(plan,'read');
    if (expect.item) {
      const inv=this.body.slotSnapshot();
      return inv.epoch===this.epoch && !inv.stale && this.body.authoritativeCount(expect.item)>=expect.min
        ? { key:'item', value:expect.item, expect } : null;
    }
    const { pos, block, props }=expect;
    const world=props ? null : this.body.worldSnapshot();
    let cell=props ? this.body.observeBlocks({ positions:[pos], includeProps:true }).blocks[0] : world.readCell(pos);
    if (cell?.state!=='known') return null;
    if (block===undefined) {
      // A site anchor can be one cell above its ground witness.
      const fillable=(name: any)=>/^(air|cave_air|void_air|water|flowing_water)$/.test(name);
      let ground=pos;
      if (fillable(cell.block)) {
        ground={ ...pos,y:pos.y-1 };
        this._chargePlan(plan,'read');
        cell=world.readCell(ground);
      }
      return cell?.state==='known' && !fillable(cell.block)
        ? { key:'anchor',value:pos,expect:{ block:cell.block,pos:ground } } : null;
    }
    return cell.block===block && (!props || Object.entries(props).every(([k,v])=>cell.properties?.[k]===v))
      ? { key:'anchor',value:pos,expect } : null;
  },

  _observePlaybookAnchor(this: DaemonHost, plan: any, playbook: string, ret: any) {
    if (playbook==='survey' && ret?.kind==='site' && isValidPoint(ret.site?.anchor)) {
      return this._observePlanFact(plan,{ pos:ret.site.anchor });
    }
    if ((playbook==='survey' || (playbook==='place' && ret?.mode==='fluid')) && isValidPoint(ret?.waterPos)) {
      return this._observePlanFact(plan,normalizePipelineExpect({ block:'water',pos:ret.waterPos,props:{ level:0 } }));
    }
    if (playbook==='survey' && ret?.kind==='blocks') {
      const top=ret.candidates?.[0], pos=top?.pos ?? top?.samplePos, block=top?.block ?? top?.name;
      if (isValidPoint(pos) && block) return this._observePlanFact(plan,normalizePipelineExpect({ block,pos }));
    }
    return null;
  },

  _resolvePlanStep(this: DaemonHost, plan: any, step: any) {
    const resolve=(id: string, key: string)=>{
      const fact=plan.outputs.get(id)?.fact;
      if (fact?.key!==key || !this._observePlanFact(plan,fact.expect))
        throw new ContractError(E.BAD_ARGUMENT,`Pipeline reference "${id}.${key}" is missing or no longer valid.`,
          { details:{ reason:'stale_reference',wholeCallNotSent:true } });
      return fact.value;
    };
    const expect=step.expect && normalizePipelineExpect(mapPipelineRefs(step.expect,resolve));
    if (step.mode==='playbook') {
      return { ...normalizeRunScriptInvocation({ playbook:step.playbook,version:step.version,params:mapPipelineRefs(step.params,resolve) }), expect };
    }
    const inputs=mapPipelineRefs(step.inputs,resolve);
    // The AST-gated body receives only lexical JSON data. No reference is executable or shared.
    const binding=Object.keys(inputs).length ? `const planInputs = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(inputs))}));\n` : '';
    return { mode:'code', code:binding+step.code, expect };
  },

  async _runPlan(this: DaemonHost, job: any, dispatch: any, getTactical: any, checkScope: () => void) {
    const { plan,lease }=job;
    const { budget }=plan;
    const callsBefore=budget.usedReadCalls+budget.usedWriteCalls;
    let effects: ReturnType<typeof mergeEffects>=FX.CONFIRMED, result: Record<string, any>={ state:J.OK, effects }, advancing=false;
    const checkAdmission=()=>{ checkScope(); this._planTime(plan); job.checkPlanFacts?.(); };
    while (!job.stopping && !job.yieldRequested && (plan.retry!==null || plan.next<plan.steps.length)) {
      while (lease.pausePromise && !job.stopping && !job.yieldRequested) await lease.pausePromise;
      if (job.stopping || job.yieldRequested) break;
      let runnableSince=advancing ? performance.now() : null;
      let invocation: any, verified=false, launched=false, fact: any=null, reason: any;
      let step: any=null, index: number | null=null, checkpoint: any=null;
      job.checkPlanFacts=null;
      result={ state:J.OK,effects:FX.CONFIRMED };
      try {
        const handoff=advancing && this.runner.waitForHandoff?.();
        if (handoff) await handoff;
        if (lease.pausePromise && !job.stopping && !job.yieldRequested) {
          await this.arbiter.waitForResume(lease);
          runnableSince=runnableSince===null ? null : performance.now();
        }
        if (job.stopping || job.yieldRequested) break;
        index=plan.retry ?? plan.next;
        if (index!>=plan.steps.length) break;
        step=plan.steps[index!];
        plan.activeIndex=index;
        plan.current=step.id;
        checkpoint=step.checkpoint ??= { spentEdits:{ broken:0,placed:0,opened:0 },
          dispatched:false,unresolvedDispatch:false,reflexPaused:false };
        job.stepCheckpoint=checkpoint;
        checkAdmission();
        invocation=this._resolvePlanStep(plan,step);
        let validatedPauses=lease.pauses;
        if (step.refs.length) job.checkPlanFacts=()=>{
          if (lease.pausePromise || validatedPauses===lease.pauses) return;
          this._resolvePlanStep(plan,step);
          validatedPauses=lease.pauses;
        };
        job.stepPlaybook=invocation.playbook;
        job.stepSilent=plan.silent || step.silent || invocation.params?.silent===true;
        plan.retry=null;
        plan.next=Math.max(plan.next,index!+1);
        launched=true;
        job.stepHandle=invocation.mode==='playbook'
          ? this.missionSupervisor.start(invocation,{ dispatch,checkAdmission,plan,objectiveState:checkpoint,
              waitForResume:()=>lease.pausePromise,getTactical,
              onRunnerPhases:(phases: any)=>this.metrics.recordRunnerPhases(phases),
              onVerified:()=>{ verified=true; } })
          : this.runner.start(invocation.code,dispatch,{
              includePlaybooks:/\blib\b/.test(step.code), overrideDir:this.playbookOverrideDir,
              getTactical,
              wallMs:this._planTime(plan), maxWriteCalls:budget.writeCalls-budget.usedWriteCalls,
              maxReadCalls:budget.readCalls-budget.usedReadCalls,
            });
        // Measure runnable-to-launch, including the bounded worker handoff but not reflex wait.
        if (runnableSince!==null) this.recordPhase('local_step_handoff_ms',performance.now()-runnableSince);
        this.ownerChat.handleMilestone({ playbook:invocation.playbook, episode:`${plan.id}:${step.id}`, phase:'committed', silent:job.stepSilent });
        result=await job.stepHandle.done;
        if (invocation.mode==='code') this.metrics.recordRunnerPhases(result.phases);
        if (!job.stopping && !job.yieldRequested) {
          if (lease.pausePromise) await this.arbiter.waitForResume(lease);
          checkScope(); this._planTime(plan);
        }
        const ret=result.returned;
        const escalated=ret?.status==='escalate' || ret?.escalation!=null || result.escalation!=null;
        const inline=invocation.mode==='code';
        const pausedInline=inline && checkpoint.reflexPaused && !job.yieldRequested;
        const clean=!job.stopping && !checkpoint.unresolvedDispatch && !classifyReceipt(result).isUnknown &&
          !result.unconfirmed && !escalated && !result.error &&
          (pausedInline || result.state===J.OK || job.yieldRequested && inline && Boolean(invocation.expect) && result.state===J.STOPPED);
        if (clean) {
          const eligible=inline || verified;
          if (eligible && invocation.expect) fact=this._observePlanFact(plan,invocation.expect);
          verified=eligible && (!invocation.expect || fact!==null);
          if (verified && invocation.mode==='playbook' && !invocation.expect) fact=this._observePlaybookAnchor(plan,invocation.playbook,ret);
        } else verified=false;
        if (!verified) reason=ret?.escalation?.reason ?? ret?.reason ?? result.error?.details?.reason ?? result.error?.code ??
          (pausedInline ? 'paused_by_reflex' : 'objective_unverified');
      } catch (err: any) {
        result={ state:J.ERROR, effects:result.effects, error:normalizeError(err) };
        verified=false;
        reason=err?.details?.reason ?? result.error.code;
      } finally {
        job.stepHandle=null;
        plan.activeIndex=null;
        if (launched) this.metrics.recordForegroundStep(invocation.mode,!verified);
      }
      if (!step || !checkpoint) break;
      checkpoint.unresolvedDispatch ||= classifyReceipt(result).isUnknown;
      effects=mergeEffects(effects,result.effects,checkpoint.effects,checkpoint.unresolvedDispatch ? FX.UNKNOWN : FX.CONFIRMED);
      if (verified) {
        if (invocation?.mode==='playbook') {
          const fp=buildStallFingerprint({ playbook:invocation.playbook, params:invocation.params });
          this.memoryStore.clearStall({ worldKey:this._activeWorldKey(), targetKey:fp.targetKey });
        }
        const confirmed=invocation.mode==='playbook'
          ? result.returned?.confirmedByItem ?? result.returned?.confirmed ?? result.progress?.confirmed
          : result.progress?.confirmed;
        plan.outputs.set(step.id,{ effects:result.effects, ...(confirmed!==undefined && { confirmed }), fact });
        this.events.append('plan_progress',{ plan_id:plan.id,plan_rev:plan.rev,job_id:job.id,step_id:step.id },
          { noise:true,foldKey:`plan:${plan.id}` });
        this.ownerChat.handleMilestone({ playbook:invocation.playbook, episode:`${plan.id}:${step.id}`, phase:'verified', silent:job.stepSilent,fact });
        if (!job.yieldRequested) { advancing=true; continue; }
      }
      let stall=result.returned?.stall ?? null;
      if (!verified && !job.stopping && !job.yieldRequested && !stall && invocation?.mode==='playbook') {
        const snap=this.state===C.READY ? (()=>{ try { return this.body.snapshot?.(); } catch { return null; } })() : null;
        const fp=buildStallFingerprint({
          playbook:invocation.playbook,
          params:invocation.params,
          snapshot:snap,
          worldRev:this._safeSectionRev(),
        });
        const rec=this.memoryStore.recordStall({
          worldKey:this._activeWorldKey(),
          ...fp,
          reason:reason ?? 'blocked',
          threshold:3,
        });
        if (rec.stalled) {
          stall={
            fingerprint:rec.fingerprint,
            targetKey:rec.targetKey,
            count:rec.count,
            underlyingReason:reason ?? 'blocked',
            deferred:true,
            deferredUntil:rec.deferredUntil,
          };
          reason='stall_deferred';
        }
      }
      const heldObjective=job.yieldRequested && invocation?.mode==='playbook' && checkpoint.inventoryBaseline!=null;
      const requiresRevision=!verified && (checkpoint.dispatched && !heldObjective || checkpoint.unresolvedDispatch ||
        effects===FX.UNKNOWN || reason==='stale_reference' || reason==='stall_deferred');
      if (launched && !verified && !requiresRevision) plan.retry=index;
      job.planBlocker={ reason, requires_revision:requiresRevision, ...(stall ? { stall } : {}) };
      break;
    }
    plan.activeIndex=null;
    plan.finishing=true;
    const allVerified=Boolean(!job.planBlocker && !job.stopping && !job.yieldRequested && !job.planCancelled && result.state===J.OK);
    const finalEffects=allVerified && effects===FX.PARTIAL ? FX.CONFIRMED : effects;
    return {
      ...result, effects:finalEffects, elapsed_ms:Date.now()-job.startedAt, api_calls:budget.usedReadCalls+budget.usedWriteCalls-callsBefore,
      state:job.yieldRequested || job.stopping ? J.STOPPED : result.state,
    };
  },

  _publishPlan(this: DaemonHost, plan: any) {
    const type=({ [P.COMPLETED]:'plan_finished', [P.NEEDS_ATTENTION]:'needs_attention',
      [P.OWNER_HOLD]:'owner_hold', [P.CANCELLED]:'plan_cancelled' } as Record<string, string>)[plan.state];
    this.events.append(type,{
      plan_id:plan.id,plan_rev:plan.rev,job_id:plan.jobId,state:plan.state,
      effects:plan.effects,blocker:plan.blocker,
      ...(plan.finalSeq && { final_event_seq:plan.finalSeq }),
    });
  },

  _cancelPlan(this: DaemonHost, plan: any) {
    if (plan.state===P.COMPLETED || plan.state===P.CANCELLED) return;
    if (plan.state===P.QUEUED) {
      const idx=this.jobQueue.findIndex((e: any)=>e.job.plan===plan);
      if (idx>=0) {
        this._removeQueuedAt(idx,'stopped');
        return;
      }
    }
    plan.steps=plan.steps.slice(0,plan.next);
    plan.retry=null;
    if (this.active?.plan===plan) {
      this.active.planCancelled=true;
    } else {
      plan.state=P.CANCELLED;
      plan.blocker=null;
      this._publishPlan(plan);
    }
  }

};
