import { Vec3 } from 'vec3';
import { createRequire } from 'node:module';
import { cell, key, offset, distance } from './terrain.js';
import { EntityIndex, shaftExit } from './movements.js';
import { STOP_XZ, STOP_Y, WorldGeometry } from './work-geometry.js';
import { corridorBounds, elevationCorridor, footprintCorridor, footprintSupports, groundCorridor, groundMotion,
  jumpCorridor, sweptBodyClear } from './corridor.js';
import { forecastBankApproach, forecastBankStep, forecastParkour, forecastRunUpHop, verifyParkour, type ParkourBotLike, type ParkourControlState, type ParkourFrame, type ParkourMacro, type ParkourSimContext, type ParkourSpecLike } from './parkour.js';
import { planBreathEscape } from '../reflex/breath-plan.js';
import { isEyeSubmerged, resolveRemainingAirMs } from '../world/work-quote.js';
import { computeSwimControls, hasClearWaterColumnToAir, treadWaterSurface } from './water-locomotion.js';
import { readEntityStatusEffects } from '../world-query/threat-sample.js';
import type { NavObstacleHit, RouteSpec, StancePos, TerrainCellDesc, TerrainSourceLike, TerrainViewLike, Vec3Like } from './types.js';
import type { IndexableEntityLike } from './route-policy.js';
export { computeSwimControls };

export interface LocoVec3 extends Vec3Like {
  clone?: () => LocoVec3;
}

export type LocoBlockLike = TerrainCellDesc;
export type LocoObstacleLike = NavObstacleHit;

export interface LocoTerrainLike extends TerrainViewLike {
  cached: () => LocoTerrainLike;
}

export interface LocoStance extends StancePos {
  from?: StancePos | null;
  motion?: string;
  primitive?: string;
  feet?: LocoVec3;
  recenter?: boolean;
  aim?: LocoVec3;
  stopXz?: number;
  outlet?: Vec3Like | null;
}

export interface LocoEntityLike {
  position: LocoVec3;
  velocity?: LocoVec3;
  yaw?: number;
  width?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  isInWater?: boolean;
  isInLava?: boolean;
  isInWeb?: boolean;
  elytraFlying?: boolean;
  isCollidedHorizontally?: boolean;
  isCollidedVertically?: boolean;
  oxygenLevel?: number;
  oxygenRecovering?: boolean;
  airSupply?: number;
  effects?: Record<number | string, unknown>;
  [key: string]: unknown;
}

export interface LocoSourceLike {
  ownOxygenLevel?: () => number | null | undefined;
  ownAirSupply?: () => number | null | undefined;
  session?: { airSupply?: number | null; shieldRaised?: boolean } | null;
  airSupply?: number | null;
  stopLatch?: { halted?: boolean } | null;
}

function asLocoSource(v: LocoSourceLike | TerrainSourceLike | null | undefined): LocoSourceLike | null {
  return v && typeof v === 'object' ? (v as LocoSourceLike) : null;
}

export interface LocoPhysicsAttrLike {
  modifiers?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface PrismarinePlayerStateLike {
  pos: LocoVec3 & { clone: () => LocoVec3 };
  vel: LocoVec3;
  yaw: number;
  onGround: boolean;
  isInWater: boolean;
  isInLava: boolean;
  isCollidedHorizontally: boolean;
  isCollidedVertically: boolean;
  attributes?: Record<string, LocoPhysicsAttrLike | undefined>;
}

export interface LocoBotLike extends Omit<ParkourBotLike, 'entity' | 'physics' | 'inventory' | 'blockAt'> {
  entity: LocoEntityLike;
  entities?: Record<string, IndexableEntityLike> | null;
  food?: number;
  usingHeldItem?: boolean;
  oxygenLevel?: number;
  airSupply?: number;
  version?: string;
  jumpQueued?: boolean;
  jumpTicks?: number;
  inventory?: { slots?: readonly unknown[] } | null;
  getControlState?: (name: string) => boolean;
  blockAt?: (pos: LocoVec3, extraInfos?: boolean) => unknown;
  physics?: {
    movementSpeedAttribute?: string;
    simulatePlayer?: (state: PrismarinePlayerStateLike, world: { getBlock: (pos: LocoVec3) => unknown }) => void;
    [key: string]: unknown;
  } | null;
}

export interface LocoEntityIndexLike {
  entries: { size: number };
  blocksSweep: (from: LocoVec3, to: LocoVec3, width?: number, height?: number) => boolean;
  isBlockedOnlyByPassive?: (from: LocoVec3, to: LocoVec3, width?: number, height?: number) => boolean;
  occupies: (to: LocoVec3, from?: LocoVec3) => boolean;
  blocksParkour: (macro: ParkourMacroLike) => boolean;
}

export interface LocoCorridorHandle {
  bounds: readonly number[];
  hit: number;
  interrupt?: (reason: string) => void;
  checkEntities?: () => void;
  checkGeometry?: () => boolean;
}

export interface LocoMinimalExecutorLike {
  t: LocoTerrainLike;
  bot: LocoBotLike;
  source?: LocoSourceLike | null;
}

export interface LocoExecutorLike extends LocoMinimalExecutorLike {
  host: {
    body?: LocoSourceLike | null;
    advanceVoxel?: unknown;
    verifier?: unknown;
    memory?: unknown;
    sleep?: unknown;
  };
  ctx: {
    signal?: AbortSignal;
    deadlineMs?: number;
    walkSummary?: unknown;
  };
  spec: Pick<RouteSpec, 'mode' | 'allowSprint' | 'allowSprintJump' | 'maxDropDown'> & ParkourSpecLike;
  corrections: number;
  changeSeq: number;
  tickSeq: number;
  activeCorridor: LocoCorridorHandle | null;
  onParkourTick: (() => void) | null;
  watch: {
    pause: () => void;
    sample: (pos: LocoVec3, moving: boolean, waypoint: LocoVec3, opts?: { stallThreshold?: number }) => boolean;
  };
  now: () => number;
  guard: () => void;
  clear: (opts?: { keepWaterBuoyancy?: boolean; descend?: boolean }) => void;
  tick: () => Promise<unknown>;
  control: (name: string, active: boolean) => void;
  steer: (pos: Vec3) => Promise<unknown>;
  occupied: (next: LocoVec3, from: LocoVec3) => boolean;
  entities: () => LocoEntityIndexLike;
  corridorChanged: (seq: number, bounds: readonly number[] | undefined) => boolean;
  trackParkourTicks: () => () => void;
  applyParkourControls: (controls: Partial<ParkourControlState>) => void;
  releaseParkourMove: () => void;
}

export type ParkourFrameLike = ParkourFrame;

export interface ParkourPlaybackLike {
  frames: readonly ParkourFrameLike[];
  landingTick?: number | null;
}

export type ParkourMacroLike = ParkourMacro;

export interface BreathCandidateLike {
  requiresDig?: boolean;
  motion?: string;
  ms: number;
  route?: LocoStance[];
}

export interface BreathPlanLike {
  candidates: BreathCandidateLike[];
  ascentOnly: BreathCandidateLike | null;
}

interface StableWaterMotionLike {
  entity?: LocoEntityLike;
  eye?: (p?: LocoVec3) => LocoVec3;
  hazard?: (opts?: { checkAir?: boolean }) => string | null;
  waterCell?: (p?: LocoVec3) => LocoVec3 | null;
  oxygenLevel?: () => number | undefined;
  isOxygenRecovering?: () => boolean;
  bot?: { oxygenLevel?: number };
}

interface GroundSegmentState {
  reason?: string;
  elevated?: boolean;
  motion?: string;
  j: number;
  aim: LocoVec3;
  heading: number;
  runoutPose?: { width: number; height: number };
  shortLanding?: boolean;
  seq: number;
  cornerSeq?: number;
  cornerGeomClear?: boolean;
  tightHeadroom?: boolean;
}

const require = createRequire(import.meta.url);
const { PlayerState } = createRequire(require.resolve('mineflayer/package.json'))('prismarine-physics') as {
  PlayerState: new (bot: LocoBotLike, controls: Record<string, boolean>) => PrismarinePlayerStateLike;
};
const center = (p: LocoVec3): LocoVec3 => offset(p, 0.5, 0, 0.5);
const standing = { width: 0.6, height: 1.8 };
const sides: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const wetMotion = (m: string | undefined) => Boolean(m && (m.startsWith('swim') || m === 'dive'));
const horizontal = (a: LocoVec3, b: LocoVec3) => Math.hypot(a.x - b.x, a.z - b.z);
const angle = (a: LocoVec3, b: LocoVec3) => Math.atan2(a.x - b.x, a.z - b.z);
const between = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
const aimAt = (e: LocoStance): LocoVec3 => e.aim ?? center(e);
const smooth = (a: LocoStance, b: LocoStance, c: LocoStance) =>
  Math.abs(between(angle(aimAt(a), aimAt(b)), angle(aimAt(b), aimAt(c)))) <= 0.9;
const withMedium = <T extends LocoVec3>(pos: T, medium: string): T & { medium: string } =>
  Object.defineProperty(pos, 'medium', { value: medium, enumerable: false, configurable: true }) as T & { medium: string };
const nearSculkSensor = (t: LocoTerrainLike | null | undefined, p: LocoVec3 | null | undefined) => {
  if (!t || !p) return false;
  const cx = Math.floor(p.x), cy = Math.floor(p.y), cz = Math.floor(p.z);
  const hasXYZ = typeof t.atXYZ === 'function';
  for (let dx = -5; dx <= 5; dx++) {
    for (let dz = -5; dz <= 5; dz++) {
      for (let dy = -2; dy <= 2; dy++) {
        const b = hasXYZ ? t.atXYZ!(cx + dx, cy + dy, cz + dz) : t.at({ x: cx + dx, y: cy + dy, z: cz + dz });
        if (b?.isSculkSensor) return true;
      }
    }
  }
  return false;
};

export function isStableWaterExit(
  t: TerrainViewLike | null | undefined,
  entity: LocoEntityLike | null | undefined,
  motion: StableWaterMotionLike | null = null,
  opts: { dryOnly?: boolean; oxygenLevel?: number; recovering?: boolean } = {}
): boolean {
  const feet = entity?.position;
  if (!t || !feet) return false;
  const eyeHeight = entity.eyeHeight ?? 1.62;
  const eye = motion?.eye ? motion.eye(feet) : offset(feet, 0, eyeHeight, 0);
  if (!t.breathable(eye)) return false;
  if (motion && (!entity || entity === motion.entity)) {
    if (motion.hazard?.({ checkAir: false }) !== null) return false;
  } else {
    const footBlock = t.at(feet), headBlock = t.at(eye);
    if (footBlock.isLava || headBlock.isLava || entity.isInLava ||
        (footBlock.name !== undefined && ['fire', 'soul_fire'].includes(footBlock.name)) ||
        (headBlock.name !== undefined && ['fire', 'soul_fire'].includes(headBlock.name)) ||
        headBlock.isFullBlock) return false;
  }
  const c = cell(feet), atFeet = t.at(c), below = offset(c, 0, -1, 0);
  if (!atFeet.loaded || atFeet.isLava || atFeet.isHazard) return false;
  const inWater = motion?.waterCell
    ? motion.waterCell(feet)
    : (atFeet.isWaterVolume ? c : (feet.y - c.y < 0.25 && t.at(below).isWaterVolume ? below : null));
  if (!inWater) {
    const surface = t.surfaceAt(c);
    return !atFeet.isWaterVolume && entity.onGround !== false && surface !== null && Math.abs(feet.y - surface) <= 0.15;
  }
  if (opts.dryOnly) return false;
  const bedY = t.surfaceAt(inWater);
  if (bedY !== null && t.breathable(offset(feet, 0, bedY - feet.y + eyeHeight, 0))) return true;

  const ox = opts.oxygenLevel ?? (motion?.oxygenLevel ? motion.oxygenLevel() : motion?.bot?.oxygenLevel ?? entity.oxygenLevel);
  const recovering = Boolean(opts.recovering ?? motion?.isOxygenRecovering?.() ?? entity?.oxygenRecovering);
  if (typeof ox !== 'number' || !Number.isFinite(ox) || (ox < 18 && !(ox >= 12 && recovering))) return false;
  const surfY = t.waterSurface?.(inWater) ?? (inWater.y + 8 / 9);
  const width = entity.width ?? 0.6, height = entity.height ?? 1.8;
  const treadBox = t.bodyBoxAt({ x: feet.x, y: Math.max(feet.y, surfY - 0.5), z: feet.z }, width, height);
  if (t.obstacles(treadBox).length) return false;
  const up1 = t.at(offset(inWater, 0, 1, 0)), up2 = t.at(offset(inWater, 0, 2, 0));
  return Boolean(up1.loaded && !up1.fenced && !up1.isWaterVolume && !up1.isLava && !up1.isHazard && !up1.shapes?.length &&
    up2.loaded && !up2.fenced && !up2.isLava && !up2.isHazard && !up2.shapes?.length);
}

export class Locomotion {
  ex: LocoExecutorLike;
  t: LocoTerrainLike;
  bot: LocoBotLike;
  source: LocoSourceLike | null;
  lastBreathPlan: BreathPlanLike | null = null;
  constructor(ex: LocoMinimalExecutorLike) {
    this.ex = ex as LocoExecutorLike; this.t = ex.t; this.bot = ex.bot;
    this.source = asLocoSource(ex.source ?? this.ex.host?.body ?? ex.t?.source ?? null);
  }
  get entity(): LocoEntityLike { return this.bot.entity; }
  get feet(): LocoVec3 { return this.entity.position; }
  eye(p: LocoVec3 = this.feet): LocoVec3 { return offset(p, 0, this.entity.eyeHeight ?? 1.62, 0); }
  waterCell(p: LocoVec3 = this.feet): LocoVec3 | null {
    const c = cell(p), below = offset(c, 0, -1, 0);
    if (this.t.at(c).isWaterVolume) return c;
    if (p.y - c.y < 0.25 && this.t.at(below).isWaterVolume) return below;
    return null;
  }
  stance(): LocoStance | null {
    const observed = this.feet, c = cell(observed), t = this.t;
    // Legacy discrete walkTo reports a voxel, not the physical centre of
    // the body. Check that voxel at its centre without changing its report.
    const discrete = this.ex.host?.advanceVoxel && this.ex.ctx?.walkSummary && observed.x === c.x && observed.z === c.z;
    const p = discrete ? { ...center(c), y: observed.y } : observed;
    if (this.entity.onGround !== false) {
      const supported = footprintSupports(t, p, standing);
      if (supported.length) {
        const graph = supported.map(({ stand }) => stand).filter((s) => t.surfaceAt(s) === s.y);
        const here = graph.find((s) => s.x === c.x && s.z === c.z);
        if (here) return withMedium(here, t.at(here).isWaterVolume ? 'water' : 'ground');
        graph.sort((a, b) => distance(center(a), p) - distance(center(b), p));
        const takeUp = graph.find((s) => footprintCorridor(t, { ...p, y: s.y }, center(s), standing) ||
          (Math.abs(p.y - s.y) <= 0.08 && groundCorridor(t, { ...p, y: s.y }, center(s), { ...standing, pad: 0, allowIce: true })));
        if (takeUp) return withMedium({ ...takeUp, feet: { x: p.x, y: p.y, z: p.z }, recenter: true }, t.at(takeUp).isWaterVolume ? 'water' : 'ground');
      }
    }
    const wet = this.waterCell(p);
    if (wet && this.t.hasBodyClearance(wet)) return withMedium(wet, 'water');
    return this.t.at(c).isClimbable && this.t.hasBodyClearance(c)
      ? withMedium(c, this.t.surfaceAt(c) === c.y ? 'ground' : 'climb')
      : null;
  }

  // Do not give the planner a shifted origin: move back over the same top,
  // under sneak, and wait for observed support and braking in the graph cell.
  async recenter(stance: LocoStance): Promise<boolean> {
    const { ex, t } = this, revision = ex.corrections, aim = center(stance), end = ex.now() + 1500, { signal } = ex.ctx;
    const pose = standing;
    const abort = () => ex.clear();
    signal?.addEventListener('abort', abort, { once: true });
    ex.watch.pause();
    let settleTick = false;
    try {
      for (;;) {
        ex.guard();
        const p = this.feet, v = this.entity.velocity ?? { x: 0, y: 0, z: 0 }, st = this.stance();
        if (signal?.aborted || revision !== ex.corrections || this.hazard() ||
            Math.abs(p.y - stance.y) > 0.025 || t.surfaceAt(stance) !== stance.y) return false;
        const d = horizontal(p, aim), speed = Math.hypot(v.x, v.z), feet = { ...p, y: stance.y };
        const coast = footprintSupports(t, feet, pose).some((s) => s.ice) ? 10 : 2.25;
        const brake = offset(feet, v.x * coast, 0, v.z * coast);
        if (!footprintCorridor(t, feet, aim, pose) || !footprintCorridor(t, feet, brake, pose) ||
            ex.entities().blocksSweep(feet, aim, pose.width, pose.height) ||
            ex.entities().blocksSweep(feet, brake, pose.width, pose.height)) return false;
        if (!st) {
          // At zero initial vertical speed, the first physics tick may drop
          // onGround before gravity collides with the very same support.
          if (settleTick || this.entity.onGround !== false || Math.abs(p.y - stance.y) > 1e-5 ||
              !(v.y <= 0 && v.y >= -0.09)) return false;
          settleTick = true; ex.control('forward', false);
          await ex.tick(); continue;
        }
        if (!st.recenter && key(st) === key(stance) && d < 0.15 && speed < 0.03) return true;
        const forward = d > 0.11 && (d > horizontal(feet, brake) + 0.045 || speed < 0.015);
        if (ex.now() >= end || ex.watch.sample(p, forward, aim)) return false;
        const seq = ex.changeSeq;
        if (forward) await ex.steer(new Vec3(aim.x, this.eye().y, aim.z));
        if (signal?.aborted || revision !== ex.corrections) return false;
        if (seq !== ex.changeSeq) continue;
        ex.control('back', false); ex.control('sprint', false); ex.control('jump', false);
        if (this.bot.jumpQueued) this.bot.jumpQueued = false;
        ex.control('sneak', true); ex.control('forward', forward);
        await ex.tick();
      }
    } finally { signal?.removeEventListener('abort', abort); ex.clear(); }
  }
  oxygenLevel(): number | undefined { return this.source?.ownOxygenLevel ? (this.source.ownOxygenLevel() ?? undefined) : this.bot.oxygenLevel; }
  airSupply(): number | null {
    return this.source?.ownAirSupply ? (this.source.ownAirSupply() ?? null) :
      this.source?.session?.airSupply ?? this.source?.airSupply ?? this.bot?.airSupply ?? this.entity?.airSupply ?? null;
  }
  breathState(inWater = Boolean(this.entity.isInWater || this.waterCell())) {
    const ox = this.oxygenLevel();
    const air = this.airSupply() ?? (typeof ox === 'number' && Number.isFinite(ox) ? ox * 15 : null);
    if (typeof air !== 'number' || !Number.isFinite(air)) return 'stable';
    if (isEyeSubmerged(this.t, this.eye())) return air <= 150 ? 'danger' : 'stable';
    return inWater && this.t.breathable(this.eye()) && air < 270 ? 'recovering' : 'stable';
  }
  drowningPaths(start: LocoVec3 | null = this.waterCell(), limit = 1): { air: BreathCandidateLike[]; ascent: BreathCandidateLike | null } {
    if (!start) return { air: [], ascent: null };
    const safeOnly = this.ex?.spec?.mode === 'safe' || Boolean(this.source?.stopLatch?.halted);
    const plan = planBreathEscape(this.t, {
      feet: this.feet,
      eye: this.eye(),
      eyeHeight: this.entity.eyeHeight ?? 1.62,
      width: this.entity.width ?? 0.6,
      height: this.entity.height ?? 1.8,
      onGround: this.entity.onGround,
      oxygenLevel: this.oxygenLevel(),
      airSupply: this.airSupply(),
      bot: this.bot,
    }, {
      start,
      limit: Math.max(limit, 4),
      safeOnly,
    }) as BreathPlanLike;
    this.lastBreathPlan = plan;
    const air = plan.candidates.filter((c) => !c.requiresDig).slice(0, limit);
    return { air, ascent: plan.ascentOnly };
  }
  airRoute(start: LocoVec3 | null = this.waterCell()): LocoStance[] | null {
    return this.drowningPaths(start).air[0]?.route ?? null;
  }
  hazard({ checkAir = true, breathPlan }: { checkAir?: boolean; breathPlan?: () => BreathPlanLike } = {}): string | null {
    const eye = this.eye();
    const foot = this.t.at(this.feet), head = this.t.at(eye);
    const fx = readEntityStatusEffects(this.entity?.effects);
    const hasFireRes = Boolean(fx.fire_resistance && fx.fire_resistance.duration > 40);
    if (foot.isLava || head.isLava || this.entity.isInLava) return 'lava';
    if (!hasFireRes && [foot.name, head.name].some((n) => n === 'fire' || n === 'soul_fire')) return 'fire';
    if (foot.isPortal || head.isPortal) return 'portal';
    if (foot.name === 'cobweb' || head.name === 'cobweb' || this.entity.isInWeb) return 'cobweb';
    const fireLike = (n: string | undefined) => n === 'fire' || n === 'soul_fire' || n === 'magma_block' || (typeof n === 'string' && n.endsWith('campfire'));
    if (foot.isHazard || head.isHazard) {
      const footSafe = !foot.isHazard || (hasFireRes && fireLike(foot.name));
      const headSafe = !head.isHazard || (hasFireRes && fireLike(head.name));
      if (!footSafe || !headSafe) return 'hazard_block';
    }
    const belowCell = this.t.at(offset(cell(this.feet), 0, -1, 0));
    if (this.feet.y - Math.floor(this.feet.y) <= 0.15 && (belowCell.isHazard || belowCell.isPointedDripstone)) {
      if (belowCell.name === 'magma_block') {
        if (!hasFireRes && !this.bot?.getControlState?.('sneak')) return 'hazard_block';
      } else {
        return 'hazard_block';
      }
    }
    if (head.isFullBlock) return 'suffocation';
    if (fx.water_breathing || fx.conduit_power) return null;
    const ox = this.oxygenLevel();
    const airSupply = this.airSupply();
    const hasAir = typeof airSupply === 'number' && Number.isFinite(airSupply);
    const hasOx = typeof ox === 'number' && Number.isFinite(ox);
    if (isEyeSubmerged(this.t, eye) && (hasAir ? airSupply <= 150 : hasOx && ox <= 10)) {
      if (!checkAir) return (hasAir ? airSupply <= 120 : hasOx && ox <= 8) ? 'drowning' : null;
      if (hasAir ? airSupply <= 45 : hasOx && ox <= 3) return 'drowning';
      const exit = breathPlan ? breathPlan().candidates.find((c) => !c.requiresDig) : this.drowningPaths().air[0];
      if (!exit) return 'drowning';
      if (hasAir ? airSupply <= 120 : hasOx && ox <= 8) {
        const remMs = resolveRemainingAirMs({ airSupply, oxygenLevel: ox });
        if (exit.ms + 750 >= remMs) return 'drowning';
      }
    }
    return null;
  }
  findHazardExit(hazard: string, exclude: Set<string> | null = null): { pos: LocoVec3; y: number; motion: string } | null {
    const t = this.t;
    if (hazard === 'drowning') {
      const route = this.airRoute();
      if (!route) return null;
      const dest = route.at(-1) ?? this.waterCell();
      if (!dest) return null;
      return { pos: { x: dest.x, y: dest.y, z: dest.z }, y: dest.y, motion: route.at(-1)?.motion ?? 'swim_up' };
    }
    const from = cell(this.feet), pose = WorldGeometry.pose(this.entity);
    const origin = new Set(t.obstacles(t.bodyBoxAt(pose.feet, pose.width, pose.height)).map((h) => key(h.pos)));
    const permitted = (b: readonly LocoObstacleLike[], pos: (h: LocoObstacleLike) => boolean) =>
      !b.length || b.every((h) => origin.has(key(h.pos)) && !pos(h));
    const occupied = this.ex?.occupied
      ? (p: LocoVec3, f: LocoVec3) => this.ex.occupied(p, f)
      : (() => { const idx = new EntityIndex(this.bot.entities, this.bot.entity); return (p: LocoVec3, f: LocoVec3) => idx.occupies(p, f); })();
    const waterAllowed = hazard === 'lava' || hazard === 'fire';
    for (const dy of [0, 1, -1]) for (const [x, z] of sides) {
      const target = offset(from, x, dy, z);
      if (exclude?.has(key(target))) continue;
      const cellBlock = t.at(target), surface = t.surfaceAt(target);
      let y: number | null = null, motion = 'escape';
      if (cellBlock.isWaterVolume) {
        if ((waterAllowed || surface !== null) && t.hasBodyClearance(target, target.y) && t.breathable(this.eye(center(target)))) {
          y = target.y;
          motion = dy > 0 ? 'swim_up' : dy < 0 ? 'swim_down' : 'swim_horiz';
        }
      } else if (surface !== null && t.breathable(this.eye({ ...target, y: surface }))) {
        y = surface;
        motion = 'escape';
      }
      if (y === null || y - this.feet.y > 1.25 || this.feet.y - y > 1.5) continue;
      const edge = { ...target, y, motion };
      if (occupied(edge, from) || !t.transitionBoxes({ ...from, y: this.feet.y }, edge).every((b) =>
        permitted(t.obstacles(b), (h) => t.obstacles(t.bodyBox(edge)).some((q) => key(q.pos) === key(h.pos))))) continue;
      return { pos: { x: target.x, y: target.y, z: target.z }, y, motion };
    }
    if (hazard === 'lava' || hazard === 'fire' || hazard === 'hazard_block' || hazard === 'cobweb' || hazard === 'portal') {
      const visited = new Set<string>([key(from)]);
      const queue: Array<{ cur: LocoVec3; firstStep: { pos: LocoVec3; y: number; motion: string }; depth: number }> = [];
      for (const dy of [0, 1, -1]) for (const [x, z] of sides) {
        const next = offset(from, x, dy, z);
        const k = key(next);
        if (visited.has(k) || exclude?.has(k)) continue;
        const b = t.at(next), above = t.at(offset(next, 0, 1, 0));
        if (!b.loaded || b.isFullBlock || above.isFullBlock) continue;
        if (b.isLava || b.name === 'fire' || b.name === 'soul_fire') {
          visited.add(k);
          queue.push({ cur: next, firstStep: { pos: { x: next.x, y: next.y, z: next.z }, y: next.y, motion: 'escape' }, depth: 1 });
        }
      }
      while (queue.length && visited.size < 48) {
        const { cur, firstStep, depth } = queue.shift()!;
        if (depth >= 5) continue;
        for (const dy of [0, 1, -1]) for (const [x, z] of sides) {
          const cand = offset(cur, x, dy, z);
          const ck = key(cand);
          if (visited.has(ck)) continue;
          const cb = t.at(cand);
          if (!cb.loaded) continue;
          const surf = t.surfaceAt(cand);
          if (cb.isWaterVolume && t.hasBodyClearance(cand, cand.y) && t.breathable(this.eye(center(cand)))) {
            return firstStep;
          }
          if (!cb.isLava && cb.name !== 'fire' && cb.name !== 'soul_fire' && surf !== null &&
              t.breathable(this.eye({ ...cand, y: surf })) && Math.abs(surf - cur.y) <= 1.25) {
            return firstStep;
          }
          const above = t.at(offset(cand, 0, 1, 0));
          if (!cb.isFullBlock && !above.isFullBlock && (cb.isLava || cb.name === 'fire' || cb.name === 'soul_fire')) {
            visited.add(ck);
            queue.push({ cur: cand, firstStep, depth: depth + 1 });
          }
        }
      }
    }
    return null;
  }
  async treadSurface(endMs?: number, opts: { requiresSneak?: boolean } = {}) {
    return treadWaterSurface(this, endMs, {
      ...opts,
      isStableWaterExit: (terrain, entity, _motion, exitOpts) =>
        isStableWaterExit(terrain, entity as LocoEntityLike, this, exitOpts),
    });
  }
  async escape(hazard: string): Promise<boolean> {
    const { ex, t } = this;
    if (hazard === 'drowning') {
      try {
        if (!t.breathable(this.eye())) {
          const col = hasClearWaterColumnToAir(t, this.feet, {
            width: this.entity.width ?? 0.6,
            height: this.entity.height ?? 1.8,
          });
          if (col.clear) {
            const floatDeadline = Math.min(ex.ctx.deadlineMs ?? Infinity, ex.now() + 3500);
            let bestY = this.feet.y;
            let stallTicks = 0;
            while (ex.now() < floatDeadline && this.waterCell() && !t.breathable(this.eye())) {
              ex.guard();
              const current = this.hazard({ checkAir: false });
              if (current && current !== hazard) return false;
              for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'sneak']) ex.control(k, false);
              ex.control('jump', true);
              await ex.tick();
              const curY = this.feet.y;
              if (curY > bestY + 0.05) {
                bestY = curY;
                stallTicks = 0;
              } else if (++stallTicks >= 16) {
                break;
              }
            }
            if (isStableWaterExit(t, this.entity, this)) return true;
          }
        }
        for (let attempt = 0; attempt < 4; attempt++) {
          const { air, ascent } = this.drowningPaths();
          const route = (air[0] ?? ascent)?.route;
          if (!route) return false;
          if (!route.length) return isStableWaterExit(t, this.entity, this);
          let from = this.stance(), reroute = false;
          if (!from) return false;
          const startY = from.y;
          const hasDryExit = route.at(-1)?.motion === 'escape';
          for (const edge of route) {
            if (!(await this.travel(edge, from, { emergency: true }))) { reroute = true; break; }
            from = this.stance();
            if (!from) return false;
            const current = this.hazard({ checkAir: false });
            if (current && current !== hazard) return false;
            if (!hasDryExit && isStableWaterExit(t, this.entity, this)) return true;
          }
          if (isStableWaterExit(t, this.entity, this)) return true;
          if (!reroute && from.y <= startY && !this.drowningPaths().air[0]?.route?.length) return false;
        }
        return isStableWaterExit(t, this.entity, this);
      } finally { ex.clear(); }
    }
    const from = cell(this.feet), tried = new Set<string>();
    for (;;) {
      const exit = this.findHazardExit(hazard, tried);
      if (!exit) return false;
      const k = key(exit.pos);
      if (tried.has(k)) return false;
      tried.add(k);
      const edge: LocoStance = { ...exit.pos, y: exit.y, motion: exit.motion };
      try { if (await this.travel(edge, from, { emergency: true })) return !this.hazard(); }
      finally { ex.clear(); }
      if (!this.hazard()) return !!this.stance();
    }
  }
  async travel(edge: LocoStance, from: LocoStance, { emergency = false }: { emergency?: boolean } = {}): Promise<boolean> {
    if (edge.motion === 'lower_shaft') {
      // The block receipt removed our support; let gravity lower us with
      // no movement keys. Never steer toward an unverified shaft wall.
      const { ex, t } = this, aim = center(edge), revision = ex.corrections, end = ex.now() + 1200;
      const blocked = (a: LocoVec3, b: LocoVec3) => ex.entities().blocksSweep(a, b);
      for (;;) {
        ex.guard();
        const p = this.feet;
        if (revision !== ex.corrections || ex.now() >= end || horizontal(p, aim) > 0.22 ||
            p.y < edge.y - STOP_Y || !shaftExit(t, from, blocked, edge.outlet)) return false;
        if (Math.abs(p.y - edge.y) < STOP_Y && this.entity.onGround !== false) return true;
        await ex.tick();
      }
    }
    if (!emergency && edge.motion === 'jump' && from.medium !== 'water' && !this.t.at(from).isWaterVolume &&
        edge.y - from.y > 0.6 && (edge.x !== from.x || edge.z !== from.z))
      return !(await this.stepJump(from, edge));
    const { ex, bot, t } = this, end = ex.now() + 4500, aim = edge.aim ?? center(edge), stopXz = edge.stopXz ?? STOP_XZ;
    const cellEdge = { x: Math.floor(edge.x), y: edge.y, z: Math.floor(edge.z) };
    const aquatic = wetMotion(edge.motion), escape = edge.motion === 'escape', climb = edge.motion === 'climb';
    const shallow = aquatic ? t.surfaceAt(cellEdge) : null, supported = shallow !== null;
    const descend = edge.motion === 'swim_down' || edge.motion === 'dive';
    ex.watch.pause(); const revision = ex.corrections;
    let swimPump = false;
    for (;;) {
      ex.guard();
      if (revision !== ex.corrections) return false;
      const p = this.feet, vel = this.entity.velocity ?? { x: 0, y: 0, z: 0 };
      if (!escape && !emergency && this.hazard()) return false;
      const d = Math.hypot(aim.x - p.x, aim.z - p.z), st = this.stance();
      const atHeight = !aquatic && !climb
        ? Math.abs(edge.y - p.y) < STOP_Y && this.entity.onGround !== false
        : aquatic && supported
          ? (descend
              ? Math.abs(shallow - p.y) < STOP_Y && this.entity.onGround !== false
              : (st?.y === Math.floor(edge.y) || (p.y >= shallow - STOP_Y && p.y < shallow + 1)))
          : climb && edge.y < from.y
            ? p.y <= edge.y + (t.surfaceAt(cellEdge) === edge.y ? STOP_Y : 0.25) &&
              (t.surfaceAt(cellEdge) !== edge.y || this.entity.onGround !== false)
            : (st?.y === Math.floor(edge.y) || (!descend && p.y >= edge.y && p.y < edge.y + 1));
      if (ex.now() >= end || ex.occupied(cellEdge, from) || !t.hasBodyClearance(cellEdge, edge.y) ||
        (aquatic ? !t.at(cellEdge).isWaterVolume : (!climb || !t.at(cellEdge).isClimbable) && t.surfaceAt(cellEdge) !== edge.y)) return false;
      const glide = edge.ice ? Math.hypot(vel.x, vel.z) : 0;
      if (d < stopXz && atHeight && st && glide < 0.025) {
        if (descend || climb) ex.control('sneak', false);
        return true;
      }
      const dx = aim.x - p.x, dz = aim.z - p.z, along = d > 0 ? (dx * vel.x + dz * vel.z) / d : 0;
      const coast = edge.ice ? Math.max(0, along) * 10 : 0;
      const inWaterExit = !aquatic && !descend && !climb &&
        (from.medium === 'water' || this.entity.isInWater === true || t.at(p).isWaterVolume);
      let horizontalMove = edge.motion !== 'settle' && (edge.ice ?
        d > stopXz * 0.45 && (d > coast + 0.025 || glide < 0.016) :
        d > Math.min(aquatic || inWaterExit ? 0.10 : 0.12, stopXz * 0.6) &&
        (aquatic || inWaterExit || escape || climb || edge.motion === 'jump' || d > Math.max(0, along) * 1.5 + 0.02 || Math.hypot(vel.x, vel.z) < 0.018));
      if (edge.ice && edge.motion === 'walk' && from.y === edge.y) {
        const foot = { ...p, y: edge.y }, brake = offset(foot, vel.x * 10, 0, vel.z * 10);
        const towards = offset(foot, (aim.x - p.x) * 0.35 / Math.max(d, 0.35), 0, (aim.z - p.z) * 0.35 / Math.max(d, 0.35));
        if (!groundCorridor(t, foot, brake, { allowIce: true }) ||
            !groundCorridor(t, foot, towards, { allowIce: true })) horizontalMove = false;
      }
      const sw = computeSwimControls(t, p, vel, aim, edge, from.y, {
        width: this.entity.width ?? 0.6,
        height: this.entity.height ?? 1.8,
        eyeHeight: this.entity.eyeHeight ?? 1.62,
        onGround: this.entity.onGround === true,
        isInWater: this.entity.isInWater,
        shallow,
        swimPump,
        d,
        horizontal: horizontalMove,
        aquatic,
      });
      swimPump = sw.swimPump;
      const climbOutOfWater = inWaterExit && p.y < edge.y + 0.08 && sw.ceilingClear;
      const jump = !descend && (sw.rising || climbOutOfWater || (climb && edge.y > p.y) ||
        (edge.motion === 'jump' && p.y < edge.y - 0.1) || (escape && (this.hazard() === 'lava' || p.y < edge.y - 0.08)));
      const sneak = climb && edge.y < p.y && (t.at(cellEdge).name === 'scaffolding' || t.at(cell(p)).name === 'scaffolding');
      const moving = horizontalMove || jump || descend || (aquatic && supported && !atHeight) || edge.motion === 'drop' || (climb && edge.y < p.y);
      const waypoint = aquatic ? { ...aim, y: shallow ?? edge.y + (descend ? 0.2 : 0.15) } : aim;
      const viscousEmergency = (emergency || escape) && (this.entity.isInLava || this.t.at(p).isLava || this.t.at(p).isWaterVolume);
      if (!viscousEmergency && ex.watch.sample(p, moving, waypoint, inWaterExit ? { stallThreshold: 4 } : undefined)) return false;
      if (horizontalMove) await ex.steer(new Vec3(aim.x - sw.leadX, sw.lookY, aim.z - sw.leadZ));
      if (revision !== ex.corrections) return false;
      ex.control('forward', horizontalMove); ex.control('jump', jump);
      if (climb) ex.control('sneak', sneak);
      else if (aquatic) ex.control('sneak', sw.sink);
      if (!jump && bot.jumpQueued) bot.jumpQueued = false;
      await ex.tick();
    }
  }

  canSprint(): boolean {
    const e = this.entity, bot = this.bot;
    return Boolean(this.ex.spec.allowSprint && (bot.food ?? 0) > 6 && !bot.usingHeldItem && !this.source?.session?.shieldRaised &&
      !bot.getControlState?.('sneak') && !e.isInWater && !e.isInLava && !e.isInWeb && !e.elytraFlying &&
      !readEntityStatusEffects(e.effects).blindness);
  }

  async stepJump(from: LocoStance, to: LocoStance, { stop = true, runout = false }: { stop?: boolean; runout?: boolean } = {}): Promise<string | null> {
    const { ex, bot, t } = this, { signal } = ex.ctx, revision = ex.corrections, aim = center(to);
    const pose = standing, origin = center(from);
    let interrupted: string | null = null;
    const interrupt = (reason: string) => { interrupted = reason; ex.clear(); };
    const abort = () => interrupt('interrupted');
    const check = () => {
      ex.guard();
      return interrupted || (signal?.aborted ? 'interrupted' : revision !== ex.corrections ? 'correction' : this.hazard() ? 'hazard_transition' : null);
    };
    const dx = aim.x - origin.x, dz = aim.z - origin.z, len = Math.hypot(dx, dz) || 1, ux = dx / len, uz = dz / len;
    const half = pose.width / 2 + 0.015;
    const bounds = [
      Math.floor(Math.min(origin.x, aim.x) - half),
      Math.floor(Math.min(from.y, to.y)) - 1,
      Math.floor(Math.min(origin.z, aim.z) - half),
      Math.floor(Math.max(origin.x, aim.x) + half),
      Math.floor(Math.max(from.y, to.y) + 1.252 + pose.height),
      Math.floor(Math.max(origin.z, aim.z) + half),
    ];
    let startSeq = ex.changeSeq;
    const checkEntities = () => {
      if (ex.entities().blocksSweep(this.feet, aim, pose.width, pose.height)) interrupt('blocked_entity');
    };
    const checkGeometry = () => Boolean(jumpCorridor(t.cached(), from, to, pose));
    const checkHeadroom = () => sweptBodyClear(t.cached(), { ...origin, y: from.y + 1.252 }, { ...aim, y: from.y + 1.252 }, pose);
    signal?.addEventListener('abort', abort, { once: true });
    const end = ex.now() + 2500;
    let failed = false, headroomClear = false, jamTicks = 0;
    try {
      const initialProof = jumpCorridor(t.cached(), from, to, { ...pose, blocked: (a: LocoVec3, b: LocoVec3) => ex.entities().blocksSweep(a, b, pose.width, pose.height) });
      if (!initialProof) { failed = true; return ex.entities().occupies(to, from) ? 'blocked_entity' : 'changed'; }
      headroomClear = checkHeadroom();
      ex.activeCorridor = { bounds, hit: 0, interrupt, checkEntities, checkGeometry };
      const initAlong = (this.feet.x - aim.x) * ux + (this.feet.z - aim.z) * uz;
      const initLook = (stop && this.feet.y >= to.y - 0.05 && initAlong > 0.02) ? { x: this.feet.x + ux, z: this.feet.z + uz } : aim;
      await ex.steer(new Vec3(initLook.x, this.eye().y, initLook.z));
      let issue = check();
      if (issue) { failed = true; return issue; }
      for (;;) {
        if ((issue = check())) { failed = true; return issue; }
        if (ex.corridorChanged(startSeq, bounds)) {
          if (!jumpCorridor(t.cached(), from, to, pose)) { failed = true; return 'changed'; }
          headroomClear = checkHeadroom();
          startSeq = ex.changeSeq;
        }
        const p = this.feet, v = this.entity.velocity ?? { x: 0, y: 0, z: 0 };
        const grounded = this.entity.onGround !== false, st = this.stance();
        if (ex.entities().blocksSweep(p, aim, pose.width, pose.height)) { failed = true; return 'blocked_entity'; }
        if (p.y < Math.min(from.y, to.y) - 0.5 || ex.now() >= end) { failed = true; return 'changed'; }
        const stepBoundary = horizontal(origin, aim) * 0.5;
        const along = (p.x - aim.x) * ux + (p.z - aim.z) * uz, velAlong = v.x * ux + v.z * uz;
        const lateral = Math.abs((p.x - aim.x) * (-uz) + (p.z - aim.z) * ux);
        const alignedOnTarget = st && key(st) === key(to) && (!st.recenter || (!stop && lateral <= 0.35 && -along <= stepBoundary + 0.08));
        const onTarget = alignedOnTarget && Math.abs(p.y - to.y) < STOP_Y && grounded;
        const d = horizontal(aim, p), speed = Math.hypot(v.x, v.z);
        if (onTarget && (!stop || (d < STOP_XZ && speed < 0.045))) {
          ex.control('jump', false);
          if (bot.jumpQueued) bot.jumpQueued = false;
          return null;
        }
        if (ex.watch.sample(p, true, aim)) { failed = true; return 'stuck'; }
        if (grounded && this.entity.isCollidedHorizontally && velAlong < 0.02 && p.y < to.y - 0.05) {
          if (++jamTicks >= 6) { failed = true; return 'stuck'; }
        } else jamTicks = 0;
        const openClimb = !stop && headroomClear;
        const takeoffReach = stepBoundary + 1.25;
        const leadTicks = grounded ? 2.6 : (v.y > 0.30 ? 2.1 : 1.1);
        const wallMargin = stepBoundary + (grounded ? 0.39 : 0.315);
        const nextClear = -along - Math.max(0, velAlong) * leadTicks > wallMargin;
        const sprintClear = -along - Math.max(velAlong, 0.28) * leadTicks > wallMargin;
        if (!onTarget) {
          const bleedSprint = grounded && velAlong > 0.17 && -along > stepBoundary + 0.85;
          const shouldJump = grounded && p.y < to.y - 0.05 && !bot.jumpQueued && !bot.jumpTicks && !bleedSprint && -along <= takeoffReach;
          const stairCoast = p.y < to.y - 0.05 && ((!nextClear && velAlong > 0.075) || bleedSprint);
          const sneak = p.y < to.y - 0.05 && (!nextClear || bleedSprint);
          const forward = !stop ? !stairCoast : (p.y < to.y - 0.05 || along <= 0.02);
          const back = stop && p.y >= to.y - 0.05 && along > 0.08 && velAlong > -0.05;
          const sprint = openClimb && runout && this.canSprint() && forward && !sneak && (p.y >= to.y - 0.05 || (sprintClear && !shouldJump));
          const lookPt = ((!stop && along > -0.1) || (stop && p.y >= to.y - 0.05 && (back || (along > 0.02 && !forward))))
            ? { x: p.x + ux, z: p.z + uz } : aim;
          await ex.steer(new Vec3(lookPt.x, this.eye().y, lookPt.z));
          if ((issue = check())) { failed = true; return issue; }
          ex.control('sneak', sneak); ex.control('sprint', sprint);
          ex.control('back', back); ex.control('forward', forward); ex.control('jump', shouldJump);
          if (!shouldJump && bot.jumpQueued) bot.jumpQueued = false;
        } else {
          const coast = Math.max(0, ((aim.x - p.x) * v.x + (aim.z - p.z) * v.z) / Math.max(d, 0.001)) * 2.25;
          const forward = d > 0.06 && (d > coast + 0.03 || speed < 0.015);
          const back = !forward && along > 0.08 && velAlong > -0.03;
          if (forward) await ex.steer(new Vec3(aim.x, this.eye().y, aim.z));
          else if (back) await ex.steer(new Vec3(p.x + ux, this.eye().y, p.z + uz));
          if ((issue = check())) { failed = true; return issue; }
          ex.control('jump', false);
          if (bot.jumpQueued) bot.jumpQueued = false;
          ex.control('sneak', true); ex.control('sprint', false);
          ex.control('back', back); ex.control('forward', forward);
        }
        await ex.tick();
      }
    } finally {
      ex.activeCorridor = null;
      signal?.removeEventListener('abort', abort);
      if (failed) ex.clear();
    }
  }

  // Align once. All subsequent movement, including braking, is certified and
  // issued one observed physics tick at a time. No ordinary edge recovery is
  // safe at a missed takeoff.
  async crossParkour(macro: ParkourMacroLike): Promise<string | null> {
    const { ex, bot, t } = this, { from, takeoff, landing, bounds } = macro, { signal } = ex.ctx;
    const revision = ex.corrections, startSeq = ex.changeSeq;
    let clock: (() => void) | null = null;
    const dx = landing.x - takeoff.x, dz = landing.z - takeoff.z, len = Math.hypot(dx, dz), ux = dx / len, uz = dz / len;
    const origin = center(from), lip = center(takeoff);
    const proof: ParkourSimContext = {
      bot: bot as ParkourBotLike,
      terrain: t,
      macro,
    };
    let interrupted: string | null = null, playback: ParkourPlaybackLike | null = null, cursor = 0;
    let finishParkour: ((reason: string | null) => void) | null = null;
    const interrupt = (why: string) => {
      interrupted = why;
      ex.clear();
      finishParkour?.(why);
    };
    const abort = () => interrupt('interrupted');
    const occupied = () => {
      const index = ex.entities();
      if (!index.entries.size) return false;
      if (index.blocksParkour(macro)) return true;
      let last = this.feet;
      for (let i = cursor; playback && i < playback.frames.length; i++) {
        const p = playback.frames[i].position;
        if (index.blocksSweep(last, p, this.entity.width ?? 0.6, this.entity.height ?? 1.8)) return true;
        last = p;
      }
      return false;
    };
    const checkEntities = () => { if (occupied()) interrupt('blocked_entity'); };
    const check = (): string | null => {
      ex.guard();
      if (interrupted || signal?.aborted) return interrupted ?? 'interrupted';
      if (revision !== ex.corrections) return 'correction';
      if (ex.corridorChanged(startSeq, bounds)) return 'changed';
      if (occupied()) return 'blocked_entity';
      return null;
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      clock = ex.trackParkourTicks();
      const blocked = check();
      if (blocked) return blocked;
      const verifySeq = ex.changeSeq;
      if (!this.canSprint() || !verifyParkour(t, macro, ex.spec)) return 'changed';
      // align_runup: a planner label has no trusted momentum or sub-cell
      // position. Recenter a skewed or edge-clipped approach inside the
      // certified footprint (STOP_XZ = 0.19 exceeds the 0.185 back-shoulder margin).
      const lateral = (this.feet.x - origin.x) * uz - (this.feet.z - origin.z) * ux;
      const alongFrom = (this.feet.x - origin.x) * ux + (this.feet.z - origin.z) * uz;
      if (Math.abs(lateral) > 0.1 || alongFrom < -0.15 || (key(from) === key(takeoff) && alongFrom > 0.15)) {
        const align = await this.followGround([{ ...from, stopXz: 0.14 }], from, { direct: true });
        if (!align.reached) return align.reason ?? 'changed';
      }
      ex.activeCorridor = { bounds, hit: 0, interrupt, checkEntities };
      await ex.steer(new Vec3(this.feet.x + ux, this.eye().y, this.feet.z + uz));

      // Unified synchronous tick-driven parkour state machine:
      // Mineflayer catch-up loops (e.g., Windows 62.5ms timer firing 2 ticks
      // synchronously) deliver every physicsTick through ex.onParkourTick before
      // any microtask resumes, preventing dropped frames or accidental coasting.
      const half = (this.entity.width ?? 0.6) / 2 + 0.015, height = this.entity.height ?? 1.8;
      let done = false, finalReason: string | null = 'changed', thrownErr: unknown = null, hasThrown = false;
      let resolveDone: (() => void) | null = null;
      let watchdog: ReturnType<typeof setTimeout> | null = null;
      const clearWatchdog = () => {
        if (watchdog !== null) { clearTimeout(watchdog); watchdog = null; }
      };
      const armWatchdog = () => {
        if (ex.host.sleep || done) return;
        clearWatchdog();
        watchdog = setTimeout(() => { finish('changed'); }, Math.min(250, Math.max(1, (ex.ctx.deadlineMs ?? Infinity) - ex.now())));
      };
      const finish = (reason: string | null) => {
        if (done) return;
        done = true;
        finalReason = reason;
        ex.onParkourTick = null;
        playback = null;
        cursor = 0;
        clearWatchdog();
        ex.releaseParkourMove();
        resolveDone?.();
      };
      const failErr = (err: unknown) => {
        if (done) return;
        done = true;
        thrownErr = err;
        hasThrown = true;
        ex.onParkourTick = null;
        playback = null;
        cursor = 0;
        clearWatchdog();
        ex.clear();
        resolveDone?.();
      };
      finishParkour = finish;

      let phase: 'rest' | 'run' | 'replay' | 'settle' = 'run';
      let restTicks = 0, runSteps = 0, settleTicks = 0;
      let hopped = false, paced = false;
      let replayBank = false, replayNext: 'after_hop' | 'after_approach' | 'after_flight' = 'after_flight';
      let launchTick = 0;

      const startReplay = (fl: ParkourPlaybackLike, bank: boolean, nextStage: 'after_hop' | 'after_approach' | 'after_flight') => {
        if (fl.frames.some(({ position: p }) => p.y > takeoff.y + 1.253 ||
            Math.floor(p.x - half) < bounds[0] || Math.floor(p.x + half) > bounds[3] ||
            Math.floor(p.z - half) < bounds[2] || Math.floor(p.z + half) > bounds[5] ||
            Math.floor(p.y) - 1 < bounds[1] || Math.floor(p.y + height) > bounds[4])) {
          finish('changed');
          return;
        }
        if (!fl.frames.length) {
          finish('changed');
          return;
        }
        const issue = check();
        if (issue) { finish(issue); return; }
        if (!this.canSprint()) { finish('changed'); return; }
        phase = 'replay';
        playback = fl;
        replayBank = bank;
        replayNext = nextStage;
        cursor = 0;
        launchTick = ex.tickSeq;
        ex.applyParkourControls(fl.frames[0].controls);
      };

      const stepSettle = () => {
        const vel = this.entity.velocity ?? { x: 0, y: 0, z: 0 };
        const stNow = this.stance(), spd = Math.hypot(vel.x, vel.z);
        if (stNow && key(stNow) === key(landing) && spd < 0.045) { finish(null); return; }
        if (!stNow || key(stNow) !== key(landing) || settleTicks >= 2) { finish('changed'); return; }
        const issue = check();
        if (issue) { finish(issue); return; }
        settleTicks++;
        ex.applyParkourControls({ sneak: true });
      };

      const stepRun = () => {
        const issue = check();
        if (issue) { finish(issue); return; }
        const p = this.feet, st = this.stance(), projected = (p.x - lip.x) * ux + (p.z - lip.z) * uz;
        if (!this.canSprint() || !st || !macro.runUpCells.some((c) => key(c) === key(st)) ||
            Math.abs((p.x - lip.x) * uz - (p.z - lip.z) * ux) > 0.2 || projected > 0.72) {
          finish('changed');
          return;
        }
        if (macro.kind === 'vault' && !hopped && projected >= -6 && projected <= -2) {
          const hop = forecastRunUpHop(proof) as ParkourPlaybackLike | null;
          if (hop) { startReplay(hop, false, 'after_hop'); return; }
        }
        if (projected >= -2) {
          const fl = forecastParkour(proof) as ParkourPlaybackLike | null;
          if (fl) {
            if (ex.changeSeq !== verifySeq && ex.corridorChanged(verifySeq, bounds) && !verifyParkour(t, macro, ex.spec)) {
              finish('changed');
              return;
            }
            startReplay(fl, false, 'after_flight');
            return;
          }
        }
        if (runSteps >= 36) { finish('changed'); return; }
        const accelerate = { forward: true, sprint: true };
        if (!forecastBankStep(proof, accelerate)) {
          const approach = !paced ? (forecastBankApproach(proof) as ParkourPlaybackLike | null) : null;
          if (!approach) { finish('changed'); return; }
          startReplay(approach, true, 'after_approach');
          return;
        }
        runSteps++;
        ex.applyParkourControls(accelerate);
      };

      const onTick = () => {
        if (done) return;
        try {
          ex.releaseParkourMove();
          const vel = this.entity.velocity ?? { x: 0, y: 0, z: 0 };
          if (phase === 'rest') {
            restTicks++;
            const issue = check();
            if (issue) { finish(issue); return; }
            if ((this.entity.onGround && vel.y !== 0) || restTicks >= 2) {
              phase = 'run';
              stepRun();
            } else {
              ex.applyParkourControls({});
            }
          } else if (phase === 'run') {
            stepRun();
          } else if (phase === 'replay' && playback) {
            const frame = playback.frames[cursor];
            const airborne = !replayBank && playback.landingTick != null && cursor <= playback.landingTick;
            const changed = check();
            if (changed) { finish(changed); return; }
            if (distance(this.feet, frame.position) > (airborne ? 0.10 : 0.18) ||
                (airborne && this.entity.onGround !== frame.onGround) ||
                (frame.velocity && distance(vel, frame.velocity) > (airborne ? 0.06 : 0.12)) ||
                this.entity.isInWater || this.entity.isInLava ||
                (airborne && this.entity.isCollidedHorizontally) ||
                (this.entity.isCollidedVertically && !this.entity.onGround)) {
              finish('changed');
              return;
            }
            cursor++;
            if (cursor < playback.frames.length) {
              const nextFrame = playback.frames[cursor];
              const nextAirborne = !replayBank && playback.landingTick != null && cursor <= playback.landingTick;
              if ((nextAirborne && ex.tickSeq !== launchTick + cursor) ||
                  (replayBank && nextFrame.controls.sprint && !this.canSprint())) {
                finish('changed');
                return;
              }
              ex.applyParkourControls(nextFrame.controls);
            } else {
              const completedStage = replayNext;
              playback = null;
              cursor = 0;
              if (completedStage === 'after_hop') {
                hopped = true;
                phase = 'run';
                stepRun();
              } else if (completedStage === 'after_approach') {
                paced = true;
                phase = 'run';
                stepRun();
              } else {
                phase = 'settle';
                settleTicks = 0;
                stepSettle();
              }
            }
          } else {
            stepSettle();
          }
          if (!done) armWatchdog();
        } catch (err) {
          failErr(err);
        }
      };

      const donePromise = ex.host.sleep ? null : new Promise<void>((resolve) => { resolveDone = resolve; });
      ex.onParkourTick = onTick;
      try {
        // Kick off tick 0 synchronously before waiting for the first physicsTick.
        const initVel = this.entity.velocity ?? { x: 0, y: 0, z: 0 };
        if (initVel.y === 0 && Math.hypot(initVel.x, initVel.z) < 0.005) {
          const issue = check();
          if (issue) { finish(issue); }
          else { phase = 'rest'; restTicks = 0; ex.applyParkourControls({}); }
        } else {
          phase = 'run';
          stepRun();
        }
        if (!done) {
          if (ex.host.sleep) {
            while (!done) await ex.tick();
          } else {
            armWatchdog();
            await donePromise;
          }
        }
      } catch (err) {
        failErr(err);
      } finally {
        finishParkour = null;
        ex.onParkourTick = null;
        clearWatchdog();
      }
      if (hasThrown) throw thrownErr;
      return finalReason;
    } finally {
      ex.activeCorridor = null; clock?.(); signal?.removeEventListener('abort', abort); ex.clear();
    }
  }

  // Test the actual installed physics on a copy. A candidate must return to
  // ordinary ground with enough certified run-out; this is not a gap jump.
  sprintJump(aim: LocoVec3, floor: number, pose: { width: number; height: number }): boolean {
    const { bot, t, ex } = this, p = this.feet;
    if (!ex.spec.allowSprintJump || !this.canSprint() || (typeof bot.food === 'number' && bot.food <= 8) || !bot.version || typeof bot.physics?.simulatePlayer !== 'function' || typeof bot.physics?.movementSpeedAttribute !== 'string' || !bot.inventory?.slots || !p.clone ||
        !this.entity.velocity?.clone || !this.entity.effects ||
        !this.entity.onGround || (bot.jumpTicks ?? 0) > 0 || bot.jumpQueued || horizontal(p, aim) < 4.5) return false;
    const control = { forward: true, back: false, left: false, right: false, sneak: false, sprint: true, jump: true };
    const state = new PlayerState(bot, control);
    // PlayerState aliases attributes. The installed simulator rewrites the
    // sprint modifier, so a forecast must isolate that record as well as XYZ.
    const speedKey = bot.physics.movementSpeedAttribute, speed = state.attributes?.[speedKey];
    if (speed) state.attributes = { ...state.attributes, [speedKey]: { ...speed, modifiers: (speed.modifiers ?? []).map((m) => ({ ...m })) } };
    state.yaw = angle(p, aim);
    const getBlock = (pos: LocoVec3) => bot.blockAt?.(pos, false);
    for (let i = 0; i < 16; i++) {
      const before = state.pos.clone();
      bot.physics.simulatePlayer(state, { getBlock });
      control.jump = false;
      const after = state.pos;
      if (state.isInWater || state.isInLava || state.isCollidedHorizontally ||
          (state.isCollidedVertically && !state.onGround) || after.y < floor - 0.001 ||
          ex.entities().blocksSweep(before, after, pose.width, pose.height)) return false;
      if (i > 0 && state.onGround) {
        const stop = offset(after, state.vel.x * 3, 0, state.vel.z * 3);
        const forward = (aim.x - after.x) * (aim.x - p.x) + (aim.z - after.z) * (aim.z - p.z);
        return after.y === floor && forward > 1 &&
          groundCorridor(t, after, stop, pose) && groundCorridor(t, after, aim, pose);
      }
    }
    return false;
  }

  groundSegment(edges: readonly LocoStance[], i: number, start: LocoStance, level: LocoVec3, pose: { width: number; height: number }): GroundSegmentState | { reason: string } {
    const { t, ex } = this, view = t.cached(), seq = ex.changeSeq, edge = edges[i];
    if (edge.y !== start.y) {
      const dy = edge.y - start.y, jump = dy > 0.6 && jumpCorridor(view, start, edge, pose);
      if (dy > 0.6 ? !jump : !elevationCorridor(view, start, edge, pose, ex.spec.maxDropDown)) return { reason: 'changed' };
      const crest = jump ? jump.crest : Math.max(start.y, edge.y);
      // A low tunnel may be walkable after landing but not while falling through its entrance.
      const runoutPose = { ...pose, height: pose.height + crest - edge.y };
      let j = i, shortLanding = false;
      while (j + 1 < edges.length && j < i + 3 && edges[j + 1].y === edge.y &&
          edges[j + 1].x - edges[j].x === edge.x - start.x && edges[j + 1].z - edges[j].z === edge.z - start.z) {
        if (!groundCorridor(view, aimAt(edge), aimAt(edges[j + 1]), runoutPose)) { shortLanding = true; break; }
        j++;
      }
      return {
        elevated: true,
        motion: edge.motion ?? groundMotion(edge.y - start.y),
        j,
        aim: aimAt(edges[j]),
        heading: angle(aimAt(start), aimAt(edge)),
        runoutPose,
        shortLanding,
        seq,
      };
    }
    let segment: GroundSegmentState | undefined;
    for (let j = i; j < Math.min(edges.length, i + 8); j++) {
      const aim = aimAt(edges[j]);
      if (edges[j].y !== start.y || (j > i && !smooth(j === i + 1 ? start : edges[j - 2], edges[j - 1], edges[j])) ||
          horizontal(level, aim) > 6 || !groundCorridor(view, level, aim, pose)) break;
      if (ex.entities().blocksSweep(level, aim, pose.width, pose.height)) return segment ?? { reason: 'blocked_entity' };
      segment = { aim, j, heading: angle(level, aim), seq };
    }
    return segment ?? { reason: 'changed' };
  }

  // A segment is either a certified single-plane shortcut, or one change of
  // elevation with straight, dry landing room. Both use the same input lease.
  async followGround(
    edges: LocoStance[],
    from: LocoStance,
    {
      direct = false,
      takeContinuation,
      hasPendingContinuation,
      shouldClearAfter,
      onApproachingEnd,
      arrived,
    }: {
      direct?: boolean;
      takeContinuation?: (tail: LocoStance, accept: (next: LocoStance) => boolean) => readonly LocoStance[] | null | undefined;
      hasPendingContinuation?: () => boolean;
      shouldClearAfter?: () => boolean;
      onApproachingEnd?: () => void;
      arrived?: (stance: LocoStance) => boolean;
    } = {}
  ): Promise<{ reached?: boolean; reason?: string; index?: number }> {
    const { ex, t } = this, revision = ex.corrections, { signal } = ex.ctx;
    const pose = { width: this.entity.width ?? 0.6, height: this.entity.height ?? 1.8 };
    const origin = (k: number) => (k ? edges[k - 1] : from);
    const clearEdge = (a: LocoStance, b: LocoStance, view: LocoTerrainLike = t) =>
      a.y === b.y ? groundCorridor(view, aimAt(a), aimAt(b), pose) : elevationCorridor(view, a, b, pose, ex.spec.maxDropDown);
    const abort = () => ex.clear();
    let i = 0, segment: GroundSegmentState | null = null, airborne = false, lastJump = -Infinity, tailCommitted = false, jamTicks = 0;
    let jamStart: LocoVec3 | null = null;
    let entityYieldTicks = 0;
    let reachedOk = false;
    let approachedEnd = false;
    let end = ex.now() + Math.max(4500, edges.length * 700);
    const fail = (reason: string) => ({ reason, index: i });
    ex.watch.pause();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      while (i < edges.length) {
        if (signal?.aborted) return fail('interrupted');
        ex.guard();
        if (revision !== ex.corrections) return fail('correction');
        if (this.hazard()) return fail('hazard_transition');
        const p = this.feet, v = this.entity.velocity ?? { x: 0, y: 0, z: 0 }, speed = Math.hypot(v.x, v.z);
        if (direct && arrived && this.entity.onGround !== false) {
          const curSt = this.stance();
          if (curSt && arrived(curSt)) { reachedOk = true; return { reached: true }; }
        }
        const brake = offset(p, v.x * 2.5, 0, v.z * 2.5);
        const tail = edges.at(-1);
        const remainingEdges = edges.length - i;
        if (takeContinuation && !tailCommitted && tail && remainingEdges <= 6) {
          const prevOrigin = origin(edges.length - 1);
          const more = takeContinuation(tail, (next) => {
            const turn = Math.abs(between(angle(aimAt(prevOrigin), aimAt(tail)), angle(aimAt(tail), aimAt(next))));
            const gentle = turn <= 1.15 && (turn <= 0.9 || (prevOrigin.y === tail.y && tail.y === next.y &&
              groundCorridor(t, aimAt(prevOrigin), aimAt(next), pose)));
            return gentle && clearEdge(tail, next) && !ex.occupied(next, tail);
          });
          if (more?.length) {
            if (segment && segment.j === edges.length - 1) segment = null;
            edges.push(...more); end += more.length * 700;
            approachedEnd = false;
          }
        }
        if (onApproachingEnd && !approachedEnd && edges.length - i <= 2 && this.entity.onGround !== false) {
          approachedEnd = true;
          try { onApproachingEnd(); } catch {}
        }
        const start = origin(i), edge = edges[i], floor = start.y;
        const level = { x: p.x, y: floor, z: p.z };
        if (airborne && this.entity.onGround) airborne = false;
        if (segment && ex.changeSeq !== segment.seq) {
          if (ex.corridorChanged(segment.seq, ex.activeCorridor?.bounds)) {
            const clear = segment.elevated ? clearEdge(start, edge) && (segment.j === i ||
              groundCorridor(t, aimAt(edge), segment.aim, segment.runoutPose)) : groundCorridor(t, level, segment.aim, pose);
            if (!clear) return fail('changed');
          }
          segment.seq = ex.changeSeq;
        }
        if (!segment) {
          const computed = this.groundSegment(edges, i, start, level, pose);
          if ('reason' in computed && computed.reason) {
            if (
              computed.reason === 'blocked_entity' &&
              entityYieldTicks < 12 &&
              ex.entities().isBlockedOnlyByPassive?.(level, aimAt(edge), pose.width, pose.height)
            ) {
              entityYieldTicks++;
              end += 50;
              ex.watch.pause();
              ex.control('forward', false);
              ex.control('sprint', false);
              ex.control('jump', false);
              await ex.tick();
              continue;
            }
            return fail(computed.reason);
          }
          segment = computed as GroundSegmentState;
        }
        const { aim, j, elevated } = segment, d = horizontal(p, aim), terminal = j === edges.length - 1;
        const next = edges[j + 1], after = edges[j + 2], corner = edges[j], nextAim = next ? aimAt(next) : undefined;
        const bend = next && nextAim ? Math.abs(between(segment.heading, angle(aim, nextAim))) : 0;
        const bend2 = next && nextAim && after && after.y === next.y ? Math.abs(between(angle(aim, nextAim), angle(nextAim, aimAt(after)))) : 0;
        const turnAngle = Math.max(bend, bend2 * 0.65);
        const baseRef = elevated ? aimAt(edge) : level;
        const nextClear = next && nextAim ? (next.y !== corner.y ? clearEdge(corner, next) :
          groundCorridor(t, baseRef, nextAim, pose) && !ex.entities().blocksSweep(baseRef, nextAim, pose.width, pose.height)) : false;
        let cornerClear = false;
        if (next && nextAim) {
          if (next.y === corner.y) {
            if (segment.cornerSeq !== ex.changeSeq) {
              segment.cornerSeq = ex.changeSeq;
              segment.cornerGeomClear = groundCorridor(t, aim, nextAim, pose);
              segment.tightHeadroom = t.obstacles(t.bodyBoxAt(offset(aim, 0, 0.4, 0), pose.width, pose.height)).length > 0;
            }
            cornerClear = Boolean(segment.cornerGeomClear) && !ex.entities().blocksSweep(aim, nextAim, pose.width, pose.height);
          } else {
            cornerClear = clearEdge(corner, next);
          }
        }
        const sharpTurn = Boolean(next && (segment.shortLanding || corner.stopXz != null || ex.occupied(next, corner) ||
          !cornerClear || bend > 1.75 || (next.y < corner.y - 1.25 && bend > 0.85)));
        const suppressTerminalBrake = Boolean(
          terminal &&
          !sharpTurn &&
          !elevated &&
          d > 0.45 &&
          hasPendingContinuation?.() &&
          groundCorridor(t, level, { ...brake, y: floor }, pose),
        );
        const stop = (terminal && !suppressTerminalBrake) || sharpTurn, stopXz = corner.stopXz ?? STOP_XZ;
        const along = ((aim.x - p.x) * v.x + (aim.z - p.z) * v.z) / Math.max(d, 0.001);
        const coast = Math.max(0, along) * 2.25, grounded = this.entity.onGround !== false;
        const st = this.stance(), inCell = Boolean(st && key(st) === key(corner));
        let forward: boolean, sprint: boolean, launch = false, back = false, sneak = false, steerAim = aim;
        if (elevated) {
          if (segment.motion === 'jump') {
            const crestDropTurn = j === i && Boolean(next && next.y < corner.y - 0.6 && bend > 0.85);
            const reason = await this.stepJump(start, edge, { stop: (stop || crestDropTurn) && j === i, runout: j > i });
            if (reason) return fail(reason);
            i++; segment = null; jamTicks = 0; jamStart = null; continue;
          }
          const landing = aimAt(edge), dy = edge.y - floor;
          const landed = grounded && Math.abs(p.y - edge.y) < 0.025;
          const delta = between(angle(p, aim), this.entity.yaw ?? 0);
          const descendingStairs = !stop && j === i && dy < 0 && bend < 0.1 && Boolean(next && next.y < edge.y);
          // Contact with a descending tread can be under the back of the foot:
          // the centre is already over the next (lower) cell. Height alone is
          // insufficient; the footprint must still overlap the verified tread.
          if (landed && descendingStairs && (p.x - landing.x) * (edge.x - start.x) + (p.z - landing.z) * (edge.z - start.z) >= 0 &&
              footprintSupports(t, p, pose).some((s) => key(s.stand) === key(edge))) { i++; segment = null; jamTicks = 0; jamStart = null; continue; }
          if (landed && st) {
            // A falling body may touch down a cell into its verified run-out.
            let k = i;
            while (k < j && key(edges[k]) !== key(st)) k++;
            // A step-up can lift the feet while their trailing half is still
            // over the lower slab. Hand back to the plane only on full support.
            if ((k < j && groundCorridor(t, p, aim, pose)) || (inCell && !stop && (d < 0.48 || Boolean(next && next.y > edge.y)))) {
              i = k + 1; segment = null; jamTicks = 0; jamStart = null; continue;
            }
            if (inCell && d < stopXz && (!stop || (!st.recenter && speed < 0.045))) { i = j + 1; segment = null; jamTicks = 0; jamStart = null; continue; }
          }
          if (p.y < Math.min(edge.y, floor) - STOP_Y || p.y > Math.max(edge.y, floor) + STOP_Y ||
              t.surfaceAt(edge) !== edge.y) return fail('changed');
          const entities = ex.entities();
          if (entities.blocksSweep(p, aim, pose.width, pose.height) ||
              entities.blocksSweep(landing, aim, pose.width, segment.runoutPose?.height ?? pose.height)) return fail('blocked_entity');
          // Limit drift on a short terminal landing. Air friction alone takes
          // much longer than ground friction to arrest a three-block descent.
          const room = stop ? d : Infinity;
          const fallTicks = dy < 0 && !landed ? Math.ceil(Math.sqrt(Math.max(0, p.y - edge.y) * 25)) + 2 : 0;
          back = !grounded && fallTicks > 0 && along * fallTicks > room + 0.06 && Math.abs(delta) < 0.6;
          const settleRadius = stop ? Math.min(stopXz * 0.85, Math.max(0.035, stopXz * 0.65)) : Math.min(0.035, stopXz * 0.55);
          forward = !stop || ((d > settleRadius || !inCell) &&
            (d > Math.max(coast, along * fallTicks) + 0.04 || speed < 0.018));
          if (terminal && (back || (inCell && d <= stopXz && speed < 0.045))) tailCommitted = true;
          sprint = !direct && this.canSprint() && forward && Math.abs(delta) < 0.35 && (!stop || d > 2);
          // On descending stairs steer through the landing, not back at its
          // centre when the falling body's footprint has already crossed it.
          if (!stop && j === i && dy < -0.6 && bend < 0.1 && next && next.y !== edge.y) {
            const exit = descendingStairs ? 0.35 : 0.14;
            steerAim = offset(aim, (edge.x - start.x) * exit, 0, (edge.z - start.z) * exit);
            sprint = false;
            const limit = (descendingStairs ? 0.55 : 0.34) / Math.max(1, fallTicks);
            if (grounded && !landed) forward = speed < Math.max(0.09, limit);
            if (!descendingStairs && !grounded && fallTicks > 0) {
              const remaining = (aim.x - p.x) * (edge.x - start.x) + (aim.z - p.z) * (edge.z - start.z);
              // Leave room for the next takeoff instead of running into its
              // face. Gravity must bring us to this tread before another jump.
              back = speed * fallTicks > remaining + 0.05 && speed > 0.03;
              forward = !back; sneak = true;
            } else sneak = !grounded && speed > limit;
          }
        } else {
          if (Math.abs(p.y - floor) > STOP_Y && !airborne) return fail('changed');
          const nextRise = !stop && bend < 0.1 && Boolean(next && next.y > floor + 0.6);
          const nextDrop = !stop && bend < 0.1 && Boolean(next && next.y < floor - 0.6);
          const tightCorner = !stop && Boolean(next) && turnAngle > 1.1 && !nextClear;
          const radius = stop ? stopXz : nextRise ? 0.95 : nextDrop ? 0.36 : (nextClear ? (next && next.y > floor + 0.6 && bend > 0.45 ? 0.26 : bend <= 0.75 ? 0.50 : bend <= 1.0 ? 0.45 : 0.35) : 0.29);
          const clearTransition = stop ? (!st?.recenter && inCell && speed < 0.045) :
            (nextRise || nextDrop || nextClear || !bend || Boolean(nextAim && groundCorridor(t, p, nextAim, pose)) || (inCell && d < 0.22 && (!tightCorner || speed <= 0.10)));
          if (!airborne && d < radius && st && clearTransition) {
            i = j + 1; segment = null; jamTicks = 0; jamStart = null; continue;
          }
          const ahead = d > 1.6 ? offset(level, (aim.x - p.x) * 1.6 / d, 0, (aim.z - p.z) * 1.6 / d) : aim;
          if (!groundCorridor(t, level, ahead, pose)) return fail('changed');
          const ents = ex.entities();
          if (ents.blocksSweep(level, ahead, pose.width, pose.height)) {
            const passiveOnly = ents.isBlockedOnlyByPassive?.(level, ahead, pose.width, pose.height) ?? false;
            if (!passiveOnly || entityYieldTicks >= 12) return fail('blocked_entity');
            entityYieldTicks++;
            end += 50;
            // After brief yield (300ms), try gentle lateral sidestep around passive animal/player if corridor is clear
            let sidestepped = false;
            if (entityYieldTicks >= 6 && d > 0.25) {
              const ux = (aim.x - p.x) / d;
              const uz = (aim.z - p.z) / d;
              for (const side of [0.65, -0.65]) {
                const cand = { x: p.x + ux * 0.7 - uz * side, y: floor, z: p.z + uz * 0.7 + ux * side };
                if (groundCorridor(t, level, cand, pose) && !ents.blocksSweep(level, cand, pose.width, pose.height)) {
                  steerAim = cand;
                  sidestepped = true;
                  break;
                }
              }
            }
            if (!sidestepped) {
              ex.watch.pause();
              ex.control('forward', false);
              ex.control('sprint', false);
              ex.control('jump', false);
              await ex.tick();
              continue;
            }
          } else {
            entityYieldTicks = 0;
          }
          if (airborne && !sweptBodyClear(t, p, offset(p, v.x, Math.max(floor - p.y, v.y), v.z), { ...pose, dry: true }))
            return fail('changed');
          let speedCap = Infinity;
          if (!stop && next && nextAim) {
            if (turnAngle > 1.1) speedCap = !nextClear && d < 1.25 ? 0.085 : d < 1.0 ? (next.y !== floor ? 0.16 : 0.205) : Infinity;
            else if (turnAngle > 0.45) {
              const tightHeadroom = next.y === corner.y && segment.cornerSeq === ex.changeSeq
                ? segment.tightHeadroom
                : t.obstacles(t.bodyBoxAt(offset(aim, 0, 0.4, 0), pose.width, pose.height)).length > 0;
              if ((!nextClear || tightHeadroom || next.y !== floor) && d < 1.0) speedCap = tightHeadroom ? 0.19 : next.y !== floor ? 0.19 : 0.205;
            }
            if (next.y === floor && bend > 0.15 && nextClear && d < 0.95) {
              const blend = Math.min(0.65, Math.max(0, (0.95 - d) / 0.7));
              const cand = { x: aim.x + (nextAim.x - aim.x) * blend, y: aim.y, z: aim.z + (nextAim.z - aim.z) * blend };
              if (groundCorridor(t, level, cand, pose) && !ex.entities().blocksSweep(level, cand, pose.width, pose.height))
                steerAim = cand;
            }
          }
          const delta = between(angle(p, steerAim), this.entity.yaw ?? 0);
          const settleRadius = stop ? Math.min(stopXz * 0.85, Math.max(0.035, stopXz * 0.65)) : Math.min(0.035, stopXz * 0.55);
          forward = airborne || ((!inCell || d > settleRadius) &&
            (!stop || d > coast + 0.04 || speed < 0.018) && (Math.abs(delta) < 0.95 || speed < 0.08));
          const brakeUnsafe = !groundCorridor(t, level, { ...brake, y: floor }, pose) &&
            !(next && !stop && (next.y !== floor || nextClear) && d < 0.85);
          if (brakeUnsafe) {
            if (airborne) return fail('changed');
            forward = false;
          }
          if (!stop && speed > speedCap && d < 1.1) forward = false;
          if (terminal && inCell && d <= stopXz && speed < 0.045) tailCommitted = true;
          sprint = !direct && this.canSprint() && forward && (!stop || d > Math.max(1.25, coast + 1)) &&
            Math.abs(delta) < 0.35 && speedCap > 0.22 && (!next || turnAngle <= 1.1 || d > 1.35);
          launch = !airborne && sprint && speed > 0.09 && ex.now() - lastJump >= 500 && this.sprintJump(aim, floor, pose);
          if (launch) { airborne = true; lastJump = ex.now(); }
          sprint ||= airborne && this.canSprint();
        }
        if (forward && !launch && grounded && this.entity.isCollidedHorizontally && speed < 0.025) {
          if (!jamTicks) jamStart = { ...p };
          jamTicks++;
          if (jamTicks >= 6 && jamStart && distance(p, jamStart) < 0.05) {
            return fail('stuck');
          }
        } else { jamTicks = 0; jamStart = null; }
        if (ex.now() >= end || ex.watch.sample(p, forward || back || launch || !grounded, aim)) return fail('stuck');
        const crest = airborne ? floor + 1.252 : floor;
        const bounds = corridorBounds(level, aim, brake, pose.height, pose.width, crest);
        ex.activeCorridor = { bounds, hit: 0 };
        const seq = ex.changeSeq;
        if ((forward || back) && (!airborne || elevated)) await ex.steer(new Vec3(steerAim.x, this.eye().y, steerAim.z));
        if (signal?.aborted) return fail('interrupted');
        ex.guard();
        if (revision !== ex.corrections) return fail('correction');
        if (seq !== ex.changeSeq && ex.corridorChanged(seq, bounds)) continue;
        const sculkQuiet = !direct && !airborne && grounded && nearSculkSensor(t, p);
        if (sculkQuiet) { sneak = true; sprint = false; launch = false; }
        ex.control('sneak', sneak); ex.control('sprint', sprint); ex.control('back', back);
        ex.control('forward', forward); ex.control('jump', launch);
        if (!launch && this.bot.jumpQueued) this.bot.jumpQueued = false;
        await ex.tick();
      }
      reachedOk = true;
      return { reached: true };
    } finally {
      ex.activeCorridor = null;
      signal?.removeEventListener('abort', abort);
      if (!reachedOk || (shouldClearAfter ? shouldClearAfter() : true)) {
        ex.clear();
      }
    }
  }
}
