const NON_SOLID_TABLE_FLOOR = new Set(['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava', 'fire']);
const REPLACEABLE_TABLE_CELLS = new Set(['air', 'cave_air', 'void_air', 'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow', 'vine']);
const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'crimson', 'warped', 'bamboo'];
const STONE_MATERIALS = ['cobblestone', 'cobbled_deepslate', 'blackstone'];
const GEAR_SHAPES = { pickaxe: [3, 2], axe: [3, 2], hoe: [2, 2], shovel: [1, 2], sword: [2, 1], helmet: [5, 0], chestplate: [8, 0], leggings: [7, 0], boots: [4, 0] };

export function dependencyRecipes(item, bag) {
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

export function createCraftHelpers(mc, _state, core) {
  const { countItem, floorPos, keyOf, atY, CARDINAL, confirmedOk, classifyReceipt, mutationFailure } = core;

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

  return {
    dependencyRecipes,
    makeCraftPlan,
    placeStation,
    runCraftWin,
  };
}
