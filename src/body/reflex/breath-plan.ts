import { cell, distance, key, offset } from '../navigation/terrain.js';
import { IndexedMinHeap } from '../navigation/search.js';
import { WorldGeometry } from '../navigation/work-geometry.js';
import { isEyeSubmerged, quoteDig, resolveRemainingAirMs } from '../world/work-quote.js';
import { classifyUnderwaterBreathBlock, isMagmaColumnHazard } from '../navigation/water-and-boat.js';

export const DEFAULT_BREATH_TIME_BUDGET_MS = 45;
export const DEFAULT_BREATH_MAX_DISTANCE = 48;
export const DEFAULT_BREATH_MAX_NODES = 8192;

const SIDES = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1]]);
const SWIM_STEPS = Object.freeze([[0, 1, 0], ...SIDES.map(([x, z]) => [x, 0, z]), [0, -1, 0]]);
const center = (p: any) => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });

export { isEyeSubmerged };

const isBreathBreakable = (b: any) => Boolean(
  b && b.loaded && !b.fenced && b.diggable !== false && (b.hardness == null || b.hardness >= 0) &&
  !b.isAir && !b.isWater && !b.isLava && !b.isHazard,
);

const isOpenAir = (b: any) => Boolean(
  b && b.loaded && !b.fenced && (!b.shapes || b.shapes.length === 0) && !b.isWater && !b.isLava && !b.isHazard,
);

function nodePath(node: any) {
  const out = [];
  let cur = node;
  while (cur && cur.parent) {
    out.push(cur.edge);
    cur = cur.parent;
  }
  out.reverse();
  return out;
}

function normalizeBotPose(view: any, botPose: any, opts: Record<string, any> = {}) {
  const entity = botPose?.entity ?? botPose;
  const feet = opts.feet ?? entity?.position ?? botPose?.feet ?? (typeof botPose?.x === 'number' ? botPose : null);
  if (!feet || !Number.isFinite(feet.x) || !Number.isFinite(feet.y) || !Number.isFinite(feet.z)) return null;
  const eyeHeight = opts.eyeHeight ?? entity?.eyeHeight ?? botPose?.eyeHeight ?? 1.62;
  const width = opts.width ?? entity?.width ?? botPose?.width ?? 0.6;
  const height = opts.height ?? entity?.height ?? botPose?.height ?? 1.8;
  const eye = opts.eye ? { ...opts.eye } : offset(feet, 0, eyeHeight, 0);
  const oxygenLevel = opts.oxygenLevel ?? botPose?.oxygenLevel ?? entity?.oxygenLevel ?? null;
  const airSupply = opts.airSupply ?? botPose?.airSupply ?? entity?.airSupply ?? null;
  return {
    feet: { x: feet.x, y: feet.y, z: feet.z },
    eye,
    eyeHeight,
    width,
    height,
    onGround: opts.onGround ?? entity?.onGround,
    isInLava: Boolean(entity?.isInLava ?? botPose?.isInLava),
    oxygenLevel: Number.isFinite(oxygenLevel) ? oxygenLevel : null,
    airSupply: Number.isFinite(airSupply) ? airSupply : null,
    bot: botPose?.entity ? botPose : (opts.bot ?? null),
  };
}

function resolveWaterCell(t: any, feet: any) {
  const c = cell(feet);
  const below = offset(c, 0, -1, 0);
  if (t.at(c).isWaterVolume) return c;
  if (feet.y - c.y < 0.25 && t.at(below).isWaterVolume) return below;
  return null;
}

function buildPostBreakVerification(targetPos: any) {
  return {
    stages: ['block_change_confirmed', 'eye_breathable_or_oxygen_rising'],
    targetPos: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
    expectedStates: ['air', 'cave_air', 'void_air'],
    requireBreathableEye: true,
    requireOxygenRising: true,
  };
}

function hasOverheadTreadClearance(t: any, waterCell: any, width = 0.6, height = 1.8) {
  const surfY = t.waterSurface?.(waterCell) ?? (waterCell.y + 8 / 9);
  const treadBox = t.bodyBoxAt(
    { x: waterCell.x + 0.5, y: Math.max(waterCell.y, surfY - 0.5), z: waterCell.z + 0.5 },
    width,
    height,
  );
  if (t.obstacles(treadBox).length > 0) return false;
  const up1 = t.at(offset(waterCell, 0, 1, 0));
  const up2 = t.at(offset(waterCell, 0, 2, 0));
  return Boolean(
    up1.loaded && !up1.fenced && !up1.isWaterVolume && !up1.isLava && !up1.isHazard && !up1.shapes?.length &&
    up2.loaded && !up2.fenced && !up2.isLava && !up2.isHazard && !up2.shapes?.length,
  );
}

function hasAdjacentHazard(t: any, pos: any) {
  for (const [dx, dz] of SIDES) {
    const n = t.at(offset(pos, dx, 0, dz));
    if (!n.loaded || n.fenced || n.isLava || n.isPointedDripstone) return true;
  }
  for (const dy of [-1, 1]) {
    const n = t.at(offset(pos, 0, dy, 0));
    if (!n.loaded || n.fenced || n.isLava || n.isPointedDripstone || (dy === 1 && n.isFalling)) return true;
  }
  return false;
}

function opensUpward(t: any, pos: any) {
  const above = t.at(offset(pos, 0, 1, 0));
  if (isOpenAir(above)) return true;
  if (!above.loaded || above.fenced || above.shapes?.length || above.isLava || above.isHazard) return false;
  const up2 = t.at(offset(pos, 0, 2, 0));
  return isOpenAir(up2);
}

function canFormCeilingPocket(t: any, targetPos: any) {
  const b = t.at(targetPos);
  if (!isBreathBreakable(b) || !b.shapes?.length) return false;
  if (hasAdjacentHazard(t, targetPos)) return false;

  // Water above or horizontally flooding into target destroys the air pocket
  // (water below target cannot flow upward in MC 1.20.1).
  const above = t.at(offset(targetPos, 0, 1, 0));
  if (!above.loaded || above.fenced || above.isWater || above.isLava || above.isHazard || above.isFalling) return false;
  for (const [dx, dz] of SIDES) {
    const side = t.at(offset(targetPos, dx, 0, dz));
    if (!side.loaded || side.fenced || (side.isWater && (!side.isWaterVolume || Number(side.properties?.level ?? 0) < 7))) {
      return false;
    }
  }

  // Must have at least ~2 vertical blocks total (water/air cell below + breached block) so player eye fits inside
  const below1 = offset(targetPos, 0, -1, 0);
  const b1 = t.at(below1);
  if (!b1.loaded || b1.fenced || b1.shapes?.length) return false;
  const below2 = offset(targetPos, 0, -2, 0);
  const b2 = t.at(below2);
  if (!b2.loaded || b2.fenced) return false;
  return !b2.shapes?.length || t.surfaceAt?.(below1) === below1.y;
}

function evaluateBreach(t: any, stancePose: any, targetPos: any, kind: any, route: any, approachMs: any, toolContext: any, opts: any, breachIntentExtra: Record<string, any> = {}) {
  const b = t.at(targetPos);
  if (!isBreathBreakable(b) || !b.shapes?.length) return null;
  if (opts.canAuthorizeDigCell && !opts.canAuthorizeDigCell(targetPos)) return null;

  if (kind === 'ceiling') {
    if (!canFormCeilingPocket(t, targetPos)) return null;
  } else {
    if (hasAdjacentHazard(t, targetPos)) return null;
    const dx = breachIntentExtra.dx ?? 0;
    const dz = breachIntentExtra.dz ?? 0;
    const beyond = t.at(offset(targetPos, dx, 0, dz));
    if (!isOpenAir(beyond) && !opensUpward(t, targetPos)) return null;
  }

  const quote = quoteDig(
    t,
    stancePose,
    targetPos,
    toolContext,
    {
      emergencyBreath: true,
      requireAirPocket: kind === 'ceiling',
      allowWater: true,
      allowFinalDurability: true,
      autoApproach: false,
      approachMs,
      dimension: opts.dimension,
      worldProfile: opts.worldProfile,
      blockPolicy: opts.blockPolicy,
      isProtectedCell: opts.isProtectedCell,
      airSupply: stancePose.airSupply,
      oxygenLevel: stancePose.oxygenLevel,
    },
  );
  if (!quote?.ok || !Number.isFinite(quote.expectedMs) || quote.expectedMs > (opts.maxBreachDigMs ?? 45000)) {
    return null;
  }

  const expectedMs = quote.expectedMs;
  const recoveryMs = approachMs + expectedMs;
  return {
    category: kind === 'ceiling' ? 'breach_ceiling' : 'breach_side',
    kind,
    requiresDig: true,
    groundGroup: 2,
    tier: 3,
    subRank: kind === 'ceiling' ? 0 : 1,
    pos: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
    targetPos: { x: targetPos.x, y: targetPos.y, z: targetPos.z },
    x: targetPos.x,
    y: targetPos.y,
    z: targetPos.z,
    block: b,
    route,
    approachMs,
    expectedMs,
    ms: recoveryMs,
    recoveryMs,
    submergedMs: recoveryMs,
    airMarginMs: quote.airMarginMs,
    motion: 'dig',
    quote,
    postBreakVerification: buildPostBreakVerification(targetPos),
  };
}

/**
 * Returns authorized/hazard-checked 1-block ceiling or side-wall air-pocket breach candidates.
 * Replaces the legacy `opensUpward` filter that wrongly rejected thick stone ceilings.
 */
export function findDrowningBreachCandidates(view: any, botPose: any, eyePosOrOpts: any = null, maybeOpts: Record<string, any> = {}) {
  if (!view || !botPose) return [];
  const opts = (eyePosOrOpts && typeof eyePosOrOpts.x === 'number')
    ? { ...maybeOpts, eye: eyePosOrOpts }
    : (eyePosOrOpts ?? {});
  const pose = normalizeBotPose(view, botPose, opts);
  if (!pose) return [];
  if (opts.safeOnly === true || opts.halted === true || opts.stopLatch?.halted === true || opts.allowBreach === false) {
    return [];
  }

  const t = typeof view.cached === 'function' ? view.cached() : view;
  const head = cell(pose.eye);
  const startWater = resolveWaterCell(t, pose.feet) ?? head;
  const toolContext = opts.toolContext ?? (pose.bot ? { bot: pose.bot } : {
    items: opts.items ?? [],
    held: opts.held ?? null,
    effects: opts.effects ?? {},
    helmetEffects: opts.helmetEffects ?? [],
    helmet: opts.helmet ?? null,
    airSupply: pose.airSupply,
    oxygenLevel: pose.oxygenLevel,
  });

  const bestByKey = new Map();
  const offerBreach = (cand: any) => {
    if (!cand) return;
    const k = key(cand.targetPos);
    const prev = bestByKey.get(k);
    if (!prev || cand.recoveryMs < prev.recoveryMs) bestByKey.set(k, cand);
  };

  // 1. Scan upward in the head column within reach (up to +4 blocks) to find chamber ceiling even in 3-high flooded rooms
  const groundedStart = pose.onGround !== false && t.surfaceAt?.(pose.feet) !== null;
  const startQuotePose = { ...pose, onGround: groundedStart };
  for (let dy = 1; dy <= 4; dy++) {
    const checkPos = offset(head, 0, dy, 0);
    const b = t.at(checkPos);
    if (!b.loaded) break;
    if (b.shapes?.length && !b.isAir) {
      offerBreach(evaluateBreach(t, startQuotePose, checkPos, 'ceiling', [], 0, toolContext, opts));
      break;
    }
  }

  // 2. Also check floating directly beneath ceiling (if startPose couldn't reach or if ceiling is above head)
  if (startWater.y !== head.y) {
    const up = offset(startWater, 0, 1, 0);
    const ub = t.at(up);
    if (ub.loaded && ub.shapes?.length) {
      const floatPose = { ...pose, feet: center(startWater), onGround: false };
      offerBreach(evaluateBreach(t, floatPose, up, 'ceiling', [], 0, toolContext, opts));
    }
  }

  // 3. Check 4 horizontal walls beside eye height
  for (const [dx, dz] of SIDES) {
    const sidePos = offset(head, dx, 0, dz);
    offerBreach(evaluateBreach(t, startQuotePose, sidePos, 'side', [], 0, toolContext, opts, { dx, dz }));
  }

  return [...bestByKey.values()].sort((a, b) =>
    (a.kind === 'ceiling' ? 0 : 1) - (b.kind === 'ceiling' ? 0 : 1) || a.recoveryMs - b.recoveryMs);
}

/**
 * Unified single-pass drowning & breath-escape planner (`planBreathEscape`).
 * Performs one bounded time-sliced 3D Dijkstra search and ranks:
 * (a) horizontal cave exit / open air, (b) dry shore / shallow seabed,
 * (c) sustainable open-water surface, (d) authorized 1-block ceiling/side air-pocket breach.
 */
export function planBreathEscape(view: any, botPose: any, opts: Record<string, any> = {}) {
  const pose = normalizeBotPose(view, botPose, opts);
  if (!view || !pose) {
    return { hazard: 'none', reason: 'invalid_pose', candidates: [], best: null, ascentOnly: null };
  }

  const t = typeof view.cached === 'function' ? view.cached() : view;
  const foot = t.at(pose.feet);
  const head = t.at(pose.eye);
  if (foot.isLava || head.isLava || pose.isInLava) {
    return { hazard: 'lava', reason: 'non_drowning_hazard', candidates: [], best: null, ascentOnly: null };
  }
  if (['fire', 'soul_fire'].includes(foot.name) || ['fire', 'soul_fire'].includes(head.name)) {
    return { hazard: 'fire', reason: 'non_drowning_hazard', candidates: [], best: null, ascentOnly: null };
  }
  if (head.isFullBlock) {
    return { hazard: 'suffocation', reason: 'non_drowning_hazard', candidates: [], best: null, ascentOnly: null };
  }

  const startWater = opts.start !== undefined
    ? (opts.start ? cell(opts.start) : null)
    : resolveWaterCell(t, pose.feet);
  if (!startWater) {
    return { hazard: 'none', reason: 'not_in_water', candidates: [], best: null, ascentOnly: null };
  }

  const nowFn = typeof opts.now === 'function' ? opts.now : () => performance.now();
  const timeBudgetMs = opts.timeBudgetMs ?? DEFAULT_BREATH_TIME_BUDGET_MS;
  const maxDistance = opts.maxDistance ?? DEFAULT_BREATH_MAX_DISTANCE;
  const maxNodes = opts.maxNodes ?? DEFAULT_BREATH_MAX_NODES;
  const limit = Math.max(1, opts.limit ?? 8);
  const safeOnly = Boolean(opts.safeOnly || opts.halted || opts.stopLatch?.halted || opts.allowBreach === false);
  const remainingAirMs = resolveRemainingAirMs({ airSupply: pose.airSupply, oxygenLevel: pose.oxygenLevel });
  const stageMs = Number.isFinite(remainingAirMs)
    ? Math.min(2600, Math.max(900, remainingAirMs - 300))
    : 2600;
  const maxBreachApproachMs = Number.isFinite(remainingAirMs) ? Math.max(1500, remainingAirMs) : 6000;

  const toolContext = opts.toolContext ?? (pose.bot ? { bot: pose.bot } : {
    items: opts.items ?? [],
    held: opts.held ?? null,
    effects: opts.effects ?? {},
    helmetEffects: opts.helmetEffects ?? [],
    helmet: opts.helmet ?? null,
    airSupply: pose.airSupply,
    oxygenLevel: pose.oxygenLevel,
  });

  const queue = new IndexedMinHeap((a, b) => a.ms - b.ms || b.pos.y - a.pos.y);
  const best = new Map();
  const exitsByKey = new Map();
  let openWaterBestMs = Infinity;
  let fastDryOrCaveCount = 0;
  let ascent = null;
  let timedOut = false;

  const clear = (from: any, to: any) => t.transitionBoxes(from, to).every((box: any) => !t.obstacles(box).length);
  const offer = (pos: any, ms: any, motion: any, parent: any, edge: any, firstBreathMs: any) => {
    const k = key(pos);
    if ((best.get(k) ?? Infinity) <= ms) return;
    best.set(k, ms);
    queue.set({ key: k, pos, ms, motion, parent, edge, firstBreathMs });
  };
  const recordCandidate = (cand: any) => {
    if (!cand) return;
    const k = `${cand.requiresDig ? 'dig' : cand.category}:${key(cell(cand.pos))}`;
    const prev = exitsByKey.get(k);
    if (!prev || cand.recoveryMs < prev.recoveryMs || (cand.recoveryMs === prev.recoveryMs && cand.tier < prev.tier)) {
      exitsByKey.set(k, cand);
    }
  };

  // Seed direct breaches reachable immediately from bot's current pose
  if (!safeOnly) {
    for (const c of findDrowningBreachCandidates(t, pose, { ...opts, toolContext, safeOnly: false })) {
      recordCandidate(c);
    }
  }

  const tStart = nowFn();
  const startKey = key(startWater);
  offer(startWater, 0, 'swim_up', null, null, null);

  let expanded = 0;
  while (queue.size > 0 && expanded < maxNodes) {
    if (expanded >= 32 && (expanded & 31) === 0 && (nowFn() - tStart) >= timeBudgetMs) {
      timedOut = true;
      break;
    }

    const node = queue.pop();
    expanded++;
    if (node.ms > (best.get(node.key) ?? Infinity)) continue;

    // Early cutoff when an immediate open-water surface exists (<=1500ms) and no close dry/cave exit
    // was found within 4000ms (VitalExit timeout window), avoiding scanning an entire infinite ocean.
    if (openWaterBestMs <= 1500 && fastDryOrCaveCount === 0 && node.ms > 4000) {
      break;
    }
    if (fastDryOrCaveCount >= limit && Number.isFinite(remainingAirMs) && node.ms > remainingAirMs) {
      break;
    }

    const p = node.pos;
    const isOrigin = node.key === startKey;
    const eyeHere = offset(center(p), 0, pose.eyeHeight, 0);
    let firstBreathMs = node.firstBreathMs;

    // (b2) Shallow seabed standing inside shallow water
    const bedY = t.surfaceAt(p);
    if (bedY !== null) {
      const bedEye = offset(center(p), 0, bedY - p.y + pose.eyeHeight, 0);
      if (t.breathable(bedEye) && t.hasBodyClearance(p, bedY)) {
        if (firstBreathMs == null) firstBreathMs = node.ms;
        const recMs = firstBreathMs;
        if (node.ms <= 4000) fastDryOrCaveCount++;
        recordCandidate({
          category: 'shallow_seabed',
          kind: 'shallow_seabed',
          requiresDig: false,
          groundGroup: 0,
          tier: 1,
          subRank: 1,
          pos: { x: p.x, y: bedY, z: p.z },
          ms: node.ms,
          recoveryMs: recMs,
          submergedMs: recMs,
          route: nodePath(node),
          motion: node.motion,
        });
      }
    }

    // (c2) Underwater door or bubble column air pocket (magma bubble column requires sneak!)
    const curBlock = t.at(p);
    const pocket = classifyUnderwaterBreathBlock(curBlock) ?? classifyUnderwaterBreathBlock(t.at(offset(p, 0, 1, 0)));
    if (pocket && t.hasBodyClearance(p)) {
      if (firstBreathMs == null) firstBreathMs = node.ms;
      const sneakNeeded = Boolean(pocket.requiresSneak || isMagmaColumnHazard(t, p));
      if (node.ms <= 4000) fastDryOrCaveCount++;
      recordCandidate({
        category: pocket.kind,
        kind: pocket.kind,
        requiresDig: false,
        requiresSneak: sneakNeeded,
        groundGroup: 0,
        tier: pocket.kind === 'underwater_door' ? 1 : (sneakNeeded ? 1.5 : 1),
        subRank: pocket.kind === 'underwater_door' ? 0 : (sneakNeeded ? 2 : 0),
        pos: { x: p.x, y: p.y, z: p.z },
        ms: node.ms + (sneakNeeded ? 350 : 0),
        recoveryMs: firstBreathMs + (sneakNeeded ? 350 : 0),
        submergedMs: firstBreathMs,
        route: nodePath(node),
        motion: sneakNeeded ? 'sneak_breath' : node.motion,
      });
    }

    // (c3) Non-halted enclosed deep-water 2-step wooden door air-pocket placement
    if (!safeOnly && !opts.stopLatch?.halted && node.ms <= 1200) {
      const invItems = toolContext?.items ?? opts.items ?? [];
      const woodenDoor = invItems.find((it: any) => typeof it?.name === 'string' && it.name.endsWith('_door') && it.name !== 'iron_door' && (it.count ?? 1) > 0);
      if (woodenDoor && curBlock.isWaterVolume && t.at(offset(p, 0, 1, 0)).isWaterVolume) {
        const supportPos = offset(p, 0, -1, 0);
        const sup = t.at(supportPos);
        if (sup.loaded && !sup.fenced && sup.isSolidFloor && !sup.isHazard) {
          const upperPos = offset(p, 0, 1, 0);
          const dim = opts.dimension ?? 'overworld';
          const prof = opts.worldProfile ?? 'local';
          const canPlaceCell = (cPos: any) => {
            if (opts.isProtectedCell?.(cPos, dim)) return false;
            if (typeof opts.blockPolicy?.checkWrite === 'function') {
              return Boolean(opts.blockPolicy.checkWrite({ action: 'place', worldProfile: prof, dimension: dim, pos: cPos, isTargetEmpty: true })?.allowed);
            }
            return true;
          };
          if (canPlaceCell(p) && canPlaceCell(upperPos)) {
            recordCandidate({
              category: 'place_underwater_door',
              kind: 'place_underwater_door',
              requiresDig: false,
              requiresDoorPlace: true,
              doorItem: woodenDoor.name,
              supportPos: { x: supportPos.x, y: supportPos.y, z: supportPos.z },
              groundGroup: 2,
              tier: 2.2,
              subRank: 0,
              pos: { x: p.x, y: p.y, z: p.z },
              ms: node.ms + 600,
              recoveryMs: node.ms + 600,
              submergedMs: node.ms + 600,
              route: nodePath(node),
              motion: 'place_door',
            });
          }
        }
      }
    }

    // (c) Open-water surface / confined air pocket above water
    if (t.breathable(eyeHere) && t.hasBodyClearance(p)) {
      if (firstBreathMs == null) firstBreathMs = node.ms;
      const treadClear = hasOverheadTreadClearance(t, p, pose.width, pose.height);
      if (treadClear && node.ms < openWaterBestMs) openWaterBestMs = node.ms;
      recordCandidate({
        category: treadClear ? 'open_water_surface' : 'water_air_pocket',
        kind: treadClear ? 'open_water_surface' : 'water_air_pocket',
        requiresDig: false,
        treadClear,
        groundGroup: 1,
        tier: treadClear ? 2 : 2.5,
        subRank: treadClear ? 0 : 1,
        pos: { x: p.x, y: p.y, z: p.z },
        ms: node.ms,
        recoveryMs: firstBreathMs,
        submergedMs: firstBreathMs,
        route: nodePath(node),
        motion: node.motion,
      });
    }

    // Ascent-only fallback tracking (only used when zero exits/breaches exist)
    if (p.y > startWater.y && node.ms <= stageMs &&
        (!ascent || p.y > ascent.pos.y || (p.y === ascent.pos.y && node.ms < ascent.ms))) {
      ascent = {
        pos: { x: p.x, y: p.y, z: p.z },
        route: nodePath(node),
        ms: node.ms,
        motion: node.motion,
        ascentOnly: true,
      };
    }

    // (a) Horizontal cave exits & (b1) dry shore banks adjacent to water cell p
    const floatY = Math.max(p.y, t.waterSurface(p) ?? p.y, isOrigin ? pose.feet.y : p.y);
    const maxDryY = Math.max(p.y + 1.25, floatY + 1.0);
    for (const [dx, dz] of SIDES) {
      for (const dy of [0, 1, -1]) {
        const col = offset(p, dx, dy, dz);
        if (distance(startWater, col) > maxDistance) continue;
        const colBlock = t.at(col);
        if (!colBlock.loaded || colBlock.fenced || colBlock.isWater || colBlock.isLava || colBlock.isHazard) continue;
        const y = t.surfaceAt(col);
        if (y === null || y > maxDryY || p.y - y > 1.5) continue;
        const next = { x: col.x, y, z: col.z };
        if (!t.breathable(offset(center(next), 0, pose.eyeHeight, 0)) || !clear(p, next)) continue;

        const stepMs = 550;
        const exitMs = node.ms + stepMs;
        const recMs = firstBreathMs ?? exitMs;
        const underCover = !t.at(offset(p, 0, 1, 0)).isAir;
        const isCaveExit = !t.breathable(eyeHere) && underCover && dy <= 0;
        const category = isCaveExit ? 'cave_exit' : 'dry_shore';
        if (exitMs <= 4000) fastDryOrCaveCount++;
        recordCandidate({
          category,
          kind: category,
          requiresDig: false,
          groundGroup: 0,
          tier: isCaveExit ? 0 : 1,
          subRank: 0,
          pos: next,
          ms: exitMs,
          recoveryMs: recMs,
          submergedMs: recMs,
          route: [...nodePath(node), { ...next, motion: 'escape' }],
          motion: 'escape',
        });
      }
    }

    // (d) Discover overhead/side 1-block air-pocket breaches at origin or reachable along short swim approach
    if (!safeOnly && node.ms <= maxBreachApproachMs) {
      const nodePose = {
        ...pose,
        feet: isOrigin ? pose.feet : center(p),
        eye: offset(isOrigin ? pose.feet : center(p), 0, pose.eyeHeight, 0),
        onGround: isOrigin ? pose.onGround !== false : (bedY === p.y),
      };
      const nodeRoute = nodePath(node);
      const headCell = cell(nodePose.eye);
      const aboveTarget = offset(headCell, 0, 1, 0);
      if (isBreathBreakable(t.at(aboveTarget))) {
        recordCandidate(evaluateBreach(t, nodePose, aboveTarget, 'ceiling', nodeRoute, node.ms, toolContext, opts));
      }
      for (const [dx, dz] of SIDES) {
        const sideTarget = offset(headCell, dx, 0, dz);
        if (isBreathBreakable(t.at(sideTarget))) {
          recordCandidate(evaluateBreach(t, nodePose, sideTarget, 'side', nodeRoute, node.ms, toolContext, opts, { dx, dz }));
        }
      }
    }

    // Expand 6-neighbor swim volume steps
    const curLevel = t.at(p).properties?.level ?? 0;
    for (const [dx, dy, dz] of SWIM_STEPS) {
      const next = offset(p, dx, dy, dz);
      if (distance(startWater, next) > maxDistance) continue;
      if ((best.get(key(next)) ?? Infinity) <= node.ms) continue;
      const b = t.at(next);
      if (!b.loaded || b.fenced || !b.isWaterVolume) continue;
      if (!clear(p, next)) continue;
      const level = b.properties?.level ?? 0;
      const stepMs = dy > 0 ? 300 + (level >= 8 ? 160 : 0) : dy < 0 ? 560 : 450 + Math.max(0, curLevel - level) * 35;
      const nextMotion = dy > 0 ? 'swim_up' : dy < 0 ? 'swim_down' : 'swim_horiz';
      offer(next, node.ms + stepMs, nextMotion, node, { ...next, motion: nextMotion }, firstBreathMs);
    }
  }

  const effectiveAirMs = Number.isFinite(remainingAirMs) ? remainingAirMs : Infinity;
  const lowAirBreachPriority = effectiveAirMs <= 7500;
  const rankBucket = (c: any) => {
    if (!c.requiresDig) {
      if ((c.submergedMs ?? c.recoveryMs) <= effectiveAirMs) {
        if (c.groundGroup === 0) return c.ms <= 3500 ? 0 : (lowAirBreachPriority ? 2.8 : (c.ms <= 5000 ? 0 : 2));
        if (c.category === 'open_water_surface') return lowAirBreachPriority && c.ms > 3500 ? 2.6 : 1;
        return 1.5; // confined water_air_pocket
      }
      if (c.category === 'open_water_surface') return 3.0;
      if (c.groundGroup === 0 && c.ms <= 6000) return 3.0;
      return 3.5;
    }
    if (Number.isFinite(c.airMarginMs) && c.airMarginMs > 0) {
      return (lowAirBreachPriority ? 1.8 : 2.5) + (c.kind === 'ceiling' ? 0 : 0.1);
    }
    return 4.5 + (c.kind === 'ceiling' ? 0 : 0.1);
  };

  const candidates = [...exitsByKey.values()].sort((a, b) =>
    rankBucket(a) - rankBucket(b) ||
    a.recoveryMs - b.recoveryMs ||
    a.ms - b.ms ||
    a.tier - b.tier ||
    (a.subRank ?? 0) - (b.subRank ?? 0) ||
    b.pos.y - a.pos.y);

  const nonDigCandidates = candidates.filter((c) => !c.requiresDig);
  const fastestNonDigMs = nonDigCandidates[0]?.ms ?? null;

  // Ascent-only fallback is ONLY exposed when zero full exits/breaches exist.
  const finalAscent = candidates.length === 0 ? ascent : null;

  const ox = pose.oxygenLevel;
  const lowAir = Number.isFinite(remainingAirMs) && (
    Number.isFinite(pose.airSupply) ? pose.airSupply <= 200 : ox <= 10
  );
  let hazard = 'none';
  if (isEyeSubmerged(t, pose.eye) && (lowAir || remainingAirMs <= 0)) {
    if (nonDigCandidates.length === 0 || remainingAirMs <= 1500 || (Number.isFinite(ox) && ox <= 3)) {
      hazard = 'drowning';
    } else if (fastestNonDigMs == null || fastestNonDigMs + 750 >= remainingAirMs) {
      hazard = 'drowning';
    }
  }

  const bestCandidate = candidates[0] ?? finalAscent ?? null;
  const reason = candidates.length > 0
    ? (timedOut ? 'partial_budget_escape_found' : 'escape_found')
    : finalAscent
      ? (safeOnly ? 'safe_only_ascent_fallback' : 'ascent_fallback')
      : (safeOnly ? 'safe_only_no_escape' : 'no_escape');

  return {
    hazard,
    reason,
    candidates,
    best: bestCandidate,
    ascentOnly: finalAscent,
    stats: { expanded, timedOut, elapsedMs: nowFn() - tStart },
  };
}
