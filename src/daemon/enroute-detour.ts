import { randomUUID } from 'node:crypto';
import { isValidPoint } from '../contracts/index.js';
import type { ActionArbiter, BodyLease } from './action-arbiter.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import {
  checkCleanTaskSwitchState,
  evaluateInterleaveCandidate,
  floorPoint3,
  type InterleaveCandidateInput,
  type InterleaveTimeEstimate,
  type UnknownMaterialDemand,
} from './interleave-eligibility.js';
import type { SmeltWatchManager } from './smelt-watch.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type EntitySnapshotLike,
  type JobRecord,
  type PlanRecord,
  type Point3,
  type ProfileMetaLike,
  type StopLatchLike,
  type UnknownRecord,
} from './types.js';

export const DEFAULT_DETOUR_BUDGET_MS = 30_000;
export const DEFAULT_MAX_DETOURS_PER_JOURNEY = 1;
export const DEFAULT_ENGAGE_RADIUS = 24;
export const BACKTRACK_THRESHOLD_BLOCKS = 6;
const SAME_DESTINATION_TOLERANCE = 2.0;
const DEFAULT_WALK_SPEED_BPS = 4.0;
const URGENT_TEXT_RE = /\b(urgent|emergency|retreat|escape|flee|danger|rescue|sos)\b|紧急|急事|撤退|逃命|救命/i;

const CROP_MATURE_AGE: Readonly<Record<string, number>> = Object.freeze({
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  nether_wart: 3,
  sweet_berry_bush: 3,
  cocoa: 2,
});

const CROP_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  wheat_seeds: 'wheat',
  carrot: 'carrots',
  potato: 'potatoes',
  beetroot: 'beetroots',
  beetroot_seeds: 'beetroots',
  cocoa_beans: 'cocoa',
  sweet_berries: 'sweet_berry_bush',
});

export interface ActiveDetourRecord {
  candidateId: string;
  source: 'plan_step' | 'queued_job';
  startedAt: number;
  targetPos: Point3;
  rejoinPos: Point3;
  estimatedExtraMs: number;
}

export interface EnrouteDetourDecision {
  outcome: 'selected' | 'skipped' | 'completed' | 'aborted';
  candidateId?: string | null;
  reason: string;
  extraTimeMs?: number;
  remainingBudgetMs?: number;
  at: number;
}

export interface EnrouteJourneyRecord {
  journeyId: string;
  destinationKey: string;
  originPos: Point3;
  destinationPos: Point3;
  dimension: string;
  epoch: number;
  stopGeneration: number;
  planId: string | null;
  travelStepId: string | null;
  travelJobId: string | null;
  urgent: boolean;
  detourBudgetMs: number;
  detourUsedMs: number;
  detoursTaken: number;
  maxDetoursPerJourney: number;
  replans: number;
  askedOpportunities: Set<string>;
  attemptedCandidates: Set<string>;
  activeDetour: ActiveDetourRecord | null;
  lastDecision: EnrouteDetourDecision | null;
  completed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BeginJourneyInput {
  originPos: Point3;
  destinationPos: Point3;
  dimension: string;
  epoch: number;
  stopGeneration: number;
  planId?: string | null;
  travelStepId?: string | null;
  travelJobId?: string | null;
  urgent?: boolean;
  detourBudgetMs?: number;
  maxDetoursPerJourney?: number;
  now?: number;
}

export type OpportunityTimingKind = 'in_window' | 'ahead' | 'missed_backtrack' | 'too_far';

export interface RouteProjection {
  rejoinPos: Point3;
  rawT: number;
  clampedT: number;
  perpDist: number;
  distFromBot: number;
  behindBlocks: number;
  baselineRouteMs: number;
}

export interface EnrouteDetourScreenContext {
  journey: EnrouteJourneyRecord;
  tracker: EnrouteJourneyTracker;
  body: DaemonBodyPortLike;
  arbiter?: ActionArbiter | null;
  lease?: BodyLease | null;
  plan?: PlanRecord | null;
  job?: JobRecord | null;
  stopLatch?: StopLatchLike | null;
  hasPendingOwnerDirective?: boolean;
  isReflexTransition?: boolean;
  currentEpoch: number;
  worldKey: string;
  worldProfile?: string | null;
  dimension: string | null;
  now: number;
  smeltWatch?: SmeltWatchManager | null;
  reservedItems?: Readonly<Record<string, number>>;
  reservedTools?: readonly string[];
  requiredFreeSlots?: number;
  unknownMaterialDemands?: readonly UnknownMaterialDemand[];
  completedStepIds?: ReadonlySet<string>;
  planStrictOrder?: boolean;
  settledIds?: ReadonlySet<string>;
  engageRadius?: number;
  walkSpeedBlocksPerSec?: number;
}

export type EnrouteDetourVerdict =
  | {
      eligible: true;
      id: string;
      journeyId: string;
      targetPos: Point3;
      rejoinPos: Point3;
      estimate: InterleaveTimeEstimate;
      extraTimeMs: number;
      remainingBudgetMs: number;
      requiredFreeSlots: number;
      reservedItems: Record<string, number>;
      reservedTools: string[];
      matureCropCount?: number;
      dispatchInvocation: UnknownRecord;
    }
  | {
      eligible: false;
      id: string;
      journeyId: string;
      reason: string;
      detail?: UnknownRecord;
    };

function stripNs(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

function dist3(a: Point3, b: Point3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function makeDestinationKey(dimension: string, pos: Point3): string {
  return `${stripNs(dimension) || 'overworld'}:${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function projectOntoRoute(
  botPos: Point3,
  destinationPos: Point3,
  targetPos: Point3,
  walkSpeedBlocksPerSec = DEFAULT_WALK_SPEED_BPS,
): RouteProjection {
  const vx = destinationPos.x - botPos.x;
  const vy = destinationPos.y - botPos.y;
  const vz = destinationPos.z - botPos.z;
  const lenSq = vx * vx + vy * vy + vz * vz;
  const len = Math.sqrt(lenSq);
  const wx = targetPos.x - botPos.x;
  const wy = targetPos.y - botPos.y;
  const wz = targetPos.z - botPos.z;
  const rawT = lenSq > 1e-6 ? (wx * vx + wy * vy + wz * vz) / lenSq : 0;
  const clampedT = Math.max(0, Math.min(1, rawT));
  const rejoinPos: Point3 = {
    x: Math.round(botPos.x + clampedT * vx),
    y: Math.round(botPos.y + clampedT * vy),
    z: Math.round(botPos.z + clampedT * vz),
  };
  const perpDist = dist3(targetPos, rejoinPos);
  const distFromBot = dist3(botPos, targetPos);
  const behindBlocks = rawT < 0 ? Math.abs(rawT) * len : 0;
  const baselineRouteMs = Math.floor((dist3(botPos, rejoinPos) / walkSpeedBlocksPerSec) * 1000);
  return { rejoinPos, rawT, clampedT, perpDist, distFromBot, behindBlocks, baselineRouteMs };
}

export class EnrouteJourneyTracker {
  private readonly journeys = new Map<string, EnrouteJourneyRecord>();
  private activeJourneyId: string | null = null;

  beginOrContinueJourney(input: BeginJourneyInput): EnrouteJourneyRecord {
    const now = input.now ?? Date.now();
    const dim = stripNs(input.dimension) || 'overworld';
    const dest = floorPoint3(input.destinationPos) ?? {
      x: Math.floor(input.destinationPos.x),
      y: Math.floor(input.destinationPos.y),
      z: Math.floor(input.destinationPos.z),
    };
    const origin = floorPoint3(input.originPos) ?? {
      x: Math.floor(input.originPos.x),
      y: Math.floor(input.originPos.y),
      z: Math.floor(input.originPos.z),
    };
    const destKey = makeDestinationKey(dim, dest);

    for (const existing of this.journeys.values()) {
      if (existing.completed) continue;
      if (existing.epoch !== input.epoch || existing.stopGeneration !== input.stopGeneration) continue;
      if (existing.dimension !== dim) continue;
      if (existing.destinationKey === destKey || dist3(existing.destinationPos, dest) <= SAME_DESTINATION_TOLERANCE) {
        existing.replans += 1;
        existing.updatedAt = now;
        if (input.urgent) existing.urgent = true;
        if (input.planId !== undefined) existing.planId = input.planId;
        if (input.travelStepId !== undefined) existing.travelStepId = input.travelStepId;
        if (input.travelJobId !== undefined) existing.travelJobId = input.travelJobId;
        this.activeJourneyId = existing.journeyId;
        return existing;
      }
    }

    const journeyId = `jrn_${randomUUID().slice(0, 12)}`;
    const record: EnrouteJourneyRecord = {
      journeyId,
      destinationKey: destKey,
      originPos: origin,
      destinationPos: dest,
      dimension: dim,
      epoch: input.epoch,
      stopGeneration: input.stopGeneration,
      planId: input.planId ?? null,
      travelStepId: input.travelStepId ?? null,
      travelJobId: input.travelJobId ?? null,
      urgent: Boolean(input.urgent),
      detourBudgetMs: input.detourBudgetMs ?? DEFAULT_DETOUR_BUDGET_MS,
      detourUsedMs: 0,
      detoursTaken: 0,
      maxDetoursPerJourney: input.maxDetoursPerJourney ?? DEFAULT_MAX_DETOURS_PER_JOURNEY,
      replans: 0,
      askedOpportunities: new Set<string>(),
      attemptedCandidates: new Set<string>(),
      activeDetour: null,
      lastDecision: null,
      completed: false,
      createdAt: now,
      updatedAt: now,
    };
    this.journeys.set(journeyId, record);
    this.activeJourneyId = journeyId;
    if (this.journeys.size > 32) {
      for (const [id, j] of this.journeys) {
        if (id !== journeyId && j.completed) {
          this.journeys.delete(id);
          if (this.journeys.size <= 32) break;
        }
      }
    }
    return record;
  }

  getJourney(journeyId: string): EnrouteJourneyRecord | null {
    return this.journeys.get(journeyId) ?? null;
  }

  getActiveJourney(): EnrouteJourneyRecord | null {
    if (!this.activeJourneyId) return null;
    const j = this.journeys.get(this.activeJourneyId) ?? null;
    return j && !j.completed ? j : null;
  }

  recordReplan(journeyId: string, _reason = 'replan', now = Date.now()): EnrouteJourneyRecord | null {
    const j = this.journeys.get(journeyId);
    if (!j || j.completed) return null;
    j.replans += 1;
    j.updatedAt = now;
    return j;
  }

  markOpportunityAsked(journeyId: string, opportunityKey: string): boolean {
    const j = this.journeys.get(journeyId);
    if (!j || !opportunityKey) return false;
    if (j.askedOpportunities.has(opportunityKey)) return false;
    j.askedOpportunities.add(opportunityKey);
    return true;
  }

  hasAskedOpportunity(journeyId: string, opportunityKey: string): boolean {
    return Boolean(this.journeys.get(journeyId)?.askedOpportunities.has(opportunityKey));
  }

  getRemainingDetourBudgetMs(journey: EnrouteJourneyRecord): number {
    return Math.max(0, journey.detourBudgetMs - journey.detourUsedMs);
  }

  canTakeAnotherDetour(journey: EnrouteJourneyRecord): boolean {
    return (
      !journey.completed &&
      !journey.urgent &&
      journey.detoursTaken < journey.maxDetoursPerJourney &&
      this.getRemainingDetourBudgetMs(journey) > 0
    );
  }

  markDetourStarted(journeyId: string, active: ActiveDetourRecord): void {
    const j = this.journeys.get(journeyId);
    if (!j) return;
    j.activeDetour = active;
    j.attemptedCandidates.add(active.candidateId);
    j.lastDecision = {
      outcome: 'selected',
      candidateId: active.candidateId,
      reason: 'eligible',
      extraTimeMs: active.estimatedExtraMs,
      remainingBudgetMs: this.getRemainingDetourBudgetMs(j),
      at: active.startedAt,
    };
    j.updatedAt = active.startedAt;
  }

  recordDetourResult(
    journeyId: string,
    opts: {
      consumedMs: number;
      tookDetour: boolean;
      candidateId?: string | null;
      outcome?: 'completed' | 'aborted';
      reason?: string;
      markUrgent?: boolean;
      now?: number;
    },
  ): EnrouteJourneyRecord | null {
    const j = this.journeys.get(journeyId);
    if (!j) return null;
    const now = opts.now ?? Date.now();
    const spent = Number.isFinite(opts.consumedMs) && opts.consumedMs > 0 ? Math.ceil(opts.consumedMs) : 0;
    j.detourUsedMs = Math.min(j.detourBudgetMs, j.detourUsedMs + spent);
    if (opts.tookDetour) j.detoursTaken += 1;
    if (opts.candidateId) j.attemptedCandidates.add(opts.candidateId);
    if (opts.markUrgent) j.urgent = true;
    j.activeDetour = null;
    j.lastDecision = {
      outcome: opts.outcome ?? 'completed',
      candidateId: opts.candidateId ?? null,
      reason: opts.reason ?? 'completed',
      remainingBudgetMs: this.getRemainingDetourBudgetMs(j),
      at: now,
    };
    j.updatedAt = now;
    return j;
  }

  completeJourney(journeyId: string, now = Date.now()): void {
    const j = this.journeys.get(journeyId);
    if (!j) return;
    j.completed = true;
    j.activeDetour = null;
    j.updatedAt = now;
    if (this.activeJourneyId === journeyId) this.activeJourneyId = null;
  }

  onStop(_reason: string, _stopGeneration: number): void {
    for (const j of this.journeys.values()) {
      j.completed = true;
      j.activeDetour = null;
    }
    this.activeJourneyId = null;
  }

  onDisconnect(_nextEpoch: number): void {
    this.journeys.clear();
    this.activeJourneyId = null;
  }

  onPlanRevised(planId: string): void {
    for (const j of this.journeys.values()) {
      if (j.planId === planId) {
        j.activeDetour = null;
      }
    }
  }

  onPlanCancelled(planId: string): void {
    for (const j of this.journeys.values()) {
      if (j.planId === planId) {
        j.completed = true;
        j.activeDetour = null;
        if (this.activeJourneyId === j.journeyId) this.activeJourneyId = null;
      }
    }
  }

  onJobCancelled(jobId: string): void {
    for (const j of this.journeys.values()) {
      if (j.travelJobId === jobId) {
        j.completed = true;
        j.activeDetour = null;
        if (this.activeJourneyId === j.journeyId) this.activeJourneyId = null;
      }
    }
  }

  classifyOpportunityTiming(
    journey: EnrouteJourneyRecord,
    botPos: Point3,
    targetPos: Point3,
    workMs = 4_000,
    engageRadius = DEFAULT_ENGAGE_RADIUS,
    walkSpeedBlocksPerSec = DEFAULT_WALK_SPEED_BPS,
  ): OpportunityTimingKind {
    const proj = projectOntoRoute(botPos, journey.destinationPos, targetPos, walkSpeedBlocksPerSec);
    if (proj.behindBlocks > BACKTRACK_THRESHOLD_BLOCKS) return 'missed_backtrack';
    const remaining = this.getRemainingDetourBudgetMs(journey);
    const extraTravelMs = Math.ceil(((proj.distFromBot + proj.perpDist) / walkSpeedBlocksPerSec) * 1000) - proj.baselineRouteMs;
    const estExtra = Math.max(0, extraTravelMs) + workMs + 2_500;
    if (proj.distFromBot <= engageRadius) {
      return estExtra <= remaining ? 'in_window' : 'too_far';
    }
    if (proj.rawT > 0 && proj.rawT <= 1.05 && proj.perpDist <= engageRadius) {
      const lateralExtraMs = Math.ceil(((2 * proj.perpDist) / walkSpeedBlocksPerSec) * 1000) + workMs + 2_500;
      return lateralExtraMs <= remaining ? 'ahead' : 'too_far';
    }
    return 'too_far';
  }
}

export function extractTravelJourneyIntent(
  invocation: UnknownRecord | null | undefined,
  body: DaemonBodyPortLike,
  profileMeta?: ProfileMetaLike | null,
  job?: JobRecord | null,
): { destinationPos: Point3; urgent: boolean; urgentReason?: string } | null {
  if (!invocation || invocation.mode !== 'playbook' || invocation.playbook !== 'travel') return null;
  const params = asRecord(invocation.params) ?? {};
  const mode = asString(params.mode);
  const intent = asString(params.intent);
  if (
    mode === 'entity' ||
    mode === 'follow' ||
    params.follow === true ||
    params.entityId != null ||
    params.player ||
    params.name ||
    intent === 'escort' ||
    intent === 'work_face' ||
    intent === 'dry_shore' ||
    intent === 'surface'
  ) {
    return null;
  }
  const snap = body.snapshot?.();
  const botPos = safeBodyPos(body);
  let dest =
    floorPoint3(params.to) ??
    floorPoint3(params.returnTo) ??
    floorPoint3(params.near);
  if (!dest && isValidPoint(params.overland)) {
    dest = floorPoint3(params.overland);
  } else if (!dest && asRecord(params.overland) && botPos) {
    const ov = asRecord(params.overland)!;
    const ox = asNumber(ov.x);
    const oz = asNumber(ov.z);
    if (ox !== undefined && oz !== undefined) dest = { x: Math.floor(ox), y: Math.floor(botPos.y), z: Math.floor(oz) };
  }
  if (!dest && intent === 'retreat_home') {
    dest =
      floorPoint3(params.home) ??
      floorPoint3(params.baseAnchor) ??
      floorPoint3(params.anchor) ??
      floorPoint3(profileMeta?.home) ??
      floorPoint3(profileMeta?.baseAnchor) ??
      floorPoint3(snap?.home);
  }
  if (!dest) return null;

  let urgent = false;
  let urgentReason: string | undefined;
  if (intent === 'retreat_home') {
    urgent = true;
    urgentReason = 'retreat_home';
  } else if (params.urgent === true) {
    urgent = true;
    urgentReason = 'urgent_param';
  } else if (
    (typeof job?.intent === 'string' && URGENT_TEXT_RE.test(job.intent)) ||
    (typeof job?.reason === 'string' && URGENT_TEXT_RE.test(job.reason))
  ) {
    urgent = true;
    urgentReason = 'urgent_job';
  }
  return { destinationPos: dest, urgent, ...(urgentReason ? { urgentReason } : {}) };
}

export function checkEnrouteUrgencyOrHazard(opts: {
  journey: EnrouteJourneyRecord;
  body: DaemonBodyPortLike;
  arbiter?: ActionArbiter | null;
  stopLatch?: StopLatchLike | null;
  hasPendingOwnerDirective?: boolean;
  isReflexTransition?: boolean;
}): { ok: true } | { ok: false; reason: string; detail?: UnknownRecord } {
  const { journey, body, arbiter, stopLatch, hasPendingOwnerDirective, isReflexTransition } = opts;
  if (stopLatch?.halted) return { ok: false, reason: 'halted' };
  if (hasPendingOwnerDirective) return { ok: false, reason: 'owner_directive_pending' };
  if (isReflexTransition) return { ok: false, reason: 'reflex_active' };
  if (journey.urgent) return { ok: false, reason: 'urgent_travel' };
  if (body.hasActiveHazard?.()) return { ok: false, reason: 'active_hazard' };
  if (arbiter?.hazardMode?.active) {
    return { ok: false, reason: 'active_hazard' };
  }
  const snap = body.snapshot?.();
  if (snap) {
    if (snap.inLava || snap.onFire || snap.burning) return { ok: false, reason: 'active_hazard' };
    if (typeof snap.health === 'number' && snap.health <= 8) return { ok: false, reason: 'low_health', detail: { health: snap.health } };
    if (typeof snap.food === 'number' && snap.food <= 6) return { ok: false, reason: 'low_food', detail: { food: snap.food } };
    if (typeof snap.oxygen === 'number' && snap.oxygen <= 8) return { ok: false, reason: 'low_oxygen', detail: { oxygen: snap.oxygen } };
    const botPos = safeBodyPos(body);
    const entities: EntitySnapshotLike[] = [
      ...(Array.isArray(snap.threats) ? snap.threats : []),
      ...(Array.isArray(snap.nearbyEntities) ? snap.nearbyEntities : []),
    ];
    for (const ent of entities) {
      if (!ent) continue;
      const hostile = ent.hostile === true || ent.isHostile === true || (Array.isArray(snap.threats) && snap.threats.includes(ent));
      if (!hostile) continue;
      const d =
        asNumber(ent.distance) ??
        asNumber(ent.dist) ??
        (botPos && isValidPoint(ent.pos ?? ent.position) ? dist3(botPos, (ent.pos ?? ent.position)!) : null);
      if (d === null || d <= 12) {
        return { ok: false, reason: 'hostile_threat_nearby', detail: { name: ent.name ?? null, distance: d } };
      }
    }
  }
  return { ok: true };
}

function resolveCropSpec(params: UnknownRecord): { cropBlock: string; matureAge: number | null } {
  const raw = stripNs(params.crop ?? params.target ?? (Array.isArray(params.crops) ? params.crops[0] : undefined) ?? (Array.isArray(params.targets) ? params.targets[0] : undefined)) || 'wheat';
  const cropBlock = CROP_ALIASES[raw] ?? raw;
  const matureAge = Object.hasOwn(CROP_MATURE_AGE, cropBlock) ? CROP_MATURE_AGE[cropBlock] : null;
  return { cropBlock, matureAge };
}

function collectTendGroundCells(params: UnknownRecord): Point3[] {
  const area = asRecord(params.area);
  const min = floorPoint3(area?.min);
  const max = floorPoint3(area?.max);
  if (min && max) {
    const x0 = Math.min(min.x, max.x), x1 = Math.max(min.x, max.x);
    const y0 = Math.min(min.y, max.y), y1 = Math.max(min.y, max.y);
    const z0 = Math.min(min.z, max.z), z1 = Math.max(min.z, max.z);
    const out: Point3[] = [];
    for (let y = y0; y <= y1 && out.length < 64; y++) {
      for (let x = x0; x <= x1 && out.length < 64; x++) {
        for (let z = z0; z <= z1 && out.length < 64; z++) {
          out.push({ x, y, z });
        }
      }
    }
    return out;
  }
  const origin = floorPoint3(params.origin ?? area?.origin);
  const size = asRecord(params.size ?? area?.size);
  if (origin && size) {
    const sx = Math.max(0, Math.floor(asNumber(size.x) ?? 0));
    const sz = Math.max(0, Math.floor(asNumber(size.z) ?? 0));
    const out: Point3[] = [];
    for (let dx = 0; dx < sx && out.length < 32; dx++) {
      for (let dz = 0; dz < sz && out.length < 32; dz++) {
        out.push({ x: origin.x + dx, y: origin.y, z: origin.z + dz });
      }
    }
    return out;
  }
  const single = floorPoint3(params.pos ?? params.origin ?? params.waterCenter);
  return single ? [single] : [];
}

function readLiveCells(body: DaemonBodyPortLike, positions: Point3[]): Array<{ state?: string; block?: string | null; properties?: UnknownRecord } | null> {
  if (positions.length === 0) return [];
  if (typeof body.observeBlocks === 'function') {
    try {
      const obs = body.observeBlocks({ positions, includeProps: true });
      if (Array.isArray(obs?.blocks) && obs.blocks.length === positions.length) {
        return obs.blocks;
      }
    } catch {
      /* fall back to worldSnapshot when observeBlocks throws out-of-range */
    }
  }
  const world = body.worldSnapshot?.();
  return positions.map((p) => world?.readCell(p) ?? null);
}

export function verifyLiveDetourTarget(
  invocation: UnknownRecord,
  ctx: {
    body: DaemonBodyPortLike;
    worldProfile?: string | null;
    worldKey: string;
    dimension: string;
  },
): { ok: true; matureCropCount?: number } | { ok: false; reason: string; detail?: UnknownRecord } {
  const playbook = asString(invocation.playbook);
  const params = asRecord(invocation.params) ?? {};
  if (playbook !== 'tend') {
    if (playbook === 'gather') {
      const pos = floorPoint3(params.pos ?? params.origin);
      if (pos) {
        const [cell] = readLiveCells(ctx.body, [pos]);
        if (cell?.state === 'known' && (!cell.block || /^(air|cave_air|void_air)$/.test(stripNs(cell.block)))) {
          return { ok: false, reason: 'target_state_changed', detail: { pos, block: cell.block ?? null } };
        }
      }
    }
    return { ok: true };
  }

  const action = asString(params.action ?? params.mode) ?? 'harvest';
  if (action !== 'harvest' && action !== 'maintain') return { ok: true };

  const groundCells = collectTendGroundCells(params);
  if (groundCells.length === 0) return { ok: false, reason: 'unverifiable_target_pos' };

  const { cropBlock, matureAge } = resolveCropSpec(params);
  const cropLayerAbove = groundCells.map((p) => ({ x: p.x, y: p.y + 1, z: p.z }));
  const aboveCells = readLiveCells(ctx.body, cropLayerAbove);
  const groundObs = readLiveCells(ctx.body, groundCells);

  // Support both soil-layer areas (crop at y+1) and direct crop-layer areas (crop at y), matching tend.js.
  const anyKnownAbove = aboveCells.some((c) => c?.state === 'known');
  const anyKnownGround = groundObs.some((c) => c?.state === 'known');
  if (!anyKnownAbove && !anyKnownGround) {
    return { ok: false, reason: 'target_unobserved', detail: { crop: cropBlock } };
  }
  const hasCropAtGround = groundObs.some((c) => c?.state === 'known' && stripNs(c.block) === cropBlock);
  const hasCropAbove = aboveCells.some((c) => c?.state === 'known' && stripNs(c.block) === cropBlock);
  const activePositions = hasCropAbove || !hasCropAtGround ? cropLayerAbove : groundCells;
  const activeCells = hasCropAbove || !hasCropAtGround ? aboveCells : groundObs;

  let matureCount = 0;
  let immatureCount = 0;
  const maturePositions: Point3[] = [];
  for (let i = 0; i < activeCells.length; i++) {
    const cell = activeCells[i];
    if (cell?.state !== 'known') continue;
    const blk = stripNs(cell.block);
    if (blk !== cropBlock) continue;
    if (matureAge !== null) {
      const age = Number(asRecord(cell.properties)?.age);
      if (Number.isFinite(age) && age >= matureAge) {
        matureCount++;
        maturePositions.push(activePositions[i]);
      } else {
        immatureCount++;
      }
    } else {
      matureCount++;
      maturePositions.push(activePositions[i]);
    }
  }

  if (matureCount === 0) {
    return {
      ok: false,
      reason: immatureCount > 0 ? 'crop_not_mature' : 'target_state_changed',
      detail: { crop: cropBlock, matureCount, immatureCount },
    };
  }

  const policy = ctx.body.blockPolicy;
  if (policy && typeof policy.checkWrite === 'function') {
    const worldProfile = ctx.worldProfile ?? ctx.body.profile ?? 'local';
    const willReplant = params.replant !== false;
    for (const pos of maturePositions) {
      const digV = policy.checkWrite({
        action: 'dig',
        worldProfile,
        worldKey: ctx.worldKey,
        dimension: ctx.dimension,
        pos,
        isTargetEmpty: false,
      });
      if (!digV.allowed) {
        return {
          ok: false,
          reason: digV.reasonCode ?? (digV.code === 'PROTECTED_REGION' ? 'protected_region' : 'permission_denied'),
          detail: { pos, action: 'dig', ...(digV.code ? { policy_code: digV.code } : {}) },
        };
      }
      if (willReplant) {
        const placeV = policy.checkWrite({
          action: 'place',
          worldProfile,
          worldKey: ctx.worldKey,
          dimension: ctx.dimension,
          pos,
          isTargetEmpty: true,
        });
        if (!placeV.allowed) {
          return {
            ok: false,
            reason: placeV.reasonCode ?? (placeV.code === 'PROTECTED_REGION' ? 'protected_region' : 'permission_denied'),
            detail: { pos, action: 'place', ...(placeV.code ? { policy_code: placeV.code } : {}) },
          };
        }
      }
    }
  }

  return { ok: true, matureCropCount: matureCount };
}

function extractAnchorPosFromInvocation(invocation: UnknownRecord): Point3 | null {
  const params = asRecord(invocation.params) ?? {};
  const area = asRecord(params.area);
  const aMin = floorPoint3(area?.min);
  const aMax = floorPoint3(area?.max);
  if (aMin && aMax) {
    return { x: Math.floor((aMin.x + aMax.x) / 2), y: aMin.y, z: Math.floor((aMin.z + aMax.z) / 2) };
  }
  const origin = floorPoint3(params.origin ?? area?.origin);
  const size = asRecord(params.size ?? area?.size);
  if (origin && size) {
    const sx = Math.max(1, Math.floor(asNumber(size.x) ?? 1));
    const sz = Math.max(1, Math.floor(asNumber(size.z) ?? 1));
    return { x: origin.x + Math.floor((sx - 1) / 2), y: origin.y, z: origin.z + Math.floor((sz - 1) / 2) };
  }
  return floorPoint3(params.chestPos ?? params.pos ?? params.chest ?? params.waterCenter ?? params.center);
}

/**
 * Shared en-route detour eligibility evaluator for #48 (and timely-approval re-check for #49).
 * Composes #46's `checkCleanTaskSwitchState` + `evaluateInterleaveCandidate` with journey
 * budget/quota checks, urgency/hazard screening, route-rejoin extra-time math, and fresh live crop/block state.
 */
export function evaluateEnrouteDetourCandidate(
  candidate: InterleaveCandidateInput,
  ctx: EnrouteDetourScreenContext,
): EnrouteDetourVerdict {
  const reject = (reason: string, detail?: UnknownRecord): EnrouteDetourVerdict => ({
    eligible: false,
    id: candidate.id,
    journeyId: ctx.journey.journeyId,
    reason,
    ...(detail ? { detail } : {}),
  });

  const urgency = checkEnrouteUrgencyOrHazard({
    journey: ctx.journey,
    body: ctx.body,
    arbiter: ctx.arbiter,
    stopLatch: ctx.stopLatch,
    hasPendingOwnerDirective: ctx.hasPendingOwnerDirective,
    isReflexTransition: ctx.isReflexTransition,
  });
  if (!urgency.ok) return reject(urgency.reason, urgency.detail);

  if (ctx.journey.detoursTaken >= ctx.journey.maxDetoursPerJourney) {
    return reject('detour_quota_exhausted', { detoursTaken: ctx.journey.detoursTaken, max: ctx.journey.maxDetoursPerJourney });
  }
  const remainingBudgetMs = ctx.tracker.getRemainingDetourBudgetMs(ctx.journey);
  if (remainingBudgetMs <= 0) {
    return reject('detour_budget_exhausted', { remainingBudgetMs });
  }
  if (ctx.journey.attemptedCandidates.has(candidate.id)) {
    return reject('already_attempted_in_journey');
  }

  const clean = checkCleanTaskSwitchState({
    body: ctx.body,
    arbiter: ctx.arbiter,
    lease: ctx.lease,
    plan: ctx.plan,
    job: ctx.job,
    stopLatch: ctx.stopLatch,
    currentEpoch: ctx.currentEpoch,
    hasPendingOwnerDirective: ctx.hasPendingOwnerDirective,
  });
  if (!clean.clean) return reject(clean.reason, clean.detail);

  const botPos = safeBodyPos(ctx.body);
  if (!botPos) return reject('unverifiable_bot_pos');
  const anchorPos = extractAnchorPosFromInvocation(candidate.invocation);
  if (!anchorPos) return reject('unverifiable_target_pos');

  const speed = ctx.walkSpeedBlocksPerSec ?? DEFAULT_WALK_SPEED_BPS;
  const engageRadius = ctx.engageRadius ?? DEFAULT_ENGAGE_RADIUS;
  const proj = projectOntoRoute(botPos, ctx.journey.destinationPos, anchorPos, speed);
  if (proj.behindBlocks > BACKTRACK_THRESHOLD_BLOCKS) {
    return reject('already_passed_backtrack', { behindBlocks: Math.round(proj.behindBlocks * 10) / 10 });
  }

  const interleaveVerdict = evaluateInterleaveCandidate(candidate, {
    body: ctx.body,
    currentEpoch: ctx.currentEpoch,
    worldKey: ctx.worldKey,
    worldProfile: ctx.worldProfile,
    dimension: ctx.dimension ?? safeBodyDimension(ctx.body),
    now: ctx.now,
    availableWindowMs: remainingBudgetMs + proj.baselineRouteMs,
    returnPos: proj.rejoinPos,
    smeltWatch: ctx.smeltWatch,
    reservedItems: ctx.reservedItems,
    reservedTools: ctx.reservedTools,
    requiredFreeSlots: ctx.requiredFreeSlots,
    unknownMaterialDemands: ctx.unknownMaterialDemands,
    completedStepIds: ctx.completedStepIds,
    planStrictOrder: ctx.planStrictOrder,
    settledIds: ctx.settledIds,
    walkSpeedBlocksPerSec: speed,
  });

  if (!interleaveVerdict.eligible) {
    return reject(interleaveVerdict.reason, interleaveVerdict.detail);
  }

  const extraTimeMs = Math.max(0, interleaveVerdict.estimate.totalEstimatedMs - proj.baselineRouteMs);
  if (extraTimeMs > remainingBudgetMs) {
    return reject('insufficient_time_window', {
      extraTimeMs,
      remainingBudgetMs,
      ...interleaveVerdict.estimate,
    });
  }

  if (proj.distFromBot > engageRadius) {
    return reject('not_yet_near_target', {
      distFromBot: Math.round(proj.distFromBot * 10) / 10,
      engageRadius,
      rejoinPos: proj.rejoinPos,
    });
  }

  const dim = ctx.dimension ?? safeBodyDimension(ctx.body) ?? ctx.journey.dimension;
  const liveCheck = verifyLiveDetourTarget(candidate.invocation, {
    body: ctx.body,
    worldProfile: ctx.worldProfile,
    worldKey: ctx.worldKey,
    dimension: dim,
  });
  if (!liveCheck.ok) {
    return reject(liveCheck.reason, liveCheck.detail);
  }

  return {
    eligible: true,
    id: candidate.id,
    journeyId: ctx.journey.journeyId,
    targetPos: interleaveVerdict.targetPos,
    rejoinPos: proj.rejoinPos,
    estimate: interleaveVerdict.estimate,
    extraTimeMs,
    remainingBudgetMs,
    requiredFreeSlots: interleaveVerdict.requiredFreeSlots,
    reservedItems: interleaveVerdict.reservedItems,
    reservedTools: interleaveVerdict.reservedTools,
    ...(liveCheck.matureCropCount !== undefined ? { matureCropCount: liveCheck.matureCropCount } : {}),
    dispatchInvocation: interleaveVerdict.dispatchInvocation,
  };
}
