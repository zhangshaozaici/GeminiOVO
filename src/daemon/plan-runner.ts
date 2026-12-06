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
import type { ActionArbiter } from './action-arbiter.js';
import { safeBodyDimension, safeSectionRev } from './body-accessors.js';
import type { DaemonExecutionState, DaemonRuntimeView } from './daemon-host.js';
import type { MemoryStore } from './memory-store.js';
import type { MetricsTracker } from './metrics-tracker.js';
import { buildStallFingerprint } from './mission-supervisor.js';
import { bad } from './receipt-projector.js';

export interface PlanRunnerHost extends DaemonRuntimeView {
  getRunner: () => any;
  getPlaybookOverrideDir: () => string | undefined;
  arbiter: ActionArbiter;
  metrics: MetricsTracker;
  ownerChat: any;
  memoryStore: MemoryStore;
  missionSupervisor: any;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
  recordPhase: (phase: string, ms: unknown) => void;
  startJob: (invocationOrCode: any, opts?: Record<string, any>) => any;
  removeQueuedAt: (idx: number, reason?: string) => any;
}

export class PlanRunner {
  private readonly exec: DaemonExecutionState;
  private readonly host: PlanRunnerHost;

  constructor(exec: DaemonExecutionState, host: PlanRunnerHost) {
    this.exec = exec;
    this.host = host;
  }

  getPlan(id: string): any {
    const plan = this.exec.plans.get(id);
    if (!plan) bad('Unknown plan_id.');
    return plan;
  }

  planStatus(plan: any): any {
    const { budget } = plan;
    return structuredClone({
      plan_id: plan.id,
      plan_rev: plan.rev,
      job_id: plan.jobId,
      state: plan.state,
      effects: plan.effects,
      current_step: plan.current,
      confirmed_outputs: Object.fromEntries(
        [...plan.outputs].map(([id, { fact, ...output }]: [string, any]) => [
          id,
          { ...output, ...(fact && { [fact.key]: fact.value }) },
        ]),
      ),
      remaining_tail: plan.steps.slice(plan.next).map(({ refs, mode, checkpoint, ...step }: any) => step),
      blocker: plan.blocker,
      remaining_budget: {
        wall_ms: plan.deadlineMono == null ? budget.wallMs : Math.max(0, Math.floor(plan.deadlineMono - performance.now())),
        writes: budget.writeCalls - budget.usedWriteCalls,
        reads: budget.readCalls - budget.usedReadCalls,
      },
    });
  }

  planForCommand({ plan_id, expected_rev }: { plan_id: string; expected_rev: number }): any {
    const plan = this.getPlan(plan_id);
    if (plan.rev !== expected_rev) {
      throw new ContractError(E.REQUEST_CONFLICT, 'Pipeline revision changed.', { details: { plan_rev: plan.rev } });
    }
    if (
      plan.state === P.COMPLETED ||
      plan.state === P.CANCELLED ||
      plan.finishing ||
      (this.exec.active?.plan === plan && this.exec.active.stopping)
    ) {
      bad('Pipeline is closed.');
    }
    return plan;
  }

  revisePlan(command: any): any {
    const plan = this.planForCommand(command);
    const cutIndex = plan.activeIndex !== null && plan.activeIndex !== undefined ? plan.activeIndex + 1 : plan.next;
    const prefix = plan.steps.slice(0, cutIndex);
    checkPipelineTail(prefix, command.tail);
    if (plan.blocker?.requires_revision && !command.tail.length) {
      bad('Provide a recovery step or cancel the pipeline.');
    }
    plan.steps = [...prefix, ...command.tail];
    plan.rev++;
    if (plan.activeIndex == null) plan.retry = null;
    return { plan_id: plan.id, plan_rev: plan.rev, job_id: plan.jobId, state: plan.state };
  }

  appendPlan(command: any): any {
    const plan = this.planForCommand(command);
    checkPipelineTail(plan.steps, command.steps);
    plan.steps = [...plan.steps, ...command.steps];
    plan.rev++;
    return { plan_id: plan.id, plan_rev: plan.rev, job_id: plan.jobId, state: plan.state, total_steps: plan.steps.length };
  }

  resumePlan(command: any): any {
    const plan = this.planForCommand(command);
    if (plan.state !== P.NEEDS_ATTENTION && plan.state !== P.OWNER_HOLD) bad('Pipeline is not paused.');
    if (plan.epoch !== this.host.getEpoch() || plan.dimension !== safeBodyDimension(this.host.getBody())) {
      throw new ContractError(E.EPOCH_STALE, 'Pipeline belongs to a previous connection epoch or dimension.');
    }
    if (plan.blocker?.requires_revision && plan.blocker.plan_rev === plan.rev) {
      bad('Revise the tail with a recovery step before resuming.');
    }
    this.planTime(plan);
    return plan;
  }

  createPlanRecord(invocation: any, { queued = false }: { queued?: boolean } = {}): { plan: any; retired: any } {
    let retired: any;
    if (this.exec.plans.size >= LIMITS.SCRIPT_PIPELINE_MAX_PLANS) {
      retired = [...this.exec.plans.values()].find((p) => p.state === P.COMPLETED || p.state === P.CANCELLED);
      if (!retired) {
        throw new ContractError(E.LIMIT_EXCEEDED, 'Too many retained pipelines; cancel a paused plan first.');
      }
    }
    const wallMs = LIMITS.RUN_SCRIPT_WALL_MS;
    const { steps, silent } = invocation.command;
    const plan = {
      id: randomUUID(),
      rev: 1,
      state: queued ? P.QUEUED : P.READY,
      effects: FX.CONFIRMED,
      epoch: this.host.getEpoch(),
      dimension: safeBodyDimension(this.host.getBody()),
      steps: [...steps],
      silent,
      next: 0,
      retry: null,
      activeIndex: null,
      finishing: false,
      current: null,
      blocker: null,
      outputs: new Map(),
      deadlineMono: queued ? null : performance.now() + wallMs,
      budget: {
        wallMs,
        writeCalls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,
        readCalls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
        usedWriteCalls: 0,
        usedReadCalls: 0,
      },
    };
    return { plan, retired };
  }

  startPlan(invocation: any, admission: any): any {
    if (invocation.command.op === 'resume') {
      return this.host.startJob(invocation, { ...admission, plan: this.resumePlan(invocation.command) });
    }
    const { plan, retired } = this.createPlanRecord(invocation, { queued: false });
    const job = this.host.startJob(invocation, { ...admission, plan });
    if (retired) this.exec.plans.delete(retired.id);
    this.exec.plans.set(plan.id, plan);
    return job;
  }

  planTime(plan: any): number {
    if (plan.deadlineMono == null) return plan.budget.wallMs;
    const left = plan.deadlineMono - performance.now();
    if (left <= 0) {
      throw new ContractError(E.TIMEOUT, 'Pipeline wall-clock budget exhausted.', { details: { wholeCallNotSent: true } });
    }
    return left;
  }

  chargePlan(plan: any, kind: string): void {
    this.planTime(plan);
    const budget = plan.budget;
    const [used, limit] = kind === 'write' ? ['usedWriteCalls', 'writeCalls'] : ['usedReadCalls', 'readCalls'];
    if (budget[used] >= budget[limit]) {
      throw new ContractError(E.LIMIT_EXCEEDED, `Pipeline ${kind} budget exhausted.`, {
        details: { wholeCallNotSent: true },
      });
    }
    budget[used]++;
  }

  observePlanFact(plan: any, expect: any): any {
    this.chargePlan(plan, 'read');
    const body = this.host.getBody();
    if (expect.item) {
      const inv = body.slotSnapshot();
      return inv.epoch === this.host.getEpoch() && !inv.stale && body.authoritativeCount(expect.item) >= expect.min
        ? { key: 'item', value: expect.item, expect }
        : null;
    }
    const { pos, block, props } = expect;
    const world = props ? null : body.worldSnapshot();
    let cell = props ? body.observeBlocks({ positions: [pos], includeProps: true }).blocks[0] : world.readCell(pos);
    if (cell?.state !== 'known') return null;
    if (block === undefined) {
      // A site anchor can be one cell above its ground witness.
      const fillable = (name: unknown) => typeof name === 'string' && /^(air|cave_air|void_air|water|flowing_water)$/.test(name);
      let ground = pos;
      if (fillable(cell.block)) {
        ground = { ...pos, y: pos.y - 1 };
        this.chargePlan(plan, 'read');
        cell = world.readCell(ground);
      }
      return cell?.state === 'known' && !fillable(cell.block)
        ? { key: 'anchor', value: pos, expect: { block: cell.block, pos: ground } }
        : null;
    }
    return cell.block === block && (!props || Object.entries(props).every(([k, v]) => cell.properties?.[k] === v))
      ? { key: 'anchor', value: pos, expect }
      : null;
  }

  observePlaybookAnchor(plan: any, playbook: string, ret: any): any {
    if (playbook === 'survey' && ret?.kind === 'site' && isValidPoint(ret.site?.anchor)) {
      return this.observePlanFact(plan, { pos: ret.site.anchor });
    }
    if ((playbook === 'survey' || (playbook === 'place' && ret?.mode === 'fluid')) && isValidPoint(ret?.waterPos)) {
      return this.observePlanFact(plan, normalizePipelineExpect({ block: 'water', pos: ret.waterPos, props: { level: 0 } }));
    }
    if (playbook === 'survey' && ret?.kind === 'blocks') {
      const top = ret.candidates?.[0];
      const pos = top?.pos ?? top?.samplePos;
      const block = top?.block ?? top?.name;
      if (isValidPoint(pos) && block) return this.observePlanFact(plan, normalizePipelineExpect({ block, pos }));
    }
    return null;
  }

  resolvePlanStep(plan: any, step: any): any {
    const resolve = (id: string, key: string) => {
      const fact = plan.outputs.get(id)?.fact;
      if (fact?.key !== key || !this.observePlanFact(plan, fact.expect)) {
        throw new ContractError(E.BAD_ARGUMENT, `Pipeline reference "${id}.${key}" is missing or no longer valid.`, {
          details: { reason: 'stale_reference', wholeCallNotSent: true },
        });
      }
      return fact.value;
    };
    const expect = step.expect && normalizePipelineExpect(mapPipelineRefs(step.expect, resolve));
    if (step.mode === 'playbook') {
      return {
        ...normalizeRunScriptInvocation({
          playbook: step.playbook,
          version: step.version,
          params: mapPipelineRefs(step.params, resolve),
        }),
        expect,
      };
    }
    const inputs = mapPipelineRefs(step.inputs, resolve);
    // The AST-gated body receives only lexical JSON data. No reference is executable or shared.
    const binding = Object.keys(inputs).length
      ? `const planInputs = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(inputs))}));\n`
      : '';
    return { mode: 'code', code: binding + step.code, expect };
  }

  async runPlan(job: any, dispatch: any, getTactical: any, checkScope: () => void): Promise<any> {
    const { plan, lease } = job;
    const { budget } = plan;
    const callsBefore = budget.usedReadCalls + budget.usedWriteCalls;
    let effects: ReturnType<typeof mergeEffects> = FX.CONFIRMED;
    let result: Record<string, any> = { state: J.OK, effects };
    let advancing = false;
    const checkAdmission = () => {
      checkScope();
      this.planTime(plan);
      job.checkPlanFacts?.();
    };
    while (!job.stopping && !job.yieldRequested && (plan.retry !== null || plan.next < plan.steps.length)) {
      while (lease.pausePromise && !job.stopping && !job.yieldRequested) await lease.pausePromise;
      if (job.stopping || job.yieldRequested) break;
      let runnableSince = advancing ? performance.now() : null;
      let invocation: any;
      let verified = false;
      let launched = false;
      let fact: any = null;
      let reason: any;
      let step: any = null;
      let index: number | null = null;
      let checkpoint: any = null;
      job.checkPlanFacts = null;
      result = { state: J.OK, effects: FX.CONFIRMED };
      try {
        const handoff = advancing && this.host.getRunner().waitForHandoff?.();
        if (handoff) await handoff;
        if (lease.pausePromise && !job.stopping && !job.yieldRequested) {
          await this.host.arbiter.waitForResume(lease);
          runnableSince = runnableSince === null ? null : performance.now();
        }
        if (job.stopping || job.yieldRequested) break;
        index = plan.retry ?? plan.next;
        if (index! >= plan.steps.length) break;
        step = plan.steps[index!];
        plan.activeIndex = index;
        plan.current = step.id;
        checkpoint = step.checkpoint ??= {
          spentEdits: { broken: 0, placed: 0, opened: 0 },
          dispatched: false,
          unresolvedDispatch: false,
          reflexPaused: false,
        };
        job.stepCheckpoint = checkpoint;
        checkAdmission();
        invocation = this.resolvePlanStep(plan, step);
        let validatedPauses = lease.pauses;
        if (step.refs.length) {
          job.checkPlanFacts = () => {
            if (lease.pausePromise || validatedPauses === lease.pauses) return;
            this.resolvePlanStep(plan, step);
            validatedPauses = lease.pauses;
          };
        }
        job.stepPlaybook = invocation.playbook;
        job.stepSilent = plan.silent || step.silent || invocation.params?.silent === true;
        plan.retry = null;
        plan.next = Math.max(plan.next, index! + 1);
        launched = true;
        job.stepHandle =
          invocation.mode === 'playbook'
            ? this.host.missionSupervisor.start(invocation, {
                dispatch,
                checkAdmission,
                plan,
                objectiveState: checkpoint,
                waitForResume: () => lease.pausePromise,
                getTactical,
                onRunnerPhases: (phases: any) => this.host.metrics.recordRunnerPhases(phases),
                onVerified: () => {
                  verified = true;
                },
              })
            : this.host.getRunner().start(invocation.code, dispatch, {
                includePlaybooks: /\blib\b/.test(step.code),
                overrideDir: this.host.getPlaybookOverrideDir(),
                getTactical,
                wallMs: this.planTime(plan),
                maxWriteCalls: budget.writeCalls - budget.usedWriteCalls,
                maxReadCalls: budget.readCalls - budget.usedReadCalls,
              });
        // Measure runnable-to-launch, including the bounded worker handoff but not reflex wait.
        if (runnableSince !== null) this.host.recordPhase('local_step_handoff_ms', performance.now() - runnableSince);
        this.host.ownerChat.handleMilestone({
          playbook: invocation.playbook,
          episode: `${plan.id}:${step.id}`,
          phase: 'committed',
          silent: job.stepSilent,
        });
        result = await job.stepHandle.done;
        if (invocation.mode === 'code') this.host.metrics.recordRunnerPhases(result.phases);
        if (!job.stopping && !job.yieldRequested) {
          if (lease.pausePromise) await this.host.arbiter.waitForResume(lease);
          checkScope();
          this.planTime(plan);
        }
        const ret = result.returned;
        const escalated = ret?.status === 'escalate' || ret?.escalation != null || result.escalation != null;
        const inline = invocation.mode === 'code';
        const pausedInline = inline && checkpoint.reflexPaused && !job.yieldRequested;
        const clean =
          !job.stopping &&
          !checkpoint.unresolvedDispatch &&
          !classifyReceipt(result).isUnknown &&
          !result.unconfirmed &&
          !escalated &&
          !result.error &&
          (pausedInline ||
            result.state === J.OK ||
            (job.yieldRequested && inline && Boolean(invocation.expect) && result.state === J.STOPPED));
        if (clean) {
          const eligible = inline || verified;
          if (eligible && invocation.expect) fact = this.observePlanFact(plan, invocation.expect);
          verified = eligible && (!invocation.expect || fact !== null);
          if (verified && invocation.mode === 'playbook' && !invocation.expect) {
            fact = this.observePlaybookAnchor(plan, invocation.playbook, ret);
          }
        } else {
          verified = false;
        }
        if (!verified) {
          reason =
            ret?.escalation?.reason ??
            ret?.reason ??
            result.error?.details?.reason ??
            result.error?.code ??
            (pausedInline ? 'paused_by_reflex' : 'objective_unverified');
        }
      } catch (err: any) {
        result = { state: J.ERROR, effects: result.effects, error: normalizeError(err) };
        verified = false;
        reason = err?.details?.reason ?? result.error.code;
      } finally {
        job.stepHandle = null;
        plan.activeIndex = null;
        if (launched) this.host.metrics.recordForegroundStep(invocation.mode, !verified);
      }
      if (!step || !checkpoint) break;
      checkpoint.unresolvedDispatch ||= classifyReceipt(result).isUnknown;
      effects = mergeEffects(effects, result.effects, checkpoint.effects, checkpoint.unresolvedDispatch ? FX.UNKNOWN : FX.CONFIRMED);
      if (verified) {
        if (invocation?.mode === 'playbook') {
          const fp = buildStallFingerprint({ playbook: invocation.playbook, params: invocation.params });
          this.host.memoryStore.clearStall({ worldKey: this.host.activeWorldKey(), targetKey: fp.targetKey });
        }
        const confirmed =
          invocation.mode === 'playbook'
            ? result.returned?.confirmedByItem ?? result.returned?.confirmed ?? result.progress?.confirmed
            : result.progress?.confirmed;
        plan.outputs.set(step.id, { effects: result.effects, ...(confirmed !== undefined && { confirmed }), fact });
        this.host.events.append(
          'plan_progress',
          { plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: step.id },
          { noise: true, foldKey: `plan:${plan.id}` },
        );
        this.host.ownerChat.handleMilestone({
          playbook: invocation.playbook,
          episode: `${plan.id}:${step.id}`,
          phase: 'verified',
          silent: job.stepSilent,
          fact,
        });
        if (!job.yieldRequested) {
          advancing = true;
          continue;
        }
      }
      let stall = result.returned?.stall ?? null;
      if (!verified && !job.stopping && !job.yieldRequested && !stall && invocation?.mode === 'playbook') {
        const body = this.host.getBody();
        const snap = this.host.getState() === C.READY ? (() => { try { return body?.snapshot?.(); } catch { return null; } })() : null;
        const fp = buildStallFingerprint({
          playbook: invocation.playbook,
          params: invocation.params,
          snapshot: snap,
          worldRev: safeSectionRev(body),
        });
        const rec = this.host.memoryStore.recordStall({
          worldKey: this.host.activeWorldKey(),
          ...fp,
          reason: reason ?? 'blocked',
          threshold: 3,
        });
        if (rec.stalled) {
          stall = {
            fingerprint: rec.fingerprint,
            targetKey: rec.targetKey,
            count: rec.count,
            underlyingReason: reason ?? 'blocked',
            deferred: true,
            deferredUntil: rec.deferredUntil,
          };
          reason = 'stall_deferred';
        }
      }
      const heldObjective = job.yieldRequested && invocation?.mode === 'playbook' && checkpoint.inventoryBaseline != null;
      const requiresRevision =
        !verified &&
        ((checkpoint.dispatched && !heldObjective) ||
          checkpoint.unresolvedDispatch ||
          effects === FX.UNKNOWN ||
          reason === 'stale_reference' ||
          reason === 'stall_deferred');
      if (launched && !verified && !requiresRevision) plan.retry = index;
      job.planBlocker = { reason, requires_revision: requiresRevision, ...(stall ? { stall } : {}) };
      break;
    }
    plan.activeIndex = null;
    plan.finishing = true;
    const allVerified = Boolean(!job.planBlocker && !job.stopping && !job.yieldRequested && !job.planCancelled && result.state === J.OK);
    const finalEffects = allVerified && effects === FX.PARTIAL ? FX.CONFIRMED : effects;
    return {
      ...result,
      effects: finalEffects,
      elapsed_ms: Date.now() - job.startedAt,
      api_calls: budget.usedReadCalls + budget.usedWriteCalls - callsBefore,
      state: job.yieldRequested || job.stopping ? J.STOPPED : result.state,
    };
  }

  publishPlan(plan: any): void {
    const type = (
      {
        [P.COMPLETED]: 'plan_finished',
        [P.NEEDS_ATTENTION]: 'needs_attention',
        [P.OWNER_HOLD]: 'owner_hold',
        [P.CANCELLED]: 'plan_cancelled',
      } as Record<string, string>
    )[plan.state];
    this.host.events.append(type, {
      plan_id: plan.id,
      plan_rev: plan.rev,
      job_id: plan.jobId,
      state: plan.state,
      effects: plan.effects,
      blocker: plan.blocker,
      ...(plan.finalSeq && { final_event_seq: plan.finalSeq }),
    });
  }

  cancelPlan(plan: any): void {
    if (plan.state === P.COMPLETED || plan.state === P.CANCELLED) return;
    if (plan.state === P.QUEUED) {
      const idx = this.exec.jobQueue.findIndex((e: any) => e.job.plan === plan);
      if (idx >= 0) {
        this.host.removeQueuedAt(idx, 'stopped');
        return;
      }
    }
    plan.steps = plan.steps.slice(0, plan.next);
    plan.retry = null;
    if (this.exec.active?.plan === plan) {
      this.exec.active.planCancelled = true;
    } else {
      plan.state = P.CANCELLED;
      plan.blocker = null;
      this.publishPlan(plan);
    }
  }
}
