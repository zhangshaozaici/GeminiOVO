import { ALWAYS_EDIBLE_FOODS } from './survival/food-catalog.js';
import { ERROR_CODES as E, ContractError } from '../contracts/index.js';
import { decisionForObservation, evaluateCombatEatPreemption, isEscapeDisposition, RECOVERED_HP } from './combat/defense-planner.js';
import { bindEpisodeCache, buildFullCombatKit, createCombatEpisodeStore, episodeForDecision, evaluateDefenseIntent, shieldBlockInput } from './combat/defense-adapter.js';
import { UnreachableTargetCache, assessReflexThreat, buildCombatSnapshot, entityPos, targetKeyOf } from './combat/targeting.js';
import { AUTONOMY_TIERS, FATAL_HAZARDS, StopLatch, snapshotActiveReflex } from './autonomy/stop-latch.js';
import { shouldBypassVitalBackoff, isTier10VitalHazard } from './autonomy/vital-policy.js';
import { evaluateCombatSovereignty } from './autonomy/combat-arbitration.js';
import { isForegroundEatProtected } from './autonomy/maintenance-policy.js';
import { classifyThreatPreemption, hasRecentHostileDamage } from './autonomy/threat-preemption-policy.js';
import {
  ANCHOR_KINDS,
  AnchorLeashManager,
  DEFAULT_LEASH_RADII,
  copyPoint,
  isValidPoint,
  isWithinLeash,
  pointDistance,
  toCellKey,
  toRegionKey,
} from './autonomy/anchor-leash.js';
import {
  BREATH_REFUGE_COOLDOWN_MS,
  BackoffLedger,
  MAINTENANCE_BACKOFF_MS,
  VITAL_BACKOFF_BASE_MS,
  VITAL_BACKOFF_MAX_MS,
  extractDestPoint,
  resolveExitKeyValue,
  resolveStateSigValue,
} from './autonomy/backoff-ledger.js';
import type {
  ActiveEatWindow,
  AnchorEntry,
  AnchorInput,
  AnchorKind,
  AutonomyCandidate,
  AutonomyEvaluateOptions,
  AutonomyEvaluateResult,
  AutonomyObservation,
  AutonomyObservationBase,
  AutonomyObservationInput,
  AutonomyProposal,
  AutonomyRejected,
  AutonomyRuleEntry,
  AutonomyRuleInput,
  BeginActiveEatOptions,
  ClearWorkStateOptions,
  CombatContextLike,
  CombatOwnerLike,
  CombatRecoveryState,
  DropBackoffEntry,
  DropBackoffOptions,
  KnockbackWaitHint,
  LeashEntry,
  LeashLike,
  LeashScope,
  MaintenanceBackoffEntry,
  MaintenanceBackoffQuery,
  Point3DLike,
  ReadinessState,
  RecoveryAnchor,
  ReflexOutcomeInput,
  ResolveVitalExitOptions,
  ResolveVitalExitResult,
  RetreatBlockEntry,
  RetreatOutcomeOptions,
  SectionRevInput,
  SetEpochOptions,
  SetReadinessOptions,
  StopLatchSnapshot,
  ThreatEntityLike,
  ThreatSampleLike,
  UnreachableTargetCacheLike,
  VitalExitBackoffEntry,
  VitalExitBackoffQuery,
} from './autonomy/types.js';
import type {
  CombatContact,
  CombatDecision,
  CombatEntityLike,
  CombatEpisodeStore,
  CombatImpact,
  CombatItemLike,
  CombatKit,
  CombatTerrainLike,
  ReflexThreatAssessment,
  ThreatSampleLike as CombatThreatSampleLike,
  UnreachableRecordOpts,
  Vec3Like,
} from './combat/types.js';

export { AUTONOMY_TIERS, FATAL_HAZARDS, StopLatch, snapshotActiveReflex, ANCHOR_KINDS, isWithinLeash };

export interface AutonomyStackOptions {
  stopLatch?: StopLatch;
  epoch?: number | null;
  worldProfile?: string | null;
  dimension?: string | null;
  unreachableCache?: UnreachableTargetCache;
  fallWaterReflex?: boolean;
}

interface EvaluateContext {
  obs: AutonomyObservationInput;
  sampleAt: number | undefined;
  epoch: number | null;
  stopGeneration: number;
  activeSlotNonPreemptible: boolean;
  threatSample: ThreatSampleLike | null;
  now: number;
  dimension: string | null;
  ownerTier: number | null;
  effForegroundActive: boolean;
  isCognitiveActive: boolean;
  cache: UnreachableTargetCacheLike;
  sectionRev: number;
  obsPos: Point3DLike | null;
  profile: string | null;
  leashScope: LeashScope;
  activeLeash: LeashEntry | null;
  candidates: AutonomyCandidate[];
  rejected: AutonomyRejected[];
  assessment: ReflexThreatAssessment | null;
  decision: CombatDecision | null;
  combatKit: CombatKit | undefined;
  combatContext: CombatContextLike | undefined;
}

const isIdlePickup = (
  tier: number | null | undefined,
  ruleId: string | null | undefined,
  action: string | null | undefined,
  entityId: unknown,
): boolean =>
  (tier === AUTONOMY_TIERS.IDLE_AUTONOMY || tier == null) &&
  (ruleId === 'idle_pickup' || (action === 'mc.move' && entityId != null));

function isCandidateObject(raw: unknown): raw is AutonomyCandidate {
  return Boolean(raw && typeof raw === 'object');
}

function isObsMap(obs: AutonomyObservationInput): obs is ReadonlyMap<number, unknown> & AutonomyObservationBase {
  return obs instanceof Map;
}

function isThreatSampleLike(obs: AutonomyObservationInput | null | undefined): obs is ThreatSampleLike {
  return Boolean(
    obs &&
    !(obs instanceof Map) &&
    Array.isArray(obs.threats) &&
    obs.damageWindow
  );
}

/**
 * Six-tier priority arbiter producing typed proposals for Daemon BodySlot.
 */
export class AutonomyStack {
  declare stopLatch: StopLatch;
  declare epoch: number | null;
  declare _worldProfile: string | null;
  declare _dimension: string | null;
  declare unreachableCache: UnreachableTargetCache;
  declare fallWaterReflex: boolean;
  declare _rules: AutonomyRuleEntry[];
  declare _seq: number;
  declare _anchorManager: AnchorLeashManager;
  declare _backoffs: BackoffLedger;
  declare reports: WeakSet<object>;
  declare _lastLifecycleSeq: number;
  declare _lastCommandSeq: number;
  declare _readinessState: ReadinessState;
  declare _recoveryReason: string | null;
  declare _recoveryAnchor: RecoveryAnchor | null;
  declare _recoveryEnteredAt: number | null;
  declare _activeEat: ActiveEatWindow | null;
  declare combatEpisodeStore: CombatEpisodeStore;
  declare _combatOwner: CombatOwnerLike | null;
  declare _combatRecovery: CombatRecoveryState | null;
  declare _lastKnockbackWaitHint: KnockbackWaitHint | null;

  constructor({
    stopLatch = new StopLatch(),
    epoch = null,
    worldProfile = null,
    dimension = null,
    unreachableCache = new UnreachableTargetCache(),
    fallWaterReflex = false,
  }: AutonomyStackOptions = {}) {
    this.stopLatch = stopLatch;
    this.epoch = epoch;
    this._worldProfile = worldProfile ?? null;
    this._dimension = dimension ?? null;
    this.unreachableCache = unreachableCache ?? new UnreachableTargetCache();
    this.setFallWaterReflex(fallWaterReflex);
    this._rules = [];
    this._seq = 0;
    const self = this;
    this._anchorManager = new AnchorLeashManager({
      get epoch() { return self.epoch; },
      get worldProfile() { return self._worldProfile; },
      get dimension() { return self._dimension; },
      get stopLatch() { return self.stopLatch; },
      get readinessState() { return self._readinessState; },
      syncExternalSignals: (obs: AutonomyObservationInput | null | undefined) => this._syncExternalSignals(obs),
    });
    this._backoffs = new BackoffLedger({
      get epoch() { return self.epoch; },
      get stopLatch() { return self.stopLatch; },
    });
    this.reports = new WeakSet();
    this._lastLifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    this._lastCommandSeq = this.stopLatch._commandSeq ?? 0;
    this._readinessState = 'available';
    this._recoveryReason = null;
    this._recoveryAnchor = null;
    this._recoveryEnteredAt = null;
    this._activeEat = null;
    this.combatEpisodeStore = createCombatEpisodeStore(this.unreachableCache);
    this._combatOwner = null;
    this._combatRecovery = null;
    this._lastKnockbackWaitHint = null;
  }

  hasRecentThreat(): boolean { return Number.isFinite(this._anchorManager._lastThreatAt); }
  vitalExitBackoffCount(): number { return this._backoffs._vitalExitBackoffs.size; }

  attachCombat(owner: CombatOwnerLike | null): () => void {
    this._combatOwner = owner;
    return () => { if (this._combatOwner === owner) this._combatOwner = null; };
  }

  get combatFuses(): unknown { return this.combatEpisodeStore.fuseTracker; }

  combatRecovering(epoch: number | null, generation: number): boolean {
    if (this._combatRecovery === null) return false;
    if (this._combatRecovery.epoch !== epoch || this._combatRecovery.generation !== generation) {
      this._combatRecovery = null;
      return false;
    }
    return true;
  }

  recordCombatRecovery(recover: boolean, epoch: number | null, generation: number): void {
    this._combatRecovery = recover ? { epoch, generation } : null;
  }

  readinessState(): ReadinessState {
    return this._readinessState;
  }

  setReadinessState(state: ReadinessState | string, { reason = null, anchor = null, at = Date.now() }: SetReadinessOptions = {}): ReadinessState {
    if (state !== 'recovering' && state !== 'available') {
      throw new ContractError(E.BAD_ARGUMENT, `Invalid readiness state "${state}".`);
    }
    this._readinessState = state;
    this._recoveryReason = state === 'recovering' ? (reason ?? 'respawn') : null;
    this._recoveryEnteredAt = state === 'recovering' ? (Number.isFinite(at) ? at : Date.now()) : null;
    if (state === 'available') {
      this._recoveryAnchor = null;
    } else if (anchor && isValidPoint(anchor.pos ?? anchor)) {
      const p = anchor.pos ?? anchor;
      this._recoveryAnchor = {
        kind: anchor.kind ?? 'respawn',
        pos: copyPoint(p),
        radius: typeof anchor.radius === 'number' && Number.isFinite(anchor.radius) && anchor.radius > 0
          ? anchor.radius
          : DEFAULT_LEASH_RADII.work,
        epoch: this.epoch,
      };
    }
    return this._readinessState;
  }

  snapshot(): {
    readinessState: ReadinessState;
    recoveryReason: string | null;
    recoveryAnchor: RecoveryAnchor | null;
    epoch: number | null;
    stopLatch: StopLatchSnapshot;
  } {
    return {
      readinessState: this._readinessState,
      recoveryReason: this._recoveryReason,
      recoveryAnchor: this._recoveryAnchor ? { ...this._recoveryAnchor, pos: copyPoint(this._recoveryAnchor.pos) } : null,
      epoch: this.epoch,
      stopLatch: this.stopLatch.snapshot(),
    };
  }

  setFallWaterReflex(enabled = false): void {
    this.fallWaterReflex = enabled === true;
  }

  setDimension(dim: string | null): void {
    this._dimension = typeof dim === 'string' && dim.trim() ? dim.trim() : null;
  }

  setWorldProfile(profile: string | null): void {
    this._worldProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : null;
  }

  recordUnreachableTarget(entry: UnreachableRecordOpts = {}): unknown {
    return this.unreachableCache.record({ epoch: this.epoch, ...entry });
  }

  clearUnreachableCache(): void {
    this.unreachableCache.clear();
    this._backoffs.retreatBlock = null;
  }

  _clearWorkState(opts?: ClearWorkStateOptions): void {
    this._anchorManager.clearWorkState(opts);
  }

  _assertAnchorKind(kind: unknown): asserts kind is AnchorKind {
    this._anchorManager.assertAnchorKind(kind);
  }

  _findMatchingThreat(
    threats: readonly ThreatEntityLike[] | null | undefined,
    cand: AutonomyCandidate | null | undefined,
    { leash = null, margin = 0 }: { leash?: LeashLike | null; margin?: number } = {},
  ): ThreatEntityLike | null {
    const list = Array.isArray(threats) ? threats : [];
    if (!cand || list.length === 0) return null;
    const targetId = cand.targetId ?? cand.args?.entityId ?? cand.args?.targetId ?? null;
    const targetName = cand.target ?? cand.args?.target ?? null;
    if (targetId != null || targetName != null) {
      return list.find(
        (t) => (targetId != null ? t.id === targetId : t.name === targetName)
      ) ?? null;
    }
    if (!leash) return null;
    return list.find((t) => {
      const tp = t?.pos ?? t?.position;
      return isValidPoint(tp) && this.isWithinLeash(tp, leash, margin);
    }) ?? list[0] ?? null;
  }

  setEpoch(epoch: number | null, lifecycleEvent?: string | null, opts: SetEpochOptions = {}): void {
    this.epoch = epoch;
    this._backoffs.retreatBlock = null;
    this._clearWorkState();
    this._backoffs._vitalExitBackoffs.clear();
    this._backoffs._breathRefuge = null;
    this._backoffs._dropBackoffs.clear();
    this._backoffs._maintenanceBackoffs.clear();
    this._backoffs._activeVitalHazard = null;
    this._backoffs._lastVitalProposal = null;
    this._activeEat = null;
    this.combatEpisodeStore.reset(opts.now);
    this._combatOwner = null;
    this._combatRecovery = null;
    if (lifecycleEvent !== undefined) {
      this.stopLatch.onLifecycle(lifecycleEvent);
    }
    this._lastLifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    if (lifecycleEvent === 'death' || lifecycleEvent === 'respawn') {
      const respawnPt = opts?.respawnPos ?? opts?.pos ?? null;
      const baseValid = this._isAnchorValid(ANCHOR_KINDS.BASE, { epoch }) ? this._anchorManager._anchors.base : null;
      const anchorPt: RecoveryAnchor | null = isValidPoint(respawnPt)
        ? { kind: 'respawn', pos: copyPoint(respawnPt), radius: opts?.radius ?? DEFAULT_LEASH_RADII.work, epoch }
        : baseValid
          ? { kind: 'base', pos: copyPoint(baseValid.pos), radius: baseValid.radius, epoch }
          : null;
      this._readinessState = 'recovering';
      this._recoveryReason = lifecycleEvent;
      this._recoveryEnteredAt = typeof opts?.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
      this._recoveryAnchor = anchorPt;
    }
  }

  notifyNewCommand(): void {
    this._clearWorkState();
  }

  clearReturnIntent(): void {
    this._clearWorkState({ clearAnchor: false, clearBlocked: false });
  }

  _syncExternalSignals(obs: AutonomyObservationInput | null | undefined): void {
    const lifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    const commandSeq = this.stopLatch._commandSeq ?? 0;
    if (lifecycleSeq !== this._lastLifecycleSeq) {
      this._lastLifecycleSeq = lifecycleSeq;
      this._clearWorkState();
      this._backoffs._maintenanceBackoffs.clear();
    }
    if (commandSeq !== this._lastCommandSeq || obs?.newCommand === true || obs?.explicitTaskResume === true) {
      this._lastCommandSeq = commandSeq;
      this._backoffs._maintenanceBackoffs.clear();
      this.notifyNewCommand();
      if (this._readinessState === 'recovering') {
        this._readinessState = 'available';
        this._recoveryReason = null;
        this._recoveryAnchor = null;
      }
    }

    const obsProfile = obs?.profile ?? obs?.worldProfile ?? obs?.threatSample?.scope?.profile ?? null;
    if (obsProfile !== null && obsProfile !== undefined) {
      if (this._worldProfile !== null && obsProfile !== this._worldProfile) {
        this.notifyNewCommand();
      }
      this._worldProfile = obsProfile;
    }

    const obsDimension = obs?.dimension ?? obs?.threatSample?.scope?.dimension ?? null;
    if (obsDimension !== null && obsDimension !== undefined) {
      if (this._dimension !== null && obsDimension !== this._dimension) {
        this.notifyNewCommand();
      }
      this._dimension = obsDimension;
    }

    const hp = obs?.hp ?? obs?.health ?? obs?.threatSample?.hp ?? obs?.threatSample?.health;
    const isDead = obs?.dead === true || (typeof hp === 'number' && Number.isFinite(hp) && hp <= 0);
    if (isDead) {
      this._readinessState = 'recovering';
      this._recoveryReason = 'death';
      this._activeEat = null;
      this._combatRecovery = null;
    } else if (this._combatRecovery !== null) {
      const recThreats = obs?.threatSample?.threats ?? obs?.threats;
      const hpRecovered = typeof hp === 'number' && Number.isFinite(hp) && hp >= RECOVERED_HP;
      const threatsCleared = !this._combatOwner && Array.isArray(recThreats) && recThreats.length === 0;
      if (hpRecovered || threatsCleared) {
        this._combatRecovery = null;
      }
    }
    if (this.stopLatch.halted || isDead) {
      this._clearWorkState({ clearAnchor: isDead, clearBlocked: false });
    }
  }

  /**
   * Sets a fixed `'work'` or `'base'` anchor for leash containment and post-threat return.
   */
  setAnchor(kind: AnchorKind | string, anchor: AnchorInput | null | undefined): AnchorEntry | null {
    return this._anchorManager.setAnchor(kind, anchor);
  }

  getAnchor(kind: AnchorKind | string): AnchorEntry | null {
    return this._anchorManager.getAnchor(kind);
  }

  clearAnchor(kind: AnchorKind | string): boolean {
    return this._anchorManager.clearAnchor(kind);
  }

  _isAnchorValid(kind: AnchorKind, opts?: LeashScope): boolean {
    return this._anchorManager.isAnchorValid(kind, opts);
  }

  /**
   * Resolves the currently active leash (`work` takes precedence over `base` when valid).
   */
  resolveActiveLeash(opts?: LeashScope): LeashEntry | null {
    return this._anchorManager.resolveActiveLeash(opts);
  }

  isWithinLeash(pos: unknown, leash: LeashLike | null | undefined, extraMargin = 0): boolean {
    return isWithinLeash(pos, leash, extraMargin);
  }

  _vitalBackoffKey(
    hazard: string | null | undefined,
    regionKey: string | null | undefined,
    exitKey: string | null | undefined,
  ): string {
    return this._backoffs.vitalBackoffKey(hazard, regionKey, exitKey);
  }

  _isVitalExitBackedOff(opts: VitalExitBackoffQuery): boolean {
    return this._backoffs.isVitalExitBackedOff(opts);
  }

  _clearOtherVitalHazardBackoffs(currentHazard: string | null | undefined): void {
    this._backoffs.clearOtherVitalHazardBackoffs(currentHazard);
  }

  _resolveVitalExitInternal(
    intent: AutonomyCandidate | null | undefined,
    opts?: ResolveVitalExitOptions,
  ): ResolveVitalExitResult {
    return this._backoffs.resolveVitalExitInternal(intent, opts);
  }

  /**
   * Resolves a VITAL_ESCAPE intent against active exit backoffs, clearing stale backoffs
   * from other hazards and substituting a non-backed-off alternate exit when available.
   */
  resolveVitalExit(
    intent: AutonomyCandidate | null | undefined,
    opts: ResolveVitalExitOptions = {},
  ): AutonomyCandidate | null {
    return this._resolveVitalExitInternal(intent, opts).intent;
  }

  isDropBackedOff(opts?: DropBackoffOptions): boolean {
    return this._backoffs.isDropBackedOff(opts);
  }

  clearDropBackoff(dropId: number | string | null | undefined): void {
    this._backoffs.clearDropBackoff(dropId);
  }

  _recordDropBackoff(opts?: DropBackoffOptions): DropBackoffEntry | null {
    return this._backoffs.recordDropBackoff(opts);
  }

  isMaintenanceBackedOff(opts?: MaintenanceBackoffQuery): boolean {
    return this._backoffs.isMaintenanceBackedOff(opts);
  }

  clearMaintenanceBackoffs(): void {
    this._backoffs.clearMaintenanceBackoffs();
  }

  beginActiveEat({
    startedAt = Date.now(),
    holdMs = 2100,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
  }: BeginActiveEatOptions = {}): void {
    const eatHoldMs = Number.isFinite(holdMs) && holdMs > 0 ? holdMs : 2100;
    this._activeEat = {
      startedAt,
      until: startedAt + eatHoldMs,
      epoch,
      stopGeneration,
    };
  }

  clearActiveEat(): void {
    this._activeEat = null;
  }

  /**
   * Unified outcome sink for reflex executions (both normal returns and thrown exceptions).
   */
  recordReflexOutcome({
    action,
    id,
    tier,
    status,
    reason,
    hazard,
    exitKey,
    regionKey,
    waterRegionKey,
    stateSig,
    threw = false,
    error,
    err,
    now = Date.now(),
    at,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
    args,
    result,
    pos,
    localSectionRev,
    sectionRev,
    ruleId,
    targetId = null,
    dropPos = null,
    emptySlots = null,
    item = null,
    slot = null,
    foodLevel = null,
    dropSpawnKey, dropApproach, dropCapacity, dimension,
    preempted = false,
    knockbackWaitMs = null,
    hitsDealt = 0,
    shotsFired = 0,
  }: ReflexOutcomeInput = {}): Record<string, unknown> {
    const effSectionRev = localSectionRev ?? sectionRev;
    const effNow = Number.isFinite(now) ? now : (typeof at === 'number' && Number.isFinite(at) ? at : Date.now());
    const effAction = action ?? id ?? null;
    const effThrew = Boolean(threw || error || err);
    const effStatus = status ?? result?.status ?? (effThrew ? 'error' : null);
    const effReason = reason ?? result?.reason ?? error?.message ?? err?.message ?? null;
    const lastVital = this._backoffs._lastVitalProposal && this._backoffs._lastVitalProposal.epoch === epoch ? this._backoffs._lastVitalProposal : null;
    const effHazard = hazard ?? result?.hazard ?? (tier === AUTONOMY_TIERS.VITAL_ESCAPE ? lastVital?.hazard : null) ?? null;

    if (epoch !== this.epoch) {
      return { recorded: false, reason: 'epoch_stale' };
    }
    if (stopGeneration !== this.stopLatch.stopGeneration) return { recorded: false, reason: 'stale_scope' };

    if (typeof knockbackWaitMs === 'number' && Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0) {
      this._lastKnockbackWaitHint = { knockbackWaitMs, at: effNow, epoch };
    }

    if (preempted === true) {
      if (tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (ruleId === 'reflex_eat' || effAction === 'mc.use')) {
        this._activeEat = null;
      }
      return {
        recorded: false,
        preempted: true,
        reason: 'preempted',
        action: effAction,
        tier: tier ?? null,
        ...(typeof knockbackWaitMs === 'number' && Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0 ? { knockbackWaitMs } : {}),
      };
    }

    if (tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (ruleId === 'reflex_eat' || ruleId === 'reflex_equip_armor' || ruleId === 'reflex_equip_shield' || effAction === 'mc.use' || effAction === 'mc.equip')) {
      this._activeEat = null;
      const maintKey = ruleId ?? 'reflex_eat';
      const candItem = item ?? args?.held ?? args?.item ?? null;
      const candSlot = slot ?? null;
      const candFood = typeof foodLevel === 'number' && Number.isFinite(foodLevel) ? foodLevel : null;
      const isSuccess = !effThrew && (effStatus === 'ok' || effStatus === 'confirmed');
      const isFailure = effThrew || (
        effStatus === 'blocked' ||
        effStatus === 'failed' ||
        effStatus === 'error' ||
        effStatus === 'unconfirmed' ||
        effStatus === 'partial' ||
        effStatus === 'timeout'
      );
      if (isSuccess) {
        this._backoffs._maintenanceBackoffs.delete(maintKey);
        return { recorded: true, kind: 'body_maintenance', cleared: true, ruleId: maintKey };
      }
      if (isFailure) {
        const prev = this._backoffs._maintenanceBackoffs.get(maintKey);
        const sameSig = Boolean(
          prev &&
          prev.epoch === epoch &&
          prev.item === candItem &&
          prev.slot === candSlot &&
          prev.foodLevel === candFood
        );
        const failures = sameSig && prev ? prev.failures + 1 : 1;
        const backoffMs = MAINTENANCE_BACKOFF_MS[Math.min(failures - 1, MAINTENANCE_BACKOFF_MS.length - 1)] ?? MAINTENANCE_BACKOFF_MS[0];
        const entry: MaintenanceBackoffEntry = {
          ruleId: maintKey,
          epoch,
          stopGeneration,
          item: candItem,
          slot: candSlot,
          foodLevel: candFood,
          failures,
          lastFailedAt: effNow,
          until: effNow + backoffMs,
          reason: effReason ?? (effThrew ? 'threw' : 'failed'),
          threw: effThrew,
        };
        this._backoffs.recordMaintenanceBackoff(maintKey, entry);
        return { recorded: true, kind: 'body_maintenance', ...entry };
      }
    }

    const succeeded = !effThrew && (
      effStatus === 'ok' ||
      effStatus === 'retreated' ||
      effStatus === 'escaped' ||
      result?.reached === true ||
      result?.escaped === true
    );
    const failed = effThrew || (
      effStatus === 'blocked' ||
      effStatus === 'failed' ||
      effStatus === 'error' ||
      effStatus === 'unconfirmed' ||
      effStatus === 'partial' ||
      effStatus === 'timeout' ||
      result?.reached === false ||
      result?.escaped === false
    );

    if (tier === AUTONOMY_TIERS.VITAL_ESCAPE || (effHazard && FATAL_HAZARDS.has(effHazard))) {
      if (!this.stopLatch.halted) {
        if (effHazard !== 'drowning') this._anchorManager._lastThreatAt = effNow;
        else if (Number.isFinite(effNow)) this._anchorManager._lastDrowningVitalAt = effNow;
      }
      const effRegionKey = regionKey ?? waterRegionKey ?? (pos ? toRegionKey(pos) : null) ?? lastVital?.regionKey ?? 'unknown';
      const resolvedExit = resolveExitKeyValue(exitKey, args?.to ?? args);
      const effExitKey = resolvedExit !== 'none'
        ? resolvedExit
        : (lastVital?.exitKey ?? 'none');
      const effStateSig = stateSig ?? (effSectionRev !== undefined ? `rev:${effSectionRev}` : null) ?? lastVital?.stateSig ?? 'rev:0';
      const key = this._vitalBackoffKey(effHazard, effRegionKey, effExitKey);

      if (effHazard === 'drowning' && !effThrew && (result?.vitalOutcome === 'no_op' ||
          result?.vitalOutcome === 'progress' || result?.postBreakVerification?.breathRecovered === false)) {
        const airOk = (typeof result.airSupply === 'number' && Number.isFinite(result.airSupply) && result.airSupply >= 200) ||
          (typeof result.oxygenLevel === 'number' && Number.isFinite(result.oxygenLevel) && result.oxygenLevel >= 14) ||
          result.inWater === false || (result.vitalOutcome === 'no_op' && result.airSupply == null && result.oxygenLevel == null);
        if (result.breathable && airOk) {
          this._backoffs._breathRefuge = { epoch, regionKey: effRegionKey, until: effNow + BREATH_REFUGE_COOLDOWN_MS };
        }
        if (result.vitalOutcome === 'no_op' || result.vitalOutcome === 'progress') {
          return {
            recorded: true,
            kind: 'vital_escape',
            progress: result.vitalOutcome === 'progress',
            hazard: effHazard,
            regionKey: effRegionKey,
            exitKey: effExitKey,
            stateSig: effStateSig,
          };
        }
      }

      const failedBreach = result?.postBreakVerification?.breathRecovered === false;
      if (succeeded && !failedBreach && effReason !== 'hazard_switched' && !result?.switchedHazard) {
        this._backoffs._vitalExitBackoffs.delete(key);
        return { recorded: true, kind: 'vital_escape', cleared: true, hazard: effHazard, regionKey: effRegionKey, exitKey: effExitKey, stateSig: effStateSig };
      }

      if (failed || failedBreach) {
        const prev = this._backoffs._vitalExitBackoffs.get(key);
        const sameSig = Boolean(prev && prev.epoch === epoch && prev.stateSig === effStateSig);
        const failures = sameSig && prev ? prev.failures + 1 : 1;
        const backoffMs = Math.min(VITAL_BACKOFF_MAX_MS, VITAL_BACKOFF_BASE_MS * (2 ** (failures - 1)));
        const entry: VitalExitBackoffEntry = {
          hazard: effHazard,
          regionKey: effRegionKey,
          exitKey: effExitKey,
          stateSig: effStateSig,
          epoch,
          stopGeneration,
          failures,
          lastFailedAt: effNow,
          until: effNow + backoffMs,
          reason: effReason ?? (effThrew ? 'threw' : 'failed'),
          threw: effThrew,
        };
        this._backoffs.recordVitalExitBackoff(key, entry);
        return { recorded: true, kind: 'vital_escape', ...entry };
      }
      return { recorded: false, reason: 'indeterminate_outcome' };
    }

    if (effAction === 'mc.move' && (args?.awayFrom || args?.from || ruleId === 'threat_assessment_retreat' || tier === AUTONOMY_TIERS.THREAT_RESPONSE)) {
      if (!this.stopLatch.halted) this._anchorManager._lastThreatAt = effNow;
      const retreatEntry = this.recordRetreatOutcome({
        route: args?.route ?? 'safe', reached: succeeded && !effThrew, pos: pos ?? null, sectionRev: effSectionRev ?? 0, epoch, now: effNow,
      });
      return { recorded: true, kind: 'retreat', retreatBlock: retreatEntry };
    }
    const pickupTargetId = targetId ?? args?.entityId ?? result?.targetId ?? null;
    if (isIdlePickup(tier, ruleId, effAction, pickupTargetId)) {
      const collected = result?.collected === true || effReason === 'collected';
      if (collected) { this.clearDropBackoff(pickupTargetId); return { recorded: true, kind: 'idle_pickup', cleared: true, targetId: pickupTargetId }; }
      if (failed || succeeded || result?.collected === false) {
        const backoff = this._recordDropBackoff({
          dropId: pickupTargetId, dropPos: dropPos ?? result?.dropPos ?? args?.dropPos ?? null, emptySlots: emptySlots ?? result?.emptySlots ?? null,
          dropSpawnKey, dropApproach, dropCapacity, dimension, epoch, stopGeneration, now: effNow, reason: effReason ?? (effThrew ? 'threw' : 'failed'),
        });
        return { recorded: true, kind: 'idle_pickup', backoff, targetId: pickupTargetId, reason: effReason };
      }
      return { recorded: false, reason: 'indeterminate_outcome' };
    }

    if (tier === AUTONOMY_TIERS.COMBAT_DEFENSE || tier === AUTONOMY_TIERS.THREAT_RESPONSE) {
      if (!this.stopLatch.halted) this._anchorManager._lastThreatAt = effNow;
    }

    const dealtHits = Number(result?.hitsDealt ?? hitsDealt ?? 0);
    const firedShots = Number(result?.shotsFired ?? shotsFired ?? 0);
    const isZeroOutputAbort = (effReason === 'no_target' || effReason === 'contact_broken') && !(dealtHits > 0) && !(firedShots > 0);
    if (tier === AUTONOMY_TIERS.COMBAT_DEFENSE && !preempted &&
        (effStatus === 'blocked' || effReason === 'line_of_fire_blocked' || effReason === 'out_of_reach' || isZeroOutputAbort)) {
      const blockedTargetId = targetId ?? args?.entityId ?? null;
      if (blockedTargetId != null) {
        const targetKey = String(blockedTargetId);
        const ttlMs = isZeroOutputAbort || effReason === 'line_of_fire_blocked' ? 3000 : 1800;
        this._backoffs.recordCombatBlocked({
          targetKey, sectionRev: effSectionRev ?? 0, epoch, reason: effReason ?? 'blocked', now: effNow, ttlMs,
        });
        return { recorded: true, kind: 'combat_defense', reason: effReason ?? 'blocked' };
      }
    }

    return { recorded: false, reason: 'unhandled_outcome' };
  }

  recordRetreatOutcome(opts?: RetreatOutcomeOptions): RetreatBlockEntry | null {
    return this._backoffs.recordRetreatOutcome(opts);
  }

  isCombatBackedOff(opts: { targetKey: string; sectionRev?: number; epoch?: number | null; now?: number }): boolean {
    return this._backoffs.isCombatBackedOff(opts);
  }
  isRetreatSuppressed(
    pos: unknown,
    sectionRev: number | SectionRevInput | null = 0,
    epoch: number | null = this.epoch,
    now = Date.now(),
    localSectionRev: number | null = null,
  ): boolean {
    return this._backoffs.isRetreatSuppressed(pos, sectionRev, epoch, now, localSectionRev);
  }

  _resolveRetreatRoute(
    pos: unknown,
    sectionRev: number,
    epoch: number | null,
    now: number,
    opts?: { allowEdit?: boolean },
  ): { suppressed: boolean; route: 'safe' | 'wilderness' | null } {
    return this._backoffs.resolveRetreatRoute(pos, sectionRev, epoch, now, opts);
  }

  ensureSlotRules(): this {
    for (const tier of Object.values(AUTONOMY_TIERS)) {
      const id = `slot_${tier}`;
      if (this._rules.some((r) => r.id === id)) continue;
      this.registerRule({
        id,
        tier,
        evaluate: (obs: AutonomyObservationInput) => isObsMap(obs)
          ? obs.get(tier) ?? (tier === AUTONOMY_TIERS.IDLE_AUTONOMY ? obs.idleChoices : null)
          : null,
      });
    }
    return this;
  }

  registerRule({ id, tier, evaluate }: AutonomyRuleInput = {}): AutonomyRuleEntry {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new ContractError(E.BAD_ARGUMENT, 'Autonomy rule requires a non-empty string id.');
    }
    if (typeof tier !== 'number' || !Number.isFinite(tier)) {
      throw new ContractError(E.BAD_ARGUMENT, `Autonomy rule "${id}" requires a finite numeric tier.`);
    }
    if (typeof evaluate !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, `Autonomy rule "${id}" requires an evaluate(obs) function.`);
    }

    const existingIdx = this._rules.findIndex((r) => r.id === id);
    const seq = existingIdx >= 0 ? this._rules[existingIdx]!.seq : ++this._seq;
    const entry: AutonomyRuleEntry = { id, tier, evaluate, seq };
    if (existingIdx >= 0) this._rules[existingIdx] = entry;
    else this._rules.push(entry);

    this._rules.sort((a, b) => a.tier - b.tier || a.seq - b.seq);
    return entry;
  }

  _collectEvaluateCandidates(ctx: EvaluateContext): void {
    const { obs, threatSample, now, dimension, epoch, stopGeneration, sectionRev, effForegroundActive, isCognitiveActive, candidates, rejected } = ctx;
    const consider = (raw: unknown, rule: AutonomyRuleEntry): boolean => {
      if (!isCandidateObject(raw)) return false;
      const tier = raw.tier ?? rule.tier;
      if (typeof tier !== 'number' || !Number.isFinite(tier)) {
        rejected.push({ ruleId: rule.id, reason: 'invalid_tier' });
        return false;
      }

      if (this.stopLatch.halted) {
        const isVitalEscape =
          tier === AUTONOMY_TIERS.VITAL_ESCAPE &&
          typeof raw.hazard === 'string' &&
          FATAL_HAZARDS.has(raw.hazard) &&
          raw.safeOnly === true;
        const isAllowedCognitive =
          tier === AUTONOMY_TIERS.COGNITIVE_TASK && this.stopLatch.cognitiveAllowed === true;

        if (!isVitalEscape && !isAllowedCognitive) {
          rejected.push({
            ruleId: rule.id,
            tier,
            reason:
              tier === AUTONOMY_TIERS.VITAL_ESCAPE
                ? 'halted_non_fatal_or_unsafe_escape'
                : 'stop_latch_halted',
          });
          return false;
        }
      }

      const ruleId = raw.ruleId ?? rule.id;
      const candAction = raw.id ?? raw.action;
      if (tier === AUTONOMY_TIERS.VITAL_ESCAPE && !isTier10VitalHazard(raw.hazard)) {
        rejected.push({ ruleId, tier, reason: 'non_fatal_vital_hazard', hazard: raw.hazard ?? null });
        return false;
      }
      if (
        tier === AUTONOMY_TIERS.IDLE_AUTONOMY &&
        (candAction === 'mc.move' || ruleId === 'idle_pickup')
      ) {
        rejected.push({ ruleId, tier, reason: 'idle_move_disabled' });
        return false;
      }
      if (tier === AUTONOMY_TIERS.IDLE_AUTONOMY && effForegroundActive && !isCognitiveActive) {
        rejected.push({ ruleId, tier, reason: 'foreground_reserved' });
        return false;
      }
      if (
        tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
        (ruleId === 'reflex_eat' ||
          ruleId === 'reflex_equip_armor' ||
          ruleId === 'reflex_equip_shield' ||
          (raw.id ?? raw.action) === 'mc.equip' ||
          ((raw.id ?? raw.action) === 'mc.use' && raw.args?.held !== 'shield' && raw.args?.hand !== 'off'))
      ) {
        const candItem = raw.item ?? raw.args?.held ?? raw.args?.item ?? null;
        const candSlot = raw.slot ?? null;
        const candFood = raw.foodLevel ?? obs?.food ?? threatSample?.food ?? null;
        if (this.isMaintenanceBackedOff({ ruleId, item: candItem, slot: candSlot, foodLevel: candFood, epoch, now })) {
          rejected.push({ ruleId, tier, reason: 'maintenance_backoff' });
          return false;
        }
      }
      if (tier === AUTONOMY_TIERS.COMBAT_DEFENSE && !raw.lifeSaving) {
        const cTargetId = raw.targetId ?? raw.args?.entityId ?? null;
        if (cTargetId != null) {
          const threatsList = threatSample?.threats ?? obs?.threats ?? [];
          const matchedThreat = threatsList.find((t: ThreatEntityLike) => t.id === cTargetId);
          const tPos = matchedThreat ? entityPos(matchedThreat) : (raw.targetPos ?? raw.args?.targetPos ?? null);
          const selfPos = obs?.pos ?? threatSample?.pos ?? null;
          const meleeClose = Boolean(tPos && isValidPoint(selfPos) && pointDistance(selfPos, tPos) <= 4.0);
          const recentSet = threatSample?.recentAttackers;
          const isRecentTarget = Boolean((recentSet instanceof Set && recentSet.has(cTargetId)) || (Array.isArray(recentSet) && recentSet.includes(cTargetId)));
          if (!meleeClose && !isRecentTarget && this._backoffs.isCombatBackedOff({ targetKey: String(cTargetId), sectionRev, epoch, now })) {
            rejected.push({ ruleId, tier, reason: 'combat_target_backed_off', targetId: cTargetId });
            return false;
          }
        }
      }
      if (isIdlePickup(tier, ruleId, raw.id ?? raw.action, raw.args?.entityId)) {
        const dropId = raw.targetId ?? raw.args?.entityId ?? null;
        const dropPos = raw.dropPos ?? raw.targetPos ?? null;
        const emptySlots = raw.emptySlots ?? obs?.emptySlots ?? null;
        if (dropId != null && this.isDropBackedOff({ ...raw, dropId, dropPos, emptySlots, dimension, epoch, stopGeneration, now })) {
          rejected.push({ ruleId, tier, reason: 'drop_backed_off', targetId: dropId });
          return false;
        }
      }
      candidates.push({ ...raw, ruleId, tier });
      return true;
    };
    for (const rule of this._rules) {
      const raw = rule.evaluate(obs);
      if (raw && raw === obs?.idleChoices && obs.idleChoices) {
        for (const choice of obs.idleChoices) if (consider(choice, rule)) break;
      } else {
        consider(raw, rule);
      }
    }
  }

  _evaluateVitalStage(ctx: EvaluateContext): void {
    const { obs, threatSample, obsPos, sectionRev, epoch, now, cache, candidates, rejected } = ctx;
    if (
      obs?.vital?.hazard === 'drowning' ||
      candidates.some((c) => c.tier === AUTONOMY_TIERS.VITAL_ESCAPE && c.hazard === 'drowning')
    ) {
      if (Number.isFinite(now)) this._anchorManager._lastDrowningVitalAt = now;
    }

    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i]!;
      if (cand.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) continue;
      const resolved = this._resolveVitalExitInternal(cand, { obs, pos: obsPos, sectionRev, epoch, now });
      if (!resolved.accepted) {
        const bypass = shouldBypassVitalBackoff({
          hazard: cand.hazard,
          critical: Boolean(cand.critical || obs?.vital?.critical),
          oxygen: obs?.vital?.oxygen ?? obs?.oxygen ?? (typeof threatSample?.oxygenLevel === 'number' ? threatSample.oxygenLevel : null),
          airSupply: obs?.vital?.airSupply ?? obs?.airSupply ?? (typeof threatSample?.airSupply === 'number' ? threatSample.airSupply : null),
          remainingCount: 0,
          totalCount: 1,
        });
        if (!bypass) {
          candidates.splice(i, 1);
          rejected.push({
            ruleId: cand.ruleId,
            tier: cand.tier,
            reason: 'vital_exit_backoff',
            ...resolved.rejectedInfo,
          });
          continue;
        }
      }
      candidates[i] = resolved.accepted && resolved.intent ? resolved.intent : cand;
    }

    if (obs?.unreachableTarget) {
      cache.record({
        defenderPos: threatSample?.pos ?? obs?.pos ?? null,
        localSectionRev: sectionRev,
        sectionRev,
        epoch,
        now,
        ...obs.unreachableTarget,
      });
    }
    if (obs?.approachResult?.reached === false && obs?.approachResult?.target) {
      cache.record({
        target: obs.approachResult.target,
        targetPos: obs.approachResult.targetPos ?? null,
        defenderPos: threatSample?.pos ?? obs?.pos ?? null,
        localSectionRev: sectionRev,
        sectionRev,
        epoch,
        reason: obs.approachResult.reason ?? 'unreachable',
        now,
      });
    }
  }

  _evaluateCombatStage(ctx: EvaluateContext): void {
    const {
      obs, threatSample, obsPos, sectionRev, epoch, stopGeneration, now,
      cache, activeLeash, candidates, rejected,
    } = ctx;
    const combatOwner = this._combatOwner;
    const ownedDecision = (!this.stopLatch.halted && combatOwner && combatOwner.epoch === epoch &&
      combatOwner.generation === stopGeneration ? combatOwner.preview() : null) as CombatDecision | null;
    let assessment: ReflexThreatAssessment | null = null;
    let decision: CombatDecision | null = ownedDecision ?? (decisionForObservation(threatSample) as CombatDecision | null);
    let combatKit: CombatKit | undefined;
    const combatContext = threatSample?.combatContext ?? obs?.combatContext ?? undefined;
    if (decision || threatSample || obs?.combatEscalation) {
      const observedEpisode = episodeForDecision(decision) as CombatEpisodeStore | null;
      if (observedEpisode && observedEpisode !== this.combatEpisodeStore) {
        this.combatEpisodeStore = observedEpisode;
        bindEpisodeCache(observedEpisode, this.unreachableCache);
      }
      const combatCand = candidates.find((c) => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
      const sample: ThreatSampleLike | AutonomyObservationInput = threatSample ?? obs;
      combatKit = decision?.kit ?? (combatContext?.kit as CombatKit | null | undefined) ?? undefined;
      if (!combatKit) {
        combatKit = buildFullCombatKit({
          items: combatContext?.items as readonly (CombatItemLike | null | undefined)[] | undefined,
          equipment: { hand: sample.weapon?.name, ...(sample.equipment ?? {}) },
          shieldEquipped: sample.shield?.equipped, shieldRaised: sample.shield?.raised,
        }) as CombatKit;
        if (!sample.equipment && typeof sample.armor === 'number' && sample.armor > 0) {
          Object.assign(combatKit, { equipped: true, armorPoints: sample.armor, toughness: sample.toughness ?? 0 });
        }
      }
      const retreatBlocked = this.isRetreatSuppressed(obsPos, sectionRev, epoch, now);
      if (this._combatRecovery !== null) {
        const sampleHp = sample instanceof Map ? undefined : (sample.hp ?? sample.health);
        const sampleThreats = sample instanceof Map ? undefined : sample.threats;
        if ((typeof sampleHp === 'number' && Number.isFinite(sampleHp) && sampleHp >= RECOVERED_HP) ||
            (!ownedDecision && Array.isArray(sampleThreats) && sampleThreats.length === 0)) {
          this._combatRecovery = null;
        }
      }
      decision ??= evaluateDefenseIntent({
        ...(sample instanceof Map ? {} : sample),
        ...combatContext,
        kit: combatKit,
        threatSample,
        pos: isValidPoint(obsPos) ? obsPos : null,
        now,
        epoch,
        localSectionRev: sectionRev,
        episodeStore: this.combatEpisodeStore,
        unreachableCache: cache instanceof UnreachableTargetCache ? cache : this.unreachableCache,
        inside: (p: Vec3Like) => this.isWithinLeash(p, activeLeash),
        recovering: this.combatRecovering(epoch, stopGeneration),
        retreatBlocked,
        hasCombatLease: Boolean(ownedDecision),
        approachBlocked: obs?.approachBlocked,
        primaryUnreachable: obs?.primaryUnreachable,
        unreachableTargetKeys: obs?.unreachableTargetKeys,
      }).decision as CombatDecision;
      if (this._combatRecovery !== null &&
          (decision.snapshot.hp >= RECOVERED_HP || (!ownedDecision && decision.snapshot.contacts.length === 0))) {
        this._combatRecovery = null;
      }
      const { snapshot } = decision;
      const matchedTarget = this._findMatchingThreat(snapshot.contacts.map((c: CombatContact) => c.entity), combatCand);
      assessment = assessReflexThreat({
        snapshot,
        impacts: decision.impacts,
        target: matchedTarget,
        epoch,
        localSectionRev: sectionRev,
        unreachableCache: cache,
        unreachableTargetKeys: obs?.unreachableTargetKeys,
        approachBlocked: obs?.approachBlocked,
        primaryUnreachable: obs?.primaryUnreachable,
        survivalMargin: decision.survivalMargin,
        escapeAvailable: decision.cornered == null ? null : !decision.cornered,
      });
      const escape = Boolean(isEscapeDisposition(decision.disposition) && decision.sawDanger && !decision.cornerCounter);
      const emergency = decision.emergency ?? null;
      const inCombat = Boolean(ownedDecision || obs?.combatPrepActive || ctx.ownerTier === AUTONOMY_TIERS.COMBAT_DEFENSE);
      const sovereignty = evaluateCombatSovereignty({
        ownedDecision,
        combatPrepActive: Boolean(obs?.combatPrepActive),
        activeSlotTier: ctx.ownerTier,
        decision,
        escape,
      });
      const needsResponse = sovereignty.allowTier20Preempt;

      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i]!;
        if (c.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) continue;
        if (inCombat) {
          candidates.splice(i, 1);
          rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: sovereignty.reason });
          continue;
        }
        const cid = c.id ?? c.action;
        const isShieldEquip = (c.reason === 'ranged_need_shield' || c.reason === 'combat_need_shield') && cid === 'mc.equip';
        const isEmergencyAction = (c.reason === 'totem_emergency_swap' && cid === 'mc.equip') ||
          (String(c.reason ?? '').startsWith('deflect_') && cid === 'mc.attack');
        const isOffhandShieldUse = cid === 'mc.use' && (c.args?.hand === 'off' || c.args?.held === 'shield');
        const isCreeperFuseMove = cid === 'mc.move' && (c.reason === 'creeper_fuse' || emergency?.kind === 'creeper_fuse');
        if (isShieldEquip) {
          candidates.splice(i, 1);
          rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: 'shield_equip_in_encounter' });
        } else if (isEmergencyAction) {
          c.urgent = true;
          c.lifeSaving = true;
        } else if (isOffhandShieldUse) {
          if (sovereignty.routeToEncounter) {
            candidates.splice(i, 1);
          } else {
            c.urgent = true;
          }
        } else if (cid === 'mc.move') {
          if (!needsResponse || !isCreeperFuseMove || decision.cornerCounter) {
            candidates.splice(i, 1);
          } else if (c.args?.to) {
            c.args = {
              ...c.args,
              range: typeof c.args.range === 'number' && Number.isFinite(c.args.range) && c.args.range <= 0.25 ? c.args.range : 0.25,
              route: 'safe',
              maxBreak: 0,
              maxPlace: 0,
            };
          }
        } else if (!needsResponse) {
          candidates.splice(i, 1);
        }
      }

      // Route controlled idle creeper-fuse encounters directly into unified CombatEncounter (first-tick shield raise).
      if (!this.stopLatch.halted && snapshot.hp > 0 && !inCombat && sovereignty.routeToEncounter) {
        const hasCombatCand = candidates.some((c) => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
        const fuseTarget = (emergency?.kind === 'creeper_fuse' ? emergency.source?.entity : null) ?? decision.target?.entity ?? snapshot.contacts[0]?.entity ?? null;
        if (!hasCombatCand && fuseTarget?.id != null) {
          const fuseDist = emergency?.kind === 'creeper_fuse' ? (emergency.source?.dist ?? 6) : (decision.target?.dist ?? 6);
          candidates.push({
            id: 'mc.attack',
            args: {
              entityId: fuseTarget.id,
              target: fuseTarget.name ?? 'creeper',
              mode: 'auto',
              radius: Math.min(32, Math.max(12, Math.ceil(fuseDist + 4))),
              maxHits: 12,
              timeoutMs: 8000,
            },
            tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
            ruleId: 'combat_encounter_fuse',
            reason: emergency?.kind ?? 'creeper_fuse',
            targetId: fuseTarget.id,
            target: fuseTarget.name ?? 'creeper',
            urgent: true,
            lifeSaving: true,
          });
        }
      }

      // Synthesize Tier 20 ONLY for non-combat uncontrolled creeper_fuse emergency (shield or range:0.25 evade).
      const hasTier20Cand = candidates.some((c) => c.tier === AUTONOMY_TIERS.THREAT_RESPONSE);
      if (!this.stopLatch.halted && snapshot.hp > 0 && !inCombat && needsResponse && !hasTier20Cand && emergency?.kind === 'creeper_fuse') {
        const shieldImpact = emergency.canBlock ? emergency : null;
        const to = emergency.escape?.pos ?? (!shieldImpact ? decision.retreatTo ?? null : null);
        const holdingCover = Boolean(shieldImpact && snapshot.shieldRaised && decision.controlled);
        const awayFrom = !decision.cornerCounter && !holdingCover ? decision.awayFrom ?? null : null;
        const reason = 'creeper_fuse';
        const targetId = emergency.source?.entity?.id ?? decision.target?.entity?.id;
        const useShield = Boolean(shieldImpact && !snapshot.shieldRaised);
        const response: Partial<AutonomyCandidate> | null = useShield && shieldImpact ? {
          id: 'mc.use', args: { via: 'held', hand: 'off', gesture: 'hold', ...shieldBlockInput(shieldImpact) },
        } : to ? {
          id: 'mc.move', args: { to, route: 'safe', range: 0.25, maxBreak: 0, maxPlace: 0,
            allowParkour: false, allowLongParkour: false, timeoutMs: 1500 },
          bypassWorkLeash: true,
        } : awayFrom ? {
          id: 'mc.move', args: { awayFrom, distance: 8, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 1500 },
          bypassWorkLeash: true,
        } : null;
        if (response) candidates.push({
          ...response, tier: AUTONOMY_TIERS.THREAT_RESPONSE, ruleId: 'combat_emergency', safeOnly: true,
          reason, escalationReason: reason, ...(targetId != null && { targetId }), urgent: true,
          ...(response.id === 'mc.use' ? { lifeSaving: true } : {}),
          threatAssessment: assessment,
        });
      }

      // Route unarmed/low-HP/outmatched danger into Tier 30 CombatEncounter when no Tier 20 lifesaver applies.
      const hasTier20AfterSynth = candidates.some((c) => c.tier === AUTONOMY_TIERS.THREAT_RESPONSE);
      if (!this.stopLatch.halted && snapshot.hp > 0 && !inCombat && escape && !hasTier20AfterSynth) {
        const hasCombatCand = candidates.some((c) => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
        const escapeTarget = decision.target?.entity ?? snapshot.contacts.find((c: CombatContact) => !c.huntOnly)?.entity ?? null;
        if (!hasCombatCand && escapeTarget?.id != null) {
          const escapeContact = decision.target ?? snapshot.contacts.find((c: CombatContact) => c.entity.id === escapeTarget.id) ?? null;
          const escapePreempt = ctx.effForegroundActive ? classifyThreatPreemption({
            entity: escapeTarget, contact: escapeContact, botPos: obsPos,
            recentAttackers: snapshot.recentAttackers, damageWindow: snapshot.damageWindow,
            impacts: decision.impacts, projectiles: threatSample?.projectiles,
            withinLeash: this.isWithinLeash(entityPos(escapeTarget), activeLeash), now,
          }) : { level: 'ACTIVE_ENGAGEMENT' as const, allowForegroundPreempt: true, reason: 'idle' };
          const escapeDist = decision.target?.dist ?? snapshot.contacts[0]?.dist ?? 6;
          const tookDamage = hasRecentHostileDamage(snapshot.damageWindow, now, 6000);
          const imminentDanger = Boolean(
            escapePreempt.allowForegroundPreempt && (
              tookDamage || snapshot.hp <= 10 ||
              decision.impacts.some((imp: CombatImpact) => imp.kind === 'projectile') ||
              snapshot.contacts.some((c: CombatContact) => !c.huntOnly && c.profile.ranged && (c.losConfirmed ?? c.los) && (c.drawing || (Array.isArray(threatSample?.projectiles) && threatSample.projectiles.some((p) => p.shooterId === c.entity.id)))) ||
              (decision.pressure?.outmatched && snapshot.contacts.filter((c: CombatContact) => !c.huntOnly && (c.losConfirmed ?? c.los)).length >= 2)
            ),
          );
          if (imminentDanger) {
            candidates.push({
              id: 'mc.attack',
              args: { entityId: escapeTarget.id, target: escapeTarget.name ?? 'hostile', mode: 'auto', radius: Math.min(32, Math.max(12, Math.ceil(escapeDist + 4))), maxHits: 12, timeoutMs: 8000 },
              tier: AUTONOMY_TIERS.COMBAT_DEFENSE, ruleId: 'combat_escape_encounter', reason: decision.reason ?? decision.disposition,
              targetId: escapeTarget.id, target: escapeTarget.name ?? 'hostile', urgent: true, lifeSaving: true,
              threatLevel: escapePreempt.level, threatAssessment: assessment,
            });
          }
        }
      }

      if (!this.stopLatch.halted && snapshot.hp > 0 && decision.cornerCounter) {
        const hasCombatCand = candidates.some((c) => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
        const counterTarget = decision.target?.entity ?? snapshot.contacts.find((c: CombatContact) => !c.huntOnly)?.entity ?? null;
        if (!hasCombatCand && counterTarget?.id != null) {
          candidates.push({
            id: 'mc.attack',
            args: { entityId: counterTarget.id, target: counterTarget.name, mode: 'auto', radius: 12, maxHits: 12, timeoutMs: 8000 },
            tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
            ruleId: 'cornered_counter',
            reason: 'cornered_counter',
            targetId: counterTarget.id,
            target: counterTarget.name,
            urgent: true,
            lifeSaving: true,
          });
        }
      }

      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i]!;
        if (c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          if (ctx.effForegroundActive && c.ruleId !== 'cornered_counter' && !c.threatLevel) {
            const tid = c.targetId ?? c.args?.entityId;
            const mc = snapshot.contacts.find((t: CombatContact) => t.entity.id === tid) ?? null;
            const ent = mc?.entity ?? (threatSample?.threats?.find((t: ThreatEntityLike) => t.id === tid) as CombatEntityLike | undefined) ?? null;
            if (ent) {
              const ownerThreat = c.reason === 'owner_under_attack' ? 'under_attack' : c.reason === 'owner_close_threat' ? 'close_threat' : null;
              const p = classifyThreatPreemption({
                entity: ent, contact: mc, botPos: obsPos, recentAttackers: snapshot.recentAttackers,
                damageWindow: snapshot.damageWindow, impacts: decision.impacts, projectiles: threatSample?.projectiles,
                withinLeash: c.bypassWorkLeash ? true : this.isWithinLeash(entityPos(ent), activeLeash), ownerThreat, now,
              });
              c.threatLevel = p.level;
              if (!p.allowForegroundPreempt) { candidates.splice(i, 1); rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: p.reason }); continue; }
            }
          }
          if (decision.cornerCounter || sovereignty.routeToEncounter) {
            const id = c.targetId ?? c.args?.entityId;
            if (decision.cornerCounter && (id === decision.target?.entity?.id || decision.target == null)) c.lifeSaving = true;
          } else if (escape) {
            // Unarmed / low-HP / outmatched escape routes into Tier 30 CombatEncounter instead of being dropped.
            c.lifeSaving = true;
            c.reason = decision.reason ?? c.reason ?? decision.disposition;
            c.threatAssessment = assessment;
            continue;
          }
          const id = c.targetId ?? c.args?.entityId ?? c.args?.targetId;
          const name = c.target ?? c.args?.target;
          const matching = snapshot.contacts.filter(({ entity }: CombatContact) => id != null ? entity.id === id : name == null || entity.name === name);
          const hasRangedFallback = c.args?.mode === 'ranged' || (c.args?.mode === 'auto' &&
            (c.rangedCapable === true || (obs.hasRangedWeapon && obs.hasAmmo &&
              (!matching.length || matching.some((t: CombatContact) => t.los)))));
          const unreachable = (t: CombatEntityLike): boolean => {
            const key = targetKeyOf(t);
            return (key != null && assessment!.unreachableTargetKeys.has(key)) ||
              cache.isUnreachable({ target: t, defenderPos: obsPos, localSectionRev: sectionRev, epoch, now });
          };
          const fallbackPos = c.targetPos ?? c.args?.targetPos;
          const cannotReach = matching.length ? matching.every((t: CombatContact) => unreachable(t.entity))
            : (id != null || name != null) && unreachable({
                ...(id != null ? { id } : {}),
                ...(name != null ? { name } : {}),
                pos: isValidPoint(fallbackPos) ? fallbackPos : null,
              });
          if (!hasRangedFallback && cannotReach) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: 'target_cached_unreachable' });
          }
        } else if (c.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (c.id ?? c.action) === 'mc.use') {
          const foodItem = c.args?.item ?? c.args?.held ?? c.item;
          if (c.args?.held === 'shield' || c.args?.hand === 'off') continue;
          const isDrinkableMaintenance =
          c.ruleId === 'reflex_drink_milk' ||
          c.ruleId === 'reflex_drink_potion' ||
          foodItem === 'milk_bucket' ||
          foodItem === 'potion';
        const full = !isDrinkableMaintenance && snapshot.food >= 20 && !(typeof foodItem === 'string' && ALWAYS_EDIBLE_FOODS.has(foodItem));
          const soon = decision.impacts.some((impact: CombatImpact) => impact.ms <= (c.args?.holdMs ?? 1800));
          if (full || soon) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: full ? 'food_full' : 'threat_too_close' });
          }
        }
      }
    }

    ctx.assessment = assessment;
    ctx.decision = decision;
    ctx.combatKit = combatKit;
    ctx.combatContext = combatContext;

    this._evaluateRecoveryGuardrails(ctx);
    this._filterRetreatAndLeash(ctx);
  }

  _evaluateRecoveryGuardrails(ctx: EvaluateContext): void {
    const { obs, threatSample, obsPos, sectionRev, epoch, now, assessment, decision, combatKit, candidates, rejected } = ctx;
    if (this._readinessState === 'recovering') {
      if (isValidPoint(obsPos) && (!this._recoveryAnchor || (this._recoveryAnchor.kind === 'base' && !this.isWithinLeash(obsPos, this._recoveryAnchor)))) {
        this._recoveryAnchor = {
          kind: 'respawn',
          pos: copyPoint(obsPos),
          radius: this._anchorManager._anchors.base?.radius ?? DEFAULT_LEASH_RADII.work,
          epoch,
        };
      }
      const hasFreshSnapshot = Boolean(
        isValidPoint(obsPos) &&
        (threatSample != null ||
          (Array.isArray(obs?.threats) &&
            Number.isFinite(obs?.hp ?? obs?.health) &&
            (obs?.equipment != null || Number.isFinite(obs?.armor))))
      );
      if (hasFreshSnapshot) {
        const snapHp = obs?.hp ?? obs?.health ?? threatSample?.hp ?? threatSample?.health ?? 20;
        const snapFood = obs?.food ?? threatSample?.food ?? 20;
        const snapArmor = threatSample?.armor ?? obs?.armor ?? 0;
        const snapShieldEquipped = Boolean(threatSample?.shield?.equipped ?? obs?.shield?.equipped);
        const snapThreats = threatSample?.threats ?? obs?.threats ?? [];
        const snapDmg = threatSample?.damageWindow ?? obs?.damageWindow ?? null;
        const snapTotalLoss = snapDmg?.totalLoss ?? 0;
        const snapVital = Boolean(obs?.vital || candidates.some((c) => c.tier === AUTONOMY_TIERS.VITAL_ESCAPE));
        const hasPendingEquip = candidates.some(
          (c) => c.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (c.id === 'mc.equip' || c.action === 'mc.equip')
        );
        const snapAssessment: ReflexThreatAssessment = assessment ?? assessReflexThreat({
          ...(obs instanceof Map ? {} : obs),
          pos: isValidPoint(obs?.pos) ? obs.pos : null,
          threatSample: (obs?.threatSample ?? null) as CombatThreatSampleLike | null,
          now,
          epoch,
          localSectionRev: sectionRev,
        });
        const isGeared = snapArmor > 0 || snapShieldEquipped;
        const hasWeapon = combatKit?.hasWeapon ?? false;
        const activeLosThreats = snapThreats.filter((t: ThreatEntityLike) => t?.hasLineOfSight !== false && t?.los !== false && t?.geometry?.visible !== false);
        const isUnderGeared = obs?.underGeared === true || (!isGeared && activeLosThreats.length > 0);
        const marginSurvivable =
          !snapAssessment.shouldRetreat &&
          !decision?.emergency &&
          !snapAssessment.imminentCreeper &&
          (snapThreats.length === 0 || (isGeared && snapAssessment.survivalMarginMs > 1500) || (hasWeapon && snapAssessment.survivalMarginMs > 2500));
        const recoveryAgeMs =
          Number.isFinite(now) && typeof this._recoveryEnteredAt === 'number' && Number.isFinite(this._recoveryEnteredAt) && now >= this._recoveryEnteredAt
            ? now - this._recoveryEnteredAt
            : 0;
        const calmHealthy = snapThreats.length === 0 ? (snapHp >= 10 && snapFood >= 6) : (snapHp >= 16 && snapFood >= 12);

        if (
          obs?.dead !== true &&
          !snapVital &&
          snapTotalLoss === 0 &&
          !hasPendingEquip &&
          ((calmHealthy && !isUnderGeared && marginSurvivable) || (recoveryAgeMs >= 15_000 && !snapAssessment.imminentCreeper))
        ) {
          this._readinessState = 'available';
          this._recoveryReason = null;
          this._recoveryAnchor = null;
        }
      }
    }

    if (this._readinessState === 'recovering') {
      const threatsList = threatSample?.threats ?? obs?.threats ?? [];
      for (let i = candidates.length - 1; i >= 0; i--) {
        const cand = candidates[i]!;
        if (cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          if (cand.lifeSaving) continue;
          const cTargetId = cand.targetId ?? cand.args?.entityId ?? cand.args?.targetId ?? null;
          const matchedThreat = cTargetId != null ? threatsList.find((t: ThreatEntityLike) => t.id === cTargetId) : null;
          const targetPos = matchedThreat ? entityPos(matchedThreat) : (cand.targetPos ?? cand.args?.targetPos ?? null);
          const targetDist = targetPos && isValidPoint(obsPos) ? pointDistance(obsPos, targetPos) : Infinity;
          const isRangedRush = cand.reason === 'ranged_rush' || cand.args?.reason === 'ranged_rush';
          const recentSet = threatSample?.recentAttackers;
          const isRecentTarget = Boolean(
            cTargetId != null && (
              (recentSet instanceof Set && recentSet.has(cTargetId)) ||
              (Array.isArray(recentSet) && recentSet.includes(cTargetId))
            ),
          );
          const handEq = threatSample?.equipment?.hand;
          const handName = typeof handEq === 'string'
            ? handEq
            : (handEq && typeof handEq === 'object' && 'name' in handEq && typeof (handEq as { name?: unknown }).name === 'string'
              ? (handEq as { name: string }).name
              : null);
          const weaponName = threatSample?.weapon?.name ?? handName;
          const hasWeapon = Boolean(weaponName && /(?:sword|axe|trident|bow|crossbow)$/.test(weaponName));
          const maxChaseDist = hasWeapon && (isRecentTarget || !isRangedRush) ? 8.0 : 3.5;
          const isLongChase = Number.isFinite(targetDist) ? targetDist > maxChaseDist : isRangedRush;
          if ((isRangedRush && !hasWeapon) || isLongChase) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'recovering_unguarded_chase' });
          }
        } else if (cand.tier === AUTONOMY_TIERS.IDLE_AUTONOMY) {
          if (isIdlePickup(cand.tier, cand.ruleId, cand.id ?? cand.action, cand.args?.entityId)) {
            const dropPos = cand.dropPos ?? cand.targetPos ?? null;
            const dropDist = isValidPoint(dropPos) && isValidPoint(obsPos) ? pointDistance(obsPos, dropPos) : (cand.radius ?? Infinity);
            if (dropDist > 3.5 || threatsList.length > 0) {
              candidates.splice(i, 1);
              rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'recovering_unguarded_pickup' });
            }
          }
        }
      }
    }
  }

  _filterRetreatAndLeash(ctx: EvaluateContext): void {
    const { obs, threatSample, obsPos, sectionRev, epoch, sampleAt, activeLeash, leashScope, decision, candidates, rejected } = ctx;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i]!;
      if (cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE || (cand.id ?? cand.action) !== 'mc.move') continue;
      if (cand.lifeSaving) continue;
      const retreatFrom = cand.args?.awayFrom ?? cand.args?.from ?? null;
      const retreatDist = typeof cand.args?.distance === 'number' && Number.isFinite(cand.args.distance) ? cand.args.distance : null;
      const origins = cand.rangedOrigins ?? cand.args?.rangedOrigins;
      if (!origins?.length && isValidPoint(obsPos) && isValidPoint(retreatFrom) && retreatDist !== null &&
          pointDistance(obsPos, retreatFrom) >= retreatDist - 0.1) {
        candidates.splice(i, 1);
        rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'retreat_already_satisfied' });
      }
    }

    const baseAnchor = this._anchorManager._anchors[ANCHOR_KINDS.BASE];
    const baseLeash: LeashEntry | null = this._isAnchorValid(ANCHOR_KINDS.BASE, leashScope) && baseAnchor
      ? { kind: ANCHOR_KINDS.BASE, ...baseAnchor, pos: copyPoint(baseAnchor.pos) }
      : null;
    if (activeLeash) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        const cand = candidates[i]!;
        if (cand.lifeSaving) continue;
        if (cand.tier !== AUTONOMY_TIERS.COMBAT_DEFENSE && cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) {
          continue;
        }
        const candLeash =
          (cand.tier === AUTONOMY_TIERS.THREAT_RESPONSE || cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) &&
          cand.bypassWorkLeash === true &&
          activeLeash.kind === ANCHOR_KINDS.WORK
            ? baseLeash
            : activeLeash;
        if (!candLeash) continue;
        const margin = typeof cand.leashMargin === 'number' && Number.isFinite(cand.leashMargin)
          ? cand.leashMargin
          : (typeof obs?.leashMargin === 'number' && Number.isFinite(obs.leashMargin) ? obs.leashMargin : 0);
        const pathRadius = obs?.projectedPathRadius ?? cand.projectedPathRadius;
        const pathOutside = typeof pathRadius === 'number' && Number.isFinite(pathRadius) && pathRadius > candLeash.radius + margin;
        const selfOutside = isValidPoint(obsPos) ? !this.isWithinLeash(obsPos, candLeash, margin) : false;

        if (cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          const threats = decision?.snapshot.contacts.map((c: CombatContact) => c.entity) ?? threatSample?.threats;
          const matchedThreat = this._findMatchingThreat(threats, cand, { leash: candLeash, margin });
          const targetPos = matchedThreat?.pos ?? matchedThreat?.position ?? cand.targetPos ?? cand.args?.targetPos ?? null;
          const targetOutside = isValidPoint(targetPos) ? !this.isWithinLeash(targetPos, candLeash, margin) : false;
          const movingInward =
            selfOutside &&
            isValidPoint(targetPos) &&
            isValidPoint(obsPos) &&
            !targetOutside &&
            pointDistance(targetPos, candLeash.pos) < pointDistance(obsPos, candLeash.pos);

          if (targetOutside || pathOutside || (selfOutside && !movingInward)) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'leash_exceeded', anchorKind: candLeash.kind });
          }
          continue;
        }

        const retreatFrom = cand.args?.awayFrom ?? cand.args?.from ?? null;
        const retreatDist = typeof cand.args?.distance === 'number' && Number.isFinite(cand.args.distance) ? cand.args.distance : 8;
        const destPos = extractDestPoint(cand.args) ?? (isValidPoint(cand.targetPos) ? cand.targetPos : null);
        let exceeds =
          Boolean(obs?.retreatPathExceedsLeash) ||
          pathOutside ||
          (isValidPoint(destPos) && !this.isWithinLeash(destPos, candLeash, margin));

        if (!exceeds && isValidPoint(obsPos)) {
          if (isValidPoint(retreatFrom)) {
            const dx = obsPos.x - retreatFrom.x;
            const dy = obsPos.y - retreatFrom.y;
            const dz = obsPos.z - retreatFrom.z;
            const len = Math.hypot(dx, dy, dz);
            if (len > 1e-6) {
              const remainingStep = Math.max(0, retreatDist - len);
              const projected = {
                x: obsPos.x + (dx / len) * remainingStep,
                y: obsPos.y + (dy / len) * remainingStep,
                z: obsPos.z + (dz / len) * remainingStep,
              };
              if (!this.isWithinLeash(projected, candLeash, margin)) {
                const movesCloser = selfOutside && pointDistance(projected, candLeash.pos) < pointDistance(obsPos, candLeash.pos);
                if (!movesCloser) exceeds = true;
              }
            } else if (selfOutside) {
              exceeds = true;
            }
          } else if (selfOutside) {
            exceeds = true;
          }
        }

        if (exceeds) {
          candidates.splice(i, 1);
          rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'leash_exceeded', anchorKind: candLeash.kind });
        }
      }
    }

    const retreatPos = threatSample?.pos ?? obs?.pos ?? null;
    const retreatNow = sampleAt ?? threatSample?.sampleAt ?? Date.now();
    let retreatSuppressedInStage = false;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i]!;
      if (cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) continue;
      if ((cand.id ?? cand.action) !== 'mc.move') continue;
      const allowEdit =
        cand.safeOnly !== true &&
        ((typeof cand.args?.maxBreak === 'number' && cand.args.maxBreak > 0) ||
          (typeof cand.args?.maxPlace === 'number' && cand.args.maxPlace > 0));
      const resolved = this._resolveRetreatRoute(retreatPos, sectionRev, epoch, retreatNow, { allowEdit });
      if (resolved.suppressed) {
        candidates.splice(i, 1);
        rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'retreat_blocked_backoff' });
        retreatSuppressedInStage = true;
      } else if (resolved.route === 'wilderness' && allowEdit) {
        cand.args = { ...(cand.args ?? {}), route: 'wilderness' };
        cand.safeOnly = false;
      }
    }
    if (retreatSuppressedInStage && !this.stopLatch.halted && decision && decision.snapshot.hp > 0) {
      const hasCombatCand = candidates.some((c) => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
      const blocker = decision.target?.entity ?? decision.snapshot.contacts.find((c: CombatContact) => !c.huntOnly)?.entity ?? null;
      const blockerPos = blocker ? entityPos(blocker) : null;
      const dragonSuppressed = Boolean(
        blocker?.name === 'ender_dragon' &&
        (ctx.effForegroundActive || (blockerPos && isValidPoint(obsPos) && pointDistance(obsPos, blockerPos) > 6)),
      );
      const canCounter = Boolean(
        ctx.combatKit?.hasWeapon ||
        (ctx.combatKit?.armorPoints ?? 0) > 0 ||
        (threatSample?.damageWindow?.totalLoss ?? 0) > 0,
      );
      if (!hasCombatCand && blocker?.id != null && !dragonSuppressed && canCounter) {
        candidates.push({
          id: 'mc.attack',
          args: { entityId: blocker.id, target: blocker.name, mode: 'auto', radius: 12, maxHits: 12, timeoutMs: 8000 },
          tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
          ruleId: 'cornered_counter',
          reason: 'cornered_counter',
          targetId: blocker.id,
          target: blocker.name,
          urgent: true,
          lifeSaving: true,
        });
      }
    }
  }

  _evaluateIdleStage(_ctx: EvaluateContext): void {
    // Tier 60 keeps only zero-lease silent gaze; post_threat_return and idle_pickup movement reflexes are removed.
  }

  _arbitrateMaintenanceAndPreemption(ctx: EvaluateContext): AutonomyEvaluateResult {
    const {
      obs, threatSample, now, sampleAt, epoch, stopGeneration, profile, dimension,
      ownerTier, effForegroundActive, isCognitiveActive, activeSlotNonPreemptible,
      activeLeash, decision, combatContext, candidates, rejected,
    } = ctx;
    if (candidates.length === 0) {
      let primaryRejected = rejected[0] ?? null;
      for (const r of rejected) {
        if ((r.tier ?? Infinity) < (primaryRejected?.tier ?? Infinity)) {
          primaryRejected = r;
        }
      }
      return {
        accepted: false,
        proposal: null,
        reason: primaryRejected?.reason ?? 'no_proposal',
        rejected,
      };
    }

    candidates.sort((a, b) => (a.tier ?? Infinity) - (b.tier ?? Infinity) || Number(a.silent === true) - Number(b.silent === true));
    const best = candidates[0]!;
    const bestTier = best.tier ?? Infinity;

    if (ownerTier !== null && ownerTier !== undefined && activeSlotNonPreemptible) {
      return {
        accepted: false,
        proposal: null,
        candidate: best,
        preempts: false,
        reason: 'slot_non_preemptible',
        rejected,
      };
    }

    if ((isCognitiveActive || (ownerTier == null && effForegroundActive)) && bestTier === AUTONOMY_TIERS.BODY_MAINTENANCE) {
      const vitalsFood = obs?.food ?? threatSample?.food;
      const vitalsHealth = obs?.health ?? obs?.hp ?? threatSample?.hp ?? threatSample?.health;
      const hasVitals = typeof vitalsFood === 'number' && Number.isFinite(vitalsFood) && typeof vitalsHealth === 'number' && Number.isFinite(vitalsHealth);
      const healthyVitals = hasVitals && vitalsFood >= 12 && vitalsHealth > 12;
      const isNonUrgent = best.urgent === false || (best.urgent !== true && healthyVitals);
      if (isNonUrgent) {
        return {
          accepted: false,
          proposal: null,
          candidate: best,
          preempts: false,
          reason: 'non_urgent_maintenance',
          rejected,
        };
      }
    }

    if (
      isForegroundEatProtected({
        ownerTier,
        isCognitiveActive,
        foregroundActive: effForegroundActive,
        candidateTier: bestTier,
        foregroundEating: Boolean(obs?.foregroundEating),
      })
    ) {
      return {
        accepted: false,
        proposal: null,
        candidate: best,
        preempts: false,
        reason: 'eat_window_protected',
        rejected,
      };
    }

    if (ownerTier !== null && ownerTier !== undefined) {
      if (
        !(bestTier < ownerTier) ||
        (ownerTier === AUTONOMY_TIERS.COMBAT_DEFENSE && bestTier > AUTONOMY_TIERS.VITAL_ESCAPE)
      ) {
        return {
          accepted: false,
          proposal: null,
          candidate: best,
          preempts: false,
          reason: 'insufficient_priority',
          rejected,
        };
      }
      if (
        ownerTier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
        bestTier > AUTONOMY_TIERS.VITAL_ESCAPE &&
        bestTier < AUTONOMY_TIERS.BODY_MAINTENANCE &&
        this._activeEat &&
        this._activeEat.epoch === epoch &&
        now <= this._activeEat.until
      ) {
        const eatDecision = evaluateCombatEatPreemption({
          activeEat: this._activeEat,
          snapshot: decision?.snapshot ?? buildCombatSnapshot({
            ...(obs instanceof Map ? {} : obs),
            pos: isValidPoint(obs?.pos) ? obs.pos : null,
            threatSample: (obs?.threatSample ?? null) as CombatThreatSampleLike | null,
            now,
          }),
          impacts: decision?.impacts,
          terrain: (combatContext?.terrain ?? null) as CombatTerrainLike | null,
          hazard: obs?.vital?.hazard,
          now,
        });
        if (!eatDecision.preempt) {
          return {
            accepted: false,
            proposal: null,
            candidate: best,
            preempts: false,
            reason: 'eat_window_protected',
            rejected,
          };
        }
        this._activeEat = null;
      }
    }

    const proposal: AutonomyProposal = {
      ...best,
      kind: 'autonomy_proposal',
      ruleId: best.ruleId ?? 'unknown',
      tier: bestTier,
      action: best.action ?? best.id ?? null,
      args: best.args ?? null,
      hazard: best.hazard ?? null,
      safeOnly: Boolean(best.safeOnly),
      nonPreemptible: Boolean(best.nonPreemptible),
      sampleAt: sampleAt ?? null,
      epoch,
      stopGeneration,
    };

    if (proposal.tier === AUTONOMY_TIERS.VITAL_ESCAPE) {
      this._activeEat = null;
      this._backoffs._lastVitalProposal = {
        hazard: proposal.hazard,
        regionKey: proposal.regionKey ?? 'unknown',
        exitKey: proposal.exitKey ?? 'none',
        stateSig: proposal.stateSig ?? 'rev:0',
        epoch,
        stopGeneration,
      };
    } else if (proposal.tier === AUTONOMY_TIERS.COGNITIVE_TASK) {
      this._activeEat = null;
      this._backoffs._maintenanceBackoffs.clear();
      this._clearWorkState({ clearAnchor: false, clearBlocked: false });
      if (this._readinessState === 'recovering') {
        this._readinessState = 'available';
        this._recoveryReason = null;
        this._recoveryAnchor = null;
      }
    }
    const isDisplacementReflex =
      (proposal.tier === AUTONOMY_TIERS.VITAL_ESCAPE && proposal.hazard !== 'drowning') ||
      proposal.tier === AUTONOMY_TIERS.THREAT_RESPONSE ||
      proposal.tier === AUTONOMY_TIERS.COMBAT_DEFENSE;
    if (isDisplacementReflex) {
      this._anchorManager._lastThreatAt = now;
    }

    return {
      accepted: true,
      preempts: ownerTier !== null && ownerTier !== undefined,
      preemptedTier: ownerTier ?? null,
      epoch,
      stopGeneration,
      proposal,
      rejected,
    };
  }

  evaluate({
    obs = {},
    sampleAt,
    epoch,
    stopGeneration,
    activeSlotTier = null,
    currentOwnerTier = null,
    activeSlotNonPreemptible = false,
    foregroundActive = false,
  }: AutonomyEvaluateOptions = {}): AutonomyEvaluateResult {
    if (epoch === undefined || epoch === null) {
      return { accepted: false, proposal: null, reason: 'missing_epoch' };
    }
    if (this.epoch !== null && this.epoch !== undefined && epoch !== this.epoch) {
      return { accepted: false, proposal: null, reason: 'epoch_stale' };
    }
    if (stopGeneration === undefined || stopGeneration === null) {
      return { accepted: false, proposal: null, reason: 'missing_stop_generation' };
    }
    if (stopGeneration !== this.stopLatch.stopGeneration) {
      return { accepted: false, proposal: null, reason: 'stale_stop_generation' };
    }
    if (sampleAt !== undefined && !Number.isFinite(sampleAt)) {
      return { accepted: false, proposal: null, reason: 'invalid_sample_timestamp' };
    }
    if (typeof sampleAt === 'number' && Number.isFinite(sampleAt) && Number.isFinite(this.stopLatch.lastStopAt) && sampleAt < this.stopLatch.lastStopAt) {
      return { accepted: false, proposal: null, reason: 'pre_stop_sample' };
    }
    if (this.stopLatch.haltedAt !== null) {
      if (typeof sampleAt !== 'number' || !Number.isFinite(sampleAt)) {
        return { accepted: false, proposal: null, reason: 'missing_sample_timestamp' };
      }
      if (sampleAt < this.stopLatch.haltedAt) {
        return { accepted: false, proposal: null, reason: 'pre_stop_sample' };
      }
    }

    this._syncExternalSignals(obs);

    const threatSample: ThreatSampleLike | null =
      obs?.threatSample ??
      (isThreatSampleLike(obs) ? obs : null);
    const now = sampleAt ?? threatSample?.sampleAt ?? Date.now();
    const dimension = obs?.dimension ?? threatSample?.scope?.dimension ?? this._dimension;
    const ownerTier = activeSlotTier ?? currentOwnerTier ?? obs?.activeSlotTier ?? obs?.currentOwnerTier ?? null;
    const effForegroundActive = Boolean(foregroundActive || obs?.foregroundActive);
    const isCognitiveActive = ownerTier === AUTONOMY_TIERS.COGNITIVE_TASK;
    const cache = obs?.unreachableCache ?? this.unreachableCache;
    const sectionRev =
      obs?.localSectionRev ??
      threatSample?.scope?.localSectionRev ??
      obs?.sectionRev ??
      obs?.terrainRev ??
      threatSample?.scope?.sectionRev ??
      0;
    const obsPos = obs?.pos ?? threatSample?.pos ?? null;
    const profile = obs?.profile ?? obs?.worldProfile ?? threatSample?.scope?.profile ?? this._worldProfile;
    const leashScope: LeashScope = { profile, dimension, epoch, stopGeneration };
    const activeLeash = this.resolveActiveLeash(leashScope);

    const ctx: EvaluateContext = {
      obs,
      sampleAt,
      epoch,
      stopGeneration,
      activeSlotNonPreemptible,
      threatSample,
      now,
      dimension,
      ownerTier,
      effForegroundActive,
      isCognitiveActive,
      cache,
      sectionRev,
      obsPos,
      profile,
      leashScope,
      activeLeash,
      candidates: [],
      rejected: [],
      assessment: null,
      decision: null,
      combatKit: undefined,
      combatContext: undefined,
    };

    // 4-stage priority pipeline: Collect -> Vital -> Combat -> Idle -> Maintenance/Preemption
    this._collectEvaluateCandidates(ctx);
    this._evaluateVitalStage(ctx);
    this._evaluateCombatStage(ctx);
    this._evaluateIdleStage(ctx);
    return this._arbitrateMaintenanceAndPreemption(ctx);
  }
}
