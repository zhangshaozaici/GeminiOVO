import { Vec3 } from 'vec3';
import { isWaterloggedState, normalizeBlockName } from '../../contracts/index.js';
import { cell, key, offset } from './terrain.js';
import { STOP_XZ, STOP_Y } from './work-geometry.js';
import { corridorBounds, eligibleContinuousWater, sweptBodyClear, waterCorridor } from './corridor.js';
import { stanceCenter } from './stance-graph.js';
import type { NavEdgeLike, StancePos, TerrainCellDesc, TerrainViewLike, Vec3Like } from './types.js';

export interface UnderwaterBreathBlockLike {
  name?: string;
  loaded?: boolean;
  fenced?: boolean;
  properties?: Record<string, unknown> | null;
}

export interface MagmaHazardTerrainLike {
  at?: (pos: Vec3Like) => UnderwaterBreathBlockLike | null | undefined;
}

/**
 * Recognizes vanilla MC 1.20.1 Java underwater breathable pocket blocks:
 * bubble columns (soul_sand upward or magma_block downward) and non-waterlogged doors/signs/sugar_cane.
 */
export function classifyUnderwaterBreathBlock(block: UnderwaterBreathBlockLike | null | undefined) {
  if (!block || block.loaded === false || block.fenced) return null;
  const name = normalizeBlockName(block.name);
  if (!name) return null;
  if (name === 'bubble_column') {
    const drag = block.properties?.drag === true || block.properties?.drag === 'true';
    return { kind: 'bubble_column', dragDown: drag, requiresSneak: drag };
  }
  if (isWaterloggedState(block)) return null;
  if (name.endsWith('_door') || name === 'iron_door') {
    return { kind: 'underwater_door', dragDown: false, requiresSneak: false };
  }
  if (name === 'sugar_cane') {
    return { kind: 'underwater_pocket', dragDown: false, requiresSneak: false };
  }
  return null;
}

/**
 * Checks whether standing/hovering at `pos` touches a magma_block (requiring sneak to prevent burn damage).
 */
export function isMagmaColumnHazard(terrain: MagmaHazardTerrainLike | null | undefined, pos: Vec3Like | null | undefined): boolean {
  if (!terrain || !pos) return false;
  const p = cell(pos);
  const at = terrain.at?.(p);
  const below = terrain.at?.(offset(p, 0, -1, 0));
  const below2 = terrain.at?.(offset(p, 0, -2, 0));
  if (at?.name === 'magma_block' || below?.name === 'magma_block') return true;
  if (at?.name === 'bubble_column' && (at.properties?.drag === true || at.properties?.drag === 'true' || below?.name === 'magma_block' || below2?.name === 'magma_block')) {
    return true;
  }
  return false;
}

export type SwimVec3Like = Vec3Like;
export type SwimBlockLike = TerrainCellDesc;
export type SwimTerrainLike = TerrainViewLike;

export interface SwimEdgeLike extends StancePos {
  from?: StancePos | null;
  motion?: string;
  aim?: SwimVec3Like;
  stopXz?: number;
  toBreak?: readonly unknown[];
  toPlace?: readonly unknown[];
  toUse?: readonly unknown[];
  bridge?: unknown;
  occupied?: boolean;
}

export interface ComputeSwimControlsOptions {
  width?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  isInWater?: boolean;
  shallow?: number | null;
  swimPump?: boolean;
  d: number;
  horizontal?: boolean;
  aquatic?: boolean;
}

export interface TreadMotionLike {
  t: SwimTerrainLike;
  entity: { velocity?: SwimVec3Like | null };
  feet: SwimVec3Like;
  bot: { jumpQueued?: boolean };
  ex: {
    now?: () => number;
    ctx?: { deadlineMs?: number } | null;
    guard?: () => void;
    control: (name: string, active: boolean) => void;
    tick: () => Promise<unknown>;
    clear?: (opts?: { keepWaterBuoyancy?: boolean; descend?: boolean }) => void;
  };
  waterCell: () => SwimVec3Like | null;
  eye: () => SwimVec3Like;
  oxygenLevel: () => number | undefined;
  airSupply?: () => number | null | undefined;
  stance: () => SwimEdgeLike | null;
  travel: (edge: SwimEdgeLike, from: SwimEdgeLike, opts: { emergency: boolean }) => Promise<unknown>;
  drowningPaths: () => { air: Array<{ motion?: string; route?: SwimEdgeLike[] }> };
}

export interface TreadWaterSurfaceOptions {
  requiresSneak?: boolean;
  isStableWaterExit: (
    t: SwimTerrainLike,
    entity: TreadMotionLike['entity'],
    motion: TreadMotionLike,
    opts: { dryOnly: boolean }
  ) => boolean;
}

export interface WaterFollowExecutorLike {
  pendingWrite?: unknown;
  t: SwimTerrainLike;
  bot: {
    entity: {
      width?: number;
      height?: number;
      eyeHeight?: number;
      onGround?: boolean;
      isInWater?: boolean;
      velocity?: SwimVec3Like | null;
    };
    jumpQueued?: boolean;
  };
  ctx: { signal?: AbortSignal };
  corrections: number;
  changeSeq: number;
  spec: { allowWater?: boolean };
  activeCorridor: { bounds: readonly number[]; hit: number } | null;
  motion: { hazard: () => unknown };
  watch: {
    pause: () => void;
    sample: (pos: SwimVec3Like, moving: boolean, waypoint: SwimVec3Like) => boolean;
  };
  now: () => number;
  clear: (opts?: { keepWaterBuoyancy?: boolean; descend?: boolean }) => void;
  guard: () => void;
  pose: () => SwimVec3Like | null;
  stance: () => SwimEdgeLike | null;
  occupied: (next: SwimEdgeLike, from: SwimEdgeLike) => boolean;
  corridorChanged: (seq: number, bounds: readonly number[] | undefined) => boolean;
  entities: () => { blocksSweep: (from: SwimVec3Like, to: SwimVec3Like, width: number, height: number) => boolean };
  steer: (pos: Vec3) => Promise<unknown>;
  control: (name: string, active: boolean) => void;
  tick: () => Promise<unknown>;
}

export interface FollowWaterOptions {
  takeContinuation?: (tail: SwimEdgeLike, accept: (next: SwimEdgeLike) => boolean) => readonly SwimEdgeLike[] | null | undefined;
  clearAfter?: boolean;
  keepWaterBuoyancy?: boolean;
  onPendingWrite?: (reason: string) => void;
}

export function hasClearWaterColumnToAir(
  t: Pick<SwimTerrainLike, 'at' | 'breathable'> & Partial<Pick<SwimTerrainLike, 'obstacles' | 'bodyBoxAt'>>,
  feet: SwimVec3Like | null | undefined,
  { width = 0.6, height = 1.8, maxHeight = 16 }: { width?: number; height?: number; maxHeight?: number } = {},
): { clear: boolean; surfaceY: number | null } {
  if (!feet) return { clear: false, surfaceY: null };
  const c = cell(feet);
  const below = offset(c, 0, -1, 0);
  const startCell = t.at(c).isWaterVolume
    ? c
    : (feet.y - c.y < 0.25 && t.at(below).isWaterVolume ? below : null);
  if (!startCell) return { clear: false, surfaceY: null };
  if (isMagmaColumnHazard(t, startCell)) return { clear: false, surfaceY: null };
  const hasBoxCheck = typeof t.obstacles === 'function' && typeof t.bodyBoxAt === 'function';
  for (let dy = 1; dy <= maxHeight; dy++) {
    const cy = startCell.y + dy;
    const p = { x: startCell.x, y: cy, z: startCell.z };
    const b = t.at(p);
    if (!b || !b.loaded || b.fenced || b.isLava || b.isHazard) return { clear: false, surfaceY: null };
    if (b.isWaterVolume) {
      if (b.name === 'bubble_column' && (b.properties?.drag === true || b.properties?.drag === 'true')) {
        return { clear: false, surfaceY: null };
      }
      if (b.shapes && b.shapes.length > 0) return { clear: false, surfaceY: null };
      if (hasBoxCheck && t.obstacles!(t.bodyBoxAt!({ x: feet.x, y: cy, z: feet.z }, width, height)).length > 0) {
        return { clear: false, surfaceY: null };
      }
      continue;
    }
    if (b.shapes && b.shapes.length > 0) return { clear: false, surfaceY: null };
    if (!t.breathable({ x: feet.x, y: cy + 0.5, z: feet.z })) return { clear: false, surfaceY: null };
    const surfaceY = cy - 1;
    if (hasBoxCheck && t.obstacles!(t.bodyBoxAt!({ x: feet.x, y: surfaceY + 0.25, z: feet.z }, width, height)).length > 0) {
      return { clear: false, surfaceY: null };
    }
    return { clear: true, surfaceY };
  }
  return { clear: false, surfaceY: null };
}

export function computeSwimControls(
  t: SwimTerrainLike,
  p: SwimVec3Like,
  vel: SwimVec3Like,
  aim: SwimVec3Like,
  edge: SwimEdgeLike,
  startY: number,
  { width = .6, height = 1.8, eyeHeight = 1.62, onGround = false, isInWater = false, shallow = null, swimPump = false, d, horizontal = true, aquatic = true }: ComputeSwimControlsOptions
) {
  const supported = shallow !== null, descend = edge.motion === 'swim_down' || edge.motion === 'dive';
  const wading = supported && Math.abs(edge.y - startY) < .09 && onGround === true;
  const ceilingPad = Math.max(.251, Math.max(0, vel.y) * 2.5 + .14);
  const ceilingClear = !t.obstacles(t.bodyBoxAt(offset(p, 0, ceilingPad, 0), width, height)).length;
  const ceilingTight = aquatic && !supported && edge.motion === 'swim_horiz' &&
    t.obstacles(t.bodyBoxAt({ x: p.x, y: edge.y + .25, z: p.z }, width, height)).length > 0;
  const nextPump = ceilingTight ? (p.y <= edge.y - .55 ? true : (p.y >= edge.y || !ceilingClear ? false : swimPump)) : false;
  const horizCeilingClear = !aquatic || edge.motion !== 'swim_horiz' || supported ||
    !t.obstacles(t.bodyBoxAt(offset(aim, 0, Math.max(p.y, edge.y) - aim.y + ceilingPad, 0), width, height)).length;
  const aboveEdge = t.at({ x: Math.floor(edge.x), y: Math.floor(edge.y) + 1, z: Math.floor(edge.z) });
  const surfaceTarget = !aboveEdge.isWaterVolume;
  const floatBias = surfaceTarget ? 0.35 : 0.18;
  const rising = aquatic && !wading && ceilingClear && (
    edge.motion === 'swim_up' ? p.y < edge.y + (supported && onGround && d < STOP_XZ ? -.08 : floatBias) :
    edge.motion === 'swim_horiz' && (ceilingTight
      ? nextPump
      : p.y < edge.y + (supported && onGround && d < STOP_XZ ? -.08 : (horizCeilingClear ? floatBias : -.06)) && (horizCeilingClear || p.y < edge.y - .06)));
  const targetWaterY = shallow ?? edge.y;
  const inWaterNow = Boolean(isInWater || t.at(p).isWaterVolume);
  const sink = descend && inWaterNow && (!supported || p.y > targetWaterY + .05) && p.y > targetWaterY + .08 &&
    (d <= .45 || !horizontal || p.y > targetWaterY + .35);
  let leadX = aquatic ? vel.x * 2 : 0, leadZ = aquatic ? vel.z * 2 : 0;
  if (aquatic) {
    const lMag = Math.hypot(leadX, leadZ), maxLead = d * .5;
    if (lMag > maxLead && lMag > 0) { const s = maxLead / lMag; leadX *= s; leadZ *= s; }
  }
  const eyeY = p.y + eyeHeight;
  const lookY = descend ? Math.min(eyeY, targetWaterY + eyeHeight * .5) : eyeY;
  return { ceilingClear, swimPump: nextPump, rising, sink, leadX, leadZ, lookY, descend };
}

/**
 * Shared water treading helper extracted from Locomotion.
 * Handles magma bubble-column sneaking and lateral escape toward nearby dry banks.
 */
export async function treadWaterSurface(
  motion: TreadMotionLike,
  endMs: number | undefined,
  { requiresSneak = false, isStableWaterExit }: TreadWaterSurfaceOptions
) {
  const now = () => (typeof motion.ex?.now === 'function' ? motion.ex.now() : performance.now());
  const deadline = endMs ?? (motion.ex?.ctx?.deadlineMs ?? now() + 4000);
  let breathableTicks = 0;
  let keepBuoyancyOnExit = false;
  try {
    motion.ex.guard?.();
    while (now() < deadline && motion.waterCell() && !isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true })) {
      motion.ex.guard?.();
      const eyeBreathablePre = motion.t.breathable(motion.eye());
      const oxPre = motion.oxygenLevel();
      const airPre = motion.airSupply?.() ?? (typeof oxPre === 'number' && Number.isFinite(oxPre) ? oxPre * 15 : null);
      const airLowAtSurface = eyeBreathablePre && (airPre != null ? airPre < 280 : (oxPre == null || oxPre < 19));
      const dry = airLowAtSurface ? undefined : motion.drowningPaths().air.find((p) => p.motion === 'escape' || p.route?.at(-1)?.motion === 'escape');
      if (dry?.route?.length) {
        for (const edge of dry.route) {
          const from = motion.stance();
          if (!from || !(await motion.travel(edge, from, { emergency: true }))) break;
          if (isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true })) {
            return { recovered: true, escapedDry: true };
          }
        }
        if (isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true })) {
          return { recovered: true, escapedDry: true };
        }
      }
      const wc = motion.waterCell();
      if (!wc) break;
      const surfaceY = motion.t.waterSurface(wc) ?? (wc.y + 0.88);
      const eyeBreathable = motion.t.breathable(motion.eye());
      const vy = motion.entity.velocity?.y ?? 0;
      const onMagmaCol = Boolean(
        requiresSneak ||
        (motion.t.at(wc).name === 'bubble_column' &&
          (motion.t.at(wc).properties?.drag === true || motion.t.at(offset(wc, 0, -1, 0)).name === 'magma_block'))
      );
      for (const k of ['forward', 'back', 'left', 'right', 'sprint']) motion.ex.control(k, false);
      motion.ex.control('sneak', onMagmaCol);
      const holdJump = !onMagmaCol && (!eyeBreathable || motion.feet.y < surfaceY - 0.65 || vy < -0.02);
      motion.ex.control('jump', holdJump);
      if (!holdJump && motion.bot.jumpQueued) motion.bot.jumpQueued = false;
      await motion.ex.tick();
      const eyeOk = motion.t.breathable(motion.eye());
      const vyAfter = motion.entity.velocity?.y ?? 0;
      if (eyeOk && vyAfter >= -0.02) breathableTicks++;
      else breathableTicks = 0;
      const ox = motion.oxygenLevel();
      if (eyeOk && vyAfter >= -0.02 && (typeof ox === 'number' && Number.isFinite(ox) ? ox >= 20 : breathableTicks >= 15)) {
        keepBuoyancyOnExit = !onMagmaCol && !isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true });
        return { recovered: true, escapedDry: false };
      }
    }
    keepBuoyancyOnExit = !requiresSneak &&
      !isMagmaColumnHazard(motion.t, motion.waterCell()) &&
      Boolean(motion.waterCell()) &&
      !isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true });
    return { recovered: false, escapedDry: isStableWaterExit(motion.t, motion.entity, motion, { dryOnly: true }) };
  } finally {
    motion.ex.clear?.(keepBuoyancyOnExit ? { keepWaterBuoyancy: true, descend: false } : undefined);
  }
}

/**
 * Continuous aquatic path follower extracted from Executor.
 */
export async function followWater(
  ex: WaterFollowExecutorLike,
  edges: readonly SwimEdgeLike[],
  from: SwimEdgeLike,
  { takeContinuation, clearAfter = true, keepWaterBuoyancy = false, onPendingWrite }: FollowWaterOptions = {}
): Promise<{ reached?: boolean; reason?: string; index?: number }> {
  if (ex.pendingWrite) {
    if (onPendingWrite) onPendingWrite('unconfirmed_edit');
    else throw new Error('unconfirmed_edit');
  }
  const t = ex.t, bot = ex.bot, { signal } = ex.ctx, revision = ex.corrections;
  const pose = { width: bot.entity.width ?? .6, height: bot.entity.height ?? 1.8 };
  const bodyPose = { ...pose, pad: 0 };
  const chain = [...edges];
  const aimAt = (e: SwimEdgeLike): SwimVec3Like => e.aim ?? stanceCenter(e);
  const angle = (a: SwimVec3Like, b: SwimVec3Like) => Math.atan2(a.x - b.x, a.z - b.z);
  const between = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const origin = (k: number): SwimEdgeLike => (k ? chain[k - 1] : from);
  let i = 0;
  let segment: { j: number; aim: SwimVec3Like; heading: number; seq: number } | null = null;
  let tailCommitted = false;
  let swimPump = false;
  let end = ex.now() + Math.max(4500, chain.length * 800);
  const fail = (reason: string) => ({ reason, index: i });
  const abort = () => ex.clear();
  ex.watch.pause();
  signal?.addEventListener('abort', abort, { once: true });
  let succeeded = false;
  let lastDescend = false;
  try {
    while (i < chain.length) {
      if (signal?.aborted) return fail('interrupted');
      ex.guard();
      if (revision !== ex.corrections) return fail('correction');
      if (ex.motion.hazard()) return fail('hazard_transition');
      if (ex.spec.allowWater === false) return fail('changed');
      const p = ex.pose()!, vel = bot.entity.velocity ?? { x: 0, y: 0, z: 0 };
      const tail = chain.at(-1);
      if (takeContinuation && !tailCommitted && tail) {
        const prevOrigin = origin(chain.length - 1);
        const more = takeContinuation(tail, (next) => {
          if (!eligibleContinuousWater({ ...next })) return false;
          const turn = Math.abs(between(angle(aimAt(prevOrigin), aimAt(tail)), angle(aimAt(tail), aimAt(next))));
          return turn <= 1.15 && waterCorridor(t, aimAt(tail), aimAt(next), bodyPose) && !ex.occupied(next, tail);
        });
        if (more?.length) {
          const waterMore: SwimEdgeLike[] = [];
          for (const e of more) {
            if (!eligibleContinuousWater({ ...e })) break;
            waterMore.push(e);
          }
          if (waterMore.length) {
            chain.push(...waterMore);
            end += waterMore.length * 800;
          }
        }
      }
      const start = origin(i), edge = chain[i];
      if (segment && ex.changeSeq !== segment.seq) {
        if (ex.corridorChanged(segment.seq, ex.activeCorridor?.bounds)) {
          if (!waterCorridor(t, p, segment.aim, bodyPose)) return fail('changed');
        }
        segment.seq = ex.changeSeq;
      }
      if (!segment) {
        const firstAim = aimAt(edge);
        if (!waterCorridor(t, p, firstAim, bodyPose)) {
          return fail(ex.entities().blocksSweep(p, firstAim, pose.width, pose.height) ? 'blocked_entity' : 'changed');
        }
        if (ex.entities().blocksSweep(p, firstAim, pose.width, pose.height)) return fail('blocked_entity');
        const baseHeading = angle(aimAt(start), firstAim);
        let j = i, bestAim = firstAim;
        if (edge.motion === 'swim_horiz' && edge.y === start.y) {
          for (let k = i + 1; k < Math.min(chain.length, i + 6); k++) {
            const cand = chain[k], candAim = aimAt(cand);
            if (cand.y !== start.y || cand.motion !== 'swim_horiz') break;
            const prevAim = aimAt(chain[k - 1]);
            if (Math.abs(between(baseHeading, angle(prevAim, candAim))) > .85) break;
            if (Math.hypot(candAim.x - p.x, candAim.z - p.z) > 6) break;
            if (!waterCorridor(t, p, candAim, bodyPose)) break;
            if (ex.entities().blocksSweep(p, candAim, pose.width, pose.height)) break;
            j = k; bestAim = candAim;
          }
        }
        segment = { j, aim: bestAim, heading: baseHeading, seq: ex.changeSeq };
      }
      const { j, aim } = segment, corner = chain[j], terminal = j === chain.length - 1;
      const cellEdge = { x: Math.floor(corner.x), y: corner.y, z: Math.floor(corner.z) };
      if (!t.at(cellEdge).isWaterVolume || !t.hasBodyClearance(cellEdge, corner.y)) return fail('changed');
      const d = Math.hypot(aim.x - p.x, aim.z - p.z);
      const ahead = d > 1.8 ? offset(p, (aim.x - p.x) * 1.8 / d, 0, (aim.z - p.z) * 1.8 / d) : aim;
      if (!sweptBodyClear(t, p, ahead, { ...bodyPose, dry: false })) return fail('changed');
      if (ex.entities().blocksSweep(p, ahead, pose.width, pose.height)) return fail('blocked_entity');
      if (p.y < Math.min(start.y, corner.y) - 1.35 || p.y > Math.max(start.y, corner.y) + 1.35) return fail('changed');
      const sAim = aimAt(start), segDx = aim.x - sAim.x, segDz = aim.z - sAim.z, segLen = Math.hypot(segDx, segDz);
      if (segLen > .05) {
        const lateral = Math.abs((p.x - sAim.x) * (-segDz / segLen) + (p.z - sAim.z) * (segDx / segLen));
        if (lateral > .85 && !waterCorridor(t, p, aim, bodyPose)) return fail('changed');
      }
      const st = ex.stance(), shallow = t.surfaceAt(cellEdge), supported = shallow !== null;
      const descend = corner.motion === 'swim_down';
      lastDescend = descend;
      const stopXz = corner.stopXz ?? STOP_XZ;
      const atHeight = supported
        ? (descend
            ? Math.abs(shallow - p.y) < STOP_Y && bot.entity.onGround !== false
            : (st?.y === Math.floor(corner.y) || (p.y >= shallow - STOP_Y && p.y < shallow + 1)))
        : (st?.y === Math.floor(corner.y) || (!descend && p.y >= corner.y && p.y < corner.y + 1));
      const next = chain[j + 1];
      if (!terminal && next) {
        const nextAim = aimAt(next);
        const readyNext = (d < .48 || (st && key(st) === key(corner) && d < .6)) &&
          next.y === corner.y && next.motion === 'swim_horiz' &&
          waterCorridor(t, p, nextAim, bodyPose) &&
          !ex.entities().blocksSweep(p, nextAim, pose.width, pose.height);
        if (readyNext) {
          i = j + 1; segment = null; continue;
        }
      }
      if (d < stopXz && atHeight && st) {
        i = j + 1; segment = null; continue;
      }
      const horizontal = d > Math.min(.10, stopXz * .6);
      const sw = computeSwimControls(t, p, vel, aim, corner, start.y, {
        width: pose.width,
        height: pose.height,
        eyeHeight: bot.entity.eyeHeight ?? 1.62,
        onGround: bot.entity.onGround === true,
        isInWater: bot.entity.isInWater,
        shallow,
        swimPump,
        d,
        horizontal,
        aquatic: true,
      });
      swimPump = sw.swimPump;
      const jump = !descend && sw.rising;
      const moving = horizontal || jump || descend || supported && !atHeight;
      const waypoint = { ...aim, y: shallow ?? corner.y + (descend ? .2 : .15) };
      if (terminal && d <= Math.max(stopXz, .35)) tailCommitted = true;
      if (ex.now() >= end || ex.watch.sample(p, moving, waypoint)) return fail('stuck');
      const bounds = corridorBounds(p, aim, aim, pose.height, pose.width, Math.max(p.y, corner.y));
      ex.activeCorridor = { bounds, hit: 0 };
      const seq = ex.changeSeq;
      if (horizontal) await ex.steer(new Vec3(aim.x - sw.leadX, sw.lookY, aim.z - sw.leadZ));
      if (signal?.aborted) return fail('interrupted');
      ex.guard();
      if (revision !== ex.corrections) return fail('correction');
      if (seq !== ex.changeSeq && ex.corridorChanged(seq, bounds)) continue;
      ex.control('sprint', false);
      ex.control('back', false);
      ex.control('forward', horizontal);
      ex.control('jump', jump);
      ex.control('sneak', sw.sink);
      if (!jump && bot.jumpQueued) bot.jumpQueued = false;
      await ex.tick();
    }
    succeeded = true;
    return { reached: true };
  } finally {
    ex.activeCorridor = null;
    signal?.removeEventListener('abort', abort);
    if (!succeeded || clearAfter) {
      ex.clear(keepWaterBuoyancy && !signal?.aborted && !lastDescend ? { keepWaterBuoyancy: true, descend: false } : undefined);
    }
  }
}
