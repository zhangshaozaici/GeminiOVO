export const META = Object.freeze({
  id: 'gather',
  version: 1,
  description: 'Gather blocks, flora, and mob drops with body-planned work faces and inventory verification.',
});

const INGOT_BLOCK_FALLBACK = Object.freeze({
  iron_ingot: ['iron_ore', 'deepslate_iron_ore'],
  gold_ingot: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  copper_ingot: ['copper_ore', 'deepslate_copper_ore'],
});

const SURFACE_FLORA_BLOCKS = new Set([
  'grass', 'tall_grass', 'fern', 'large_fern', 'sugar_cane', 'dead_bush',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet',
  'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'sweet_berry_bush',
]);
const livingCrops = () => globalThis.__SURVIVAL_CATALOGS.LIVING_CROP_MATURE_AGE;
const cropSources = () => globalThis.__SURVIVAL_CATALOGS.CROP_HARVEST_SOURCES;
const cropResults = () => globalThis.__SURVIVAL_CATALOGS.CROP_HARVEST_RESULTS;

function isOreLikeBlockName(name) {
  return Boolean(typeof name === 'string' && (name.endsWith('_ore') || name === 'ancient_debris'));
}

function resolveTargetSpec(params, helpers = null) {
  const cat = helpers?.catalog ?? globalThis.__ITEM_CATALOG ?? null;
  const items = [];
  if (typeof params.item === 'string' && params.item.trim()) items.push(params.item.trim().replace(/^minecraft:/, ''));
  if (Array.isArray(params.items)) {
    for (const i of params.items) {
      if (typeof i === 'string' && i.trim()) items.push(i.trim().replace(/^minecraft:/, ''));
    }
  }
  const blockNames = [];
  const explicitBlocks = [];
  const blockSeen = new Set();
  const dropItems = new Set();
  const addBlock = (b) => {
    if (!blockSeen.has(b)) {
      blockSeen.add(b);
      blockNames.push(b);
    }
  };
  if (Array.isArray(params.blocks)) {
    for (const b of params.blocks) {
      if (typeof b === 'string' && b.trim()) {
        const clean = b.trim().replace(/^minecraft:/, '');
        explicitBlocks.push(clean);
        addBlock(clean);
      }
    }
  }
  if (typeof params.block === 'string' && params.block.trim()) {
    const clean = params.block.trim().replace(/^minecraft:/, '');
    explicitBlocks.push(clean);
    addBlock(clean);
  }
  for (const item of items) {
    const ingotBlocks = INGOT_BLOCK_FALLBACK[item] ?? null;
    if (explicitBlocks.length === 0) {
      const mapped = ingotBlocks
        ?? (Object.hasOwn(cropSources(), item) ? [cropSources()[item]] : null)
        ?? (cat?.resolveBlockMatchNames ? cat.resolveBlockMatchNames(item) : [item]);
      for (const b of mapped) addBlock(b);
    }
    const prods = cat?.resolveHarvestProducts ? cat.resolveHarvestProducts(item) : [item];
    for (const d of prods) dropItems.add(d);
    if (ingotBlocks && cat?.resolveHarvestProducts) {
      for (const b of ingotBlocks) {
        for (const d of cat.resolveHarvestProducts(b)) dropItems.add(d);
      }
    }
  }
  if (items.length === 0) {
    for (const b of explicitBlocks) {
      if (!b.startsWith('#')) {
        const mapped = cropResults()[b] ?? (cat?.resolveHarvestProducts ? cat.resolveHarvestProducts(b) : null);
        if (Array.isArray(mapped) && mapped.length > 0) {
          for (const d of mapped) dropItems.add(d);
        } else {
          dropItems.add(b);
        }
      }
    }
  }
  if (blockNames.length === 0) {
    addBlock('cobblestone');
    addBlock('stone');
    dropItems.add('cobblestone');
    dropItems.add('stone');
  }
  const matchLogs = blockSeen.has('#logs');
  const matchOres = blockSeen.has('#ores');
  const isLogName = (n) => (cat?.isLogItemName ? cat.isLogItemName(n) : (typeof helpers?.isLogItemName === 'function' ? helpers.isLogItemName(n) : false));
  const isWildLogBlock = (n) => (cat?.isWildTreeLogName ? cat.isWildTreeLogName(n) : Boolean(n && !n.startsWith('stripped_') && (n.endsWith('_log') || n.endsWith('_stem') || n === 'bamboo_block')));
  const isOreItem = (n) => (cat?.isOreItemName ? cat.isOreItemName(n) : (typeof helpers?.isOreItemName === 'function' ? helpers.isOreItemName(n) : false));
  const matchesBlock = (b) => Boolean(b && (blockSeen.has(b) || (matchLogs && isWildLogBlock(b)) || (matchOres && isOreLikeBlockName(b))));
  const matchesItem = (name) => Boolean(name && (dropItems.has(name) || (matchLogs && isLogName(name)) || (matchOres && isOreItem(name))));
  const primaryLabel = items[0] ?? blockNames[0];
  return {
    primaryLabel,
    blockNames: blockNames.slice(0, 16),
    dropItems: [...dropItems],
    matchesBlock,
    matchesItem,
  };
}

function gainedItems(start, end, match, gain) {
  const items = Object.fromEntries(Object.entries(end.inventory ?? {}).filter(([item, count]) =>
    match(item) && count > (start.inventory?.[item] ?? 0)).map(([item, count]) => [item, count - (start.inventory?.[item] ?? 0)]));
  return Object.values(items).reduce((sum, n) => sum + n, 0) === gain && gain > 0 ? { confirmedByItem: items } : {};
}

const finitePos = (pos) => pos && [pos.x, pos.y, pos.z].every(Number.isFinite);
const offset = (pos, x, y, z) => ({ x: pos.x + x, y: pos.y + y, z: pos.z + z });
const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
const NEIGHBORS = [...SIDES, [0, 1, 0], [0, -1, 0]];
const STALE_DIG_REASONS = new Set(['air', 'block_changed', 'target_changed', 'crop_not_ripe']);

async function recoverDrops(params, ctx) {
  const { mc, helpers: h, budget } = ctx;
  let snap = await mc.observe({ what: 'state' });
  const deathHint = ctx?.runtimeCtx?.lastDeathHint ?? snap?.lastDeathHint ?? null;
  const explicitGoal = params.net_gain ?? params.count ?? null;
  const sweepAll = explicitGoal == null;
  if (!params.deathPos && !params.anchor && deathHint?.dimension && snap?.dimension && deathHint.dimension !== snap.dimension) {
    return {
      status: 'escalate', playbook: 'gather', confirmed: 0, confirmedByItem: {}, remaining: explicitGoal ?? 0,
      drops: { recovered: 0, vanished: 0, foreign: 0 }, effects: 'confirmed', reason: 'death_in_other_dimension',
    };
  }
  const origin = params.deathPos ?? params.anchor ?? h.runtimePoint(ctx, snap, 'lastDeathHint', 'deathPos') ?? (finitePos(snap?.pos) ? snap.pos : null);
  const radius = params.radius ?? 12, wanted = sweepAll ? Infinity : explicitGoal;
  const rawItems = Array.isArray(params.items) ? params.items.filter(Boolean) : (params.item ? [params.item] : []);
  const items = rawItems.length > 0 ? new Set(rawItems) : null;
  const quantities = new Map(), drops = { recovered: 0, vanished: 0, foreign: 0 };
  let confirmed = 0, totalSeen = 0, effects = 'confirmed', lastReason;
  const finish = (reason) => ({
    status: !reason ? 'ok' : ['budget_slice', 'paused_by_reflex'].includes(reason) ? 'checkpoint' : 'escalate',
    playbook: 'gather', confirmed, confirmedByItem: Object.fromEntries(quantities),
    remaining: sweepAll ? Math.max(0, totalSeen - confirmed) : Math.max(0, wanted - confirmed),
    drops, effects, ...(reason && { reason }),
  });
  if (!origin) return finish('missing_death_pos');
  if (!finitePos(snap?.pos) || h.dist3(snap.pos, origin) > radius) return finish('not_at_death_site');
  if (!snap.inventory) return finish('inventory_unobserved');

  const find = async () => (await mc.find({ kind: 'drops', origin, radius, limit: 24,
    ...(items && items.size === 1 && { name: items.values().next().value }) })).filter(d =>
    Number.isSafeInteger(d?.id) && Number.isSafeInteger(d.count) && d.count > 0 && (!items || items.has(d.item)) &&
    finitePos(d.pos) && h.dist3(d.pos, origin) <= radius);
  const sightings = await find();
  if (!sightings.length) return finish('no_recovery_drops');
  totalSeen = sightings.reduce((sum, d) => sum + d.count, 0);
  for (const [index, drop] of sightings.entries()) {
    // The initial sighting has a baseline; subsequent drops need two extra reads.
    if (budget?.nearLimit?.(1, index > 0 ? 2 : 0)) return finish('budget_slice');
    const same = d => d.id === drop.id && d.item === drop.item && d.spawnSeq === drop.spawnSeq;
    if (index > 0) {
      // Recheck identity and use a fresh inventory baseline for each pickup.
      const freshSnap = await mc.observe({ what: 'state' });
      if (!freshSnap?.inventory) return finish('inventory_unobserved');
      const liveNow = await find();
      if (!liveNow.some(same)) {
        const incidentalDelta = h.countItem(freshSnap, drop.item) - h.countItem(snap, drop.item);
        snap = freshSnap;
        if (incidentalDelta > 0) {
          const credit = Math.min(incidentalDelta, drop.count);
          quantities.set(drop.item, (quantities.get(drop.item) ?? 0) + credit);
          confirmed += credit;
          drops.recovered++;
          if (!sweepAll && confirmed >= wanted) return finish();
        } else {
          drops.vanished++;
        }
        continue;
      }
      snap = freshSnap;
    }
    const move = await h.retryOnReflexPause(async attempt => {
      if (attempt) {
        if (budget?.nearLimit?.(0, 1)) return { reason: 'budget_slice' };
        if (!(await find()).some(same)) return { reason: 'drop_vanished' };
      }
      return mc.move({ entityId: drop.id, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 4500, leash: { pos: origin, radius } });
    }, { allowPartial: true });
    const proof = h.classifyReceipt(move);
    if (proof.isUnknown) { effects = 'unknown'; return finish('unconfirmed_effect'); }
    if (proof.isPartial) effects = 'partial';
    if (move?.collectedByOther || move?.reason === 'collected_by_other') drops.foreign++;
    else if (move?.collected) {
      const after = await mc.observe({ what: 'state' });
      const delta = h.countItem(after, drop.item) - h.countItem(snap, drop.item);
      const report = move.inventoryDelta;
      const credit = Math.min(delta, report?.delta ?? move.obtained ?? drop.count, drop.count);
      if ((snap.epoch != null && snap.epoch !== after?.epoch) || (report?.item && report.item !== drop.item) || !(credit > 0)) {
        effects = 'unknown';
        return finish('pickup_unverified');
      }
      snap = after;
      quantities.set(drop.item, (quantities.get(drop.item) ?? 0) + credit);
      confirmed += credit;
      drops.recovered++;
      if (!sweepAll && confirmed >= wanted) return finish();
    } else if (['target_missing', 'target_gone', 'target_changed', 'drop_vanished'].includes(move?.reason)) drops.vanished++;
    else lastReason = move?.reason ?? 'pickup_not_collected';
    if (proof.isReflexPause) return finish('paused_by_reflex');
  }
  return finish(lastReason ?? (drops.foreign ? 'collected_by_other' : drops.vanished ? 'drop_vanished' : (sweepAll && confirmed > 0 ? undefined : 'insufficient_recovery_drops')));
}

export async function run(params = {}, ctx = {}) {
  if (params.recoverDrops) return recoverDrops(params, ctx);
  const { mc, helpers: h, budget, checkpoint } = ctx;
  const previous = ctx.runtimeCtx?.checkpoint ?? {}, saved = previous.bookState ?? previous;
  const { quotas } = params, names = Object.keys(quotas ?? {}), stock = params.basis !== 'net_gain';
  const mob = params.entityName != null || params.entityId != null;
  const explicitBlocks = Boolean(params.block || params.blocks);
  const spec = resolveTargetSpec(quotas ? { ...params, items: names } : params, h);
  const flora = !mob && params.requireDrops !== true && spec.blockNames.every((b) => SURFACE_FLORA_BLOCKS.has(b));
  const radius = params.radius ?? 48, collectDrops = params.collectDrops !== false;
  const maxBreak = params.maxBreakBudget ?? 2000;
  const maxPlace = params.maxPlaceBudget ?? 16;
  const reserve = params.minDurability ?? 2, minSlots = params.minEmptySlots ?? 1;
  const tierFor = (block) => params.requireDrops === false ? 0 : h.requiredPickaxeTier(block);
  const policyFailed = Array.isArray(ctx.runtimeCtx?.policy?.failedClusters) ? ctx.runtimeCtx.policy.failedClusters : [];
  const failed = new Set([...policyFailed, ...(saved.failedClusters ?? [])]), handled = new Set();
  const failedDrops = new Set(saved.failedDropIds ?? []), dropAttempts = new Map(), litSites = [];
  let broken = saved.blocksBrokenUsed ?? saved.blocksBroken ?? 0, placed = saved.blocksPlacedUsed ?? 0;
  let snap = await mc.observe({ what: 'state' });
  const start = snap;
  const sum = (map) => Object.values(map).reduce((total, n) => total + n, 0);
  const inventoryBaseline = saved.inventoryBaseline ?? saved.initialCount ?? previous.initialCount ?? h.countItem(snap, spec.matchesItem);
  // Resumed scalar jobs ask for the uncredited gain; quota jobs still use the original quotas.
  const credited = saved.inventoryBaseline == null ? 0 : sum(previous.confirmed ?? {});
  const initialCount = inventoryBaseline + credited;
  const totalGoal = params.net_gain == null ? params.target : undefined;
  const wanted = totalGoal != null ? Math.max(0, totalGoal - initialCount) : params.net_gain ?? params.count ?? 4;
  const quotaBaseline = saved.quotaBaseline ?? Object.fromEntries(names.map((name) => [
    name, Math.max(0, h.countItem(snap, name) - (previous.confirmed?.[name] ?? 0)),
  ]));
  const gain = (s = snap) => Math.max(0, h.countItem(s, spec.matchesItem) - initialCount);
  const acquired = (s = snap) => Object.fromEntries(names.map((name) => [
    name, Math.max(0, Math.min(quotas[name], h.countItem(s, name) - (stock ? 0 : quotaBaseline[name]))),
  ]));
  const gap = (s = snap) => {
    const count = acquired(s);
    return Object.fromEntries(names.map((name) => [name, quotas[name] - count[name]]));
  };
  const remaining = (s = snap) => quotas ? sum(gap(s)) : Math.max(0, wanted - gain(s));

  let heading = params.anchor, workY = params.workY, lastReason, effects = 'confirmed';
  let tool, toolSample, failedRoutes = 0, pauses = 0, killed = 0, pendingDrops = true;
  const runRoam = async (probe, rad = radius) => {
    const rm = await h.roamFrontier({
      mc, helpers: h, snap, radius: rad, maxHops: params.maxHops ?? 3, workY,
      route: params.route, ...(params.route === 'safe' && { maxBreak: 0, maxPlace: 0 }), state: roamState, budget, probe,
    });
    snap = rm.snap; save();
    if (rm.effects === 'unknown') return { err: 'unconfirmed_effect' };
    if (rm.paused) return { err: 'paused_by_reflex' };
    return rm;
  };
  const roamState = saved.roamState ?? { visitedSectors: [], blockedSectors: [], lastAngle: null };
  const canRoam = Boolean(params.roam === true && radius >= 24);
  const bookState = () => ({
    failedClusters: [...failed].slice(-32), failedDropIds: [...failedDrops].slice(-12),
    blocksBrokenUsed: broken, blocksPlacedUsed: placed, roamState, ...(quotas ? { quotaBaseline } : { inventoryBaseline }),
  });
  const save = () => checkpoint?.({ bookState: bookState() });
  const finish = (reason = null, extra = {}) => {
    const status = !reason ? 'ok' : ['budget_slice', 'paused_by_reflex'].includes(reason) ? 'checkpoint' : 'escalate';
    const quotaProgress = quotas && acquired();
    const confirmedByItem = quotas && Object.fromEntries(names.map((name) => [
      name, Math.max(0, quotaProgress[name] - (previous.confirmed?.[name] ?? 0)),
    ]));
    const state = bookState();
    checkpoint?.({ bookState: state });
    return {
      ...h.buildReceipt({
        status, playbook: 'gather', confirmed: quotas ? sum(confirmedByItem) : gain(), remaining: remaining(),
        ...(quotas ? { confirmedByItem } : gainedItems(start, snap, spec.matchesItem, gain())),
        ...(!quotas && totalGoal != null && wanted === 0 && { reason: 'already_satisfied', checkpoint: { initialCount, target: totalGoal } }),
        ...(!quotas && (status === 'checkpoint' || reason === 'break_budget_exhausted') && {
          checkpoint: { initialCount, blocksBroken: broken, blocksBrokenUsed: broken },
        }),
        ...(!quotas && !reason && litSites.length > 0 && { checkpoint: { torchesPlaced: litSites.length } }),
        ...(reason && { reason }), effects, bookState: state, stateSummary: h.summarizeState(snap),
        ...(failedRoutes > 0 && { attempts: failedRoutes }),
      }),
      ...(quotas && { remainingByItem: gap(), quotaProgress }),
      ...(mob && { source: 'mob', killed }), ...extra,
    };
  };
  const record = (receipt) => {
    const proof = h.classifyReceipt(receipt);
    if (proof.isUnknown) effects = 'unknown';
    else if (proof.isPartial && effects !== 'unknown') effects = 'partial';
    return proof;
  };
  const progress = () => { failedRoutes = 0; pauses = 0; lastReason = undefined; };
  const markFailed = (targets, reason) => {
    for (const pos of targets) failed.add(h.keyOf(pos));
    lastReason = reason ?? 'no_stance';
    return ++failedRoutes > (params.maxRetries ?? 2);
  };
  const refresh = async () => { snap = await mc.observe({ what: 'state' }); };
  const refreshPose = async () => {
    const fresh = await mc.observe({ what: 'state' }).catch(() => null);
    if (!finitePos(fresh?.pos)) return false;
    snap = fresh;
    return true;
  };
  const resume = async (receipt) => {
    tool = toolSample = null;
    const fresh = await refreshPose();
    return fresh && !h.classifyReceipt(receipt).isUnknown && ++pauses <= 6;
  };
  const standingStepFails = new Map();
  const move = async (args) => {
    const mv = await mc.move(args);
    const proof = record(mv);
    if (proof.isUnknown) return mv;
    if (finitePos(mv?.pos)) snap = { ...snap, pos: mv.pos };
    const cuts = mv?.edits?.broken ?? 0, supports = mv?.edits?.placed ?? 0;
    if (cuts || supports) {
      broken += cuts;
      placed += supports;
      if (tool) tool.left -= cuts;
      if (cuts) { pendingDrops = true; }
      save();
      if (!proof.isReflexPause) await refresh();
    }
    return mv;
  };
  const safeMove = (goal) => move({ ...goal, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 8000 });

  const needsTool = (tier) => {
    const minToolTier = Math.max(1, tier), needed_tool = h.tierToPickaxe(minToolTier);
    return finish('needs_tool', {
      needed_tool, minToolTier, minDurability: reserve,
      recovery: { playbook: 'sustain', params: { needs: ['tool'], minToolTier, minDurability: reserve,
        ...(params.allowToolCraft === false && { maxCrafts: 0 }), ...(params.allowDiamondCraft === true && { allowDiamondCraft: true }),
      } },
    });
  };
  const toolTier = () => Math.max(h.bestPickaxeTier(snap), h.toolTier(ctx.tactical?.tools?.bestPickaxe));
  const equipTool = async (item, slot) => {
    const eq = await mc.equip({ item, ...(slot != null && { slot }), destination: 'hand' });
    if (record(eq).isUnknown || !h.confirmedOk(eq) || eq.equipped === false) return h.mutationReason(eq, 'needs_tool');
    snap = { ...snap, equipment: { ...snap.equipment, hand: item } };
    return null;
  };
  const toolFor = async (tier, forRoute = false) => {
    if (!tier) return null;
    const sample = ctx.tactical?.tools;
    if (sample?.bestPickaxe && Number.isFinite(sample.remainingUses) &&
        (sample.bestPickaxe !== toolSample?.bestPickaxe || sample.remainingUses !== toolSample?.remainingUses)) {
      toolSample = sample;
      tool = { name: sample.bestPickaxe, tier: h.toolTier(sample.bestPickaxe), left: sample.remainingUses };
    }
    const mustEquip = (name) => forRoute && snap.equipment && snap.equipment.hand !== name;
    if (tool?.tier >= tier && tool.left >= reserve && !mustEquip(tool.name)) return null;
    if (toolTier() >= tier) {
      const view = await mc.observe({ what: 'window' });
      const eligible = (view?.playerSlots ?? []).filter((slot) => h.toolTier(slot.name) >= tier);
      const spare = eligible.filter((slot) => h.durabilityLeft(slot) >= reserve)
        .sort((a, b) => h.toolTier(b.name) - h.toolTier(a.name) || h.durabilityLeft(b) - h.durabilityLeft(a))[0];
      if (spare) {
        if (mustEquip(spare.name) || eligible.some((slot) => h.durabilityLeft(slot) < reserve)) {
          const err = await equipTool(spare.name, spare.slot);
          if (err) return err;
        }
        tool = { name: spare.name, tier: h.toolTier(spare.name), left: h.durabilityLeft(spare) };
        return null;
      }
      if (!eligible.length && !tool && !sample?.lowDurability) {
        const name = h.bestPickaxeName(snap);
        tool = { name, tier: h.toolTier(name), left: Infinity };
        return mustEquip(name) ? equipTool(name) : null;
      }
    }
    if (params.allowToolCraft !== true || (tier >= 4 && params.allowDiamondCraft !== true) || budget?.nearLimit?.(2, 2)) return 'needs_tool';
    const name = h.tierToPickaxe(tier);
    const { recipes } = await mc.find({ kind: 'recipes', name, useTable: true, limit: 1 });
    if (!recipes?.length) return 'needs_tool';
    const before = h.countItem(snap, name);
    const crafted = await mc.window({ action: 'craft', item: name, count: 1, useTable: true });
    const proof = record(crafted);
    if (proof.isUnknown || !(h.confirmedOk(crafted) || proof.isPartial)) return h.mutationReason(crafted, 'needs_tool');
    await refresh();
    if (h.countItem(snap, name) <= before) return 'crafted_tool_not_verified';
    tool = { name, tier, left: h.durabilityLeft({ name }) };
    return mustEquip(name) ? equipTool(name) : null;
  };
  const toolFailure = (reason, tier) => reason === 'needs_tool' ? needsTool(tier) : finish(reason);

  const hasRoom = async () => {
    const empty = snap.emptySlots ?? ctx.tactical?.capacity?.emptySlots ?? h.countFreeSlots(snap);
    if (empty >= minSlots) return true;
    if (quotas || params.minEmptySlots != null || params.workY != null) return false;
    const stacks = Object.entries(snap.inventory ?? {}).filter(([name, n]) => n > 0 && spec.matchesItem(name) && !h.catalog.isNonStackableItem(name));
    if (stacks.some(([name, n]) => n % h.catalog.maxStackSizeFor(name) !== 0)) return true;
    if (!stacks.length) return false;
    const view = await mc.observe({ what: 'window' });
    return (view?.playerSlots ?? []).some((slot) => slot.slot >= 9 && slot.slot <= 44 &&
      spec.matchesItem(slot.name) && slot.count < (slot.stackSize ?? slot.maxStackSize ?? h.catalog.maxStackSizeFor(slot.name)));
  };
  const roomFailure = () => {
    const keepItems = [...new Set([...names, ...Object.keys(snap.inventory ?? {}).filter(spec.matchesItem)])];
    const dx = (heading?.x ?? snap.pos.x) - snap.pos.x, dz = (heading?.z ?? snap.pos.z) - snap.pos.z;
    const avoidHeading = Math.hypot(dx, dz) > 0.01 ? { x: dx, z: dz } : snap.yaw;
    const room = { mode: 'make_room', minEmptySlots: minSlots, keepItems, ...(avoidHeading !== undefined && { avoidHeading }) };
    return finish('inventory_full', params.allowMakeRoom === false || ctx.runtimeCtx?.policy?.allowAutoDrop === false ? {} : {
      keepItems, minEmptySlots: minSlots, ...(avoidHeading !== undefined && { avoidHeading }),
      recovery: { playbook: 'transfer', params: room },
    });
  };
  const targetBlocks = Object.fromEntries(names.map((item) => [item,
    cropSources()[item] ? [cropSources()[item]] : h.catalog.resolveBlockMatchNames(item)
      .filter((block) => h.catalog.resolveHarvestProducts(block).includes(item)),
  ]));
  const yields = (block, item) => explicitBlocks
    ? (cropResults()[block] ?? h.catalog.resolveHarvestProducts(block)).includes(item)
    : targetBlocks[item].includes(block);
  const useful = (block, deficits) => !quotas ? spec.matchesBlock(block) :
    (!explicitBlocks || spec.matchesBlock(block)) && names.some((item) => deficits[item] > 0 && yields(block, item));

  const sweep = async (origin = snap.pos, sweepRadius = flora ? Math.max(14, Math.min(48, radius)) : 14) => {
    if (!pendingDrops || !collectDrops || remaining() === 0 || typeof mc.move !== 'function') return null;
    pendingDrops = false;
    const before = remaining(), deficits = gap();
    const sw = await h.sweepDrops({ mc: { ...mc, move }, origin, radius: sweepRadius, snap, budget,
      match: quotas ? (item) => (deficits[item] ?? 0) > 0 : spec.matchesItem,
      failedDropIds: failedDrops, attemptCounts: dropAttempts, checkSatisfied: (s) => remaining(s) === 0 });
    record(sw);
    if (sw.snap) snap = sw.snap;
    if (!sw.fatal) await refresh();
    if (remaining() < before) progress();
    return sw.fatal;
  };
  const find = async (deficits, open) => {
    const query = !quotas || explicitBlocks ? spec.blockNames :
      [...new Set(names.filter((item) => deficits[item] > 0).flatMap((item) => targetBlocks[item]))];
    const aquatic = h.isAquaticTarget(query);
    const exposedVal = !open ? undefined : (aquatic ? 'open_face' : 'open_air');
    const runFind = async (rad, originOverride) => {
      const acc = [];
      for (let i = 0; i < query.length; i += 16) {
        const entries = await mc.find({ kind: 'blocks', ...(flora && query.length === 1 ? { name: query[0] } : { names: query.slice(i, i + 16) }),
          radius: rad, limit: 64, cluster: false, ...(exposedVal && { exposedOnly: exposedVal }), ...(originOverride && { origin: originOverride }),
          ...(params.yMin != null && { yMin: params.yMin }), ...(params.yMax != null && { yMax: params.yMax }),
        });
        acc.push(...(Array.isArray(entries) ? entries : entries?.matches ?? []));
      }
      return acc;
    };
    const found = await runFind(radius, params.anchor);
    if (!flora && params.anchor && finitePos(snap?.pos) && h.dist3(snap.pos, params.anchor) > 6) {
      found.push(...(await runFind(Math.min(6, radius), snap.pos)));
    }
    const unique = new Map();
    for (const entry of found) {
      const point = entry.pos ?? entry.samplePos;
      if (!finitePos(point) || !entry.block || !useful(entry.block, deficits)) continue;
      const pos = h.floorPos(point), key = h.keyOf(pos);
      if (!failed.has(key) && !handled.has(key)) {
        unique.set(key, { pos, key, block: entry.block, tier: tierFor(entry.block), exposure: entry.exposure ?? null, waterAdjacent: entry.waterAdjacent, waterAbove: entry.waterAbove });
      }
    }
    const entries = [...unique.values()];
    if (flora) return entries;
    const visible = new Set((ctx.tactical?.targets ?? []).filter((entry) => entry.state === 'visible').map((entry) => h.keyOf(entry.pos)));
    return entries.map((entry) => {
      const dist = h.dist3(snap.pos, entry.pos);
      const near = entries.filter((other) => other.block === entry.block && h.dist3(other.pos, entry.pos) <= 2).length;
      const yieldNear = quotas ? names.reduce((n, item) => n + (yields(entry.block, item) ? Math.min(deficits[item], near) : 0), 0) : near;
      const cost = dist + Math.abs((workY ?? snap.pos.y) - entry.pos.y) * 0.4;
      const ranked = h.scoreDryFirst(entry, { aquatic, dist, yieldNear, cost, visible: visible.has(entry.key) });
      return { ...entry, dryTier: ranked.tier, score: ranked.score };
    }).sort((a, b) => (a.dryTier - b.dryTier) || (b.score - a.score));
  };
  const wilderness = async (goal) => {
    if (params.route === 'safe') return null;
    let maxBreakLeg = Math.max(0, Math.min(32, maxBreak - broken));
    const maxPlaceLeg = Math.max(0, Math.min(32, maxPlace - placed));
    if (maxBreakLeg && toolTier()) {
      const reason = await toolFor(1, true);
      if (reason) return { reason, toolTier: 1 };
      maxBreakLeg = Math.max(0, Math.min(maxBreakLeg, tool.left - reserve + 1));
    }
    if (!maxBreakLeg && !maxPlaceLeg) return null;
    return move({ ...goal, route: 'wilderness', maxBreak: maxBreakLeg, maxPlace: maxPlaceLeg, allowBridge: maxPlaceLeg > 0,
      allowPillar: maxPlaceLeg > 0, allowParkour: false, allowLongParkour: false, timeoutMs: 15_000 });
  };
  const approach = async (goal, closer) => {
    const first = await safeMove(goal);
    if (effects === 'unknown' || h.classifyReceipt(first).isReflexPause || first?.reached || closer() || first?.edits?.broken) return first;
    return await wilderness(goal) ?? first;
  };
  const coverage = (mv, targets) => {
    // A reached coordinate alone does not prove a reachable dig face.
    const ids = h.workCoverage(mv, []);
    return new Set(mv?.reached ? targets.map(h.keyOf).filter((id) => ids.has(id)) : []);
  };
  const standingOn = (pos) => Math.floor(snap.pos.y - 0.01) === pos.y &&
    Math.abs(snap.pos.x - (pos.x + 0.5)) < 0.8 && Math.abs(snap.pos.z - (pos.z + 0.5)) < 0.8;
  const dig = async ({ pos, block, tier }, /** @type {{ open?: boolean; autoApproach?: boolean }} */ { autoApproach = false } = {}) => {
    if (!flora && Object.hasOwn(livingCrops(), block)) {
      const row = (await h.readBlocks([pos]).catch(() => new Map())).get(h.keyOf(pos));
      if (row?.state === 'known' && row.block === block && !(Number(row.properties?.age) >= livingCrops()[block])) {
        return { reason: 'crop_not_ripe' };
      }
    }
    const reason = await toolFor(tier);
    if (reason) return { reason, toolTier: tier };
    const result = await mc.dig({ pos, expectedBlock: block, requireDrops: params.requireDrops ?? tier > 0,
      collect: false, autoApproach });
    if (record(result).isUnknown) return result;
    if (finitePos(result?.playerPos)) snap = { ...snap, pos: result.playerPos };
    if (result?.broken) {
      broken++;
      if (tool) tool.left--;
      progress();
      pendingDrops = true;
      handled.add(h.keyOf(pos));
      save();
    }
    return result;
  };

  const light = async (face, from) => {
    if (placed >= maxPlace || params.lightCaves === false || !h.countItem(snap, 'torch') || budget?.nearLimit?.(2, 4)) return;
    if (h.dist3(from, snap.pos) > 0.25) await refresh();
    const level = snap.env?.light;
    if (!Number.isFinite(level) || level > 7 || snap.inWater || snap.isInWater) return;
    const feet = h.floorPos(snap.pos), roof = offset(feet, 0, 2, 0);
    if (roof.y > 319 || feet.y <= -64 || litSites.some((p) => h.dist3(p, feet) < 7)) return;
    const sites = SIDES.map((d) => offset(feet, ...d)).filter((pos) =>
      !face.some((e) => e.key === h.keyOf(offset(pos, 0, -1, 0))));
    if (!sites.length) return;
    const blocks = await h.readBlocks([roof, ...sites.flatMap((pos) => [pos, offset(pos, 0, -1, 0)])]);
    const name = (pos) => {
      const row = blocks.get(h.keyOf(pos));
      return row?.state === 'known' ? row.block : null;
    };
    const solid = (b) => b && !h.isAir(b) && !SURFACE_FLORA_BLOCKS.has(b) && !/water|lava|fire|torch/.test(b);
    const sturdyFloor = (b) => solid(b) && !/(?:slab|stairs|ice|leaves|rail|chest|farmland|glass|carpet|fence|wall|pane|door|trapdoor|gate|bed|snow|pressure_plate|button|sign|banner|hopper|cauldron|composter|anvil|enchanting_table|brewing_stand|campfire|lantern|candle|dirt_path|soul_sand|honey_block)/.test(b);
    if (!solid(name(roof))) return;
    const pos = sites.find((p) => h.isAir(name(p)) && sturdyFloor(name(offset(p, 0, -1, 0))));
    if (!pos) return;
    const eq = await mc.equip({ item: 'torch', destination: 'hand' });
    if (record(eq).isUnknown || !h.confirmedOk(eq) || eq.equipped === false) return;
    snap = { ...snap, equipment: { ...snap.equipment, hand: 'torch' } };
    const used = await h.retryOnReflexPause(() => mc.use({ via: 'block', held: 'torch', aim: { pos: offset(pos, 0, -1, 0), normal: h.UP }, want: { block: 'torch' } }));
    const proof = record(used);
    if (h.confirmedOk(used) || (proof.isPartial && (await h.readBlocks([pos])).get(h.keyOf(pos))?.block === 'torch')) {
      litSites.push(pos);
      placed++;
      save();
    }
    return used;
  };

  let mobTargets;
  const minTier = mob || quotas ? 0 : Math.min(...spec.blockNames.map(tierFor));
  if (remaining() > 0 && minTier > toolTier()) {
    const reason = await toolFor(minTier);
    if (reason) return toolFailure(reason, minTier);
  }
  if (mob && remaining() > 0 && !collectDrops) return finish('mob_gather_requires_pickup');

  gather: while (remaining() > 0) {
    if (budget?.nearLimit?.(2, 4)) return finish('budget_slice');
    if (!mob && broken >= maxBreak) return finish('break_budget_exhausted');
    if (!(await hasRoom())) return roomFailure();
    const regenMinFood = Number.isFinite(ctx.runtimeCtx?.policy?.regenMinFood) ? ctx.runtimeCtx.policy.regenMinFood : 18;
    const eatMinFood = (snap.health ?? 20) < 16 ? regenMinFood : 12;
    if ((snap.food ?? 20) < eatMinFood && !ctx.tactical?.hazards?.feetHazard) {
      const eat = await h.eatIfNeeded(snap, { minFood: eatMinFood });
      if (record(eat).isUnknown) return finish(eat.reason);
      if (eat.ate) await refresh();
    }
    if (mob) {
      const range = Math.min(32, radius);
      if (!mobTargets) {
        const fatal = await sweep(snap.pos, 8);
        if (fatal || remaining() === 0) return finish(fatal);
        const entities = await mc.find({ kind: 'entities', ...(params.entityName && { name: params.entityName }), radius: range, limit: params.entityId != null ? 128 : 16 });
        const PROTECTED_NPCS = new Set(['villager', 'wandering_trader', 'iron_golem', 'allay']);
        mobTargets = entities.filter((e) => {
          if (e.category === 'player' || e.type === 'player') return false;
          if (params.entityId != null) return e.id === params.entityId;
          if (e.tamed === true || e.ownerUUID != null || e.hasCustomName === true) return false;
          if (PROTECTED_NPCS.has(e.name) && params.entityName !== e.name) return false;
          return true;
        });
      }
      const target = mobTargets[0];
      if (!target) {
        if (canRoam) {
          const rm = await runRoam(async () => {
            const ents = await mc.find({ kind: 'entities', ...(params.entityName && { name: params.entityName }), radius: range, limit: params.entityId != null ? 128 : 16 });
            const next = ents.filter((e) => e.category !== 'player' && e.type !== 'player' && !(e.tamed === true || e.ownerUUID != null || e.hasCustomName === true));
            return { found: next.length > 0, targets: next };
          }, range);
          if (rm.err) return finish(rm.err);
          if (rm.probeResult?.targets?.length) { mobTargets = rm.probeResult.targets; continue; }
        }
        return finish(killed ? 'insufficient_mob_drops' : 'no_eligible_mob_killed');
      }
      let attack = await mc.attack({ entityId: target.id, radius: range, maxHits: 12 });
      let proof = record(attack);
      if (proof.isUnknown) return finish('unconfirmed_effect');
      let lastTargetPos = target.pos;
      if (!attack.killed && !proof.isReflexPause && typeof mc.move === 'function') {
        for (let chase = 0; chase < 3 && !attack.killed; chase++) {
          const seen = await mc.find({ kind: 'entities', radius: range, limit: 64 }).catch(() => []);
          const live = Array.isArray(seen) ? seen.find((e) => e?.id === target.id && e.category !== 'player' && e.type !== 'player' && !e.tamed && !e.hasCustomName) : null;
          if (!live?.pos || live.inWater === true) break;
          const prevDist = h.dist3(snap.pos, live.pos);
          if (prevDist > range) break;
          if (prevDist > 2.8) {
            const mv = await mc.move({ entityId: target.id, range: 2.5, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 4000 });
            const mp = record(mv);
            if (mp.isUnknown) return finish('unconfirmed_effect');
            if (mp.isReflexPause) { attack = mv; proof = mp; break; }
            if (mv?.pos) snap = { ...snap, pos: mv.pos };
            if (!mv?.reached || h.dist3(snap.pos, live.pos) >= prevDist - 0.5) break;
          }
          lastTargetPos = live.pos;
          attack = await mc.attack({ entityId: target.id, radius: range, maxHits: 12 });
          proof = record(attack);
          if (proof.isUnknown) return finish('unconfirmed_effect');
          if (proof.isReflexPause) break;
        }
      }
      if (attack.killed) {
        killed++; pendingDrops = true; mobTargets.shift();
        const fatal = await sweep(lastTargetPos, 10);
        if (fatal) return finish(fatal);
      } else if (!proof.isReflexPause) {
        mobTargets.shift();
      }
      if (proof.isReflexPause) {
        if (await resume(attack)) continue;
        return finish('paused_by_reflex');
      }
      continue;
    }

    if (workY != null && Math.floor(snap.pos.y) !== workY) {
      const goal = { level: { y: workY, ...(heading ? { near: heading } : {}) } };
      const before = Math.abs(snap.pos.y - workY), closer = () => Math.abs(snap.pos.y - workY) < before - 0.4;
      const leg = await approach(goal, closer);
      if (effects === 'unknown') return finish('unconfirmed_effect');
      if (h.classifyReceipt(leg).isReflexPause) {
        if (await resume(leg)) continue;
        return finish('paused_by_reflex');
      }
      if (leg?.toolTier || leg?.reason === 'needs_tool') return toolFailure(leg.reason, leg.toolTier ?? 1);
      if (remaining() === 0) return finish();
      if (closer()) { progress(); continue; }
      workY = undefined; // A preferred height is not a restriction on finding targets.
    }

    const deficits = gap();
    let open = !flora, candidates = await find(deficits, open);
    if (!flora && canRoam && !candidates.some((entry) => entry.tier <= toolTier() && (entry.dryTier ?? 0) === 0)) {
      const rm = await runRoam(async (s) => { snap = s; const c = await find(deficits, open); return { found: c.some((e) => e.tier <= toolTier()), c }; });
      if (rm.err) return finish(rm.err);
      if (rm.probeResult?.c?.length) candidates = rm.probeResult.c;
    }
    if (!flora && !candidates.some((entry) => entry.tier <= toolTier())) {
      const buried = await find(deficits, false);
      if (buried.length) { candidates = buried; open = false; }
    }
    if (!candidates.length) break;
    let face = candidates.filter((entry) => entry.tier <= toolTier());
    if (!face.length) {
      const tier = candidates[0].tier, reason = await toolFor(tier);
      if (reason) return toolFailure(reason, tier);
      face = candidates.filter((entry) => entry.tier <= toolTier());
      if (!face.length) return needsTool(tier);
    }

    if (flora) {
      let misses = 0, uncounted = 0, pickupUnreported = false;
      const failedCliffBins = new Set();
      const binKey = ({ x, y, z }) => `${Math.floor(x / 4)},${Math.floor(y / 2)},${Math.floor(z / 4)}`;
      const offLevel = (pos) => Math.abs(pos.y - snap.pos.y) >= 3;
      const distance = (entry) => Math.hypot(snap.pos.x - entry.pos.x - 0.5, snap.pos.z - entry.pos.z - 0.5) +
        Math.abs(snap.pos.y - entry.pos.y) * 2.5;
      const needsMove = (center) => h.dist3(snap.pos, center) > 3.6 || ctx.tactical?.hazards?.feetHazard;
      const verifyPickup = async () => {
        await refresh();
        uncounted = 0;
        pickupUnreported = false;
        return remaining() === 0;
      };
      while (face.length && broken < maxBreak && !budget?.nearLimit?.(2, 4)) {
        face.sort((a, b) => distance(a) - distance(b) || b.pos.y - a.pos.y);
        const entry = face.shift(), { pos, key, tier } = entry;
        const bin = binKey(pos);
        if (offLevel(pos) && failedCliffBins.has(bin)) continue;
        const center = offset(pos, 0.5, 0.5, 0.5);
        // Batch nearby blades, but verify unreported pickups before moving to another patch.
        if (pickupUnreported && needsMove(center) && await verifyPickup()) return finish();
        const walk = needsMove(center);
        if (walk) {
          const mv = await safeMove({ near: pos, range: 2 });
          if (effects === 'unknown') return finish('unconfirmed_effect');
          if (h.classifyReceipt(mv).isReflexPause) {
            if (await resume(mv)) continue gather;
            return finish('paused_by_reflex');
          }
          if (!mv?.reached && h.dist3(snap.pos, center) > 4.2) {
            failed.add(key);
            if (offLevel(pos)) failedCliffBins.add(bin);
            lastReason = mv?.reason ?? 'no_path';
            if (++misses >= 4) break;
            continue;
          }
        }
        const result = await dig(entry, { autoApproach: true });
        if (effects === 'unknown') return finish('unconfirmed_effect');
        if (result?.toolTier || result?.reason === 'needs_tool') return toolFailure(result.reason, result.toolTier ?? tier);
        const digPause = h.classifyReceipt(result).isReflexPause;
        if (result?.broken) {
          uncounted++;
          pickupUnreported ||= result.obtained == null;
          misses = 0;
        } else if (!digPause && STALE_DIG_REASONS.has(result?.reason)) {
          handled.add(key);
        } else if (!digPause) {
          failed.add(key);
          lastReason = result?.reason ?? 'dig_blocked';
        }
        const verifyNow = uncounted >= 28 || result?.obtained > 0 || (pickupUnreported && remaining() === 1);
        if (verifyNow && await verifyPickup()) return finish();
        if (digPause) {
          if (uncounted > 0) await refresh();
          if (await resume(result)) continue gather;
          return finish('paused_by_reflex');
        }
      }
      if (uncounted > 0) await refresh();
      const fatal = await sweep();
      if (fatal) return finish(fatal);
      continue;
    }

    const focus = face[0];
    heading = focus.pos;
    const batch = face.filter((entry) => h.dist3(entry.pos, focus.pos) <= 6).slice(0, 32);
    const targets = batch.map((entry) => entry.pos), goal = { work: { op: 'dig', targets } };
    const from = snap.pos;
    const nearest = () => Math.min(...targets.map((pos) => h.dist3(snap.pos, pos)));
    const before = nearest(), closer = () => nearest() < before - 0.4;
    const mv = await approach(goal, closer);
    if (effects === 'unknown') return finish('unconfirmed_effect');
    if (h.classifyReceipt(mv).isReflexPause) {
      if (await resume(mv)) continue;
      return finish('paused_by_reflex');
    }
    if (mv?.toolTier || mv?.reason === 'needs_tool') return toolFailure(mv.reason, mv.toolTier ?? focus.tier);
    if (remaining() === 0) return finish();
    if (closer()) progress();
    const covered = coverage(mv, targets);
    const clusterFailReasons = new Set(['insufficient_air', 'no_path', 'no_stance', 'confirm_timeout', 'search_budget']);
    if (!covered.size || (!finitePos(mv?.pos) && !(await refreshPose()))) {
      if (!mv?.reached && (closer() || mv?.edits?.broken > 0)) continue;
      const toBlacklist = (mv?.reached || clusterFailReasons.has(mv?.reason)) ? targets : [focus.pos];
      if (markFailed(toBlacklist, mv?.reason)) break;
      continue;
    }

    const lit = await light(batch, from);
    if (effects === 'unknown') return finish('unconfirmed_effect');
    if (h.classifyReceipt(lit).isReflexPause) {
      if (await resume(lit)) continue;
      return finish('paused_by_reflex');
    }
    const PEEL_ROCK = new Set(['stone', 'deepslate', 'tuff', 'andesite', 'granite', 'diorite', 'cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'calcite']);
    let batchDug = 0;
    const batchDugByItem = Object.create(null);
    const effectiveGap = () => {
      const g = gap();
      if (!quotas) return g;
      const out = {};
      for (const [k, v] of Object.entries(g)) {
        const rem = Math.max(0, v - (batchDugByItem[k] ?? 0));
        if (rem > 0) out[k] = rem;
      }
      return out;
    };
    for (const entry of batch) {
      const { pos, block, key, tier } = entry;
      if (!covered.has(key) || !useful(block, effectiveGap())) continue;
      if (remaining() === 0) return finish();
      if (broken >= maxBreak || budget?.nearLimit?.(2, 4) || !(await hasRoom())) break;
      const stance = snap.pos;
      if (standingOn(pos)) {
        // Step off standing support by integer distance 2 (>= 1.25 Chebyshev); fail cleanly if blocked or unverified.
        const step = await safeMove({ awayFrom: { x: pos.x + 0.5, y: snap.pos.y, z: pos.z + 0.5 }, distance: 2 });
        if (effects === 'unknown') return finish('unconfirmed_effect');
        if (h.classifyReceipt(step).isReflexPause) {
          if (await resume(step)) continue gather;
          return finish('paused_by_reflex');
        }
        const poseValid = finitePos(step?.pos) || (await refreshPose());
        if (!poseValid || (standingOn(pos) && !step?.reached)) {
          if (markFailed([pos], step?.reason ?? 'no_stance')) break gather;
          break;
        }
        if (standingOn(pos)) {
          const tries = (standingStepFails.get(key) ?? 0) + 1;
          standingStepFails.set(key, tries);
          if (tries >= 2 && markFailed([pos], step?.reason ?? 'no_stance')) break gather;
          break;
        }
      }
      let result = await dig(entry, { open });
      const proof = h.classifyReceipt(result);
      if (proof.isNotSent && !proof.isUnknown && !proof.isReflexPause && ['no_approach_stance', 'out_of_reach'].includes(result.reason)) {
        const settled = await safeMove({ work: { op: 'dig', targets: [pos] } });
        if (effects === 'unknown') return finish('unconfirmed_effect');
        if (h.classifyReceipt(settled).isReflexPause) {
          if (await resume(settled)) continue gather;
          return finish('paused_by_reflex');
        }
        if (!standingOn(pos)) result = await dig(entry, { open, autoApproach: true });
      } else if (
        proof.isNotSent && !proof.isUnknown && !proof.isReflexPause &&
        result.reason === 'occluded' && params.route !== 'safe' && broken < maxBreak
      ) {
        // Wire mining-helpers findPeelChain to safely peel 1-2 rock blocks occluding an adjacent ore.
        const base = h.floorPos(snap.pos);
        const min = {
          x: Math.min(base.x, pos.x) - 1,
          y: Math.max(-64, Math.min(base.y, pos.y) - 1),
          z: Math.min(base.z, pos.z) - 1,
        };
        const max = {
          x: Math.max(base.x, pos.x) + 1,
          y: Math.min(319, Math.max(base.y, pos.y) + 2),
          z: Math.max(base.z, pos.z) + 1,
        };
        const box = await mc.observe({ what: 'box', min, max }).catch(() => null);
        const grid = box && typeof h.decodeBox === 'function' ? h.decodeBox(box) : null;
        const reachAir = grid && typeof h.findReachableAir === 'function' ? h.findReachableAir(grid, snap.pos) : null;
        const rawChain = grid && reachAir && typeof h.findPeelChain === 'function'
          ? h.findPeelChain(grid, snap.pos, reachAir, pos.x, pos.y, pos.z, { canPeel: (b) => PEEL_ROCK.has(b) })
          : null;
        let chain = Array.isArray(rawChain)
          ? rawChain.filter((c) => c && !(c.x === pos.x && c.y === pos.y && c.z === pos.z))
          : [];
        if (
          chain.length === 0 &&
          grid &&
          result.occluderPos &&
          !(result.occluderPos.x === pos.x && result.occluderPos.y === pos.y && result.occluderPos.z === pos.z) &&
          typeof h.isSafeToBreak === 'function' &&
          h.isSafeToBreak(grid, result.occluderPos.x, result.occluderPos.y, result.occluderPos.z)
        ) {
          chain = [result.occluderPos];
        }
        let peeled = false;
        if (chain.length > 0 && chain.length <= 2) {
          for (const occ of chain) {
            if (standingOn(occ)) break;
            const occBlk = grid.at(occ.x, occ.y, occ.z);
            if (!PEEL_ROCK.has(occBlk) || broken >= maxBreak) break;
            const pr = await dig({ pos: occ, block: occBlk, tier: tierFor(occBlk) }, { open: false });
            if (effects === 'unknown') return finish('unconfirmed_effect');
            if (h.classifyReceipt(pr).isReflexPause) {
              if (await resume(pr)) continue gather;
              return finish('paused_by_reflex');
            }
            if (pr?.broken) peeled = true;
            else break;
          }
          if (peeled) {
            progress();
            result = await dig(entry, { open });
          }
        }
      }
      if (effects === 'unknown') return finish('unconfirmed_effect');
      if (result?.toolTier || result?.reason === 'needs_tool') return toolFailure(result.reason, result.toolTier ?? tier);
      if (h.classifyReceipt(result).isReflexPause) {
        if (await resume(result)) continue gather;
        return finish('paused_by_reflex');
      }
      if (result?.broken) {
        if (!(result.obtained > 0)) batchDug++;
        if (result.inventory) snap = { ...snap, inventory: result.inventory };
        if (quotas && !(result.obtained > 0)) {
          for (const k of Object.keys(quotas)) {
            if (useful(block, { [k]: 1 })) batchDugByItem[k] = (batchDugByItem[k] ?? 0) + 1;
          }
        }
        const batchDone = quotas
          ? Object.keys(effectiveGap()).length === 0
          : batchDug >= remaining();
        if (batchDone || result.obtained > 0) {
          const beforeRem = remaining();
          await refresh();
          if (remaining() < beforeRem) progress();
          if (remaining() === 0) return finish();
          if (batchDone) break;
        }
      } else if (STALE_DIG_REASONS.has(result?.reason)) {
        handled.add(key);
      } else {
        const toBlacklist = clusterFailReasons.has(result?.reason) ? targets : [pos];
        if (markFailed(toBlacklist, result?.reason ?? 'dig_blocked')) break gather;
      }
      if (h.dist3(stance, snap.pos) > 0.25) break; // Re-plan coverage if stance drifted.
    }
    if (batchDug > 0) {
      const beforeRem = remaining();
      await refresh();
      if (remaining() < beforeRem) progress();
      if (remaining() === 0) return finish();
    }
    const fatal = await sweep();
    if (fatal) return finish(fatal);
  }
  if (collectDrops && remaining() > 0 && (lastReason === 'search_budget' || lastReason === 'no_stance')) {
    pendingDrops = true;
  }
  const fatal = await sweep(snap.pos);
  return finish(fatal ?? (remaining() > 0 ? lastReason ?? 'no_targets_found' : null));
}
