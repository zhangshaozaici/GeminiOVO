import { isDeepStrictEqual } from 'node:util';
import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import { canWriteClientPacket, writeClientPacket } from '../protocol/protocol-adapter.js';
import { isEyeSubmerged, resolveBlockDropNames } from '../world/work-quote.js';
import { planBreathEscape } from './breath-plan.js';
import { createLocomotion, enchantsOf, geometryPoseOf, isItemLike } from './type-adapters.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { computeVitalExitTimeoutMs } from '../autonomy/vital-policy.js';
import { isNonCombatDamageCause, normalizeDamageCause } from '../autonomy/threat-preemption-policy.js';
import { AUTONOMY_TIERS as T } from '../autonomy-stack.js';
import { readEntityStatusEffects } from '../world-query/index.js';
import { handSlot, readAuthoritativeItems } from '../inventory/player-slots.js';
import {
  COSMETIC_GAZE_MAX_STEP_RAD,
  COSMETIC_GAZE_TTL_MS,
  VITAL_TRAPPED_THROTTLE_MS,
  lookAngles,
  point,
  regionOf,
  samePoint,
  vec,
  xyz,
} from '../world/driver-helpers.js';
import {
  isBreathToolBot,
  isVec3Like,
  type AlternateVitalExit,
  type BreathEscapePlan,
  type PlayerDistanceEntry,
  type ReflexBotLike,
  type ReflexContextInput,
  type ReflexEntityLike,
  type ReflexItemStackLike,
  type ReflexLocomotionLike,
  type ReflexObservationMap,
  type ReflexProposalLike,
  type StampedReflexProposal,
  type StartSmoothGazeOptions,
  type UnknownRecord,
  type Vec3Like,
  type VitalExitPlan,
} from './types.js';

type ReflexSession = DriverSession & {
  lastReflexInWater?: boolean;
};

interface GeometryLookupLike {
  entityDistance: (pose: ReturnType<typeof geometryPoseOf>, entity: ReflexEntityLike) => { visible: boolean; distance: number };
}

const STAMP_FIELDS = [
  'hazard', 'critical', 'targetId', 'target', 'stateSig', 'regionKey', 'waterRegionKey',
  'exitKey', 'alternateExits', 'item', 'radius', 'dropPos', 'emptySlots',
  'dropSpawnKey', 'dropApproach', 'dropCapacity', 'escalationReason', 'lifeSaving',
] as const;

function getItems(driver: MineflayerDriverHost, bot: ReflexBotLike, start = 9, end = 46): ReflexItemStackLike[] {
  if (typeof driver.authoritativeItems === 'function') {
    return driver.authoritativeItems(bot, start, end);
  }
  return readAuthoritativeItems(driver.ledger, bot, start, end);
}

function getDropNames(driver: MineflayerDriverHost, name: string, item: unknown): Set<string> {
  return typeof driver.dropNames === 'function'
    ? driver.dropNames(name, item)
    : resolveBlockDropNames(driver.data?.blockLoot, name, item);
}

function effectiveDamageSourceId(s: ReflexSession | null | undefined, now = Date.now()): unknown {
  return s?.lastDamageSourceId != null && s.lastDamageSourceAt != null && Number.isFinite(s.lastDamageSourceAt) && now - s.lastDamageSourceAt <= 1000
    ? s.lastDamageSourceId
    : null;
}

function inferDamageCause(
  driver: MineflayerDriverHost,
  s: ReflexSession | null | undefined,
  bot: ReflexBotLike,
  airSupply: number | null,
  now = Date.now(),
): string | null {
  if (effectiveDamageSourceId(s, now) != null) return null;
  const activeType = s?.lastDamageType && s.lastDamageTypeAt != null && Number.isFinite(s.lastDamageTypeAt) && now - s.lastDamageTypeAt <= 1000
    ? s.lastDamageType
    : null;
  const fx = readEntityStatusEffects(bot?.entity?.effects);
  const normType = normalizeDamageCause(activeType);
  if (normType === 'in_fire' || normType === 'on_fire' || normType === 'fire' || normType === 'hot_floor') return 'fire';
  if (normType === 'wither') return 'wither';
  if (normType === 'poison' || normType === 'magic' || normType === 'indirect_magic') return fx.poison ? 'poison' : null;
  const typedDrown = normType === 'drowning';
  if (normType != null && !typedDrown) return isNonCombatDamageCause(normType) ? normType : null;
  if (bot?.entity?.position && (typedDrown || airSupply != null && airSupply <= 30)) {
    const motion = createLocomotion(driver, bot);
    if (isEyeSubmerged(motion.t, motion.eye())) return 'drowning';
  }
  if (activeType == null) {
    if (bot?.entity?.isOnFire && !fx.fire_resistance) return 'fire';
    if (fx.wither) return 'wither';
    if (fx.poison) return 'poison';
  }
  return null;
}

export function recordReflexDamageSample(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  bot: ReflexBotLike,
  airSupply: number | null,
  now = Date.now(),
): number {
  if (typeof bot?.health === 'number' && Number.isFinite(bot.health) && s.damageTracker.lastHp != null && bot.health > s.damageTracker.lastHp) {
    s.lastDamageSourceId = null;
    s.lastDamageSourceAt = null;
    s.lastDamageType = null;
    s.lastDamageTypeAt = null;
  }
  const absorption = bot?.entity?.absorption ?? bot?.absorption ?? s.absorption ?? 0;
  const activeSourceId = effectiveDamageSourceId(s, now);
  const inferredCause = inferDamageCause(driver, s, bot, airSupply, now);
  const loss = s.damageTracker.recordSample(bot?.health, absorption, now, activeSourceId, inferredCause);
  if (loss > 0) {
    if (!Array.isArray(s.recentDamageEvents)) s.recentDamageEvents = [];
    const lastRec = s.recentDamageEvents[s.recentDamageEvents.length - 1];
    const healthAfter = typeof bot?.health === 'number' && Number.isFinite(bot.health) ? bot.health : null;
    if (lastRec && now - lastRec.at <= 1000 && lastRec.hpDelta == null) {
      lastRec.hpDelta = loss;
      lastRec.healthAfter = healthAfter;
      if (!lastRec.damageType && inferredCause) lastRec.damageType = inferredCause;
    } else {
      const srcIdNum = typeof activeSourceId === 'number' ? activeSourceId : null;
      s.recentDamageEvents.push({
        at: now,
        epoch: typeof driver.epoch === 'number' ? driver.epoch : 0,
        damageType: inferredCause ?? s.lastDamageType ?? null,
        sourceId: srcIdNum,
        sourceName: null,
        sourceKind: null,
        hpDelta: loss,
        healthAfter,
      });
      if (s.recentDamageEvents.length > 16) s.recentDamageEvents.shift();
    }
    s.lastDamageSourceId = null;
    s.lastDamageSourceAt = null;
    s.lastDamageType = null;
    s.lastDamageTypeAt = null;
  }
  return absorption;
}

export function planDrowningEscape(driver: MineflayerDriverHost, motion: ReflexLocomotionLike): BreathEscapePlan {
  const { bot } = motion, items = getItems(driver, bot), toolItems = items.filter(isItemLike);
  const airSupply = motion.airSupply(), oxygenLevel = motion.oxygenLevel();
  const terrain = typeof motion.t.cached === 'function' ? motion.t.cached() : motion.t;
  return planBreathEscape(terrain, {
    ...driver.workPose(), bot, onGround: bot.entity?.onGround !== false, airSupply, oxygenLevel,
  }, {
    toolContext: {
      ...(isBreathToolBot(bot) && { bot }),
      items: toolItems, airSupply, oxygenLevel,
      held: toolItems.find(i => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? null,
      helmetEffects: enchantsOf(getItems(driver, bot, 5, 6)[0]),
      effects: bot.entity?.effects ?? {},
    },
    stopLatch: driver.stopLatch,
    blockPolicy: driver.navigationPort?.blockPolicy ?? driver.blockPolicy,
    isProtectedCell: (p: Vec3Like, dim?: string) => driver.isProtectedCell(p, dim),
    canAuthorizeDigCell: (p: Vec3Like) => canAuthorizeWriteCell(driver, 'dig', p, bot),
    canAuthorizePlaceCell: (p: Vec3Like) => canAuthorizeWriteCell(driver, 'place', p, bot),
    worldProfile: driver.navigationPort?.profile ?? driver.profile.name,
    dimension: bot.game?.dimension ?? driver.session?.dimension ?? 'overworld',
    mcData: bot.registry ?? driver.data,
    dropNames: (n: string, it: unknown) => getDropNames(driver, n, it),
  });
}

function canAuthorizeWriteCell(
  driver: MineflayerDriverHost,
  action: 'dig' | 'place',
  pos: Vec3Like,
  bot: ReflexBotLike = driver.bot,
): boolean {
  const c: Vec3Like = cell(pos);
  const dim = bot?.game?.dimension ?? driver.session?.dimension ?? 'overworld';
  if (driver.isProtectedCell(c, dim)) return false;
  const policies = [driver.blockPolicy, driver.navigationPort?.blockPolicy].filter(
    (p): p is NonNullable<typeof p> => Boolean(p),
  );
  for (const policy of policies) {
    const worldProfile = policy === driver.navigationPort?.blockPolicy
      ? (driver.navigationPort?.profile ?? driver.profile.name)
      : driver.profile.name;
    if (typeof policy.checkWrite === 'function') {
      const v = policy.checkWrite({ action, worldProfile, dimension: dim, pos: c, isTargetEmpty: action === 'place' });
      if (!v?.allowed) return false;
    }
  }
  return true;
}

function canAuthorizeDigCell(driver: MineflayerDriverHost, pos: Vec3Like, bot: ReflexBotLike = driver.bot): boolean {
  return canAuthorizeWriteCell(driver, 'dig', pos, bot);
}

export function computeVitalExits(
  driver: MineflayerDriverHost,
  motion: ReflexLocomotionLike,
  hazard: string | null,
  breath?: BreathEscapePlan,
): VitalExitPlan[] {
  const t = typeof motion.t.cached === 'function' ? motion.t.cached() : motion.t;
  const origin: Vec3Like = cell(motion.feet), bot = motion.bot;
  let plans: VitalExitPlan[] = [];
  if (hazard === 'drowning') {
    const resolvedBreath = breath ?? planDrowningEscape(driver, motion);
    plans = resolvedBreath.candidates.length ? resolvedBreath.candidates : (resolvedBreath.ascentOnly ? [resolvedBreath.ascentOnly] : []);
  } else if (hazard) {
    const excluded = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const exit = motion.findHazardExit(hazard, excluded);
      if (!exit || excluded.has(key(exit.pos))) break;
      excluded.add(key(exit.pos));
      plans.push({ pos: { ...exit.pos, y: exit.y }, motion: exit.motion, route: [{ ...exit.pos, y: exit.y, motion: exit.motion }] });
    }
    if (hazard === 'suffocation' && !plans.length && !driver.stopLatch.halted) {
      const eyeCell: Vec3Like = cell(motion.eye());
      const eyeBlock = t.at(eyeCell);
      if (eyeBlock.loaded && eyeBlock.isFullBlock && eyeBlock.diggable !== false && canAuthorizeDigCell(driver, eyeCell, bot)) {
        plans.push({
          pos: eyeCell,
          targetPos: eyeCell,
          requiresDig: true,
          category: 'suffocation_breach',
          kind: 'suffocation',
          route: [],
        });
      }
    }
  }
  const dimension = bot.game?.dimension ?? driver.session?.dimension ?? 'overworld';
  const regionKey = dimension + '|' + regionOf(origin);
  const neighborOffsets: ReadonlyArray<readonly [number, number, number]> = [
    [0, -1, 0], [0, 0, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
  ];
  return plans.map(plan => {
    // Section revision is useful context, but only the voxels of this
    // outlet (including neighbouring fluid levels) reset its failure backoff.
    const readings = new Set<string>(), signature: string[] = [];
    for (const p of [origin, ...(plan.route ?? []), plan.pos]) {
      for (const [dx, dy, dz] of neighborOffsets) {
        const q: Vec3Like = offset(cell(p), dx, dy, dz), k = key(q);
        if (readings.has(k)) continue;
        readings.add(k);
        const b = t.at(q);
        signature.push(k + ':' + (b.stateId ?? b.name ?? '?'));
      }
    }
    return {
      ...plan,
      ...(hazard != null && { hazard }),
      regionKey,
      ...(hazard === 'drowning' && { waterRegionKey: regionKey }),
      exitKey: key(cell(plan.pos)),
      stateSig: signature.join('|'),
    };
  });
}

export function proposeVitalEscape(
  driver: MineflayerDriverHost,
  candidates: ReflexObservationMap,
  motion: ReflexLocomotionLike,
  hazard: string,
  breath?: BreathEscapePlan,
): void {
  const [first, ...alternates] = computeVitalExits(driver, motion, hazard, breath);
  const air = motion.airSupply();
  const critical = hazard === 'drowning' && air != null && Number.isFinite(air) && air <= 45;
  if (first?.requiresDoorPlace && first.supportPos && !driver.stopLatch.halted) {
    candidates.set(T.VITAL_ESCAPE, {
      id: 'mc.use',
      args: {
        via: 'block',
        aim: { pos: xyz(first.supportPos), normal: { x: 0, y: 1, z: 0 } },
        prep: [{ op: 'equip', item: first.doorItem }],
        want: { block: first.doorItem },
        timeoutMs: 2500,
      },
      hazard: 'drowning',
      critical,
      category: first.category,
      kind: first.kind,
      safeOnly: false,
      exitKey: first.exitKey,
      regionKey: first.regionKey,
      waterRegionKey: first.waterRegionKey,
      stateSig: first.stateSig,
    });
    return;
  }
  if (first?.requiresDig) {
    const cPos: Vec3Like = xyz(first.targetPos ?? first.pos);
    const digTimeout = Math.min(8000, Math.max(2500, Math.ceil(first.quote?.expectedMs ?? 2000) + 1500));
    candidates.set(T.VITAL_ESCAPE, {
      id: 'mc.dig',
      args: { pos: cPos, autoApproach: (first.route?.length ?? 0) > 0, collect: false, timeoutMs: digTimeout },
      hazard,
      critical: critical || hazard === 'suffocation',
      category: first.category,
      kind: first.kind,
      postBreakVerification: first.postBreakVerification,
      safeOnly: false,
      exitKey: first.exitKey,
      regionKey: first.regionKey,
      waterRegionKey: first.waterRegionKey,
      stateSig: first.stateSig,
    });
    return;
  }
  if (first) {
    const { pos, exitKey, stateSig, regionKey, waterRegionKey, category } = first;
    const dynamicTimeoutMs = hazard === 'drowning' ? computeVitalExitTimeoutMs(first.ms) : 4000;
    const altExits: AlternateVitalExit[] = alternates.map(x => ({
      pos: x.pos, exitKey: x.exitKey,
      stateSig: x.stateSig, regionKey: x.regionKey, waterRegionKey: x.waterRegionKey,
    }));
    candidates.set(T.VITAL_ESCAPE, {
      id: 'mc.move',
      args: { to: pos, range: 0.5, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: dynamicTimeoutMs },
      hazard,
      critical,
      ...(category && { category }),
      safeOnly: true,
      exitKey, stateSig, regionKey, waterRegionKey,
      alternateExits: altExits,
    });
    return;
  }
  if (hazard === 'drowning' || hazard === 'suffocation' || hazard === 'lava') {
    const s = driver.session, ox = motion.oxygenLevel();
    const now = Date.now();
    if (s && now - (s.lastVitalTrappedAt ?? -Infinity) >= VITAL_TRAPPED_THROTTLE_MS) {
      s.lastVitalTrappedAt = now;
      driver.emit('vital_trapped', { epoch: driver.epoch, hazard, oxygen: ox, pos: xyz(motion.feet) });
    }
  }
}

export function stampReflexProposal(
  s: ReflexSession,
  proposal: ReflexProposalLike,
  obs: { pos?: Vec3Like; dimension?: string; profile?: string; sectionRev?: number; localSectionRev?: number },
): StampedReflexProposal {
  const { id, args, tier, epoch, stopGeneration, sampleAt, safeOnly, ruleId } = proposal;
  const stamped: StampedReflexProposal = {
    id, args, tier, epoch, stopGeneration, sampleAt, safeOnly, ruleId,
    pos: obs.pos, dimension: obs.dimension, profile: obs.profile, sectionRev: obs.sectionRev,
    ...(obs.localSectionRev !== undefined && { localSectionRev: obs.localSectionRev }),
    ...(proposal.silent && { silent: true }),
    ...(proposal.urgent !== undefined && { urgent: Boolean(proposal.urgent) }),
    ...(proposal.bypassWorkLeash !== undefined && { bypassWorkLeash: Boolean(proposal.bypassWorkLeash) }),
  };
  if (proposal.preferCover) stamped.preferCover = true;
  const stampedRec = stamped as Record<string, unknown>;
  for (const field of STAMP_FIELDS) {
    if (proposal[field] != null) stampedRec[field] = proposal[field];
  }
  if (Array.isArray(proposal.rangedOrigins) && proposal.rangedOrigins.length) {
    const origins: Vec3Like[] = [];
    for (const p of proposal.rangedOrigins) {
      if (isVec3Like(p)) origins.push({ x: p.x, y: p.y, z: p.z });
    }
    stamped.rangedOrigins = origins;
  }
  const resolvedReason = proposal.escalationReason ?? proposal.reason;
  if (resolvedReason != null) stamped.reason = resolvedReason;
  s.reflexProposals.push(stamped);
  if (s.reflexProposals.length > 8) s.reflexProposals.shift();
  return stamped;
}

export function lookupReflexContext(
  driver: MineflayerDriverHost,
  id: unknown,
  args: UnknownRecord | null | undefined,
  ctx: ReflexContextInput = {},
): StampedReflexProposal | undefined {
  const entries: StampedReflexProposal[] = driver.session?.reflexProposals ?? [];
  const gen = ctx.stopGeneration ?? driver.stopGeneration;
  const recent = (entry: StampedReflexProposal): boolean =>
    entry.id === id && entry.epoch === (ctx.epoch ?? driver.epoch) && entry.stopGeneration === gen;
  const wantedExitKey = ctx.reflexExitKey ?? ctx.reflexIntent?.exitKey;
  if (wantedExitKey != null) {
    const byExitKey = entries.findLast(entry => recent(entry) && (!ctx.reflexHazard || entry.hazard === ctx.reflexHazard) && entry.exitKey === wantedExitKey);
    if (byExitKey) return byExitKey;
    for (const entry of entries.slice().reverse()) {
      if (!recent(entry) || (ctx.reflexHazard && entry.hazard !== ctx.reflexHazard)) continue;
      const alt = entry.alternateExits?.find(e => e.exitKey === wantedExitKey);
      if (alt) return { ...entry, ...alt, stateSig: typeof alt.stateSig === 'number' ? String(alt.stateSig) : (alt.stateSig ?? entry.stateSig), pos: entry.pos };
    }
    return {
      ...(ctx.reflexIntent && typeof ctx.reflexIntent === 'object' ? ctx.reflexIntent : null),
      ...(ctx.reflexHazard && { hazard: ctx.reflexHazard, tier: T.VITAL_ESCAPE }),
      exitKey: wantedExitKey,
    };
  }
  const argTo = point(args?.to) ?? (args && !('awayFrom' in args) ? point(args) : null);
  const argAway = point(args?.awayFrom);
  const common = entries.findLast(entry => {
    if (!recent(entry)) return false;
    if (entry.args === args) return true;
    if (argTo || entry.args?.to) return samePoint(point(entry.args?.to), argTo);
    if (argAway || entry.args?.awayFrom) return samePoint(point(entry.args?.awayFrom), argAway);
    if (args?.entityId != null && entry.args?.entityId != null) return entry.args.entityId === args.entityId;
    return isDeepStrictEqual(entry.args, args);
  });
  if (common) return common;
  const pt = argTo;
  if (ctx.reflexHazard && pt) for (const entry of entries.slice().reverse()) {
    if (!recent(entry) || entry.hazard !== ctx.reflexHazard) continue;
    const alt = entry.alternateExits?.find(e => e.exitKey === key(cell(pt)));
    if (alt) return { ...entry, ...alt, stateSig: typeof alt.stateSig === 'number' ? String(alt.stateSig) : (alt.stateSig ?? entry.stateSig), pos: entry.pos };
  }
  if (ctx.reflexHazard) {
    return {
      ...(ctx.reflexIntent && typeof ctx.reflexIntent === 'object' ? ctx.reflexIntent : null),
      hazard: ctx.reflexHazard,
      tier: T.VITAL_ESCAPE,
    };
  }
  return ctx.reflexIntent && typeof ctx.reflexIntent === 'object' ? ctx.reflexIntent : undefined;
}

export function canRunCosmeticGaze(
  driver: MineflayerDriverHost,
  s: ReflexSession | null | undefined,
  bot: ReflexBotLike | null | undefined,
  { allowExpressLease = false }: { allowExpressLease?: boolean } = {},
): boolean {
  const lease = driver._hostArbiter?.lease;
  const pausedLease = driver._hostArbiter?.pausedLease;
  const leaseBlocks = Boolean(lease && !(allowExpressLease && lease.action === 'express')) || Boolean(pausedLease);
  return Boolean(
    s && !s.ended && !driver.stopLatch?.halted && bot?.entity?.position &&
    !bot.currentWindow && !s.combat && !s.activeWrite && !driver.pending.size &&
    !driver._activeControlKeys.size && !driver._activeHold && !bot.targetDigBlock &&
    !driver.prepared && !s.shieldRaised && !bot.entity.isInWater &&
    !leaseBlocks && !driver._isForegroundActive?.(),
  );
}

function stepCosmeticLook(bot: ReflexBotLike, yaw: number, pitch: number): boolean {
  if (!bot?.entity) return false;
  bot.entity.yaw = yaw;
  bot.entity.pitch = pitch;
  if (bot.physicsEnabled !== false && bot.physics && typeof bot.look === 'function') {
    return true;
  }
  if (canWriteClientPacket(bot)) {
    writeClientPacket(bot, 'look', { yaw: (Math.PI - yaw) * 180 / Math.PI, pitch: -pitch * 180 / Math.PI, onGround: !!bot.entity.onGround });
    return true;
  }
  if (typeof bot.look === 'function') {
    Promise.resolve(bot.look(yaw, pitch, true)).catch(() => { /* cosmetic look failure is non-fatal */ });
    return true;
  }
  return false;
}

function wouldLookAtEnderman(driver: MineflayerDriverHost, bot: ReflexBotLike, yaw: number, pitch: number): boolean {
  if (!bot?.entity?.position || !bot.entities) return false;
  const headItem = driver.ledger?.item?.(5)?.name ?? bot.inventory?.slots?.[5]?.name;
  if (headItem === 'carved_pumpkin') return false;
  const eyeY = bot.entity.position.y + (bot.entity.eyeHeight ?? 1.62);
  const lx = -Math.sin(yaw) * Math.cos(pitch);
  const ly = Math.sin(pitch);
  const lz = -Math.cos(yaw) * Math.cos(pitch);
  for (const k in bot.entities) {
    const e = bot.entities[k];
    if (!e || e.name !== 'enderman' || !e.position || e.isValid === false) continue;
    const dx = e.position.x - bot.entity.position.x;
    const dy = (e.position.y + (e.eyeHeight ?? 2.55)) - eyeY;
    const dz = e.position.z - bot.entity.position.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.2 || dist > 64) continue;
    if ((dx * lx + dy * ly + dz * lz) / dist > 0.985) return true;
  }
  return false;
}

export function startSmoothGaze(
  driver: MineflayerDriverHost,
  s: ReflexSession | null | undefined,
  bot: ReflexBotLike,
  { targetId = null, yaw = null, pitch = null, stepImmediately = false, allowExpressLease = false }: StartSmoothGazeOptions = {},
  now = Date.now(),
): boolean {
  if (!s || !canRunCosmeticGaze(driver, s, bot, { allowExpressLease })) return false;
  let tyaw = yaw, tpitch = pitch;
  if (targetId != null) {
    const ent = bot.entities?.[targetId];
    if (!ent?.position || !bot.entity) return false;
    const pt = vec(ent.position).offset(0, ent.eyeHeight ?? (ent.height ?? 1) * 0.85, 0);
    [tyaw, tpitch] = lookAngles(bot.entity, pt);
  }
  if (typeof tyaw !== 'number' || !Number.isFinite(tyaw) || typeof tpitch !== 'number' || !Number.isFinite(tpitch)) return false;
  if (wouldLookAtEnderman(driver, bot, tyaw, tpitch)) return false;
  s.gaze = { targetId, yaw: tyaw, pitch: tpitch, expiresAt: now + COSMETIC_GAZE_TTL_MS, allowExpressLease };
  if (stepImmediately) tickSmoothGaze(driver, s, bot, now);
  return true;
}

export function tickSmoothGaze(
  driver: MineflayerDriverHost,
  s: ReflexSession | null | undefined,
  bot: ReflexBotLike,
  now = Date.now(),
): void {
  const gaze = s?.gaze;
  if (!s || !gaze) return;
  if (!s.gate?.done || (bot.health ?? 0) <= 0 || !canRunCosmeticGaze(driver, s, bot, { allowExpressLease: Boolean(gaze.allowExpressLease) }) || (typeof gaze.expiresAt === 'number' && now >= gaze.expiresAt)) {
    s.gaze = null;
    return;
  }
  const botEntity = bot.entity;
  if (!botEntity?.position || typeof gaze.yaw !== 'number' || typeof gaze.pitch !== 'number') {
    s.gaze = null;
    return;
  }
  let tyaw: number = gaze.yaw, tpitch: number = gaze.pitch;
  if (gaze.targetId != null) {
    const ent = bot.entities?.[gaze.targetId];
    if (!ent?.position || ent.isValid === false || distance(ent.position, botEntity.position) > 16) {
      s.gaze = null;
      return;
    }
    const pt = vec(ent.position).offset(0, ent.eyeHeight ?? (ent.height ?? 1) * 0.85, 0);
    [tyaw, tpitch] = lookAngles(botEntity, pt);
    gaze.yaw = tyaw; gaze.pitch = tpitch;
  }
  if (wouldLookAtEnderman(driver, bot, tyaw, tpitch)) {
    s.gaze = null;
    return;
  }
  const curYaw = botEntity.yaw ?? 0, curPitch = botEntity.pitch ?? 0;
  const dYaw = Math.atan2(Math.sin(tyaw - curYaw), Math.cos(tyaw - curYaw));
  const dPitch = tpitch - curPitch;
  if (Math.abs(dYaw) <= 0.02 && Math.abs(dPitch) <= 0.02) {
    stepCosmeticLook(bot, tyaw, tpitch);
    s.gaze = null;
    return;
  }
  const stepYaw = Math.max(-COSMETIC_GAZE_MAX_STEP_RAD, Math.min(COSMETIC_GAZE_MAX_STEP_RAD, dYaw));
  const stepPitch = Math.max(-COSMETIC_GAZE_MAX_STEP_RAD, Math.min(COSMETIC_GAZE_MAX_STEP_RAD, dPitch));
  const nextYaw = Math.atan2(Math.sin(curYaw + stepYaw), Math.cos(curYaw + stepYaw));
  const nextPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, curPitch + stepPitch));
  if (wouldLookAtEnderman(driver, bot, nextYaw, nextPitch)) {
    s.gaze = null;
    return;
  }
  stepCosmeticLook(bot, nextYaw, nextPitch);
}

export function* createIdleGazeChoices(
  driver: MineflayerDriverHost,
  s: ReflexSession,
  botEntity: ReflexEntityLike,
  playersWithin12: PlayerDistanceEntry[],
  now: number,
  getGeometry: () => GeometryLookupLike,
): Generator<ReflexProposalLike, void, unknown> {
  // Tier 60 keeps ONLY zero-lease, non-blocking silent gaze (startSmoothGaze); idle_pickup and post_threat_return moves are removed.
  const pose = geometryPoseOf(driver);
  playersWithin12.sort((a, b) => a.d - b.d);
  const sincePlayerLos = now - (s.lastPlayerLosScanAt ?? -Infinity);
  const playerNearMutation = (s.lastNearWorldMutationAt ?? -Infinity) > (s.lastPlayerLosScanAt ?? -Infinity);
  const playerLosDue = sincePlayerLos >= 250 || now < (s.lastPlayerLosScanAt ?? -Infinity) || playerNearMutation;
  let player: ReflexEntityLike | null = null;
  let playerRayRan = false;
  for (const cand of playersWithin12) {
    const candEntity = cand.e;
    const candId = candEntity.id;
    if (candId == null) continue;
    let cached = !playerLosDue ? s.cachedLosById.get(candId) : null;
    if (!cached) {
      const los = getGeometry().entityDistance(pose, candEntity);
      cached = { visible: los.visible, reachDistance: los.distance };
      s.cachedLosById.set(candId, cached);
      playerRayRan = true;
    }
    if (!cached.visible) continue;
    player = candEntity;
    break;
  }
  if (playerLosDue || playerRayRan) s.lastPlayerLosScanAt = now;
  const prev = s.gazeCandidate;
  if (!player || !player.position || !driver.rawBlock(player.position)) {
    s.gazeCandidate = null;
    s.idleAloneSince ??= now;
    if (now - s.idleAloneSince >= 4000 && now - (s.lastGazeAt ?? -Infinity) >= 4500) {
      const dir = ((s.curiositySeq = (s.curiositySeq ?? 0) + 1) % 2 === 0 ? 1 : -1) * 0.45;
      const yaw = (botEntity.yaw ?? 0) + dir;
      const pitch = Math.max(-0.3, Math.min(0.3, (botEntity.pitch ?? 0) * 0.5 + 0.05));
      yield { id: 'mc.look', args: { yaw, pitch, instant: false }, safeOnly: true, silent: true, ruleId: 'idle_curiosity' };
    }
  } else {
    s.idleAloneSince = null;
    if (!prev || prev.player !== player || now - prev.seen > 1500) {
      s.gazeCandidate = { player, pos: xyz(player.position), since: now, seen: now };
    } else {
      prev.seen = now;
      prev.pos = xyz(player.position);
      const name = player.username ?? player.name;
      const eyePt = vec(player.position).offset(0, player.eyeHeight ?? 1.62, 0);
      const [targetYaw] = lookAngles(botEntity, eyePt);
      const yawDiff = Math.abs(Math.atan2(Math.sin(targetYaw - (botEntity.yaw ?? 0)), Math.cos(targetYaw - (botEntity.yaw ?? 0))));
      if (now - prev.since >= 300 && now - (s.lastGazeAt ?? -Infinity) >= 2000 && typeof name === 'string' &&
          name.trim().length > 0 && name.length <= 32 && yawDiff > (Math.PI / 15)) {
        yield { id: 'mc.look', args: { entityId: player.id, instant: false }, targetId: player.id, safeOnly: true, silent: true };
      }
    }
  }
}
