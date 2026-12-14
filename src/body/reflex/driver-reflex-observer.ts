import type { DriverActiveWriteLease, DriverArbiterLeaseLike, MineflayerDriverHost } from '../driver-types.js';
import { asForegroundRetreatKind, type ForegroundRetreatKind } from '../protocol/types.js';
import { TacticalContext } from '../world/tactical-context.js';
import { createLocomotion, navTerrainOf } from './type-adapters.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import { isTier10VitalHazard } from '../autonomy/vital-policy.js';
import { classifyThreatPreemption } from '../autonomy/threat-preemption-policy.js';
import { ANCHOR_KINDS, AUTONOMY_TIERS as T } from '../autonomy-stack.js';
import { ROUTINE_REFLEX_INTERVAL_MS, xyz } from '../world/driver-helpers.js';
import {
  isRecord,
  type AddCandidateFn,
  type BreathEscapePlan,
  type CombatEntitiesOptions,
  type CombatEntitySnapshot,
  type ForegroundAnchorOptions,
  type ForegroundAnchorRecord,
  type ReflexBotLike,
  type ReflexContextInput,
  type ReflexEmitFn,
  type ReflexLocomotionLike,
  type ReflexObservationMap,
  type ReflexProposalLike,
  type StampedReflexProposal,
  type StartSmoothGazeOptions,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
  type VitalExitPlan,
} from './types.js';
import {
  buildHostileSightFilter,
  checkAmbienceEvents,
  collectCombatEntities,
  computeReflexThreatSample,
  createWorldGeometry,
  needsFastPathFullEval,
  recentAttackers as queryRecentAttackers,
  recentOwnerAttackers,
  resolveReflexLosEntities,
  scanNearbyEntitiesForReflex,
  type ComputeThreatSampleOptions,
  type ReflexSession,
  type ThreatSampleOutput,
  type WorldGeometry,
} from './reflex-sampling.js';
import {
  canRunCosmeticGaze as checkCanRunCosmeticGaze,
  computeVitalExits,
  createIdleGazeChoices,
  lookupReflexContext,
  planDrowningEscape,
  proposeVitalEscape,
  recordReflexDamageSample,
  stampReflexProposal,
  startSmoothGaze as runStartSmoothGaze,
  tickSmoothGaze as runTickSmoothGaze,
} from './reflex-vital-plan.js';
import {
  FOREGROUND_RETREAT_DEFER_MIN_DIST,
  applyReflexDefensePlan,
  planReflexDefense,
  proposeReflexMaintenance,
  shouldDeferToForegroundEscape,
  type DefenseContactLike,
  type DefensePlanLike,
  type FullCombatKit,
} from './reflex-defense-plan.js';

export type {
  CombatEntitiesOptions,
  ComputeThreatSampleOptions,
  DefenseContactLike,
  DefensePlanLike,
  FullCombatKit,
  ReflexContextInput,
  ReflexEmitFn,
  ReflexLocomotionLike,
  ReflexSession,
  StartSmoothGazeOptions,
  ThreatSampleOutput,
};

const WATER_REFLEX_INTERVAL_MS = 120;

function isSessionArg(
  value: ReflexSession | ForegroundAnchorOptions | null,
  current: ReflexSession | null,
): value is ReflexSession {
  return value != null && (value === current || 'gate' in value);
}

function createObservationMap(): ReflexObservationMap {
  return new Map<number, ReflexProposalLike>();
}

export class DriverReflexObserver {
  readonly driver: MineflayerDriverHost;

  constructor(driver: MineflayerDriverHost) {
    this.driver = driver;
  }

  markRelated(entity: { id?: number | string | null } | null | undefined): void {
    const ids = this.driver.session?.relatedEntityIds;
    if (!ids || entity?.id == null) return;
    ids.delete(entity.id); ids.set(entity.id, Date.now() + 15000);
    if (ids.size > 64) {
      const oldest = ids.keys().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    }
  }

  ownOxygenLevel(): number | null {
    const s = this.driver.session;
    if (!s) return null;
    const raw = s.suppressForeignBreath
      ? (s.suppressForeignBreath.prevOxygen ?? s.ownOxygenLevel ?? null)
      : (s.ownOxygenLevel ?? s.bot?.oxygenLevel ?? null);
    return typeof raw === 'number' ? raw : null;
  }

  ownAirSupply(_bot: unknown = this.driver.bot): number | null {
    const s = this.driver.session;
    if (!s) return null;
    if (typeof s.airSupply === 'number' && Number.isFinite(s.airSupply)) return s.airSupply;
    const ox = this.ownOxygenLevel();
    return typeof ox === 'number' && Number.isFinite(ox) ? Math.max(0, ox) * 15 : null;
  }

  recordDamageSample(s: ReflexSession, bot: ReflexBotLike, now = Date.now()): number {
    return recordReflexDamageSample(this.driver, s, bot, this.ownAirSupply(bot), now);
  }

  combatEntities(
    radius: number,
    bot: ReflexBotLike = this.driver.bot,
    checkSight = true,
    sharedGeometry: WorldGeometry | null = null,
    opts: CombatEntitiesOptions = {},
  ): CombatEntitySnapshot[] {
    return collectCombatEntities(this.driver, radius, bot, checkSight, sharedGeometry, opts);
  }

  computeThreatSample(
    s: ReflexSession,
    bot: ReflexBotLike,
    now = Date.now(),
    opts: ComputeThreatSampleOptions = {},
  ): ThreatSampleOutput {
    const absorption = this.recordDamageSample(s, bot, now);
    return computeReflexThreatSample(this.driver, s, bot, now, {
      ...opts,
      absorption,
      airSupply: this.ownAirSupply(bot),
      oxygenLevel: this.ownOxygenLevel(),
    });
  }

  recordForegroundAnchor(
    sessionOrOpts: ReflexSession | ForegroundAnchorOptions | null = null,
    botArg: ReflexBotLike | null = null,
    optsArg: ForegroundAnchorOptions = {},
  ): void {
    const hasSessionArg = isSessionArg(sessionOrOpts, this.driver.session);
    const singleArg = botArg == null && !hasSessionArg;
    const s: ReflexSession | null = singleArg ? this.driver.session : (hasSessionArg ? sessionOrOpts : null);
    const bot: ReflexBotLike | null | undefined = singleArg ? s?.bot : botArg;
    const opts: ForegroundAnchorOptions = (singleArg && !hasSessionArg ? sessionOrOpts : optsArg) ?? {};
    const { targetPos = null, itemNames = null, provisional = false } = opts;
    if (!s || !bot?.entity?.position) return;
    const motion = createLocomotion(this.driver, bot), stance = motion.stance();
    if (!stance) return;
    if (!provisional && !stance.recenter && bot.entity.onGround !== false && !motion.waterCell() && !motion.hazard()) {
      this.driver.autonomy.setAnchor(ANCHOR_KINDS.WORK, {
        pos: xyz(bot.entity.position), worldProfile: this.driver.profile.name,
        dimension: bot.game?.dimension, epoch: this.driver.epoch, stopGeneration: this.driver.stopGeneration, source: 'work',
      });
    }
    const now = Date.now(), target = targetPos ?? stance;
    const anchors = this.foregroundAnchors(s, now).filter(a => key(a.targetPos) !== key(target));
    anchors.push({
      pos: xyz(bot.entity.position), targetPos: xyz(target), itemNames: itemNames ? new Set(itemNames) : null,
      provisional: Boolean(provisional), at: now, epoch: this.driver.epoch, stopGeneration: this.driver.stopGeneration,
    });
    s.foregroundAnchors = anchors.slice(-8);
  }

  foregroundAnchors(s: ReflexSession, now: number): ForegroundAnchorRecord[] {
    return (s.foregroundAnchors as ForegroundAnchorRecord[]).filter(
      a => a.epoch === this.driver.epoch && a.stopGeneration === this.driver.stopGeneration && now - a.at <= 15000,
    );
  }

  recentAttackers(
    s: ReflexSession | { attackers?: Map<number, { at: number; entity?: unknown }> } | object,
    bot: { entities?: Record<string, unknown> },
    now: number,
  ): Set<number> {
    const merged = queryRecentAttackers(s, bot, now);
    for (const id of recentOwnerAttackers(s, bot, now)) merged.add(id);
    return merged;
  }

  currentHazard(): string | null {
    const s = this.driver.session, bot = s?.bot;
    if (!s || s.ended || !s.gate?.done || !bot?.entity?.position || bot.health <= 0) return null;
    return createLocomotion(this.driver, bot).hazard();
  }

  hasActiveHazard(hazard?: string | null): boolean {
    const current = this.currentHazard();
    return Boolean(current && (!hazard || current === hazard));
  }

  canPreemptCombatTarget(intent: { targetId?: number | string | null; reason?: string | null; args?: { entityId?: unknown } | null } | null | undefined): {
    allowed: boolean;
    threatLevel?: string;
    reason?: string;
  } {
    const s = this.driver.session, bot = s?.bot as ReflexBotLike | undefined;
    if (!s || s.ended || !s.gate?.done || !bot?.entity?.position || (bot.health ?? 0) <= 0) {
      return { allowed: false, reason: 'body_not_ready' };
    }
    if (intent?.reason === 'cornered_counter' || intent?.reason === 'creeper_fuse') {
      return { allowed: true, threatLevel: 'IMMEDIATE_LETHAL', reason: intent.reason };
    }
    const targetId = intent?.targetId ?? intent?.args?.entityId ?? null;
    const now = Date.now();
    const t = navTerrainOf(this.driver);
    const geometry = createWorldGeometry(t.cached());
    const defs = this.driver.data.entitiesByName;
    const recent = this.recentAttackers(s, bot, now);
    const entities = this.combatEntities(24, bot, true, geometry, {
      sightFilter: buildHostileSightFilter(defs, recent, typeof targetId === 'number' || typeof targetId === 'string' ? targetId : undefined),
    });
    const target = targetId != null ? entities.find((e) => e.id === targetId) : entities[0];
    if (!target) return { allowed: false, reason: 'target_missing' };
    if (!target.fusing && this.activeForegroundRetreat(s, bot) !== null) {
      const nearestThreatDist = entities.reduce(
        (m, e) => (!isPlayerEntity(e) && !isNonCombatEntity(e) ? Math.min(m, distance(bot.entity!.position, e.pos)) : m),
        Infinity,
      );
      if (nearestThreatDist > FOREGROUND_RETREAT_DEFER_MIN_DIST) {
        return { allowed: false, reason: 'foreground_retreat' };
      }
    }
    const leash = this.activeLeash(bot);
    const threatSample = this.computeThreatSample(s, bot, now, { radius: 24, geometry, threatsOverride: entities, checkSight: false });
    const res = classifyThreatPreemption({
      entity: target,
      botPos: bot.entity.position,
      recentAttackers: recent,
      damageWindow: threatSample.damageWindow,
      projectiles: threatSample.projectiles,
      withinLeash: this.driver.autonomy.isWithinLeash(target.pos, leash),
      ownerThreat: intent?.reason === 'owner_under_attack' ? 'under_attack' : intent?.reason === 'owner_close_threat' ? 'close_threat' : null,
      now,
    });
    return { allowed: res.allowForegroundPreempt, threatLevel: res.level, reason: res.reason };
  }

  activeLeash(bot: { game?: { dimension?: string | null } } | null = this.driver.bot): ReturnType<MineflayerDriverHost['autonomy']['resolveActiveLeash']> {
    return this.driver.autonomy.resolveActiveLeash({
      profile: this.driver.profile.name, dimension: bot?.game?.dimension ?? this.driver.session?.dimension ?? 'overworld',
      epoch: this.driver.epoch, stopGeneration: this.driver.stopGeneration,
    });
  }

  private activeReflexOwner(s: ReflexSession): {
    activeSlotTier: number | null;
    activeSlotNonPreemptible?: boolean;
    foregroundActive: boolean;
  } {
    const arbiter = this.driver.navigationPort?.fallWaterAuthority?.arbiter ?? this.driver._hostArbiter;
    const lease = arbiter?.lease;
    const pausedLease = arbiter?.pausedLease;
    const hostFg = Boolean(this.driver._isForegroundActive?.());
    if (lease?.epoch === this.driver.epoch && !lease.signal.aborted) {
      return {
        activeSlotTier: lease.tier,
        activeSlotNonPreemptible: lease.nonPreemptible,
        foregroundActive: hostFg || (lease.tier === T.COGNITIVE_TASK && lease.jobId !== 'reflex'),
      };
    }
    const input = s.activeWrite;
    const writeTier = input?.epoch === this.driver.epoch && !input.signal.aborted ? input.tier ?? T.COGNITIVE_TASK : null;
    const pausedFg = Boolean(pausedLease?.epoch === this.driver.epoch && !pausedLease.signal?.aborted && pausedLease.tier === T.COGNITIVE_TASK && pausedLease.jobId !== 'reflex');
    return {
      activeSlotTier: writeTier,
      foregroundActive: hostFg || pausedFg || writeTier === T.COGNITIVE_TASK,
    };
  }

  private returnPending(_bot: ReflexBotLike): boolean {
    // Tier 60 post_threat_return movement reflex is disabled.
    return false;
  }

  sampleReflexMotion(motion: ReflexLocomotionLike): { hazard: string | null; breath: BreathEscapePlan | undefined } {
    // Share one search within this observation only. Pre-revoke and post-handover
    // samples (and the executor's own validation) still read the current world.
    let breath: BreathEscapePlan | undefined;
    const hazard = motion.hazard({ breathPlan: () => breath ??= planDrowningEscape(this.driver, motion) });
    return { hazard, breath };
  }

  vitalExits(motion: ReflexLocomotionLike, hazard: string | null, breath?: BreathEscapePlan): VitalExitPlan[] {
    return computeVitalExits(this.driver, motion, hazard, breath);
  }

  private reflexObservation(candidates: ReflexObservationMap, _s: ReflexSession, bot: ReflexBotLike, threatSample: ThreatSampleOutput): void {
    const botPos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    const pos: Vec3Like = xyz(botPos), dimension = bot.game?.dimension ?? 'overworld', profile = this.driver.profile.name;
    const scopeRec = isRecord(threatSample.scope) ? threatSample.scope : null;
    const scopeLocalRev = typeof scopeRec?.localSectionRev === 'number' ? scopeRec.localSectionRev : undefined;
    const scopeSectionRev = typeof scopeRec?.sectionRev === 'number' ? scopeRec.sectionRev : undefined;
    const localSectionRev = scopeLocalRev ?? this.driver.worldQuery?.localSectionRev?.(pos, 1) ?? this.driver.worldQuery?.sectionRev ?? 0;
    Object.assign(candidates, {
      threatSample, pos, dimension, profile,
      localSectionRev, sectionRev: scopeSectionRev ?? this.driver.worldQuery.sectionRev ?? 0,
    });
  }

  stampReflex(
    s: ReflexSession,
    proposal: ReflexProposalLike,
    obs: { pos?: Vec3Like; dimension?: string; profile?: string; sectionRev?: number; localSectionRev?: number },
  ): StampedReflexProposal {
    return stampReflexProposal(s, proposal, obs);
  }

  reflexContext(
    id: unknown,
    args: UnknownRecord | null | undefined,
    ctx: ReflexContextInput = {},
  ): StampedReflexProposal | undefined {
    return lookupReflexContext(this.driver, id, args, ctx);
  }

  planDefense(
    s: ReflexSession,
    bot: ReflexBotLike,
    now: number,
    entities: CombatEntitySnapshot[],
    recent: Set<number>,
    threatSample: ThreatSampleOutput,
    cachedTerrain?: TerrainViewLike,
    opts?: { ownerDefense?: boolean },
  ): { plan: DefensePlanLike; kit: FullCombatKit; threats: ReadonlyArray<DefenseContactLike> } {
    return planReflexDefense(this.driver, s, bot, now, entities, recent, threatSample, cachedTerrain, opts);
  }

  activeForegroundRetreat(
    s: ReflexSession | null | undefined = this.driver.session,
    bot: ReflexBotLike | null | undefined = s?.bot as ReflexBotLike | undefined,
  ): ForegroundRetreatKind | null {
    if (!s || s.ended || this.driver.stopLatch?.halted) return null;
    if (bot?.health != null && bot.health <= 0) return null;
    const epoch = this.driver.epoch;
    const stopGeneration = this.driver.stopGeneration;
    const currentDim = bot?.game?.dimension ?? s.dimension ?? null;
    const arbiter = this.driver.navigationPort?.fallWaterAuthority?.arbiter ?? this.driver._hostArbiter;
    const lease = arbiter?.lease;
    const pausedLease = arbiter?.pausedLease;

    const isValidLease = (l: DriverArbiterLeaseLike | null | undefined): ForegroundRetreatKind | null => {
      if (!l) return null;
      const kind = asForegroundRetreatKind(l.foregroundRetreat);
      if (!kind) return null;
      if (l.tier !== T.COGNITIVE_TASK || l.jobId === 'reflex') return null;
      if (l.epoch !== epoch) return null;
      if (l.stopGeneration != null && l.stopGeneration !== stopGeneration) return null;
      if (l.signal?.aborted || l.revoked) return null;
      if (l.softYieldSignal?.aborted || l.yieldRequested) return null;
      if (l.foregroundRetreatDimension != null && currentDim != null && l.foregroundRetreatDimension !== currentDim) return null;
      return kind;
    };

    const activeLeaseKind = isValidLease(lease);
    if (activeLeaseKind) return activeLeaseKind;
    const pausedLeaseKind = isValidLease(pausedLease);
    if (pausedLeaseKind) return pausedLeaseKind;

    const activeFgLease =
      lease && lease.epoch === epoch && !lease.signal?.aborted && !lease.revoked && lease.tier === T.COGNITIVE_TASK && lease.jobId !== 'reflex'
        ? lease
        : (pausedLease && pausedLease.epoch === epoch && !pausedLease.signal?.aborted && !pausedLease.revoked && pausedLease.tier === T.COGNITIVE_TASK && pausedLease.jobId !== 'reflex'
            ? pausedLease
            : null);

    const isValidWrite = (w: DriverActiveWriteLease | null | undefined): ForegroundRetreatKind | null => {
      if (!w || w.isReflex) return null;
      const kind = asForegroundRetreatKind(w.foregroundRetreat);
      if (!kind) return null;
      if (w.tier !== T.COGNITIVE_TASK) return null;
      if (w.epoch !== epoch) return null;
      if (w.stopGeneration != null && w.stopGeneration !== stopGeneration) return null;
      if (w.signal?.aborted) return null;
      if (w.softYieldSignal?.aborted) return null;
      if (w.dimension != null && currentDim != null && w.dimension !== currentDim) return null;
      if (activeFgLease?.jobId && w.jobId && w.jobId !== activeFgLease.jobId) return null;
      return kind;
    };

    if (s.foregroundRetreats instanceof Set) {
      for (const entry of s.foregroundRetreats) {
        const kind = isValidWrite(entry);
        if (kind) return kind;
      }
      return null;
    }
    return isValidWrite(s.activeWrite);
  }

  resampleReflex(
    intent: { targetId?: number | string | null; [key: string]: unknown } | null | undefined,
    ctx: { epoch?: number; stopGeneration?: number; [key: string]: unknown } = {},
  ): StampedReflexProposal | null {
    const s = this.driver.session, bot = s?.bot as ReflexBotLike | undefined;
    if (!s || s.ended || !s.gate?.done || !bot?.entity?.position || (bot.health ?? 0) <= 0) return null;
    const epoch = ctx.epoch ?? this.driver.epoch;
    const stopGeneration = ctx.stopGeneration ?? this.driver.stopGeneration;
    if (epoch !== this.driver.epoch || stopGeneration !== this.driver.stopGeneration) return null;
    const t = navTerrainOf(this.driver), motion = createLocomotion(this.driver, bot, t), feet = cell(bot.entity.position);
    if (!t.at(feet).loaded || !t.at(motion.eye()).loaded) return null;
    const now = Date.now();
    const geometry = createWorldGeometry(t.cached());
    const defs = this.driver.data.entitiesByName, recent = this.recentAttackers(s, bot, now);
    const entities = this.combatEntities(24, bot, true, geometry, {
      sightFilter: buildHostileSightFilter(defs, recent, intent?.targetId),
    });
    const threatSample = this.computeThreatSample(s, bot, now, { radius: 24, geometry, threatsOverride: entities, checkSight: true });
    const candidates = createObservationMap();
    const add: AddCandidateFn = (tier, id, args, extra = {}) => candidates.set(tier, { id, args, ...extra });
    this.reflexObservation(candidates, s, bot, threatSample);
    const owner = this.activeReflexOwner(s);
    const foregroundActive = Boolean(owner.foregroundActive);
    const { hazard, breath } = this.sampleReflexMotion(motion);
    const fatalHazard = isTier10VitalHazard(hazard) ? hazard : null;
    if (fatalHazard) {
      proposeVitalEscape(this.driver, candidates, motion, fatalHazard, breath);
      if (!candidates.size) return null;
    } else {
      const pinnedTarget = intent?.targetId != null ? entities.find(e => e.id === intent.targetId) : null;
      if (intent?.targetId != null && !pinnedTarget) return null;
      const { plan, kit } = this.planDefense(s, bot, now, entities, recent, threatSample, undefined, {
        ownerDefense: intent?.reason === 'owner_under_attack' || intent?.reason === 'owner_close_threat',
      });
      const fgEscaping = this.activeForegroundRetreat(s, bot) !== null;
      candidates.deferToForegroundEscape = shouldDeferToForegroundEscape(fgEscaping, plan, entities, bot.entity.position);
      applyReflexDefensePlan(this.driver, add, s, bot, plan, {
        entities, recent, threatSample, foregroundActive,
        fgEscaping,
        kit,
      });
    }
    const { accepted, proposal } = this.driver.autonomy.evaluate({ obs: candidates, epoch, stopGeneration, sampleAt: now, ...this.activeReflexOwner(s) });
    if (!accepted || !proposal || (proposal.tier !== T.THREAT_RESPONSE && proposal.tier !== T.VITAL_ESCAPE && proposal.tier !== T.COMBAT_DEFENSE)) return null;
    return this.stampReflex(s, proposal, candidates);
  }

  canRunCosmeticGaze(
    s: ReflexSession | null | undefined,
    bot: ReflexBotLike | null | undefined,
    opts: { allowExpressLease?: boolean } = {},
  ): boolean {
    return checkCanRunCosmeticGaze(this.driver, s, bot, opts);
  }

  cancelSmoothGaze(s: ReflexSession | null = this.driver.session): void {
    if (s) s.gaze = null;
  }

  startSmoothGaze(
    s: ReflexSession | null | undefined,
    bot: ReflexBotLike,
    opts: StartSmoothGazeOptions = {},
    now = Date.now(),
  ): boolean {
    return runStartSmoothGaze(this.driver, s, bot, opts, now);
  }

  tickSmoothGaze(s: ReflexSession | null | undefined, bot: ReflexBotLike, now = Date.now()): void {
    runTickSmoothGaze(this.driver, s, bot, now);
  }

  _tacticalRevision(
    s: ReflexSession,
    bot: ReflexBotLike,
    sectionRev = this.driver.worldQuery.localSectionRev(bot.entity?.position, 1),
  ): string {
    return `${sectionRev}|${this.driver.ledger.revision}|${s.entitySpawnSeq}`;
  }

  _sampleTactical(
    s: ReflexSession,
    bot: ReflexBotLike,
    t: TerrainViewLike,
    now: number,
    threatSample: UnknownRecord | null,
    drops: ReadonlyArray<UnknownRecord>,
    sectionRev?: number,
  ): void {
    const dimension = this.driver.dimension(), revision = this._tacticalRevision(s, bot, sectionRev);
    if (s.tactical.frame && s.tactical.frame.dimension !== dimension) s.tactical = new TacticalContext();
    if (!s.tactical.due(now, revision, ROUTINE_REFLEX_INTERVAL_MS)) return;
    s.tacticalInputs = { threatSample, drops, spawnSeq: s.entitySpawnSeq, dimension };
    s.tactical.sample({
      epoch: this.driver.epoch, dimension, now, entity: bot.entity, terrain: t, world: bot.world,
      query: this.driver.worldQuery, ledger: this.driver.ledger, data: this.driver.data, drops, threatSample, revision,
      lastDeathHint: s.lastDeathHint, home: this.driver.profile.home, ultrawarm: s.ultrawarm === true,
    });
  }

  tacticalFrame(): UnknownRecord | null {
    const s = this.driver.session, bot = s?.bot, input = s?.tacticalInputs;
    if (!s?.gate?.done || s.ended || s.waitingPhysicsAfterRespawn || !bot || bot.health <= 0 ||
        !input || input.dimension !== this.driver.dimension() || input.spawnSeq !== s.entitySpawnSeq) return null;
    if (s.tactical.dirty || s.tactical.revision !== this._tacticalRevision(s, bot))
      this._sampleTactical(s, bot, this.driver.terrain().cached(), Date.now(), input.threatSample, input.drops);
    return s.tactical.read(this.driver.epoch, input.dimension);
  }

  observeReflex(
    s: ReflexSession,
    bot: ReflexBotLike,
    now: number,
    emit: ReflexEmitFn,
    { forceEval = false }: { forceEval?: boolean } = {},
  ): void {
    const botEntity = bot.entity;
    const botPos = botEntity?.position;
    if (!s.gate?.done || !botEntity || !botPos || (bot.health ?? 0) <= 0) return;
    const lastEval = s.lastReflexEvalAt;
    const sinceEval = lastEval == null ? Infinity : (now - lastEval);
    const vitalsChanged = bot.health !== s.lastReflexHealth || bot.food !== s.lastReflexFood || (bot.oxygenLevel ?? null) !== s.lastReflexOxygen;
    const damageBypass = Math.max(s.lastDamageEventAt ?? -Infinity, s.lastOwnerDamageAt ?? -Infinity) > (lastEval ?? -Infinity);
    const nearMutationBypass = (s.lastNearWorldMutationAt ?? -Infinity) > (lastEval ?? -Infinity);
    const spawnChanged = s.entitySpawnSeq !== s.lastReflexSpawnSeq;
    const sectionRevNow = this.driver.worldQuery?.localSectionRev?.(botPos, 1) ?? this.driver.worldQuery?.sectionRev ?? 0;
    const sectionChanged = sectionRevNow !== s.lastReflexSectionRev;
    const playerGazePending = Boolean(s.gazeCandidate && !s.idleAloneSince && (now - s.gazeCandidate.since) >= 300 &&
      (now - (s.lastGazeAt ?? -Infinity)) >= 2000 && s.gazeCandidate.player?.id !== s._lastProposedGazeId);
    const inWaterNow = Boolean(botEntity.isInWater);
    const waterEntered = inWaterNow && s.lastReflexInWater === false;
    const effectiveIntervalMs = inWaterNow ? WATER_REFLEX_INTERVAL_MS : ROUTINE_REFLEX_INTERVAL_MS;
    const fastHazard = Boolean(
      botEntity.isInLava ||
      botEntity.isOnFire ||
      (bot.oxygenLevel ?? 20) < 20 ||
      (botEntity.velocity?.y ?? 0) < -0.55,
    );
    if (!forceEval && !fastHazard && !waterEntered && !vitalsChanged && !damageBypass && !nearMutationBypass &&
        !sectionChanged && !spawnChanged && !playerGazePending &&
        sinceEval >= 0 && sinceEval < effectiveIntervalMs) {
      if (!needsFastPathFullEval(this.driver, s, bot, botEntity, botPos, now)) {
        const tacRev = this._tacticalRevision(s, bot, sectionRevNow);
        if (s.tactical.due(now, tacRev, ROUTINE_REFLEX_INTERVAL_MS)) {
          const t = this.driver.terrain().cached(), feet = cell(botPos);
          const eyeCell = cell(offset(botPos, 0, botEntity.eyeHeight ?? 1.62, 0));
          if (!t.at(feet).loaded || !t.at(eyeCell).loaded) {
            this._sampleTactical(s, bot, t, now, null, [], sectionRevNow);
          } else {
            this._sampleTactical(s, bot, t, now, s.lastThreatSample, this.driver.droppedItems(6), sectionRevNow);
          }
        }
        return;
      }
    }
    const t = navTerrainOf(this.driver).cached(), motion = createLocomotion(this.driver, bot, t), feet = cell(botPos);
    if (!t.at(feet).loaded || !t.at(motion.eye()).loaded) {
      this._sampleTactical(s, bot, t, now, null, []);
      return;
    }
    const recent = this.recentAttackers(s, bot, now);
    const scan = scanNearbyEntitiesForReflex(this.driver, s, bot, botEntity, botPos, recent);
    checkAmbienceEvents(this.driver, s, bot, now, emit, scan.ownerPlayers);
    s._seenHostiles = scan.currentHostiles;
    s._seenCloseHostiles = scan.currentCloseHostiles;
    s._seenFusingCreepers = scan.currentFusingCreepers;
    const { hazard, breath } = this.sampleReflexMotion(motion);
    const fatalHazard = isTier10VitalHazard(hazard) ? hazard : null;
    if (!forceEval && !fatalHazard && !waterEntered && !vitalsChanged && !damageBypass && !nearMutationBypass && !sectionChanged &&
        !spawnChanged && !scan.hasNewCloseHostile && !scan.hasNewFusingCreeper && !playerGazePending && sinceEval >= 0 && sinceEval < effectiveIntervalMs) {
      this._sampleTactical(s, bot, t, now, s.lastThreatSample, scan.dropsWithin6, sectionRevNow);
      return;
    }
    s.lastReflexEvalAt = now;
    s.lastReflexInWater = inWaterNow;
    s.lastReflexHealth = bot.health ?? null;
    s.lastReflexFood = bot.food ?? null;
    s.lastReflexOxygen = bot.oxygenLevel ?? null;
    s.lastReflexSpawnSeq = s.entitySpawnSeq;
    s.lastReflexSectionRev = sectionRevNow;

    const { entities, cachedGeometry, getGeometry } = resolveReflexLosEntities(
      this.driver, s, bot, botPos, t, now, recent, scan.rawWithin24, scan.hasNearbyThreats, scan.hasNewFusingCreeper,
    );
    const threatSample = this.computeThreatSample(s, bot, now, {
      radius: 24, geometry: cachedGeometry, threatsOverride: entities, rawEntities: scan.rawWithin24, checkSight: false,
    });
    this._sampleTactical(s, bot, t, now, threatSample, scan.dropsWithin6, sectionRevNow);
    const candidates = createObservationMap();
    const add: AddCandidateFn = (tier, id, args, extra = {}) => candidates.set(tier, { id, args, ...extra });
    this.reflexObservation(candidates, s, bot, threatSample);
    const owner = this.activeReflexOwner(s);
    const foregroundActive = Boolean(owner.foregroundActive);
    const returning = !foregroundActive && owner.activeSlotTier !== T.COGNITIVE_TASK && this.returnPending(bot);
    if (fatalHazard) {
      this.cancelSmoothGaze(s);
      proposeVitalEscape(this.driver, candidates, motion, fatalHazard, breath);
    }
    if (!candidates.has(T.VITAL_ESCAPE)) {
      const inWater = Boolean(botEntity.isInWater || motion.waterCell());
      if (inWater) this.cancelSmoothGaze(s);
      const urgentMaintenanceReady = !bot.currentWindow && !this.driver.prepared && !s.combat;
      const { plan, kit, threats } = this.planDefense(s, bot, now, entities, recent, threatSample, t);
      const underThreat =
        plan.decision.impacts.some((imp) => imp.kind !== 'melee' || imp.ms <= 2500 || Boolean(imp.source?.los)) ||
        threats.some(c => c.los || c.fuse?.active || (typeof c.entity.id === 'number' && recent.has(c.entity.id)));
      const hasActiveLease = Boolean(this.driver._hostArbiter?.lease || this.driver._hostArbiter?.revoking || s.fallWater?.lease);
      if (s.shieldRaised && !s.combat && !s.activeWrite && !underThreat && !hasActiveLease) {
        this.driver._releaseActiveHold(s, bot);
      }
      const idleCheckpoint = !this.driver.pending.size && !bot.currentWindow && !bot.targetDigBlock && !this.driver.prepared && !s.shieldRaised;
      const fgEscaping = this.activeForegroundRetreat(s, bot) !== null;
      candidates.deferToForegroundEscape = shouldDeferToForegroundEscape(fgEscaping, plan, entities, botPos);
      const calmMaintenanceProposal = applyReflexDefensePlan(this.driver, add, s, bot, plan, {
        entities, recent, threatSample, idleCheckpoint, foregroundActive, returning,
        fgEscaping,
        kit,
      });
      proposeReflexMaintenance(this.driver, {
        add, candidates, s, bot, botEntity, motion, inWater, underThreat, foregroundActive,
        urgentMaintenanceReady, idleCheckpoint, recent, threatSample, kit, calmMaintenanceProposal,
      });
      const idleReady = idleCheckpoint && !foregroundActive && !returning && !underThreat && !inWater && motion.stance() &&
        !s.activeWrite && !s.combat && !this.driver.stopLatch.halted && !candidates.size &&
        !threatSample.threats.some((th) => Boolean(th.hasLineOfSight) || (typeof th.reachDistance === 'number' && th.reachDistance <= 8)) && !threatSample.damageWindow.totalLoss;
      if (idleReady) {
        candidates.idleChoices = createIdleGazeChoices(this.driver, s, botEntity, scan.playersWithin12, now, getGeometry);
      } else {
        s.idleAloneSince = null;
      }
    }
    candidates.foregroundEating = Boolean(
      foregroundActive &&
      (bot.usingHeldItem || this.driver._activeHold) &&
      this.driver._activeHold?.itemName !== 'shield' &&
      !s.shieldRaised,
    );
    candidates.combatPrepActive = Boolean(s.combatPrepActive);
    const { accepted, proposal } = this.driver.autonomy.evaluate({
      obs: candidates, epoch: this.driver.epoch,
      stopGeneration: this.driver.stopGeneration, sampleAt: now, ...owner,
    });
    this.driver._emitReadinessIfChanged();
    if (!accepted || !proposal) return;
    const { tier, id, stopGeneration } = proposal;
    const args = proposal.args ?? {};
    const throttle = String(tier) + ':' + (proposal.hazard ? [proposal.hazard, proposal.exitKey, proposal.stateSig].join(':') :
      proposal.ruleId === 'idle_pickup' ? [proposal.dropSpawnKey, proposal.dropApproach, proposal.dropCapacity].join(':') :
      tier === T.THREAT_RESPONSE ? [id, proposal.reason, proposal.targetId].join(':') :
      tier === T.BODY_MAINTENANCE ? [proposal.ruleId ?? id, proposal.item ?? args.held ?? args.item ?? ''].join(':') :
      args.target ?? args.entityId ?? (tier === T.IDLE_AUTONOMY ? id : ''));
    const tierKey = String(tier);
    const last = s.lastSamples.get(tierKey), debounce = tier <= T.THREAT_RESPONSE ? 600 : tier === T.COMBAT_DEFENSE ? 1000 : (id === 'mc.look' ? 2000 : 5000);
    if (last?.key === throttle && last.gen === stopGeneration && now - last.at < debounce) return;
    s.lastSamples.set(tierKey, { key: throttle, gen: stopGeneration, at: now });
    if (proposal.silent) {
      s.lastGazeAt = now;
      const gazeEntityId = typeof args.entityId === 'number' ? args.entityId : null;
      s._lastProposedGazeId = gazeEntityId;
      if (id === 'mc.look' && this.driver._hostArbiter) {
        const gazeYaw = typeof args.yaw === 'number' ? args.yaw : null;
        const gazePitch = typeof args.pitch === 'number' ? args.pitch : null;
        this.startSmoothGaze(s, bot, { targetId: gazeEntityId, yaw: gazeYaw, pitch: gazePitch }, now);
        return;
      }
    }
    const stamped = this.stampReflex(s, proposal, candidates);
    emit('reflex', { ...stamped, threatSample, survival: tier <= T.COMBAT_DEFENSE ? stamped : null, idle: tier > T.COMBAT_DEFENSE ? stamped : null });
  }
}
