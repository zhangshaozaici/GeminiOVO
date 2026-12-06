import { AutonomyStack, StopLatch, AUTONOMY_TIERS as T, FATAL_HAZARDS } from './autonomy-stack.js';
import type {
  AlternateExitLike,
  AnchorInput,
  AnchorKind,
  AutonomyCandidate,
  AutonomyObservation,
  AutonomyObservationBase,
  AutonomyProposal,
  LeashScope,
  Point3DLike,
  ReadinessState,
  ReflexOutcomeInput,
  SectionRevInput,
  SetEpochOptions,
  SetReadinessOptions,
  ThreatSampleLike,
} from './autonomy/types.js';
export { FATAL_HAZARDS };

export interface ReflexSchedulerOptions {
  stopLatch?: StopLatch;
  clock?: () => number;
  worldProfile?: string | null;
  dimension?: string | null;
}

export interface ReflexSchedulerIntent extends AutonomyCandidate {
  epoch?: number | null;
  stopGeneration?: number;
  sampleAt?: number;
  threatSample?: ThreatSampleLike | null;
  pos?: Point3DLike | null;
  dimension?: string | null;
  profile?: string | null;
  waterRegionKey?: string | null;
  alternateExits?: AlternateExitLike[] | null;
  bypassWorkLeash?: boolean;
}

export interface ReflexSchedulerChooseInput {
  survival?: ReflexSchedulerIntent | null;
  task?: ReflexSchedulerIntent | null;
  idle?: ReflexSchedulerIntent | null;
  stopGeneration?: number;
  sampleAt?: number;
  threatSample?: ThreatSampleLike | null;
  pos?: Point3DLike | null;
  dimension?: string | null;
  profile?: string | null;
  sectionRev?: SectionRevInput;
  stateSig?: string | null;
  regionKey?: string | null;
  waterRegionKey?: string | null;
  exitKey?: string | null;
  activeSlotTier?: number | null;
  currentOwnerTier?: number | null;
  activeSlotNonPreemptible?: boolean;
}

type SchedulerObsMap = Map<number, AutonomyCandidate> & AutonomyObservationBase;

const safeMove = (intent: ReflexSchedulerIntent | null | undefined): intent is ReflexSchedulerIntent => {
  if (!intent) return false;
  if (intent.args?.allowDig || intent.args?.allowPlace || intent.args?.allowEdit) return false;
  if ((Number(intent.args?.maxBreak ?? 0)) > 0 || (Number(intent.args?.maxPlace ?? 0)) > 0) return false;
  return intent.id === 'mc.move' && intent.args?.route === 'safe';
};

// Retains the existing choose() envelope while accepting stamped proposals
// from the body. Only the Daemon owns the actual physical lease.
export class ReflexScheduler {
  declare epoch: number | null;
  declare stopLatch: StopLatch;
  declare clock: () => number;
  declare stack: AutonomyStack;

  constructor(epoch: number | null, { stopLatch = new StopLatch(), clock = Date.now, worldProfile = null, dimension = null }: ReflexSchedulerOptions = {}) {
    this.epoch = epoch;
    this.stopLatch = stopLatch;
    this.clock = clock;
    this.stack = new AutonomyStack({ epoch, stopLatch, worldProfile, dimension });
    this.stack.ensureSlotRules();
  }

  get halted() { return this.stopLatch.halted; }
  get stopCount() { return this.stopLatch.stopGeneration; }
  get stopGeneration() { return this.stopCount; }

  readinessState() { return this.stack.readinessState(); }
  setReadinessState(state: ReadinessState | string, opts?: SetReadinessOptions) { return this.stack.setReadinessState(state, opts); }
  snapshot() { return this.stack.snapshot(); }

  setEpoch(epoch: number | null, event?: string | null, opts?: SetEpochOptions) {
    this.epoch = epoch;
    this.stack.setEpoch(epoch, event, opts);
  }

  isCurrent(epoch: number | null, gen: number | undefined) { return epoch === this.epoch && gen === this.stopCount; }

  stop(now = this.clock()) {
    const gen = this.stopLatch.stop(now);
    this.stack.clearReturnIntent();
    return gen;
  }

  setAnchor(kind: AnchorKind | string, anchor: AnchorInput | null | undefined) { return this.stack.setAnchor(kind, anchor); }
  getAnchor(kind: AnchorKind | string) { return this.stack.getAnchor(kind); }
  clearAnchor(kind: AnchorKind | string) { return this.stack.clearAnchor(kind); }
  resolveActiveLeash(opts?: LeashScope) { return this.stack.resolveActiveLeash(opts); }
  evaluatePostThreatReturn(obs?: AutonomyObservation | null) { return this.stack.evaluatePostThreatReturn(obs ?? undefined); }
  recordReflexOutcome(outcome: ReflexOutcomeInput = {}) {
    return this.stack.recordReflexOutcome({ epoch: this.epoch, stopGeneration: this.stopCount, ...outcome });
  }

  choose(epoch: number | null, {
    survival,
    task,
    idle,
    stopGeneration,
    sampleAt,
    threatSample,
    pos,
    dimension,
    profile,
    sectionRev,
    stateSig,
    regionKey,
    waterRegionKey,
    exitKey,
    activeSlotTier,
    currentOwnerTier,
    activeSlotNonPreemptible,
  }: ReflexSchedulerChooseInput = {}): AutonomyProposal | ReflexSchedulerIntent | null {
    const top = survival ?? idle ?? (this.stopLatch.cognitiveAllowed ? task : null);
    const gen = stopGeneration ?? top?.stopGeneration ?? (!this.halted ? this.stopCount : undefined);
    if (!this.isCurrent(epoch, gen)) return null;
    const sample = sampleAt ?? top?.sampleAt ?? (!this.halted ? this.clock() : undefined);
    const allowHaltedCognitive = this.stopLatch.cognitiveAllowed === true && Boolean(task) && !survival;
    if (
      this.halted &&
      !allowHaltedCognitive &&
      (!safeMove(survival) || !FATAL_HAZARDS.has(survival.hazard ?? '') || survival.safeOnly !== true || !Number.isFinite(sample))
    ) {
      return null;
    }

    const obs: SchedulerObsMap = Object.assign(new Map<number, AutonomyCandidate>(), {} as AutonomyObservationBase);
    const add = (intent: ReflexSchedulerIntent | null | undefined, tier: number) => {
      if (!intent) return;
      if ((intent.epoch != null && intent.epoch !== epoch) || (intent.stopGeneration != null && intent.stopGeneration !== gen)) return;
      obs.set(tier, {
        chosen: intent,
        id: intent.id,
        action: intent.action ?? intent.id,
        args: intent.args,
        hazard: intent.hazard,
        safeOnly: intent.safeOnly,
        ...(intent.targetId != null && { targetId: intent.targetId }),
        ...(intent.target != null && { target: intent.target }),
        ...(intent.targetPos != null && { targetPos: intent.targetPos }),
        ...(intent.urgent !== undefined && { urgent: intent.urgent }),
        ...(intent.exitKey !== undefined && { exitKey: intent.exitKey }),
        ...(intent.regionKey !== undefined && { regionKey: intent.regionKey }),
        ...(intent.waterRegionKey !== undefined && { waterRegionKey: intent.waterRegionKey }),
        ...(intent.stateSig !== undefined && { stateSig: intent.stateSig }),
        ...(intent.alternateExits !== undefined && { alternateExits: intent.alternateExits }),
        ...(intent.leashMargin !== undefined && { leashMargin: intent.leashMargin }),
        ...(intent.bypassWorkLeash !== undefined && { bypassWorkLeash: intent.bypassWorkLeash }),
      });
    };

    const resolvedThreatSample = threatSample ?? survival?.threatSample ?? idle?.threatSample ?? null;
    if (resolvedThreatSample) obs.threatSample = resolvedThreatSample;
    const resolvedPos = pos ?? resolvedThreatSample?.pos ?? survival?.pos ?? idle?.pos ?? null;
    if (resolvedPos) obs.pos = resolvedPos;
    const resolvedDim = dimension ?? resolvedThreatSample?.scope?.dimension ?? survival?.dimension ?? idle?.dimension ?? null;
    if (resolvedDim != null) obs.dimension = resolvedDim;
    const resolvedProfile = profile ?? resolvedThreatSample?.scope?.profile ?? survival?.profile ?? idle?.profile ?? null;
    if (resolvedProfile != null) obs.profile = resolvedProfile;
    const resolvedSectionRev = sectionRev ?? resolvedThreatSample?.scope?.sectionRev ?? survival?.sectionRev ?? idle?.sectionRev;
    if (typeof resolvedSectionRev === 'number' || resolvedSectionRev === null) obs.sectionRev = resolvedSectionRev;
    const resolvedStateSig = stateSig ?? survival?.stateSig;
    if (resolvedStateSig !== undefined) obs.stateSig = resolvedStateSig;
    const resolvedRegionKey = regionKey ?? waterRegionKey ?? survival?.regionKey ?? survival?.waterRegionKey;
    if (resolvedRegionKey !== undefined) obs.regionKey = resolvedRegionKey;
    const resolvedExitKey = exitKey ?? survival?.exitKey;
    if (resolvedExitKey !== undefined) obs.exitKey = resolvedExitKey;
    const ownerTier = activeSlotTier ?? currentOwnerTier ?? null;
    if (ownerTier !== null) obs.activeSlotTier = ownerTier;

    add(idle, idle?.tier ?? T.IDLE_AUTONOMY);
    add(task, T.COGNITIVE_TASK);
    add(survival, survival?.tier ?? T.VITAL_ESCAPE);

    const selected = this.stack.evaluate({
      obs,
      epoch,
      stopGeneration: gen,
      sampleAt: sample,
      activeSlotTier: ownerTier,
      activeSlotNonPreemptible,
    });
    if (!selected.accepted) return null;

    const p = selected.proposal;
    if (this.halted && p.tier === T.IDLE_AUTONOMY) return null;
    if (p.escalatedFrom != null || !p.chosen) {
      return {
        epoch: epoch ?? undefined,
        stopGeneration: gen,
        sampleAt: p.sampleAt ?? undefined,
        tier: p.tier,
        id: p.id ?? p.action ?? undefined,
        args: p.args,
        safeOnly: p.safeOnly,
        ...(p.ruleId && { ruleId: p.ruleId }),
        ...(p.targetId != null && { targetId: p.targetId }),
        ...(p.escalationReason && { escalationReason: p.escalationReason }),
        ...(p.anchorKind && { anchorKind: p.anchorKind }),
        ...(p.anchorPos && { anchorPos: p.anchorPos }),
        ...(p.hazard && { hazard: p.hazard }),
        ...(p.exitKey && { exitKey: p.exitKey }),
        ...(p.regionKey && { regionKey: p.regionKey }),
        ...(p.stateSig && { stateSig: p.stateSig }),
      };
    }
    return p.chosen as ReflexSchedulerIntent;
  }
}
