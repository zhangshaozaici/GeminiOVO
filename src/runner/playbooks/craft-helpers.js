const NON_SOLID_TABLE_FLOOR = new Set(['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava', 'fire']);
const REPLACEABLE_TABLE_CELLS = new Set(['air', 'cave_air', 'void_air', 'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow', 'vine']);
const MAX_BLIND_CHEST_PEEKS = 3;
const MAX_CHEST_SEARCH_RADIUS = 20;
const NEGATIVE_CACHE_TTL_MS = 30_000;
const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'crimson', 'warped', 'bamboo'];
const STONE_MATERIALS = ['cobblestone', 'cobbled_deepslate', 'blackstone'];
const GEAR_SHAPES = { pickaxe: [3, 2], axe: [3, 2], hoe: [2, 2], shovel: [1, 2], sword: [2, 1], helmet: [5, 0], chestplate: [8, 0], leggings: [7, 0], boots: [4, 0] };

function dependencyRecipes(item, bag) {
  const recipe = (ingredients, requiresTable = true, yieldCount = 1) => ({ ingredients, requiresTable, yield: yieldCount });
  const planks = WOODS.map((w) => `${w}_planks`).sort((a, b) => (bag[b] ?? 0) - (bag[a] ?? 0));
  if (item.endsWith('_planks')) {
    const wood = item.slice(0, -7);
    if (!WOODS.includes(wood)) return [];
    const forms = wood === 'bamboo' ? ['bamboo_block'] : ['crimson', 'warped'].includes(wood)
      ? [`${wood}_stem`, `${wood}_hyphae`] : [`${wood}_log`, `${wood}_wood`];
    return forms.flatMap((form) => [form, `stripped_${form}`]).map((form) => recipe({ [form]: 1 }, false, wood === 'bamboo' ? 2 : 4));
  }
  if (item === 'stick') return [...planks.map((p) => recipe({ [p]: 2 }, false, 4)), recipe({ bamboo: 2 }, false)];
  if (item === 'torch') return ['coal', 'charcoal'].map((f) => recipe({ stick: 1, [f]: 1 }, false, 4));
  if (item === 'furnace') return STONE_MATERIALS.map((p) => recipe({ [p]: 8 }));
  if (item === 'blast_furnace') return [recipe({ furnace: 1, iron_ingot: 5, smooth_stone: 3 })];
  if (item === 'smoker') {
    const smokerLogs = [...WOODS.filter((w) => w !== 'crimson' && w !== 'warped' && w !== 'bamboo').map((w) => `${w}_log`), 'crimson_stem', 'warped_stem'];
    return smokerLogs.map((log) => recipe({ furnace: 1, [log]: 4 }));
  }
  if (item === 'bucket') return [recipe({ iron_ingot: 3 })];
  if (item === 'shears') return [recipe({ iron_ingot: 2 }, false)];
  if (item === 'flint_and_steel') return [recipe({ flint: 1, iron_ingot: 1 }, false)];
  if (item === 'bread') return [recipe({ wheat: 3 })];
  if (item === 'crafting_table' || item === 'chest') return planks.map((p) => recipe({ [p]: item === 'chest' ? 8 : 4 }, item === 'chest'));
  if (item === 'shield') return planks.map((p) => recipe({ [p]: 6, iron_ingot: 1 }));
  if (item.endsWith('_bed')) return planks.map((p) => recipe({ [`${item.slice(0, -4)}_wool`]: 3, [p]: 3 }));
  const [, material, pattern] = /^(wooden|stone|iron|golden|diamond|leather)_(\w+)$/.exec(item) ?? [];
  const shape = Object.hasOwn(GEAR_SHAPES, pattern) ? GEAR_SHAPES[pattern] : null;
  if (!shape) return [];
  const [base, sticks] = shape;
  const materials = material === 'wooden' ? planks : material === 'stone' ? STONE_MATERIALS
    : [{ iron: 'iron_ingot', golden: 'gold_ingot', diamond: 'diamond', leather: 'leather' }[material]];
  return materials.map((p) => recipe({ [p]: base, ...(sticks && { stick: sticks }) }));
}

// Plan against a private bag first: a missing ingredient cannot spend the table or the player's logs.
export function makeCraftPlan(item, count, inventory, options = {}) {
  const limit = options.maxSteps ?? 16;
  const batch = options.maxBatch ?? 64;
  const eligible = options.isIngredientAllowed ?? (() => true);
  let reason = 'no_craftable_recipe', choices = 0;
  const spend = (state, name, qty) => ({ ...state, bag: { ...state.bag, [name]: state.bag[name] - qty } });
  function* reserve(state, needs, index, trail) {
    if (index === needs.length) { yield state; return; }
    const [name, qty] = needs[index];
    for (const candidate of ensure(state, name, qty, trail)) {
      yield* reserve(spend(candidate, name, qty), needs, index + 1, trail);
    }
  }
  function* ensure(state, name, qty, trail) {
    const deficit = qty - (state.bag[name] ?? 0);
    if (deficit <= 0) { yield state; return; }
    if (state.steps.length >= limit || choices >= 1024) { reason = 'dependency_budget_exhausted'; return; }
    if (trail.includes(name)) return;
    const recipes = [
      ...(name === item && options.recipe ? [options.recipe] : []),
      ...dependencyRecipes(name, state.bag),
      ...(options.smelting?.(name, deficit, state.bag) ?? []),
    ];
    if (recipes.length > 1) {
      const rank = (r) => {
        const n = r.smelt ? 1 : Math.ceil(deficit / Math.max(1, r.yield ?? 1));
        let m = r.smelt ? 1e4 : 0;
        for (const [k, u] of Object.entries(r.ingredients ?? {})) m += Math.max(0, u * n - (state.bag[k] ?? 0));
        return m;
      };
      recipes.sort((a, b) => rank(a) - rank(b));
    }
    for (const r of recipes) {
      if (++choices > 1024) { reason = 'dependency_budget_exhausted'; return; }
      const ingredients = Object.entries(r.ingredients ?? {});
      if (ingredients.some(([ing]) => !eligible(ing))) continue;
      const next = [...trail, name], output = Math.max(1, r.yield ?? 1), reps = Math.ceil(deficit / output);
      const table = r.requiresTable && !state.table;
      const furnace = r.smelt && !state.furnace && !options.hasFurnace?.(r.smelt.input);
      if (table && !(options.allowTable && options.placeTable)) { reason = 'needs_crafting_table'; continue; }
      if (furnace && !options.placeFurnace) { reason = 'no_furnace_found'; continue; }
      const station = table ? 'crafting_table' : furnace ? 'furnace' : null;
      const choicesForStation = station ? reserve(state, [[station, 1]], 0, next) : [state];
      for (const withStation of choicesForStation) {
        const ready = station ? {
          ...withStation, [table ? 'table' : 'furnace']: true, steps: [...withStation.steps, { place: station }],
        } : withStation;
        const needs = r.smelt ? ingredients : ingredients.map(([ing, units]) => [ing, units * reps]);
        for (const materialized of reserve(ready, needs, 0, next)) {
          const steps = [...materialized.steps];
          if (r.smelt) steps.push({ item: name, smelt: r.smelt, count: reps });
          else for (let remaining = reps; remaining > 0; remaining -= batch) {
            steps.push({ item: name, count: Math.min(batch, remaining), yield: output, useTable: r.requiresTable === true, ...(r.ingredients && { recipe: { yield: output, cost: r.ingredients } }) });
          }
          if (steps.length > limit) { reason = 'dependency_budget_exhausted'; continue; }
          yield { ...materialized, steps, bag: { ...materialized.bag, [name]: (materialized.bag[name] ?? 0) + output * reps } };
        }
      }
    }
    if (recipes.length === 0 && reason === 'no_craftable_recipe') reason = `missing_${name}`;
  }
  const plan = ensure({ bag: { ...inventory }, steps: [], table: Boolean(options.table), furnace: false }, item, (inventory?.[item] ?? 0) + count, []).next().value;
  return plan ? { steps: plan.steps } : { reason };
}

export function createCraftHelpers(mc, _state, core, container = null) {
  const { stripNs, getCatalog, countItem, tierToPickaxe, isLogItemName, sweepDrops, dist3, floorPos, cellKey, keyOf, atY, CARDINAL, confirmedOk, classifyReceipt, mutationFailure, playerWindowSlot } = core;

  const runCraftWin = async (activeMc, snap, item, count, useTable, counter, failFallback) => {
    if (counter && counter.left <= 0) return { ok: false, reason: 'craft_budget_exhausted', snap };
    let r = await activeMc.window({ action: 'craft', item, count, useTable });
    let proof = classifyReceipt(r);
    if (proof.isNotSent && (r?.reason === 'no_recipe' || r?.reason === 'missing_recipe' || r?.reason === 'recipe_unavailable')) {
      r = await activeMc.window({ action: 'place_recipe', item, count, useTable });
      proof = classifyReceipt(r);
    }
    if (counter && !proof.isNotSent) counter.left--;
    if (proof.isUnknown) return { ok: false, fatal: true, ...mutationFailure(r), snap };
    if (proof.isNotSent || (r?.status !== 'ok' && r?.status !== 'partial')) return { ok: false, reason: r?.reason ?? failFallback, snap };
    const after = await activeMc.observe({ what: 'state' });
    const crafted = Math.max(0, countItem(after, item) - countItem(snap, item));
    return { ok: crafted > 0, crafted, snap: after, ...(crafted === 0 && { reason: r.reason ?? failFallback }) };
  };

  const placeStation = async (item, snap, opts = {}) => {
    const activeMc = opts.mc ?? mc;
    const b = floorPos(snap.pos), below = (c) => atY(c, c.y - 1);
    const overlaps = (c) => Boolean(snap.pos && c.y === b.y && Math.abs(snap.pos.x - (c.x + 0.5)) < 0.78 && Math.abs(snap.pos.z - (c.z + 0.5)) < 0.78);
    const probeSpots = async (cells) => {
      const obs = await activeMc.observe({ what: 'blocks', positions: [...cells, ...cells.map(below)] });
      const bMap = new Map((obs?.blocks ?? []).map((blk) => [keyOf(blk.pos), blk]));
      const isAir = (c) => bMap.get(keyOf(c))?.block === 'air';
      return cells
        .filter((c) => {
          const cell = bMap.get(keyOf(c)), fl = bMap.get(keyOf(below(c)));
          return cell?.state === 'known' && REPLACEABLE_TABLE_CELLS.has(cell.block)
            && (fl ? (fl.state === 'known' && !NON_SOLID_TABLE_FLOOR.has(fl.block) && fl.block !== 'hopper') : opts.tolerateMissingFloor === true);
        })
        .sort((a, d) => Number(isAir(d)) - Number(isAir(a)) || Number(overlaps(a)) - Number(overlaps(d)));
    };
    const tier0 = CARDINAL.map(([x, z]) => ({ x: b.x + x, y: b.y, z: b.z + z }));
    let spotCandidates = await probeSpots(tier0);
    if (spotCandidates.length === 0) {
      const diag = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
      const tier3d = [
        ...CARDINAL.map(([x, z]) => ({ x: b.x + x, y: b.y + 1, z: b.z + z })),
        ...diag.map(([x, z]) => ({ x: b.x + x, y: b.y, z: b.z + z })),
        ...CARDINAL.flatMap(([x, z]) => [2, 3].map((d) => ({ x: b.x + x * d, y: b.y, z: b.z + z * d }))),
      ];
      spotCandidates = await probeSpots(tier3d);
    }
    if (spotCandidates.length === 0) return { ok: false, reason: item === 'crafting_table' ? 'no_table_spot' : 'no_station_spot', snap };
    const eq = await activeMc.equip({ item, destination: 'hand' });
    if (!confirmedOk(eq) || eq.equipped === false) return { ok: false, fatal: classifyReceipt(eq).isUnknown, ...mutationFailure(eq, 'equip_failed'), snap };
    let lastReason = null;
    for (const spot of spotCandidates) {
      const placed = await activeMc.use({ via: 'block', held: item, aim: { pos: below(spot), normal: core.UP }, want: { block: item }, autoApproach: true });
      if (classifyReceipt(placed).isUnknown) return { ok: false, ...mutationFailure(placed), fatal: true, snap };
      if (confirmedOk(placed)) return { ok: true, pos: spot, placed: true, snap: await activeMc.observe({ what: 'state' }) };
      lastReason = placed?.reason ?? 'table_place_failed';
      if (!classifyReceipt(placed).isNotSent) break;
    }
    return { ok: false, reason: lastReason ?? 'station_place_failed', snap };
  };

  const ensureCraftingTable = async (snapArg, opts = {}) => {
    const activeMc = opts.mc ?? mc;
    let snap = snapArg ?? await activeMc.observe({ what: 'state' });
    const existing = await activeMc.find({ kind: 'blocks', name: 'crafting_table', radius: opts.radius ?? 4, limit: 1 });
    if (existing.length > 0) return { ok: true, pos: existing[0].pos, snap };
    if (opts.allowPlaceTable === false) return { ok: false, reason: 'needs_crafting_table', snap };
    if (countItem(snap, 'crafting_table') < 1 && opts.allowCraftTable) {
      const plank = Object.keys(snap?.inventory ?? {}).find((p) => p.endsWith('_planks') && countItem(snap, p) >= 4 && (!opts.isIngredientAllowed || opts.isIngredientAllowed(p)));
      if (plank) {
        const cr = await runCraftWin(activeMc, snap, 'crafting_table', 1, false, opts.craftCounter, 'craft_table_failed');
        if (!cr.ok) return cr;
        snap = cr.snap;
      }
    }
    if (countItem(snap, 'crafting_table') < 1) return { ok: false, reason: 'missing_crafting_table', snap };
    return placeStation('crafting_table', snap, opts);
  };

  const makeIngredientFilter = (allowed, diamondOk = false, woodConv = false) => {
    if (typeof allowed === 'function') return allowed;
    const set = allowed instanceof Set ? allowed : (Array.isArray(allowed) ? new Set(allowed) : null);
    return (ing) => {
      if (ing === 'diamond' && !diamondOk) return false;
      if (!set || set.has(ing)) return true;
      if (!woodConv) return false;
      if (ing === 'stick') return [...set].some((m) => m.endsWith('_planks') || isLogItemName(m));
      if (ing.endsWith('_planks')) {
        const pre = ing.slice(0, -7);
        return set.has(`${pre}_log`) || set.has(`${pre}_stem`) || (pre === 'bamboo' && set.has('bamboo_block'));
      }
      return false;
    };
  };

  const prepareCraftInputs = async (itemName, count = 1, opts = {}) => {
    const activeMc = opts.mc ?? mc;
    let snap = opts.snap ?? await activeMc.observe({ what: 'state' });
    const counter = opts.craftCounter ?? null;
    const diamondOk = opts.allowDiamondCraft === true;
    const baseTarget = stripNs(itemName);
    if (baseTarget.startsWith('diamond_') && !diamondOk) return { ok: false, reason: 'diamond_craft_requires_approval', snap };
    const ingAllowed = makeIngredientFilter(opts.isIngredientAllowed ?? opts.craftBudget, diamondOk, opts.allowWoodConversion === true);
    const useTableFlag = opts.useTable !== false;
    const findRecipe = async () => (await Promise.resolve(activeMc.find({ kind: 'recipes', name: itemName, useTable: useTableFlag, limit: 4 })).catch(() => null))?.recipes?.[0] ?? null;

    let recipe = opts.initialRecipe !== undefined ? opts.initialRecipe : await findRecipe();
    if (recipe && Object.hasOwn(recipe.ingredients ?? {}, 'diamond') && !diamondOk) return { ok: false, reason: 'diamond_craft_requires_approval', snap };
    const short = !recipe || Object.entries(recipe.ingredients ?? {}).some(([ing, qty]) => countItem(snap, ing) < qty * count);
    if (short && opts.prepWood) {
      const useStation = useTableFlag && opts.ensureTable !== false;
      const table = useStation && (await activeMc.find({ kind: 'blocks', name: 'crafting_table', radius: 4, limit: 1 })).length > 0;
      const placeTable = useStation && opts.allowPlaceTable !== false && (opts.allowCraftTable !== false || countItem(snap, 'crafting_table') > 0);
      const yieldCount = recipe?.yield ?? dependencyRecipes(baseTarget, snap.inventory ?? {})[0]?.yield ?? 1;
      const buildPlan = () => makeCraftPlan(baseTarget, count * yieldCount, snap.inventory, {
        recipe, table, allowTable: useTableFlag, placeTable,
        maxSteps: (counter?.left ?? 16) + (placeTable ? 1 : 0),
        isIngredientAllowed: ingAllowed,
      });
      let plan = buildPlan();
      if (!plan.steps && container && opts.allowChestSearch !== false && !opts._fetchingRawMaterials) {
        const rawMatch = (n) => typeof n === 'string' && (isLogItemName(n) || n.endsWith('_planks') || ['stick', 'cobblestone', 'cobbled_deepslate', 'coal', 'charcoal', 'iron_ingot'].includes(n));
        const rawAcq = await acquireItemOrGear(activeMc, snap, { match: rawMatch, count: 8, minCount: 1 }, { ...opts, allowCraft: false, allowDrops: false, maxChestPeeks: 0, _fetchingRawMaterials: true });
        if (rawAcq.fatal) return { ok: false, fatal: true, reason: rawAcq.reason, effects: rawAcq.effects, snap: rawAcq.snap ?? snap };
        if (rawAcq.ok && rawAcq.snap) { snap = rawAcq.snap; plan = buildPlan(); }
      }
      if (!plan.steps) return { ok: false, reason: plan.reason, snap };
      for (const step of plan.steps) {
        if (step.item === baseTarget) break;
        const applied = step.place
          ? await placeStation(step.place, snap, { ...opts, mc: activeMc })
          : await runCraftWin(activeMc, snap, step.item, step.count, step.useTable, counter, 'dependency_craft_failed');
        if (!applied.ok) return applied;
        snap = applied.snap;
      }
      recipe = await findRecipe();
    }
    if ((opts.ensureTable ?? opts.useTable) && useTableFlag && (recipe?.requiresTable || !recipe)) {
      const tbl = await ensureCraftingTable(snap, {
        mc: activeMc,
        allowPlaceTable: opts.allowPlaceTable !== false,
        allowCraftTable: opts.allowCraftTable !== false,
        isIngredientAllowed: ingAllowed,
        craftCounter: counter,
        tolerateMissingFloor: opts.tolerateMissingFloor ?? true,
      });
      if (tbl.snap) snap = tbl.snap;
      if (tbl.fatal || (!tbl.ok && (!recipe || recipe.requiresTable))) return { ok: false, fatal: tbl.fatal, reason: tbl.reason, effects: tbl.effects, snap };
      if (!recipe && tbl.ok) recipe = await findRecipe();
    }
    return { ok: true, recipe, snap, ingAllowed, diamondOk };
  };

  const craftRecipe = async (itemName, count = 1, opts = {}) => {
    const activeMc = opts.mc ?? mc;
    let snap = opts.snap ?? await activeMc.observe({ what: 'state' });
    const counter = opts.craftCounter ?? null, budgetEmpty = opts.maxCrafts === 0 ? 'craft_disabled' : 'craft_budget_exhausted';
    if (opts.maxCrafts === 0 || (counter && counter.left <= 0)) return { ok: false, reason: budgetEmpty, snap };
    const prep = await prepareCraftInputs(itemName, count, { ...opts, snap });
    if (!prep.ok) return prep;
    snap = prep.snap;
    const { recipe, ingAllowed, diamondOk } = prep;
    if (!recipe) return { ok: false, reason: 'no_craftable_recipe', snap };
    for (const [ing, qty] of Object.entries(recipe.ingredients ?? {})) {
      if (ing === 'diamond' && !diamondOk) return { ok: false, reason: 'diamond_craft_requires_approval', snap };
      if (ing === 'iron_ingot' && opts.allowIronCraft === false) return { ok: false, reason: 'iron_craft_disabled', snap };
      if (!ingAllowed(ing)) return { ok: false, reason: `material_outside_budget_${ing}`, snap };
      if (countItem(snap, ing) < qty * count) return { ok: false, reason: `missing_${ing}`, snap };
    }
    if (counter && counter.left <= 0) return { ok: false, reason: budgetEmpty, snap };
    return runCraftWin(activeMc, snap, itemName, count, opts.useTable !== false, counter, 'craft_failed');
  };

  const acquireItemOrGear = async (mcArg, snapArg, req = {}, opts = {}) => {
    const activeMc = mcArg ?? mc, cat = getCatalog();
    if (!activeMc) return { ok: false, reason: 'no_mc', snap: snapArg ?? null };
    let snap = snapArg ?? await activeMc.observe({ what: 'state' });
    const needCount = Math.max(1, req.count ?? 1), minSatisfied = Math.max(1, Math.min(needCount, req.minCount ?? needCount));
    const kind = req.kind ?? (req.item && req.exact !== true && cat.pickaxeTier(req.item) > 0 ? 'tool' : (req.item === 'shield' ? 'shield' : 'item'));
    const diamondAuthorized = opts.allowDiamondCraft === true, allowIronCraft = opts.allowIronCraft !== false;
    const armorPiece = { head: 'helmet', torso: 'chestplate', legs: 'leggings', feet: 'boots' };
    const tiers = (arr) => arr.filter(([ok]) => ok).map(([, n]) => n);

    let matches, rankOf, craftCandidates = [];
    if (kind === 'tool') {
      const minTier = Math.max(1, req.minTier ?? 0, req.item ? cat.pickaxeTier(req.item) : 0);
      matches = (n) => cat.pickaxeTier(n) >= minTier; rankOf = (n) => cat.pickaxeTier(n);
      craftCandidates = req.item && cat.pickaxeTier(req.item) >= minTier ? [req.item] : tiers([[minTier <= 4 && diamondAuthorized, 'diamond_pickaxe'], [minTier <= 3 && allowIronCraft, 'iron_pickaxe'], [minTier <= 2, 'stone_pickaxe'], [minTier <= 1, 'wooden_pickaxe']]);
      if (!craftCandidates.length) craftCandidates = [tierToPickaxe(minTier)];
    } else if (kind === 'armor') {
      const slot = req.slot, minRank = Math.max(1, req.minRank ?? 1), piece = armorPiece[slot];
      matches = (n) => cat.armorSlotFor(n) === slot && cat.armorRank(n) >= minRank;
      rankOf = (n) => (cat.armorSlotFor(n) === slot ? cat.armorRank(n) : 0);
      if (piece) craftCandidates = tiers([[diamondAuthorized, `diamond_${piece}`], [allowIronCraft, `iron_${piece}`], [true, `leather_${piece}`]]).filter((n) => cat.armorRank(n) >= minRank);
    } else if (kind === 'weapon') {
      const minRank = Math.max(0.1, req.minRank ?? 0.1);
      matches = (n) => cat.weaponRank(n) >= minRank; rankOf = (n) => cat.weaponRank(n);
      craftCandidates = tiers([[diamondAuthorized, 'diamond_sword'], [allowIronCraft, 'iron_sword'], [true, 'stone_sword'], [true, 'wooden_sword']]).filter((n) => cat.weaponRank(n) >= minRank);
    } else if (kind === 'shield') {
      matches = (n) => n === 'shield'; rankOf = (n) => (n === 'shield' ? 1 : 0); craftCandidates = ['shield'];
    } else if (kind === 'food') {
      const foods = cat.SAFE_FOODS_RANKED;
      matches = (n) => foods.includes(stripNs(n));
      rankOf = (n) => { const idx = foods.indexOf(stripNs(n)); return idx < 0 ? 0 : foods.length - idx; };
      craftCandidates = ['bread'];
    } else {
      matches = typeof req.match === 'function' ? req.match : (n) => n === req.item;
      rankOf = typeof req.rank === 'function' ? req.rank : (n) => (matches(n) ? 1 : 0);
      craftCandidates = req.item ? [req.item] : [];
    }

    const reserve = opts.minDurability ?? 0;
    const goodWear = (s) => !reserve || core.durabilityLeft(s) >= reserve;
    let liveGear = null;
    let liveArmor = null;
    const refreshGear = async () => {
      const carriesGear = Object.keys(snap.inventory ?? {}).some((name) => matches(name) && Number.isFinite(core.durabilityLeft({ name }))) ||
        Object.values(snap.equipment ?? {}).some((name) => matches(name) && Number.isFinite(core.durabilityLeft({ name })));
      if (!reserve || !carriesGear) return;
      const view = await activeMc.observe({ what: 'window' });
      if (Array.isArray(view?.playerSlots)) {
        liveGear = [...view.playerSlots, ...(view.armorSlots ?? [])];
        liveArmor = view.armorSlots ?? [];
      }
    };
    const armorSlotIdx = { head: 5, torso: 6, legs: 7, feet: 8 };
    const isEquippedWorn = (name, eqSlot) => {
      if (!liveGear) return false;
      if (Object.hasOwn(armorSlotIdx, eqSlot)) {
        const wornSlot = (liveArmor ?? []).find((s) => s.slot === armorSlotIdx[eqSlot] && s.name === name);
        return Boolean(wornSlot && !goodWear(wornSlot));
      }
      if (eqSlot === 'offhand') {
        const off = liveGear.find((s) => s.slot === 45 && s.name === name);
        return Boolean(off && !goodWear(off));
      }
      return liveGear.some((s) => s.slot >= 9 && s.slot <= 44 && s.name === name && !goodWear(s));
    };
    const inspectCarried = (s) => {
      const eq = s?.equipment ?? {}, inv = s?.inventory ?? {};
      let bestItem = null, bestRank = -1, bestSource = null, bestSlot, totalMatching = 0;
      const eqSlots = kind === 'armor' ? [req.slot] : kind === 'shield' ? ['offhand', 'hand'] : ['hand'];
      for (const es of eqSlots) {
        const eqName = eq[es];
        if (!eqName || !matches(eqName) || isEquippedWorn(eqName, es)) continue;
        const r = rankOf(eqName);
        if (r > bestRank) { bestRank = r; bestItem = eqName; bestSource = 'equipment'; bestSlot = undefined; }
      }
      for (const [name, c] of Object.entries(inv)) {
        if (c > 0 && matches(name)) {
          const bagMatches = liveGear ? liveGear.filter((s) => s.slot >= 9 && s.slot <= 44 && s.name === name) : null;
          const spare = bagMatches?.find((s) => goodWear(s)) ?? null;
          if (bagMatches && bagMatches.length > 0 && !spare) continue;
          totalMatching += c;
          const r = rankOf(name);
          if (r > bestRank) { bestRank = r; bestItem = name; bestSource = 'inventory'; bestSlot = spare?.slot; }
        }
      }
      return { satisfied: minSatisfied === 1 ? bestItem !== null : totalMatching >= minSatisfied, item: bestItem, source: bestSource, rank: bestRank, totalMatching, ...(bestSlot !== undefined && { slot: bestSlot }) };
    };

    await refreshGear();
    const carried = inspectCarried(snap);
    if (carried.satisfied) return { ok: true, source: carried.source, item: carried.item, slot: carried.slot, alreadyEquipped: carried.source === 'equipment', snap };

    if (opts.allowDrops !== false) {
      const sw = await sweepDrops({
        mc: activeMc,
        snap,
        radius: opts.dropRadius ?? 12,
        limit: 16,
        match: matches,
        rankOf,
        maxMoves: 3,
        maxAttemptsPerDrop: 1,
        checkSatisfied: (s) => inspectCarried(s).satisfied,
      });
      if (sw.fatal) return { ok: false, fatal: true, reason: sw.fatal, effects: sw.effects, snap: sw.snap ?? snap };
      snap = sw.snap ?? snap;
      if (sw.swept > 0) await refreshGear();
      const afterDrop = inspectCarried(snap);
      if (afterDrop.satisfied) return { ok: true, source: 'drop', item: afterDrop.item, slot: afterDrop.slot, snap };
    }

    if (container && opts.allowChestSearch !== false && typeof activeMc.use === 'function' && typeof activeMc.window === 'function') {
      const { discoverStorageContainers, withContainerWindow, resolveExactPartnerPos, findWindowDestSlot, extractWindowMovedCount, applyWindowDeltas, windowCapacityFor, canonicalChestKey, STORAGE_WINDOW_FAMILIES } = container;
      const chestRadius = Math.min(MAX_CHEST_SEARCH_RADIUS, Math.max(1, opts.chestSearchRadius ?? 16));
      const maxChestPeeks = Math.min(MAX_BLIND_CHEST_PEEKS, Math.max(0, opts.maxChestPeeks ?? MAX_BLIND_CHEST_PEEKS));
      const negativeCacheTtlMs = Number.isFinite(opts.negativeCacheTtlMs) ? Math.max(0, opts.negativeCacheTtlMs) : NEGATIVE_CACHE_TTL_MS;
      const peeksUsed = opts.peeksUsed ?? { count: 0 };
      const checkedChests = opts.checkedChests instanceof Map
        ? opts.checkedChests
        : (opts.checkedChests instanceof Set ? new Map([...opts.checkedChests].map((k) => [k, []])) : new Map());
      const skipPartnerKeys = new Set(), visitedCanonicalKeys = new Set();
      const isFreshNeg = (mem) => {
        if (!mem || mem.stale) return false;
        const ts = mem.observedAt ?? mem.updatedAt;
        return Number.isFinite(ts) && (Date.now() - ts) <= negativeCacheTtlMs;
      };
      const { entries: discovered, rememberedByKey } = await discoverStorageContainers(activeMc, {
        snap, radius: chestRadius, limit: 12, includeNearby: peeksUsed.count < maxChestPeeks,
      });

      const knownWithItem = [], knownPosKeys = new Set(), blindCandidates = [];
      const addKnown = (pos, key, matched, distance, block, partnerPos, canonicalKey, isPrimary = 0) => {
        knownPosKeys.add(key);
        knownWithItem.push({ pos, key, isBlindPeek: false, bestRank: Math.max(...matched.map((it) => rankOf(it.name))), distance, block, partnerPos, canonicalKey, isPrimary });
      };
      for (const e of discovered) {
        const slots = checkedChests.has(e.key) ? checkedChests.get(e.key) : (e.mem?.items ?? []);
        const matched = (slots ?? []).filter((it) => it && matches(it.name) && (it.count ?? 1) > 0);
        if (matched.length > 0) addKnown(e.pos, e.key, matched, e.distance, e.block, e.partnerPos, e.canonicalKey, e.isPrimaryRemembered ? 1 : 0);
        else if (peeksUsed.count < maxChestPeeks && !checkedChests.has(e.key) && !isFreshNeg(e.mem)) {
          blindCandidates.push({ pos: e.pos, key: e.key, isBlindPeek: true, bestRank: 0, distance: e.distance, block: e.block, partnerPos: e.partnerPos, canonicalKey: e.canonicalKey, isPrimary: 0 });
        }
      }
      for (const [ck, cachedSlots] of checkedChests.entries()) {
        if (knownPosKeys.has(ck) || !Array.isArray(cachedSlots)) continue;
        const matched = cachedSlots.filter((it) => it && matches(it.name) && (it.count ?? 1) > 0);
        if (!matched.length) continue;
        const [cx, cy, cz] = ck.split(',').map(Number), pos = { x: cx, y: cy, z: cz };
        const mem = rememberedByKey.get(ck) ?? null, pp = mem?.partnerPos ? floorPos(mem.partnerPos) : null;
        addKnown(pos, ck, matched, snap?.pos ? dist3(snap.pos, pos) : 0, mem?.containerType ?? 'chest', pp, canonicalChestKey(pos, pp), 1);
      }
      knownWithItem.sort((a, b) => (b.bestRank - a.bestRank) || (a.distance - b.distance) || (b.isPrimary - a.isPrimary));

      const candidateChests = [...knownWithItem, ...blindCandidates];
      const closeFailure = (r) => ({ ok: false, fatal: r.closeUnconfirmed === true, closeBlocked: r.closeBlocked, closeUnconfirmed: r.closeUnconfirmed, reason: r.closeReason, effects: r.closeEffects, snap });

      for (const cand of candidateChests) {
        if (skipPartnerKeys.has(cand.key) || (cand.canonicalKey && visitedCanonicalKeys.has(cand.canonicalKey))) continue;
        if (cand.isBlindPeek && (peeksUsed.count >= maxChestPeeks || checkedChests.has(cand.key))) continue;
        let chestFatal = false, chestUnreconciled = false, cachedAfter = null, resolvedPartnerPos = null, withdrewAny = false;
        const winRes = await withContainerWindow(
          cand.pos,
          { mc: activeMc, snap, maxDist: 3.8, approachRange: 3, route: 'safe', acceptFamilies: STORAGE_WINDOW_FAMILIES, onOpened: () => { if (cand.isBlindPeek) peeksUsed.count++; } },
          async (win, { opened, fenceArgs }) => {
            cachedAfter = new Map((win.containerSlots ?? []).filter((s) => s && s.count > 0).map((s) => [s.slot, { ...s }]));
            const invStart = win.inventoryStart ?? (win.isPlayerInventory ? 9 : 27);
            resolvedPartnerPos = await resolveExactPartnerPos(activeMc, cand.pos, invStart, cand.block, cand.partnerPos, opened, win);
            visitedCanonicalKeys.add(canonicalChestKey(cand.pos, resolvedPartnerPos));
            if (resolvedPartnerPos) skipPartnerKeys.add(cellKey(resolvedPartnerPos.x, resolvedPartnerPos.y, resolvedPartnerPos.z));
            else if (cand.partnerPos) {
              const stalePk = cellKey(cand.partnerPos.x, cand.partnerPos.y, cand.partnerPos.z);
              for (const other of candidateChests) if (other.key === stalePk) { other.partnerPos = null; other.canonicalKey = other.key; }
            }
            const usedPlayer = new Map((win.playerSlots ?? []).filter((s) => s && s.slot >= 9 && s.slot <= 44).map((s) => [playerWindowSlot(s, invStart), { ...s }]));
            let chestPartial = false;
            const withdrawSlot = async (cSlot, qty) => {
              const limit = cSlot.stackSize ?? cSlot.maxStackSize ?? getCatalog().maxStackSizeFor(cSlot.name);
              const dst = findWindowDestSlot(usedPlayer, invStart, invStart + 36, cSlot, limit);
              if (dst < 0) return 0;
              const cur = usedPlayer.get(dst);
              const quick = qty >= cSlot.count && windowCapacityFor(usedPlayer, invStart, invStart + 36, cSlot) >= cSlot.count;
              const take = quick ? cSlot.count : Math.min(cSlot.count, qty, (cur?.stackSize ?? cur?.maxStackSize ?? limit) - (cur?.count ?? 0));
              if (take <= 0) return 0;
              const w = await activeMc.window(quick ? { action: 'quickMove', slot: cSlot.slot, ...fenceArgs } : { action: 'move', from: cSlot.slot, to: dst, count: take, ...fenceArgs });
              const proof = classifyReceipt(w);
              if (proof.isUnknown) { chestFatal = true; return -1; }
              if (proof.isNotSent || (w?.status !== 'ok' && w?.status !== 'partial')) return 0;
              const moved = extractWindowMovedCount(w, cSlot.slot, cSlot.count, dst, { invStart, direction: 'to_player', itemName: cSlot.name, sourceItem: cSlot });
              chestPartial = proof.isPartial || w.status === 'partial';
              if (moved === 0 && w.changedSlots?.length) {
                chestPartial = chestUnreconciled = true;
                return 0;
              }
              if (moved > 0) {
                withdrewAny = true;
                if (!applyWindowDeltas(usedPlayer, invStart, invStart + 36, w)) {
                  if (quick) {
                    const fresh = await activeMc.observe({ what: 'window' });
                    usedPlayer.clear();
                    for (const slot of fresh?.playerSlots ?? []) if (slot.slot >= 9 && slot.slot <= 44) usedPlayer.set(playerWindowSlot(slot, invStart), slot);
                  } else usedPlayer.set(dst, { ...cSlot, count: (cur?.count ?? 0) + moved });
                }
                const left = cSlot.count - moved;
                if (left <= 0) cachedAfter.delete(cSlot.slot);
                else cachedAfter.set(cSlot.slot, { ...cSlot, count: left });
              }
              return moved;
            };
            let stillNeed = needCount === 1 ? 1 : Math.max(0, needCount - inspectCarried(snap).totalMatching);
            for (const cSlot of (win.containerSlots ?? []).filter((s) => s && s.count > 0 && matches(s.name) && goodWear(s)).sort((a, b) => rankOf(b.name) - rankOf(a.name))) {
              if (stillNeed <= 0 || chestFatal || chestPartial) break;
              const moved = await withdrawSlot(cSlot, stillNeed);
              if (moved < 0) break;
              if (moved > 0) {
                stillNeed = Math.max(0, stillNeed - moved);
                for (const ex of (Array.isArray(opts.extraPulls) ? opts.extraPulls : [])) {
                  if (ex?.matches?.(cSlot.name)) { const r = ex.rankOf ? ex.rankOf(cSlot.name) : 1; if (Number.isFinite(r)) ex.minBestRank = Math.max(ex.minBestRank ?? 0, r); }
                }
              }
            }
            for (const ex of (!chestFatal && !chestPartial && Array.isArray(opts.extraPulls) ? opts.extraPulls : [])) {
              if (chestFatal || chestPartial || typeof ex?.matches !== 'function') continue;
              const em = [...cachedAfter.values()].filter((s) => s && s.count > 0 && ex.matches(s.name)).sort((a, b) => (ex.rankOf?.(b.name) ?? 0) - (ex.rankOf?.(a.name) ?? 0));
              if (!em.length) continue;
              const top = em[0], tr = ex.rankOf ? ex.rankOf(top.name) : 1;
              if (Number.isFinite(ex.minBestRank) && tr <= ex.minBestRank) continue;
              const moved = await withdrawSlot(top, Math.max(1, ex.count ?? 1));
              if (moved < 0) break;
              if (moved > 0 && Number.isFinite(tr)) ex.minBestRank = Math.max(ex.minBestRank ?? 0, tr);
            }
          }
        );
        if (winRes.fatal) return { ok: false, fatal: true, reason: winRes.reason, effects: winRes.effects, snap };
        const markVisited = (k, val) => { checkedChests.set(k, val); if (opts.checkedChests instanceof Set) opts.checkedChests.add(cand.key); };
        if (cachedAfter !== null) {
          const arr = [...cachedAfter.values()];
          markVisited(cand.key, arr);
          if (resolvedPartnerPos) checkedChests.set(cellKey(resolvedPartnerPos.x, resolvedPartnerPos.y, resolvedPartnerPos.z), arr);
        } else if (winRes.reason === 'window_mismatch' || winRes.reason === 'incompatible_window_type') markVisited(cand.key, []);
        if ((winRes.closeUnconfirmed || winRes.closeBlocked) && !winRes.ok) return closeFailure(winRes);
        if (!winRes.ok) continue;
        if (chestFatal) return { ok: false, fatal: true, reason: 'unconfirmed_effect', effects: 'unknown', snap };
        if (withdrewAny) { snap = await activeMc.observe({ what: 'state' }); await refreshGear(); }
        else if (winRes.snap) snap = winRes.snap;
        if (winRes.closeUnconfirmed || winRes.closeBlocked) return closeFailure(winRes);
        if (chestUnreconciled) return { ok: false, reason: 'window_move_unreconciled', effects: 'partial', snap };
        const afterChest = inspectCarried(snap);
        if (afterChest.satisfied) return { ok: true, source: 'chest', item: afterChest.item, slot: afterChest.slot, chestPos: cand.pos, snap };
      }
    }

    let lastCraftReason = null;
    if (opts.allowCraft === false) lastCraftReason = kind === 'tool' ? 'missing_tool' : 'craft_disabled';
    else if (opts.maxCrafts === 0 || (opts.craftCounter && opts.craftCounter.left <= 0)) lastCraftReason = opts.maxCrafts === 0 ? 'craft_disabled' : 'craft_budget_exhausted';
    else if (craftCandidates.length > 0) {
      const craftFn = typeof opts.craftFn === 'function'
        ? opts.craftFn
        : (itemName, qty) => craftRecipe(itemName, qty, { ...opts, mc: activeMc, snap, allowDiamondCraft: diamondAuthorized });
      for (const cand of craftCandidates) {
        if (cand.startsWith('diamond_') && !diamondAuthorized) { lastCraftReason = 'diamond_craft_requires_approval'; continue; }
        const crafted = await craftFn(cand, needCount);
        if (crafted?.snap) snap = crafted.snap;
        if (crafted?.fatal) return { ok: false, fatal: true, reason: crafted.reason, effects: crafted.effects, snap };
        if (crafted?.ok) {
          if (!crafted.snap) snap = await activeMc.observe({ what: 'state' });
          await refreshGear();
          const afterCraft = inspectCarried(snap);
          if (afterCraft.satisfied) return { ok: true, source: 'craft', item: afterCraft.item, slot: afterCraft.slot, crafted: crafted.crafted ?? needCount, snap };
        }
        if (lastCraftReason !== 'diamond_craft_requires_approval') lastCraftReason = crafted?.reason ?? lastCraftReason;
      }
    }
    return { ok: false, reason: lastCraftReason ?? 'acquire_failed', snap };
  };

  return {
    makeCraftPlan,
    placeStation,
    ensureCraftingTable,
    makeIngredientFilter,
    prepareCraftInputs,
    craftRecipe,
    acquireItemOrGear,
  };
}
