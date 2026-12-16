import { classifyReceipt } from '../../contracts/index.js';
import { distance } from './terrain.js';
import { GlobalOscillationWatchdog, TripMemory } from './stuck-watchdog.js';

const VERTICAL_RELAY_STEP = 14, HORIZONTAL_RELAY_STEP = 64, VERTICAL_SEGMENT_TRIGGER = 12, HORIZONTAL_SEGMENT_TRIGGER = 68;
const ENROUTE_HORIZONTAL_RELAY_STEP = 24, ENROUTE_HORIZONTAL_SEGMENT_TRIGGER = 24;
const MAX_LEGS = 16, ENROUTE_MAX_LEGS = 24, MAX_REFLEX_PAUSES = 8;

export function estimateJourneyTimeoutMs(distHoriz: number, distVert: number, explicitTimeoutMs?: number): number {
  if (Number.isFinite(explicitTimeoutMs) && (explicitTimeoutMs as number) > 0) {
    return Math.max(1000, Math.min(120_000, Math.floor(explicitTimeoutMs as number)));
  }
  return Math.max(15_000, Math.min(120_000, Math.round(12_000 + Math.max(0, distHoriz) * 420 + Math.max(0, distVert) * 1100)));
}

export interface JourneyVec3Like { x: number; y: number; z: number; }
export type JourneyLegBoundaryAction = 'continue' | 'yield_for_detour';
export interface JourneyLegBoundaryInfo {
  legIndex: number;
  pos: JourneyVec3Like;
  originPos: JourneyVec3Like | null;
  destinationPos: JourneyVec3Like | null;
  edits: JourneyEdits;
  replans: number;
  remainingMs: number;
  reason?: string;
}
export interface JourneyContextLike {
  epoch?: number;
  signal?: AbortSignal;
  softYieldSignal?: AbortSignal;
  onLegBoundary?: (info: JourneyLegBoundaryInfo) => JourneyLegBoundaryAction | void;
}
export interface JourneyEdits { broken: number; placed: number; opened: number; }
export interface JourneyTiming { searchMs: number; execMs: number; totalMs: number; firstInputMs: number | null; }
export interface JourneyMoveArgs {
  to?: JourneyVec3Like;
  level?: { y: number; near?: { x: number; y?: number; z: number }; range?: number };
  overland?: { x: number; z: number; range?: number };
  surface?: boolean | { minY?: number };
  range?: number; timeoutMs?: number; maxBreak?: number; maxPlace?: number; route?: string;
  [key: string]: unknown;
}
export interface JourneyLegContext {
  timeoutMs: number; isFinalLeg: boolean; legIndex: number;
  oscillation?: GlobalOscillationWatchdog; recentVisits?: Map<string, number>; memory?: TripMemory;
}
export interface JourneyLegResult {
  reached?: boolean; reason?: string; pos?: JourneyVec3Like | null; edits?: Partial<JourneyEdits>;
  effects?: string; pendingWrite?: unknown; timing?: Partial<JourneyTiming>; diagnosis?: { code?: string };
  [key: string]: unknown;
}
export interface TerrainLike {
  at?: (pos: JourneyVec3Like) => { loaded?: boolean; fenced?: boolean; isHazard?: boolean; isWater?: boolean; isWaterVolume?: boolean } | null | undefined;
  surfaceAt?: (pos: JourneyVec3Like) => number | null;
  hasBodyClearance?: (pos: JourneyVec3Like, surfaceY?: number) => boolean;
  breathable?: (pos: JourneyVec3Like) => boolean;
  columnTopSolidY?: (x: number, z: number) => number;
}

function surfaceFloor({ surface }: JourneyMoveArgs): number | undefined {
  return surface && typeof surface === 'object' && Number.isFinite(surface.minY) ? surface.minY : undefined;
}

export function shouldOrchestrateJourney(
  args: JourneyMoveArgs,
  startPos: JourneyVec3Like | null | undefined,
  opts: { hasLegBoundary?: boolean } = {},
): boolean {
  if (!startPos || !Number.isFinite(startPos.x) || !Number.isFinite(startPos.y) || !Number.isFinite(startPos.z)) return false;
  const hTrigger = opts.hasLegBoundary ? ENROUTE_HORIZONTAL_SEGMENT_TRIGGER : HORIZONTAL_SEGMENT_TRIGGER;
  if (args.to && Number.isFinite(args.to.y)) {
    return Math.abs(args.to.y - startPos.y) > VERTICAL_SEGMENT_TRIGGER || Math.hypot(args.to.x - startPos.x, args.to.z - startPos.z) > hTrigger;
  }
  if (args.level && Number.isFinite(args.level.y)) {
    const dh = args.level.near ? Math.hypot(args.level.near.x - startPos.x, args.level.near.z - startPos.z) : 0;
    return Math.abs(args.level.y - startPos.y) > VERTICAL_SEGMENT_TRIGGER || dh > hTrigger;
  }
  if (args.overland && Number.isFinite(args.overland.x) && Number.isFinite(args.overland.z)) {
    return Math.hypot(args.overland.x - startPos.x, args.overland.z - startPos.z) > hTrigger;
  }
  const minY = surfaceFloor(args);
  return minY !== undefined && minY - startPos.y > VERTICAL_SEGMENT_TRIGGER;
}

function snapRelayToStandable(
  terrain: TerrainLike | null,
  relay: JourneyVec3Like,
  cur: JourneyVec3Like,
  goalTarget: { x: number; y?: number; z: number } | null,
): JourneyVec3Like {
  if (!terrain || typeof terrain.at !== 'function' || typeof terrain.surfaceAt !== 'function') return relay;
  const rc = { x: Math.floor(relay.x), y: Math.floor(relay.y), z: Math.floor(relay.z) };
  if (terrain.at(rc)?.loaded === false) return relay;
  const isStandable = (c: JourneyVec3Like): boolean => {
    const b = terrain.at!(c);
    if (!b || !b.loaded || b.fenced || b.isHazard || b.isWater || b.isWaterVolume) return false;
    const sy = terrain.surfaceAt!(c);
    if (sy === null || Math.abs(sy - c.y) > 0.16) return false;
    return !terrain.at!({ x: c.x, y: Math.floor(sy - 1e-6), z: c.z })?.isHazard &&
      (typeof terrain.hasBodyClearance !== 'function' || terrain.hasBodyClearance(c, sy));
  };
  const openSkyTrip = typeof terrain.columnTopSolidY === 'function' &&
    terrain.columnTopSolidY(Math.floor(cur.x), Math.floor(cur.z)) < Math.floor(cur.y + 1.62) &&
    (!goalTarget || !Number.isFinite(goalTarget.y) ||
      ((goalTarget.y as number) >= cur.y - 3 && terrain.columnTopSolidY(Math.floor(goalTarget.x), Math.floor(goalTarget.z)) < Math.floor((goalTarget.y as number) + 1.62)));
  if (openSkyTrip && typeof terrain.columnTopSolidY === 'function') {
    let best: JourneyVec3Like | null = null, bestD = Infinity;
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      const cx = rc.x + dx, cz = rc.z + dz, topY = terrain.columnTopSolidY(cx, cz);
      if (!Number.isFinite(topY) || topY < -64 || topY >= 319) continue;
      for (const cy of [topY + 1, topY]) {
        const cand = { x: cx, y: cy, z: cz };
        if (!isStandable(cand)) continue;
        const d = Math.hypot(dx, dz);
        if (d < bestD - 1e-6) { best = cand; bestD = d; }
        break;
      }
    }
    if (best) return { x: best.x + 0.5, y: best.y, z: best.z + 0.5 };
  }
  if (isStandable(rc)) return relay;
  let best: JourneyVec3Like | null = null, bestScore = Infinity;
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -5; dy <= 5; dy++) {
    const cand = { x: rc.x + dx, y: rc.y + dy, z: rc.z + dz };
    if (!isStandable(cand)) continue;
    const score = distance(cand, rc) + 0.25 * Math.abs(dy);
    if (score < bestScore - 1e-6) { best = cand; bestScore = score; }
  }
  if (best) return { x: best.x + 0.5, y: best.y, z: best.z + 0.5 };
  for (let dy = 0; dy <= 8; dy++) {
    for (const cy of dy === 0 ? [rc.y] : [rc.y + dy, rc.y - dy]) {
      const c = { x: rc.x, y: cy, z: rc.z }, b = terrain.at(c), above = terrain.at({ x: c.x, y: cy + 1, z: c.z });
      if (b?.loaded && !b.fenced && !b.isHazard && (b.isWater || b.isWaterVolume) &&
          above?.loaded && !above.fenced && !above.isHazard && !above.isWater && !above.isWaterVolume &&
          (typeof terrain.hasBodyClearance !== 'function' || terrain.hasBodyClearance(c, cy)) &&
          (typeof terrain.breathable !== 'function' || terrain.breathable({ x: c.x + 0.5, y: cy + 1.62, z: c.z + 0.5 }))) {
        return { x: c.x + 0.5, y: cy, z: c.z + 0.5 };
      }
    }
  }
  return relay;
}

function buildRelayLeg(
  args: JourneyMoveArgs, cur: JourneyVec3Like | null | undefined, terrain: TerrainLike | null, remBreak: number, remPlace: number,
  hTrigger = HORIZONTAL_SEGMENT_TRIGGER, hStep = HORIZONTAL_RELAY_STEP,
): { legArgs: JourneyMoveArgs; isFinalLeg: boolean } {
  const base: JourneyMoveArgs = { ...args, maxBreak: remBreak, maxPlace: remPlace };
  if (!cur) return { legArgs: base, isFinalLeg: true };
  if (args.to) {
    const dx = args.to.x - cur.x, dy = args.to.y - cur.y, dz = args.to.z - cur.z, dh = Math.hypot(dx, dz);
    if (Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER || dh > hTrigger) {
      const steps = Math.max(Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER ? Math.ceil(Math.abs(dy) / VERTICAL_RELAY_STEP) : 1, dh > hTrigger ? Math.ceil(dh / hStep) : 1);
      const raw = { x: Number((cur.x + dx / steps).toFixed(2)), y: Math.round(cur.y + dy / steps), z: Number((cur.z + dz / steps).toFixed(2)) };
      return { legArgs: { ...base, to: snapRelayToStandable(terrain, raw, cur, args.to), range: Math.max(args.range ?? 1.5, 2.5) }, isFinalLeg: false };
    }
  } else if (args.level) {
    const dy = args.level.y - cur.y, near = args.level.near, dh = near ? Math.hypot(near.x - cur.x, near.z - cur.z) : 0;
    if (Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER || dh > hTrigger) {
      const steps = Math.max(Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER ? Math.ceil(Math.abs(dy) / VERTICAL_RELAY_STEP) : 1, dh > hTrigger ? Math.ceil(dh / hStep) : 1);
      const relayY = Math.round(cur.y + dy / steps);
      const relayNear = near ? snapRelayToStandable(terrain, { x: Number((cur.x + (near.x - cur.x) / steps).toFixed(2)), y: relayY, z: Number((cur.z + (near.z - cur.z) / steps).toFixed(2)) }, cur, near) : undefined;
      return { legArgs: { ...base, level: { ...args.level, y: relayNear ? relayNear.y : relayY, ...(relayNear ? { near: relayNear } : {}), range: Math.max(args.level.range ?? args.range ?? 1.5, 3) } }, isFinalLeg: false };
    }
  } else if (args.overland) {
    const dx = args.overland.x - cur.x, dz = args.overland.z - cur.z, dh = Math.hypot(dx, dz);
    if (dh > hTrigger) {
      const steps = Math.ceil(dh / hStep);
      return { legArgs: { ...base, overland: { ...args.overland, x: Number((cur.x + dx / steps).toFixed(2)), z: Number((cur.z + dz / steps).toFixed(2)), range: Math.max(args.overland.range ?? args.range ?? 1.5, 3) } }, isFinalLeg: false };
    }
  } else if (args.surface) {
    const minY = surfaceFloor(args);
    if (minY !== undefined && minY - cur.y > VERTICAL_SEGMENT_TRIGGER) {
      return { legArgs: { ...base, surface: undefined, level: { y: Math.min(minY, Math.round(cur.y + VERTICAL_RELAY_STEP)) } }, isFinalLeg: false };
    }
  }
  return { legArgs: base, isFinalLeg: true };
}

export class JourneyOrchestrator {
  getPos: () => JourneyVec3Like | null | undefined;
  getEpoch: () => number;
  runLeg: (legArgs: JourneyMoveArgs, legCtx: JourneyLegContext) => Promise<JourneyLegResult>;
  now: () => number;
  getTerrain: () => TerrainLike | null;
  getPausedMs: () => number;
  memory?: TripMemory;

  constructor(opts: {
    getPos: () => JourneyVec3Like | null | undefined; getEpoch?: () => number;
    runLeg: (legArgs: JourneyMoveArgs, legCtx: JourneyLegContext) => Promise<JourneyLegResult>;
    now?: () => number; getTerrain?: () => TerrainLike | null; getPausedMs?: () => number; memory?: TripMemory;
  }) {
    this.getPos = opts.getPos; this.getEpoch = opts.getEpoch ?? (() => 0); this.runLeg = opts.runLeg;
    this.now = opts.now ?? (() => performance.now()); this.getTerrain = opts.getTerrain ?? (() => null);
    this.getPausedMs = opts.getPausedMs ?? (() => 0); this.memory = opts.memory;
  }

  async execute(args: JourneyMoveArgs, ctx: JourneyContextLike = {}): Promise<JourneyLegResult> {
    const startPos = this.getPos(), expectedEpoch = ctx.epoch ?? this.getEpoch(), startedAt = this.now();
    const targetPos = args.to ?? args.level?.near ?? args.overland ?? null;
    const targetY = typeof args.to?.y === 'number' && Number.isFinite(args.to.y) ? args.to.y
      : typeof args.level?.y === 'number' && Number.isFinite(args.level.y) ? args.level.y
        : surfaceFloor(args) ?? startPos?.y ?? 64;
    const deadlineMs = startedAt + estimateJourneyTimeoutMs(
      targetPos && startPos ? Math.hypot(targetPos.x - startPos.x, targetPos.z - startPos.z) : 0,
      startPos ? Math.abs(targetY - startPos.y) : 0, args.timeoutMs,
    );
    const baseExternalPaused = this.getPausedMs();
    const interrupted = () => ctx.signal?.aborted || ctx.softYieldSignal?.aborted || this.getEpoch() !== expectedEpoch;
    let reflexPausedMs = 0, reflexPauseCount = 0;
    const effectiveNow = () => this.now() - reflexPausedMs - Math.max(0, this.getPausedMs() - baseExternalPaused);
    const totalEdits: JourneyEdits = { broken: 0, placed: 0, opened: 0 };
    const hasTotalEdits = () => Boolean(totalEdits.broken || totalEdits.placed || totalEdits.opened);
    const totalTiming: JourneyTiming = { searchMs: 0, execMs: 0, totalMs: 0, firstInputMs: null };
    const maxBreakTotal = typeof args.maxBreak === 'number' && Number.isFinite(args.maxBreak) ? args.maxBreak : (args.route === 'safe' ? 0 : (args.surface || args.level ? 128 : 32));
    const maxPlaceTotal = typeof args.maxPlace === 'number' && Number.isFinite(args.maxPlace) ? args.maxPlace : (args.route === 'safe' ? 0 : (args.surface || args.level ? 64 : 32));
    const wrap = (r: JourneyLegResult | null, override?: Partial<JourneyLegResult>): JourneyLegResult => {
      const out: JourneyLegResult = {
        ...(r ?? {}), ...(override ?? {}), edits: { ...totalEdits }, timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
      };
      if (!out.reached && out.effects !== 'unknown' && hasTotalEdits()) out.effects = 'partial';
      return out;
    };
    const metricFor = (pos: JourneyVec3Like | null | undefined): number => {
      if (!pos) return Infinity;
      if (args.to) return distance(pos, args.to);
      if (args.level) return Math.hypot(args.level.near ? Math.hypot(pos.x - args.level.near.x, pos.z - args.level.near.z) : 0, Math.abs(pos.y - args.level.y));
      return args.overland ? Math.hypot(pos.x - args.overland.x, pos.z - args.overland.z) : (args.surface ? Math.max(0, targetY - pos.y) : 0);
    };
    const oscillation = new GlobalOscillationWatchdog({ maxStagnantRounds: 4 });
    const recentVisits = new Map<string, number>(), memory = this.memory ?? new TripMemory({ now: this.now });
    let lastRes: JourneyLegResult | null = null, bestMetric = metricFor(startPos), stagnantLegs = 0, replans = 0;
    if (startPos) oscillation.record(startPos, bestMetric, 0);
    const destSummary = targetPos ? { x: targetPos.x, y: targetY, z: targetPos.z } : null;
    const checkLegBoundary = (legIndex: number, pos: JourneyVec3Like | null | undefined, reason?: string): boolean => {
      if (typeof ctx.onLegBoundary !== 'function' || !pos) return false;
      return ctx.onLegBoundary({
        legIndex,
        pos,
        originPos: startPos ?? null,
        destinationPos: destSummary,
        edits: { ...totalEdits },
        replans,
        remainingMs: Math.max(0, deadlineMs - effectiveNow()),
        ...(reason ? { reason } : {}),
      }) === 'yield_for_detour';
    };

    const hasBoundary = typeof ctx.onLegBoundary === 'function';
    const maxLegs = hasBoundary ? ENROUTE_MAX_LEGS : MAX_LEGS;
    const hTrigger = hasBoundary ? ENROUTE_HORIZONTAL_SEGMENT_TRIGGER : HORIZONTAL_SEGMENT_TRIGGER;
    const hStep = hasBoundary ? ENROUTE_HORIZONTAL_RELAY_STEP : HORIZONTAL_RELAY_STEP;
    for (let leg = 0; leg < maxLegs; leg++) {
      const effectsNow = lastRes?.effects === 'unknown' ? 'unknown' : (totalEdits.broken || totalEdits.placed || totalEdits.opened ? 'partial' : 'confirmed');
      if (interrupted()) return wrap(lastRes, { reached: false, reason: 'interrupted', pos: this.getPos() ?? lastRes?.pos ?? startPos, effects: effectsNow });
      const remMs = deadlineMs - effectiveNow();
      if (leg > 0 && remMs < 1000) return wrap(lastRes, { reached: false, reason: 'move_timeout', pos: this.getPos() ?? lastRes?.pos ?? startPos, effects: effectsNow });
      const cur = this.getPos() ?? startPos;
      const { legArgs, isFinalLeg } = buildRelayLeg(args, cur, this.getTerrain(), Math.max(0, maxBreakTotal - totalEdits.broken), Math.max(0, maxPlaceTotal - totalEdits.placed), hTrigger, hStep);
      const legTimeoutMs = isFinalLeg ? Math.max(1, Math.floor(remMs)) : Math.min(Math.max(1, Math.floor(remMs)), 25_000);
      const legStart = this.now(), extBefore = this.getPausedMs();
      const r = await this.runLeg(legArgs, { timeoutMs: legTimeoutMs, isFinalLeg, legIndex: leg, oscillation, recentVisits, memory });
      const proof = classifyReceipt(r);
      const isReflexPause = !r?.reached && !interrupted() && proof.isReflexPause;
      if (isReflexPause) reflexPausedMs += Math.max(0, Math.max(0, this.now() - legStart) - Math.max(0, this.getPausedMs() - extBefore));
      lastRes = r;
      totalEdits.broken += r?.edits?.broken ?? 0; totalEdits.placed += r?.edits?.placed ?? 0; totalEdits.opened += r?.edits?.opened ?? 0;
      if (r?.timing) {
        totalTiming.searchMs += r.timing.searchMs ?? 0; totalTiming.execMs += r.timing.execMs ?? 0;
        if (totalTiming.firstInputMs === null && r.timing.firstInputMs != null) totalTiming.firstInputMs = r.timing.firstInputMs;
      }
      if (proof.isUnknown) return wrap(r, { reached: false, effects: 'unknown' });
      if (isFinalLeg && r?.reached) return wrap(r, { effects: 'confirmed' });
      if (interrupted()) return wrap(r, { reached: false, reason: 'interrupted', pos: this.getPos() ?? r?.pos ?? cur, effects: hasTotalEdits() ? 'partial' : 'confirmed' });
      if (isReflexPause) {
        replans++;
        if (++reflexPauseCount <= MAX_REFLEX_PAUSES) { leg--; continue; }
        return wrap(r);
      }
      const afterPos = r?.pos ?? this.getPos() ?? cur, curMetric = metricFor(afterPos);
      if (oscillation.record(afterPos, curMetric, totalEdits.broken + totalEdits.placed + totalEdits.opened).oscillating) {
        return wrap(r, { reached: false, reason: 'oscillation_loop', diagnosis: { ...(r?.diagnosis ?? {}), code: 'oscillation_loop' }, pos: afterPos });
      }
      const madeEdits = (r?.edits?.broken ?? 0) + (r?.edits?.placed ?? 0) + (r?.edits?.opened ?? 0) > 0;
      const progressed = curMetric < bestMetric - 0.5 || Boolean(cur && afterPos && distance(cur, afterPos) >= 1.5);
      if (curMetric < bestMetric - 0.5) { bestMetric = curMetric; stagnantLegs = 0; } else if (!madeEdits) { stagnantLegs++; }
      if (!r?.reached) {
        // Never blindly retry `no_path` or zero-progress failures; only continue after tangible progress on budget/stuck.
        if (!((r?.reason === 'search_budget' || r?.reason === 'stuck') && (progressed || madeEdits) && stagnantLegs < 2)) return wrap(r);
        replans++;
      } else if (!isFinalLeg && !progressed && stagnantLegs >= 2) {
        return wrap(r, { reached: false, reason: 'no_progress' });
      }
      if (checkLegBoundary(leg, afterPos, r?.reason)) {
        return wrap(r, { reached: false, reason: 'enroute_detour_yield', pos: afterPos, effects: hasTotalEdits() ? 'partial' : 'confirmed' });
      }
    }
    return wrap(lastRes, { reached: false, reason: lastRes?.reason ?? 'search_budget', pos: this.getPos() ?? lastRes?.pos ?? startPos });
  }
}
