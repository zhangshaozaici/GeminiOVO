import { EFFECT_CERTAINTY as FX, JOB_STATES as J, classifyReceipt } from '../contracts/index.js';
import type { ActionArbiter, BodyLease } from './action-arbiter.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import type { DaemonExecutionState } from './daemon-host.js';
import {
  EnrouteJourneyTracker,
  evaluateEnrouteDetourCandidate,
  extractTravelJourneyIntent,
  type EnrouteDetourVerdict,
  type EnrouteJourneyRecord,
} from './enroute-detour.js';
export type { EnrouteJourneyTracker, EnrouteProposalController };
import type { EnrouteProposalController } from './enroute-proposal.js';
import type { EventLog } from './event-log.js';
import {
  collectMainTaskReservations,
  readInterleaveSlotInfo,
} from './interleave-eligibility.js';
import {
  selectNextQueueEntryWithInterleave,
  type PlanInterleaveHostPort,
  type QueueDrainSelection,
} from './interleave-scheduler.js';
import { buildPlanFailureBlocker } from './plan-trip-ledger.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type JobQueueEntry,
  type JobRecord,
  type PlanInterleaveState,
  type PlanRecord,
  type PlanStepCheckpoint,
  type PlanStepRecord,
  type ProfileMetaLike,
  type RunnerJobHandle,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

export interface PlanEnrouteDetourHostPort extends PlanInterleaveHostPort {
  enrouteDetour?: EnrouteJourneyTracker;
  enrouteProposals?: EnrouteProposalController;
  isReflexTransition?: () => boolean;
}

export interface ActivePlanDetourContext {
  journeyId: string;
  travelIndex: number;
  candidateIndex: number;
  candidateStep: PlanStepRecord;
  candidateInvocation: UnknownRecord;
  startedAt: number;
  verdict: Extract<EnrouteDetourVerdict, { eligible: true }>;
}

export type PlanTravelDetourPrep =
  | { kind: 'none' }
  | {
      kind: 'travel';
      journey: EnrouteJourneyRecord;
      detachHook: () => void;
    }
  | {
      kind: 'detour';
      journey: EnrouteJourneyRecord;
      detour: ActivePlanDetourContext;
      checkpoint: PlanStepCheckpoint;
    };

function nowFromEvents(events?: EventLog | null): number {
  return typeof events?.clock === 'function' ? events.clock() : Date.now();
}

function ensurePlanSettledMap(plan: PlanRecord): PlanInterleaveState {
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

function findEligiblePlanDetourCandidate(opts: {
  journey: EnrouteJourneyRecord;
  tracker: EnrouteJourneyTracker;
  plan: PlanRecord;
  job: JobRecord;
  travelIndex: number;
  travelInvocation: UnknownRecord;
  resolveStep: (step: PlanStepRecord) => UnknownRecord;
  host: PlanEnrouteDetourHostPort;
  lease: BodyLease;
}): {
  candidateIndex: number;
  candidateStep: PlanStepRecord;
  verdict: Extract<EnrouteDetourVerdict, { eligible: true }>;
} | null {
  const { journey, tracker, plan, job, travelIndex, travelInvocation, resolveStep, host, lease } = opts;
  if (!tracker.canTakeAnotherDetour(journey)) return null;
  if (travelIndex + 1 >= plan.steps.length) return null;

  const body = host.getBody();
  const currentEpoch = host.getEpoch();
  const worldKey = host.activeWorldKey();
  const dimension = safeBodyDimension(body) ?? journey.dimension;
  const now = nowFromEvents(host.events);
  const profile = host.getProfile?.();
  const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;
  const slotInfo = readInterleaveSlotInfo(body, currentEpoch);
  const settledIds = new Set(Object.keys(plan.interleaveState?.settledSteps ?? {}));
  const completedIds = new Set(plan.outputs.keys());

  for (let k = travelIndex + 1; k < plan.steps.length; k++) {
    const candStep = plan.steps[k];
    if (settledIds.has(candStep.id) || journey.attemptedCandidates.has(candStep.id)) continue;
    let candInv: UnknownRecord;
    try {
      candInv = candStep.mode === 'branch' ? { mode: 'branch' } : resolveStep(candStep);
    } catch {
      continue;
    }
    const mainInvs: UnknownRecord[] = [travelInvocation];
    for (let m = travelIndex + 1; m < k; m++) {
      const mid = plan.steps[m];
      if (mid.mode === 'playbook') mainInvs.push({ playbook: mid.playbook, params: mid.params ?? {} });
    }
    const reservations = collectMainTaskReservations({
      mainInvocations: mainInvs,
      profileMeta,
      inventoryCounts: slotInfo.ok ? slotInfo.counts : {},
    });
    const verdict = evaluateEnrouteDetourCandidate(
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
        journey,
        tracker,
        body,
        arbiter: host.arbiter,
        lease,
        plan,
        job,
        stopLatch: host.stopLatch,
        hasPendingOwnerDirective: host.hasPendingOwnerDirective?.() ?? false,
        isReflexTransition: host.isReflexTransition?.() ?? false,
        currentEpoch,
        worldKey,
        worldProfile: profile,
        dimension,
        now,
        smeltWatch: host.smeltWatch,
        reservedItems: reservations.reservedItems,
        reservedTools: reservations.reservedTools,
        requiredFreeSlots: reservations.requiredFreeSlots,
        completedStepIds: completedIds,
        planStrictOrder: plan.strictOrder === true,
        settledIds,
      },
    );
    if (verdict.eligible) {
      return { candidateIndex: k, candidateStep: candStep, verdict };
    }
  }
  return null;
}

export function preparePlanTravelStep(opts: {
  plan: PlanRecord;
  job: JobRecord;
  index: number;
  step: PlanStepRecord;
  invocation: UnknownRecord;
  resolveStep: (step: PlanStepRecord) => UnknownRecord;
  host: PlanEnrouteDetourHostPort;
  lease: BodyLease;
}): PlanTravelDetourPrep {
  const { plan, job, index, step, invocation, resolveStep, host, lease } = opts;
  const tracker = host.enrouteDetour;
  if (!tracker) return { kind: 'none' };

  const body = host.getBody();
  const profile = host.getProfile?.();
  const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;
  const travelIntent = extractTravelJourneyIntent(invocation, body, profileMeta, job);
  if (!travelIntent) return { kind: 'none' };

  const botPos = safeBodyPos(body) ?? travelIntent.destinationPos;
  const dimension = safeBodyDimension(body) ?? 'overworld';
  const now = nowFromEvents(host.events);
  const journey = tracker.beginOrContinueJourney({
    originPos: botPos,
    destinationPos: travelIntent.destinationPos,
    dimension,
    epoch: host.getEpoch(),
    stopGeneration: host.stopLatch?.stopGeneration ?? 0,
    planId: plan.id,
    travelStepId: step.id,
    travelJobId: job.id,
    urgent: travelIntent.urgent,
    now,
  });

  const match = findEligiblePlanDetourCandidate({
    journey, tracker, plan, job, travelIndex: index, travelInvocation: invocation, resolveStep, host, lease,
  });
  if (match) {
    const startedAt = nowFromEvents(host.events);
    tracker.markDetourStarted(journey.journeyId, {
      candidateId: match.candidateStep.id,
      source: 'plan_step',
      startedAt,
      targetPos: match.verdict.targetPos,
      rejoinPos: match.verdict.rejoinPos,
      estimatedExtraMs: match.verdict.extraTimeMs,
    });
    plan.activeIndex = match.candidateIndex;
    plan.current = match.candidateStep.id;
    const checkpoint: PlanStepCheckpoint = (match.candidateStep.checkpoint = {
      spentEdits: { broken: 0, placed: 0, opened: 0 },
      dispatched: false,
      unresolvedDispatch: false,
      reflexPaused: false,
    });
    job.stepCheckpoint = checkpoint;
    host.events.append('enroute_detour_started', {
      journey_id: journey.journeyId,
      plan_id: plan.id,
      plan_rev: plan.rev,
      job_id: job.id,
      step_id: match.candidateStep.id,
      travel_step_id: step.id,
      original_destination: journey.destinationPos,
      target_pos: match.verdict.targetPos,
      rejoin_pos: match.verdict.rejoinPos,
      estimated_extra_ms: match.verdict.extraTimeMs,
      remaining_budget_ms: match.verdict.remainingBudgetMs,
    });
    return {
      kind: 'detour',
      journey,
      checkpoint,
      detour: {
        journeyId: journey.journeyId,
        travelIndex: index,
        candidateIndex: match.candidateIndex,
        candidateStep: match.candidateStep,
        candidateInvocation: match.verdict.dispatchInvocation,
        startedAt,
        verdict: match.verdict,
      },
    };
  }

  const armedPlan = host.enrouteProposals?.tryPreparePlanArmedDetour({
    journey, plan, job, travelIndex: index, travelStepId: step.id, travelInvocation: invocation, lease,
  });
  if (armedPlan) {
    return {
      kind: 'detour', journey, checkpoint: armedPlan.checkpoint,
      detour: { journeyId: journey.journeyId, travelIndex: index, ...armedPlan },
    };
  }
  host.enrouteProposals?.observeAndMaybePropose({ journey, plan, travelIndex: index });

  let seenReplans = 0;
  const prevHook = lease.onLegBoundary;
  lease.onLegBoundary = (rawInfo: unknown) => {
    const info = asRecord(rawInfo);
    const infoReplans = asNumber(info?.replans) ?? 0;
    if (infoReplans > seenReplans) {
      for (let i = seenReplans; i < infoReplans; i++) {
        tracker.recordReplan(journey.journeyId, asString(info?.reason) ?? 'obstacle_replan', nowFromEvents(host.events));
      }
      seenReplans = infoReplans;
    }
    if (!tracker.canTakeAnotherDetour(journey)) return 'continue';
    const legMatch = findEligiblePlanDetourCandidate({
      journey, tracker, plan, job, travelIndex: index, travelInvocation: invocation, resolveStep, host, lease: { ...lease, write: null },
    });
    if (legMatch) return 'yield_for_detour';
    return host.enrouteProposals?.onTravelLegBoundary({
      journey, travelInvocation: invocation, plan, travelIndex: index, job, lease: { ...lease, write: null },
    }) ?? 'continue';
  };

  return {
    kind: 'travel',
    journey,
    detachHook: () => {
      lease.onLegBoundary = prevHook;
    },
  };
}

export function handlePlanTravelOrDetourResult(opts: {
  plan: PlanRecord;
  job: JobRecord;
  step: PlanStepRecord;
  index: number;
  invocation: UnknownRecord | undefined;
  activeDetour: ActivePlanDetourContext | null;
  travelJourneyId: string | null;
  planRevisedRevBefore?: number;
  verified: boolean;
  result: ActionReceipt;
  fact: { key: string; value: unknown; expect: UnknownRecord } | null;
  effects: string;
  reason: string | undefined;
  checkpoint: PlanStepCheckpoint;
  host: PlanEnrouteDetourHostPort;
}): 'continue' | 'break' | null {
  const {
    plan, job, step, index, invocation, activeDetour, travelJourneyId, planRevisedRevBefore,
    verified, result, fact, effects, reason, checkpoint, host,
  } = opts;
  const tracker = host.enrouteDetour;
  const retObj = asRecord(result.returned);
  const now = nowFromEvents(host.events);

  if (activeDetour && invocation) {
    plan.activeDetourTravelIndex = null;
    const revisedInFlight = planRevisedRevBefore !== undefined && (plan.revisedRev ?? 1) !== planRevisedRevBefore;
    const consumedMs = Math.max(0, now - activeDetour.startedAt);
    const body = host.getBody();
    const unknownOrFenced = Boolean(
      checkpoint.unresolvedDispatch ||
        effects === FX.UNKNOWN ||
        classifyReceipt(result).isUnknown ||
        host.arbiter.dirty ||
        body.hasActiveWriteFence?.() ||
        body.hasPendingMutation?.(),
    );
    if (unknownOrFenced) {
      tracker?.recordDetourResult(activeDetour.journeyId, {
        consumedMs,
        tookDetour: true,
        candidateId: step.id,
        outcome: 'aborted',
        reason: reason ?? 'unconfirmed_effect',
        now,
      });
      plan.effects = FX.UNKNOWN;
      job.planBlocker = buildPlanFailureBlocker({
        plan,
        job,
        step,
        invocation,
        result,
        body,
        currentEpoch: host.getEpoch(),
        unresolved: true,
        effects: FX.UNKNOWN,
        reason: reason ?? 'unconfirmed_effect',
        requiresRevision: true,
        stall: null,
      });
      return 'break';
    }
    if (job.stopping || job.yieldRequested || job.planCancelled || host.stopLatch?.halted) {
      tracker?.recordDetourResult(activeDetour.journeyId, {
        consumedMs,
        tookDetour: true,
        candidateId: step.id,
        outcome: 'aborted',
        reason: job.stopping || host.stopLatch?.halted ? 'stopped' : 'yielded_to_owner',
        now,
      });
      return 'break';
    }

    const progObj = asRecord(result.progress);
    const confirmed = retObj?.confirmedByItem ?? retObj?.confirmed ?? progObj?.confirmed;
    const remaining = asNumber(retObj?.remaining) ?? null;
    const isPartial = retObj?.status === 'partial' || retObj?.status === 'checkpoint' || (remaining !== null && remaining > 0);

    if (!revisedInFlight) {
      plan.retry = activeDetour.travelIndex;
    }

    if (verified && !isPartial) {
      const idReusedInRevisedTail = revisedInFlight && plan.steps.slice(plan.next).some((s) => s.id === step.id);
      if (!idReusedInRevisedTail) {
        const state = ensurePlanSettledMap(plan);
        delete state.partialSteps[step.id];
        state.settledSteps[step.id] = {
          step_id: step.id,
          status: 'completed',
          interleaved: true,
          ...(confirmed !== undefined ? { confirmed } : {}),
          remaining: 0,
          at: now,
        };
        plan.outputs.set(step.id, {
          effects: asString(result.effects) ?? FX.CONFIRMED,
          ...(confirmed !== undefined ? { confirmed } : {}),
          fact,
          enroute_detour: true,
          journey_id: activeDetour.journeyId,
        });
      }
      const updated = tracker?.recordDetourResult(activeDetour.journeyId, {
        consumedMs,
        tookDetour: true,
        candidateId: step.id,
        outcome: 'completed',
        reason: 'completed',
        now,
      });
      host.events.append('enroute_detour_completed', {
        journey_id: activeDetour.journeyId,
        plan_id: plan.id,
        plan_rev: plan.rev,
        job_id: job.id,
        step_id: step.id,
        ...(confirmed !== undefined ? { confirmed } : {}),
        consumed_ms: consumedMs,
        remaining_budget_ms: updated && tracker ? tracker.getRemainingDetourBudgetMs(updated) : 0,
        original_destination: updated?.destinationPos ?? null,
      });
      return 'continue';
    }

    // Safe settle on mid-detour hazard/reflex/condition change without replaying writes or expanding permissions.
    const abortReason = asString(retObj?.reason) ?? reason ?? 'detour_aborted';
    const hazardAbort = abortReason === 'paused_by_reflex' || abortReason === 'active_hazard' || abortReason === 'hostile_threat_nearby';
    const updated = tracker?.recordDetourResult(activeDetour.journeyId, {
      consumedMs,
      tookDetour: true,
      candidateId: step.id,
      outcome: 'aborted',
      reason: abortReason,
      markUrgent: hazardAbort,
      now,
    });
    host.events.append('enroute_detour_aborted', {
      journey_id: activeDetour.journeyId,
      plan_id: plan.id,
      plan_rev: plan.rev,
      job_id: job.id,
      step_id: step.id,
      reason: abortReason,
      safe_settled: true,
      ...(confirmed !== undefined ? { confirmed } : {}),
      ...(remaining !== null ? { remaining } : {}),
      original_destination: updated?.destinationPos ?? null,
    });
    return 'continue';
  }

  if (travelJourneyId) {
    const yieldReason = asString(retObj?.reason) ?? reason;
    if (
      !verified &&
      yieldReason === 'enroute_detour_yield' &&
      !checkpoint.unresolvedDispatch &&
      effects !== FX.UNKNOWN &&
      !classifyReceipt(result).isUnknown &&
      !job.stopping &&
      !job.yieldRequested &&
      !job.planCancelled &&
      !host.stopLatch?.halted
    ) {
      plan.retry = index;
      return 'continue';
    }
    if (verified) {
      tracker?.completeJourney(travelJourneyId, now);
    }
  }

  return null;
}

export function selectNextQueueEntryWithDetour(
  exec: DaemonExecutionState,
  host: PlanEnrouteDetourHostPort,
): QueueDrainSelection {
  const base = selectNextQueueEntryWithInterleave(exec, host);
  if (base.kind !== 'launch' || base.interleaved || base.index !== 0 || exec.jobQueue.length < 2) {
    return base;
  }
  const tracker = host.enrouteDetour;
  if (!tracker) return base;

  const head = base.entry;
  if (head.job.plan || head.invocation.mode !== 'playbook' || head.invocation.playbook !== 'travel') {
    return base;
  }
  const body = host.getBody();
  const profile = host.getProfile?.();
  const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;
  const travelIntent = extractTravelJourneyIntent(head.invocation, body, profileMeta, head.job);
  if (!travelIntent) return base;

  const botPos = safeBodyPos(body) ?? travelIntent.destinationPos;
  const dimension = safeBodyDimension(body) ?? 'overworld';
  const now = nowFromEvents(host.events);
  const journey = tracker.beginOrContinueJourney({
    originPos: botPos,
    destinationPos: travelIntent.destinationPos,
    dimension,
    epoch: host.getEpoch(),
    stopGeneration: host.stopLatch?.stopGeneration ?? 0,
    travelJobId: head.job.id,
    urgent: travelIntent.urgent,
    now,
  });
  if (!tracker.canTakeAnotherDetour(journey)) return base;

  const pick = findEligibleQueuedDetourEntry({
    exec, journey, tracker, headInvocation: head.invocation, host, startIndex: 1,
  });
  if (!pick) return base;

  pick.entry.invocation = pick.verdict.dispatchInvocation;
  pick.entry.job.interleaved = true;
  pick.entry.job.interleaveMeta = {
    enroute_detour: true,
    journey_id: journey.journeyId,
    travel_job_id: head.job.id,
    original_queue_pos: pick.index + 1,
    estimated_extra_ms: pick.verdict.extraTimeMs,
  };
  tracker.markDetourStarted(journey.journeyId, {
    candidateId: pick.entry.job.id,
    source: 'queued_job',
    startedAt: now,
    targetPos: pick.verdict.targetPos,
    rejoinPos: pick.verdict.rejoinPos,
    estimatedExtraMs: pick.verdict.extraTimeMs,
  });
  host.events.append('enroute_detour_started', {
    journey_id: journey.journeyId,
    job_id: pick.entry.job.id,
    travel_job_id: head.job.id,
    original_destination: journey.destinationPos,
    target_pos: pick.verdict.targetPos,
    rejoin_pos: pick.verdict.rejoinPos,
    estimated_extra_ms: pick.verdict.extraTimeMs,
    remaining_budget_ms: pick.verdict.remainingBudgetMs,
  });
  return { kind: 'launch', index: pick.index, entry: pick.entry, interleaved: true };
}

function findEligibleQueuedDetourEntry(opts: {
  exec: DaemonExecutionState;
  journey: EnrouteJourneyRecord;
  tracker: EnrouteJourneyTracker;
  headInvocation: UnknownRecord;
  host: PlanEnrouteDetourHostPort;
  startIndex: number;
  lease?: BodyLease | null;
}): {
  index: number;
  entry: JobQueueEntry;
  verdict: Extract<EnrouteDetourVerdict, { eligible: true }>;
} | null {
  const { exec, journey, tracker, headInvocation, host, startIndex, lease } = opts;
  if (!tracker.canTakeAnotherDetour(journey)) return null;
  const body = host.getBody();
  const currentEpoch = host.getEpoch();
  const worldKey = host.activeWorldKey();
  const dimension = safeBodyDimension(body) ?? journey.dimension;
  const now = nowFromEvents(host.events);
  const profile = host.getProfile?.();
  const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;
  const slotInfo = readInterleaveSlotInfo(body, currentEpoch);

  for (let k = startIndex; k < exec.jobQueue.length; k++) {
    const entry = exec.jobQueue[k];
    if (entry.job.plan || journey.attemptedCandidates.has(entry.job.id)) continue;
    const mainInvs: UnknownRecord[] = [headInvocation];
    for (let j = 0; j < k; j++) {
      const prior = exec.jobQueue[j];
      if (prior && !prior.job.plan) mainInvs.push(prior.invocation);
    }
    const reservations = collectMainTaskReservations({
      mainInvocations: mainInvs,
      profileMeta,
      inventoryCounts: slotInfo.ok ? slotInfo.counts : {},
    });
    const verdict = evaluateEnrouteDetourCandidate(
      {
        id: entry.job.id,
        mode: asString(entry.invocation.mode),
        invocation: entry.invocation,
        strictOrder: entry.job.strictOrder === true,
      },
      {
        journey,
        tracker,
        body,
        arbiter: host.arbiter,
        lease: lease ?? null,
        stopLatch: host.stopLatch,
        hasPendingOwnerDirective: host.hasPendingOwnerDirective?.() ?? false,
        isReflexTransition: host.isReflexTransition?.() ?? false,
        currentEpoch,
        worldKey,
        worldProfile: profile,
        dimension,
        now,
        smeltWatch: host.smeltWatch,
        reservedItems: reservations.reservedItems,
        reservedTools: reservations.reservedTools,
        requiredFreeSlots: reservations.requiredFreeSlots,
      },
    );
    if (verdict.eligible) {
      return { index: k, entry, verdict };
    }
  }
  return null;
}

export interface EnrouteMissionSupervisorPort {
  start: (invocation: UnknownRecord, opts: UnknownRecord) => RunnerJobHandle;
}

export function wrapMissionSupervisorForEnrouteDetour(opts: {
  supervisor: EnrouteMissionSupervisorPort;
  exec: DaemonExecutionState;
  host: PlanEnrouteDetourHostPort & {
    publishQueuedDetourReceipt: (job: JobRecord, result: ActionReceipt) => ActionReceipt;
  };
}): EnrouteMissionSupervisorPort {
  const { supervisor, exec, host } = opts;
  return {
    start(invocation: UnknownRecord, startOpts: UnknownRecord): RunnerJobHandle {
      const tracker = host.enrouteDetour;
      const leaseAtStart = host.arbiter.lease;
      const getActiveJob = (): JobRecord | null =>
        exec.active ?? (leaseAtStart?.jobId ? (exec.jobs.get(leaseAtStart.jobId) ?? null) : null);
      const initialJob = getActiveJob();
      if (!tracker || initialJob?.plan || invocation.mode !== 'playbook' || invocation.playbook !== 'travel') {
        return supervisor.start(invocation, startOpts);
      }
      const body = host.getBody();
      const profile = host.getProfile?.();
      const profileMeta = profile ? (host.getProfileMeta?.(profile) ?? null) : null;
      const travelIntent = extractTravelJourneyIntent(invocation, body, profileMeta, initialJob);
      if (!travelIntent) return supervisor.start(invocation, startOpts);

      const botPos = safeBodyPos(body) ?? travelIntent.destinationPos;
      const dimension = safeBodyDimension(body) ?? 'overworld';
      const travelJobId = initialJob?.id ?? leaseAtStart?.jobId ?? 'travel';
      const journey = tracker.beginOrContinueJourney({
        originPos: botPos,
        destinationPos: travelIntent.destinationPos,
        dimension,
        epoch: host.getEpoch(),
        stopGeneration: host.stopLatch?.stopGeneration ?? 0,
        travelJobId,
        urgent: travelIntent.urgent,
        now: nowFromEvents(host.events),
      });

      let currentInner: RunnerJobHandle | null = null;
      let stopped = false;
      const runLoop = async (): Promise<ActionReceipt> => {
        const lease = (getActiveJob()?.lease as BodyLease | null | undefined) ?? leaseAtStart ?? host.arbiter.lease;
        let seenReplans = 0;
        let lastTravelResult: ActionReceipt = { state: J.OK, effects: FX.CONFIRMED };

        for (let pass = 0; pass < 3; pass++) {
          const curJob = getActiveJob();
          if (stopped || curJob?.stopping || curJob?.yieldRequested || host.stopLatch?.halted) {
            return lastTravelResult;
          }
          if (pass === 0) host.enrouteProposals?.observeAndMaybePropose({ journey, jobQueue: exec.jobQueue });
          const prevHook = lease?.onLegBoundary;
          if (lease) {
            lease.onLegBoundary = (rawInfo: unknown) => {
              const info = asRecord(rawInfo);
              const infoReplans = asNumber(info?.replans) ?? 0;
              if (infoReplans > seenReplans) {
                for (let i = seenReplans; i < infoReplans; i++) {
                  tracker.recordReplan(journey.journeyId, asString(info?.reason) ?? 'obstacle_replan', nowFromEvents(host.events));
                }
                seenReplans = infoReplans;
              }
              if (!tracker.canTakeAnotherDetour(journey)) return 'continue';
              if (exec.jobQueue.length > 0 && findEligibleQueuedDetourEntry({
                exec, journey, tracker, headInvocation: invocation, host, startIndex: 0, lease: { ...lease, write: null },
              })) return 'yield_for_detour';
              return host.enrouteProposals?.onTravelLegBoundary({
                journey, travelInvocation: invocation, job: getActiveJob(), jobQueue: exec.jobQueue, lease: { ...lease, write: null },
              }) ?? 'continue';
            };
          }
          try {
            currentInner = supervisor.start(invocation, startOpts);
            lastTravelResult = await currentInner.done;
          } finally {
            currentInner = null;
            if (lease) lease.onLegBoundary = prevHook;
          }

          const retObj = asRecord(lastTravelResult.returned);
          const yieldReason = asString(retObj?.reason) ?? asString(lastTravelResult.reason);
          const postJob = getActiveJob();
          if (
            yieldReason !== 'enroute_detour_yield' ||
            classifyReceipt(lastTravelResult).isUnknown ||
            lastTravelResult.effects === FX.UNKNOWN ||
            stopped ||
            postJob?.stopping ||
            postJob?.yieldRequested ||
            host.stopLatch?.halted
          ) {
            if (lastTravelResult.state === J.OK && retObj?.reached === true) {
              tracker.completeJourney(journey.journeyId, nowFromEvents(host.events));
            }
            return lastTravelResult;
          }

          const pick = findEligibleQueuedDetourEntry({
            exec, journey, tracker, headInvocation: invocation, host, startIndex: 0, lease: lease ? { ...lease, write: null } : null,
          });
          if (!pick) {
            const consumed = host.enrouteProposals?.tryConsumeArmedDetour({
              journey, travelInvocation: invocation, lease: lease ? { ...lease, write: null } : null,
            });
            if (!consumed) continue;
            const res = await host.enrouteProposals!.runConsumedQueueArmedDetour({
              journey,
              armed: consumed.armed,
              verdict: consumed.verdict,
              travelJobId,
              startDetour: (inv) => supervisor.start(inv, { ...startOpts, enrouteDetour: true, onVerified: undefined }),
              setCurrentInner: (h) => { currentInner = h; },
              isStopped: () => stopped || Boolean(getActiveJob()?.stopping),
              isYielded: () => Boolean(getActiveJob()?.yieldRequested),
            });
            if (res.stopResult) return res.stopResult;
            continue;
          }

          const [entry] = exec.jobQueue.splice(pick.index, 1);
          if (!entry) continue;
          const startedAt = nowFromEvents(host.events);
          entry.job.queued = false;
          entry.job.startedAt = startedAt;
          entry.job.interleaved = true;
          entry.job.interleaveMeta = {
            enroute_detour: true,
            journey_id: journey.journeyId,
            travel_job_id: travelJobId,
            original_queue_pos: pick.index + 1,
            estimated_extra_ms: pick.verdict.extraTimeMs,
          };
          tracker.markDetourStarted(journey.journeyId, {
            candidateId: entry.job.id,
            source: 'queued_job',
            startedAt,
            targetPos: pick.verdict.targetPos,
            rejoinPos: pick.verdict.rejoinPos,
            estimatedExtraMs: pick.verdict.extraTimeMs,
          });
          host.events.append('enroute_detour_started', {
            journey_id: journey.journeyId,
            job_id: entry.job.id,
            travel_job_id: travelJobId,
            original_destination: journey.destinationPos,
            target_pos: pick.verdict.targetPos,
            rejoin_pos: pick.verdict.rejoinPos,
            estimated_extra_ms: pick.verdict.extraTimeMs,
            remaining_budget_ms: pick.verdict.remainingBudgetMs,
          });

          let detourRes: ActionReceipt;
          try {
            currentInner = supervisor.start(pick.verdict.dispatchInvocation, { ...startOpts, enrouteDetour: true, onVerified: undefined });
            detourRes = await currentInner.done;
          } finally {
            currentInner = null;
          }

          const finishedAt = nowFromEvents(host.events);
          const consumedMs = Math.max(0, finishedAt - startedAt);
          const detourUnknown = Boolean(
            detourRes.effects === FX.UNKNOWN ||
              classifyReceipt(detourRes).isUnknown ||
              host.arbiter.dirty ||
              host.getBody().hasActiveWriteFence?.(),
          );
          const detourRet = asRecord(detourRes.returned);
          const afterDetourJob = getActiveJob();
          const detourOk =
            !detourUnknown &&
            !stopped &&
            !afterDetourJob?.stopping &&
            !host.stopLatch?.halted &&
            detourRes.state === J.OK &&
            detourRet?.status === 'ok';

          const updated = tracker.recordDetourResult(journey.journeyId, {
            consumedMs,
            tookDetour: true,
            candidateId: entry.job.id,
            outcome: detourOk ? 'completed' : 'aborted',
            reason: detourOk ? 'completed' : (asString(detourRet?.reason) ?? asString(detourRes.reason) ?? 'aborted'),
            now: finishedAt,
          });
          host.events.append(detourOk ? 'enroute_detour_completed' : 'enroute_detour_aborted', {
            journey_id: journey.journeyId,
            job_id: entry.job.id,
            travel_job_id: travelJobId,
            consumed_ms: consumedMs,
            ...(detourOk ? {} : { safe_settled: !detourUnknown, reason: asString(detourRet?.reason) ?? asString(detourRes.reason) ?? 'aborted' }),
            original_destination: updated?.destinationPos ?? null,
          });
          const published = host.publishQueuedDetourReceipt(entry.job, detourRes);
          entry.doneDeferred.resolve(published);
          if (detourUnknown) {
            return { ...detourRes, effects: FX.UNKNOWN };
          }
          if (stopped || afterDetourJob?.stopping || afterDetourJob?.yieldRequested || host.stopLatch?.halted) {
            return { state: J.STOPPED, effects: FX.CONFIRMED, reason: afterDetourJob?.yieldRequested ? 'owner_query_yield' : 'stopped' };
          }
        }
        return lastTravelResult;
      };

      return {
        done: runLoop(),
        stop: () => {
          stopped = true;
          return currentInner?.stop?.();
        },
        softYield: (y) => currentInner?.softYield?.(y),
      };
    },
  };
}

export function recordQueuedDetourJobFinished(
  job: JobRecord, result: ActionReceipt, tracker: EnrouteJourneyTracker | undefined, events: EventLog,
): void {
  if (!tracker || !job.interleaved || job.plan) return;
  const meta = asRecord(job.interleaveMeta);
  if (meta?.enroute_detour !== true) return;
  const journeyId = asString(meta.journey_id);
  const journey = journeyId ? tracker.getJourney(journeyId) : null;
  if (!journeyId || !journey || journey.activeDetour?.candidateId !== job.id) return;
  const now = nowFromEvents(events), consumedMs = Math.max(0, now - journey.activeDetour.startedAt);
  const retObj = asRecord(result.returned);
  const isOk = result.state === J.OK && result.effects !== FX.UNKNOWN && retObj?.status !== 'partial' && retObj?.status !== 'checkpoint';
  const reason = isOk ? 'completed' : (asString(retObj?.reason) ?? asString(result.reason) ?? 'aborted');
  const updated = tracker.recordDetourResult(journeyId, { consumedMs, tookDetour: true, candidateId: job.id, outcome: isOk ? 'completed' : 'aborted', reason, now });
  events.append(isOk ? 'enroute_detour_completed' : 'enroute_detour_aborted', {
    journey_id: journeyId, job_id: job.id, consumed_ms: consumedMs,
    ...(isOk ? {} : { safe_settled: result.effects !== FX.UNKNOWN, reason }),
    original_destination: updated?.destinationPos ?? null,
  });
}

export function buildActiveDetourSummary(tracker: EnrouteJourneyTracker | undefined): UnknownRecord | null {
  const j = tracker?.getActiveJourney();
  if (!j) return null;
  return {
    journey_id: j.journeyId, destination: { ...j.destinationPos }, dimension: j.dimension,
    detours_taken: j.detoursTaken, max_detours: j.maxDetoursPerJourney,
    remaining_budget_ms: tracker!.getRemainingDetourBudgetMs(j), replans: j.replans,
    ...(j.activeDetour ? { active_candidate_id: j.activeDetour.candidateId } : {}),
  };
}
