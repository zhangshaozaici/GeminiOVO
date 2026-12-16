export const META = Object.freeze({
  id: 'travel',
  version: 1,
  description: 'Segmented point, anchor, entity, and bounded escort/follow navigation.',
});

const RETRYABLE_ENTITY_REASONS = new Set([
  'no_stance',
  'search_budget',
  'no_path',
  'stuck',
  'transient_interrupt',
  'target_gone',
  'out_of_reach',
  'timeout',
]);
const isPoint = (p) => p && [p.x, p.y, p.z].every(Number.isFinite);
const horizontal = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

export function journeyEditDefaults(intent) {
  if (intent === 'surface' || intent === 'level') return { maxBreak: 128, maxPlace: 64 };
  if (intent === 'overland') return { maxBreak: 32, maxPlace: 32 };
  return { maxBreak: 32, maxPlace: 32 };
}

export async function run(params = {}, ctx = {}) {
  const { mc, helpers, budget } = ctx;
  const fail = (opts = {}) => helpers.failReceipt({
    playbook: 'travel',
    ...((opts.reason === 'paused_by_reflex' || opts.reason === 'enroute_detour_yield') && { status: 'checkpoint' }),
    ...opts,
  });
  const intent = params.intent;
  const mode = params.mode ?? (
    params.follow || intent === 'escort' ? 'follow'
      : (params.entityId != null || params.player || params.name ? 'entity' : params.returnTo || intent === 'retreat_home' ? 'return' : 'point')
  );
  const route = params.route ?? (intent === 'retreat_home' || intent === 'dry_shore' ? 'safe' : 'wilderness');
  const range = params.range ?? (intent === 'exact' ? 0.75 : (params.near || intent === 'work_face' || intent === 'dry_shore' ? 3 : 2));
  const segmentDist = params.segmentDist;
  const maxBreak = route === 'safe' ? 0 : params.maxBreak;
  const maxPlace = route === 'safe' ? 0 : params.maxPlace;

  let snap = await mc.observe({ what: 'state' });
  const estTarget = intent === 'retreat_home'
    ? (params.returnTo ?? params.to ?? params.anchor ?? params.home ?? params.baseAnchor ?? helpers.runtimePoint(ctx, snap, 'home', 'baseAnchor', 'homeHint'))
    : (params.to ?? params.near ?? params.returnTo ?? params.overland ?? params.anchor ?? null);
  const estDist = estTarget && isPoint(snap?.pos)
    ? (Number.isFinite(estTarget.y) ? helpers.dist3(snap.pos, estTarget) : horizontal(snap.pos, estTarget))
    : 0;
  const timeoutMs = params.timeoutMs ?? Math.max(25_000, Math.min(90_000, Math.round(estDist * 450)));
  const leashOpt = params.leash != null && params.anchor ? { pos: params.anchor, radius: params.leash } : null;
  const arrived = (fields, target = null, edits = { broken: 0, placed: 0 }, effects = 'confirmed') => ({
    ...helpers.buildReceipt({ status: 'ok', playbook: 'travel', confirmed: 1, remaining: 0, ...fields, stateSummary: helpers.summarizeState(snap) }),
    ...fields,
    reached: true, pos: snap.pos, edits, effects, ...(target && { distance: helpers.dist3(snap.pos, target) }), ...(intent && { intent }),
  });
  const editsUsed = { broken: 0, placed: 0 };
  let journeyAttempts = 0, journeyEffects = 'confirmed';
  let deadline = Date.now() + timeoutMs;
  const defaults = journeyEditDefaults(intent);
  const remainingEdits = () => ({
    maxBreak: Math.max(0, (maxBreak ?? defaults.maxBreak) - editsUsed.broken),
    maxPlace: Math.max(0, (maxPlace ?? defaults.maxPlace) - editsUsed.placed),
  });
  const editCapsOf = (c) => (route === 'safe' ? { maxBreak: 0, maxPlace: 0 } : { maxBreak: Math.min(128, c.maxBreak), maxPlace: Math.min(64, c.maxPlace) });
  const journeyOptions = {
    route, ...(leashOpt && { leash: leashOpt }),
    ...(route === 'wilderness' && params.allowBridge !== undefined && { allowBridge: params.allowBridge }),
    ...(route === 'wilderness' && params.allowPillar !== undefined && { allowPillar: params.allowPillar }),
  };
  const recordJourney = (r) => {
    editsUsed.broken += r?.edits?.broken ?? 0;
    editsUsed.placed += r?.edits?.placed ?? 0;
    const proof = helpers.classifyReceipt(r);
    if (proof.isUnknown) journeyEffects = 'unknown';
    else if (proof.isPartial && journeyEffects !== 'unknown') journeyEffects = 'partial';
    if (isPoint(r?.pos)) snap = { ...snap, pos: r.pos };
    return proof;
  };
  const journeyFailure = (r) => fail({ ...helpers.mutationFailure(r, 'no_path'), attempts: journeyAttempts, effects: journeyEffects, edits: editsUsed, remaining: 1, snap });
  const runGoalLeg = async (goal) => {
    const destPt = isPoint(goal?.overland) ? goal.overland : isPoint(goal?.level?.near) ? goal.level.near : null;
    const targetY = Number.isFinite(goal?.level?.y) ? goal.level.y : null;
    let bestDist = destPt && isPoint(snap?.pos) ? helpers.dist3(snap.pos, destPt) : Infinity;
    let bestY = targetY !== null && isPoint(snap?.pos) ? Math.abs(snap.pos.y - targetY) : Infinity;
    let noProg = 0, move;
    do {
      const before = snap?.pos, used = editsUsed.broken + editsUsed.placed;
      let caps;
      if (journeyAttempts > 0 && deadline - Date.now() < 1000) return { reason: 'timeout' };
      const legT0 = Date.now();
      move = await helpers.retryOnReflexPause(async () => {
        if (budget?.remainingWrite?.() === 0) return { reason: 'budget_slice' };
        caps = remainingEdits(); journeyAttempts++;
        let r;
        try { r = await mc.move({ ...goal, ...journeyOptions, range: Math.min(8, range), ...editCapsOf(caps), timeoutMs: Math.max(1000, Math.min(120_000, deadline - Date.now())) }); }
        catch (err) { if (err instanceof TypeError) return { reason: 'unsupported_goal' }; throw err; }
        const proof = recordJourney(r);
        if (!proof.isUnknown && (!r || (r.reached && !isPoint(r.pos)))) return { reason: 'unsupported_goal' };
        return r;
      }, { allowPartial: true });
      const proof = helpers.classifyReceipt(move);
      if (proof.isReflexPause) deadline += Math.max(0, Date.now() - legT0);
      if (proof.isUnknown || proof.isReflexPause || move.reached || move.reason === 'enroute_detour_yield' || move.reason === 'oscillation_loop' || move.diagnosis?.code === 'oscillation_loop' || !(helpers.canContinueEditLeg(move, caps) || RETRYABLE_ENTITY_REASONS.has(move.reason))) break;
      const edited = editsUsed.broken + editsUsed.placed > used, moved = before && snap?.pos ? helpers.dist3(before, snap.pos) : 0;
      if (destPt && isPoint(snap?.pos)) {
        const d = helpers.dist3(snap.pos, destPt);
        if (d < bestDist - 0.5) { bestDist = d; noProg = 0; } else if (!edited) noProg++;
        if (!(edited || d < bestDist - 0.5 || (moved >= 0.25 && noProg < 2))) break;
      } else if (targetY !== null && isPoint(snap?.pos)) {
        const g = Math.abs(snap.pos.y - targetY);
        if (g < bestY - 0.5) { bestY = g; noProg = 0; } else if (!edited) noProg++;
        if (!(edited || g < bestY - 0.5 || (moved >= 0.25 && noProg < 2))) break;
      } else if (!(edited || moved >= 0.25)) break;
    } while (Date.now() + 1000 <= deadline);
    return move;
  };

  if (['surface', 'level', 'overland'].includes(intent)) {
    if (intent === 'surface' && (snap?.dimension === 'the_nether' || snap?.dimension === 'minecraft:the_nether')) {
      return fail({ reason: 'surface_unsupported_in_nether', snap });
    }
    const point = params.to ?? params.near ?? params.returnTo;
    const goal = intent === 'surface' ? { surface: params.surface ?? true }
      : intent === 'level' ? { level: params.level ?? (point && { y: point.y, near: point }) }
        : { overland: params.overland ?? point };
    if (goal[intent] == null) return fail({ reason: 'bad_target', snap });
    const spec = goal[intent];
    if (typeof spec === 'object' && intent !== 'surface') goal[intent] = { ...spec, range: spec.range ?? Math.min(8, range) };
    let move = await runGoalLeg(goal);
    const around = intent === 'level' ? spec.near : intent === 'overland' ? spec : null;
    if (move.reason === 'unsupported_goal' && intent === 'level' && isPoint(snap?.pos)) {
      const to = { x: around?.x ?? snap.pos.x, y: spec.y, z: around?.z ?? snap.pos.z };
      move = await helpers.moveSegmented(to, { ...journeyOptions, ...remainingEdits(), segmentDist, snap, to, range: .1,
        timeoutMs: Math.max(1000, deadline - Date.now()) });
      journeyAttempts += move.attempts ?? 0;
      recordJourney(move);
    }
    if (helpers.classifyReceipt(move).isUnknown || !move.reached) return journeyFailure(move);
    const atGoal = isPoint(snap?.pos) && (intent === 'surface'
      ? snap.pos.y >= (spec?.minY ?? -Infinity)
      : (intent !== 'level' || Math.abs(snap.pos.y - spec.y) <= .1 + 1e-6) &&
        (!around || (goal[intent].range === 0
          ? Math.floor(snap.pos.x) === Math.floor(around.x) && Math.floor(snap.pos.z) === Math.floor(around.z)
          : horizontal(snap.pos, around) <= goal[intent].range + 1e-6)));
    if (!atGoal) return journeyFailure({ reason: 'out_of_reach' });
    return arrived({ attempts: journeyAttempts }, null, editsUsed, journeyEffects);
  }

  if (mode === 'boat') {
    const dest = params.to ?? params.near;
    if (!isPoint(dest)) return fail({ reason: 'bad_target', snap });
    const isBoatName = (n) => typeof n === 'string' && /_(chest_)?(boat|raft)$/.test(n);
    const isBoatEnt = (e) => typeof e?.name === 'string' && /(boat|raft)$/.test(e.name);
    const countBoats = (inv) => Object.entries(inv ?? {}).reduce((s, [k, v]) => s + (v > 0 && isBoatName(k) ? v : 0), 0);
    const findBoatItem = (inv) => Object.keys(inv ?? {}).find((k) => (inv[k] ?? 0) > 0 && isBoatName(k)) ?? null;
    const recoverBoat = params.recoverBoat !== false;
    const boatsBefore = countBoats(snap.inventory);
    let boatEnt = ((await mc.find({ kind: 'entities', radius: 10, limit: 16 })) ?? []).find(isBoatEnt) ?? null;
    let placedBoat = false;
    if (!boatEnt) {
      const boatItem = findBoatItem(snap.inventory);
      if (!boatItem) return fail({ reason: 'missing_boat', snap });
      const eq = await mc.equip({ item: boatItem, destination: 'hand' });
      const eqProof = helpers.classifyReceipt(eq);
      if (eqProof.isUnknown) return fail({ ...helpers.mutationFailure(eq, 'equip_boat_unconfirmed'), snap });
      if (eqProof.isNotSent || eq?.equipped === false) return fail({ reason: eq?.reason ?? 'equip_boat_failed', snap });
      let waterCell = { x: Math.floor(snap.pos.x + Math.sign(dest.x - snap.pos.x)), y: Math.floor(snap.pos.y) - 1, z: Math.floor(snap.pos.z + Math.sign(dest.z - snap.pos.z)) };
      if (typeof mc.find === 'function') {
        const waters = await mc.find({ kind: 'blocks', name: 'water', radius: 5, limit: 8 }).catch(() => []);
        if (Array.isArray(waters) && waters.length > 0) {
          waters.sort((a, b) => helpers.dist3(snap.pos, a.pos) - helpers.dist3(snap.pos, b.pos));
          waterCell = waters[0].pos;
        }
      }
      const placed = await mc.use({ via: 'block', held: boatItem, aim: { pos: waterCell, normal: { x: 0, y: 1, z: 0 } }, autoApproach: true });
      const pProof = helpers.classifyReceipt(placed);
      if (pProof.isUnknown) return fail({ ...helpers.mutationFailure(placed, 'boat_place_unconfirmed'), snap });
      if (pProof.isNotSent || (placed?.status !== 'ok' && placed?.status !== 'partial')) return fail({ reason: placed?.reason ?? 'boat_place_failed', snap });
      placedBoat = true;
      boatEnt = ((await mc.find({ kind: 'entities', radius: 8, limit: 16 })) ?? []).find(isBoatEnt) ?? null;
      if (!boatEnt) return fail({ reason: 'boat_entity_not_confirmed', effects: 'unknown', snap });
    }
    const boarded = await mc.use({ via: 'entity', aim: { entityId: boatEnt.id }, autoApproach: true });
    if (helpers.classifyReceipt(boarded).isUnknown) return fail({ reason: 'boat_board_unconfirmed', effects: 'unknown', snap });
    snap = await mc.observe({ what: 'state' });
    if (!snap.inVehicle && !snap.vehicle) return fail({ reason: 'boat_board_not_confirmed', effects: 'partial', snap });
    let reached = false, stagnant = 0, prevDist = horizontal(snap.pos, dest);
    for (let s = 0; s < 600 && Date.now() < deadline && !budget?.nearLimit?.(4, 8); s++) {
      if (prevDist <= Math.max(2, range)) { reached = true; break; }
      const targetYaw = Math.atan2(-(dest.x - snap.pos.x), -(dest.z - snap.pos.z));
      await mc.look({ yaw: targetYaw, pitch: 0, instant: true });
      const curYaw = Number.isFinite(snap.yaw) ? snap.yaw : (Number.isFinite(snap.vehicle?.yaw) ? snap.vehicle.yaw : targetYaw);
      let yawDiff = targetYaw - curYaw;
      while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
      while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
      if (Math.abs(yawDiff) > 0.35) {
        await mc.control({ action: yawDiff > 0 ? 'left' : 'right', active: true, durationMs: Math.min(350, Math.max(120, Math.round(Math.abs(yawDiff) * 180))) });
      }
      await mc.control({ action: 'forward', active: true, durationMs: 450 });
      snap = await mc.observe({ what: 'state' });
      if (!snap.inVehicle && !snap.vehicle) break;
      const d = horizontal(snap.pos, dest);
      if (d <= Math.max(2, range)) { reached = true; break; }
      if (prevDist - d < 0.15) { if (++stagnant >= 4) break; } else stagnant = 0;
      prevDist = d;
    }
    if (snap.inVehicle || snap.vehicle) {
      const disRes = await mc.control({ action: 'dismount', active: true, durationMs: 600 });
      snap = await mc.observe({ what: 'state' });
      if ((snap.inVehicle || snap.vehicle) && disRes?.reason === 'unsafe_dismount_location') {
        return fail({ reason: 'unsafe_dismount_location', effects: 'partial', snap });
      }
    }
    if (snap.inVehicle || snap.vehicle) return fail({ reason: 'boat_dismount_unconfirmed', effects: 'unknown', snap });
    let boatRecovered = false;
    if (recoverBoat && boatEnt) {
      const beforeRec = countBoats(snap.inventory);
      const atk = await mc.attack({ entityId: boatEnt.id, maxHits: 3, radius: 6, mode: 'melee' });
      if (!helpers.classifyReceipt(atk).isUnknown) {
        await mc.wait({ durationMs: 400, until: 'inventory' }).catch(() => {});
        if (typeof helpers.sweepDrops === 'function') {
          await helpers.sweepDrops({ origin: boatEnt.pos ?? snap.pos, radius: 6, match: isBoatName, maxMoves: 4 }).catch(() => {});
        }
        snap = await mc.observe({ what: 'state' });
        const afterRec = countBoats(snap.inventory);
        boatRecovered = afterRec > beforeRec || (placedBoat && afterRec >= boatsBefore);
      }
    }
    if (!reached) return fail({ reason: 'boat_crossing_incomplete', effects: 'partial', boatRecovered, snap });
    return arrived({ mode: 'boat', boatRecovered }, dest, editsUsed, 'confirmed');
  }

  if (mode === 'swim') {
    const dest = params.to ?? params.near;
    if (!isPoint(dest)) return fail({ reason: 'bad_target', snap });
    const legSpan = Math.max(6, Math.min(16, segmentDist ?? 12));
    const totalDist = helpers.dist3(snap.pos, dest);
    const maxLegs = Math.max(1, Math.ceil(totalDist / legSpan) + 2);
    let swimEffects = 'confirmed';
    let stagnantLegs = 0;
    for (let i = 1; i <= maxLegs; i++) {
      const remDist = helpers.dist3(snap.pos, dest);
      if (remDist <= range || (i > 1 && remDist <= Math.max(2, range))) break;
      if (Date.now() >= deadline) return fail({ reason: 'timeout', effects: swimEffects, edits: editsUsed, snap });
      const isFinal = remDist <= legSpan || i === maxLegs;
      const stepFrac = isFinal ? 1 : Math.min(1, legSpan / remDist);
      const wp = isFinal ? dest : {
        x: Math.round(snap.pos.x + (dest.x - snap.pos.x) * stepFrac),
        y: Math.round(snap.pos.y + (dest.y - snap.pos.y) * stepFrac),
        z: Math.round(snap.pos.z + (dest.z - snap.pos.z) * stepFrac),
      };
      if (!isFinal && typeof mc.observe === 'function' && helpers.dist3(snap.pos, wp) <= 46) {
        const col = [-1, 0, 1, 2, 3].map((dy) => ({ x: wp.x, y: wp.y + dy, z: wp.z })).filter((c) => c.y >= -64 && c.y <= 319);
        const obs = await mc.observe({ what: 'blocks', positions: col }).catch(() => null);
        const waterYs = (Array.isArray(obs?.blocks) ? obs.blocks : [])
          .filter((b) => b?.state === 'known' && (b.block === 'water' || b.block === 'flowing_water'))
          .map((b) => b.pos.y);
        if (waterYs.length > 0) wp.y = Math.max(...waterYs);
      }
      const caps = route === 'safe'
        ? { maxBreak: 0, maxPlace: 0 }
        : helpers.moveEditCaps(remainingEdits());
      const stepRes = await mc.move({
        to: wp,
        route,
        ...caps,
        range: isFinal ? Math.min(8, range) : 2.5,
        timeoutMs: Math.max(1000, Math.min(20_000, deadline - Date.now())),
      });
      editsUsed.broken += stepRes?.edits?.broken ?? 0;
      editsUsed.placed += stepRes?.edits?.placed ?? 0;
      const proof = helpers.classifyReceipt(stepRes);
      if (proof.isUnknown) return fail({ ...helpers.mutationFailure(stepRes, 'swim_unconfirmed'), edits: editsUsed, snap });
      if (proof.isPartial) swimEffects = 'partial';
      snap = await mc.observe({ what: 'state' });
      const isOsc = stepRes?.reason === 'oscillation_loop' || stepRes?.diagnosis?.code === 'oscillation_loop';
      if (isOsc) return fail({ reason: 'oscillation_loop', effects: swimEffects, edits: editsUsed, snap });
      // Mid-swim oxygen pause if air is getting low
      if (!isFinal && ((snap.oxygen != null && snap.oxygen <= 12) || (snap.airSupply != null && snap.airSupply <= 180))) {
        const surf = await mc.move({ surface: true, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 6000 }).catch(() => null);
        if (surf && helpers.classifyReceipt(surf).isUnknown) {
          return fail({ ...helpers.mutationFailure(surf, 'swim_surface_unconfirmed'), edits: editsUsed, snap });
        }
        await mc.wait({ durationMs: 600 }).catch(() => {});
        snap = await mc.observe({ what: 'state' });
      }
      if (isFinal) {
        if (!stepRes?.reached && helpers.dist3(snap.pos, dest) > Math.max(2, range)) {
          return fail({ reason: stepRes?.reason ?? 'swim_incomplete', effects: swimEffects, edits: editsUsed, snap });
        }
        break;
      }
      const nextDist = helpers.dist3(snap.pos, dest);
      const madeProgress = nextDist < remDist - 0.5;
      if (proof.isReflexPause) {
        await mc.wait({ durationMs: 400 }).catch(() => {});
        snap = await mc.observe({ what: 'state' });
        const postWaitProgress = helpers.dist3(snap.pos, dest) < remDist - 0.5;
        stagnantLegs = (madeProgress || postWaitProgress) ? 0 : stagnantLegs + 1;
        if (stagnantLegs >= 2) {
          return fail({ reason: stepRes?.reason ?? 'paused_by_reflex', effects: swimEffects, edits: editsUsed, snap });
        }
        continue;
      }
      if (!stepRes?.reached && !madeProgress) {
        if (stepRes?.reason === 'no_path') {
          return fail({ reason: 'no_path', effects: swimEffects, edits: editsUsed, snap });
        }
        stagnantLegs++;
        if (stagnantLegs >= 2) {
          return fail({ reason: stepRes?.reason ?? 'swim_stalled', effects: swimEffects, edits: editsUsed, snap });
        }
      } else {
        stagnantLegs = 0;
      }
    }
    return arrived({ mode: 'swim' }, dest, editsUsed, swimEffects);
  }

  if (mode === 'entity' || mode === 'follow') {
    const durationMs = Math.min(20_000, params.durationMs ?? 5000);
    const steps = mode === 'follow' ? Math.max(1, params.steps ?? 3) : 3;
    const desiredRange = params.range ?? 2.5;
    const clampedMoveRange = Math.max(0, Math.min(8, desiredRange));
    const entityCategory = params.category ?? (params.player ? 'player' : undefined);
    const entityQuery = () => ({
      kind: 'entities',
      ...(entityCategory && { category: entityCategory }),
      ...(params.player && { username: params.player }),
      ...(params.name && { name: params.name }),
      radius: params.radius ?? 96,
      limit: params.player ? 1 : 16,
    });
    const entityMaxBreak = maxBreak ?? 16;
    const entityMaxPlace = maxPlace ?? 16;
    const stepTimeoutMs = Math.max(1000, Math.min(120_000, timeoutMs));

    let lastEntity = null;
    let lastTargetId = params.entityId ?? null;
    let stepsRan = 0;
    let totalAttempts = 0;
    let consecutiveFailures = 0;
    let lastStepReached = false;
    let lastReason = null, effects = 'confirmed';
    const edits = { broken: 0, placed: 0 };

    for (let step = 0; step < steps; step++) {
      if (budget?.nearLimit?.(4, 8)) break;
      let targetId = params.entityId ?? null;
      let match = null;
      if (
        (targetId == null || (params.leash != null && params.anchor) || params.player || params.name || (mode === 'entity' && step > 0))
        && typeof mc.find === 'function'
      ) {
        const entities = await mc.find(entityQuery());
        match = targetId != null
          ? entities.find((e) => e.id === targetId)
          : entities.find((e) =>
              (params.player ? (e.username === params.player || e.name === params.player) : (!params.name || e.name === params.name))
            );
        if (targetId == null && !match) {
          return fail({ reason: 'target_missing', confirmed: 0, attempts: Math.max(1, totalAttempts || step + 1), effects, edits, decision: ['wait_for_target', 'ask_player_position'], snap });
        }
        if (match) {
          targetId = match.id;
          lastEntity = match;
        }
      }
      lastTargetId = targetId;
      if (params.leash != null && params.anchor && match?.pos && helpers.dist3(params.anchor, match.pos) > params.leash) {
        return fail({ reason: 'beyond_leash', confirmed: 0, remaining: Math.round(helpers.dist3(params.anchor, match.pos)), decision: ['return_to_anchor', 'expand_leash'], snap });
      }

      if (match?.pos && snap?.pos && helpers.dist3(snap.pos, match.pos) <= desiredRange) {
        stepsRan++;
        consecutiveFailures = 0;
        lastStepReached = true;
        if (mode !== 'follow') break;
        if (step + 1 < steps) {
          await mc.wait({ durationMs: Math.min(2000, Math.floor(durationMs / steps)) });
          snap = await mc.observe({ what: 'state' });
        }
        continue;
      }

      const res = await helpers.retryOnReflexPause(async () => {
        totalAttempts++;
        const result = await mc.move({
          entityId: targetId,
          range: clampedMoveRange,
          route,
          maxBreak: Math.min(128, Math.max(0, entityMaxBreak - edits.broken)),
          maxPlace: Math.min(64, Math.max(0, entityMaxPlace - edits.placed)),
          ...(params.allowBridge !== undefined && route === 'wilderness' ? { allowBridge: params.allowBridge } : {}),
          ...(params.allowPillar !== undefined && route === 'wilderness' ? { allowPillar: params.allowPillar } : {}),
          timeoutMs: stepTimeoutMs,
          ...(leashOpt ? { leash: leashOpt } : {}),
        });
        edits.broken += result?.edits?.broken ?? 0;
        edits.placed += result?.edits?.placed ?? 0;
        return result;
      }, { allowPartial: true });
      stepsRan++;
      const proof = helpers.classifyReceipt(res);
      if (proof.isUnknown) return fail({ ...helpers.mutationFailure(res), confirmed: 0, attempts: totalAttempts, edits });
      if (proof.isPartial) effects = 'partial';
      let stepReached = res?.reached === true;
      let liveEntities = null;
      if (!stepReached && targetId != null) {
        const [freshSnap, foundEntities] = await Promise.all([
          mc.observe({ what: 'state' }),
          typeof mc.find === 'function'
            ? mc.find(entityQuery()).catch(() => [])
            : Promise.resolve([]),
        ]);
        liveEntities = foundEntities;
        if (freshSnap) snap = freshSnap;
        const liveEnt = Array.isArray(liveEntities) ? liveEntities.find((e) => e.id === targetId) : null;
        if (liveEnt) lastEntity = liveEnt;
        if (liveEnt?.pos && freshSnap?.pos && helpers.dist3(freshSnap.pos, liveEnt.pos) <= desiredRange) {
          stepReached = true;
        }
      }
      if (!stepReached) {
        lastReason = res?.reason ?? 'no_path';
        if (mode !== 'follow') {
          const canRetry = step + 1 < steps && RETRYABLE_ENTITY_REASONS.has(lastReason);
          if (canRetry) {
            lastStepReached = false;
            continue;
          }
          return fail({ reason: lastReason, confirmed: 0, attempts: totalAttempts, effects, edits, decision: ['switch_to_wilderness_route', 'abort_approach'], snap });
        }
        consecutiveFailures++;
        lastStepReached = false;
        if (consecutiveFailures >= 2) {
          return fail({ reason: lastReason, confirmed: 0, attempts: totalAttempts, effects, edits, decision: ['switch_to_wilderness_route', 'wait_for_target'], snap });
        }
      } else {
        consecutiveFailures = 0;
        lastStepReached = true;
        if (res?.pos) snap = { ...snap, pos: res.pos };
        else snap = (await mc.observe({ what: 'state' })) ?? snap;
        if (mode !== 'follow') break;
      }
      // Skip fixed chase wait when target is out of range or moving away; stationary pauses are handled at step start.
      if (mode === 'follow' && step + 1 < steps && stepReached && match?.pos && res?.pos && helpers.dist3(res.pos, match.pos) <= desiredRange) {
        const checkEntities = await mc.find(entityQuery()).catch(() => []);
        const latestEnt = Array.isArray(checkEntities) ? checkEntities.find((e) => e.id === targetId) : null;
        const stillNear = Boolean(latestEnt?.pos && helpers.dist3(res.pos, latestEnt.pos) <= desiredRange);
        const movingAway = Boolean(latestEnt?.pos && helpers.dist3(res.pos, latestEnt.pos) > helpers.dist3(res.pos, match.pos) + 0.5);
        if (stillNear && !movingAway) {
          await mc.wait({ durationMs: Math.min(600, Math.floor(durationMs / steps)) });
        }
      }
    }

    snap = await mc.observe({ what: 'state' });
    let withinFinalRange = lastStepReached && stepsRan > 0;
    if (mode === 'follow' && !withinFinalRange && stepsRan > 0 && lastTargetId != null) {
      const entities = await mc.find(entityQuery()).catch(() => []);
      const liveEnt = entities.find((e) => e.id === lastTargetId);
      if (liveEnt?.pos && snap?.pos && helpers.dist3(snap.pos, liveEnt.pos) <= desiredRange) {
        withinFinalRange = true;
      }
    }

    if (!withinFinalRange) {
      return fail({
        reason: lastReason ?? (stepsRan === 0 ? 'budget_slice' : 'no_path'),
        confirmed: 0,
        attempts: totalAttempts || stepsRan, effects, edits,
        decision: ['switch_to_wilderness_route', 'abort_approach'],
        snap,
      });
    }

    return arrived({
      attempts: totalAttempts,
      checkpoint: lastEntity ? { targetId: lastEntity.id } : undefined,
    }, lastEntity?.pos, edits, effects);
  }

  let target = intent === 'retreat_home' ? (params.returnTo ?? params.to ?? params.anchor ?? params.home ?? params.baseAnchor ??
    helpers.runtimePoint(ctx, snap, 'home', 'baseAnchor', 'homeHint'))
    : (params.to ?? params.near ?? params.returnTo ?? params.anchor);
  if (!target && intent === 'retreat_home') {
    const rawHome = ctx?.runtimeCtx?.home ?? snap?.home ?? ctx?.runtimeCtx?.baseAnchor ?? snap?.baseAnchor ?? ctx?.runtimeCtx?.homeHint ?? snap?.homeHint ?? null;
    if (isPoint(rawHome) && rawHome.dimension && snap?.dimension && rawHome.dimension !== snap.dimension) {
      target = rawHome;
    } else {
      return fail({ reason: 'missing_home', decision: ['ask_home_position'], snap });
    }
  }
  if (intent === 'retreat_home' && target?.dimension && snap?.dimension && target.dimension !== snap.dimension) {
    const portals = typeof mc.find === 'function'
      ? await mc.find({ kind: 'blocks', name: 'nether_portal', radius: 64, limit: 4 }).catch(() => [])
      : [];
    if (Array.isArray(portals) && portals.length > 0 && portals[0]?.pos) {
      target = portals[0].pos;
    } else {
      return fail({ reason: 'home_in_other_dimension', targetDimension: target.dimension, currentDimension: snap.dimension, snap });
    }
  }
  if (!isPoint(target)) {
    return fail({ reason: 'bad_target', decision: ['provide_valid_coordinates'], snap });
  }

  if (params.anchor && params.leash != null && helpers.dist3(params.anchor, target) > params.leash) {
    return fail({ reason: 'beyond_leash', confirmed: 0, remaining: Math.round(helpers.dist3(params.anchor, target)), decision: ['return_to_anchor', 'expand_leash'], snap });
  }

  const near = !intent && !params.to ? params.near : undefined;
  const startDist = snap?.pos ? helpers.dist3(snap.pos, target) : Infinity;
  if (startDist <= range && intent !== 'work_face' && intent !== 'dry_shore') {
    return arrived({ attempts: 0 }, target);
  }

  if (intent === 'work_face') {
    const op = params.workOp ?? 'use', block = helpers.floorPos(target);
    const mv = await mc.move({
      work: { op, targets: [block], reach: Math.max(0.1, Math.min(op === 'dig' ? 4.5 : 4, range)) },
      route, maxBreak: Math.min(128, maxBreak ?? 32), maxPlace: Math.min(64, maxPlace ?? 32),
      ...(route === 'wilderness' && params.allowBridge !== undefined && { allowBridge: params.allowBridge }),
      ...(route === 'wilderness' && params.allowPillar !== undefined && { allowPillar: params.allowPillar }),
      ...(leashOpt && { leash: leashOpt }), timeoutMs: Math.min(120_000, timeoutMs),
    });
    if (helpers.classifyReceipt(mv).isUnknown || !mv?.reached) {
      return fail({ ...helpers.mutationFailure(mv, 'no_stance'), remaining: 1, attempts: 1, edits: mv?.edits, snap });
    }
    snap = mv.pos ? { ...snap, pos: mv.pos } : await mc.observe({ what: 'state' });
    return {
      ...arrived({ attempts: 1 }, target, mv.edits, mv.effects),
      ...(mv.selected && { selected: mv.selected }), ...(mv.coveredIds && { coveredIds: mv.coveredIds }),
    };
  }

  if (intent === 'dry_shore') {
    const p = helpers.floorPos(target);
    const min = { x: p.x - 4, y: Math.max(-64, p.y - 3), z: p.z - 4 };
    const max = { x: p.x + 4, y: Math.min(319, p.y + 3), z: p.z + 4 };
    let attempts = 0, effects = 'confirmed';
    const deadline = Date.now() + timeoutMs;
    const options = { route: 'safe', ...(leashOpt && { leash: leashOpt }), timeoutMs };
    if (!helpers.boxWithin(snap.pos, min, max)) {
      const approach = await helpers.moveSegmented(p, { ...options, near: p, range: 5, snap });
      attempts += approach.attempts ?? 1;
      if (helpers.classifyReceipt(approach).isUnknown) return fail({ ...helpers.mutationFailure(approach), attempts, snap });
      if (helpers.classifyReceipt(approach).isPartial) effects = 'partial';
      if (!approach.reached) return fail({ reason: approach.reason ?? 'no_path', attempts, snap });
      snap = await mc.observe({ what: 'state' });
    }
    const grid = helpers.decodeBox(await mc.observe({ what: 'box', min, max, includeProps: true }));
    const stances = helpers.dryStances(grid, snap.pos)
      .filter((q) => helpers.dist3(q, { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 }) <= Math.min(5, range + 0.5))
      .slice(0, 4);
    for (const to of stances) {
      const left = deadline - Date.now();
      if (left < 1000 && attempts) break;
      const move = await helpers.moveSegmented(to, { ...options, to, range: 0.55, maxRetries: 0, timeoutMs: Math.max(1000, left), snap });
      attempts += move.attempts ?? 1;
      if (helpers.classifyReceipt(move).isUnknown) return fail({ ...helpers.mutationFailure(move), attempts, snap });
      if (helpers.classifyReceipt(move).isPartial) effects = 'partial';
      snap = await mc.observe({ what: 'state' });
      if (move.reached && helpers.dist3(snap.pos, to) <= 0.6 && !snap.inWater && !snap.isInWater && !snap.isInLava) {
        return arrived({ attempts }, target, move.edits, effects);
      }
    }
    return fail({ reason: 'no_dry_shore', confirmed: 0, remaining: 1, attempts, snap });
  }

  const retreat = intent === 'retreat_home';
  const overworld = !snap?.dimension || helpers.stripNs(snap.dimension) === 'overworld';
  if (retreat && snap?.pos && target.y >= 48 && target.y - snap.pos.y > 24 && overworld) {
    const surface = await runGoalLeg({ surface: true });
    if (surface.reason !== 'unsupported_goal' && (helpers.classifyReceipt(surface).isUnknown || !surface.reached)) return journeyFailure(surface);
    if (surface.reached && horizontal(snap.pos, target) > (segmentDist ?? 48)) {
      const overland = await runGoalLeg({ overland: { x: target.x, z: target.z, range: 8 } });
      if (overland.reason !== 'unsupported_goal' && (helpers.classifyReceipt(overland).isUnknown || !overland.reached)) return journeyFailure(overland);
    }
  } else if (!retreat && !near && !intent && overworld && snap?.pos && snap.pos.y >= 56 && target.y >= 56 &&
      Math.abs(target.y - snap.pos.y) <= 16 && horizontal(snap.pos, target) > (segmentDist ?? 48)) {
    const overland = await runGoalLeg({ overland: { x: target.x, z: target.z, range: Math.max(4, Math.min(8, range)) } });
    if (overland.reason === 'enroute_detour_yield') return journeyFailure(overland);
    if (overland.reason !== 'unsupported_goal' && helpers.classifyReceipt(overland).isUnknown) return journeyFailure(overland);
  }
  if (retreat && journeyAttempts > 0 && deadline - Date.now() < 1000 &&
      helpers.dist3(snap.pos, target) > range) return journeyFailure({ reason: 'timeout' });
  const mv = await helpers.moveSegmented(target, {
    ...(near ? { near } : { to: target }),
    range,
    route,
    ...(segmentDist !== undefined && { segmentDist }),
    timeoutMs: retreat ? Math.max(1000, deadline - Date.now()) : timeoutMs,
    ...(retreat && journeyAttempts ? remainingEdits() : { ...(maxBreak !== undefined && { maxBreak }), ...(maxPlace !== undefined && { maxPlace }) }),
    ...(params.allowBridge !== undefined && { allowBridge: params.allowBridge }),
    ...(params.allowPillar !== undefined && { allowPillar: params.allowPillar }),
    ...(leashOpt ? { leash: leashOpt } : {}),
    snap,
  });

  journeyAttempts += mv?.attempts ?? 1;
  recordJourney(mv);
  snap = await mc.observe({ what: 'state' });
  if (helpers.classifyReceipt(mv).isUnknown) {
    return journeyFailure(mv);
  }
  const tol = intent === 'exact' ? 0.25 : 0.75;
  const outOfToRange = Boolean(
    (!near && (params.to || params.returnTo || intent)) && (!snap?.pos || helpers.dist3(snap.pos, target) > range + tol)
  );
  if (!mv?.reached || outOfToRange) {
    return fail({
      reason: !mv?.reached ? (mv?.reason ?? 'no_path') : 'out_of_reach', effects: journeyEffects, edits: editsUsed,
      remaining: snap?.pos ? Math.round(helpers.dist3(snap.pos, target)) : 1,
      attempts: journeyAttempts,
      decision: ['retry_with_allow_bridge_or_pillar', 'choose_intermediate_waypoint'],
      snap,
    });
  }

  return arrived({ attempts: journeyAttempts }, target, editsUsed, journeyEffects);
}
