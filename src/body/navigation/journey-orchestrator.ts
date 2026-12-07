import { distance } from './terrain.js';
import { GlobalOscillationWatchdog, TripMemory } from './stuck-watchdog.js';

const VERTICAL_RELAY_STEP = 14;
const HORIZONTAL_RELAY_STEP = 64;
const VERTICAL_SEGMENT_TRIGGER = 12;
const HORIZONTAL_SEGMENT_TRIGGER = 68;

export function estimateJourneyTimeoutMs(distHoriz: number, distVert: number, explicitTimeoutMs?: number): number {
  if (Number.isFinite(explicitTimeoutMs) && (explicitTimeoutMs as number) > 0) {
    return Math.max(1000, Math.min(120_000, Math.floor(explicitTimeoutMs as number)));
  }
  const est = Math.round(12_000 + Math.max(0, distHoriz) * 420 + Math.max(0, distVert) * 1100);
  return Math.max(15_000, Math.min(120_000, est));
}

export interface JourneyVec3Like {
  x: number;
  y: number;
  z: number;
}

export interface JourneyMoveArgs {
  to?: JourneyVec3Like;
  level?: { y: number; near?: { x: number; y?: number; z: number }; range?: number };
  overland?: { x: number; z: number; range?: number };
  surface?: boolean | { minY?: number };
  range?: number;
  timeoutMs?: number;
  maxBreak?: number;
  maxPlace?: number;
  route?: string;
  [key: string]: unknown;
}

export interface JourneyContextLike {
  epoch?: number;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface JourneyLegContext {
  timeoutMs: number;
  isFinalLeg: boolean;
  legIndex: number;
  oscillation?: GlobalOscillationWatchdog;
  recentVisits?: Map<string, number>;
  memory?: TripMemory;
}

export interface JourneyEdits {
  broken: number;
  placed: number;
  opened: number;
}

export interface JourneyTiming {
  searchMs: number;
  execMs: number;
  totalMs: number;
  firstInputMs: number | null;
}

export interface JourneyLegResult {
  reached?: boolean;
  reason?: string;
  pos?: JourneyVec3Like | null;
  edits?: Partial<JourneyEdits>;
  effects?: string;
  pendingWrite?: unknown;
  timing?: Partial<JourneyTiming>;
  diagnosis?: { code?: string };
  [key: string]: unknown;
}

export function shouldOrchestrateJourney(args: JourneyMoveArgs, startPos: JourneyVec3Like | null | undefined): boolean {
  if (!startPos || !Number.isFinite(startPos.x) || !Number.isFinite(startPos.y) || !Number.isFinite(startPos.z)) {
    return false;
  }
  if (args.to && Number.isFinite(args.to.y)) {
    const dy = Math.abs(args.to.y - startPos.y);
    const dh = Math.hypot(args.to.x - startPos.x, args.to.z - startPos.z);
    return dy > VERTICAL_SEGMENT_TRIGGER || dh > HORIZONTAL_SEGMENT_TRIGGER;
  }
  if (args.level && Number.isFinite(args.level.y)) {
    const dy = Math.abs(args.level.y - startPos.y);
    const dh = args.level.near ? Math.hypot(args.level.near.x - startPos.x, args.level.near.z - startPos.z) : 0;
    return dy > VERTICAL_SEGMENT_TRIGGER || dh > HORIZONTAL_SEGMENT_TRIGGER;
  }
  if (args.overland && Number.isFinite(args.overland.x) && Number.isFinite(args.overland.z)) {
    const dh = Math.hypot(args.overland.x - startPos.x, args.overland.z - startPos.z);
    return dh > HORIZONTAL_SEGMENT_TRIGGER;
  }
  if (args.surface) {
    const minY = typeof args.surface === 'object' && typeof args.surface.minY === 'number' && Number.isFinite(args.surface.minY) ? args.surface.minY : 56;
    return minY - startPos.y > VERTICAL_SEGMENT_TRIGGER;
  }
  return false;
}

export interface TerrainLike {
  at?: (pos: { x: number; y: number; z: number }) => { loaded?: boolean; fenced?: boolean; isHazard?: boolean; isWater?: boolean; isWaterVolume?: boolean } | null | undefined;
  surfaceAt?: (pos: { x: number; y: number; z: number }) => number | null;
  hasBodyClearance?: (pos: { x: number; y: number; z: number }, surfaceY?: number) => boolean;
  breathable?: (pos: { x: number; y: number; z: number }) => boolean;
  waterSurface?: (pos: { x: number; y: number; z: number }) => number | null;
  columnTopSolidY?: (x: number, z: number) => number;
  isOpenSky?: (pos: { x: number; y: number; z: number }) => boolean;
}

export function snapRelayToStandable(
  terrain: TerrainLike | null,
  relay: { x: number; y: number; z: number },
  cur: { x: number; y: number; z: number },
  goalTarget: { x: number; y?: number; z: number } | null,
  preferOpenSky = false,
): { x: number; y: number; z: number } {
  if (!terrain || typeof terrain.at !== 'function' || typeof terrain.surfaceAt !== 'function') {
    return relay;
  }
  const relayCell = { x: Math.floor(relay.x), y: Math.floor(relay.y), z: Math.floor(relay.z) };
  const atRelay = terrain.at(relayCell);
  if (!atRelay || atRelay.loaded === false) return relay;

  const isStandable = (c: { x: number; y: number; z: number }): boolean => {
    const b = terrain.at!(c);
    if (!b || !b.loaded || b.fenced || b.isHazard || b.isWater || b.isWaterVolume) return false;
    const sy = terrain.surfaceAt!(c);
    if (sy === null || Math.abs(sy - c.y) > 0.16) return false;
    const below = terrain.at!({ x: c.x, y: Math.floor(sy - 1e-6), z: c.z });
    if (below?.isHazard) return false;
    if (typeof terrain.hasBodyClearance === 'function' && !terrain.hasBodyClearance(c, sy)) return false;
    return true;
  };

  const isBreathableWaterSurface = (c: { x: number; y: number; z: number }): boolean => {
    const b = terrain.at!(c);
    if (!b || !b.loaded || b.fenced || b.isHazard || !(b.isWaterVolume || b.isWater)) return false;
    const above = terrain.at!({ x: c.x, y: c.y + 1, z: c.z });
    if (!above || !above.loaded || above.fenced || above.isHazard || above.isWater || above.isWaterVolume) return false;
    if (typeof terrain.hasBodyClearance === 'function' && !terrain.hasBodyClearance(c, c.y)) return false;
    if (typeof terrain.breathable === 'function' && !terrain.breathable({ x: c.x + 0.5, y: c.y + 1.62, z: c.z + 0.5 })) return false;
    return true;
  };

  const findWaterSurfaceAt = (wx: number, wz: number, refY: number): { x: number; y: number; z: number } | null => {
    for (let dy = 0; dy <= 10; dy++) {
      const up = { x: wx, y: refY + dy, z: wz };
      if (isBreathableWaterSurface(up)) return up;
      if (dy > 0) {
        const dn = { x: wx, y: refY - dy, z: wz };
        if (isBreathableWaterSurface(dn)) return dn;
      }
    }
    return null;
  };

  const openSkyTrip = preferOpenSky || Boolean(
    typeof terrain.columnTopSolidY === 'function' &&
    terrain.columnTopSolidY(Math.floor(cur.x), Math.floor(cur.z)) < Math.floor(cur.y + 1.62) &&
    (!goalTarget || !Number.isFinite(goalTarget.y) ||
      (goalTarget.y as number) >= cur.y - 3 &&
      terrain.columnTopSolidY(Math.floor(goalTarget.x), Math.floor(goalTarget.z)) < Math.floor((goalTarget.y as number) + 1.62)),
  );

  // For open-sky/overland trips, snap relay Y directly to open-sky surface instead of searching into caves below hills.
  if (openSkyTrip && typeof terrain.columnTopSolidY === 'function') {
    let bestSky: { x: number; y: number; z: number } | null = null;
    let bestSkyDist = Infinity;
    let bestSkyGoalDist = Infinity;
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        const cx = relayCell.x + dx;
        const cz = relayCell.z + dz;
        const topY = terrain.columnTopSolidY(cx, cz);
        if (!Number.isFinite(topY) || topY < -64 || topY >= 319) continue;
        for (const cy of [topY + 1, topY]) {
          const cand = { x: cx, y: cy, z: cz };
          if (!isStandable(cand)) continue;
          const hDist = Math.hypot(dx, dz);
          const gDist = goalTarget ? Math.hypot(cx + 0.5 - goalTarget.x, cz + 0.5 - goalTarget.z) : 0;
          if (hDist < bestSkyDist - 1e-6 || (Math.abs(hDist - bestSkyDist) <= 1e-6 && gDist < bestSkyGoalDist - 1e-6)) {
            bestSky = cand;
            bestSkyDist = hDist;
            bestSkyGoalDist = gDist;
          }
          break;
        }
      }
    }
    if (bestSky) return { x: bestSky.x + 0.5, y: bestSky.y, z: bestSky.z + 0.5 };
    const topAtRelay = terrain.columnTopSolidY(relayCell.x, relayCell.z);
    const waterRefY = Number.isFinite(topAtRelay) ? Math.max(relayCell.y, topAtRelay + 1) : relayCell.y;
    const skyWater = findWaterSurfaceAt(relayCell.x, relayCell.z, waterRefY);
    if (skyWater) return { x: skyWater.x + 0.5, y: skyWater.y, z: skyWater.z + 0.5 };
  }

  if (isStandable(relayCell)) return relay;

  const searchRadius = (atRelay.isWater || atRelay.isWaterVolume) ? 4 : 3;
  let best: { x: number; y: number; z: number } | null = null;
  let bestScore = Infinity;
  let bestGoalDist = Infinity;
  for (let dx = -searchRadius; dx <= searchRadius; dx++) {
    for (let dz = -searchRadius; dz <= searchRadius; dz++) {
      for (let dy = -6; dy <= 6; dy++) {
        const cand = { x: relayCell.x + dx, y: relayCell.y + dy, z: relayCell.z + dz };
        if (!isStandable(cand)) continue;
        const score = distance(cand, relayCell) + 0.25 * Math.abs(cand.y - relayCell.y);
        const goalDist = goalTarget
          ? Math.hypot(
              cand.x + 0.5 - goalTarget.x,
              cand.z + 0.5 - goalTarget.z,
              Number.isFinite(goalTarget.y) ? cand.y - (goalTarget.y as number) : 0
            )
          : 0;
        if (score < bestScore - 1e-6 || (Math.abs(score - bestScore) <= 1e-6 && goalDist < bestGoalDist - 1e-6)) {
          best = cand;
          bestScore = score;
          bestGoalDist = goalDist;
        }
      }
    }
  }
  if (best) return { x: best.x + 0.5, y: best.y, z: best.z + 0.5 };

  // When relay lands in water with no nearby dry shore, snap to breathable water surface instead of riverbed/air.
  const directWater = findWaterSurfaceAt(relayCell.x, relayCell.z, relayCell.y);
  if (directWater) return { x: directWater.x + 0.5, y: directWater.y, z: directWater.z + 0.5 };
  for (let r = 1; r <= 3; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const ws = findWaterSurfaceAt(relayCell.x + dx, relayCell.z + dz, relayCell.y);
        if (ws) return { x: ws.x + 0.5, y: ws.y, z: ws.z + 0.5 };
      }
    }
  }
  return relay;
}

/**
 * Macro-level journey orchestrator inside `mc.move`:
 * automatically relays long vertical (|ΔY| > 12) and horizontal (> 34m) legs
 * for `to`, `level`, `surface`, and `overland` without expanding mc.move schema.
 */
export class JourneyOrchestrator {
  getPos: () => JourneyVec3Like | null | undefined;
  getEpoch: () => number;
  runLeg: (legArgs: JourneyMoveArgs, legCtx: JourneyLegContext) => Promise<JourneyLegResult>;
  now: () => number;
  getTerrain: () => TerrainLike | null;
  getPausedMs: () => number;
  memory?: TripMemory;

  constructor({
    getPos,
    getEpoch,
    runLeg,
    now = () => performance.now(),
    getTerrain,
    getPausedMs,
    memory,
  }: {
    getPos: () => JourneyVec3Like | null | undefined;
    getEpoch?: () => number;
    runLeg: (legArgs: JourneyMoveArgs, legCtx: JourneyLegContext) => Promise<JourneyLegResult>;
    now?: () => number;
    getTerrain?: () => TerrainLike | null;
    getPausedMs?: () => number;
    memory?: TripMemory;
  }) {
    this.getPos = getPos;
    this.getEpoch = getEpoch ?? (() => 0);
    this.runLeg = runLeg;
    this.now = now;
    this.getTerrain = getTerrain ?? (() => null);
    this.getPausedMs = getPausedMs ?? (() => 0);
    this.memory = memory;
  }

  async execute(args: JourneyMoveArgs, ctx: JourneyContextLike = {}): Promise<JourneyLegResult> {
    const startPos = this.getPos();
    const expectedEpoch = ctx.epoch ?? this.getEpoch();
    const startedAt = this.now();

    const targetPos = args.to ?? args.level?.near ?? args.overland ?? null;
    const targetY = typeof args.to?.y === 'number' && Number.isFinite(args.to.y)
      ? args.to.y
      : typeof args.level?.y === 'number' && Number.isFinite(args.level.y)
        ? args.level.y
        : args.surface
          ? (typeof args.surface === 'object' && typeof args.surface.minY === 'number' && Number.isFinite(args.surface.minY) ? args.surface.minY : 56)
          : startPos?.y ?? 64;
    const initHoriz = targetPos && startPos ? Math.hypot((targetPos.x ?? startPos.x) - startPos.x, (targetPos.z ?? startPos.z) - startPos.z) : 0;
    const initVert = startPos ? Math.abs(targetY - startPos.y) : 0;
    const totalTimeoutMs = estimateJourneyTimeoutMs(initHoriz, initVert, args.timeoutMs);
    const deadlineMs = startedAt + totalTimeoutMs;
    const baseExternalPaused = this.getPausedMs();
    let reflexPausedMs = 0;
    let reflexPauseCount = 0;
    const MAX_REFLEX_PAUSES = 8;
    const effectiveNow = () => this.now() - reflexPausedMs - Math.max(0, this.getPausedMs() - baseExternalPaused);

    const totalEdits: JourneyEdits = { broken: 0, placed: 0, opened: 0 };
    const totalTiming: JourneyTiming = { searchMs: 0, execMs: 0, totalMs: 0, firstInputMs: null };
    const defaultBreak = args.route === 'safe' ? 0 : (args.surface || args.level ? 128 : 32);
    const defaultPlace = args.route === 'safe' ? 0 : (args.surface || args.level ? 64 : 32);
    const maxBreakTotal = typeof args.maxBreak === 'number' && Number.isFinite(args.maxBreak) ? args.maxBreak : defaultBreak;
    const maxPlaceTotal = typeof args.maxPlace === 'number' && Number.isFinite(args.maxPlace) ? args.maxPlace : defaultPlace;

    let lastRes: JourneyLegResult | null = null;
    let bestMetric = Infinity;
    let stagnantLegs = 0;
    const maxLegs = 16;
    const journeyOscillation = new GlobalOscillationWatchdog({ maxStagnantRounds: 4 });
    const journeyRecentVisits = new Map<string, number>();
    const journeyMemory = this.memory ?? new TripMemory({ now: this.now });

    const metricFor = (pos: JourneyVec3Like | null | undefined): number => {
      if (!pos) return Infinity;
      if (args.to) return distance(pos, args.to);
      if (args.level) {
        const dy = Math.abs(pos.y - args.level.y);
        const dh = args.level.near ? Math.hypot(pos.x - args.level.near.x, pos.z - args.level.near.z) : 0;
        return Math.hypot(dh, dy);
      }
      if (args.overland) return Math.hypot(pos.x - args.overland.x, pos.z - args.overland.z);
      if (args.surface) return Math.max(0, targetY - pos.y);
      return 0;
    };

    bestMetric = metricFor(startPos);
    if (startPos) journeyOscillation.record(startPos, bestMetric, 0);

    for (let leg = 0; leg < maxLegs; leg++) {
      if (ctx.signal?.aborted || this.getEpoch() !== expectedEpoch) {
        return {
          ...(lastRes ?? {}),
          reached: false,
          reason: 'interrupted',
          pos: this.getPos() ?? lastRes?.pos ?? startPos,
          edits: { ...totalEdits },
          effects: lastRes?.effects === 'unknown' ? 'unknown' : (totalEdits.broken || totalEdits.placed || totalEdits.opened ? 'partial' : 'confirmed'),
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }
      const remMs = deadlineMs - effectiveNow();
      if (leg > 0 && remMs < 1000) {
        return {
          ...(lastRes ?? {}),
          reached: false,
          reason: 'move_timeout',
          pos: this.getPos() ?? lastRes?.pos ?? startPos,
          edits: { ...totalEdits },
          effects: lastRes?.effects === 'unknown' ? 'unknown' : (totalEdits.broken || totalEdits.placed || totalEdits.opened ? 'partial' : 'confirmed'),
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }

      const cur = this.getPos() ?? startPos;
      const terrain = this.getTerrain();
      const remBreak = Math.max(0, maxBreakTotal - totalEdits.broken);
      const remPlace = Math.max(0, maxPlaceTotal - totalEdits.placed);

      let legArgs: JourneyMoveArgs = { ...args, maxBreak: remBreak, maxPlace: remPlace };
      let isFinalLeg = true;

      if (args.to && cur) {
        const dx = args.to.x - cur.x;
        const dy = args.to.y - cur.y;
        const dz = args.to.z - cur.z;
        const dh = Math.hypot(dx, dz);
        if (Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER || dh > HORIZONTAL_SEGMENT_TRIGGER) {
          isFinalLeg = false;
          const vSteps = Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER ? Math.ceil(Math.abs(dy) / VERTICAL_RELAY_STEP) : 1;
          const hSteps = dh > HORIZONTAL_SEGMENT_TRIGGER ? Math.ceil(dh / HORIZONTAL_RELAY_STEP) : 1;
          const steps = Math.max(vSteps, hSteps);
          const rawRelay = {
            x: Number((cur.x + dx / steps).toFixed(2)),
            y: Math.round(cur.y + dy / steps),
            z: Number((cur.z + dz / steps).toFixed(2)),
          };
          const relay = snapRelayToStandable(terrain, rawRelay, cur, args.to);
          legArgs = { ...legArgs, to: relay, range: Math.max(args.range ?? 1.5, 2.5) };
        }
      } else if (args.level && cur) {
        const dy = args.level.y - cur.y;
        const near = args.level.near;
        const dh = near ? Math.hypot(near.x - cur.x, near.z - cur.z) : 0;
        if (Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER || dh > HORIZONTAL_SEGMENT_TRIGGER) {
          isFinalLeg = false;
          const vSteps = Math.abs(dy) > VERTICAL_SEGMENT_TRIGGER ? Math.ceil(Math.abs(dy) / VERTICAL_RELAY_STEP) : 1;
          const hSteps = dh > HORIZONTAL_SEGMENT_TRIGGER ? Math.ceil(dh / HORIZONTAL_RELAY_STEP) : 1;
          const steps = Math.max(vSteps, hSteps);
          const relayY = Math.round(cur.y + dy / steps);
          const rawRelayNear = near
            ? {
                x: Number((cur.x + (near.x - cur.x) / steps).toFixed(2)),
                y: relayY,
                z: Number((cur.z + (near.z - cur.z) / steps).toFixed(2)),
              }
            : undefined;
          const relayNear = rawRelayNear
            ? snapRelayToStandable(terrain, rawRelayNear, cur, near ?? null)
            : undefined;
          legArgs = {
            ...legArgs,
            level: {
              ...args.level,
              y: relayNear ? relayNear.y : relayY,
              ...(relayNear ? { near: relayNear } : {}),
              range: Math.max(args.level.range ?? args.range ?? 1.5, 3),
            },
          };
        }
      } else if (args.overland && cur) {
        const dx = args.overland.x - cur.x;
        const dz = args.overland.z - cur.z;
        const dh = Math.hypot(dx, dz);
        if (dh > HORIZONTAL_SEGMENT_TRIGGER) {
          isFinalLeg = false;
          const steps = Math.ceil(dh / HORIZONTAL_RELAY_STEP);
          legArgs = {
            ...legArgs,
            overland: {
              ...args.overland,
              x: Number((cur.x + dx / steps).toFixed(2)),
              z: Number((cur.z + dz / steps).toFixed(2)),
              range: Math.max(args.overland.range ?? args.range ?? 1.5, 3),
            },
          };
        }
      } else if (args.surface && cur) {
        const minY = typeof args.surface === 'object' && typeof args.surface.minY === 'number' && Number.isFinite(args.surface.minY) ? args.surface.minY : 56;
        const dy = minY - cur.y;
        if (dy > VERTICAL_SEGMENT_TRIGGER) {
          isFinalLeg = false;
          const relayY = Math.min(minY, Math.round(cur.y + VERTICAL_RELAY_STEP));
          legArgs = { ...legArgs, surface: undefined, level: { y: relayY } };
        }
      }

      const remFloor = Math.max(1, Math.floor(remMs));
      const legTimeoutMs = isFinalLeg
        ? remFloor
        : Math.min(remFloor, 25_000);

      const legStartedAt = this.now();
      const extPausedBefore = this.getPausedMs();
      const r = await this.runLeg(legArgs, {
        timeoutMs: legTimeoutMs,
        isFinalLeg,
        legIndex: leg,
        oscillation: journeyOscillation,
        recentVisits: journeyRecentVisits,
        memory: journeyMemory,
      });
      const legWallMs = Math.max(0, this.now() - legStartedAt);
      const extPausedDelta = Math.max(0, this.getPausedMs() - extPausedBefore);
      const trulyCancelled = Boolean(ctx.signal?.aborted || this.getEpoch() !== expectedEpoch);
      const isTransientReflexPause = !r?.reached && !trulyCancelled &&
        (r?.reason === 'paused_by_reflex' || r?.reason === 'interrupted');
      if (isTransientReflexPause) {
        reflexPausedMs += Math.max(0, legWallMs - extPausedDelta);
      }
      lastRes = r;
      totalEdits.broken += r?.edits?.broken ?? 0;
      totalEdits.placed += r?.edits?.placed ?? 0;
      totalEdits.opened += r?.edits?.opened ?? 0;
      if (r?.timing) {
        totalTiming.searchMs += r.timing.searchMs ?? 0;
        totalTiming.execMs += r.timing.execMs ?? 0;
        if (totalTiming.firstInputMs === null && r.timing.firstInputMs != null) {
          totalTiming.firstInputMs = r.timing.firstInputMs;
        }
      }

      if (r?.pendingWrite || r?.effects === 'unknown') {
        return {
          ...r,
          edits: { ...totalEdits },
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }

      if (isFinalLeg && r?.reached) {
        return {
          ...r,
          edits: { ...totalEdits },
          effects: 'confirmed',
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }

      if (isTransientReflexPause) {
        reflexPauseCount++;
        if (reflexPauseCount <= MAX_REFLEX_PAUSES) {
          leg--;
          continue;
        }
        return {
          ...r,
          edits: { ...totalEdits },
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }

      const afterPos = r?.pos ?? this.getPos() ?? cur;
      const curMetric = metricFor(afterPos);
      const totalEditCount = totalEdits.broken + totalEdits.placed + totalEdits.opened;
      const crossLegOsc = journeyOscillation.record(afterPos, curMetric, totalEditCount);
      if (crossLegOsc.oscillating) {
        return {
          ...r,
          reached: false,
          reason: 'oscillation_loop',
          diagnosis: { ...(r?.diagnosis ?? {}), code: 'oscillation_loop' },
          pos: afterPos,
          edits: { ...totalEdits },
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }
      const madeEdits = (r?.edits?.broken ?? 0) + (r?.edits?.placed ?? 0) + (r?.edits?.opened ?? 0) > 0;
      const progressed = curMetric < bestMetric - 0.5 || Boolean(cur && afterPos && distance(cur, afterPos) >= 1.5);

      if (curMetric < bestMetric - 0.5) {
        bestMetric = curMetric;
        stagnantLegs = 0;
      } else if (!madeEdits) {
        stagnantLegs++;
      }

      if (!r?.reached) {
        const oscillationBlocked = r?.reason === 'oscillation_loop' || r?.diagnosis?.code === 'oscillation_loop';
        const retryable = !oscillationBlocked && (
          r?.reason === 'search_budget' ||
          r?.reason === 'no_stance' ||
          r?.reason === 'stuck' ||
          (!isFinalLeg && r?.reason === 'no_path')
        );
        if (!retryable || (!progressed && !madeEdits && isFinalLeg) || stagnantLegs >= 2) {
          return {
            ...r,
            edits: { ...totalEdits },
            timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
          };
        }
      } else if (!isFinalLeg && !progressed && stagnantLegs >= 2) {
        return {
          ...r,
          reached: false,
          reason: 'no_progress',
          edits: { ...totalEdits },
          timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
        };
      }
    }

    return {
      ...(lastRes ?? {}),
      reached: false,
      reason: lastRes?.reason ?? 'search_budget',
      pos: this.getPos() ?? lastRes?.pos ?? startPos,
      edits: { ...totalEdits },
      timing: { ...totalTiming, totalMs: Math.max(0, this.now() - startedAt) },
    };
  }
}
