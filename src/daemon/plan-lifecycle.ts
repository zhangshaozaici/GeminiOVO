import { randomUUID } from 'node:crypto';
import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  LIMITS,
  PLAN_STATES as P,
  ContractError,
  type PlanLoopLimits,
  type PlanObjectiveSpec,
} from '../contracts/index.js';
import { safeBodyDimension, safeSectionRev } from './body-accessors.js';
import type { EventLog } from './event-log.js';
import type { MemoryStore } from './memory-store.js';
import { buildStallFingerprint } from './mission-supervisor.js';
import { ensureBranchState, hasConditionalPlanConfig } from './plan-branching.js';
import { computeTripRemainingNeed, ensureTripLedger } from './plan-trip-ledger.js';
import { SMELT_PHASES, type SmeltWatchManager } from './smelt-watch.js';
import {
  asNumber,
  asRecord,
  type DaemonBodyPortLike,
  type PlanOutputEntry,
  type PlanRecord,
  type PlanStepRecord,
  type UnknownRecord,
} from './types.js';

export type { MemoryStore };

export interface PlanCreateCommandLike {
  steps?: PlanStepRecord[];
  silent?: boolean;
  strict_order?: boolean;
  limits?: PlanLoopLimits;
  objective?: PlanObjectiveSpec;
}

export function createPlanRecordData(opts: {
  plans: ReadonlyMap<string, PlanRecord>;
  activePlan: PlanRecord | null | undefined;
  epoch: number;
  body: DaemonBodyPortLike;
  command: PlanCreateCommandLike;
  queued?: boolean;
  reclaimablePlanIds?: ReadonlySet<string>;
  worldKey?: string | null;
}): { plan: PlanRecord; retired: PlanRecord | undefined } {
  const { plans, activePlan, epoch, body, command, queued = false, reclaimablePlanIds, worldKey = null } = opts;
  let retired: PlanRecord | undefined;
  if (plans.size >= LIMITS.SCRIPT_PIPELINE_MAX_PLANS) {
    const curDim = safeBodyDimension(body);
    const candidates = [...plans.values()].filter((p) => p !== activePlan);
    const isPaused = (p: PlanRecord) => p.state === P.NEEDS_ATTENTION || p.state === P.OWNER_HOLD;
    const byOldestPause = (a: PlanRecord, b: PlanRecord) => (a.pausedAt ?? 0) - (b.pausedAt ?? 0);
    retired =
      candidates.find(
        (p) => p.state === P.COMPLETED || p.state === P.CANCELLED || (p.state === P.QUEUED && Boolean(reclaimablePlanIds?.has(p.id))),
      ) ??
      candidates
        .filter((p) => isPaused(p) && p.effects !== FX.UNKNOWN && (p.epoch !== epoch || (curDim != null && p.dimension !== curDim)))
        .sort(byOldestPause)[0] ??
      candidates.filter((p) => isPaused(p) && p.effects !== FX.UNKNOWN).sort(byOldestPause)[0];
    if (!retired) {
      throw new ContractError(E.LIMIT_EXCEEDED, 'Too many retained pipelines; cancel or inspect unresolved unknown-effect plans first.');
    }
  }
  const wallMs = LIMITS.RUN_SCRIPT_WALL_MS;
  const { steps = [], silent, strict_order, limits = null, objective = null } = command;
  const plan: PlanRecord = {
    id: randomUUID(),
    rev: 1,
    revisedRev: 1,
    activeDetourTravelIndex: null,
    worldKey,
    state: queued ? P.QUEUED : P.READY,
    effects: FX.CONFIRMED,
    epoch,
    dimension: safeBodyDimension(body),
    steps: [...steps],
    silent,
    ...(strict_order !== undefined ? { strictOrder: strict_order } : {}),
    next: 0,
    retry: null,
    activeIndex: null,
    finishing: false,
    current: null,
    blocker: null,
    outputs: new Map(),
    deadlineMono: queued ? null : performance.now() + wallMs,
    limits,
    objective,
    branchState: null,
    tripLedger: null,
    interleaveState: null,
    lastRemainingNeed: null,
    budget: {
      wallMs,
      writeCalls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,
      readCalls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
      usedWriteCalls: 0,
      usedReadCalls: 0,
    },
  };
  if (hasConditionalPlanConfig(plan)) ensureBranchState(plan);
  if (plan.objective) ensureTripLedger(plan, body, epoch);
  return { plan, retired };
}

export function buildPlanStatusSnapshot(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): UnknownRecord {
  const { budget } = plan;
  const settled = plan.state === P.COMPLETED || plan.state === P.CANCELLED || plan.epoch !== currentEpoch;
  const remainingNeed = plan.objective
    ? ((settled && plan.lastRemainingNeed) || computeTripRemainingNeed(plan, body, currentEpoch))
    : null;
  const settledInterleave = plan.interleaveState?.settledSteps ?? null;
  const interleaveSummary = plan.interleaveState
    ? {
        ...(plan.interleaveState.activeStepId ? { active_step_id: plan.interleaveState.activeStepId } : {}),
        ...(plan.interleaveState.blockedStepId ? { blocked_step_id: plan.interleaveState.blockedStepId } : {}),
        ...(plan.interleaveState.activeWatchId ? { active_watch_id: plan.interleaveState.activeWatchId } : {}),
        settled_steps: Object.keys(plan.interleaveState.settledSteps),
        ...(Object.keys(plan.interleaveState.partialSteps).length ? { partial_steps: plan.interleaveState.partialSteps } : {}),
        ...(plan.interleaveState.lastDecision ? { last_decision: plan.interleaveState.lastDecision } : {}),
      }
    : null;
  return structuredClone({
    plan_id: plan.id,
    plan_rev: plan.rev,
    job_id: plan.jobId,
    state: plan.state,
    effects: plan.effects,
    current_step: plan.current,
    confirmed_outputs: Object.fromEntries(
      [...plan.outputs].map(([id, { fact, ...output }]: [string, PlanOutputEntry]) => [
        id,
        { ...output, ...(fact ? { [fact.key]: fact.value } : {}) },
      ]),
    ),
    remaining_tail: plan.steps
      .slice(plan.next)
      .filter((s) => !settledInterleave || !Object.hasOwn(settledInterleave, s.id))
      .map(({ refs, mode, checkpoint, ...step }: PlanStepRecord) => step),
    ...(plan.retry !== null && plan.retry !== undefined ? { retry_step: plan.steps[plan.retry]?.id ?? null } : {}),
    blocker: plan.blocker,
    ...(plan.branchState?.lastDecision ? { branch_decision: plan.branchState.lastDecision } : {}),
    ...(remainingNeed ? { remaining_need: remainingNeed } : {}),
    ...(plan.branchState ? { step_executions: { ...plan.branchState.stepCounts } } : {}),
    ...(interleaveSummary ? { interleave: interleaveSummary } : {}),
    ...(plan.reconciliation ? { reconciliation: plan.reconciliation } : {}),
    remaining_budget: {
      wall_ms: plan.deadlineMono == null ? budget.wallMs : Math.max(0, Math.floor(plan.deadlineMono - performance.now())),
      writes: budget.writeCalls - budget.usedWriteCalls,
      reads: budget.readCalls - budget.usedReadCalls,
    },
  });
}

export function publishPlanEvent(events: EventLog, plan: PlanRecord): void {
  const type = (
    {
      [P.COMPLETED]: 'plan_finished',
      [P.NEEDS_ATTENTION]: 'needs_attention',
      [P.OWNER_HOLD]: 'owner_hold',
      [P.CANCELLED]: 'plan_cancelled',
    } as Record<string, string>
  )[plan.state];
  events.append(type, {
    plan_id: plan.id,
    plan_rev: plan.rev,
    job_id: plan.jobId,
    state: plan.state,
    effects: plan.effects,
    blocker: plan.blocker,
    ...(plan.lastRemainingNeed ? { remaining_need: structuredClone(plan.lastRemainingNeed) } : {}),
    ...(plan.finalSeq ? { final_event_seq: plan.finalSeq } : {}),
  });
}

export function clearPlanStepStall(memoryStore: MemoryStore, worldKey: string, invocation: UnknownRecord): void {
  const fp = buildStallFingerprint({ playbook: invocation.playbook as string | undefined, params: asRecord(invocation.params) ?? undefined });
  memoryStore.clearStall({ worldKey, targetKey: fp.targetKey });
}

export function recordPlanStepStall(opts: {
  memoryStore: MemoryStore;
  worldKey: string;
  body: DaemonBodyPortLike;
  state: string;
  invocation: UnknownRecord;
  reason: string | undefined;
}): { stall: UnknownRecord | null; reason: string | undefined } {
  const snap = opts.state === C.READY ? (() => { try { return opts.body?.snapshot?.(); } catch { return null; } })() : null;
  const fp = buildStallFingerprint({
    playbook: opts.invocation.playbook as string | undefined,
    params: asRecord(opts.invocation.params) ?? undefined,
    snapshot: snap,
    worldRev: safeSectionRev(opts.body),
  });
  const rec = opts.memoryStore.recordStall({
    worldKey: opts.worldKey,
    ...fp,
    reason: opts.reason ?? 'blocked',
    threshold: 3,
  });
  if (!rec.stalled) return { stall: null, reason: opts.reason };
  return {
    stall: {
      fingerprint: rec.fingerprint,
      targetKey: rec.targetKey,
      count: rec.count,
      underlyingReason: opts.reason ?? 'blocked',
      deferred: true,
      deferredUntil: rec.deferredUntil,
    },
    reason: 'stall_deferred',
  };
}

export function clampCollectOnlyInvocation<T extends { mode?: string; playbook?: string; params?: UnknownRecord }>(
  invocation: T,
  smeltWatch: SmeltWatchManager | null | undefined,
  worldKey: string,
  planScope?: { planId?: string | null; planRev?: number | null; dimension?: string | null },
): T {
  if (!smeltWatch || invocation.mode !== 'playbook' || invocation.playbook !== 'produce') return invocation;
  const params = asRecord(invocation.params);
  if (params?.collectOnly !== true) return invocation;
  const requested = asNumber(params.count);
  if (requested === undefined || requested <= 0) return invocation;
  const activeWatch = smeltWatch.findActiveWatchForCollect(invocation, worldKey, planScope);
  if (
    !activeWatch ||
    activeWatch.phase === SMELT_PHASES.RECONCILE_REQUIRED ||
    activeWatch.remaining <= 0 ||
    activeWatch.remaining >= requested
  ) {
    return invocation;
  }
  return {
    ...invocation,
    params: { ...params, count: activeWatch.remaining },
  };
}
