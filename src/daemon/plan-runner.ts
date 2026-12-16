import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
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
  type PlanLoopLimits,
  type PlanObjectiveSpec,
} from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import { explicitPlaybookRetreatKind, type ActionArbiter, type BodyLease } from './action-arbiter.js';
import { safeBodyDimension } from './body-accessors.js';
import type { DaemonExecutionState, DaemonRuntimeView } from './daemon-host.js';
import type { MetricsTracker } from './metrics-tracker.js';
import {
  applyPlanBranchTransition,
  checkPlanStepDependencies,
  clearPassStepIds,
  computeRemainingNeed,
  ensureBranchState,
  hasConditionalPlanConfig,
  invalidatePlanBranches,
  recordBranchStepOutcome,
  recordStepCompletedInPass,
  type PlanBranchEvalContext,
} from './plan-branching.js';
import {
  buildPlanStatusSnapshot,
  clampCollectOnlyInvocation,
  clearPlanStepStall,
  createPlanRecordData,
  publishPlanEvent,
  recordPlanStepStall,
  type MemoryStore,
} from './plan-lifecycle.js';
import {
  buildPlanFailureBlocker,
  buildPlanZeroProgressBlocker,
  ensureTripLedger,
  preparePlanTripStep,
  reconcilePendingUnknownOnResume,
  recordTripStepOutcome,
  syncTripLedgerOnRevise,
  wrapPlanDispatch,
} from './plan-trip-ledger.js';
import { bad, withRunnerEvidence } from './receipt-projector.js';
import {
  applyInterleaveSelection,
  clearPlanActiveInterleave,
  evaluatePlanSmeltWait,
  finalizeInterleavedPlanStep,
  resetPlanInterleaveOnRevise,
  skipSettledInterleaveStep,
} from './interleave-scheduler.js';
import {
  handlePlanTravelOrDetourResult,
  preparePlanTravelStep,
  type ActivePlanDetourContext,
  type EnrouteJourneyTracker, type EnrouteProposalController,
} from './enroute-detour-scheduler.js';
import type { SmeltWatchManager, SmeltWatchRecord } from './smelt-watch.js';
import type { UnresolvedWriteLedger } from './unresolved-writes.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type DaemonRunnerLike,
  type JobRecord,
  type PlanFact,
  type PlanRecord,
  type PlanStepCheckpoint,
  type PlanStepRecord,
  type Point3,
  type ProfileMetaLike,
  type RunnerJobHandle,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

export interface PlanCommandBase {
  plan_id: string;
  expected_rev: number;
  [key: string]: unknown;
}

export interface RevisePlanCommand extends PlanCommandBase {
  tail: PlanStepRecord[];
  strict_order?: boolean;
  limits?: PlanLoopLimits;
  objective?: PlanObjectiveSpec;
}

export interface AppendPlanCommand extends PlanCommandBase {
  steps: PlanStepRecord[];
}

export interface PlanInvocation {
  mode: string;
  command: {
    op?: string;
    steps?: PlanStepRecord[];
    silent?: boolean;
    strict_order?: boolean;
    plan_id?: string;
    expected_rev?: number;
    limits?: PlanLoopLimits;
    objective?: PlanObjectiveSpec;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface PlanExpect {
  item?: string;
  min?: number;
  pos?: Point3;
  block?: string;
  props?: UnknownRecord;
  [key: string]: unknown;
}

export interface PlanMissionSupervisorPort {
  start: (invocation: UnknownRecord, opts: UnknownRecord) => RunnerJobHandle;
}

export interface PlanRunnerHost extends DaemonRuntimeView {
  getRunner: () => DaemonRunnerLike;
  getProfile?: () => string | null | undefined;
  getProfileMeta?: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getPlaybookOverrideDir: () => string | undefined;
  arbiter: ActionArbiter;
  metrics: MetricsTracker;
  memoryStore: MemoryStore;
  smeltWatch?: SmeltWatchManager;
  enrouteDetour?: EnrouteJourneyTracker;
  enrouteProposals?: EnrouteProposalController;
  stopLatch?: StopLatchLike;
  hasPendingOwnerDirective?: () => boolean;
  isReflexTransition?: () => boolean;
  missionSupervisor: PlanMissionSupervisorPort;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
  recordPhase: (phase: string, ms: unknown) => void;
  startJob: (invocationOrCode: UnknownRecord | string, opts?: UnknownRecord) => JobRecord;
  removeQueuedAt: (idx: number, reason?: string) => unknown;
  emitQueueLowWater?: (job: JobRecord, extra?: UnknownRecord) => void;
  unresolvedWrites?: UnresolvedWriteLedger;
}

export class PlanRunner {
  private readonly exec: DaemonExecutionState;
  private readonly host: PlanRunnerHost;

  constructor(exec: DaemonExecutionState, host: PlanRunnerHost) {
    this.exec = exec;
    this.host = host;
  }

  getPlan(id: string): PlanRecord {
    const plan = this.exec.plans.get(id);
    if (!plan) bad('Unknown plan_id.');
    return plan;
  }

  planStatus(plan: PlanRecord): UnknownRecord {
    return buildPlanStatusSnapshot(plan, this.host.getBody(), this.host.getEpoch());
  }

  planForCommand({ plan_id, expected_rev }: { plan_id: string; expected_rev: number }): PlanRecord {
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

  revisePlan(command: RevisePlanCommand): UnknownRecord {
    const plan = this.planForCommand(command);
    if (plan.state === P.QUEUED && !command.tail.length) {
      bad('Provide at least one step or cancel the queued pipeline with stop.');
    }
    const activeInterleave = Boolean((plan.interleaveState?.activeStepId || plan.activeDetourTravelIndex != null) && plan.retry != null);
    const replacingRetry = plan.activeIndex == null && plan.retry != null;
    const cutIndex = activeInterleave
      ? plan.retry!
      : plan.activeIndex !== null && plan.activeIndex !== undefined
        ? plan.activeIndex + 1
        : replacingRetry
          ? plan.retry!
          : plan.next;
    const prefix = plan.steps.slice(0, cutIndex);
    const nextLimits = command.limits ?? plan.limits ?? null;
    const nextObjective = command.objective ?? plan.objective ?? null;
    checkPipelineTail(prefix, command.tail, {
      limits: nextLimits,
      objective: nextObjective,
      validatePrefixEdges: false,
    });
    const activeStepId = plan.activeIndex != null ? plan.steps[plan.activeIndex]?.id : null;
    const tailIds = new Set(command.tail.map((s) => s.id));
    for (const step of command.tail) {
      for (const refId of step.refs ?? []) {
        if (!tailIds.has(refId) && refId !== activeStepId && !plan.outputs.has(refId)) {
          bad(`Step "${step.id}" cannot reference unverified step "${refId}".`);
        }
      }
    }
    if (plan.blocker?.requires_revision && !command.tail.length) {
      bad('Provide a recovery step or cancel the pipeline.');
    }
    const prevObjective = plan.objective ?? null;
    plan.steps = [...prefix, ...command.tail];
    if (command.strict_order !== undefined) plan.strictOrder = command.strict_order;
    plan.limits = nextLimits;
    plan.objective = nextObjective;
    plan.rev++;
    plan.revisedRev = (plan.revisedRev ?? 1) + 1;
    plan.activeDetourTravelIndex = null;
    this.host.smeltWatch?.onPlanRevised(plan.id, plan.rev);
    this.host.enrouteDetour?.onPlanRevised(plan.id);
    resetPlanInterleaveOnRevise(plan, tailIds);
    clearPassStepIds(plan, tailIds);
    if (hasConditionalPlanConfig(plan)) ensureBranchState(plan);
    syncTripLedgerOnRevise(plan, prevObjective, this.host.getBody(), this.host.getEpoch());
    invalidatePlanBranches(plan);
    if (activeInterleave || replacingRetry || plan.activeIndex == null) { plan.next = cutIndex; plan.retry = null; }
    return { plan_id: plan.id, plan_rev: plan.rev, job_id: plan.jobId, state: plan.state, remaining_steps: Math.max(0, plan.steps.length - plan.next) };
  }

  appendPlan(command: AppendPlanCommand): UnknownRecord {
    const plan = this.planForCommand(command);
    checkPipelineTail(plan.steps, command.steps, { limits: plan.limits, objective: plan.objective });
    const prevRev = plan.rev;
    plan.steps = [...plan.steps, ...command.steps];
    plan.rev++;
    this.host.smeltWatch?.onPlanAppended(plan.id, prevRev, plan.rev);
    if (hasConditionalPlanConfig(plan)) ensureBranchState(plan);
    return { plan_id: plan.id, plan_rev: plan.rev, job_id: plan.jobId, state: plan.state, total_steps: plan.steps.length, remaining_steps: Math.max(0, plan.steps.length - plan.next) };
  }

  resumePlan(command: PlanCommandBase): PlanRecord {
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

  createPlanRecord(
    invocation: PlanInvocation,
    { queued = false, reclaimablePlanIds }: { queued?: boolean; reclaimablePlanIds?: ReadonlySet<string> } = {},
  ): { plan: PlanRecord; retired: PlanRecord | undefined } {
    return createPlanRecordData({
      plans: this.exec.plans,
      activePlan: this.exec.active?.plan,
      epoch: this.host.getEpoch(),
      body: this.host.getBody(),
      command: invocation.command,
      queued,
      reclaimablePlanIds,
      worldKey: this.host.activeWorldKey(),
    });
  }

  startPlan(
    invocation: PlanInvocation,
    admission: UnknownRecord,
    { reclaimablePlanIds }: { reclaimablePlanIds?: ReadonlySet<string> } = {},
  ): JobRecord {
    if (invocation.command.op === 'resume') {
      return this.host.startJob(invocation, { ...admission, plan: this.resumePlan(invocation.command as PlanCommandBase) });
    }
    const { plan, retired } = this.createPlanRecord(invocation, { queued: false, reclaimablePlanIds });
    const job = this.host.startJob(invocation, { ...admission, plan });
    if (retired) this.exec.plans.delete(retired.id);
    this.exec.plans.set(plan.id, plan);
    return job;
  }

  planTime(plan: PlanRecord): number {
    if (plan.deadlineMono == null) return plan.budget.wallMs;
    const left = plan.deadlineMono - performance.now();
    if (left <= 0) {
      throw new ContractError(E.TIMEOUT, 'Pipeline wall-clock budget exhausted.', { details: { wholeCallNotSent: true } });
    }
    return left;
  }

  chargePlan(plan: PlanRecord, kind: string): void {
    this.planTime(plan);
    const budget = plan.budget;
    const [used, limit]: ['usedWriteCalls' | 'usedReadCalls', 'writeCalls' | 'readCalls'] =
      kind === 'write' ? ['usedWriteCalls', 'writeCalls'] : ['usedReadCalls', 'readCalls'];
    if (budget[used] >= budget[limit]) {
      throw new ContractError(E.LIMIT_EXCEEDED, `Pipeline ${kind} budget exhausted.`, {
        details: { wholeCallNotSent: true },
      });
    }
    budget[used]++;
  }

  observePlanFact(plan: PlanRecord, expect: PlanExpect): PlanFact | null {
    this.chargePlan(plan, 'read');
    const body = this.host.getBody();
    if (expect.item) {
      const inv = body.slotSnapshot?.();
      const count = body.authoritativeCount?.(expect.item) ?? 0;
      const min = expect.min ?? 1;
      return inv && inv.epoch === this.host.getEpoch() && !inv.stale && count >= min
        ? { key: 'item', value: expect.item, expect }
        : null;
    }
    const { pos, block, props } = expect;
    if (!pos) return null;
    const world = props ? null : body.worldSnapshot?.();
    let cell = props
      ? body.observeBlocks?.({ positions: [pos], includeProps: true })?.blocks?.[0] ?? null
      : world?.readCell(pos) ?? null;
    if (cell?.state !== 'known') return null;
    if (block === undefined) {
      // A site anchor can be one cell above its ground witness.
      const fillable = (name: unknown) => typeof name === 'string' && /^(air|cave_air|void_air|water|flowing_water)$/.test(name);
      let ground = pos;
      if (fillable(cell.block)) {
        ground = { ...pos, y: pos.y - 1 };
        this.chargePlan(plan, 'read');
        cell = world?.readCell(ground) ?? null;
      }
      return cell?.state === 'known' && !fillable(cell.block)
        ? { key: 'anchor', value: pos, expect: { block: cell.block, pos: ground } }
        : null;
    }
    return cell.block === block && (!props || Object.entries(props).every(([k, v]) => cell?.properties?.[k] === v))
      ? { key: 'anchor', value: pos, expect }
      : null;
  }

  observePlaybookAnchor(plan: PlanRecord, playbook: string, ret: unknown): PlanFact | null {
    const r = asRecord(ret);
    if (!r) return null;
    const site = asRecord(r.site);
    if (playbook === 'survey' && r.kind === 'site' && isValidPoint(site?.anchor)) {
      return this.observePlanFact(plan, { pos: site.anchor });
    }
    if ((playbook === 'survey' || (playbook === 'place' && r.mode === 'fluid')) && isValidPoint(r.waterPos)) {
      return this.observePlanFact(plan, normalizePipelineExpect({ block: 'water', pos: r.waterPos, props: { level: 0 } }) as PlanExpect);
    }
    if (playbook === 'survey' && r.kind === 'blocks') {
      const candidates = Array.isArray(r.candidates) ? r.candidates : [];
      const top = asRecord(candidates[0]);
      const pos = top?.pos ?? top?.samplePos;
      const block = asString(top?.block) ?? asString(top?.name);
      if (isValidPoint(pos) && block) return this.observePlanFact(plan, normalizePipelineExpect({ block, pos }) as PlanExpect);
    }
    return null;
  }

  resolvePlanStep(plan: PlanRecord, step: PlanStepRecord): {
    mode: string;
    playbook?: string;
    params?: UnknownRecord;
    version?: number;
    code?: string;
    expect?: PlanExpect | null;
    [key: string]: unknown;
  } {
    const resolve = (id: string, key: string) => {
      const fact = plan.outputs.get(id)?.fact;
      if (fact?.key !== key || !this.observePlanFact(plan, fact.expect as PlanExpect)) {
        throw new ContractError(E.BAD_ARGUMENT, `Pipeline reference "${id}.${key}" is missing or no longer valid.`, {
          details: { reason: 'stale_reference', wholeCallNotSent: true },
        });
      }
      return fact.value;
    };
    const expect = step.expect ? (normalizePipelineExpect(mapPipelineRefs(step.expect, resolve)) as PlanExpect) : null;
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
    const inputs = asRecord(mapPipelineRefs(step.inputs, resolve)) ?? {};
    // The AST-gated body receives only lexical JSON data. No reference is executable or shared.
    const binding = Object.keys(inputs).length
      ? `const planInputs = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(inputs))}));\n`
      : '';
    return { mode: 'code', code: binding + (step.code ?? ''), expect };
  }

  async runPlan(
    job: JobRecord,
    dispatch: unknown,
    getTactical: unknown,
    checkScope: () => void,
  ): Promise<ActionReceipt> {
    const plan = job.plan!;
    const lease = job.lease as BodyLease;
    const { budget } = plan;
    const callsBefore = budget.usedReadCalls + budget.usedWriteCalls;
    let result: ActionReceipt = { state: J.OK, effects: FX.CONFIRMED };
    let advancing = false;
    const checkAdmission = () => {
      checkScope();
      this.planTime(plan);
      job.checkPlanFacts?.();
    };
    const hasWriteFence = () =>
      Boolean(this.host.arbiter.dirty || this.host.arbiter.hasActiveWriteFence?.(lease.mutationRecord ?? null));
    const hasPlanUnresolved = () =>
      Boolean(plan.tripLedger?.pendingReconcile || this.host.unresolvedWrites?.hasUnresolvedForPlan(plan.id));
    const tryReconcilePending = () => {
      if (plan.objective) ensureTripLedger(plan, this.host.getBody(), this.host.getEpoch());
      if (!hasPlanUnresolved()) return false;
      return reconcilePendingUnknownOnResume(plan, this.host.getBody(), this.host.getEpoch(), hasWriteFence(), {
        worldKey: this.host.activeWorldKey(), unresolvedWrites: this.host.unresolvedWrites,
      });
    };
    tryReconcilePending();
    let effects: ReturnType<typeof mergeEffects> =
      hasPlanUnresolved() || plan.effects === FX.UNKNOWN ? FX.UNKNOWN : FX.CONFIRMED;
    const planDispatch = wrapPlanDispatch(plan, dispatch, () => this.host.getBody());
    const branchCtx: PlanBranchEvalContext = {
      body: this.host.getBody(),
      currentEpoch: this.host.getEpoch(),
      chargeRead: () => this.chargePlan(plan, 'read'),
      observeFact: (expect) => this.observePlanFact(plan, expect as PlanExpect),
    };
    const applyBranchTransition = (step: PlanStepRecord, stepIndex: number, isPostStep: boolean): 'continue' | 'break' => {
      const outcome = applyPlanBranchTransition({
        plan,
        job,
        step,
        stepIndex,
        isPostStep,
        effects,
        hasWriteFence: hasWriteFence(),
        ctx: branchCtx,
        emitProgress: (stepId, decision) =>
          this.host.events.append(
            'plan_progress',
            { plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: stepId, branch_decision: decision },
            { noise: true, foldKey: `plan:${plan.id}` },
          ),
      });
      effects = mergeEffects(effects, outcome.effects);
      if (outcome.action === 'continue') advancing = true;
      return outcome.action;
    };
    let stepDispatchSeq = 0;
    while (
      !job.stopping &&
      !job.yieldRequested &&
      (plan.retry !== null || plan.next < plan.steps.length || Boolean(plan.branchState?.pendingBranchStepId))
    ) {
      while (lease.pausePromise && !job.stopping && !job.yieldRequested) await lease.pausePromise;
      if (job.stopping || job.yieldRequested) break;
      if (plan.branchState?.pendingBranchStepId) {
        const pendingId = plan.branchState.pendingBranchStepId;
        plan.branchState.pendingBranchStepId = null;
        const pendingIdx = plan.steps.findIndex((s) => s.id === pendingId);
        if (pendingIdx >= 0) {
          const pendingStep = plan.steps[pendingIdx];
          plan.current = pendingStep.id;
          try {
            checkAdmission();
            const action = applyBranchTransition(pendingStep, pendingIdx, true);
            if (action === 'continue') continue;
            break;
          } catch (err: unknown) {
            const normErr = normalizeError(err);
            result = withRunnerEvidence(result, { state: J.ERROR, effects: result.effects, error: normErr });
            const errDetails = asRecord(asRecord(err)?.details);
            job.planBlocker = { reason: asString(errDetails?.reason) ?? normErr.code, requires_revision: false };
            break;
          }
        }
      }
      let runnableSince = advancing ? performance.now() : null;
      let invocation: {
        mode: string;
        playbook?: string;
        params?: UnknownRecord;
        version?: number;
        code?: string;
        expect?: PlanExpect | null;
        [key: string]: unknown;
      } | undefined;
      let verified = false;
      let launched = false;
      let fact: PlanFact | null = null;
      let reason: string | undefined;
      let step: PlanStepRecord | null = null;
      let index: number | null = null;
      let checkpoint: PlanStepCheckpoint | null = null;
      let interleavedFromIndex: number | null = null, interleavedWatch: SmeltWatchRecord | null = null;
      let activeDetour: ActivePlanDetourContext | null = null, travelJourneyId: string | null = null, detachTravelHook: (() => void) | null = null;
      const stepRevBefore = plan.rev;
      const stepRevisedRevBefore = plan.revisedRev ?? 1;
      let dispatchWorldKey = plan.worldKey ?? this.host.activeWorldKey();
      let dispatchDimension = safeBodyDimension(this.host.getBody());
      let dispatchReceiptId = `${job.id}:step:${++stepDispatchSeq}`;
      job.checkPlanFacts = null;
      result = { state: J.OK, effects: FX.CONFIRMED };
      try {
        const handoff = advancing && this.host.getRunner().waitForHandoff?.();
        if (handoff) await Promise.race([Promise.resolve(handoff).catch(() => {}), new Promise<void>((r) => setTimeout(r, 120))]);
        if (lease.signal.aborted || job.stopping || job.yieldRequested) break;
        if (this.host.hasPendingOwnerDirective?.() && !job.stopping) { job.yieldRequested = true; break; }
        if (lease.pausePromise && !job.stopping && !job.yieldRequested) {
          await this.host.arbiter.waitForResume(lease);
          runnableSince = runnableSince === null ? null : performance.now();
        }
        if (job.stopping || job.yieldRequested) break;
        index = plan.retry ?? plan.next;
        if (index >= plan.steps.length) break;
        step = plan.steps[index];
        if (skipSettledInterleaveStep(plan, job, index, this.host.events)) { advancing = true; continue; }
        const depCheck = checkPlanStepDependencies(plan, step);
        if (!depCheck.ok) {
          plan.retry = null;
          plan.activeIndex = null;
          const missing = [...depCheck.missingAfter, ...depCheck.missingRefs];
          job.planBlocker = {
            reason: 'unmet_step_dependency',
            detail: {
              step_id: step.id,
              ...(depCheck.missingAfter.length ? { missing_after: depCheck.missingAfter } : {}),
              ...(depCheck.missingRefs.length ? { missing_refs: depCheck.missingRefs } : {}),
            },
            requires_revision: true,
          };
          break;
        }
        plan.activeIndex = index;
        plan.current = step.id;
        if (step.mode === 'branch') {
          checkAdmission();
          plan.retry = null;
          const action = applyBranchTransition(step, index, false);
          plan.activeIndex = null;
          if (action === 'continue') continue;
          break;
        }
        const retryingSameStep = plan.retry === index && step.checkpoint != null;
        checkpoint = retryingSameStep
          ? step.checkpoint!
          : (step.checkpoint = { spentEdits: { broken: 0, placed: 0, opened: 0 }, dispatched: false, unresolvedDispatch: false, reflexPaused: false });
        job.stepCheckpoint = checkpoint;
        checkAdmission();
        dispatchWorldKey = plan.worldKey ?? this.host.activeWorldKey();
        dispatchDimension = safeBodyDimension(this.host.getBody());
        invocation = clampCollectOnlyInvocation(this.resolvePlanStep(plan, step), this.host.smeltWatch, dispatchWorldKey, {
          planId: plan.id, planRev: stepRevBefore, dimension: dispatchDimension,
        });
        const preStepBlocker = preparePlanTripStep({
          plan, step, invocation, body: this.host.getBody(), currentEpoch: this.host.getEpoch(),
          profile: this.host.getProfile?.(), worldKey: plan.worldKey ?? this.host.activeWorldKey(),
        });
        if (preStepBlocker) { job.planBlocker = preStepBlocker; break; }
        const smeltAction = evaluatePlanSmeltWait({
          plan, job, index, step, invocation, resolveStep: (s) => this.resolvePlanStep(plan, s), host: this.host, lease,
        });
        if (smeltAction.kind === 'block') {
          if (smeltAction.retryIndex !== null) plan.retry = smeltAction.retryIndex;
          job.planBlocker = smeltAction.blocker;
          break;
        }
        if (smeltAction.kind === 'interleave') {
          const sel = applyInterleaveSelection(plan, job, index, smeltAction);
          ({ step, index, checkpoint, interleavedFromIndex, interleavedWatch } = sel);
          invocation = sel.invocation as typeof invocation;
        } else {
          const tp = preparePlanTravelStep({ plan, job, index, step, invocation, resolveStep: (s) => this.resolvePlanStep(plan, s), host: this.host, lease });
          if (tp.kind === 'detour') {
            ({ detour: activeDetour, checkpoint } = tp);
            step = activeDetour.candidateStep; index = activeDetour.candidateIndex; invocation = activeDetour.candidateInvocation as typeof invocation;
          } else if (tp.kind === 'travel') { travelJourneyId = tp.journey.journeyId; detachTravelHook = tp.detachHook; }
        }
        let validatedPauses = lease.pauses;
        if (Array.isArray(step.refs) && step.refs.length) {
          const boundStep = step;
          job.checkPlanFacts = () => {
            if (lease.pausePromise || validatedPauses === lease.pauses) return;
            this.resolvePlanStep(plan, boundStep);
            validatedPauses = lease.pauses;
          };
        }
        job.stepPlaybook = invocation.playbook;
        job.stepSilent = Boolean(plan.silent || step.silent || invocation.params?.silent === true);
        if (interleavedFromIndex !== null) plan.retry = interleavedFromIndex;
        else if (activeDetour !== null) { plan.retry = activeDetour.travelIndex; plan.activeDetourTravelIndex = activeDetour.travelIndex; }
        else { plan.retry = null; plan.next = Math.max(plan.next, index + 1); }
        const stepRetreat = explicitPlaybookRetreatKind(invocation);
        lease.foregroundRetreat = stepRetreat;
        lease.foregroundRetreatDimension = stepRetreat ? safeBodyDimension(this.host.getBody()) : null;
        launched = true;
        job.stepHandle =
          invocation.mode === 'playbook'
            ? this.host.missionSupervisor.start(invocation, {
                dispatch: planDispatch,
                checkAdmission,
                plan,
                objectiveState: checkpoint,
                ...(activeDetour ? { enrouteDetour: true } : {}),
                waitForResume: () => lease.pausePromise,
                getTactical,
                onRunnerPhases: (phases: UnknownRecord) => this.host.metrics.recordRunnerPhases(phases),
                onVerified: () => {
                  verified = true;
                },
              })
            : this.host.getRunner().start!(invocation.code ?? '', planDispatch, {
                includePlaybooks: /\blib\b/.test(step.code ?? ''),
                overrideDir: this.host.getPlaybookOverrideDir(),
                getTactical,
                wallMs: this.planTime(plan),
                maxWriteCalls: budget.writeCalls - budget.usedWriteCalls,
                maxReadCalls: budget.readCalls - budget.usedReadCalls,
              });
        // Measure runnable-to-launch, including the bounded worker handoff but not reflex wait.
        if (runnableSince !== null) this.host.recordPhase('local_step_handoff_ms', performance.now() - runnableSince);
        const remainingSteps = Math.max(0, plan.steps.length - plan.next);
        const atLowWaterStep =
          !hasConditionalPlanConfig(plan) &&
          ((plan.steps.length >= 3 && remainingSteps <= 1) ||
            ((plan.steps.length >= 2 || job.queuedAt != null) && remainingSteps === 0));
        if (interleavedFromIndex === null && activeDetour === null && atLowWaterStep && this.exec.jobQueue.length === 0 && !this.exec.queuePaused) {
          this.host.emitQueueLowWater?.(job, { plan_id: plan.id, plan_rev: plan.rev, current_step: step.id, remaining_steps: remainingSteps });
        }
        result = await job.stepHandle.done;
        if (invocation.mode === 'code') this.host.metrics.recordRunnerPhases(asRecord(result.phases) ?? undefined);
        if (!job.stopping && !job.yieldRequested) {
          if (lease.pausePromise) await this.host.arbiter.waitForResume(lease);
          checkScope();
          this.planTime(plan);
        }
        const ret = asRecord(result.returned);
        const escalated = ret?.status === 'escalate' || ret?.escalation != null || result.escalation != null;
        const inline = invocation.mode === 'code';
        const pausedInline = inline && checkpoint.reflexPaused && !job.yieldRequested;
        const clean =
          !job.stopping &&
          !checkpoint.unresolvedDispatch &&
          !classifyReceipt(result).isUnknown &&
          !hasUnconfirmedEvidence(result) &&
          !escalated &&
          !result.error &&
          (pausedInline ||
            result.state === J.OK ||
            (job.yieldRequested && inline && Boolean(invocation.expect) && result.state === J.STOPPED));
        if (clean) {
          const eligible = inline || verified;
          if (eligible && invocation.expect) fact = this.observePlanFact(plan, invocation.expect);
          verified = eligible && (!invocation.expect || fact !== null);
          if (verified && invocation.mode === 'playbook' && !invocation.expect && invocation.playbook) {
            fact = this.observePlaybookAnchor(plan, invocation.playbook, ret);
          }
        } else {
          verified = false;
        }
        if (!verified) {
          const retEsc = asRecord(ret?.escalation);
          const errObj = asRecord(result.error);
          const errDetails = asRecord(errObj?.details);
          reason =
            asString(retEsc?.reason) ??
            asString(ret?.reason) ??
            asString(errDetails?.reason) ??
            asString(errObj?.code) ??
            (pausedInline ? 'paused_by_reflex' : 'objective_unverified');
        }
      } catch (err: unknown) {
        const normErr = normalizeError(err);
        result = withRunnerEvidence(result, { state: J.ERROR, effects: result.effects, error: normErr });
        verified = false;
        const errRec = asRecord(err);
        const errDetails = asRecord(errRec?.details);
        reason = asString(errDetails?.reason) ?? normErr.code;
      } finally {
        detachTravelHook?.();
        lease.foregroundRetreat = null;
        lease.foregroundRetreatDimension = null;
        job.stepHandle = null;
        plan.activeIndex = null;
        if (launched && invocation) this.host.metrics.recordForegroundStep(invocation.mode, !verified);
      }
      if (!step || !checkpoint) break;
      checkpoint.unresolvedDispatch ||= classifyReceipt(result).isUnknown;
      effects = mergeEffects(
        effects,
        asString(result.effects),
        asString(checkpoint.effects),
        checkpoint.unresolvedDispatch ? FX.UNKNOWN : FX.CONFIRMED,
      );
      if (invocation?.mode === 'playbook') {
        this.host.smeltWatch?.recordFromReceipt({
          worldKey: dispatchWorldKey, dimension: dispatchDimension, jobId: job.id,
          planId: plan.id, planRev: stepRevBefore, receiptId: dispatchReceiptId, invocation, receipt: result,
        });
      }
      if (interleavedFromIndex !== null && interleavedWatch && invocation) {
        if (finalizeInterleavedPlanStep({
          plan, job, candStep: step, candInvocation: invocation, blockedIndex: interleavedFromIndex,
          planRevBefore: stepRevBefore, planRevisedRevBefore: stepRevisedRevBefore,
          watch: interleavedWatch, verified, result, fact, effects, reason, checkpoint, host: this.host,
        }) === 'continue') { advancing = true; continue; }
        break;
      }
      const detourOutcome = handlePlanTravelOrDetourResult({
        plan, job, step, index: index!, invocation, activeDetour, travelJourneyId,
        planRevisedRevBefore: stepRevisedRevBefore,
        verified, result, fact, effects, reason, checkpoint, host: this.host,
      });
      if (detourOutcome === 'continue') { advancing = true; continue; }
      if (detourOutcome === 'break') break;
      if (verified) {
        if (invocation?.mode === 'playbook') {
          clearPlanStepStall(this.host.memoryStore, this.host.activeWorldKey(), invocation);
        }
        const retObj = asRecord(result.returned);
        const progObj = asRecord(result.progress);
        const confirmed =
          invocation?.mode === 'playbook'
            ? retObj?.confirmedByItem ?? retObj?.confirmed ?? progObj?.confirmed
            : retObj?.confirmedByItem ?? retObj?.confirmed ?? progObj?.confirmed;
        plan.outputs.set(step.id, {
          effects: asString(result.effects),
          ...(confirmed !== undefined ? { confirmed } : {}),
          ...(retObj?.remaining !== undefined ? { remaining: retObj.remaining } : {}),
          fact,
        });
        recordStepCompletedInPass(plan, step.id);
        recordBranchStepOutcome(plan, step.id, plan.objective ? undefined : confirmed, asString(result.effects));
        if (effects === FX.UNKNOWN && plan.tripLedger?.pendingReconcile && !checkpoint.unresolvedDispatch && tryReconcilePending() && !hasPlanUnresolved()) {
          effects = FX.CONFIRMED;
        }
        const tripOutcome = plan.objective
          ? recordTripStepOutcome(plan, step, invocation, result, this.host.getBody(), this.host.getEpoch())
          : null;
        this.host.events.append(
          'plan_progress',
          { plan_id: plan.id, plan_rev: plan.rev, job_id: job.id, step_id: step.id },
          { noise: true, foldKey: `plan:${plan.id}` },
        );
        if (!job.yieldRequested && !job.stopping && !job.planCancelled) {
          const zeroBlocker = buildPlanZeroProgressBlocker(tripOutcome, step);
          if (zeroBlocker) { job.planBlocker = zeroBlocker; break; }
          if (step.branch !== undefined || step.next !== undefined) {
            if ((plan.revisedRev ?? 1) !== stepRevisedRevBefore) {
              plan.next = index! + 1;
              advancing = true;
              continue;
            }
            try {
              checkScope();
              this.planTime(plan);
              const action = applyBranchTransition(step, index!, true);
              if (action === 'continue') continue;
              break;
            } catch (err: unknown) {
              const normErr = normalizeError(err);
              result = withRunnerEvidence(result, { state: J.ERROR, effects: result.effects, error: normErr });
              const errDetails = asRecord(asRecord(err)?.details);
              job.planBlocker = { reason: asString(errDetails?.reason) ?? normErr.code, requires_revision: false };
              break;
            }
          }
          advancing = true;
          continue;
        }
      }
      const retObj = asRecord(result.returned);
      let stall: UnknownRecord | null = asRecord(retObj?.stall);
      if (!verified && !job.stopping && !job.yieldRequested && !stall && invocation?.mode === 'playbook') {
        const stallRes = recordPlanStepStall({
          memoryStore: this.host.memoryStore,
          worldKey: this.host.activeWorldKey(),
          body: this.host.getBody(),
          state: this.host.getState(),
          invocation,
          reason,
        });
        stall = stallRes.stall;
        reason = stallRes.reason;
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
      job.planBlocker = buildPlanFailureBlocker({
        plan, job, step, invocation, result, body: this.host.getBody(), currentEpoch: this.host.getEpoch(),
        unresolved: checkpoint.unresolvedDispatch, effects, reason, requiresRevision, stall,
        worldKey: plan.worldKey ?? this.host.activeWorldKey(),
      });
      break;
    }
    plan.activeIndex = null;
    plan.finishing = true;
    const allVerified = Boolean(!job.planBlocker && !job.stopping && !job.yieldRequested && !job.planCancelled && result.state === J.OK);
    const finalEffects = hasPlanUnresolved() ? FX.UNKNOWN : allVerified && effects === FX.PARTIAL ? FX.CONFIRMED : effects;
    if (plan.objective) {
      plan.lastRemainingNeed = computeRemainingNeed(plan, this.host.getBody(), this.host.getEpoch(), finalEffects);
      if (
        allVerified &&
        plan.lastRemainingNeed &&
        (plan.lastRemainingNeed.unverifiable || (plan.lastRemainingNeed.remaining !== null && plan.lastRemainingNeed.remaining > 0))
      ) {
        const need = plan.lastRemainingNeed;
        job.planBlocker = {
          reason: 'objective_unmet', requires_revision: true, completed: need.confirmed, trips: need.trips, remaining_need: need,
          detail: { steps_finished: true, objective_complete: false, item: plan.objective.item, target: plan.objective.target, confirmed: need.confirmed, remaining: need.remaining },
        };
      }
    }
    const startedAt = asNumber(job.startedAt) ?? Date.now();
    return withRunnerEvidence(result, {
      ...result,
      effects: finalEffects,
      elapsed_ms: Date.now() - startedAt,
      api_calls: budget.usedReadCalls + budget.usedWriteCalls - callsBefore,
      state: job.yieldRequested || job.stopping ? J.STOPPED : result.state,
    });
  }

  publishPlan(plan: PlanRecord): void {
    publishPlanEvent(this.host.events, plan);
  }

  cancelPlan(plan: PlanRecord): void {
    this.host.smeltWatch?.onPlanCancelled(plan.id);
    this.host.enrouteDetour?.onPlanCancelled(plan.id);
    this.host.enrouteProposals?.onPlanCancelled(plan.id);
    plan.activeDetourTravelIndex = null;
    if (plan.state === P.COMPLETED || plan.state === P.CANCELLED) return;
    if (plan.state === P.QUEUED) {
      const idx = this.exec.jobQueue.findIndex((e) => e.job.plan === plan);
      if (idx >= 0) {
        this.host.removeQueuedAt(idx, 'stopped');
        return;
      }
    }
    plan.steps = plan.steps.slice(0, plan.next);
    plan.retry = null;
    clearPlanActiveInterleave(plan);
    invalidatePlanBranches(plan);
    if (this.exec.active && this.exec.active.plan === plan) {
      this.exec.active.planCancelled = true;
    } else {
      plan.state = P.CANCELLED;
      plan.blocker = null;
      this.publishPlan(plan);
    }
  }
}
