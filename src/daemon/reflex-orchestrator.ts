import {
  AUTONOMY_TIERS,
  CONNECTION_STATES as C,
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  FATAL_HAZARDS,
  isValidPoint,
  normalizeError,
  toCellKey,
  toRegionKey,
} from '../contracts/index.js';
import { BodyPort } from '../body/index.js';
import { REVOKE_REASONS, type ActionArbiter } from './action-arbiter.js';
import { safeBodyDimension, safeBodyPos, safeHandItem, safeSectionRev } from './body-accessors.js';
import { capabilities, classifyCapabilityOutcome, navigationPhases } from './receipt-projector.js';
import type { DaemonRuntimeView } from './daemon-host.js';
import type { FlightRecorder } from './flight-recorder.js';
import type { MetricsTracker } from './metrics-tracker.js';

export interface ReflexOrchestratorHost extends DaemonRuntimeView {
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => any;
  profileHints: (meta?: any) => Record<string, any>;
  getActiveJob: () => any;
  isForegroundReserved: () => boolean;
  arbiter: ActionArbiter;
  stopLatch: any;
  reflex: any;
  metrics: MetricsTracker;
  trace: FlightRecorder;
  ownerChat: any;
  recordPhase: (phase: string, ms: unknown) => void;
  setHandoverSince: (value: number | null) => void;
  setCombatTrack: (track: { lastHand: unknown; swaps: number } | null) => void;
  getCombatTrack: () => { lastHand: unknown; swaps: number } | null;
  finalizeCombatTrack: (track: any, resOrErr?: any, opts?: { checkHand?: boolean }) => void;
  adviseForEvent: (eventType: string, extra?: Record<string, any>) => { id: string; tip: string; src?: string }[] | undefined;
  wakeAdmissionWaiters: () => void;
  cancelJob: (job: any, opts?: { preserveOverlay?: boolean; reason?: string }) => any;
  onReflexDispatch: (payload: any) => void;
}

export class ReflexOrchestrator {
  private readonly host: ReflexOrchestratorHost;
  _activeReflex: { lease: any; settled: Promise<any>; silent: boolean } | null = null;
  _queuedReflex: { intent: any; payload: any } | null = null;
  _reflexTransition: { tier: number; source: string } | null = null;

  constructor(host: ReflexOrchestratorHost) {
    this.host = host;
  }

  autonomyStacks(): any[] {
    const body = this.host.getBody();
    const seen = new Set<any>();
    for (const candidate of [
      this.host.reflex?.stack,
      body?.autonomyAuthority?.stack,
      body?.autonomy,
      body?.driver?.autonomy,
    ]) {
      if (candidate && typeof candidate === 'object' && !seen.has(candidate)) seen.add(candidate);
    }
    return [...seen];
  }

  hasCustomHazardProbe(): boolean {
    const body = this.host.getBody();
    return typeof body?.hasActiveHazard === 'function' && body.hasActiveHazard !== BodyPort.prototype.hasActiveHazard;
  }

  hasCustomResample(): boolean {
    const body = this.host.getBody();
    return typeof body?.resampleReflex === 'function' && body.resampleReflex !== BodyPort.prototype.resampleReflex;
  }

  syncDimension(dimension: unknown): void {
    if (typeof dimension !== 'string' || !dimension.trim()) return;
    const dim = dimension.trim();
    for (const stack of this.autonomyStacks()) {
      if (typeof stack.setDimension === 'function') stack.setDimension(dim);
      else stack._dimension = dim;
    }
  }

  clearWorkAndReturnIntent(
    reason: unknown,
    { clearWork = true, notifyCommand = false }: { clearWork?: boolean; notifyCommand?: boolean } = {},
  ): void {
    const stacks = this.autonomyStacks();
    const wasInProgress = stacks.some((s: any) => s.isReturnInProgress?.() === true);
    if (wasInProgress) this.host.metrics?.recordReturnEvent?.({ event: 'cancelled', reason });
    for (const stack of stacks) {
      if (notifyCommand) stack.notifyNewCommand?.();
      stack.clearReturnIntent?.();
      if (clearWork) stack.clearAnchor?.('work');
    }
  }

  clearAllAnchors(): void {
    for (const stack of this.autonomyStacks()) {
      stack.clearReturnIntent?.();
      stack.clearAnchor?.('work');
      stack.clearAnchor?.('base');
    }
  }

  syncProfileAnchorsAndPolicy(profile: string): void {
    const meta = this.host.getProfileMeta(profile);
    const hints = this.host.profileHints(meta);
    const base = hints.home ?? meta?.baseAnchor ?? meta?.home;
    const body = this.host.getBody();
    const dim = safeBodyDimension(body);
    for (const stack of this.autonomyStacks()) {
      if (typeof stack.setWorldProfile === 'function') stack.setWorldProfile(profile);
      else stack._worldProfile = profile;
      if (dim) {
        if (typeof stack.setDimension === 'function') stack.setDimension(dim);
        else stack._dimension = dim;
      }
      stack.clearReturnIntent?.();
      stack.clearAnchor?.('work');
      if (base) {
        stack.setAnchor?.('base', {
          pos: { x: base.x, y: base.y, z: base.z },
          radius: base.radius ?? 24,
          dimension: base.dimension ?? 'overworld',
          worldProfile: profile,
          source: meta?.home || meta?.baseAnchor ? 'profile' : 'memory',
        });
      } else {
        stack.clearAnchor?.('base');
      }
    }
    body.setAutonomyPolicy?.({
      autoDefend: meta?.autoDefend ?? true,
      ...hints,
      ...(meta?.fallWaterReflex === true && { fallWaterReflex: true }),
      ...(meta?.allowAutoDrop !== undefined && { allowAutoDrop: meta.allowAutoDrop }),
      ...(meta?.keepItems !== undefined && { keepItems: [...meta.keepItems] }),
    });
  }

  setWorkAnchor(
    pos: unknown,
    {
      epoch = this.host.getEpoch(),
      stopGeneration = this.host.stopLatch.stopGeneration,
      dimension = null,
    }: { epoch?: number; stopGeneration?: number; dimension?: string | null } = {},
  ): void {
    if (!isValidPoint(pos)) return;
    const body = this.host.getBody();
    const dim = dimension ?? safeBodyDimension(body);
    const profile = this.host.getProfile();
    const entry = {
      pos: { x: pos.x, y: pos.y, z: pos.z },
      ...(dim && { dimension: dim }),
      ...(profile && { worldProfile: profile }),
      epoch,
      stopGeneration,
      source: 'work',
    };
    for (const stack of this.autonomyStacks()) {
      stack.setAnchor?.('work', entry);
    }
  }

  recordReflexOutcome(entry: any): any {
    const stack = this.host.reflex.stack;
    const body = this.host.getBody();
    // The live adapter can supply receipt-local context, but writes to the same
    // bound stack. Never report to both sinks, especially for preemption.
    const bound =
      body?.autonomyAuthority?.stack === stack ||
      body?.autonomy === stack ||
      body?.driver?.autonomy === stack;
    let report;
    try {
      report = bound && body.recordReflexOutcome
        ? body.recordReflexOutcome(entry)
        : this.host.reflex.recordReflexOutcome(entry);
    } catch {
      return null;
    }
    if (report?.recorded && !entry.preempted) this.host.metrics.recordReflexOutcome(report);
    return report;
  }

  isHaltedEscapeAllowed(intent: any): boolean {
    if (intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) return false;
    if (!FATAL_HAZARDS.has(intent.hazard)) return false;
    if (intent.hazardConfirmed === false || intent.hazardActive === false) return false;
    const body = this.host.getBody();
    if (typeof body?.hasActiveHazard === 'function' && !body.hasActiveHazard(intent.hazard)) return false;
    if (intent.safeOnlyRaw === false) return false;
    if (intent.isTyped && intent.safeOnlyRaw !== true) return false;
    if (
      intent.args?.allowDig ||
      intent.args?.allowPlace ||
      intent.args?.allowEdit ||
      intent.args?.breakBlocks ||
      intent.args?.placeBlocks
    ) {
      return false;
    }
    const maxBreak = intent.args?.maxBreak ?? 0;
    const maxPlace = intent.args?.maxPlace ?? 0;
    if (maxBreak > 0 || maxPlace > 0) return false;
    if (intent.id === 'mc.move') return intent.args?.route === 'safe';
    return false;
  }

  parseReflexProposal(payload: any): any {
    if (!payload || typeof payload !== 'object') return null;
    const unwrapped = payload.proposal && typeof payload.proposal === 'object' ? payload.proposal : payload;
    const epoch = payload.epoch ?? unwrapped.epoch;
    const stopGeneration = payload.stopGeneration ?? unwrapped.stopGeneration;
    const sampleAt = payload.sampleAt !== undefined ? payload.sampleAt : unwrapped.sampleAt;
    if (epoch !== this.host.getEpoch() || this.host.getState() !== C.READY || this.host.arbiter.dirty) return null;
    if (stopGeneration === undefined || stopGeneration === null || stopGeneration !== this.host.stopLatch.stopGeneration) {
      return null;
    }
    if (sampleAt !== undefined && sampleAt !== null) {
      if (typeof sampleAt !== 'number' || !Number.isFinite(sampleAt)) return null;
      if (
        this.host.stopLatch.haltedAt !== null &&
        Number.isFinite(this.host.stopLatch.haltedAt) &&
        sampleAt < this.host.stopLatch.haltedAt
      ) {
        return null;
      }
    }

    const isTyped =
      payload.kind === 'autonomy_proposal' ||
      unwrapped.kind === 'autonomy_proposal' ||
      unwrapped.tier !== undefined ||
      unwrapped.id !== undefined ||
      unwrapped.action !== undefined;
    if (
      isTyped &&
      this.host.stopLatch.halted &&
      Number.isFinite(this.host.stopLatch.haltedAt) &&
      (sampleAt === undefined || sampleAt === null)
    ) {
      return null;
    }
    const src = isTyped ? unwrapped : (payload.survival ?? (this.host.stopLatch.halted ? null : payload.idle));
    if (!src || typeof src !== 'object') return null;

    const id = src.id ?? src.action;
    const tier = isTyped
      ? src.tier
      : (src.tier ?? (payload.survival ? AUTONOMY_TIERS.VITAL_ESCAPE : AUTONOMY_TIERS.IDLE_AUTONOMY));
    const args = src.args ?? {};
    const pick = (key: string, fallback: unknown) =>
      src[key] !== undefined ? src[key] : (payload[key] !== undefined ? payload[key] : fallback);
    const hazard = src.hazard ?? payload.hazard ?? null;
    const safeOnlyRaw = pick('safeOnly', undefined);
    const nonPreemptible = Boolean(src.nonPreemptible ?? payload.nonPreemptible);
    const targetId = src.targetId ?? payload.targetId ?? null;
    const hazardConfirmed = src.hazardConfirmed ?? payload.hazardConfirmed;
    const hazardActive = src.hazardActive ?? payload.hazardActive;
    const urgentRaw = pick('urgent', undefined);
    const alternateExits = src.alternateExits ?? payload.alternateExits;
    const silentRaw = pick('silent', undefined);
    const bypassWorkLeashRaw = pick('bypassWorkLeash', undefined);
    const urgentRetreatRaw = pick('urgentRetreat', undefined);
    const rangedOrigins = src.rangedOrigins ?? payload.rangedOrigins;
    const preferCoverRaw = pick('preferCover', undefined);

    if (typeof id !== 'string' || typeof tier !== 'number' || !Number.isFinite(tier)) return null;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    if (capabilities.get(id)?.kind !== 'write') return null;

    const intent = {
      epoch,
      stopGeneration,
      sampleAt: sampleAt ?? null,
      id,
      args,
      tier,
      hazard,
      safeOnlyRaw,
      nonPreemptible,
      isTyped,
      ...(src.critical === true && { critical: true }),
      silent: id === 'mc.look' && tier === AUTONOMY_TIERS.IDLE_AUTONOMY && silentRaw === true,
      quiet: silentRaw === true,
      ...(typeof urgentRaw === 'boolean' ? { urgent: urgentRaw } : {}),
      ...(bypassWorkLeashRaw !== undefined ? { bypassWorkLeash: Boolean(bypassWorkLeashRaw) } : {}),
      ...(urgentRetreatRaw !== undefined ? { urgentRetreat: Boolean(urgentRetreatRaw) } : {}),
      ...(Array.isArray(rangedOrigins) && rangedOrigins.length ? { rangedOrigins } : {}),
      ...(preferCoverRaw !== undefined ? { preferCover: Boolean(preferCoverRaw) } : {}),
      ...(hazardConfirmed !== undefined ? { hazardConfirmed } : {}),
      ...(hazardActive !== undefined ? { hazardActive } : {}),
      ...(Number.isSafeInteger(targetId) ? { targetId } : {}),
      ...(typeof unwrapped.target === 'string' && { target: unwrapped.target }),
      ...((unwrapped.ruleId ?? payload.ruleId) ? { ruleId: unwrapped.ruleId ?? payload.ruleId } : {}),
      ...((unwrapped.regionKey ?? payload.regionKey) ? { regionKey: unwrapped.regionKey ?? payload.regionKey } : {}),
      ...((unwrapped.waterRegionKey ?? payload.waterRegionKey)
        ? { waterRegionKey: unwrapped.waterRegionKey ?? payload.waterRegionKey }
        : {}),
      ...((unwrapped.exitKey ?? payload.exitKey) ? { exitKey: unwrapped.exitKey ?? payload.exitKey } : {}),
      ...((unwrapped.stateSig ?? payload.stateSig) ? { stateSig: unwrapped.stateSig ?? payload.stateSig } : {}),
      ...((unwrapped.sectionRev ?? payload.sectionRev) !== undefined
        ? { sectionRev: unwrapped.sectionRev ?? payload.sectionRev }
        : {}),
      ...(Array.isArray(alternateExits) ? { alternateExits } : {}),
      ...(isValidPoint(unwrapped.pos ?? payload.pos) ? { pos: { ...(unwrapped.pos ?? payload.pos) } } : {}),
    };
    if (this.host.stopLatch.halted && !this.isHaltedEscapeAllowed(intent)) return null;
    return intent;
  }

  resolveVitalExit(intent: any): any {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    const stack = this.host.reflex?.stack;
    if (!stack?.resolveVitalExit) return intent;
    const body = this.host.getBody();
    return stack.resolveVitalExit(intent, {
      pos: intent.pos ?? safeBodyPos(body),
      sectionRev: intent.sectionRev ?? safeSectionRev(body),
      now: intent.sampleAt ?? Date.now(),
    });
  }

  async verifyVitalEscape(
    intent: any,
    { phase = 'post_handover', allowResample = true }: { phase?: string; allowResample?: boolean } = {},
  ): Promise<any> {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    const body = this.host.getBody();
    let current = intent;
    if (allowResample && this.hasCustomResample()) {
      const fresh = await body.resampleReflex(current, {
        epoch: this.host.getEpoch(),
        stopGeneration: this.host.stopLatch.stopGeneration,
        phase,
      });
      if (!fresh) return null;
      if (typeof fresh === 'object') {
        const parsed = this.parseReflexProposal({
          ...fresh,
          epoch: fresh.epoch ?? this.host.getEpoch(),
          stopGeneration: fresh.stopGeneration ?? current.stopGeneration,
        });
        if (!parsed) return null;
        current = parsed;
      }
    }
    if (current.tier === AUTONOMY_TIERS.VITAL_ESCAPE && (this.host.stopLatch.halted || this.hasCustomHazardProbe())) {
      if (typeof body?.hasActiveHazard === 'function' && !body.hasActiveHazard(current.hazard)) {
        return null;
      }
    }
    return current;
  }

  async resampleThreatResponse(intent: any): Promise<any> {
    const body = this.host.getBody();
    if (typeof body?.resampleReflex === 'function') {
      const fresh = await body.resampleReflex(intent, {
        epoch: this.host.getEpoch(),
        stopGeneration: this.host.stopLatch.stopGeneration,
      });
      if (!fresh) return null;
      if (typeof fresh === 'object') {
        return this.parseReflexProposal({
          ...fresh,
          epoch: fresh.epoch ?? this.host.getEpoch(),
          stopGeneration: fresh.stopGeneration ?? intent.stopGeneration,
        });
      }
    }
    if (intent.targetId != null && typeof body?.nearbyEntities === 'function') {
      const entities = body.nearbyEntities(32);
      if (Array.isArray(entities)) {
        const liveTarget = entities.find((e: any) => e?.id === intent.targetId);
        if (!liveTarget) return null;
        if (liveTarget.pos) return { ...intent, args: { ...intent.args, awayFrom: { ...liveTarget.pos } } };
      }
    }
    return intent;
  }

  enqueueReflex(intent: any, payload: any): void {
    const cur = this._queuedReflex;
    if (
      !cur ||
      intent.tier < cur.intent.tier ||
      (intent.tier === cur.intent.tier && (intent.sampleAt ?? 0) >= (cur.intent.sampleAt ?? 0))
    ) {
      this._queuedReflex = { intent, payload };
    }
  }

  resumePausedLeaseIfIdle(): void {
    const { arbiter } = this.host;
    if (
      arbiter.pausedLease &&
      !this._reflexTransition &&
      !this._queuedReflex &&
      !arbiter.lease &&
      !arbiter.revoking
    ) {
      arbiter.resume(arbiter.pausedLease);
    }
  }

  bodyNeedsAdmissionWait({ yieldCombat = false }: { yieldCombat?: boolean } = {}): boolean {
    const { arbiter } = this.host;
    const lease = arbiter.lease ?? arbiter.pausedLease;
    if (lease?.tier === AUTONOMY_TIERS.COGNITIVE_TASK && lease.jobId !== 'reflex' && lease.priority !== 'idle') {
      throw new ContractError(E.BODY_BUSY, 'Another job owns the body.');
    }
    if (this._reflexTransition || arbiter.revoking) return true;
    if (!lease) return Boolean(this._activeReflex);
    const canYield =
      arbiter.canPreempt(AUTONOMY_TIERS.COGNITIVE_TASK) ||
      lease.priority === 'idle' ||
      (yieldCombat && lease.tier === AUTONOMY_TIERS.COMBAT_DEFENSE && this._activeReflex?.lease === lease);
    if (
      lease === arbiter.lease &&
      canYield &&
      !lease.nonPreemptible &&
      !lease.signal.aborted &&
      !lease.mutationRecord?.hasPendingMutation() &&
      !arbiter.hasActiveWriteFence(lease.mutationRecord)
    ) {
      this.yieldReflexForJob(lease);
    }
    return true;
  }

  yieldReflexForJob(lease: any): void {
    const priorReflex = this._activeReflex;
    const transition = { tier: AUTONOMY_TIERS.COGNITIVE_TASK, source: 'run_script' };
    this._reflexTransition = transition;
    void (async () => {
      try {
        await this.host.arbiter.revoke(lease, { reason: REVOKE_REASONS.PREEMPTED });
        if (priorReflex && priorReflex.lease === lease) await priorReflex.settled;
        const queued = this._queuedReflex;
        this._queuedReflex = null;
        const intent = queued && this.parseReflexProposal(queued.payload);
        if (intent && !(intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent === false)) {
          this._reflexTransition = null;
          this.host.onReflexDispatch(queued.payload);
        }
      } catch {
        // The arbiter quarantines failed cleanup; admission checks report BODY_DIRTY.
      } finally {
        if (this._reflexTransition === transition) this._reflexTransition = null;
        this.host.wakeAdmissionWaiters();
      }
    })();
  }

  // Trusted adapter intents contain capability IDs and JSON, never arbitrary callbacks.
  async runReflex(payload: any = {}): Promise<void> {
    const { arbiter, events, metrics, trace, ownerChat, stopLatch } = this.host;
    let intent = this.parseReflexProposal(payload);
    if (!intent) return;
    if (intent.silent && (this.host.getActiveJob() || this._reflexTransition || arbiter.lease || arbiter.revoking)) {
      return;
    }
    if (
      intent.tier >= AUTONOMY_TIERS.IDLE_AUTONOMY &&
      (this.host.isForegroundReserved() || this._reflexTransition || arbiter.revoking)
    ) {
      return;
    }
    if (intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent !== true && this.host.isForegroundReserved()) {
      return;
    }
    const activeTransition = this._reflexTransition;
    if (activeTransition) {
      if (
        activeTransition.source === 'run_script' &&
        intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
        intent.urgent === false
      ) {
        return;
      }
      if (intent.tier <= activeTransition.tier) {
        this.enqueueReflex(intent, payload);
      }
      return;
    }
    let lease = arbiter.lease;
    const pausedFg = arbiter.pausedLease;
    if (lease) {
      if (lease.signal.aborted) return;
      const preemptsSilentIdle =
        !intent.silent &&
        intent.tier === AUTONOMY_TIERS.IDLE_AUTONOMY &&
        this._activeReflex?.lease === lease &&
        this._activeReflex.silent === true;
      if (!arbiter.canPreempt(intent.tier) && !preemptsSilentIdle) return;
      if (
        lease.tier === AUTONOMY_TIERS.COGNITIVE_TASK &&
        intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
        intent.urgent === false
      ) {
        return;
      }
      if (intent.tier === AUTONOMY_TIERS.VITAL_ESCAPE) {
        intent = await this.verifyVitalEscape(intent, { phase: 'pre_revoke', allowResample: true });
        if (!intent) return;
        const nowTransition = this._reflexTransition;
        if (nowTransition) {
          if (intent.tier <= nowTransition.tier) this.enqueueReflex(intent, { ...payload, ...intent });
          return;
        }
        const currentLease = arbiter.lease;
        if (currentLease !== lease || lease.signal.aborted) {
          if (currentLease === null) {
            lease = null;
          } else if (!currentLease.signal.aborted && arbiter.canPreempt(intent.tier)) {
            lease = currentLease;
          } else if (currentLease.signal.aborted) {
            this.enqueueReflex(intent, { ...payload, ...intent });
            return;
          } else {
            return;
          }
        }
        const resolved = this.resolveVitalExit(intent);
        if (!resolved) {
          metrics.recordBackoffSuppression({ reason: 'vital_exit_backoff' });
          return;
        }
        intent = resolved;
      }
    } else if (pausedFg) {
      if (pausedFg.signal.aborted || !arbiter.canPreempt(intent.tier)) return;
      if (intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent === false) return;
    }
    const initialTier = intent.tier;
    const hadWait = Boolean(lease || arbiter.revoking);
    const activeJob = this.host.getActiveJob();
    const isPauseCandidate =
      lease != null &&
      lease.tier === AUTONOMY_TIERS.COGNITIVE_TASK &&
      activeJob?.lease === lease &&
      intent.tier > AUTONOMY_TIERS.VITAL_ESCAPE &&
      intent.tier < AUTONOMY_TIERS.COGNITIVE_TASK;
    const transition = { tier: intent.tier, source: 'reflex' };
    this._reflexTransition = transition;
    this.host.setHandoverSince(null);
    let own: any;
    try {
      if (lease) {
        const priorReflex = this._activeReflex;
        if (isPauseCandidate) {
          await arbiter.suspend(lease, { reason: REVOKE_REASONS.PREEMPTED });
        } else {
          const curActive = this.host.getActiveJob();
          const cancelsPaused =
            curActive && curActive.lease === arbiter.pausedLease && intent.tier <= AUTONOMY_TIERS.VITAL_ESCAPE;
          if (curActive && (curActive.lease === lease || cancelsPaused)) {
            await this.host.cancelJob(curActive, { reason: REVOKE_REASONS.PREEMPTED });
          } else {
            await arbiter.revoke(lease, { reason: REVOKE_REASONS.PREEMPTED });
          }
          if (priorReflex && priorReflex.lease === lease) await priorReflex.settled;
          await arbiter.waitUntilClear();
        }
      } else if (arbiter.revoking) {
        await arbiter.waitUntilClear();
      }
      const consumeQueuedHigherOrFresher = () => {
        const queued = this._queuedReflex;
        if (!queued) return false;
        this._queuedReflex = null;
        const freshQueued = this.parseReflexProposal(queued.payload);
        if (!freshQueued) return false;
        if (
          !intent ||
          freshQueued.tier < intent.tier ||
          (freshQueued.tier === intent.tier && (freshQueued.sampleAt ?? 0) >= (intent.sampleAt ?? 0))
        ) {
          intent = freshQueued;
          transition.tier = intent.tier;
          return true;
        }
        return false;
      };
      let consumedFromQueue = consumeQueuedHigherOrFresher();
      if (lease && intent?.tier === AUTONOMY_TIERS.THREAT_RESPONSE) {
        intent = await this.resampleThreatResponse(intent);
        for (let hop = 0; hop < 4 && consumeQueuedHigherOrFresher(); hop++) {
          consumedFromQueue = true;
          if (intent?.tier === AUTONOMY_TIERS.THREAT_RESPONSE) {
            intent = await this.resampleThreatResponse(intent);
          }
        }
        if (this._queuedReflex && this._queuedReflex.intent.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) {
          if (consumeQueuedHigherOrFresher()) consumedFromQueue = true;
        }
      }
      if (intent?.tier === AUTONOMY_TIERS.VITAL_ESCAPE && hadWait) {
        const allowPostResample =
          initialTier === AUTONOMY_TIERS.VITAL_ESCAPE || !consumedFromQueue || this.hasCustomHazardProbe();
        intent = await this.verifyVitalEscape(intent, { phase: 'post_handover', allowResample: allowPostResample });
      }
      if (intent?.tier === AUTONOMY_TIERS.VITAL_ESCAPE) {
        const resolved = this.resolveVitalExit(intent);
        if (!resolved) {
          metrics.recordBackoffSuppression({ reason: 'vital_exit_backoff' });
          return;
        }
        intent = resolved;
      }
      const curActive = this.host.getActiveJob();
      if (intent && intent.tier <= AUTONOMY_TIERS.VITAL_ESCAPE && curActive && arbiter.pausedLease === curActive.lease) {
        await this.host.cancelJob(curActive, { reason: REVOKE_REASONS.PREEMPTED });
      }
      if (
        !intent ||
        intent.epoch !== this.host.getEpoch() ||
        intent.stopGeneration !== stopLatch.stopGeneration ||
        this.host.getState() !== C.READY ||
        arbiter.dirty ||
        arbiter.lease ||
        arbiter.revoking ||
        (stopLatch.haltedAt !== null &&
          Number.isFinite(stopLatch.haltedAt) &&
          Number.isFinite(intent.sampleAt) &&
          intent.sampleAt < stopLatch.haltedAt) ||
        (stopLatch.halted && !this.isHaltedEscapeAllowed(intent))
      ) {
        return;
      }
      if (!intent.nonPreemptible && this._queuedReflex && this._queuedReflex.intent.tier < intent.tier) {
        return;
      }
      own = arbiter.acquire('reflex', intent.epoch, intent.tier, {
        nonPreemptible: intent.nonPreemptible,
        action: intent.id,
      });
      own.hazard = intent.hazard;
      own.target = intent.target ?? intent.args.target ?? intent.targetId ?? null;
      this.host.setHandoverSince(null); // Not an uninterrupted wait for the driver.
    } finally {
      const queuedAfter = !own ? this._queuedReflex : null;
      const preemptWithHigher =
        own && !own.nonPreemptible && this._queuedReflex && this._queuedReflex.intent.tier < own.tier
          ? this._queuedReflex
          : null;
      if (!own || preemptWithHigher || (this._queuedReflex && this._queuedReflex.intent.tier >= own.tier)) {
        this._queuedReflex = null;
      }
      if (this._reflexTransition === transition) this._reflexTransition = null;
      if (preemptWithHigher && !arbiter.dirty && this.host.getState() === C.READY) {
        void this.runReflex(preemptWithHigher.payload).catch((err: unknown) => {
          if (preemptWithHigher.payload?.epoch === this.host.getEpoch()) {
            events.append('reflex', { error: normalizeError(err) });
          }
        });
      } else if (queuedAfter && !arbiter.lease && !arbiter.dirty && this.host.getState() === C.READY) {
        void this.runReflex(queuedAfter.payload).catch((err: unknown) => {
          if (queuedAfter.payload?.epoch === this.host.getEpoch()) {
            events.append('reflex', { error: normalizeError(err) });
          }
        });
      }
      if (!own) {
        this.resumePausedLeaseIfIdle();
      }
      this.host.wakeAdmissionWaiters();
    }
    own.priority =
      intent.tier <= AUTONOMY_TIERS.THREAT_RESPONSE
        ? 'survival'
        : intent.tier < AUTONOMY_TIERS.COGNITIVE_TASK
          ? 'autonomy'
          : 'idle';
    const startedAt = Date.now();
    const isReflexEat =
      intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
      (intent.ruleId === 'reflex_eat' ||
        (intent.id === 'mc.use' && intent.args?.via === 'held' && intent.args?.gesture === 'hold' && intent.args?.held !== 'shield'));
    if (isReflexEat) {
      for (const stack of this.autonomyStacks()) {
        stack.beginActiveEat?.({
          startedAt,
          holdMs: intent.args?.holdMs ?? 2100,
          epoch: intent.epoch,
          stopGeneration: intent.stopGeneration,
        });
      }
    }
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const entry = { lease: own, settled, silent: intent.silent };
    this._activeReflex = entry;
    const isReturnProposal =
      intent.id === 'mc.move' &&
      (intent.ruleId === 'post_threat_return' ||
        (intent.tier === AUTONOMY_TIERS.IDLE_AUTONOMY && Boolean(this.host.reflex?.stack?.isReturnInProgress?.())));
    if (isReturnProposal) metrics.recordReturnEvent({ event: 'triggered' });
    const buildOutcome = ({
      res,
      err,
      outcome,
      preempted = false,
    }: { res?: any; err?: any; outcome?: any; preempted?: boolean } = {}) => {
      const now = Date.now();
      const body = this.host.getBody();
      const pos = res?.pos ?? intent.pos ?? safeBodyPos(body);
      const sectionRev = res?.sectionRev ?? intent.sectionRev ?? safeSectionRev(body);
      const normErr = err ? normalizeError(err) : null;
      const threw = Boolean(err);
      const status =
        res?.status ??
        (threw
          ? normErr!.code === E.TIMEOUT
            ? 'timeout'
            : normErr!.code === E.INTERRUPTED
              ? 'interrupted'
              : 'error'
          : outcome?.blocked
            ? 'blocked'
            : outcome?.unconfirmed
              ? 'unconfirmed'
              : outcome?.partial
                ? 'partial'
                : outcome?.knownRejected
                  ? 'blocked'
                  : 'ok');
      const reason =
        res?.reason ??
        (threw
          ? normErr!.message || normErr!.code || 'error'
          : outcome?.blocked
            ? 'blocked'
            : outcome?.unconfirmed
              ? 'unconfirmed'
              : outcome?.knownRejected
                ? 'rejected'
                : null);
      const exitKey = intent.exitKey ?? res?.exitKey ?? toCellKey(intent.args?.to ?? intent.args) ?? 'none';
      const regionKey =
        intent.regionKey ??
        intent.waterRegionKey ??
        res?.regionKey ??
        res?.waterRegionKey ??
        toRegionKey(pos) ??
        'unknown';
      const stateSig = intent.stateSig ?? res?.stateSig ?? `rev:${sectionRev}`;
      return {
        action: intent.id,
        id: intent.id,
        tier: intent.tier,
        status,
        reason,
        hazard: intent.hazard ?? res?.hazard ?? null,
        exitKey,
        regionKey,
        stateSig,
        threw,
        ...(preempted && { preempted: true }),
        now,
        at: now,
        epoch: intent.epoch,
        stopGeneration: intent.stopGeneration,
        args: intent.args,
        ...(intent.targetId != null && { targetId: intent.targetId }),
        ...(intent.ruleId != null && { ruleId: intent.ruleId }),
        ...(pos && { pos }),
        sectionRev,
        ...(res !== undefined && { result: res }),
        ...(normErr && { error: normErr }),
      };
    };
    const reflexHazard = intent.hazard ?? null;
    const reflexTarget = intent.target ?? intent.args?.target ?? (intent.targetId != null ? intent.targetId : null);
    const reflexCombatTrack = intent.id === 'mc.attack' ? { lastHand: safeHandItem(this.host.getBody()), swaps: 0 } : null;
    if (reflexCombatTrack) this.host.setCombatTrack(reflexCombatTrack);
    const fatal = intent.tier === AUTONOMY_TIERS.VITAL_ESCAPE && (intent.critical || FATAL_HAZARDS.has(reflexHazard));
    if (fatal) {
      const advisories = this.host.adviseForEvent('vital_emergency', {
        hazard: reflexHazard,
        mob: typeof reflexTarget === 'string' ? reflexTarget : null,
      });
      events.append(
        'vital_emergency',
        {
          action: intent.id,
          hazard: reflexHazard,
          ...(advisories ? { advisories } : {}),
        },
        { attentionOnly: true },
      );
    }
    let remark = null;
    const hardCapMs =
      intent.tier === AUTONOMY_TIERS.VITAL_ESCAPE
        ? Math.max(2000, (Number.isFinite(intent.args?.timeoutMs) ? intent.args.timeoutMs : 4000) + 1500)
        : null;
    const hardWatchdog =
      hardCapMs != null
        ? setTimeout(() => {
            if (!own.signal.aborted) {
              arbiter.revoke(own, { reason: REVOKE_REASONS.TIMEOUT }).catch(() => {});
            }
          }, hardCapMs)
        : null;
    try {
      const res = await arbiter.execute(own, true, (ctx: any) =>
        this.host.getBody().execute(intent.id, intent.args, {
          ...ctx,
          ...this.host.profileHints(),
          stopGeneration: intent.stopGeneration,
          isReflex: true,
          ...(intent.hazard ? { reflexHazard: intent.hazard } : {}),
          ...(intent.exitKey ? { reflexExitKey: intent.exitKey } : {}),
          ...(intent.targetId != null && { targetId: intent.targetId }),
          ...(intent.bypassWorkLeash === true ? { bypassWorkLeash: true } : {}),
          ...(intent.urgentRetreat === true ? { urgentRetreat: true } : {}),
          ...(Array.isArray(intent.rangedOrigins) && intent.rangedOrigins.length ? { rangedOrigins: intent.rangedOrigins } : {}),
          ...(intent.preferCover === true ? { preferCover: true } : {}),
          recordPhase: this.host.recordPhase,
        }),
      );
      if (hardWatchdog) clearTimeout(hardWatchdog);
      this.host.finalizeCombatTrack(reflexCombatTrack, res);
      for (const [phase, ms] of Object.entries(navigationPhases(res?.timing))) this.host.recordPhase(phase, ms);
      if (intent.id === 'mc.move') {
        metrics.recordNavigationDiagnostics({ reason: res?.reason, diagnosis: res?.diagnosis });
      }
      const outcome = classifyCapabilityOutcome(res);
      const progress = res?.vitalOutcome === 'progress' || res?.status === 'progress' || res?.ascentProgress === true;
      const noOp = res?.vitalOutcome === 'no_op';
      const partial = Boolean(outcome?.partial && res?.status !== 'blocked');
      const failedBreach = res?.postBreakVerification?.breathRecovered === false;
      const ok = !failedBreach && !outcome?.unconfirmed && !outcome?.knownRejected && (noOp || progress || partial || !outcome?.blocked);
      const wasPreempted = !ok && own.revokeReason === REVOKE_REASONS.PREEMPTED;
      this.recordReflexOutcome(buildOutcome({ res, outcome, preempted: wasPreempted }));
      const reflexDurationMs = Date.now() - startedAt;
      const reflexOutcomeCode = outcome?.unconfirmed
        ? 'UNCONFIRMED'
        : outcome?.knownRejected
          ? 'REJECTED'
          : failedBreach
            ? 'NO_ESCAPE'
            : noOp
              ? 'NO_OP'
              : progress
                ? 'PROGRESS'
                : partial
                  ? 'PARTIAL'
                  : outcome?.blocked
                    ? 'BLOCKED'
                    : null;
      metrics.recordReflex({
        action: intent.id,
        tier: intent.tier,
        silent: intent.silent,
        ok,
        threw: false,
        outcome: reflexOutcomeCode,
        durationMs: reflexDurationMs,
        preempted: wasPreempted,
      });
      trace.record({
        cat: 'reflex',
        event: intent.id,
        level: outcome?.unconfirmed ? 'error' : !ok ? 'warn' : 'info',
        ms: reflexDurationMs,
        ok,
        reason: reflexOutcomeCode ?? (typeof res?.reason === 'string' ? res.reason : null),
        urgent: Boolean(outcome?.unconfirmed),
        detail: {
          tier: intent.tier,
          ...(intent.hazard ? { hazard: intent.hazard } : {}),
          ...(wasPreempted ? { preempted: true } : {}),
        },
      });
      if (!intent.silent) {
        const finalHazard = res?.hazard ?? reflexHazard;
        const finalTarget = typeof res?.target === 'string' ? res.target : reflexTarget;
        const outcomeLabel = outcome?.unconfirmed
          ? 'unconfirmed'
          : failedBreach
            ? 'blocked'
            : noOp
              ? 'no_op'
              : progress
                ? 'progress'
                : outcome?.blocked && !partial
                  ? 'blocked'
                  : outcome?.partial
                    ? 'partial'
                    : typeof res?.status === 'string'
                      ? res.status
                      : outcome?.knownRejected
                        ? 'blocked'
                        : 'ok';
        events.append('reflex', {
          action: intent.id,
          tier: intent.tier,
          ...(finalHazard ? { hazard: finalHazard } : {}),
          ...(finalTarget != null ? { target: finalTarget } : {}),
          outcome: outcomeLabel,
        });
        if (ok && res?.effects === FX.CONFIRMED && !intent.quiet) {
          if (intent.id === 'mc.attack' && res.killed === true) {
            remark = { target: finalTarget, killed: true, killCredit: res.killCredit, episode: intent.targetId ?? startedAt };
          } else if (fatal && (res.vitalOutcome === 'escaped' || res.postBreakVerification?.breathRecovered === true)) {
            remark = { target: finalHazard, escaped: true, episode: startedAt };
          }
        }
      }
    } catch (err) {
      this.host.finalizeCombatTrack(reflexCombatTrack, err);
      const normErr = normalizeError(err);
      const wasPreempted = own.revokeReason === REVOKE_REASONS.PREEMPTED;
      const preemptedSilent = Boolean(intent.silent && (own.signal.aborted || arbiter.lease !== own));
      if (preemptedSilent || wasPreempted) {
        metrics.recordReflex({
          action: intent.id,
          tier: intent.tier,
          silent: Boolean(intent.silent),
          ok: preemptedSilent,
          threw: false,
          ...(wasPreempted && !preemptedSilent ? { errorCode: normErr.code } : {}),
          outcome: 'preempted',
          durationMs: Date.now() - startedAt,
          preempted: true,
        });
        trace.record({
          cat: 'reflex',
          event: intent.id,
          level: 'warn',
          ms: Date.now() - startedAt,
          ok: preemptedSilent,
          reason: 'preempted',
          detail: { tier: intent.tier, preempted: true },
        });
        if (!preemptedSilent) {
          this.recordReflexOutcome(buildOutcome({ err, preempted: true }));
        }
      } else {
        this.recordReflexOutcome(buildOutcome({ err, preempted: false }));
        metrics.recordReflex({
          action: intent.id,
          tier: intent.tier,
          silent: intent.silent,
          ok: false,
          threw: true,
          errorCode: normErr.code,
          durationMs: Date.now() - startedAt,
          preempted: false,
        });
        trace.record({
          cat: 'reflex',
          event: intent.id,
          level: 'error',
          ms: Date.now() - startedAt,
          ok: false,
          reason: normErr.code,
          detail: { tier: intent.tier, message: normErr.message },
        });
      }
      const revokeOpts = own.revokeReason ? { reason: own.revokeReason } : undefined;
      if (intent.silent) await arbiter.revoke(own, revokeOpts).catch(() => {}); // Quarantine still applies on failed cleanup.
      else {
        await arbiter.revoke(own, revokeOpts);
        throw err;
      }
    } finally {
      if (hardWatchdog) clearTimeout(hardWatchdog);
      if (isReflexEat) {
        for (const stack of this.autonomyStacks()) {
          stack.clearActiveEat?.();
        }
      }
      if (reflexCombatTrack && this.host.getCombatTrack() === reflexCombatTrack) this.host.setCombatTrack(null);
      arbiter.release(own);
      if (this._activeReflex === entry) this._activeReflex = null;
      resolveSettled();
      this.host.wakeAdmissionWaiters();
      const remainingQueued =
        !this._reflexTransition && !arbiter.lease && !arbiter.revoking && !arbiter.dirty && this.host.getState() === C.READY
          ? this._queuedReflex
          : null;
      if (remainingQueued) {
        this._queuedReflex = null;
        void this.runReflex(remainingQueued.payload).catch((err: unknown) => {
          if (remainingQueued.payload?.epoch === this.host.getEpoch()) {
            events.append('reflex', { error: normalizeError(err) });
          }
        });
      }
      this.resumePausedLeaseIfIdle();
      if (remark && this.host.getEpoch() === intent.epoch) ownerChat.handlePostCombat(remark);
      if (intent.id === 'mc.move' && this.host.getEpoch() === intent.epoch && this.host.getState() === C.READY) {
        try {
          ownerChat.observeCurrentBiome();
        } catch {}
      }
    }
  }
}
