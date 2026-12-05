import { ALWAYS_EDIBLE_FOODS } from './survival/food-catalog.js';
import { ERROR_CODES as E, ContractError } from '../contracts/index.js';
import { decisionForObservation, evaluateCombatEatPreemption, isEscapeDisposition } from './combat/defense-planner.js';
import { bindEpisodeCache, buildFullCombatKit, createCombatEpisodeStore, episodeForDecision, evaluateDefenseIntent, shieldBlockInput } from './combat/defense-adapter.js';
import { UnreachableTargetCache, assessReflexThreat, buildCombatSnapshot, entityPos, targetKeyOf } from './combat/targeting.js';
import { AUTONOMY_TIERS, FATAL_HAZARDS, StopLatch, snapshotActiveReflex } from './autonomy/stop-latch.js';
import { shouldBypassVitalBackoff } from './autonomy/vital-policy.js';
import { evaluateCombatSovereignty } from './autonomy/combat-arbitration.js';
import { isForegroundEatProtected } from './autonomy/maintenance-policy.js';
import {
  ANCHOR_KINDS,
  AnchorLeashManager,
  DEFAULT_LEASH_RADII,
  RETURN_BLOCKED_COOLDOWN_MS,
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

export { AUTONOMY_TIERS, FATAL_HAZARDS, StopLatch, snapshotActiveReflex, ANCHOR_KINDS, isWithinLeash };

const isIdlePickup = (tier: any, ruleId: any, action: any, entityId: any) =>
  (tier === AUTONOMY_TIERS.IDLE_AUTONOMY || tier == null) &&
  (ruleId === 'idle_pickup' || (action === 'mc.move' && entityId != null));

/**
 * Six-tier priority arbiter producing typed proposals for Daemon BodySlot.
 */
export class AutonomyStack {
  declare stopLatch: StopLatch;
  declare epoch: any;
  declare _worldProfile: string | null;
  declare _dimension: string | null;
  declare unreachableCache: UnreachableTargetCache;
  declare fallWaterReflex: boolean;
  declare _rules: any[];
  declare _seq: number;
  declare _anchorManager: AnchorLeashManager;
  declare _backoffs: BackoffLedger;
  declare reports: WeakSet<object>;
  declare _lastLifecycleSeq: number;
  declare _lastCommandSeq: number;
  declare _readinessState: string;
  declare _recoveryReason: string | null;
  declare _recoveryAnchor: any;
  declare _recoveryEnteredAt: number | null;
  declare _activeEat: any;
  declare combatEpisodeStore: any;
  declare _combatOwner: any;
  declare _combatRecovery: any;
  declare _lastKnockbackWaitHint: any;

  constructor({
    stopLatch = new StopLatch(),
    epoch = null,
    worldProfile = null,
    dimension = null,
    unreachableCache = new UnreachableTargetCache(),
    fallWaterReflex = false,
  }: Record<string, any> = {}) {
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
      syncExternalSignals: (obs: any) => this._syncExternalSignals(obs),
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

  get _anchors() { return this._anchorManager._anchors; }
  set _anchors(v) { this._anchorManager._anchors = v; }
  get _anchorMeta() { return this._anchorManager._anchorMeta; }
  set _anchorMeta(v) { this._anchorManager._anchorMeta = v; }
  get _returnIntent() { return this._anchorManager._returnIntent; }
  set _returnIntent(v) { this._anchorManager._returnIntent = v; }
  get _blockedReturn() { return this._anchorManager._blockedReturn; }
  set _blockedReturn(v) { this._anchorManager._blockedReturn = v; }
  get _lastThreatAt() { return this._anchorManager._lastThreatAt; }
  set _lastThreatAt(v) { this._anchorManager._lastThreatAt = v; }
  get _lastDrowningVitalAt() { return this._anchorManager._lastDrowningVitalAt; }
  set _lastDrowningVitalAt(v) { this._anchorManager._lastDrowningVitalAt = v; }

  get retreatBlock() { return this._backoffs.retreatBlock; }
  set retreatBlock(v) { this._backoffs.retreatBlock = v; }
  get _vitalExitBackoffs() { return this._backoffs._vitalExitBackoffs; }
  set _vitalExitBackoffs(v) { this._backoffs._vitalExitBackoffs = v; }
  get _breathRefuge() { return this._backoffs._breathRefuge; }
  set _breathRefuge(v) { this._backoffs._breathRefuge = v; }
  get _activeVitalHazard() { return this._backoffs._activeVitalHazard; }
  set _activeVitalHazard(v) { this._backoffs._activeVitalHazard = v; }
  get _lastVitalProposal() { return this._backoffs._lastVitalProposal; }
  set _lastVitalProposal(v) { this._backoffs._lastVitalProposal = v; }
  get _dropBackoffs() { return this._backoffs._dropBackoffs; }
  set _dropBackoffs(v) { this._backoffs._dropBackoffs = v; }
  get _maintenanceBackoffs() { return this._backoffs._maintenanceBackoffs; }
  set _maintenanceBackoffs(v) { this._backoffs._maintenanceBackoffs = v; }

  attachCombat(owner: any) {
    this._combatOwner = owner;
    return () => { if (this._combatOwner === owner) this._combatOwner = null; };
  }

  get combatFuses() { return this.combatEpisodeStore.fuseTracker; }

  combatRecovering(epoch: any, generation: any) {
    return this._combatRecovery?.epoch === epoch && this._combatRecovery.generation === generation;
  }

  recordCombatRecovery(recover: any, epoch: any, generation: any) {
    this._combatRecovery = recover ? { epoch, generation } : null;
  }

  readinessState() {
    return this._readinessState;
  }

  setReadinessState(state: any, { reason = null, anchor = null, at = Date.now() }: Record<string, any> = {}) {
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
        radius: Number.isFinite(anchor.radius) && anchor.radius > 0 ? anchor.radius : DEFAULT_LEASH_RADII.work,
        epoch: this.epoch,
      };
    }
    return this._readinessState;
  }

  snapshot() {
    return {
      readinessState: this._readinessState,
      recoveryReason: this._recoveryReason,
      recoveryAnchor: this._recoveryAnchor ? { ...this._recoveryAnchor, pos: copyPoint(this._recoveryAnchor.pos) } : null,
      epoch: this.epoch,
      stopLatch: this.stopLatch.snapshot(),
    };
  }

  setFallWaterReflex(enabled = false) {
    this.fallWaterReflex = enabled === true;
  }

  setDimension(dim: string | null) {
    this._dimension = typeof dim === 'string' && dim.trim() ? dim.trim() : null;
  }

  setWorldProfile(profile: string | null) {
    this._worldProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : null;
  }

  recordUnreachableTarget(entry: Record<string, any> = {}) {
    return this.unreachableCache.record({ epoch: this.epoch, ...entry });
  }

  clearUnreachableCache() {
    this.unreachableCache.clear();
    this.retreatBlock = null;
  }

  _clearWorkState(opts?: any) {
    this._anchorManager.clearWorkState(opts);
  }

  _assertAnchorKind(kind: any) {
    this._anchorManager.assertAnchorKind(kind);
  }

  _findMatchingThreat(threats: any, cand: any, { leash = null, margin = 0 }: Record<string, any> = {}) {
    const list = Array.isArray(threats) ? threats : [];
    if (!cand || list.length === 0) return null;
    const targetId = cand.targetId ?? cand.args?.entityId ?? cand.args?.targetId ?? null;
    const targetName = cand.target ?? cand.args?.target ?? null;
    if (targetId != null || targetName != null) {
      return list.find(
        t => targetId != null ? t.id === targetId : t.name === targetName
      ) ?? null;
    }
    if (!leash) return null;
    return list.find((t) => {
      const tp = t?.pos ?? t?.position;
      return isValidPoint(tp) && this.isWithinLeash(tp, leash, margin);
    }) ?? list[0] ?? null;
  }

  setEpoch(epoch: any, lifecycleEvent?: any, opts: Record<string, any> = {}) {
    this.epoch = epoch;
    this.retreatBlock = null;
    this._clearWorkState();
    this._vitalExitBackoffs.clear();
    this._breathRefuge = null;
    this._dropBackoffs.clear();
    this._maintenanceBackoffs.clear();
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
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
      const baseValid = this._isAnchorValid(ANCHOR_KINDS.BASE, { epoch }) ? this._anchors.base : null;
      const anchorPt = isValidPoint(respawnPt)
        ? { kind: 'respawn', pos: copyPoint(respawnPt), radius: opts?.radius ?? DEFAULT_LEASH_RADII.work, epoch }
        : baseValid
          ? { kind: 'base', pos: copyPoint(baseValid.pos), radius: baseValid.radius, epoch }
          : null;
      this._readinessState = 'recovering';
      this._recoveryReason = lifecycleEvent;
      this._recoveryEnteredAt = Number.isFinite(opts?.now) ? opts.now : Date.now();
      this._recoveryAnchor = anchorPt;
    }
  }

  notifyNewCommand() {
    this._clearWorkState();
  }

  clearReturnIntent() {
    this._clearWorkState({ clearAnchor: false, clearBlocked: false });
  }

  _syncExternalSignals(obs: any) {
    const lifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    const commandSeq = this.stopLatch._commandSeq ?? 0;
    if (lifecycleSeq !== this._lastLifecycleSeq) {
      this._lastLifecycleSeq = lifecycleSeq;
      this._clearWorkState();
      this._maintenanceBackoffs.clear();
    }
    if (commandSeq !== this._lastCommandSeq || obs?.newCommand === true || obs?.explicitTaskResume === true) {
      this._lastCommandSeq = commandSeq;
      this._maintenanceBackoffs.clear();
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
    const isDead = obs?.dead === true || (Number.isFinite(hp) && hp <= 0);
    if (isDead) {
      this._readinessState = 'recovering';
      this._recoveryReason = 'death';
      this._activeEat = null;
    }
    if (this.stopLatch.halted || isDead) {
      this._clearWorkState({ clearAnchor: isDead, clearBlocked: false });
    }
  }

  /**
   * Sets a fixed `'work'` or `'base'` anchor for leash containment and post-threat return.
   */
  setAnchor(kind: any, anchor: any) {
    return this._anchorManager.setAnchor(kind, anchor);
  }

  getAnchor(kind: any) {
    return this._anchorManager.getAnchor(kind);
  }

  clearAnchor(kind: any) {
    return this._anchorManager.clearAnchor(kind);
  }

  _isAnchorValid(kind: any, opts?: any) {
    return this._anchorManager.isAnchorValid(kind, opts);
  }

  /**
   * Resolves the currently active leash (`work` takes precedence over `base` when valid).
   */
  resolveActiveLeash(opts?: any) {
    return this._anchorManager.resolveActiveLeash(opts);
  }

  isWithinLeash(pos: any, leash: any, extraMargin = 0) {
    return isWithinLeash(pos, leash, extraMargin);
  }

  _armReturnIntent(leash: any, opts: any) {
    this._anchorManager.armReturnIntent(leash, opts);
  }

  /**
   * Evaluates whether a low-priority safe return (`IDLE_AUTONOMY` / `mc.move` with zero edits)
   * should be proposed after threats subside and a stability window elapses.
   */
  evaluatePostThreatReturn(obs: Record<string, any> = {}) {
    return this._anchorManager.evaluatePostThreatReturn(obs);
  }

  _vitalBackoffKey(hazard: any, regionKey: any, exitKey: any) {
    return this._backoffs.vitalBackoffKey(hazard, regionKey, exitKey);
  }

  _isVitalExitBackedOff(opts: any) {
    return this._backoffs.isVitalExitBackedOff(opts);
  }

  _clearOtherVitalHazardBackoffs(currentHazard: any) {
    this._backoffs.clearOtherVitalHazardBackoffs(currentHazard);
  }

  _resolveVitalExitInternal(intent: any, opts: any) {
    return this._backoffs.resolveVitalExitInternal(intent, opts);
  }

  /**
   * Resolves a VITAL_ESCAPE intent against active exit backoffs, clearing stale backoffs
   * from other hazards and substituting a non-backed-off alternate exit when available.
   */
  resolveVitalExit(intent: any, opts: Record<string, any> = {}) {
    return this._resolveVitalExitInternal(intent, opts).intent;
  }

  isDropBackedOff(opts: any) {
    return this._backoffs.isDropBackedOff(opts);
  }

  clearDropBackoff(dropId: any) {
    this._backoffs.clearDropBackoff(dropId);
  }

  _recordDropBackoff(opts: any) {
    return this._backoffs.recordDropBackoff(opts);
  }

  isMaintenanceBackedOff(opts: any) {
    return this._backoffs.isMaintenanceBackedOff(opts);
  }

  clearMaintenanceBackoffs() {
    this._backoffs.clearMaintenanceBackoffs();
  }

  beginActiveEat({
    startedAt = Date.now(),
    holdMs = 2100,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
  }: Record<string, any> = {}) {
    const eatHoldMs = Number.isFinite(holdMs) && holdMs > 0 ? holdMs : 2100;
    this._activeEat = {
      startedAt,
      until: startedAt + eatHoldMs,
      epoch,
      stopGeneration,
    };
  }

  clearActiveEat() {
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
  }: Record<string, any> = {}) {
    const effSectionRev = localSectionRev ?? sectionRev;
    const effNow = Number.isFinite(now) ? now : (Number.isFinite(at) ? at : Date.now());
    const effAction = action ?? id ?? null;
    const effThrew = Boolean(threw || error || err);
    const effStatus = status ?? result?.status ?? (effThrew ? 'error' : null);
    const effReason = reason ?? result?.reason ?? error?.message ?? err?.message ?? null;
    const lastVital = this._lastVitalProposal && this._lastVitalProposal.epoch === epoch ? this._lastVitalProposal : null;
    const effHazard = hazard ?? result?.hazard ?? (tier === AUTONOMY_TIERS.VITAL_ESCAPE ? lastVital?.hazard : null) ?? null;

    if (epoch !== this.epoch) {
      return { recorded: false, reason: 'epoch_stale' };
    }
    if (stopGeneration !== this.stopLatch.stopGeneration) return { recorded:false, reason:'stale_scope' };

    if (Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0) {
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
        ...(Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0 ? { knockbackWaitMs } : {}),
      };
    }

    if (tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (ruleId === 'reflex_eat' || ruleId === 'reflex_equip_armor' || ruleId === 'reflex_equip_shield' || effAction === 'mc.use' || effAction === 'mc.equip')) {
      this._activeEat = null;
      const maintKey = ruleId ?? 'reflex_eat';
      const candItem = item ?? args?.held ?? args?.item ?? null;
      const candSlot = slot ?? null;
      const candFood = Number.isFinite(foodLevel) ? foodLevel : null;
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
        this._maintenanceBackoffs.delete(maintKey);
        return { recorded: true, kind: 'body_maintenance', cleared: true, ruleId: maintKey };
      }
      if (isFailure) {
        const prev = this._maintenanceBackoffs.get(maintKey);
        const sameSig = Boolean(
          prev &&
          prev.epoch === epoch &&
          prev.item === candItem &&
          prev.slot === candSlot &&
          prev.foodLevel === candFood
        );
        const failures = sameSig ? prev.failures + 1 : 1;
        const backoffMs = MAINTENANCE_BACKOFF_MS[Math.min(failures - 1, MAINTENANCE_BACKOFF_MS.length - 1)];
        const entry = {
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
        if (effHazard !== 'drowning') this._lastThreatAt = effNow;
        else if (Number.isFinite(effNow)) this._lastDrowningVitalAt = effNow;
      }
      const effRegionKey = regionKey ?? waterRegionKey ?? (pos ? toRegionKey(pos) : null) ?? lastVital?.regionKey ?? 'unknown';
      const effExitKey = resolveExitKeyValue(exitKey, args?.to ?? args) !== 'none'
        ? resolveExitKeyValue(exitKey, args?.to ?? args)
        : (lastVital?.exitKey ?? 'none');
      const effStateSig = stateSig ?? (effSectionRev !== undefined ? `rev:${effSectionRev}` : null) ?? lastVital?.stateSig ?? 'rev:0';
      const key = this._vitalBackoffKey(effHazard, effRegionKey, effExitKey);

      if (effHazard==='drowning' && !effThrew && (result?.vitalOutcome==='no_op' ||
          result?.vitalOutcome==='progress' || result?.postBreakVerification?.breathRecovered===false)) {
        if (result.breathable || result.vitalOutcome==='no_op') {
          this._breathRefuge={ epoch, regionKey:effRegionKey, until:effNow+BREATH_REFUGE_COOLDOWN_MS };
        }
        if (result.vitalOutcome==='no_op' || result.vitalOutcome==='progress') {
          return { recorded:true, kind:'vital_escape', progress:result.vitalOutcome==='progress', hazard:effHazard,
            regionKey:effRegionKey, exitKey:effExitKey, stateSig:effStateSig };
        }
      }

      const failedBreach=result?.postBreakVerification?.breathRecovered===false;
      if (succeeded && !failedBreach && effReason !== 'hazard_switched' && !result?.switchedHazard) {
        this._vitalExitBackoffs.delete(key);
        return { recorded: true, kind: 'vital_escape', cleared: true, hazard: effHazard, regionKey: effRegionKey, exitKey: effExitKey, stateSig: effStateSig };
      }

      if (failed || failedBreach) {
        const prev = this._vitalExitBackoffs.get(key);
        const sameSig = Boolean(prev && prev.epoch === epoch && prev.stateSig === effStateSig);
        const failures = sameSig ? prev.failures + 1 : 1;
        const backoffMs = Math.min(VITAL_BACKOFF_MAX_MS, VITAL_BACKOFF_BASE_MS * (2 ** (failures - 1)));
        const entry = {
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
      if (!this.stopLatch.halted) this._lastThreatAt = effNow;
      const retreatEntry = this.recordRetreatOutcome({
        route: args?.route ?? 'safe',
        reached: succeeded && !effThrew,
        pos: pos ?? null,
        sectionRev: effSectionRev ?? 0,
        epoch,
        now: effNow,
      });
      return { recorded: true, kind: 'retreat', retreatBlock: retreatEntry };
    }

    const pickupTargetId = targetId ?? args?.entityId ?? result?.targetId ?? null;
    if (isIdlePickup(tier, ruleId, effAction, pickupTargetId)) {
      const collected = result?.collected === true || effReason === 'collected';
      if (collected) {
        this.clearDropBackoff(pickupTargetId);
        return { recorded: true, kind: 'idle_pickup', cleared: true, targetId: pickupTargetId };
      }
      if (failed || succeeded || result?.collected === false) {
        const backoff = this._recordDropBackoff({
          dropId: pickupTargetId,
          dropPos: dropPos ?? result?.dropPos ?? args?.dropPos ?? null,
          emptySlots: emptySlots ?? result?.emptySlots ?? null,
          dropSpawnKey, dropApproach, dropCapacity, dimension,
          epoch,
          stopGeneration,
          now: effNow,
          reason: effReason ?? (effThrew ? 'threw' : 'failed'),
        });
        return { recorded: true, kind: 'idle_pickup', backoff, targetId: pickupTargetId, reason: effReason };
      }
      return { recorded: false, reason: 'indeterminate_outcome' };
    }

    if (effAction === 'mc.move' && (tier === AUTONOMY_TIERS.IDLE_AUTONOMY || ruleId === 'post_threat_return' || this._returnIntent?.inProgress)) {
      const activeKind = this._returnIntent?.anchorKind ?? this.resolveActiveLeash({ epoch, stopGeneration })?.kind ?? null;
      if (succeeded) {
        this._clearWorkState({ clearAnchor: false });
        return { recorded: true, kind: 'post_threat_return', completed: true };
      }
      if (failed) {
        this._clearWorkState({ clearAnchor: false, clearBlocked: false });
        this._blockedReturn = {
          anchorKind: activeKind,
          cellKey: toCellKey(pos),
          sectionRev: effSectionRev ?? 0,
          epoch,
          until: effNow + RETURN_BLOCKED_COOLDOWN_MS,
        };
        return { recorded: true, kind: 'post_threat_return', cancelled: true, reason: effReason };
      }
    }

    if (tier === AUTONOMY_TIERS.COMBAT_DEFENSE || tier === AUTONOMY_TIERS.THREAT_RESPONSE) {
      if (!this.stopLatch.halted) this._lastThreatAt = effNow;
    }

    return { recorded: false, reason: 'unhandled_outcome' };
  }

  recordRetreatOutcome(opts: any) {
    return this._backoffs.recordRetreatOutcome(opts);
  }

  isRetreatSuppressed(pos: any, sectionRev = 0, epoch = this.epoch, now = Date.now(), localSectionRev = null) {
    return this._backoffs.isRetreatSuppressed(pos, sectionRev, epoch, now, localSectionRev);
  }

  _resolveRetreatRoute(pos: any, sectionRev: any, epoch: any, now: any) {
    return this._backoffs.resolveRetreatRoute(pos, sectionRev, epoch, now);
  }

  ensureSlotRules() {
    for (const tier of Object.values(AUTONOMY_TIERS)) {
      const id = `slot_${tier}`;
      if (this._rules.some((r) => r.id === id)) continue;
      this.registerRule({
        id,
        tier,
        evaluate: (obs: any) => obs instanceof Map
          ? obs.get(tier) ?? (tier === AUTONOMY_TIERS.IDLE_AUTONOMY ? (obs as any).idleChoices : null)
          : null,
      });
    }
    return this;
  }

  registerRule({ id, tier, evaluate }: Record<string, any> = {}) {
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
    const seq = existingIdx >= 0 ? this._rules[existingIdx].seq : ++this._seq;
    const entry = { id, tier, evaluate, seq };
    if (existingIdx >= 0) this._rules[existingIdx] = entry;
    else this._rules.push(entry);

    this._rules.sort((a, b) => a.tier - b.tier || a.seq - b.seq);
    return entry;
  }

  _collectEvaluateCandidates(ctx: any) {
    const { obs, threatSample, now, dimension, epoch, stopGeneration, effForegroundActive, isCognitiveActive, candidates, rejected } = ctx;
    const consider = (raw: any, rule: any) => {
      if (!raw || typeof raw !== 'object') return false;
      const tier = raw.tier ?? rule.tier;
      if (typeof tier !== 'number' || !Number.isFinite(tier)) {
        rejected.push({ ruleId: rule.id, reason: 'invalid_tier' });
        return false;
      }

      if (this.stopLatch.halted) {
        const isVitalEscape =
          tier === AUTONOMY_TIERS.VITAL_ESCAPE &&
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
      if (tier === AUTONOMY_TIERS.IDLE_AUTONOMY && effForegroundActive && !isCognitiveActive) {
        rejected.push({ ruleId, tier, reason: 'foreground_reserved' });
        return false;
      }
      if (
        tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
        (ruleId === 'reflex_eat' || ((raw.id ?? raw.action) === 'mc.use' && raw.args?.held !== 'shield' && raw.args?.hand !== 'off'))
      ) {
        const candItem = raw.item ?? raw.args?.held ?? raw.args?.item ?? null;
        const candSlot = raw.slot ?? null;
        const candFood = raw.foodLevel ?? obs?.food ?? threatSample?.food ?? null;
        if (this.isMaintenanceBackedOff({ ruleId, item: candItem, slot: candSlot, foodLevel: candFood, epoch, now })) {
          rejected.push({ ruleId, tier, reason: 'maintenance_backoff' });
          return false;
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
      const { lifeSaving: _ignored, ...candidate } = raw;
      candidates.push({ ...candidate, ruleId, tier });
      return true;
    };
    for (const rule of this._rules) {
      const raw = rule.evaluate(obs);
      if (raw && raw === obs?.idleChoices) {
        for (const choice of raw) if (consider(choice, rule)) break;
      } else {
        consider(raw, rule);
      }
    }
  }

  _evaluateVitalStage(ctx: any) {
    const { obs, threatSample, obsPos, sectionRev, epoch, now, cache, candidates, rejected } = ctx;
    if (
      obs?.vital?.hazard === 'drowning' ||
      candidates.some((c: any) => c.tier === AUTONOMY_TIERS.VITAL_ESCAPE && c.hazard === 'drowning')
    ) {
      if (Number.isFinite(now)) this._lastDrowningVitalAt = now;
    }

    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) continue;
      const resolved = this._resolveVitalExitInternal(cand, { obs, pos: obsPos, sectionRev, epoch, now });
      if (!resolved.accepted) {
        const bypass = shouldBypassVitalBackoff({
          hazard: cand.hazard,
          critical: Boolean(cand.critical || obs?.vital?.critical),
          oxygen: obs?.vital?.oxygen ?? obs?.oxygen ?? null,
          airSupply: obs?.vital?.airSupply ?? obs?.airSupply ?? null,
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
      candidates[i] = resolved.accepted ? resolved.intent : cand;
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

  _evaluateCombatStage(ctx: any) {
    const {
      obs, threatSample, obsPos, sectionRev, epoch, stopGeneration, now, sampleAt,
      cache, activeLeash, leashScope, candidates, rejected,
    } = ctx;
    const combatOwner = this._combatOwner;
    const ownedDecision = !this.stopLatch.halted && combatOwner?.epoch === epoch &&
      combatOwner.generation === stopGeneration ? combatOwner.preview() : null;
    let assessment: any = null;
    let decision = ownedDecision ?? decisionForObservation(threatSample);
    let combatKit;
    const combatContext = threatSample?.combatContext ?? obs?.combatContext;
    if (decision || threatSample || obs?.combatEscalation) {
      const observedEpisode = episodeForDecision(decision);
      if (observedEpisode && observedEpisode !== this.combatEpisodeStore) {
        this.combatEpisodeStore = observedEpisode;
        bindEpisodeCache(observedEpisode, this.unreachableCache);
      }
      const combatCand = candidates.find((c: any) => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
      const sample = threatSample ?? obs;
      combatKit = decision?.kit ?? combatContext?.kit;
      if (!combatKit) {
        combatKit = buildFullCombatKit({
          items: combatContext?.items,
          equipment: { hand: sample.weapon?.name, ...sample.equipment },
          shieldEquipped: sample.shield?.equipped, shieldRaised: sample.shield?.raised,
        });
        if (!sample.equipment && sample.armor > 0) {
          Object.assign(combatKit, { equipped: true, armorPoints: sample.armor, toughness: sample.toughness ?? 0 });
        }
      }
      decision ??= evaluateDefenseIntent({
        ...sample, ...combatContext, kit: combatKit, threatSample,
        pos: obsPos, now, epoch, localSectionRev: sectionRev, episodeStore: this.combatEpisodeStore, unreachableCache: cache,
        inside: (p: any) => this.isWithinLeash(p, activeLeash), recovering: this.combatRecovering(epoch, stopGeneration),
        approachBlocked: obs?.approachBlocked, primaryUnreachable: obs?.primaryUnreachable,
        unreachableTargetKeys: obs?.unreachableTargetKeys,
      }).decision;
      const { snapshot } = decision;
      assessment = assessReflexThreat({
        snapshot, impacts: decision.impacts, target: this._findMatchingThreat(snapshot.contacts.map((c: any) => c.entity), combatCand),
        epoch, localSectionRev: sectionRev, unreachableCache: cache, unreachableTargetKeys: obs?.unreachableTargetKeys,
        approachBlocked: obs?.approachBlocked, primaryUnreachable: obs?.primaryUnreachable,
        survivalMargin: decision.survivalMargin,
        escapeAvailable: decision.cornered == null ? null : !decision.cornered,
      });
      const escape = isEscapeDisposition(decision.disposition) && decision.sawDanger;

      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i];
        if (c.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) continue;
        if (c.reason === 'ranged_need_shield' && (c.id ?? c.action) === 'mc.equip') {
          c.urgent = true;
          c.lifeSaving = true;
        } else if ((c.reason === 'totem_emergency_swap' && (c.id ?? c.action) === 'mc.equip') ||
            (String(c.reason ?? '').startsWith('deflect_') && (c.id ?? c.action) === 'mc.attack')) {
          c.urgent = true;
          c.lifeSaving = true;
        } else if (escape && decision.defensiveEditAllowed && !decision.cornerCounter && !decision.controlled &&
            (c.id ?? c.action) === 'mc.move' && c.args?.route === 'wilderness' && c.args.maxPlace > 0) {
          c.args = { ...c.args, maxBreak: 0, maxPlace: Math.min(2, combatKit.scaffoldBlocks, Math.floor(c.args.maxPlace)) };
          c.lifeSaving = true;
        } else {
          candidates.splice(i, 1);
        }
      }

      const emergency = decision.emergency;
      const sovereignty = evaluateCombatSovereignty({
        ownedDecision,
        combatPrepActive: Boolean(obs?.combatPrepActive),
        decision,
        escape,
      });
      const needsResponse = sovereignty.allowTier20Preempt;
      if (!this.stopLatch.halted && snapshot.hp > 0 && needsResponse) {
        const shieldImpact = emergency?.canBlock ? emergency : decision.shield && decision.impacts.find((i: any) => i.kind === 'creeper_fuse');
        const to = emergency?.escape?.pos ?? (!emergency || !shieldImpact ? decision.retreatTo : null);
        const holdingCover = shieldImpact && snapshot.shieldRaised && decision.controlled;
        const awayFrom = escape && !decision.cornerCounter && !holdingCover ? decision.awayFrom : null;
        const reason = emergency?.kind ?? decision.reason ?? decision.disposition;
        const targetId = (emergency?.kind !== 'projectile' ? emergency?.source.entity.id : null) ?? decision.target?.entity.id;
        const rangedImpact = shieldImpact?.kind === 'projectile';
        const useShield = shieldImpact && !snapshot.shieldRaised &&
          (rangedImpact || (!emergency?.escape && (!to || shieldImpact.kind === 'creeper_fuse' && decision.shield)));
        const response = useShield ? {
          id: 'mc.use', args: { via: 'held', hand: 'off', gesture: 'hold', ...shieldBlockInput(shieldImpact) },
        } : to ? {
          id: 'mc.move', args: { to, route: 'safe', range: 0.25, maxBreak: 0, maxPlace: 0,
            allowParkour: false, allowLongParkour: false, timeoutMs: emergency ? 1000 : 3000 },
          rangedOrigins: decision.rangedOrigins,
        } : awayFrom ? {
          id: 'mc.move', args: { awayFrom, distance: 8, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 3000 },
          rangedOrigins: decision.rangedOrigins, bypassWorkLeash: true,
        } : null;
        if (response) candidates.push({
          ...response, tier: AUTONOMY_TIERS.THREAT_RESPONSE, ruleId: 'combat_emergency', safeOnly: true,
          reason, escalationReason: reason, ...(targetId != null && { targetId }), urgent: true, lifeSaving: true,
          threatAssessment: assessment,
        });
      }

      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i];
        if (c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          if (decision.cornerCounter) {
            const id = c.targetId ?? c.args?.entityId;
            if (id === decision.target?.entity.id) c.lifeSaving = true;
          } else if (assessment.shouldRetreat || decision.pressure?.outmatched || decision.reason === 'undergeared' ||
              decision.reason === 'tactic_stalled') {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: decision.reason ?? assessment.reason ?? 'break_contact' });
            continue;
          }
          const id = c.targetId ?? c.args?.entityId ?? c.args?.targetId;
          const name = c.target ?? c.args?.target;
          const matching = snapshot.contacts.filter(({ entity }: any) => id != null ? entity.id === id : name == null || entity.name === name);
          const hasRangedFallback = c.args?.mode === 'ranged' || (c.args?.mode === 'auto' &&
            (c.rangedCapable === true || (obs.hasRangedWeapon && obs.hasAmmo &&
              (!matching.length || matching.some((t: any) => t.los)))));
          const unreachable = (t: any) => assessment.unreachableTargetKeys.has(targetKeyOf(t)) ||
            cache.isUnreachable({ target: t, defenderPos: obsPos, localSectionRev: sectionRev, epoch, now });
          const cannotReach = matching.length ? matching.every((t: any) => unreachable(t.entity))
            : (id != null || name != null) && unreachable({ id, name, pos: c.targetPos ?? c.args?.targetPos });
          if (!hasRangedFallback && cannotReach) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: 'target_cached_unreachable' });
          }
        } else if (c.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (c.id ?? c.action) === 'mc.use') {
          const foodItem = c.args?.item ?? c.args?.held ?? c.item;
          if (c.args?.held === 'shield' || c.args?.hand === 'off') continue;
          const full = snapshot.food >= 20 && !ALWAYS_EDIBLE_FOODS.has(foodItem);
          const soon = decision.impacts.some((impact: any) => impact.ms <= (c.args?.holdMs ?? 1800));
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

  _evaluateRecoveryGuardrails(ctx: any) {
    const { obs, threatSample, obsPos, sectionRev, epoch, now, assessment, decision, combatKit, candidates, rejected } = ctx;
    if (this._readinessState === 'recovering') {
      if (isValidPoint(obsPos) && (!this._recoveryAnchor || (this._recoveryAnchor.kind === 'base' && !this.isWithinLeash(obsPos, this._recoveryAnchor)))) {
        this._recoveryAnchor = {
          kind: 'respawn',
          pos: copyPoint(obsPos),
          radius: this._anchors.base?.radius ?? DEFAULT_LEASH_RADII.work,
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
        const snapVital = Boolean(obs?.vital || candidates.some((c: any) => c.tier === AUTONOMY_TIERS.VITAL_ESCAPE));
        const hasPendingEquip = candidates.some(
          (c: any) => c.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (c.id === 'mc.equip' || c.action === 'mc.equip')
        );
        const snapAssessment = assessment ?? assessReflexThreat({ ...obs, now, epoch, localSectionRev: sectionRev });
        const isGeared = snapArmor > 0 || snapShieldEquipped;
        const hasWeapon = combatKit?.hasWeapon ?? false;
        const activeLosThreats = snapThreats.filter((t: any) => t?.hasLineOfSight !== false && t?.los !== false && t?.geometry?.visible !== false);
        const isUnderGeared = obs?.underGeared === true || (!isGeared && activeLosThreats.length > 0);
        const marginSurvivable =
          !snapAssessment.shouldRetreat &&
          !decision?.emergency &&
          !snapAssessment.imminentCreeper &&
          (snapThreats.length === 0 || (isGeared && snapAssessment.survivalMarginMs > 1500) || (hasWeapon && snapAssessment.survivalMarginMs > 2500));
        const recoveryAgeMs =
          Number.isFinite(now) && Number.isFinite(this._recoveryEnteredAt) && now >= this._recoveryEnteredAt!
            ? now - this._recoveryEnteredAt!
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
        const cand = candidates[i];
        if (cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          if (cand.lifeSaving) continue;
          const cTargetId = cand.targetId ?? cand.args?.targetId ?? null;
          const matchedThreat = cTargetId != null ? threatsList.find((t: any) => t.id === cTargetId) : null;
          const targetPos = matchedThreat ? entityPos(matchedThreat) : (cand.targetPos ?? cand.args?.targetPos ?? null);
          const targetDist = targetPos && isValidPoint(obsPos) ? pointDistance(obsPos, targetPos) : Infinity;
          const isRangedRush = cand.reason === 'ranged_rush' || cand.args?.reason === 'ranged_rush';
          const isLongChase = Number.isFinite(targetDist) ? targetDist > 3.5 : isRangedRush;
          if (isRangedRush || isLongChase) {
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
          } else if (cand.ruleId === 'post_threat_return') {
            candidates.splice(i, 1);
            rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'recovering_unguarded_return' });
          }
        }
      }
    }
  }

  _filterRetreatAndLeash(ctx: any) {
    const { obs, threatSample, obsPos, sectionRev, epoch, sampleAt, activeLeash, leashScope, decision, candidates, rejected } = ctx;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE || (cand.id ?? cand.action) !== 'mc.move') continue;
      if (cand.lifeSaving) continue;
      const retreatFrom = cand.args?.awayFrom ?? cand.args?.from ?? null;
      const retreatDist = Number.isFinite(cand.args?.distance) ? cand.args.distance : null;
      const origins = cand.rangedOrigins ?? cand.args?.rangedOrigins;
      if (!origins?.length && isValidPoint(obsPos) && isValidPoint(retreatFrom) && Number.isFinite(retreatDist) &&
          pointDistance(obsPos, retreatFrom) >= retreatDist - 0.1) {
        candidates.splice(i, 1);
        rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'retreat_already_satisfied' });
      }
    }

    const baseLeash = this._isAnchorValid(ANCHOR_KINDS.BASE, leashScope)
      ? { kind: ANCHOR_KINDS.BASE, ...this._anchors[ANCHOR_KINDS.BASE], pos: copyPoint(this._anchors[ANCHOR_KINDS.BASE].pos) }
      : null;
    if (activeLeash) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        const cand = candidates[i];
        if (cand.lifeSaving) continue;
        if (cand.tier !== AUTONOMY_TIERS.COMBAT_DEFENSE && cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) {
          continue;
        }
        const candLeash =
          cand.tier === AUTONOMY_TIERS.THREAT_RESPONSE &&
          cand.bypassWorkLeash === true &&
          activeLeash.kind === ANCHOR_KINDS.WORK
            ? baseLeash
            : activeLeash;
        if (!candLeash) continue;
        const margin = Number.isFinite(cand.leashMargin)
          ? cand.leashMargin
          : (Number.isFinite(obs?.leashMargin) ? obs.leashMargin : 0);
        const pathRadius = obs?.projectedPathRadius ?? cand.projectedPathRadius;
        const pathOutside = Number.isFinite(pathRadius) && pathRadius > candLeash.radius + margin;
        const selfOutside = isValidPoint(obsPos) ? !this.isWithinLeash(obsPos, candLeash, margin) : false;

        if (cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          const threats = decision?.snapshot.contacts.map((c: any) => c.entity) ?? threatSample?.threats;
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
        const retreatDist = Number.isFinite(cand.args?.distance) ? cand.args.distance : 8;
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
    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) continue;
      if ((cand.id ?? cand.action) !== 'mc.move' || cand.lifeSaving) continue;
      const resolved = this._resolveRetreatRoute(retreatPos, sectionRev, epoch, retreatNow);
      if (resolved.suppressed) {
        candidates.splice(i, 1);
        rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'retreat_blocked_backoff' });
      } else if (resolved.route === 'wilderness') {
        const nextArgs = { ...(cand.args ?? {}), route: 'wilderness' };
        delete nextArgs.maxBreak;
        delete nextArgs.maxPlace;
        cand.args = nextArgs;
        cand.safeOnly = false;
      }
    }
  }

  _evaluateIdleStage(ctx: any) {
    const {
      obs, threatSample, obsPos, now, epoch, stopGeneration, profile, dimension,
      sectionRev, ownerTier, effForegroundActive, isCognitiveActive, candidates,
    } = ctx;
    const hasHigherReflexCandidate = candidates.some((c: any) => c.tier < AUTONOMY_TIERS.IDLE_AUTONOMY);
    if (
      this._readinessState !== 'recovering' &&
      !this.stopLatch.halted &&
      !effForegroundActive &&
      !hasHigherReflexCandidate &&
      (!isCognitiveActive || this._returnIntent?.inProgress === true)
    ) {
      const returnProposal = this.evaluatePostThreatReturn({
        pos: obsPos,
        threatSample,
        threats: obs?.threats ?? threatSample?.threats,
        damageWindow: obs?.damageWindow ?? threatSample?.damageWindow,
        inThreat: isCognitiveActive ? false : (obs?.inThreat === true),
        vital: obs?.vital,
        hp: obs?.hp ?? obs?.health ?? threatSample?.hp ?? threatSample?.health,
        dead: obs?.dead,
        sampleAt: now,
        epoch,
        stopGeneration,
        profile,
        dimension,
        localSectionRev: sectionRev,
        sectionRev,
        activeSlotTier: ownerTier,
        foregroundActive: effForegroundActive,
        _allowExistingInProgress: isCognitiveActive,
        stableWindowMs: obs?.stableWindowMs,
        returnRange: obs?.returnRange,
        forceReturn: obs?.forceReturn,
        threatClearedAt: obs?.threatClearedAt,
        lastThreatAt: obs?.lastThreatAt,
        returnBlocked: obs?.returnBlocked,
        returnRouteSafe: obs?.returnRouteSafe,
        safeRouteAvailable: obs?.safeRouteAvailable,
        routeSafe: obs?.routeSafe,
      });
      if (returnProposal) {
        candidates.push(returnProposal);
      }
    }
  }

  _arbitrateMaintenanceAndPreemption(ctx: any) {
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

    candidates.sort((a: any, b: any) => a.tier - b.tier || Number(a.silent === true) - Number(b.silent === true));
    const best = candidates[0];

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

    if ((isCognitiveActive || (ownerTier == null && effForegroundActive)) && best.tier === AUTONOMY_TIERS.BODY_MAINTENANCE) {
      const vitalsFood = obs?.food ?? threatSample?.food;
      const vitalsHealth = obs?.health ?? obs?.hp ?? threatSample?.hp ?? threatSample?.health;
      const hasVitals = Number.isFinite(vitalsFood) && Number.isFinite(vitalsHealth);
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
        candidateTier: best.tier,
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
      if (!(best.tier < ownerTier)) {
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
        best.tier > AUTONOMY_TIERS.VITAL_ESCAPE &&
        best.tier < AUTONOMY_TIERS.BODY_MAINTENANCE &&
        this._activeEat &&
        this._activeEat.epoch === epoch &&
        now <= this._activeEat.until
      ) {
        const eatDecision = evaluateCombatEatPreemption({
          activeEat: this._activeEat,
          snapshot: decision?.snapshot ?? buildCombatSnapshot({ ...obs, now }),
          impacts: decision?.impacts,
          terrain: combatContext?.terrain,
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

    const proposal = {
      ...best,
      kind: 'autonomy_proposal',
      ruleId: best.ruleId,
      tier: best.tier,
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
      this._lastVitalProposal = {
        hazard: proposal.hazard,
        regionKey: proposal.regionKey ?? 'unknown',
        exitKey: proposal.exitKey ?? 'none',
        stateSig: proposal.stateSig ?? 'rev:0',
        epoch,
        stopGeneration,
      };
    } else if (proposal.tier === AUTONOMY_TIERS.COGNITIVE_TASK) {
      this._activeEat = null;
      this._maintenanceBackoffs.clear();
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
      this._lastThreatAt = now;
      if (activeLeash && !this.stopLatch.halted) {
        this._armReturnIntent(activeLeash, { now, epoch, stopGeneration, profile, dimension });
      }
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
  }: Record<string, any> = {}) {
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
    if (Number.isFinite(sampleAt) && Number.isFinite(this.stopLatch.lastStopAt) && sampleAt < this.stopLatch.lastStopAt) {
      return { accepted: false, proposal: null, reason: 'pre_stop_sample' };
    }
    if (this.stopLatch.haltedAt !== null) {
      if (!Number.isFinite(sampleAt)) {
        return { accepted: false, proposal: null, reason: 'missing_sample_timestamp' };
      }
      if (sampleAt < this.stopLatch.haltedAt) {
        return { accepted: false, proposal: null, reason: 'pre_stop_sample' };
      }
    }

    this._syncExternalSignals(obs);

    const threatSample =
      obs?.threatSample ??
      (obs && !(obs instanceof Map) && Array.isArray(obs.threats) && obs.damageWindow ? obs : null);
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
    const leashScope = { profile, dimension, epoch, stopGeneration };
    const activeLeash = this.resolveActiveLeash(leashScope);

    const ctx: Record<string, any> = {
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
