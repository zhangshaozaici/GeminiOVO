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
  const fail = (opts = {}) => helpers.failReceipt({ playbook: 'travel', ...opts });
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
  const timeoutMs = params.timeoutMs ?? 25_000;

  let snap = await mc.observe({ what: 'state' });
  const leashOpt = params.leash != null && params.anchor ? { pos: params.anchor, radius: params.leash } : null;
  const arrived = (fields, target = null, edits = { broken: 0, placed: 0 }, effects = 'confirmed') => ({
    ...helpers.buildReceipt({ status: 'ok', playbook: 'travel', confirmed: 1, remaining: 0, ...fields, stateSummary: helpers.summarizeState(snap) }),
    reached: true, pos: snap.pos, edits, effects, ...(target && { distance: helpers.dist3(snap.pos, target) }), ...(intent && { intent }),
  });
  const editsUsed = { broken: 0, placed: 0 };
  let journeyAttempts = 0, journeyEffects = 'confirmed';
  const deadline = Date.now() + timeoutMs;
  const defaults = journeyEditDefaults(intent);
  const remainingEdits = () => ({
    maxBreak: Math.max(0, (maxBreak ?? defaults.maxBreak) - editsUsed.broken),
    maxPlace: Math.max(0, (maxPlace ?? defaults.maxPlace) - editsUsed.placed),
  });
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
  const moveJourney = async (goal) => {
    let r;
    do {
      const before = snap?.pos, used = editsUsed.broken + editsUsed.placed;
      let caps;
      const left = deadline - Date.now();
      if (journeyAttempts > 0 && left < 1000) return { reason: 'timeout' };
      r = await helpers.retryOnReflexPause(async () => {
        if (budget?.remainingWrite?.() === 0) return { reason: 'budget_slice' };
        caps = remainingEdits();
        journeyAttempts++;
        let receipt;
        try {
          receipt = await mc.move({ ...goal, ...journeyOptions, range: Math.min(8, range),
            ...helpers.moveEditCaps(caps),
            timeoutMs: Math.max(1000, Math.min(120_000, deadline - Date.now())) });
        } catch (error) {
          // Older in-process adapters assume to/near and can throw before invoking movement.
          if (!(error instanceof TypeError)) throw error;
          return { reason: 'unsupported_goal' };
        }
        const proof = recordJourney(receipt);
        if (!proof.isUnknown && (!receipt || (receipt.reached && !isPoint(receipt.pos)))) return { reason: 'unsupported_goal' };
        return receipt;
      });
      const proof = helpers.classifyReceipt(r);
      if (proof.isUnknown || proof.isReflexPause || r.reached || !(helpers.canContinueEditLeg(r, caps) ||
        RETRYABLE_ENTITY_REASONS.has(r.reason))) return r;
      if (!(editsUsed.broken + editsUsed.placed > used || (before && snap?.pos && helpers.dist3(before, snap.pos) >= 0.25))) return r;
    } while (Date.now() + 1000 <= deadline);
    return r;
  };

  if (['surface', 'level', 'overland'].includes(intent)) {
    const point = params.to ?? params.near ?? params.returnTo;
    const goal = intent === 'surface' ? { surface: params.surface ?? true }
      : intent === 'level' ? { level: params.level ?? (point && { y: point.y, near: point }) }
        : { overland: params.overland ?? point };
    if (goal[intent] == null) return fail({ reason: 'bad_target', snap });
    const spec = goal[intent];
    if (typeof spec === 'object' && intent !== 'surface') goal[intent] = { ...spec, range: spec.range ?? Math.min(8, range) };
    let move = await moveJourney(goal);
    const around = intent === 'level' ? spec.near : intent === 'overland' ? spec : null;
    if (move.reason === 'unsupported_goal' && intent === 'level' && isPoint(snap?.pos)) {
      // A coordinate adapter can still prove the requested level, but not open sky.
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

      if (step === 0 && match?.pos && snap?.pos && helpers.dist3(snap.pos, match.pos) > 24) {
        const label = params.player ?? params.name ?? '目标';
        await helpers.narrate(ctx, 'travel', `我顺着路去找${label}，一会儿见。`, { silent: params.silent });
      }

      const res = await helpers.retryOnReflexPause(async () => {
        totalAttempts++;
        const result = await mc.move({
          entityId: targetId,
          range: clampedMoveRange,
          route,
          maxBreak: Math.min(32, Math.max(0, entityMaxBreak - edits.broken)),
          maxPlace: Math.min(32, Math.max(0, entityMaxPlace - edits.placed)),
          ...(params.allowBridge !== undefined && route === 'wilderness' ? { allowBridge: params.allowBridge } : {}),
          ...(params.allowPillar !== undefined && route === 'wilderness' ? { allowPillar: params.allowPillar } : {}),
          timeoutMs: stepTimeoutMs,
          ...(leashOpt ? { leash: leashOpt } : {}),
        });
        edits.broken += result?.edits?.broken ?? 0;
        edits.placed += result?.edits?.placed ?? 0;
        return result;
      });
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

  const target = intent === 'retreat_home' ? (params.returnTo ?? params.to ?? params.anchor ?? params.home ?? params.baseAnchor ??
    helpers.runtimePoint(ctx, snap, 'home', 'baseAnchor', 'homeHint'))
    : (params.to ?? params.near ?? params.returnTo ?? params.anchor);
  if (!target && intent === 'retreat_home') return fail({ reason: 'missing_home', decision: ['ask_home_position'], snap });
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

  if (startDist > 24) {
    await helpers.narrate(ctx, 'travel', `还有大约 ${Math.round(startDist)} 格，我先探探路。`, { silent: params.silent });
  }

  if (intent === 'work_face') {
    const op = params.workOp ?? 'use', block = helpers.floorPos(target);
    const mv = await mc.move({
      work: { op, targets: [block], reach: Math.max(0.1, Math.min(op === 'dig' ? 4.5 : 4, range)) },
      route, maxBreak: Math.min(32, maxBreak ?? 32), maxPlace: Math.min(32, maxPlace ?? 32),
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
  if (retreat && snap?.pos && target.y >= 48 && target.y - snap.pos.y > 24 &&
      (!snap.dimension || helpers.stripNs(snap.dimension) === 'overworld')) {
    const surface = await moveJourney({ surface: true });
    if (surface.reason !== 'unsupported_goal' && (helpers.classifyReceipt(surface).isUnknown || !surface.reached)) return journeyFailure(surface);
    if (surface.reached && horizontal(snap.pos, target) > (segmentDist ?? 48)) {
      const overland = await moveJourney({ overland: { x: target.x, z: target.z, range: 8 } });
      if (overland.reason !== 'unsupported_goal' && (helpers.classifyReceipt(overland).isUnknown || !overland.reached)) return journeyFailure(overland);
    }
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
  const outOfToRange = Boolean(
    (!near && (params.to || params.returnTo || intent)) && (!snap?.pos || helpers.dist3(snap.pos, target) > range + 0.05)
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
