import { ERROR_CODES as E, EFFECT_CERTAINTY as FX, ContractError } from '../../contracts/index.js';
import { assertLegalCombatTarget } from '../../policy/entity-policy.js';
import { sourceId } from '../world/driver-helpers.js';
import { ProjectileShotTracker, RANGED_DAMAGE_TYPES } from './projectile-763.js';

const MAX_RETIRED_IDS = 1024;

const DEFAULT_MELEE_ATTACK_TYPES = Object.freeze(new Set([
  'player_attack',
  'melee',
  'player',
]));

function matchesAttackType(damageType: any, validAttackTypes: any) {
  if (validAttackTypes != null) {
    const allowed = validAttackTypes instanceof Set ? validAttackTypes : new Set(validAttackTypes);
    return typeof damageType === 'string' && allowed.has(damageType);
  }
  if (damageType != null) {
    return typeof damageType === 'string' && DEFAULT_MELEE_ATTACK_TYPES.has(damageType);
  }
  return true;
}

function isRangedDamageType(damageType: any) {
  return typeof damageType === 'string' && RANGED_DAMAGE_TYPES.has(damageType);
}

/**
 * Tracks server-backed combat evidence (attempts, confirmed damage hits, living death status=3,
 * entity removal/unload, ID reuse isolation, and third-party kill credit).
 */
export class CombatEvidenceTracker {
  epoch: any;
  attackerEntityId: any;
  defaultWindowMs: number;
  killCreditWindowMs: number;
  clock: () => number;
  shotTracker: any;
  _seq: number;
  _incarnationSeq: number;
  _attempts: any[];
  _confirmedHits: number;
  _bound: Record<string, any> | null;
  _retiredIds: Map<string, any>;

  constructor({
    epoch = null,
    attackerEntityId = null,
    defaultWindowMs = 1500,
    killCreditWindowMs = 5000,
    clock = Date.now,
    shotTracker = null,
  }: Record<string, any> = {}) {
    this.epoch = epoch;
    this.attackerEntityId = attackerEntityId;
    this.defaultWindowMs = defaultWindowMs;
    this.killCreditWindowMs = killCreditWindowMs;
    this.clock = clock;
    this.shotTracker = shotTracker ?? new ProjectileShotTracker({
      epoch,
      shooterEntityId: attackerEntityId,
      clock,
    });

    this._seq = 0;
    this._incarnationSeq = 0;
    this._attempts = [];
    this._confirmedHits = 0;
    this._bound = null;
    this._retiredIds = new Map();
  }

  setEpoch(epoch: any) {
    this.epoch = epoch;
    this._bound = null;
    this._retiredIds.clear();
    this.shotTracker?.setEpoch?.(epoch);
  }

  _idKey(epoch: any, entityId: any) {
    return `${epoch}:${entityId}`;
  }

  _createBinding({ epoch, entityId, entityUuid = null }: Record<string, any>): Record<string, any> {
    return {
      incarnation: ++this._incarnationSeq,
      epoch,
      entityId,
      entityUuid: entityUuid ?? null,
      targetState: 'alive',
      killed: false,
      killCredit: 'none',
      closed: false,
      lastConfirmedHitAt: null,
      lastSelfHitSeq: null,
      lastThirdPartySeq: null,
      thirdPartyFatalClaim: false,
      attempts: [],
      lostReason: null,
    };
  }

  _matchesBound(epoch: any, entityId: any, entityUuid = null) {
    const b = this._bound;
    if (!b || b.closed) return false;
    if (epoch == null || epoch !== b.epoch) return false;
    if (this.epoch != null && epoch !== this.epoch) return false;
    if (entityId == null || entityId !== b.entityId) return false;
    if (entityUuid != null && b.entityUuid != null && entityUuid !== b.entityUuid) return false;
    return true;
  }

  /**
   * Returns true if the given entity is already closed (confirmed dead or lost) in the current epoch.
   */
  isTargetClosed(epoch: any, entityId: any, entityUuid = null) {
    const b = this._bound;
    if (!b || !b.closed) return false;
    if (b.epoch !== epoch || b.entityId !== entityId) return false;
    if (entityUuid != null && b.entityUuid != null && entityUuid !== b.entityUuid) return false;
    return true;
  }

  /**
   * Binds an entity target explicitly or before a swing. Rejects players and non-combat entities.
   */
  bindTarget({ epoch, entityId, entityUuid = null, entityName = null, entity = null }: Record<string, any> = {}) {
    if (entity) {
      assertLegalCombatTarget(entity);
    } else if (entityName != null) {
      assertLegalCombatTarget({ id: entityId, uuid: entityUuid, name: entityName });
    }
    if (epoch == null || entityId == null) {
      throw new ContractError(E.BAD_ARGUMENT, 'Combat binding requires epoch and entityId.');
    }
    if (this.epoch == null) this.epoch = epoch;

    const current = this._bound;
    const sameBinding =
      current &&
      !current.closed &&
      current.epoch === epoch &&
      current.entityId === entityId &&
      (entityUuid == null || current.entityUuid == null || entityUuid === current.entityUuid);

    if (sameBinding) {
      if (current.entityUuid == null && entityUuid != null) {
        current.entityUuid = entityUuid;
      }
      return current;
    }

    if (current && !current.closed) {
      current.closed = true;
    }
    this._bound = this._createBinding({ epoch, entityId, entityUuid });
    return this._bound;
  }

  /**
   * Records a melee swing or ranged shot attempt before dispatching the attack packet.
   */
  recordAttempt({
    epoch,
    entityId,
    entityUuid = null,
    entityName = null,
    entity = null,
    startedAt = this.clock(),
    windowMs = this.defaultWindowMs,
    weaponName = null,
    kind = 'melee',
    projectileId = null,
    projectileName = 'arrow',
  }: Record<string, any> = {}) {
    if (epoch == null || entityId == null) {
      throw new ContractError(E.BAD_ARGUMENT, 'recordAttempt requires epoch and entityId.');
    }
    if (!Number.isFinite(startedAt) || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new ContractError(E.BAD_ARGUMENT, 'recordAttempt requires finite startedAt and positive windowMs.');
    }

    const idKey = this._idKey(epoch, entityId);
    const retired = this._retiredIds.get(idKey);
    if (retired && entityUuid != null && retired.entityUuid != null && retired.entityUuid === entityUuid) {
      throw new ContractError(E.POLICY_DENIED, 'Cannot target an entity instance that was already removed.');
    }

    const binding = this.bindTarget({ epoch, entityId, entityUuid, entityName, entity });
    const attemptKind = kind === 'ranged' ? 'ranged' : 'melee';
    let shot = null;
    if (attemptKind === 'ranged' && this.shotTracker) {
      shot = this.shotTracker.recordShot({
        epoch,
        shooterEntityId: this.attackerEntityId,
        targetId: entityId,
        targetUuid: binding.entityUuid,
        projectileId,
        projectileName,
        weaponName: weaponName ?? 'bow',
        firedAt: startedAt,
        windowMs: Math.max(windowMs, 6000),
      });
    }
    const attempt: Record<string, any> = {
      epoch,
      entityId,
      entityUuid: binding.entityUuid,
      incarnation: binding.incarnation,
      startedAt,
      windowMs: shot?.windowMs ?? windowMs,
      weaponName: weaponName ?? null,
      kind: attemptKind,
      shotId: shot?.shotId ?? null,
      credited: false,
    };
    binding.attempts.push(attempt);
    this._attempts.push(attempt);
    return attempt;
  }

  /**
   * Records a short-lived projectile shot for cross-call ranged hit & kill attribution.
   */
  recordShot(opts: Record<string, any> = {}) {
    const epoch = opts.epoch ?? this.epoch;
    if (this.epoch == null && epoch != null) this.epoch = epoch;
    return this.shotTracker.recordShot({
      epoch,
      shooterEntityId: opts.shooterEntityId ?? this.attackerEntityId,
      ...opts,
    });
  }

  onProjectileSpawned(opts: Record<string, any> = {}) {
    return this.shotTracker.onProjectileSpawned({
      epoch: opts.epoch ?? this.epoch,
      ...opts,
    });
  }

  markForeignProjectile(opts: Record<string, any> = {}) {
    return this.shotTracker.markForeignProjectile({
      epoch: opts.epoch ?? this.epoch,
      ...opts,
    });
  }

  /**
   * Removes a recorded swing attempt that failed before packet dispatch (dispatch === 'notSent').
   */
  discardAttempt(attempt: any) {
    if (!attempt || attempt.credited) return false;
    const idx = this._attempts.indexOf(attempt);
    if (idx === -1) return false;
    this._attempts.splice(idx, 1);
    if (this._bound && Array.isArray(this._bound.attempts)) {
      const boundIdx = this._bound.attempts.indexOf(attempt);
      if (boundIdx !== -1) this._bound.attempts.splice(boundIdx, 1);
      if (
        this._bound.attempts.length === 0 &&
        !this._bound.closed &&
        this._bound.lastConfirmedHitAt == null &&
        this._bound.lastSelfHitSeq == null &&
        this._bound.lastThirdPartySeq == null
      ) {
        this._bound = null;
      }
    }
    return true;
  }

  /**
   * Notifies tracker that a new entity spawned on (epoch, entityId). Invalidates any prior
   * binding sharing that reused ID so old attempts cannot cross-credit the new entity.
   */
  onEntitySpawned({ epoch, entityId, entityUuid = null }: Record<string, any> = {}) {
    const b = this._bound;
    if (!b || b.epoch !== epoch || b.entityId !== entityId) return;
    if (b.entityUuid == null || entityUuid == null || b.entityUuid !== entityUuid) {
      if (b.targetState !== 'dead') {
        b.targetState = 'lost';
        b.killed = false;
        b.lostReason = 'entity_id_reused';
      }
      b.closed = true;
      for (const att of b.attempts) att.closed = true;
    }
  }

  /**
   * Consumes an authoritative damage event. Increments confirmedHits only for our own valid
   * melee attempt or correlated ranged shot (`directId` + `causeId` + same-epoch) within windowMs.
   */
  onDamageEvent({
    epoch,
    targetId,
    targetUuid = null,
    causeId = null,
    directId = null,
    damageType = null,
    attackerEntityId = this.attackerEntityId,
    validAttackTypes = null,
    at = this.clock(),
    fatal = false,
  }: Record<string, any> = {}) {
    const actorId = attackerEntityId ?? this.attackerEntityId;
    const rangedType = isRangedDamageType(damageType);

    if (rangedType) {
      // Never mix foreign players'/mobs' projectiles into our hit ledger.
      if (actorId != null && causeId != null && causeId !== actorId && directId != null) {
        this.shotTracker?.markForeignProjectile?.({ epoch, projectileId: directId, shooterId: causeId, at });
      }
      const boundMatches = this._matchesBound(epoch, targetId, targetUuid);
      const hasConflictBound = Boolean(
        this._bound &&
        !this._bound.closed &&
        (this._bound.epoch !== epoch ||
          this._bound.entityId !== targetId ||
          (targetUuid != null && this._bound.entityUuid != null && targetUuid !== this._bound.entityUuid))
      );
      if (hasConflictBound) {
        return { credited: false, reason: 'target_mismatch' };
      }

      const shotMatch = this.shotTracker?.matchDamageEvent({
        epoch,
        targetId,
        targetUuid,
        causeId,
        directId,
        damageType,
        shooterEntityId: actorId,
        at,
      });

      if (!shotMatch?.matched) {
        if (boundMatches && causeId != null && causeId !== actorId) {
          this._bound!.lastThirdPartySeq = ++this._seq;
          if (fatal) this._bound!.thirdPartyFatalClaim = true;
          return { credited: false, reason: 'third_party' };
        }
        return { credited: false, reason: shotMatch?.reason ?? 'no_matching_shot' };
      }

      if (!boundMatches) {
        const idKey = epoch != null && targetId != null ? this._idKey(epoch, targetId) : null;
        const retired = idKey ? this._retiredIds.get(idKey) : null;
        if (retired && targetUuid != null && retired.entityUuid != null && retired.entityUuid === targetUuid) {
          return { credited: false, reason: 'target_retired' };
        }
        if (this.epoch == null && epoch != null) this.epoch = epoch;
        this._bound = this._createBinding({ epoch, entityId: targetId, entityUuid: targetUuid });
      }

      const b = this._bound!;
      let attempt = b.attempts.find(
        (att: any) =>
          !att.credited &&
          !att.closed &&
          att.epoch === epoch &&
          att.entityId === targetId &&
          att.kind === 'ranged' &&
          att.shotId === shotMatch.shot.shotId &&
          at >= att.startedAt &&
          at - att.startedAt <= att.windowMs
      );
      if (!attempt) {
        attempt = {
          epoch,
          entityId: targetId,
          entityUuid: b.entityUuid,
          incarnation: b.incarnation,
          startedAt: shotMatch.shot.firedAt,
          windowMs: shotMatch.shot.windowMs,
          weaponName: shotMatch.shot.weaponName ?? 'bow',
          kind: 'ranged',
          shotId: shotMatch.shot.shotId,
        };
        b.attempts.push(attempt);
        this._attempts.push(attempt);
      }
      attempt.credited = true;
      this._confirmedHits++;
      b.lastConfirmedHitAt = at;
      b.lastSelfHitSeq = ++this._seq;
      attempt.confirmationSequence = b.lastSelfHitSeq;
      return { credited: true, shotId: shotMatch?.shot?.shotId ?? null };
    }

    if (!this._matchesBound(epoch, targetId, targetUuid)) {
      return { credited: false, reason: 'target_mismatch' };
    }

    const b = this._bound!;
    const isSelfCause =
      actorId != null &&
      ((causeId != null && causeId === actorId) || (directId != null && directId === actorId));

    if (!isSelfCause) {
      // Track third-party hit on our bound target for kill-credit disambiguation.
      b.lastThirdPartySeq = ++this._seq;
      if (fatal) b.thirdPartyFatalClaim = true;
      return { credited: false, reason: causeId == null && directId == null ? 'sourceless' : 'third_party' };
    }
    if (!matchesAttackType(damageType, validAttackTypes)) {
      return { credited: false, reason: 'invalid_damage_type' };
    }

    const attempt = b.attempts.find(
      (att: any) =>
        !att.credited &&
        !att.closed &&
        att.epoch === epoch &&
        att.entityId === targetId &&
        att.kind === 'melee' &&
        (targetUuid == null || att.entityUuid == null || targetUuid === att.entityUuid) &&
        at >= att.startedAt &&
        at - att.startedAt <= att.windowMs
    );

    if (!attempt) {
      return { credited: false, reason: 'no_active_attempt' };
    }

    attempt.credited = true;
    this._confirmedHits++;
    b.lastConfirmedHitAt = at;
    b.lastSelfHitSeq = ++this._seq;
    attempt.confirmationSequence = b.lastSelfHitSeq;
    return { credited: true };
  }

  killCreditFor(attempts: any) {
    const b = this._bound;
    return b?.killCredit === 'self' && attempts.some((attempt: any) => attempt.credited &&
      attempt.epoch === b.epoch && attempt.entityId === b.entityId && attempt.incarnation === b.incarnation &&
      attempt.confirmationSequence === b.lastSelfHitSeq) ? 'self' : null;
  }

  pruneAttempts(now: any) {
    const retain = (a: any) => now - a.startedAt <= Math.max(a.windowMs, this.killCreditWindowMs);
    this._attempts = this._attempts.filter(retain);
    if (this._bound) this._bound.attempts = this._bound.attempts.filter(retain);
  }

  /**
   * Consumes entity_status packets. Status 3 (living entity death in MC 1.20.1) confirms death.
   */
  onEntityStatus({ epoch, entityId, entityUuid = null, status, at = this.clock() }: Record<string, any> = {}) {
    if (status !== 3) return { matched: false };
    if (!this._matchesBound(epoch, entityId, entityUuid)) return { matched: false };

    const b = this._bound!;
    b.targetState = 'dead';
    b.killed = true;
    b.closed = true;

    const withinCreditWindow =
      b.lastConfirmedHitAt != null &&
      at >= b.lastConfirmedHitAt &&
      at - b.lastConfirmedHitAt <= this.killCreditWindowMs;

    const noInterveningThirdParty =
      !b.thirdPartyFatalClaim &&
      b.lastSelfHitSeq != null &&
      (b.lastThirdPartySeq == null || b.lastSelfHitSeq > b.lastThirdPartySeq);

    b.killCredit = withinCreditWindow && noInterveningThirdParty ? 'self' : 'unknown';
    return { matched: true, killed: true, killCredit: b.killCredit };
  }

  /**
   * Handles entity removal / unload / destroy. Never promotes removal without status=3 to killed.
   */
  onEntityRemoved({ epoch, entityId, entityUuid = null, reason = 'entity_removed' }: Record<string, any> = {}) {
    if (epoch != null && entityId != null) {
      const retiredKey = this._idKey(epoch, entityId);
      if (this._retiredIds.has(retiredKey)) this._retiredIds.delete(retiredKey);
      while (this._retiredIds.size >= MAX_RETIRED_IDS) {
        const oldest = this._retiredIds.keys().next().value;
        if (oldest === undefined) break;
        this._retiredIds.delete(oldest);
      }
      this._retiredIds.set(retiredKey, { entityUuid });
    }
    const b = this._bound;
    if (!b || b.epoch !== epoch || b.entityId !== entityId) return { matched: false };
    if (entityUuid != null && b.entityUuid != null && entityUuid !== b.entityUuid) {
      return { matched: false };
    }

    b.closed = true;
    for (const att of b.attempts) att.closed = true;
    if (b.targetState !== 'dead') {
      b.targetState = 'lost';
      b.killed = false;
      b.lostReason = reason;
    }
    return { matched: true, targetState: b.targetState, killed: b.killed };
  }

  summary() {
    const attempts = this._attempts.length;
    const confirmedHits = this._confirmedHits;
    const b = this._bound;
    const targetState = b ? b.targetState : 'idle';
    const killed = Boolean(b?.killed);
    const killCredit = b ? b.killCredit : 'none';

    let effects: string = FX.CONFIRMED;
    if (attempts === 0) {
      effects = targetState === 'lost' || (targetState === 'dead' && killCredit !== 'self') ? FX.UNKNOWN : FX.CONFIRMED;
    } else if (confirmedHits === 0) {
      effects = FX.UNKNOWN;
    } else if (targetState === 'dead') {
      effects = killCredit === 'self' ? FX.CONFIRMED : FX.PARTIAL;
    } else if (targetState === 'lost') {
      effects = FX.PARTIAL;
    } else {
      effects = confirmedHits === attempts ? FX.CONFIRMED : FX.PARTIAL;
    }

    return {
      attempts,
      hits: attempts,
      confirmedHits,
      targetState,
      killed,
      killCredit,
      loot: {},
      effects,
    };
  }
}

const episodes = new WeakMap();
const MELEE_PACKET_TYPES = new Set(['player_attack']);

export function resetCombatEpisodeEvidence(store: any) {
  episodes.get(store)?.detach();
  episodes.delete(store);
}

/** Keep authoritative target bindings listening during the gap between actuator leases. */
export function combatEpisodeEvidence(store: any, { driver, session, bot, epoch, generation, clock }: Record<string, any>) {
  const existing = episodes.get(store);
  if (existing?.session === session && existing.epoch === epoch && existing.generation === generation) {
    existing.clock = clock;
    return existing.router;
  }
  resetCombatEpisodeEvidence(store);
  const bindings = new Map();
  const options = { epoch, attackerEntityId: bot.entity.id, shotTracker: session.shotTracker,
    clock: () => state.clock() };
  const find = (id: any) => bindings.get(id)?.tracker;
  const router = {
    isClosed(entity: any) {
      const binding = bindings.get(entity?.id);
      return Boolean(binding && binding.entity === entity && binding.tracker.isTargetClosed(epoch, entity.id, entity.uuid));
    },
    forTarget(entity: any) {
      let binding = bindings.get(entity.id);
      if (binding?.entity !== entity) {
        const tracker = new CombatEvidenceTracker(options);
        tracker.bindTarget({ epoch, entityId: entity.id, entityUuid: entity.uuid, entity });
        binding = { entity, tracker };
      }
      binding.tracker.pruneAttempts(state.clock());
      bindings.delete(entity.id);
      bindings.set(entity.id, binding);
      if (bindings.size > 64) bindings.delete(bindings.keys().next().value);
      return binding.tracker;
    },
    onDamageEvent(event: any) {
      const entry = find(event.targetId);
      if (entry) return entry.onDamageEvent(event);
      const { directId, causeId, damageType, at } = event;
      if (directId != null && causeId != null && causeId !== bot.entity.id && isRangedDamageType(damageType)) {
        session.shotTracker?.markForeignProjectile({ epoch, projectileId: directId, shooterId: causeId, at });
      }
    },
    onEntityStatus: (event: any) => find(event.entityId)?.onEntityStatus(event),
    onEntityRemoved: (event: any) => find(event.entityId)?.onEntityRemoved(event),
    onEntitySpawned: (event: any) => find(event.entityId)?.onEntitySpawned(event),
    summary(id: any, attempts: any) {
      const primary = find(id);
      return { confirmedHits: attempts.filter((attempt: any) => attempt.credited).length,
        killed: primary?.summary().killed ?? false, killCredit: primary?.killCreditFor(attempts) ?? null };
    },
    dispose() {
      state.detach();
    },
  };
  const removals: Array<() => void> = [];
  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    if (episodes.get(store) === state) episodes.delete(store);
    bindings.clear();
    if (Array.isArray(session?.removers)) {
      const idx = session.removers.indexOf(detach);
      if (idx !== -1) session.removers.splice(idx, 1);
    }
    for (const fn of removals.splice(0)) fn();
  };
  const state = { session, epoch, generation, clock, router, detach };
  if (Array.isArray(session?.removers)) session.removers.push(detach);
  episodes.set(store, state);
  const watch = (emitter: any, name: any, fn: any) => {
    if (!emitter?.prependListener || !emitter.removeListener) return;
    const callback = (packet: any) => {
      if (driver.session !== session || driver.epoch !== epoch || driver.stopGeneration !== generation ||
          session._combatEpisodeStore !== store || session.ended) {
        state.detach();
        return;
      }
      if (!session.combat) fn(packet);
    };
    emitter.prependListener(name, callback);
    removals.push(() => emitter.removeListener(name, callback));
  };
  watch(bot._client, 'damage_event', (p: any) => {
    const own = bot.entity.id, cause = sourceId(p.sourceCauseId), direct = sourceId(p.sourceDirectId);
    const type = session.damageKinds?.get(p.sourceTypeId);
    const retainOwn = isRangedDamageType(type) || type === 'player_attack' && cause === own && direct === own;
    router.onDamageEvent({ epoch, targetId: p.entityId, targetUuid: bot.entities?.[p.entityId]?.uuid,
      causeId: retainOwn || cause !== own ? cause : null, directId: retainOwn || direct !== own ? direct : null,
      damageType: type, validAttackTypes: MELEE_PACKET_TYPES });
  });
  watch(bot._client, 'entity_status', (p: any) => router.onEntityStatus({
    epoch, entityId: p.entityId, entityUuid: bot.entities?.[p.entityId]?.uuid, status: p.entityStatus,
  }));
  watch(bot._client, 'entity_destroy', (p: any) => {
    for (const id of p.entityIds) router.onEntityRemoved({ epoch, entityId: id, entityUuid: bot.entities?.[id]?.uuid });
  });
  watch(bot, 'entityGone', (e: any) => router.onEntityRemoved({ epoch, entityId: e.id, entityUuid: e.uuid }));
  watch(bot, 'entitySpawn', (e: any) => router.onEntitySpawned({ epoch, entityId: e.id, entityUuid: e.uuid }));
  return router;
}
