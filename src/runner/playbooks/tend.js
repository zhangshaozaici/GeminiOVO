export const META = Object.freeze({
  id: 'tend',
  version: 1,
  description: 'Bounded crop harvesting, replanting, and repeatable world/entity interactions.',
});

const cropCatalog = () => globalThis.__SURVIVAL_CATALOGS.CROP_CATALOG;
const seedToCrop = () => globalThis.__SURVIVAL_CATALOGS.SEED_TO_CROP;
const TILLABLE = new Set(['dirt', 'grass_block', 'dirt_path', 'coarse_dirt', 'rooted_dirt']);
const REED_SOIL = new Set(['grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'moss_block', 'sand', 'red_sand', 'mud']);
const FRUIT_SOIL = new Set(['grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'farmland', 'moss_block', 'mud']);
const FEEDS = Object.freeze({
  cow: ['wheat'], mooshroom: ['wheat'], sheep: ['wheat'], goat: ['wheat'],
  pig: ['carrot', 'potato', 'beetroot'], chicken: ['wheat_seeds', 'beetroot_seeds', 'pumpkin_seeds', 'melon_seeds'],
  rabbit: ['carrot', 'dandelion', 'golden_carrot'], horse: ['golden_carrot', 'golden_apple'],
  donkey: ['golden_carrot', 'golden_apple'], llama: ['hay_block'], camel: ['cactus'],
  fox: ['sweet_berries', 'glow_berries'], turtle: ['seagrass'],
});
const MILK_ANIMALS = new Set(['cow', 'mooshroom', 'goat']);

function resolveCropAndSeed(rawCropOrSeed, explicitSeed) {
  const cleanTarget = typeof rawCropOrSeed === 'string' ? rawCropOrSeed.trim().replace(/^minecraft:/, '') : '';
  const cleanSeed = typeof explicitSeed === 'string' ? explicitSeed.trim().replace(/^minecraft:/, '') : '';
  const catalog = cropCatalog();
  const cropBlock = catalog[cleanTarget]
    ? cleanTarget
    : seedToCrop()[cleanTarget] ?? seedToCrop()[cleanSeed] ?? (cleanTarget || 'wheat');
  const spec = catalog[cropBlock] ?? null;
  const seed = cleanSeed || spec?.seed || null;
  const support = spec?.support ?? 'farmland';
  const drops = spec?.drops ?? (seed ? [seed] : []);
  return { ...spec, cropBlock, seed, support, drops };
}

// Keep using the selected stance until the next cell is outside its coverage.
function planStance({ mc, helpers, tactical }, initial) {
  let pos = initial.pos, op, covered = new Set();
  const afterAction = (receipt, autoApproach) => {
    if (receipt?.reason === 'paused_by_reflex') { covered.clear(); return; }
    if (receipt?.playerPos) {
      if (!pos || helpers.dist3(pos, receipt.playerPos) > 0.25) covered.clear();
      pos = receipt.playerPos;
    } else if (autoApproach && !pos) {
      covered.clear();
    }
  };
  const work = async (kind, target, group) => {
    if (typeof mc.move !== 'function') return null;
    const key = helpers.keyOf(target);
    if (op === kind && covered.has(key)) return { reached: true };
    if (!pos) pos = (await mc.observe({ what: 'state' })).pos;
    if (helpers.dist3(pos, target) <= 4.2 && (!tactical || group.length < 2)) return null;
    const targets = [...new Map([target, ...group.filter((p) => helpers.dist3(p, target) <= 6)]
      .map((p) => [helpers.keyOf(p), p])).values()].slice(0, 32);
    const result = await helpers.retryOnReflexPause(
      () => mc.move({ work: { op: kind, targets }, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 6000 }),
      { allowPartial: true },
    );
    const proof = helpers.classifyReceipt(result);
    pos = result?.pos;
    op = kind;
    covered = new Set();
    if (!proof.isUnknown && !proof.isReflexPause && result?.reached) {
      covered = helpers.workCoverage(result, result.coveredIds ? [] : targets);
      if (!covered.has(key)) return { ...result, reached: false, reason: 'no_stance' };
    }
    return result;
  };
  return { work, afterAction };
}

async function tendArea(params, ctx, action, snap) {
  const { mc, helpers, budget } = ctx;
  const { atY, keyOf, columns, floorPos, boxFrom, boxWithin, readBlocks, isAir, isSource, dist3 } = helpers;
  const spec = resolveCropAndSeed(params.crop ?? params.target ?? params.crops?.[0] ?? params.targets?.[0], params.replantItem);
  const { cropBlock, seed, support, matureAge, fruit, drops } = spec;
  let center = params.waterCenter;
  let area = params.area ?? (params.origin ? boxFrom(params.origin, params.size) : null);
  if (!area && !center) {
    const reqRadius = Math.max(1, Math.min(96, params.radius ?? 4));
    const discovered = typeof mc.find === 'function'
      ? await mc.find({ kind: 'blocks', names: [...new Set([cropBlock, support].filter(Boolean))], origin: snap.pos, radius: reqRadius, limit: 128, cluster: false }).catch(() => [])
      : [];
    const hits = Array.isArray(discovered) ? discovered : discovered?.matches ?? [];
    if (hits.length > 0 && (reqRadius > 7 || action !== 'prepare')) {
      const groundPts = hits
        .filter((b) => b?.pos)
        .map((b) => ({ x: b.pos.x, y: b.block === cropBlock ? b.pos.y - 1 : b.pos.y, z: b.pos.z }));
      const byY = new Map();
      for (const p of groundPts) byY.set(p.y, (byY.get(p.y) ?? 0) + 1);
      const domY = [...byY.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const layer = groundPts.filter((p) => p.y === domY);
      if (layer.length > 0) {
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (const p of layer) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.z < minZ) minZ = p.z;
          if (p.z > maxZ) maxZ = p.z;
        }
        if ((maxX - minX + 1) * (maxZ - minZ + 1) > 256) {
          maxX = Math.min(maxX, minX + 15);
          maxZ = Math.min(maxZ, minZ + 15);
        }
        area = { min: { x: minX, y: domY, z: minZ }, max: { x: maxX, y: domY, z: maxZ } };
      }
    }
    if (!area) {
      const feet = floorPos(snap.pos), under = (await readBlocks([feet])).get(keyOf(feet));
      center = ['farmland', 'dirt_path'].includes(under?.block) ? feet : atY(feet, feet.y - 1);
    }
  }
  if (!area) {
    const r = Math.min(7, params.radius ?? 4);
    area = boxFrom({ x: center.x - r, y: center.y, z: center.z - r }, { x: r * 2 + 1, z: r * 2 + 1 });
  }
  const reed = cropBlock === 'sugar_cane', farmland = support === 'farmland';
  const prepare = action === 'prepare' || action === 'maintain';
  const harvest = action === 'harvest' || action === 'maintain';
  const plant = ['plant', 'maintain', 'replant'].includes(action) || (action === 'harvest' && params.replant !== false);
  let positions = [...columns(area)].filter((p) => !params.waterCenter || keyOf(p) !== keyOf(params.waterCenter));
  const fruitAxis = area.max.x - area.min.x >= area.max.z - area.min.z ? 'x' : 'z';
  const fruitNeighbor = (p) => ({ ...p, [fruitAxis]: p[fruitAxis] + 1 });
  let rows = fruit && action !== 'harvest' ? positions.filter((p) => (p[fruitAxis] - area.min[fruitAxis]) % 2 === 0 && p[fruitAxis] < area.max[fruitAxis] &&
    (!params.waterCenter || keyOf(fruitNeighbor(p)) !== keyOf(params.waterCenter))) : positions;
  let remaining = rows.length, prepared = 0, planted = 0, replanted = 0, harvested = 0, irrigated = 0, hydrated = 0, skipped = 0;
  let waterPos, reason, effects = 'confirmed';
  const note = (receipt) => {
    const proof = helpers.classifyReceipt(receipt);
    if (proof.isUnknown) effects = 'unknown';
    else if (proof.isPartial) effects = 'partial';
    return proof;
  };
  const done = (outcome = reason) => ({
    status: outcome ? (['budget_slice', 'paused_by_reflex'].includes(outcome) ? 'checkpoint' : 'escalate') : 'ok', playbook: 'tend', action, crop: fruit ?? cropBlock,
    area, ...(waterPos && { waterPos }), prepared, planted, replanted, harvested, irrigated, hydrated, ...(skipped > 0 && { skipped }),
    confirmed: prepared + planted + harvested, remaining, effects,
    ...(outcome ? { reason: outcome } : (!prepared && !planted && !harvested && { reason: 'already_satisfied' })),
  });
  if (!seed || (fruit && rows.length === 0)) return done(seed ? 'fruit_needs_adjacent_row' : 'unsupported_crop');
  const min = { x: area.min.x - 1, y: area.min.y, z: area.min.z - 1 };
  const max = { x: area.max.x + 1, y: area.max.y + (reed ? 3 : 1), z: area.max.z + 1 };
  if (!boxWithin(snap.pos, min, max)) {
    const near = { x: Math.floor((area.min.x + area.max.x) / 2), y: area.min.y, z: Math.floor((area.min.z + area.max.z) / 2) };
    const mv = await helpers.retryOnReflexPause(() => mc.move({ near, range: 4, route: 'safe' }), { allowPartial: true });
    if (note(mv).isUnknown || !mv?.reached) return done(helpers.mutationReason(mv, 'no_path'));
    snap = await mc.observe({ what: 'state' });
    if (!boxWithin(snap.pos, min, max)) return done('region_out_of_range');
  }

  const adjacent = (p) => helpers.CARDINAL.map(([x, z]) => ({ x: p.x + x, y: p.y, z: p.z + z }));
  const above = (p, n = 1) => atY(p, p.y + n);
  let observed = await readBlocks([
    ...positions.flatMap((p) => [p, above(p), ...(reed ? [above(p, 2), above(p, 3), ...adjacent(p)] : [])]),
    ...(params.waterCenter ? [params.waterCenter] : []),
  ]);
  // Auto-normalize crop-layer origin/area down 1 block when caller passed the crop Y instead of soil/riverbank Y.
  if ((farmland || support === 'soul_sand' || reed) && area.min.y === area.max.y && !params.waterCenter) {
    const isSoilBlock = (blk) => reed ? REED_SOIL.has(blk) : (blk === support || (prepare && TILLABLE.has(blk)));
    const atLayerSupport = positions.filter((p) => isSoilBlock(observed.get(keyOf(p))?.block)).length;
    const atLayerCropOrAir = positions.filter((p) => {
      const blk = observed.get(keyOf(p))?.block;
      return blk === cropBlock || isAir(blk);
    }).length;
    if (atLayerSupport === 0 && atLayerCropOrAir > 0) {
      const belowPositions = positions.map((p) => atY(p, p.y - 1));
      const belowObs = await readBlocks([
        ...belowPositions,
        ...(reed ? belowPositions.flatMap((p) => adjacent(p)) : []),
      ]);
      const belowSupport = belowPositions.filter((p) => isSoilBlock(belowObs.get(keyOf(p))?.block)).length;
      if (belowSupport > 0) {
        area = { min: atY(area.min, area.min.y - 1), max: atY(area.max, area.max.y - 1) };
        positions = belowPositions;
        rows = fruit && action !== 'harvest' ? positions.filter((p) => (p[fruitAxis] - area.min[fruitAxis]) % 2 === 0 && p[fruitAxis] < area.max[fruitAxis]) : positions;
        for (const [k, v] of belowObs.entries()) observed.set(k, v);
      }
    }
  }
  const live = (p) => observed.get(keyOf(p));
  if (params.waterCenter) {
    if (!isSource(live(params.waterCenter))) return done('water_source_required');
    waterPos = params.waterCenter;
  }
  const water = waterPos ? [waterPos] : (farmland && action !== 'harvest'
    ? (await mc.find({ kind: 'blocks', name: 'water', origin: atY(area.min, area.min.y + 1), radius: 32, limit: 128,
          yMin: area.min.y, yMax: area.min.y + 1 })).map((b) => b.pos)
    : []);
  waterPos ??= water[0];
  const watered = (p) => water.some((q) => Math.abs(q.x - p.x) <= 4 && Math.abs(q.z - p.z) <= 4 && q.y >= p.y && q.y <= p.y + 1);
  const validBank = (p) => adjacent(p).some((q) => {
    const b = live(q);
    return b?.state === 'known' && (['water', 'flowing_water', 'frosted_ice'].includes(b.block) || b.properties?.waterlogged === true);
  });
  const cropRows = reed ? rows.filter((p) => REED_SOIL.has(live(p)?.block) && validBank(p)) : rows;
  if (reed && !cropRows.length) return done('sugar_cane_needs_water_edge');
  remaining = cropRows.length;
  const hand = helpers.handUse(snap.equipment?.hand);
  const stance = planStance(ctx, snap);
  const emptyGround = cropRows.filter((p) => isAir(live(above(p))?.block));
  const cropsToDig = !harvest ? [] : cropRows.flatMap((ground) => reed ? [above(ground, 3), above(ground, 2)].filter((p) => live(p)?.block === cropBlock)
    : fruit ? adjacent(ground).map((p) => above(p)).filter((p) => live(p)?.block === fruit)
    : Number(live(above(ground))?.properties?.age) >= matureAge ? [above(ground)] : []);
  const use = async (item, pos, block, normal) => {
    const planting = block === cropBlock;
    const mv = await stance.work(planting ? 'place' : 'use', planting ? above(pos) : pos,
      emptyGround.filter((p) => planting ? isAir(live(above(p))?.block) : live(p)?.block !== block).map((p) => planting ? above(p) : p));
    if (mv) {
      const proof = note(mv);
      if (proof.isUnknown || proof.isReflexPause || !mv.reached) return helpers.mutationReason(mv, 'no_stance');
    }
    const result = await hand.use({ via: 'block', held: item, aim: { pos, normal }, want: { block }, autoApproach: !mv });
    stance.afterAction(result, !mv);
    const proof = note(result), target = planting ? above(pos) : pos;
    const verified = helpers.confirmedOk(result) || (proof.isPartial &&
      (await readBlocks([target])).get(keyOf(target))?.block === block);
    if (verified) observed.set(keyOf(target), { state: 'known', block });
    return verified ? null : helpers.mutationReason(result, 'block_use_failed');
  };
  const dig = async (pos) => {
    const mv = await stance.work('dig', pos, cropsToDig.filter((p) => !live(p)?.harvested));
    if (mv) {
      const proof = note(mv);
      if (proof.isUnknown || proof.isReflexPause || !mv.reached) return helpers.mutationReason(mv, 'no_stance');
    }
    const result = await helpers.retryOnReflexPause(() => mc.dig({ pos, expectedBlock: live(pos).block, collect: false, autoApproach: !mv }));
    stance.afterAction(result, !mv);
    hand.reset();
    return !note(result).isUnknown && result?.broken ? null : helpers.mutationReason(result, 'harvest_failed');
  };
  const hoes = Object.keys(snap.inventory ?? {}).filter((name) => name.endsWith('_hoe') && snap.inventory[name] > 0)
    .sort((a, b) => helpers.durabilityLeft({ name: b }) - helpers.durabilityLeft({ name: a }));
  const till = async (ground, block) => {
    while (hoes.length) {
      const err = await use(hoes[0], ground, block, helpers.UP);
      if (err !== 'missing_item') return err;
      hoes.shift();
    }
    return 'missing_hoe';
  };
  let seeds = helpers.countItem(snap, seed), lastHarvest;
  let worked = 0, plantableSeen = 0;
  const limit = params.limit ?? params.maxActions ?? cropRows.length;
  for (const ground of cropRows) {
    const soil = live(ground), cell = above(ground), block = live(cell);
    if (soil?.state !== 'known' || block?.state !== 'known') { reason ??= 'unobserved_crop_cell'; continue; }
    if (action === 'plant' && !prepare && !(reed ? REED_SOIL.has(soil.block) : soil.block === support)) {
      skipped++;
      remaining = Math.max(0, remaining - 1);
      continue;
    }
    plantableSeen++;
    const hasWater = reed ? validBank(ground) : (farmland && watered(ground));
    if (hasWater) irrigated++;
    if (soil.block === 'farmland' && Number(soil.properties?.moisture) > 0) hydrated++;
    if ((reed || (farmland && (action !== 'harvest' || waterPos))) && !hasWater && !(farmland && Number(soil.properties?.moisture) > 0)) {
      reason ??= reed ? 'sugar_cane_needs_water_edge' : 'irrigation_out_of_range';
      continue;
    }
    const neighbor = fruit && action !== 'harvest' ? fruitNeighbor(ground) : null;
    if (neighbor && (!FRUIT_SOIL.has(live(neighbor)?.block) || (!isAir(live(above(neighbor))?.block) && live(above(neighbor))?.block !== fruit))) {
      reason ??= 'fruit_needs_adjacent_ground';
      continue;
    }
    const matching = block.block === cropBlock || (fruit && block.block === `attached_${cropBlock}`);
    let replantsCell = false;
    let open = isAir(block.block);
    const ripe = !harvest || !matching ? [] : reed ? [above(ground, 3), above(ground, 2)].filter((p) => live(p)?.block === cropBlock)
        : fruit ? adjacent(ground).map((p) => above(p)).filter((p) => live(p)?.block === fruit)
        : Number(block.properties?.age) >= matureAge ? [cell] : [];
    if (ripe.some((p) => !live(p)?.harvested) || (open && ((prepare && farmland && soil.block !== 'farmland') || (plant && action !== 'harvest')))) {
      if (worked >= limit || budget?.nearLimit?.(6, 8)) return done('budget_slice');
      worked++;
    }
    let harvestFailed = false;
    for (const pos of ripe) {
      if (live(pos)?.harvested) continue;
      const err = await dig(pos);
      if (effects === 'unknown' || err === 'paused_by_reflex') return done(err);
      if (err) { reason ??= err; harvestFailed = true; continue; }
      live(pos).harvested = true;
      harvested++;
      lastHarvest = pos;
      if (!reed && !fruit) open = replantsCell = true;
    }
    if (!open && !matching && action !== 'harvest') { reason ??= 'crop_cell_occupied'; continue; }
    let soilName = soil.block;
    if (prepare && farmland && soilName !== 'farmland') {
      if (!open || !TILLABLE.has(soilName)) { reason ??= 'needs_tillable_ground'; continue; }
      if (soilName === 'coarse_dirt' || soilName === 'rooted_dirt') {
        const err = await till(ground, 'dirt');
        if (effects === 'unknown' || err === 'paused_by_reflex') return done(err);
        if (err) { reason ??= err; continue; }
      }
      const err = await till(ground, 'farmland');
      if (effects === 'unknown' || err === 'paused_by_reflex') return done(err);
      if (err) { reason ??= err; continue; }
      soilName = 'farmland';
      prepared++;
    }
    if (action !== 'harvest' && !(reed ? REED_SOIL.has(soilName) : soilName === support)) {
      reason ??= 'wrong_crop_support';
      continue;
    }
    if (plant && open && (action !== 'harvest' || replantsCell)) {
      if (seeds <= 0 && replantsCell) {
        const sw = await helpers.sweepDrops({ origin: cell, radius: 4, match: (name) => name === seed, maxMoves: 3, budget });
        note(sw);
        if (sw.fatal) return done(sw.fatal);
        stance.afterAction(null, true);
        seeds = helpers.countItem(await mc.observe({ what: 'state' }), seed);
      }
      if (seeds <= 0) { reason ??= 'missing_replant_item'; continue; }
      const err = await use(seed, ground, cropBlock, helpers.UP);
      if (effects === 'unknown' || err === 'paused_by_reflex') return done(err);
      if (err) { reason ??= err; continue; }
      seeds--;
      planted++;
      if (replantsCell) replanted++;
    }
    if (!harvestFailed) remaining--;
  }
  if (action === 'plant' && !prepare && plantableSeen === 0 && skipped > 0 && planted === 0 && !reason) {
    reason = 'wrong_crop_support';
    remaining = skipped;
  }
  if (lastHarvest) {
    const sw = await helpers.sweepDrops({ origin: lastHarvest, radius: Math.min(32, Math.ceil(dist3(area.min, area.max)) + 4), match: (name) => drops.includes(name), maxMoves: 16, budget });
    note(sw);
    if (sw.fatal) return done(sw.fatal);
  }
  return done();
}

async function tendAnimals(params, ctx, action, snap) {
  const { mc, helpers, budget, checkpoint } = ctx;
  const limit = params.limit ?? params.maxActions ?? (action === 'breed' ? 2 : 4);
  const requested = params.entityIds ?? (params.entityId == null ? null : [params.entityId]);
  const known = await mc.find({ kind: 'entities', category: 'passive', ...(params.entityName && { name: params.entityName }), radius: params.radius ?? 12, limit: 64 });
  const prior = ctx.runtimeCtx?.checkpoint?.animals ?? [];
  const ready = new Map([...prior, ...(params.cooldowns ?? [])].filter((entry) => entry.readyAfter > Date.now()).map((entry) => [entry.entityId, entry]));
  const alreadyTended = new Set(action === 'breed' ? ready.keys() : prior.map((e) => e.entityId));
  const animals = [];
  let pairsFed = 0, reason = null, effects = 'confirmed';
  const save = () => checkpoint?.({ animals: [...prior.filter((e) => !animals.some((a) => a.entityId === e.entityId)), ...animals] });
  const finish = () => ({
    status: reason ? (['budget_slice', 'paused_by_reflex'].includes(reason) ? 'checkpoint' : 'escalate') : 'ok', playbook: 'tend', action, animals, pairsFed,
    fed: action === 'breed' ? animals.length : 0, sheared: action === 'shear' ? animals.length : 0, milked: action === 'milk' ? animals.length : 0,
    confirmed: animals.length, remaining: reason ? Math.max(1, limit - animals.length) : 0,
    effects, ...(reason && { reason }),
  });
  const valid = known.filter((e) => !alreadyTended.has(e.id) && e.isBaby !== true &&
    (action === 'breed' ? Object.hasOwn(FEEDS, e.name) : action === 'shear' ? (e.name === 'sheep' && e.sheared !== true) : MILK_ANIMALS.has(e.name)));
  let eligible = requested ? valid.filter((e) => requested.includes(e.id)) : valid;
  if (action === 'breed' && eligible.length === 1 && requested?.length === 1) {
    const e = eligible[0], mate = valid.find((m) => m.id !== e.id && m.name === e.name && helpers.dist3(e.pos, m.pos) <= 8);
    if (mate) eligible = [e, mate];
  }
  const hand = helpers.handUse(snap.equipment?.hand);
  const interact = async (entity, item, mateId) => {
    if (budget?.nearLimit?.(3, 4)) return 'budget_slice';
    const before = snap;
    const used = await hand.use({ via: 'entity', held: item, aim: { entityId: entity.id }, autoApproach: true });
    const proof = helpers.classifyReceipt(used);
    if (proof.isUnknown) effects = 'unknown';
    else if (proof.isPartial) effects = 'partial';
    if (proof.isUnknown || (!proof.isPartial && !helpers.confirmedOk(used))) return helpers.mutationReason(used, 'animal_interaction_failed');
    snap = await mc.observe({ what: 'state' });
    const spent = helpers.countItem(snap, item) < helpers.countItem(before, item);
    const shearWear = used.observed?.changedSlots?.some((s) => s.before?.name === 'shears' &&
      (s.after?.name !== 'shears' || helpers.durabilityLeft(s.after) < helpers.durabilityLeft(s.before)));
    if (action === 'milk' ? !(spent && helpers.countItem(snap, 'milk_bucket') > helpers.countItem(before, 'milk_bucket'))
      : action === 'shear' ? !shearWear : !spent) return 'animal_effect_not_verified';
    alreadyTended.add(entity.id);
    animals.push({ entityId: entity.id, species: entity.name, ...(action === 'breed' && { readyAfter: Date.now() + 300_000 }),
      ...(mateId != null && { mateId }) });
    save();
    return proof.isReflexPause ? 'paused_by_reflex' : null;
  };
  const feedsFor = (entity) => params.item ? FEEDS[entity.name].filter((item) => item === params.item) : FEEDS[entity.name];
  if (action === 'breed') {
    for (const priorFeed of ready.values()) {
      if (priorFeed.mateId == null || alreadyTended.has(priorFeed.mateId) || animals.length >= limit) continue;
      if (requested && !requested.includes(priorFeed.entityId) && !requested.includes(priorFeed.mateId)) continue;
      const first = known.find((e) => e.id === priorFeed.entityId);
      const mate = valid.find((e) => e.id === priorFeed.mateId && first && e.name === first.name && helpers.dist3(e.pos, first.pos) <= 8);
      if (!mate) continue;
      const feed = feedsFor(mate).find((item) => helpers.countItem(snap, item) > 0);
      reason = feed ? await interact(mate, feed) : 'missing_breeding_food';
      if (reason) return finish();
      pairsFed++;
    }
    for (const e of eligible) {
      if (animals.length + 2 > limit) break;
      if (alreadyTended.has(e.id)) continue;
      const mate = eligible.find((m) => m.id !== e.id && !alreadyTended.has(m.id) && e.name === m.name && helpers.dist3(e.pos, m.pos) <= 8);
      if (!mate) continue;
      const feeds = feedsFor(e).flatMap((item) => Array(Math.min(2, helpers.countItem(snap, item))).fill(item));
      if (feeds.length < 2) { reason ??= 'missing_breeding_food'; continue; }
      const first = await interact(e, feeds[0], mate.id);
      if (first === 'animal_effect_not_verified') { alreadyTended.add(e.id); continue; }
      if (first) { reason = first; return finish(); }
      const second = await interact(mate, feeds[1]);
      if (second === 'animal_effect_not_verified') { alreadyTended.add(mate.id); continue; }
      if (second) { reason = second; return finish(); }
      delete animals[animals.length - 2].mateId;
      save();
      pairsFed++;
    }
    if (pairsFed && animals.length + 2 > limit) reason = null;
    else if (!pairsFed) reason ??= 'no_eligible_breeding_pair';
  } else {
    const item = action === 'shear' ? 'shears' : 'bucket';
    for (const e of eligible.slice(0, limit)) {
      if (!helpers.countItem(snap, item)) { reason = `missing_${item}`; break; }
      const err = await interact(e, item);
      if (effects === 'unknown' || err === 'paused_by_reflex') { reason = err; break; }
      reason ??= err;
    }
    if (action === 'shear' && animals.length > 0 && typeof helpers.sweepDrops === 'function') {
      await helpers.sweepDrops({ origin: snap.pos, radius: 10, match: (n) => n.endsWith('_wool'), maxMoves: 8, budget }).catch(() => {});
    }
    if (!animals.length) reason ??= alreadyTended.size ? null : 'no_eligible_animals';
  }
  return finish();
}

export async function run(params = {}, /** @type {any} */ ctx = {}) {
  const { mc, helpers, budget } = ctx;
  const fail = (opts = {}) => helpers.failReceipt({ playbook: 'tend', ...opts });
  const action = params.action ?? params.mode ?? (params.entityName || params.entityId ? 'interact_entity' : 'harvest');
  const maxActions = Math.max(1, params.limit ?? params.maxActions ?? (action === 'harvest' || action === 'replant' ? 128 : 16));
  const radius = Math.max(2, Math.min(96, params.radius ?? 12));
  const replant = params.replant !== false && action !== 'interact';

  let snap = await mc.observe({ what: 'state' });
  let completed = 0;
  if (['breed', 'shear', 'milk'].includes(action)) return tendAnimals(params, ctx, action, snap);
  const chosen = params.crop ?? params.target;
  if (params.area || params.origin || params.waterCenter || ['prepare', 'plant', 'maintain'].includes(action) ||
      (['harvest', 'replant'].includes(action) && ['sugar_cane', 'pumpkin', 'pumpkin_seeds', 'pumpkin_stem', 'melon', 'melon_seeds', 'melon_stem'].includes(chosen))) {
    return tendArea(params, ctx, action, snap);
  }

  if (params.pos || params.openWindow) {
    const entityId = action === 'interact_entity' ? params.entityId ?? (await mc.find({ kind: 'entities', name: params.entityName ?? 'villager', radius, limit: 1 }))[0]?.id : null;
    if (!params.pos && entityId == null) return fail({ reason: 'no_entities_found', remaining: 1, snap });
    const used = await helpers.retryOnReflexPause(() => mc.use({
      via: params.pos ? 'block' : 'entity', aim: params.pos ? { pos: params.pos } : { entityId },
      ...(params.openWindow && { want: { window: true } }), autoApproach: true,
    }));
    const proof = helpers.classifyReceipt(used);
    let effects = proof.isPartial ? 'partial' : 'confirmed';
    if (!helpers.confirmedOk(used) && !(params.openWindow && proof.isPartial && !proof.isNotSent && used.window)) {
      return fail({ effects, ...helpers.mutationFailure(used, 'interact_failed'), remaining: 1, snap });
    }
    let windowType;
    if (params.openWindow) {
      const win = await mc.observe({ what: 'window' });
      const generation = win?.windowGeneration ?? win?.generation;
      const openedGeneration = used.window?.generation ?? used.window?.windowGeneration;
      if (used.window?.id == null || win?.id !== used.window.id || win.isPlayerInventory ||
          (openedGeneration != null && generation !== openedGeneration)) return fail({ reason: 'window_not_verified', effects, remaining: 1, snap });
      windowType = win.type;
      const closed = await mc.window({ action: 'close', windowId: win.id, generation });
      const closeProof = helpers.classifyReceipt(closed);
      if (closeProof.isPartial) effects = 'partial';
      if (!helpers.confirmedOk(closed) && !(closeProof.isNotSent && !closeProof.isUnknown && closed.reason === 'window_stale')) {
        return fail({ effects, ...helpers.mutationFailure(closed, 'window_close_failed'), remaining: 1, snap });
      }
    }
    return { status: 'ok', playbook: 'tend', confirmed: 1, remaining: 0, effects, ...(params.pos ? { stationPos: params.pos } : { entityId }), ...(windowType && { windowType }) };
  }

  if (action === 'barter') {
    const currency = params.item ?? 'gold_ingot';
    const wantTrades = Math.max(1, params.limit ?? params.maxActions ?? 1);
    const barterRadius = Math.max(4, Math.min(32, params.radius ?? 16));
    let traded = 0;
    let lastReason = null;
    const isIdleAdultPiglin = (e) => {
      if (!e || e.id == null) return false;
      if (e.isBaby === true || e.aggressive === true) return false;
      if (e.offhand === currency || e.holdingGold === true) return false;
      return true;
    };
    const findPiglins = async () => {
      const list = await mc.find({ kind: 'entities', name: 'piglin', radius: barterRadius, limit: 16 });
      if (!Array.isArray(list)) return [];
      const filtered = params.entityId != null
        ? list.filter((e) => e.id === params.entityId)
        : list;
      return filtered.filter(isIdleAdultPiglin).sort((a, b) => (a.distance ?? 99) - (b.distance ?? 99));
    };
    if (helpers.countItem(snap, currency) < 1) {
      return fail({ reason: `missing_${currency}`, confirmed: 0, remaining: wantTrades, snap });
    }
    for (let t = 0; t < wantTrades; t++) {
      if (budget?.nearLimit?.(4, 10)) break;
      if (helpers.countItem(snap, currency) < 1) { lastReason = `missing_${currency}`; break; }
      let candidates = await findPiglins();
      if (!candidates.length) {
        if (typeof mc.wait === 'function' && t > 0) {
          await mc.wait({ durationMs: 2500 }).catch(() => {});
          candidates = await findPiglins();
        }
        if (!candidates.length) { lastReason = 'no_idle_adult_piglin'; break; }
      }
      let target = candidates[0];
      let dist = Number.isFinite(target.distance)
        ? target.distance
        : (target.pos && snap?.pos ? helpers.dist3(snap.pos, target.pos) : 99);
      // Band 3 (> 5.5m): dynamic track to within 4.5m
      if (dist > 5.5) {
        const mv = await helpers.retryOnReflexPause(() =>
          mc.move({ entityId: target.id, range: 4.5, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 8000 })
        );
        if (helpers.classifyReceipt(mv).isUnknown) {
          return fail({ reason: 'unconfirmed_effect', effects: 'unknown', confirmed: traded, remaining: wantTrades - traded, snap });
        }
        snap = await mc.observe({ what: 'state' });
        const refreshed = (await findPiglins()).find((e) => e.id === target.id);
        if (!refreshed) { lastReason = 'target_changed'; continue; }
        target = refreshed;
        dist = Number.isFinite(target.distance)
          ? target.distance
          : (target.pos && snap?.pos ? helpers.dist3(snap.pos, target.pos) : 99);
        if (dist > 5.8) { lastReason = mv?.reason ?? 'out_of_reach'; continue; }
      }
      const beforeGold = helpers.countItem(snap, currency);
      let delivered = false;
      // Band 1 (<= 2.6m): direct right-click via reflex-safe hand
      if (dist <= 2.6) {
        const used = await helpers.withReflexSafeHand(currency, () =>
          mc.use({ via: 'entity', held: currency, aim: { entityId: target.id }, autoApproach: false })
        );
        if (helpers.classifyReceipt(used).isUnknown) {
          return fail({ reason: 'unconfirmed_effect', effects: 'unknown', confirmed: traded, remaining: wantTrades - traded, snap });
        }
        snap = await mc.observe({ what: 'state' });
        if (helpers.countItem(snap, currency) < beforeGold || helpers.confirmedOk(used)) {
          delivered = true;
        } else {
          lastReason = used?.reason ?? 'interact_failed';
        }
      }
      // Band 2 (2.6–5.5m, or direct right-click fallback): stationary aimed drop bypassing discard corridor
      if (!delivered && dist <= 5.8 && typeof mc.drop === 'function') {
        const dropped = await helpers.retryOnReflexPause(() =>
          mc.drop({ item: currency, count: 1, toEntityId: target.id })
        );
        if (helpers.classifyReceipt(dropped).isUnknown) {
          return fail({ reason: 'unconfirmed_effect', effects: 'unknown', confirmed: traded, remaining: wantTrades - traded, snap });
        }
        snap = await mc.observe({ what: 'state' });
        if (helpers.confirmedOk(dropped) || helpers.countItem(snap, currency) < beforeGold) {
          delivered = true;
        } else {
          lastReason = dropped?.reason ?? 'drop_failed';
        }
      }
      if (!delivered) continue;
      traded++;
      // Wait 6–8s for Piglin inspection & barter output drop, then collect
      const dropOrigin = target.pos ?? snap?.pos;
      let sawOutput = false;
      for (let w = 0; w < 8 && typeof mc.wait === 'function'; w++) {
        await mc.wait({ durationMs: 1000 }).catch(() => {});
        if (w >= 4 && typeof mc.find === 'function') {
          const nearDrops = await mc.find({ kind: 'drops', origin: dropOrigin, radius: 6, limit: 12 }).catch(() => []);
          if (Array.isArray(nearDrops) && nearDrops.some((d) => d?.item && d.item !== currency)) {
            sawOutput = true;
            break;
          }
        }
      }
      if (sawOutput || typeof helpers.sweepDrops === 'function') {
        const swept = await helpers.sweepDrops({
          snap,
          origin: dropOrigin,
          radius: 7,
          match: (name) => name !== currency,
          maxMoves: 6,
        });
        if (swept?.snap) snap = swept.snap;
      }
      snap = await mc.observe({ what: 'state' });
    }
    const remaining = Math.max(0, wantTrades - traded);
    if (traded === 0) {
      return fail({ reason: lastReason ?? 'barter_failed', confirmed: 0, remaining, snap });
    }
    return helpers.buildReceipt({
      status: remaining === 0 ? 'ok' : 'partial',
      playbook: 'tend',
      confirmed: traded,
      remaining,
      ...(remaining > 0 && lastReason ? { reason: lastReason } : {}),
      stateSummary: helpers.summarizeState(snap),
    });
  }

  if (action === 'interact_entity') {
    const entities = params.entityId != null
      ? [{ id: params.entityId }]
      : await mc.find({ kind: 'entities', ...(params.entityName && { name: params.entityName }), radius, limit: maxActions });
    if (!Array.isArray(entities) || entities.length === 0) {
      return fail({ reason: 'no_entities_found', confirmed: 0, remaining: 1, decision: ['move_closer_or_check_entity_name'], snap });
    }
    const targetCount = Math.min(maxActions, entities.length);
    let lastReason = null;
    for (let i = 0; i < targetCount; i++) {
      const ent = entities[i];
      if (completed >= maxActions || budget?.nearLimit?.(4, 8)) break;
      const runInteract = () => mc.use({
        via: 'entity',
        ...(params.item && { held: params.item }),
        aim: { entityId: ent.id },
        autoApproach: true,
      });
      const res = params.item
        ? await helpers.withReflexSafeHand(params.item, runInteract)
        : await helpers.retryOnReflexPause(runInteract);
      if (helpers.classifyReceipt(res).isUnknown) {
        return fail({ reason: 'unconfirmed_effect', effects: 'unknown', confirmed: completed, remaining: Math.max(0, targetCount - completed) });
      }
      if (res?.status === 'ok') completed++;
      else lastReason = res?.reason ?? 'interact_failed';
    }
    const remaining = Math.max(0, targetCount - completed);
    if (completed === 0 && remaining > 0) {
      return fail({ reason: lastReason ?? 'interact_failed', confirmed: 0, remaining, decision: ['approach_entity_and_retry'] });
    }
    return helpers.buildReceipt({
      status: 'ok',
      playbook: 'tend',
      confirmed: completed,
      remaining,
      stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
    });
  }

  // Crop harvest / replant / block interact loop
  const cropNames = params.target
    ? [params.target]
    : Array.isArray(params.targets)
      ? params.targets
      : params.crop
        ? [params.crop]
        : (Array.isArray(params.crops) ? params.crops : Object.keys(cropCatalog()).filter((name) => cropCatalog()[name].matureAge));

  if (action === 'replant') {
    const { cropBlock, seed, support } = resolveCropAndSeed(cropNames[0], params.replantItem);
    if (!seed) {
      return fail({ reason: 'missing_replant_item', harvested: 0, replanted: 0, snap });
    }
    // Occupied soil must not spend the planting quota before we inspect it.
    const soil = await mc.find({ kind: 'blocks', name: support, radius: Math.min(radius, 46), limit: 128 });
    let replanted = 0;
    let lastReason = null;
    let targetCellsCount = 0;
    let effects = 'confirmed';

    if (soil.length > 0) {
      const abovePositions = soil.map((f) => ({ x: f.pos.x, y: f.pos.y + 1, z: f.pos.z }));
      const aboveObs = await mc.observe({ what: 'blocks', positions: abovePositions });
      const openCells = (aboveObs.blocks ?? []).filter(
        (b) => b.state === 'known' && (b.block === 'air' || b.block === 'cave_air' || b.block === 'void_air')
      );
      targetCellsCount = Math.min(openCells.length, maxActions);
      let localSeeds = helpers.countItem(snap, seed);
      const hand = helpers.handUse(snap.equipment?.hand);
      const stance = planStance(ctx, snap);
      for (let i = 0; i < targetCellsCount; i++) {
        if (budget?.nearLimit?.(4, 8)) break;
        const cell = openCells[i];
        if (localSeeds < 1) {
          snap = await mc.observe({ what: 'state' });
          localSeeds = helpers.countItem(snap, seed);
          hand.reset();
        }
        if (localSeeds < 1) { lastReason = 'missing_replant_item'; break; }
        const mv = await stance.work('place', cell.pos, openCells.slice(i, targetCellsCount).map((b) => b.pos));
        const moveProof = helpers.classifyReceipt(mv);
        if (moveProof.isUnknown) return fail({ ...helpers.mutationFailure(mv), confirmed: replanted, harvested: 0, replanted });
        if (moveProof.isPartial) effects = 'partial';
        if (moveProof.isReflexPause) { lastReason = mv.reason; break; }
        if (mv && !mv.reached) { lastReason = mv.reason ?? 'no_stance'; continue; }
        const planted = await hand.use({ via: 'block', held: seed, aim: { pos: helpers.atY(cell.pos, cell.pos.y - 1), normal: helpers.UP },
          want: { block: cropBlock }, autoApproach: !mv });
        stance.afterAction(planted, !mv);
        const proof = helpers.classifyReceipt(planted);
        if (proof.isUnknown) return fail({ ...helpers.mutationFailure(planted), confirmed: replanted, harvested: 0, replanted });
        if (proof.isPartial) effects = 'partial';
        if (helpers.confirmedOk(planted) || (proof.isPartial && (await helpers.readBlocks([cell.pos])).get(helpers.keyOf(cell.pos))?.block === cropBlock)) {
          replanted++;
          localSeeds--;
        } else lastReason = planted?.reason ?? 'replant_failed';
        if (proof.isReflexPause) break;
      }
    }
    const rem = Math.max(0, targetCellsCount - replanted);
    const failed = rem > 0;
    return helpers.buildReceipt({
      status: failed ? 'escalate' : 'ok',
      playbook: 'tend',
      confirmed: replanted,
      harvested: 0,
      replanted,
      remaining: rem,
      effects,
      ...(failed && { reason: lastReason ?? 'replant_failed', decision: ['check_seeds_and_farmland'] }),
      stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
    });
  }

  const normalizedCrops = cropNames.map((n) => resolveCropAndSeed(n).cropBlock);
  const found = await mc.find({
    kind: 'blocks',
    ...(normalizedCrops.length === 1 ? { name: normalizedCrops[0] } : { names: normalizedCrops }),
    radius,
    limit: 128,
    cluster: false,
  });

  if (found.length === 0) {
    return helpers.buildReceipt({
      status: 'ok',
      playbook: 'tend',
      confirmed: 0,
      harvested: 0,
      replanted: 0,
      remaining: 0,
      reason: 'no_crops_found',
      stateSummary: helpers.summarizeState(snap),
    });
  }

  if (action === 'interact') {
    const targetCount = Math.min(maxActions, found.length);
    let lastReason = null;
    for (let i = 0; i < targetCount; i++) {
      const target = found[i];
      if (completed >= maxActions || budget?.nearLimit?.(4, 8)) break;
      const res = await helpers.retryOnReflexPause(() =>
        mc.use({ via: 'block', aim: { pos: target.pos }, autoApproach: true })
      );
      if (helpers.classifyReceipt(res).isUnknown) {
        return fail({ reason: 'unconfirmed_effect', effects: 'unknown', confirmed: completed, remaining: Math.max(0, targetCount - completed) });
      }
      if (res?.status === 'ok') completed++;
      else lastReason = res?.reason ?? 'interact_failed';
    }
    const remaining = Math.max(0, targetCount - completed);
    if (completed === 0 && remaining > 0) {
      return fail({ reason: lastReason ?? 'interact_failed', confirmed: 0, remaining, decision: ['check_block_reach_and_retry'] });
    }
    return helpers.buildReceipt({
      status: 'ok',
      playbook: 'tend',
      confirmed: completed,
      remaining,
      stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
    });
  }

  // action === 'harvest'
  const obs = await mc.observe({
    what: 'blocks',
    positions: found.slice(0, 128).map((m) => m.pos),
    includeProps: true,
  });

  const rawMature = (obs.blocks ?? []).filter((b) => {
    if (b.state !== 'known') return false;
    const spec = cropCatalog()[b.block];
    if (!spec) return true;
    const age = b.properties?.age;
    return age !== undefined && Number(age) >= spec.matureAge;
  });
  const matureCells = [];
  const pool = [...rawMature];
  let curRef = snap?.pos ?? { x: 0, y: 64, z: 0 };
  while (pool.length > 0) {
    let bestIdx = 0, bestDist = Infinity;
    for (let j = 0; j < pool.length; j++) {
      const d = helpers.dist3(curRef, pool[j].pos);
      if (d < bestDist) { bestDist = d; bestIdx = j; }
    }
    const next = pool.splice(bestIdx, 1)[0];
    matureCells.push(next);
    curRef = next.pos;
  }

  let harvested = 0;
  let replanted = 0;
  let replantFailures = 0;
  let lastReplantReason = null;
  let lastHarvestReason = null;
  const harvestExpectedDrops = new Set();
  const localSeeds = Object.create(null);
  let effects = 'confirmed';
  const track = (receipt) => {
    const proof = helpers.classifyReceipt(receipt);
    if (proof.isPartial) effects = 'partial';
    return proof;
  };

  const stance = planStance(ctx, snap);
  const hand = helpers.handUse(snap.equipment?.hand);
  for (const [i, target] of matureCells.entries()) {
    if (harvested >= maxActions || budget?.nearLimit?.(6, 12)) break;
    const mv = await stance.work('dig', target.pos, matureCells.slice(i, i + 32).map((cell) => cell.pos));
    const moveProof = track(mv);
    if (moveProof.isUnknown) return fail({ ...helpers.mutationFailure(mv), confirmed: harvested, harvested, replanted });
    if (moveProof.isReflexPause) { lastHarvestReason = mv.reason; break; }
    if (mv && !mv.reached) { lastHarvestReason = mv.reason ?? 'no_stance'; continue; }
    const dug = await helpers.retryOnReflexPause(() =>
      mc.dig({ pos: target.pos, expectedBlock: target.block, collect: false, autoApproach: !mv })
    );
    stance.afterAction(dug, !mv);
    if (track(dug).isUnknown) {
      return fail({ reason: 'unconfirmed_effect', effects: 'unknown', confirmed: harvested, harvested, replanted });
    }
    if (!dug?.broken) {
      lastHarvestReason = dug?.reason ?? 'harvest_failed';
      continue;
    }
    harvested++;
    const cropSpec = resolveCropAndSeed(target.block, params.replantItem);
    for (const d of cropSpec.drops) harvestExpectedDrops.add(d);
    if (cropSpec.seed) harvestExpectedDrops.add(cropSpec.seed);

    if (replant) {
      const { cropBlock, seed } = cropSpec;
      if (!seed) {
        replantFailures++;
        lastReplantReason ??= 'missing_replant_item';
        continue;
      }
      if (localSeeds[seed] === undefined) localSeeds[seed] = helpers.countItem(snap, seed);
      if (localSeeds[seed] < 1) {
        snap = await mc.observe({ what: 'state' });
        localSeeds[seed] = helpers.countItem(snap, seed);
      }
      if (localSeeds[seed] < 1) {
        const sw = await helpers.sweepDrops({
          origin: target.pos,
          radius: 4,
          limit: 8,
          match: (n) => n === seed || harvestExpectedDrops.has(n),
          maxMoves: 3,
          snap,
          checkSatisfied: (s) => helpers.countItem(s, seed) >= 1,
          budget,
        });
        track(sw);
        if (sw.fatal) {
          return fail({ reason: sw.fatal, effects: sw.effects ?? effects, confirmed: harvested, harvested, replanted });
        }
        snap = sw.snap ?? await mc.observe({ what: 'state' });
        localSeeds[seed] = helpers.countItem(snap, seed);
        stance.afterAction({ playerPos: snap.pos }, true);
      }
      if (localSeeds[seed] < 1) {
        replantFailures++;
        lastReplantReason ??= 'missing_replant_item';
        continue;
      }
      const planted = await hand.use({ via: 'block', held: seed,
        aim: { pos: helpers.atY(target.pos, target.pos.y - 1), normal: helpers.UP }, want: { block: cropBlock }, autoApproach: !mv });
      stance.afterAction(planted, false);
      const proof = track(planted);
      if (proof.isUnknown) return fail({ ...helpers.mutationFailure(planted), confirmed: harvested, harvested, replanted });
      if (helpers.confirmedOk(planted) || (proof.isPartial &&
          (await helpers.readBlocks([target.pos])).get(helpers.keyOf(target.pos))?.block === cropBlock)) {
        replanted++;
        localSeeds[seed] = Math.max(0, localSeeds[seed] - 1);
      } else {
        replantFailures++;
        lastReplantReason ??= planted?.reason ?? 'replant_failed';
      }
    }
  }

  if (harvested > 0) {
    const sw = await helpers.sweepDrops({
      origin: matureCells[0]?.pos ?? snap?.pos,
      radius: Math.min(16, radius + 4),
      limit: 24,
      match: (n) => harvestExpectedDrops.size === 0 || harvestExpectedDrops.has(n),
      maxMoves: 12,
      snap,
      budget,
    });
    track(sw);
    if (sw.fatal) {
      return fail({ reason: sw.fatal, effects: sw.effects ?? effects, confirmed: harvested, harvested, replanted });
    }
    snap = sw.snap ?? await mc.observe({ what: 'state' });
  }

  const harvestZeroFailed = matureCells.length > 0 && harvested === 0;
  const replantFailed = replant && replantFailures > 0;
  return helpers.buildReceipt({
    status: (harvestZeroFailed || replantFailed) ? 'escalate' : 'ok',
    playbook: 'tend',
    confirmed: harvested,
    harvested,
    replanted,
    effects,
    remaining: replantFailed ? replantFailures : Math.max(0, matureCells.length - harvested),
    ...((harvestZeroFailed || replantFailed) && {
      reason: harvestZeroFailed ? (lastHarvestReason ?? 'harvest_failed') : (lastReplantReason ?? 'replant_failed'),
      decision: harvestZeroFailed ? ['check_crop_reach_and_retry'] : ['gather_seeds_or_check_farmland'],
    }),
    stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
  });
}
