import { verifyNavigationStep } from '../navigation/corridor.js';
import type { TerrainViewLike } from '../navigation/types.js';
import { canCancelFuse, CREEPER_CANCEL_RANGE, creeperBlastDamage, dist3d, entityPos, eye, eyeToHitboxDistance, projectileImpact } from './targeting.js';
import type {
  CombatContact,
  CombatEntityLike,
  CombatSnapshot,
  CombatTerrainLike,
  CreeperFuseState,
  EscapeRoute,
  EvaluatedFootworkStep,
  FootworkExposure,
  FootworkPlan,
  FootworkStep,
  StepContext,
  StepEvaluator,
  Vec3Like,
  VerifiedStepResult,
} from './types.js';

export { verifyNavigationStep as verifyCombatStep };

/**
 * Boundary guard: the combat terrain view is the loose shape of the navigation terrain that the
 * default evaluator receives. Presence is the only check verifyNavigationStep itself performs.
 */
function isNavigationTerrain(terrain: CombatTerrainLike | null | undefined): terrain is CombatTerrainLike & TerrainViewLike {
  return terrain != null;
}

const defaultStepEvaluator: StepEvaluator = ({ from, to, terrain, velocity, inside, kind, maxDropDown }) =>
  verifyNavigationStep({ from, to, terrain: isNavigationTerrain(terrain) ? terrain : null, velocity, inside, kind, maxDropDown });

export interface PlanFootworkInput {
  snapshot: CombatSnapshot;
  target?: CombatContact | null;
  facing?: Vec3Like | null;
  terrain?: CombatTerrainLike | null;
  stepEvaluator?: StepEvaluator;
  inside?: (pos: Vec3Like) => boolean;
  yaw?: number;
  velocity?: Vec3Like | null;
  phase?: 'engage' | 'space' | 'escape' | string;
  cooldownMs?: number;
  committed?: FootworkStep | null;
  sprint?: boolean;
  shield?: boolean;
  inWater?: boolean;
  rangedStandoff?: boolean;
  committedRoute?: readonly Vec3Like[] | null;
  blockedHeading?: number | null;
  allowEscape?: boolean;
  flank?: boolean;
}

interface PlanEscapeRouteInput {
  snapshot: CombatSnapshot;
  from: Vec3Like;
  terrain?: CombatTerrainLike | null;
  stepCtx: StepContext;
  entries: FootworkStep[];
  hold: EvaluatedFootworkStep;
  facing?: Vec3Like | null;
  shield: boolean;
  speed: number;
  committedRoute?: readonly Vec3Like[] | null;
  blockedHeading?: number | null;
}

interface EscapeFrontierNode {
  step: EvaluatedFootworkStep;
  goal: Vec3Like;
  waypoints: Vec3Like[];
  exposure: FootworkExposure;
  length: number;
  entryCost: number;
  risk: number;
}

interface PositionedContact {
  entity: CombatEntityLike;
  pos: Vec3Like;
  fuse?: CreeperFuseState | null;
}

const STEP = 1.15;
const KNOCKBACK_LANE = 0.8;
const faceYaw = (from: Vec3Like, to: Vec3Like): number => Math.atan2(from.x - to.x, from.z - to.z);
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
const flatDistance = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(b.x - a.x, b.z - a.z);
const directions: Array<[string, number, string[]]> = [
  ['advance', 0, ['forward']],
  ['left', Math.PI / 2, ['left']],
  ['right', -Math.PI / 2, ['right']],
  ['diag_left_back', 3 * Math.PI / 4, ['left', 'back']],
  ['diag_right_back', -3 * Math.PI / 4, ['right', 'back']],
  ['back', Math.PI, ['back']],
  ['cover', Math.PI / 4, ['left', 'forward']],
  ['cover', -Math.PI / 4, ['right', 'forward']],
];
const grid: ReadonlyArray<readonly [number, number]> = [[0, -1], [-1, 0], [1, 0], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];

function ledgeExposure(snapshot: CombatSnapshot, step: FootworkStep, stepCtx: StepContext): boolean {
  for (const c of snapshot.contacts) {
    if (!c.pos || c.huntOnly || c.fuse || !c.threatLos || (c.profile.ranged && c.dist > c.profile.reach)) continue;
    const src = targetAt({ entity: c.entity, pos: c.pos, fuse: c.fuse }, step.travelMs + 200);
    const dist = flatDistance(step.pos, src);
    if (!dist || dist3d(step.pos, src) > c.profile.reach + c.profile.closingSpeed * 0.25) continue;
    const kb = c.profile.knockback ?? KNOCKBACK_LANE;
    const to = { x: step.pos.x + (step.pos.x - src.x) * kb / dist, y: step.pos.y,
      z: step.pos.z + (step.pos.z - src.z) * kb / dist };
    if (!verifiedStep({ ...stepCtx, from: step.pos, velocity: null }, to, 'knockback')) return true;
  }
  return false;
}

/**
 * Synchronous hook: ({ from, to, terrain, inside, velocity, kind, maxDropDown })
 * -> null or { pos: exact requested X/Z with verified Y, jump?, jumpClear? }.
 * Validate support, body sweep, braking room, fluids, hazards and the leash along the lane.
 */
export function verifiedStep(ctx: StepContext, to: Vec3Like, kind: string): VerifiedStepResult | null {
  const { from, terrain, velocity, inside = () => true, stepEvaluator = defaultStepEvaluator } = ctx;
  if (!inside(from) || !inside(to)) return null;
  const verified = stepEvaluator({ from, to, terrain, velocity, inside, kind, maxDropDown: 1 });
  if (!verified || verified.pos.x !== to.x || verified.pos.z !== to.z || !inside(verified.pos)) return null;
  return verified;
}

function targetAt(contact: PositionedContact, ms: number): Vec3Like {
  const v = contact.entity.velocity;
  if (!v || contact.fuse?.active) return contact.pos;
  const speed = Math.hypot(v.x, v.y, v.z);
  const ticks = Math.min(ms / 50, 0.8 / Math.max(0.01, speed));
  return { x: contact.pos.x + v.x * ticks, y: contact.pos.y + v.y * ticks, z: contact.pos.z + v.z * ticks };
}

export function footworkExposure(
  snapshot: CombatSnapshot,
  pos: Vec3Like,
  terrain?: CombatTerrainLike | null,
  travelMs = 0,
  velocity: Vec3Like | null | undefined = null,
): FootworkExposure {
  let crowd = 0, melee = 0, vx = 0, vz = 0, cover = 0, ranged = 0, blast = 0, projectiles = 0, clearance = Infinity;
  let rangedClearance = Infinity;
  for (const c of snapshot.contacts) {
    if (!c.pos || c.huntOnly) continue;
    const predicted = targetAt({ entity: c.entity, pos: c.pos, fuse: c.fuse }, travelMs);
    const dist = dist3d(pos, predicted);
    const maxDist = Math.max(18, c.profile.rangedRange ?? 18);
    if (dist > maxDist && !c.fuse?.active) continue;
    const los = terrain?.clearRay ? terrain.clearRay(eye(predicted, (c.entity.height ?? 1.8) * 0.8), eye(pos)) : c.threatLos;
    if (c.fuse?.active) {
      const fuseContact = { ...c, pos: c.pos, fuse: c.fuse };
      if (!canCancelFuse(fuseContact, pos, terrain)) {
        blast += creeperBlastDamage(fuseContact, pos, terrain) + (c.fuse.ignited ? 0 : 4 * Math.max(0, CREEPER_CANCEL_RANGE - dist));
      }
    } else if (c.profile.ranged && dist > c.profile.reach) {
      if (!los) cover++;
      else if (dist <= c.profile.rangedRange) {
        ranged += c.entity.name === 'witch' ? 1.8 : 1;
        rangedClearance = Math.min(rangedClearance, dist - c.profile.rangedRange);
      }
    } else if (c.entity.name !== 'phantom' || c.diving) {
      const gap = dist - (c.fuse ? 3 : c.profile.reach);
      if (los || dist < 4) clearance = Math.min(clearance, gap);
      const density = Math.max(0, 1 - Math.max(0, gap) / 3);
      if (dist > 0.001) {
        vx += (predicted.x - pos.x) / dist * density;
        vz += (predicted.z - pos.z) / dist * density;
      }
      crowd += density;
      if (gap <= 0 && los) melee++;
    }
  }
  for (const p of snapshot.projectiles) {
    if (projectileImpact(p, pos, terrain, snapshot.pos, travelMs, velocity)) projectiles += p.blockable === false ? 2 : 1;
  }
  for (const cloud of snapshot.clouds ?? []) {
    if (!cloud?.pos) continue;
    const r = cloud.radius ?? 3.0;
    if (Math.hypot(pos.x - cloud.pos.x, pos.z - cloud.pos.z) <= r + 0.4 && Math.abs(pos.y - cloud.pos.y) <= 2.2) {
      blast += 12;
    }
  }
  const split = Math.max(0, crowd - Math.hypot(vx, vz));
  return { melee, crowd, split, blast, projectiles, cover, ranged, clearance, rangedClearance };
}

const stepRisk = (e: FootworkExposure): number => 7 * e.melee + 8 * Math.max(0, e.melee - 1) + 3 * e.crowd + 7 * e.split + e.blast + 14 * e.projectiles;
export const escapeRisk = (e: FootworkExposure): number => stepRisk(e) + 12 * e.ranged -
  1.4 * Math.min(e.clearance, 6) - 0.6 * Math.min(e.rangedClearance, 0);

/** Loaded terrain is necessary but not sufficient: a mob can seal a narrow lane. */
export function laneObstruction(
  snapshot: CombatSnapshot,
  from: Vec3Like,
  to: Vec3Like,
  travelMs = 0,
): PositionedContact | null {
  const dx = to.x - from.x, dz = to.z - from.z;
  const lengthSq = dx * dx + dz * dz;
  if (!lengthSq) return null;
  const contacts = snapshot.contacts;
  const contactIds = new Set(contacts.map(c => c.entity.id).filter((id): id is number | string => id != null));
  const bodies: PositionedContact[] = [];
  for (const c of contacts) {
    if (c.pos) bodies.push({ entity: c.entity, pos: c.pos, fuse: c.fuse });
  }
  for (const entity of snapshot.bodies ?? []) {
    if (entity.id != null && contactIds.has(entity.id)) continue;
    const pos = entityPos(entity);
    if (pos && dist3d(pos, snapshot.pos) > 0.05) {
      bodies.push({ entity, pos });
    }
  }
  for (const c of bodies) {
    const t = Math.max(0, Math.min(1, ((c.pos.x - from.x) * dx + (c.pos.z - from.z) * dz) / lengthSq));
    const predicted = targetAt(c, travelMs * t);
    const f = Math.max(0, Math.min(1, ((predicted.x - from.x) * dx + (predicted.z - from.z) * dz) / lengthSq));
    const y = from.y + (to.y - from.y) * f;
    if (f <= 0 || y >= predicted.y + (c.entity.height ?? 1.8) || y + 1.8 <= predicted.y) continue;
    const half = 0.32 + (c.entity.width ?? 0.6) / 2;
    const initialGap = flatDistance(from, predicted);
    if (Math.hypot(from.x + dx * f - predicted.x, from.z + dz * f - predicted.z) < half &&
        (initialGap >= half || flatDistance(to, predicted) < initialGap + half)) return c;
  }
  return null;
}

const gridPos = (p: Vec3Like, dx: number, dz: number): Vec3Like => ({ x: Math.floor(p.x) + 0.5 + dx, y: p.y, z: Math.floor(p.z) + 0.5 + dz });
const cellId = (p: Vec3Like): string => `${Math.floor(p.x)}|${Math.round(p.y * 4)}|${Math.floor(p.z)}`;
export const escapeHeading = (from: Vec3Like, to: Vec3Like): number => Math.round(faceYaw(from, to) / (Math.PI / 4) + 8) % 8;

function escapeStep(
  from: Vec3Like,
  step: VerifiedStepResult & { exposure?: FootworkExposure; ledge?: boolean },
  facing: Vec3Like | null | undefined,
  shield: boolean,
  speed: number,
): FootworkStep {
  const heading = faceYaw(from, step.pos);
  const base = facing ? faceYaw(from, facing) : heading;
  const [side, offset, keys] = !shield ? directions[0] : directions.reduce((a, b) =>
    Math.abs(wrap(heading - base - a[1])) <= Math.abs(wrap(heading - base - b[1])) ? a : b);
  return { ...step, side, offset, keys, yaw: wrap(heading - offset), travelMs: flatDistance(from, step.pos) / speed * 1000 };
}

/** A bounded stance search. Only the first leg is pressed; the endpoint is available to navigation. */
function planEscapeRoute({
  snapshot,
  from,
  terrain,
  stepCtx,
  entries,
  hold,
  facing,
  shield,
  speed,
  committedRoute,
  blockedHeading,
}: PlanEscapeRouteInput): EscapeRoute | null {
  const pressure = (pos: Vec3Like, ms: number, velocity?: Vec3Like | null) => footworkExposure(snapshot, pos, terrain, ms, velocity);
  const ranged = snapshot.contacts.filter(
    (c): c is CombatContact & { pos: Vec3Like } => Boolean(!c.huntOnly && c.rangedLos && c.pos && c.dist <= c.profile.rangedRange),
  );
  const turnCost = (step: FootworkStep) => {
    const length = flatDistance(from, step.pos);
    if (!length || !ranged.length) return 0;
    const { x = 0, z = 0 } = stepCtx.velocity ?? {};
    const carry = (x * (step.pos.x - from.x) + z * (step.pos.z - from.z)) / length;
    return Math.max(...ranged.map(c => {
      const scale = length * flatDistance(from, c.pos);
      const lateral = scale ? Math.abs((step.pos.x - from.x) * (c.pos.z - from.z) -
        (step.pos.z - from.z) * (c.pos.x - from.x)) / scale : 0;
      return (1 - lateral) * (c.drawing ? 1.8 : 0.65);
    })) + 6 * (Math.hypot(x, z) - carry);
  };
  const probe = (at: Vec3Like, to: Vec3Like, initial = false): EvaluatedFootworkStep | null => {
    const step = verifiedStep({ ...stepCtx, from: at, velocity: initial ? stepCtx.velocity : null }, to, 'escape');
    if (!step || flatDistance(at, step.pos) < 0.1) return null;
    const move = escapeStep(at, step, facing, shield, speed);
    if (laneObstruction(snapshot, at, step.pos, move.travelMs)) return null;
    const exposure = pressure(move.pos, initial ? move.travelMs : 0, initial ? stepCtx.velocity : null);
    const evaluated: EvaluatedFootworkStep = { ...move, exposure };
    if (ledgeExposure(snapshot, evaluated, stepCtx)) return null;
    return evaluated;
  };
  const firstHeading = (step: FootworkStep) => escapeHeading(from, step.pos);
  const avoided = (step: FootworkStep) => blockedHeading != null && firstHeading(step) === blockedHeading;
  const reached = committedRoute?.findIndex(p => flatDistance(from, p) <= 0.32) ?? -1;
  for (let index = reached + 1; committedRoute && index >= Math.max(0, reached); index--) {
    const remaining = committedRoute.slice(index);
    if (!remaining.length || flatDistance(from, remaining[0]) > 1.75) continue;
    const step = probe(from, remaining[0], true);
    const goal = remaining.at(-1)!;
    const e = pressure(goal, 0);
    if (step && !avoided(step) && !step.exposure.projectiles &&
        escapeRisk(e) <= escapeRisk(hold.exposure) + 1) {
      return { step, waypoints: [...remaining], goal, exposure: e };
    }
  }

  const near: FootworkStep[] = [
    ...grid.map(([dx, dz]) => probe(from, gridPos(from, dx, dz), true)).filter((s): s is EvaluatedFootworkStep => s !== null),
    ...entries.filter(s => s !== hold && !s.ledge && !laneObstruction(snapshot, from, s.pos, s.travelMs))
      .map(s => escapeStep(from, s, facing, shield, speed)),
  ];
  const seen = new Set([cellId(from)]);
  const first: EvaluatedFootworkStep[] = [];
  for (const s of near) {
    const id = cellId(s.pos);
    if (seen.has(id)) continue;
    seen.add(id);
    const exposure = s.exposure ?? pressure(s.pos, s.travelMs, stepCtx.velocity);
    s.exposure = exposure;
    first.push({ ...s, exposure });
  }
  if (!first.length) return null;
  const preferred = first.some(s => !avoided(s)) ? first.filter(s => !avoided(s)) : first;
  let frontier: EscapeFrontierNode[] = preferred.map(step => ({
    step, goal: step.pos, waypoints: [step.pos], exposure: step.exposure, length: flatDistance(from, step.pos),
    entryCost: turnCost(step) + 10 * step.exposure.projectiles,
    risk: escapeRisk(step.exposure),
  }));
  const score = (route: EscapeFrontierNode) => escapeRisk(route.exposure) + 0.12 * route.risk + route.entryCost * 0.85 +
    0.42 * route.length;
  let best = frontier.reduce((a, b) => score(a) <= score(b) ? a : b);
  for (let depth = 1; depth < 7 && frontier.length; depth++) {
    const next: EscapeFrontierNode[] = [];
    for (const path of frontier) {
      for (const [dx, dz] of grid) {
        const to = gridPos(path.goal, dx, dz);
        const length = path.length + flatDistance(path.goal, to);
        if (length > 8 || seen.has(cellId(to))) continue;
        const step = probe(path.goal, to);
        if (!step || seen.has(cellId(step.pos))) continue;
        seen.add(cellId(step.pos));
        next.push({ step: path.step, goal: step.pos, waypoints: [...path.waypoints, step.pos], exposure: step.exposure,
          length, entryCost: path.entryCost, risk: path.risk + escapeRisk(step.exposure) });
      }
    }
    // Prefer a real exit over a sequence of exposed sidesteps. Keep distinct paths
    // through openings without running a full navigation search every combat tick.
    const rank = (route: EscapeFrontierNode) => score(route) - 1.6 * Math.min(route.length, 4);
    next.sort((a, b) => rank(a) - rank(b));
    if (next.length && rank(next[0]) < rank(best)) best = next[0];
    if (best.length >= 3 && best.exposure.ranged === 0 && best.exposure.blast === 0 && best.exposure.crowd === 0) break;
    frontier = next.slice(0, 8);
  }
  return best;
}

export function planFootwork({
  snapshot,
  target,
  facing = target?.pos,
  terrain,
  stepEvaluator,
  inside,
  yaw = 0,
  velocity,
  phase = 'engage',
  cooldownMs = 0,
  committed = null,
  sprint = false,
  shield = false,
  inWater = false,
  rangedStandoff = false,
  committedRoute,
  blockedHeading,
  allowEscape = false,
  flank = false,
}: PlanFootworkInput): FootworkPlan {
  const from = snapshot.pos!;
  const baseYaw = facing ? faceYaw(from, facing) : yaw;
  const intercept = target?.pos ? faceYaw(from, targetAt({ entity: target.entity, pos: target.pos, fuse: target.fuse }, 200)) : baseYaw;
  const reach = target?.fuse ? 2.75 : target?.profile.ranged ? 2.25 : 2.65;
  const stepCtx: StepContext = { from, terrain, stepEvaluator, inside, velocity };
  const slowAmp = snapshot.effects?.slowness ? snapshot.effects.slowness.amplifier + 1 : 0;
  const slowMult = Math.max(0.25, 1 - 0.15 * slowAmp);
  const speed = (shield ? 0.86 : inWater ? 1.8 : sprint ? 5.6 : 4.3) * slowMult;
  const support = verifiedStep(stepCtx, from, 'hold');
  const hold: FootworkStep = { side: 'hold', keys: [], yaw: baseYaw, pos: from, travelMs: 0, jumpClear: support?.jumpClear };
  const entries: FootworkStep[] = [hold];
  let cover: FootworkStep | null = null;
  const make = (side: string, offset: number, keys: string[], pos: Vec3Like): FootworkStep | null => {
    const step = verifiedStep(stepCtx, pos, side);
    if (!step) return null;
    const heading = faceYaw(from, step.pos);
    return { ...step, side, keys, offset, yaw: wrap(heading - offset), travelMs: flatDistance(from, step.pos) / speed * 1000 };
  };
  const pressure = (c: FootworkStep): FootworkExposure => (c.exposure ??= footworkExposure(snapshot, c.pos, terrain, c.travelMs, velocity));
  for (const [side, offset, keys] of directions) {
    const heading = (side === 'advance' || (side === 'cover' && !shield) ? intercept : baseYaw) + offset;
    const length = side === 'advance' && target && !rangedStandoff && target.reach > snapshot.attackReach
      ? Math.min(STEP, target.reach - reach) : STEP;
    const p = { x: from.x - length * Math.sin(heading), y: from.y, z: from.z - length * Math.cos(heading) };
    const c = make(side, offset, keys, p);
    if (!c) continue;
    if (side !== 'cover') entries.push(c);
    else if (!cover || pressure(c).cover > pressure(cover).cover ||
      (pressure(c).cover === pressure(cover).cover && stepRisk(pressure(c)) < stepRisk(pressure(cover)))) cover = c;
  }
  if (cover) entries.push(cover);
  const remaining = committed ? flatDistance(from, committed.pos) : 0;
  const old = committed && remaining > Math.max(0.16, flatDistance({ x: 0, z: 0 }, velocity ?? { x: 0, z: 0 }))
    ? make(committed.side, committed.offset ?? 0, committed.keys, { ...committed.pos, y: from.y }) : null;
  if (old && Math.abs(wrap(old.yaw - baseYaw)) < Math.PI / 3) entries.push(old);
  const standing = pressure(hold);
  const evaluatedHold: EvaluatedFootworkStep = { ...hold, exposure: standing };
  entries[0] = evaluatedHold;
  for (const c of entries) c.ledge = ledgeExposure(snapshot, c, stepCtx);
  const safeExit = (c: FootworkStep) => c !== evaluatedHold && !c.ledge && !laneObstruction(snapshot, from, c.pos, c.travelMs) &&
    (!target?.fuse || !target.pos || (target.fuse.active && canCancelFuse({ ...target, pos: target.pos, fuse: target.fuse }, c.pos, terrain)) ||
    dist3d(c.pos, target.pos) > target.dist + 0.12) && pressure(c).melee <= standing.melee &&
    pressure(c).blast <= standing.blast && (pressure(c).clearance > standing.clearance + 0.12 ||
      pressure(c).ranged < standing.ranged || pressure(c).projectiles < standing.projectiles ||
      (pressure(c).clearance === Infinity && pressure(c).ranged <= standing.ranged));
  const exits = entries.filter(safeExit);

  const score = (c: FootworkStep): number => {
    const e = pressure(c);
    const gap = target?.pos ? eyeToHitboxDistance(eye(c.pos), target.entity, targetAt({ entity: target.entity, pos: target.pos, fuse: target.fuse }, c.travelMs)) : 0;
    const lateral = c.keys.includes('left') || c.keys.includes('right');
    const turn = Math.abs(wrap(c.yaw - yaw)) * 0.25;
    const engageRisk = phase === 'engage' && target && !target.fuse && snapshot.contacts.length <= 2 && e.melee <= 1 ? stepRisk(e) * 0.55 : stepRisk(e);
    const risk = engageRisk + (shield ? 1 : 3) * e.ranged - 0.15 * e.cover + (c.ledge ? 20 : 0);
    if (rangedStandoff && phase === 'engage' && target?.pos) {
      const dist = dist3d(c.pos, target.pos);
      const hidden = terrain?.clearRay && !terrain.clearRay(eye(c.pos), eye(target.pos));
      return risk + 12 * Math.max(0, 10.5 - dist) + 2 * Math.max(0, dist - 12) +
        turn + (hidden ? 4 : 0) + (c === evaluatedHold ? 0 : 0.5);
    }
    if (phase !== 'engage') return risk - Math.min(e.clearance, 8) * 3 + turn +
      (flank && c.keys.includes('back') && lateral ? -1.25 : c === evaluatedHold ? 0.2 : 0);
    const interest = Math.max(0, gap - reach) * (cooldownMs > c.travelMs ? 4 : 10) +
      Math.max(0, reach - gap) * (cooldownMs ? 3 : 1);
    const th = target?.entity.height ?? 1.8;
    const visible = Boolean(target?.pos && (!terrain?.clearRay ||
      terrain.clearRay(eye(c.pos), eye(target.pos, th * 0.8)) ||
      (th > 2.0 && terrain.clearRay(eye(c.pos), eye(target.pos, th * 0.5)))));
    const strafe = target?.rangedLos && !shield
      ? lateral && c.keys.includes('forward') ? 4.5 : c.keys.includes('forward') ? -1 : 0 : 0;
    const canReturn = c !== evaluatedHold && !evaluatedHold.ledge && pressure(c).clearance < standing.clearance && pressure(c).blast >= standing.blast &&
      Boolean(verifiedStep({ ...stepCtx, from: c.pos, velocity: null }, from, 'exit'));
    const hasExit = c === evaluatedHold ? exits.length > 0 : canReturn || exits.some(exit => exit !== c &&
      flatDistance(c.pos, exit.pos) < STEP * 1.25 &&
      Boolean(verifiedStep({ ...stepCtx, from: c.pos, velocity: null }, exit.pos, 'exit')));
    const waterEdge = target?.entity.name === 'drowned' && inWater && !c.keys.length ? 3 : 0;
    return risk + interest + turn + waterEdge + (target && !visible ? 4 : 0) +
      (target && !target.los && c === evaluatedHold ? 2 : 0) + (hasExit ? 0 : 2) - strafe + (c === evaluatedHold ? 0 : 0.35);
  };
  let best: FootworkStep = evaluatedHold, bestScore = score(evaluatedHold);
  for (const c of entries.slice(1)) {
    const value = score(c) - (c === old ? 1.3 : 0);
    if (value < bestScore) {
      best = c;
      bestScore = value;
    }
  }
  let exit: FootworkStep | null = null;
  for (const c of exits) if (!exit || score(c) < score(exit)) exit = c;
  const route = allowEscape && (terrain || stepEvaluator)
    ? planEscapeRoute({ snapshot, from, terrain, stepCtx, entries, hold: evaluatedHold, facing, shield, speed, committedRoute, blockedHeading }) : null;
  if (phase === 'escape') best = route?.step ?? exit ?? evaluatedHold;
  return { step: best, hold: evaluatedHold, exit: route?.step ?? exit, exits, escapeRoute: route, supported: Boolean(support),
    cornered: terrain || stepEvaluator ? !route && exits.length === 0 : null,
    verifiedAdvance: entries.find(c => c.side === 'advance') ?? null };
}
