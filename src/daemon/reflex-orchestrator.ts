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
import { REVOKE_REASONS, type ActionArbiter, type BodyLease, type BodyWriteContext } from './action-arbiter.js';
import { safeBodyDimension, safeBodyPos, safeHandItem, safeSectionRev } from './body-accessors.js';
import { capabilities, classifyCapabilityOutcome, navigationPhases } from './receipt-projector.js';
import type { DaemonRuntimeView } from './daemon-host.js';
import type { FlightRecorder } from './flight-recorder.js';
import type { MetricsTracker } from './metrics-tracker.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type AutonomyStackLike,
  type CombatTrack,
  type JobRecord,
  type Point3,
  type ProfileMetaLike,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

export interface ReflexIntent {
  epoch: number;
  stopGeneration: number;
  sampleAt: number | null;
  id: string;
  args: UnknownRecord;
  tier: number;
  hazard: string | null;
  safeOnlyRaw: unknown;
  nonPreemptible: boolean;
  isTyped: boolean;
  critical?: boolean;
  silent: boolean;
  quiet: boolean;
  urgent?: boolean;
  threatLevel?: string;
  bypassWorkLeash?: boolean;
  urgentRetreat?: boolean;
  rangedOrigins?: unknown[];
  preferCover?: boolean;
  hazardConfirmed?: unknown;
  hazardActive?: unknown;
  targetId?: number;
  target?: string;
  ruleId?: unknown;
  regionKey?: string;
  waterRegionKey?: string;
  exitKey?: string;
  stateSig?: string;
  sectionRev?: number;
  alternateExits?: unknown[];
  pos?: Point3;
  [key: string]: unknown;
}

export interface ReflexSchedulerPort {
  stack?: AutonomyStackLike | null;
  recordReflexOutcome(entry: UnknownRecord): UnknownRecord | null;
}

export interface ReflexOwnerChatPort {
  handlePostCombat: (remark: UnknownRecord) => void;
  observeCurrentBiome: () => void;
  handleLowHpClutch?: (input?: { health?: unknown; source?: unknown }) => void;
  flushDeferredMoment?: () => void;
}

export interface ReflexOrchestratorHost extends DaemonRuntimeView {
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  profileHints: (meta?: ProfileMetaLike | null) => UnknownRecord;
  syncWorldProtection?: (profile: string) => void;
  getActiveJob: () => JobRecord | null;
  isForegroundReserved: () => boolean;
  arbiter: ActionArbiter;
  stopLatch: StopLatchLike;
  reflex: ReflexSchedulerPort;
  metrics: MetricsTracker;
  trace: FlightRecorder;
  ownerChat: ReflexOwnerChatPort;
  recordPhase: (phase: string, ms: unknown) => void;
  setHandoverSince: (value: number | null) => void;
  setCombatTrack: (track: CombatTrack | null) => void;
  getCombatTrack: () => CombatTrack | null;
  finalizeCombatTrack: (track: CombatTrack | null, resOrErr?: unknown, opts?: { checkHand?: boolean }) => void;
  wakeAdmissionWaiters: () => void;
  cancelJob: (job: JobRecord, opts?: { preserveOverlay?: boolean; reason?: string }) => Promise<unknown> | unknown;
  onReflexDispatch: (payload: UnknownRecord) => void;
}

const NON_FATAL_SUSPEND_COOLDOWN_MS = 1500;

/** Strict unidirectional priority: Tier 30 combat may ONLY be preempted by Tier 10 fatal hazards. */
function canPreemptTier(incomingTier: number, activeTier: number): boolean {
  if (activeTier === AUTONOMY_TIERS.COMBAT_DEFENSE && incomingTier > AUTONOMY_TIERS.VITAL_ESCAPE) {
    return false;
  }
  return incomingTier < activeTier;
}

function canQueueOverTransition(incomingTier: number, transitionTier: number): boolean {
  if (transitionTier === AUTONOMY_TIERS.COMBAT_DEFENSE && incomingTier > AUTONOMY_TIERS.VITAL_ESCAPE) {
    return false;
  }
  return incomingTier <= transitionTier;
}

export class ReflexOrchestrator {
  private readonly host: ReflexOrchestratorHost;
  _activeReflex: { lease: BodyLease; settled: Promise<void>; silent: boolean; urgent?: boolean } | null = null;
  _queuedReflex: { intent: ReflexIntent; payload: UnknownRecord } | null = null;
  _reflexTransition: { tier: number; source: string } | null = null;
  _lastNonFatalSuspendAt = 0;
  _lastNonFatalSuspendEpoch: number | null = null;
  _lastNonFatalSuspendJobId: string | null = null;
  _lastNonFatalSuspendTargetId: unknown = null;
  _recentSuspendTargetIds = new Set<unknown>();

  constructor(host: ReflexOrchestratorHost) {
    this.host = host;
  }

  autonomyStacks(): AutonomyStackLike[] {
    const body = this.host.getBody();
    const seen = new Set<AutonomyStackLike>();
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
    _reason: unknown,
    { clearWork = true, notifyCommand = false }: { clearWork?: boolean; notifyCommand?: boolean } = {},
  ): void {
    const stacks = this.autonomyStacks();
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
    const base = asRecord(hints.home ?? meta?.baseAnchor ?? meta?.home);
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
      if (base && isValidPoint(base)) {
        stack.setAnchor?.('base', {
          pos: { x: base.x, y: base.y, z: base.z },
          radius: asNumber(base.radius) ?? 24,
          dimension: asString(base.dimension) ?? 'overworld',
          worldProfile: profile,
          source: meta?.home || meta?.baseAnchor ? 'profile' : 'memory',
        });
      } else {
        stack.clearAnchor?.('base');
      }
    }
    this.host.syncWorldProtection?.(profile);
    body.setAutonomyPolicy?.({
      autoDefend: meta?.autoDefend ?? true,
      ...hints,
      fallWaterReflex: meta?.fallWaterReflex ?? true,
      ...(meta?.allowAutoDrop !== undefined ? { allowAutoDrop: meta.allowAutoDrop } : {}),
      ...(meta?.keepItems !== undefined ? { keepItems: [...meta.keepItems] } : {}),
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

  recordReflexOutcome(entry: UnknownRecord): UnknownRecord | null {
    const stack = this.host.reflex.stack;
    const body = this.host.getBody();
    // The live adapter can supply receipt-local context, but writes to the same
    // bound stack. Never report to both sinks, especially for preemption.
    const bound =
      body?.autonomyAuthority?.stack === stack ||
      body?.autonomy === stack ||
      body?.driver?.autonomy === stack;
    let report: UnknownRecord | null;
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

  isHaltedEscapeAllowed(intent: ReflexIntent): boolean {
    if (intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) return false;
    if (!intent.hazard || !FATAL_HAZARDS.has(intent.hazard)) return false;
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
    const maxBreak = asNumber(intent.args?.maxBreak) ?? 0;
    const maxPlace = asNumber(intent.args?.maxPlace) ?? 0;
    if (maxBreak > 0 || maxPlace > 0) return false;
    if (intent.id === 'mc.move') return intent.args?.route === 'safe';
    return false;
  }

  parseReflexProposal(rawPayload: unknown): ReflexIntent | null {
    const payload = asRecord(rawPayload);
    if (!payload) return null;
    const unwrapped = asRecord(payload.proposal) ?? payload;
    const epoch = asNumber(payload.epoch ?? unwrapped.epoch);
    const stopGeneration = asNumber(payload.stopGeneration ?? unwrapped.stopGeneration);
    const sampleAtRaw = payload.sampleAt !== undefined ? payload.sampleAt : unwrapped.sampleAt;
    if (epoch === undefined || epoch !== this.host.getEpoch() || this.host.getState() !== C.READY || this.host.arbiter.dirty) return null;
    if (stopGeneration === undefined || stopGeneration !== this.host.stopLatch.stopGeneration) {
      return null;
    }
    let sampleAt: number | null = null;
    if (sampleAtRaw !== undefined && sampleAtRaw !== null) {
      if (typeof sampleAtRaw !== 'number' || !Number.isFinite(sampleAtRaw)) return null;
      sampleAt = sampleAtRaw;
      const haltedAt = this.host.stopLatch.haltedAt;
      if (haltedAt !== null && haltedAt !== undefined && Number.isFinite(haltedAt) && sampleAt < haltedAt) {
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
      typeof this.host.stopLatch.haltedAt === 'number' &&
      Number.isFinite(this.host.stopLatch.haltedAt) &&
      sampleAt === null
    ) {
      return null;
    }
    const src = asRecord(isTyped ? unwrapped : (payload.survival ?? (this.host.stopLatch.halted ? null : payload.idle)));
    if (!src) return null;

    const id = src.id ?? src.action;
    const tier = isTyped
      ? src.tier
      : (src.tier ?? (payload.survival ? AUTONOMY_TIERS.VITAL_ESCAPE : AUTONOMY_TIERS.IDLE_AUTONOMY));
    const args = asRecord(src.args ?? {});
    const pick = (key: string, fallback: unknown) =>
      src[key] !== undefined ? src[key] : (payload[key] !== undefined ? payload[key] : fallback);
    const hazard = asString(src.hazard ?? payload.hazard) ?? null;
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
    if (!args) return null;
    if (capabilities.get(id)?.kind !== 'write') return null;
    // Tier 10 VITAL_ESCAPE only permits true fatal hazards (lava/fire/suffocation/drowning/fall).
    if (tier === AUTONOMY_TIERS.VITAL_ESCAPE && (!hazard || (!FATAL_HAZARDS.has(hazard) && hazard !== 'fall'))) return null;
    // Tier 60 IDLE_AUTONOMY never initiates movement reflexes (idle_pickup / post_threat_return).
    const rawRuleId = unwrapped.ruleId ?? payload.ruleId;
    if (
      tier === AUTONOMY_TIERS.IDLE_AUTONOMY &&
      (id === 'mc.move' || rawRuleId === 'idle_pickup' || rawRuleId === 'post_threat_return')
    ) {
      return null;
    }

    const posCandidate = unwrapped.pos ?? payload.pos;
    const reason = asString(unwrapped.reason ?? payload.reason);
    const regionKey = asString(unwrapped.regionKey ?? payload.regionKey);
    const waterRegionKey = asString(unwrapped.waterRegionKey ?? payload.waterRegionKey);
    const exitKey = asString(unwrapped.exitKey ?? payload.exitKey);
    const stateSig = asString(unwrapped.stateSig ?? payload.stateSig);
    const sectionRev = asNumber(unwrapped.sectionRev ?? payload.sectionRev);

    const intent: ReflexIntent = {
      epoch,
      stopGeneration,
      sampleAt,
      id,
      args,
      tier,
      hazard,
      safeOnlyRaw,
      nonPreemptible,
      isTyped,
      ...(src.critical === true ? { critical: true } : {}),
      silent: id === 'mc.look' && tier === AUTONOMY_TIERS.IDLE_AUTONOMY && silentRaw === true,
      quiet: silentRaw === true,
      ...(typeof urgentRaw === 'boolean' ? { urgent: urgentRaw } : {}),
      ...(bypassWorkLeashRaw !== undefined ? { bypassWorkLeash: Boolean(bypassWorkLeashRaw) } : {}),
      ...(urgentRetreatRaw !== undefined ? { urgentRetreat: Boolean(urgentRetreatRaw) } : {}),
      ...(Array.isArray(rangedOrigins) && rangedOrigins.length ? { rangedOrigins } : {}),
      ...(preferCoverRaw !== undefined ? { preferCover: Boolean(preferCoverRaw) } : {}),
      ...(hazardConfirmed !== undefined ? { hazardConfirmed } : {}),
      ...(hazardActive !== undefined ? { hazardActive } : {}),
      ...(typeof targetId === 'number' && Number.isSafeInteger(targetId) ? { targetId } : {}),
      ...(typeof unwrapped.target === 'string' ? { target: unwrapped.target } : {}),
      ...(reason ? { reason } : {}),
      ...((unwrapped.ruleId ?? payload.ruleId) ? { ruleId: unwrapped.ruleId ?? payload.ruleId } : {}),
      ...(regionKey ? { regionKey } : {}),
      ...(waterRegionKey ? { waterRegionKey } : {}),
      ...(exitKey ? { exitKey } : {}),
      ...(stateSig ? { stateSig } : {}),
      ...(sectionRev !== undefined ? { sectionRev } : {}),
      ...(Array.isArray(alternateExits) ? { alternateExits } : {}),
      ...(isValidPoint(posCandidate) ? { pos: { x: posCandidate.x, y: posCandidate.y, z: posCandidate.z } } : {}),
    };
    if (this.host.stopLatch.halted && !this.isHaltedEscapeAllowed(intent)) return null;
    return intent;
  }

  resolveVitalExit(intent: ReflexIntent | null): ReflexIntent | null {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    const stack = this.host.reflex?.stack;
    if (!stack?.resolveVitalExit) return intent;
    const body = this.host.getBody();
    const resolved = stack.resolveVitalExit(intent, {
      pos: intent.pos ?? safeBodyPos(body),
      sectionRev: intent.sectionRev ?? safeSectionRev(body),
      now: intent.sampleAt ?? Date.now(),
    });
    return resolved as ReflexIntent | null;
  }

  async verifyVitalEscape(
    intent: ReflexIntent | null,
    { phase = 'post_handover', allowResample = true }: { phase?: string; allowResample?: boolean } = {},
  ): Promise<ReflexIntent | null> {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) return intent;
    const body = this.host.getBody();
    let current: ReflexIntent = intent;
    if (allowResample && this.hasCustomResample() && typeof body.resampleReflex === 'function') {
      const fresh = await body.resampleReflex(current, {
        epoch: this.host.getEpoch(),
        stopGeneration: this.host.stopLatch.stopGeneration,
        phase,
      });
      if (!fresh) return null;
      const freshObj = asRecord(fresh);
      if (freshObj) {
        const parsed = this.parseReflexProposal({
          ...freshObj,
          epoch: freshObj.epoch ?? this.host.getEpoch(),
          stopGeneration: freshObj.stopGeneration ?? current.stopGeneration,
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

  async resampleThreatResponse(intent: ReflexIntent): Promise<ReflexIntent | null> {
    const body = this.host.getBody();
    if (typeof body?.resampleReflex === 'function') {
      const fresh = await body.resampleReflex(intent, {
        epoch: this.host.getEpoch(),
        stopGeneration: this.host.stopLatch.stopGeneration,
      });
      if (!fresh) return null;
      const freshObj = asRecord(fresh);
      if (freshObj) {
        return this.parseReflexProposal({
          ...freshObj,
          epoch: freshObj.epoch ?? this.host.getEpoch(),
          stopGeneration: freshObj.stopGeneration ?? intent.stopGeneration,
        });
      }
    }
    if (intent.targetId != null && typeof body?.nearbyEntities === 'function') {
      const entities = body.nearbyEntities(32);
      if (Array.isArray(entities)) {
        const liveTarget = entities.find((e) => e?.id === intent.targetId);
        if (!liveTarget) return null;
        if (liveTarget.pos) return { ...intent, args: { ...intent.args, awayFrom: { ...liveTarget.pos } } };
      }
    }
    return intent;
  }

  enqueueReflex(intent: ReflexIntent, payload: UnknownRecord): void {
    const cur = this._queuedReflex;
    if (
      !cur ||
      intent.tier < cur.intent.tier ||
      (intent.tier === cur.intent.tier && (intent.sampleAt ?? 0) >= (cur.intent.sampleAt ?? 0))
    ) {
      this._queuedReflex = { intent, payload };
    }
  }

  resumePausedLeaseIfIdle({ skipCooldown = false, targetId = null }: { skipCooldown?: boolean; targetId?: unknown } = {}): void {
    const { arbiter } = this.host;
    if (arbiter.dirty && arbiter.pausedLease && !arbiter.lease && !arbiter.revoking) {
      this._queuedReflex = null;
      arbiter.resume(arbiter.pausedLease);
      return;
    }
    if (
      arbiter.pausedLease &&
      !this._reflexTransition &&
      !this._queuedReflex &&
      !arbiter.lease &&
      !arbiter.revoking
    ) {
      if (!skipCooldown) {
        this._lastNonFatalSuspendAt = Date.now();
        this._lastNonFatalSuspendEpoch = arbiter.pausedLease.epoch;
        this._lastNonFatalSuspendJobId = arbiter.pausedLease.jobId;
        this._lastNonFatalSuspendTargetId = targetId;
        if (targetId != null) this._recentSuspendTargetIds.add(targetId);
      }
      arbiter.resume(arbiter.pausedLease);
    }
  }

  enterHazardMode(input: Parameters<ActionArbiter['hazardMode']['enter']>[0]) { return this.host.arbiter.hazardMode.enter(input); }
  updateHazardRecovery(sample: Parameters<ActionArbiter['hazardMode']['updateRecovery']>[0]) {
    const res = this.host.arbiter.hazardMode.updateRecovery(sample);
    if (res.cleared) this.host.wakeAdmissionWaiters();
    return res;
  }
  clearHazardMode(reason?: string): void { this.host.arbiter.hazardMode.clear(reason); this.host.wakeAdmissionWaiters(); }
  bodyNeedsAdmissionWait(_opts: { yieldCombat?: boolean } = {}): boolean {
    const { arbiter } = this.host;
    if (arbiter.hazardMode.isActive({ epoch: this.host.getEpoch(), stopGeneration: this.host.stopLatch.stopGeneration })) return true;
    const lease = arbiter.lease ?? arbiter.pausedLease;
    if (lease?.tier === AUTONOMY_TIERS.COGNITIVE_TASK && lease.jobId !== 'reflex' && lease.priority !== 'idle') throw new ContractError(E.BODY_BUSY, 'Another job owns the body.');
    if (this._reflexTransition || arbiter.revoking) return true;
    if (!lease) return Boolean(this._activeReflex);
    const canYield = arbiter.canPreempt(AUTONOMY_TIERS.COGNITIVE_TASK) || lease.priority === 'idle' ||
      (lease.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && this._activeReflex?.lease === lease && this._activeReflex.urgent !== true);
    if (lease === arbiter.lease && canYield && !lease.nonPreemptible && !lease.signal.aborted && !lease.mutationRecord?.hasPendingMutation() && !arbiter.hasActiveWriteFence(lease.mutationRecord ?? null)) this.yieldReflexForJob(lease);
    return true;
  }

  drainOrphanedQueuedReflex(): void {
    const { arbiter } = this.host;
    if (arbiter.dirty) {
      this._queuedReflex = null;
      this.resumePausedLeaseIfIdle({ skipCooldown: true });
      return;
    }
    if (this._reflexTransition || this._activeReflex || arbiter.lease || arbiter.revoking) return;
    if (this.host.getState() !== C.READY) return;
    const queued = this._queuedReflex;
    if (!queued) {
      this.resumePausedLeaseIfIdle();
      return;
    }
    this._queuedReflex = null;
    void this.runReflex(queued.payload).catch(() => {});
  }

  yieldReflexForJob(lease: BodyLease): void {
    const priorReflex = this._activeReflex;
    const transition = { tier: AUTONOMY_TIERS.COGNITIVE_TASK, source: 'run_script' };
    this._reflexTransition = transition;
    void (async () => {
      try {
        await this.host.arbiter.revoke(lease, { reason: REVOKE_REASONS.PREEMPTED });
        if (priorReflex && priorReflex.lease === lease) await priorReflex.settled;
        const queued = this._queuedReflex;
        this._queuedReflex = null;
        if (this._reflexTransition === transition) this._reflexTransition = null;
        const intent = queued && this.parseReflexProposal(queued.payload);
        if (intent && intent.tier <= AUTONOMY_TIERS.THREAT_RESPONSE) {
          this.host.onReflexDispatch(queued.payload);
        } else {
          this.host.wakeAdmissionWaiters();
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
  async runReflex(payload: UnknownRecord = {}): Promise<void> {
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
        intent.urgent !== true
      ) {
        return;
      }
      if (canQueueOverTransition(intent.tier, activeTransition.tier)) {
        this.enqueueReflex(intent, payload);
      }
      return;
    }
    let lease = arbiter.lease;
    const pausedFg = arbiter.pausedLease;
    let resampledThreatPreSuspend = false;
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
        intent.urgent !== true
      ) {
        return;
      }
      if (intent.tier === AUTONOMY_TIERS.VITAL_ESCAPE) {
        intent = await this.verifyVitalEscape(intent, { phase: 'pre_revoke', allowResample: true });
        if (!intent) return;
        const nowTransition = this._reflexTransition;
        if (nowTransition) {
          if (canQueueOverTransition(intent.tier, nowTransition.tier)) this.enqueueReflex(intent, { ...payload, ...intent });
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
      } else if (intent.tier === AUTONOMY_TIERS.THREAT_RESPONSE) {
        // Resample BEFORE suspending/revoking the active lease to eliminate 6ms suspend/resume bounces
        // and allow clean Tier 20 -> Tier 30 fight downgrade execution.
        intent = await this.resampleThreatResponse(intent);
        if (!intent) return;
        resampledThreatPreSuspend = true;
        const nowTransition = this._reflexTransition;
        if (nowTransition) {
          if (canQueueOverTransition(intent.tier, nowTransition.tier)) this.enqueueReflex(intent, { ...payload, ...intent });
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
        } else if (!arbiter.canPreempt(intent.tier)) {
          return;
        }
        if (
          lease &&
          lease.tier === AUTONOMY_TIERS.COGNITIVE_TASK &&
          intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
          intent.urgent !== true
        ) {
          return;
        }
      } else if (intent.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
        const precheck = this.host.getBody()?.canPreemptCombatTarget?.(intent);
        if (precheck && precheck.allowed === false) return;
        if (precheck?.threatLevel) intent.threatLevel = precheck.threatLevel;
      }
    } else if (pausedFg) {
      if (pausedFg.signal.aborted || !arbiter.canPreempt(intent.tier)) return;
      if (intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent !== true) return;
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
    if (isPauseCandidate && lease) {
      const reasonStr = typeof intent.reason === 'string' ? intent.reason : '';
      const resolvedTargetId = intent.targetId ?? (intent.args as { entityId?: unknown } | undefined)?.entityId ?? null;
      const sinceLastSuspend = Date.now() - this._lastNonFatalSuspendAt;
      if (sinceLastSuspend >= NON_FATAL_SUSPEND_COOLDOWN_MS || this._lastNonFatalSuspendJobId !== lease.jobId || this._lastNonFatalSuspendEpoch !== intent.epoch) {
        this._recentSuspendTargetIds.clear();
      }
      const isEmergencySuspend =
        intent.threatLevel === 'IMMEDIATE_LETHAL' || reasonStr === 'creeper_fuse' || reasonStr === 'cornered_counter' ||
        reasonStr === 'totem_emergency_swap' || reasonStr === 'projectile' || reasonStr.startsWith('deflect_') ||
        (intent.tier === AUTONOMY_TIERS.THREAT_RESPONSE && intent.id === 'mc.use') ||
        (intent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && intent.urgent === true && reasonStr !== 'calm_eat');
      if (
        !isEmergencySuspend &&
        this._lastNonFatalSuspendEpoch === intent.epoch &&
        this._lastNonFatalSuspendJobId === lease.jobId &&
        sinceLastSuspend < NON_FATAL_SUSPEND_COOLDOWN_MS
      ) {
        return;
      }
    }
    const transition = { tier: intent.tier, source: 'reflex' };
    this._reflexTransition = transition;
    this.host.setHandoverSince(null);
    let own: BodyLease | undefined;
    try {
      if (lease) {
        const priorReflex = this._activeReflex;
        if (isPauseCandidate && lease) {
          const suspended = await arbiter.suspend(lease, { reason: REVOKE_REASONS.PREEMPTED });
          if (!suspended) return;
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
          canPreemptTier(freshQueued.tier, intent.tier) ||
          (freshQueued.tier === intent.tier && (freshQueued.sampleAt ?? 0) >= (intent.sampleAt ?? 0))
        ) {
          intent = freshQueued;
          transition.tier = intent.tier;
          return true;
        }
        return false;
      };
      let consumedFromQueue = consumeQueuedHigherOrFresher();
      if (lease && intent?.tier === AUTONOMY_TIERS.THREAT_RESPONSE && (!resampledThreatPreSuspend || consumedFromQueue)) {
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
          stopLatch.haltedAt !== undefined &&
          Number.isFinite(stopLatch.haltedAt) &&
          intent.sampleAt !== null &&
          Number.isFinite(intent.sampleAt) &&
          intent.sampleAt < stopLatch.haltedAt) ||
        (stopLatch.halted && !this.isHaltedEscapeAllowed(intent))
      ) {
        return;
      }
      if (!intent.nonPreemptible && this._queuedReflex && canPreemptTier(this._queuedReflex.intent.tier, intent.tier)) {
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
        own && !own.nonPreemptible && this._queuedReflex && canPreemptTier(this._queuedReflex.intent.tier, own.tier)
          ? this._queuedReflex
          : null;
      if (!own || preemptWithHigher || (this._queuedReflex && !canPreemptTier(this._queuedReflex.intent.tier, own.tier))) {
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
    if (!own || !intent) return;
    const activeIntent = intent;
    if (activeIntent.tier === AUTONOMY_TIERS.VITAL_ESCAPE && activeIntent.hazard) {
      this.enterHazardMode({ hazard: activeIntent.hazard, epoch: activeIntent.epoch, dimension: safeBodyDimension(this.host.getBody()), stopGeneration: activeIntent.stopGeneration });
    }
    own.priority =
      activeIntent.tier <= AUTONOMY_TIERS.THREAT_RESPONSE
        ? 'survival'
        : activeIntent.tier < AUTONOMY_TIERS.COGNITIVE_TASK
          ? 'autonomy'
          : 'idle';
    const startedAt = Date.now();
    const isReflexEat =
      activeIntent.tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
      (activeIntent.ruleId === 'reflex_eat' ||
        (activeIntent.id === 'mc.use' && activeIntent.args?.via === 'held' && activeIntent.args?.gesture === 'hold' && activeIntent.args?.held !== 'shield'));
    if (isReflexEat) {
      for (const stack of this.autonomyStacks()) {
        stack.beginActiveEat?.({
          startedAt,
          holdMs: activeIntent.args?.holdMs ?? 2100,
          epoch: activeIntent.epoch,
          stopGeneration: activeIntent.stopGeneration,
        });
      }
    }
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const entry = { lease: own, settled, silent: activeIntent.silent, urgent: activeIntent.urgent === true };
    this._activeReflex = entry;
    const buildOutcome = ({
      res,
      err,
      outcome,
      preempted = false,
    }: {
      res?: ActionReceipt | null;
      err?: unknown;
      outcome?: ReturnType<typeof classifyCapabilityOutcome>;
      preempted?: boolean;
    } = {}) => {
      const now = Date.now();
      const body = this.host.getBody();
      const pos = res?.pos ?? activeIntent.pos ?? safeBodyPos(body);
      const sectionRev = asNumber(res?.sectionRev) ?? activeIntent.sectionRev ?? safeSectionRev(body);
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
      const exitKey = activeIntent.exitKey ?? asString(res?.exitKey) ?? toCellKey(activeIntent.args?.to ?? activeIntent.args) ?? 'none';
      const regionKey =
        activeIntent.regionKey ??
        activeIntent.waterRegionKey ??
        asString(res?.regionKey) ??
        asString(res?.waterRegionKey) ??
        toRegionKey(pos) ??
        'unknown';
      const stateSig = activeIntent.stateSig ?? asString(res?.stateSig) ?? `rev:${sectionRev}`;
      return {
        action: activeIntent.id,
        id: activeIntent.id,
        tier: activeIntent.tier,
        status,
        reason,
        hazard: activeIntent.hazard ?? res?.hazard ?? null,
        exitKey,
        regionKey,
        stateSig,
        threw,
        ...(preempted ? { preempted: true } : {}),
        now,
        at: now,
        epoch: activeIntent.epoch,
        stopGeneration: activeIntent.stopGeneration,
        args: activeIntent.args,
        ...(activeIntent.targetId != null ? { targetId: activeIntent.targetId } : {}),
        ...(activeIntent.ruleId != null ? { ruleId: activeIntent.ruleId } : {}),
        ...(pos ? { pos } : {}),
        sectionRev,
        ...(res !== undefined ? { result: res } : {}),
        ...(normErr ? { error: normErr } : {}),
      };
    };
    const reflexHazard = activeIntent.hazard ?? null;
    const reflexTarget = activeIntent.target ?? activeIntent.args?.target ?? (activeIntent.targetId != null ? activeIntent.targetId : null);
    const reflexCombatTrack: CombatTrack | null = activeIntent.id === 'mc.attack' ? { lastHand: safeHandItem(this.host.getBody()), swaps: 0 } : null;
    if (reflexCombatTrack) this.host.setCombatTrack(reflexCombatTrack);
    const fatal = activeIntent.tier === AUTONOMY_TIERS.VITAL_ESCAPE && (Boolean(activeIntent.critical) || Boolean(reflexHazard && FATAL_HAZARDS.has(reflexHazard)));
    if (fatal) {
      events.append(
        'vital_emergency',
        {
          action: activeIntent.id,
          hazard: reflexHazard,
        },
        { attentionOnly: true },
      );
    }
    let remark: UnknownRecord | null = null;
    const timeoutMsArg = asNumber(activeIntent.args?.timeoutMs);
    const hardCapMs =
      activeIntent.tier === AUTONOMY_TIERS.VITAL_ESCAPE
        ? Math.max(2000, (timeoutMsArg !== undefined ? timeoutMsArg : 4000) + 1500)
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
      const rawRes = await arbiter.execute(own, true, (ctx: BodyWriteContext) =>
        this.host.getBody().execute!(activeIntent.id, activeIntent.args, {
          ...ctx,
          ...this.host.profileHints(),
          stopGeneration: activeIntent.stopGeneration,
          isReflex: true,
          ...(activeIntent.hazard ? { reflexHazard: activeIntent.hazard } : {}),
          ...(activeIntent.exitKey ? { reflexExitKey: activeIntent.exitKey } : {}),
          ...(activeIntent.targetId != null ? { targetId: activeIntent.targetId } : {}),
          ...(activeIntent.bypassWorkLeash === true ? { bypassWorkLeash: true } : {}),
          ...(activeIntent.urgentRetreat === true ? { urgentRetreat: true } : {}),
          ...(Array.isArray(activeIntent.rangedOrigins) && activeIntent.rangedOrigins.length ? { rangedOrigins: activeIntent.rangedOrigins } : {}),
          ...(activeIntent.preferCover === true ? { preferCover: true } : {}),
          recordPhase: this.host.recordPhase,
        }),
      );
      const res = asRecord(rawRes);
      if (hardWatchdog) clearTimeout(hardWatchdog);
      this.host.finalizeCombatTrack(reflexCombatTrack, res);
      for (const [phase, ms] of Object.entries(navigationPhases(res?.timing))) this.host.recordPhase(phase, ms);
      if (activeIntent.id === 'mc.move') {
        metrics.recordNavigationDiagnostics({ reason: res?.reason, diagnosis: res?.diagnosis });
      }
      const outcome = classifyCapabilityOutcome(res);
      const progress = res?.vitalOutcome === 'progress' || res?.status === 'progress' || res?.ascentProgress === true;
      const noOp = res?.vitalOutcome === 'no_op';
      const partial = Boolean(outcome?.partial && res?.status !== 'blocked');
      const postBreak = asRecord(res?.postBreakVerification);
      const failedBreach = postBreak?.breathRecovered === false;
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
        action: activeIntent.id,
        tier: activeIntent.tier,
        silent: activeIntent.silent,
        ok,
        threw: false,
        outcome: reflexOutcomeCode,
        durationMs: reflexDurationMs,
        preempted: wasPreempted,
      });
      trace.record({
        cat: 'reflex',
        event: activeIntent.id,
        level: outcome?.unconfirmed ? 'error' : !ok ? 'warn' : 'info',
        ms: reflexDurationMs,
        ok,
        reason: reflexOutcomeCode ?? (typeof res?.reason === 'string' ? res.reason : null),
        urgent: Boolean(outcome?.unconfirmed),
        detail: {
          tier: activeIntent.tier,
          ...(activeIntent.hazard ? { hazard: activeIntent.hazard } : {}),
          ...(wasPreempted ? { preempted: true } : {}),
        },
      });
      if (!activeIntent.silent) {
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
          action: activeIntent.id,
          tier: activeIntent.tier,
          ...(finalHazard ? { hazard: finalHazard } : {}),
          ...(finalTarget != null ? { target: finalTarget } : {}),
          outcome: outcomeLabel,
        });
        if (ok && res?.effects === FX.CONFIRMED && !activeIntent.quiet) {
          if (activeIntent.id === 'mc.attack' && res.killed === true) {
            remark = { target: finalTarget, killed: true, killCredit: res.killCredit, episode: activeIntent.targetId ?? startedAt };
          } else if (fatal && (res.vitalOutcome === 'escaped' || postBreak?.breathRecovered === true)) {
            remark = { target: finalHazard, escaped: true, episode: startedAt };
            this.updateHazardRecovery({ epoch: activeIntent.epoch, dimension: safeBodyDimension(this.host.getBody()), stopGeneration: activeIntent.stopGeneration, breathable: true, airTicks: typeof res.airSupply === 'number' ? res.airSupply : null, oxygenLevel: typeof res.oxygenLevel === 'number' ? res.oxygenLevel : null, inWater: res.inWater !== false, stable: true, hazardCleared: true });
          }
        }
      }
    } catch (err) {
      this.host.finalizeCombatTrack(reflexCombatTrack, err);
      const normErr = normalizeError(err);
      const wasPreempted = own.revokeReason === REVOKE_REASONS.PREEMPTED;
      const preemptedSilent = Boolean(activeIntent.silent && (own.signal.aborted || arbiter.lease !== own));
      if (preemptedSilent || wasPreempted) {
        metrics.recordReflex({
          action: activeIntent.id,
          tier: activeIntent.tier,
          silent: Boolean(activeIntent.silent),
          ok: preemptedSilent,
          threw: false,
          ...(wasPreempted && !preemptedSilent ? { errorCode: normErr.code } : {}),
          outcome: 'preempted',
          durationMs: Date.now() - startedAt,
          preempted: true,
        });
        trace.record({
          cat: 'reflex',
          event: activeIntent.id,
          level: 'warn',
          ms: Date.now() - startedAt,
          ok: preemptedSilent,
          reason: 'preempted',
          detail: { tier: activeIntent.tier, preempted: true },
        });
        if (!preemptedSilent) {
          this.recordReflexOutcome(buildOutcome({ err, preempted: true }));
        }
      } else {
        this.recordReflexOutcome(buildOutcome({ err, preempted: false }));
        metrics.recordReflex({
          action: activeIntent.id,
          tier: activeIntent.tier,
          silent: activeIntent.silent,
          ok: false,
          threw: true,
          errorCode: normErr.code,
          durationMs: Date.now() - startedAt,
          preempted: false,
        });
        trace.record({
          cat: 'reflex',
          event: activeIntent.id,
          level: 'error',
          ms: Date.now() - startedAt,
          ok: false,
          reason: normErr.code,
          detail: { tier: activeIntent.tier, message: normErr.message },
        });
      }
      const revokeOpts = own.revokeReason ? { reason: own.revokeReason } : undefined;
      if (activeIntent.silent) await arbiter.revoke(own, revokeOpts).catch(() => {}); // Quarantine still applies on failed cleanup.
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
      const skipCooldown = false;
      const activeTargetId = activeIntent.targetId ?? (activeIntent.args as { entityId?: unknown } | undefined)?.entityId ?? null;
      this.resumePausedLeaseIfIdle({ skipCooldown, targetId: activeTargetId });
      if (remark && this.host.getEpoch() === activeIntent.epoch) {
        ownerChat.handlePostCombat(remark);
        if (remark.escaped === true || remark.killed === true) {
          try {
            const snap = this.host.getBody()?.snapshot?.();
            const hp = typeof snap?.health === 'number' ? snap.health : undefined;
            if (hp !== undefined && hp > 0 && hp <= 6) {
              ownerChat.handleLowHpClutch?.({ health: hp, source: remark.target ?? activeIntent.hazard });
            }
          } catch { /* ignore: non-fatal low-hp clutch telemetry */ }
        }
      }
      queueMicrotask(() => ownerChat.flushDeferredMoment?.());
      if (activeIntent.id === 'mc.move' && this.host.getEpoch() === activeIntent.epoch && this.host.getState() === C.READY) {
        try {
          ownerChat.observeCurrentBiome();
        } catch { /* ignore: non-fatal biome observation */ }
      }
    }
  }
}
