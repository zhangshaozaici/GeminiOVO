export const META = Object.freeze({
  id: 'produce',
  version: 1,
  description: 'Craft recipes (with optional table placement) or smelt items in compatible furnaces with fuel and output verification.',
});

const SMELT_INPUT_FOR_OUTPUT = Object.freeze({
  iron_ingot: 'raw_iron',
  gold_ingot: 'raw_gold',
  copper_ingot: 'raw_copper',
  netherite_scrap: 'ancient_debris',
  glass: 'sand',
  stone: 'cobblestone',
  smooth_stone: 'stone',
  deepslate: 'cobbled_deepslate',
  charcoal: 'oak_log',
  brick: 'clay_ball',
  terracotta: 'clay',
  nether_brick: 'netherrack',
  cracked_stone_bricks: 'stone_bricks',
  cracked_nether_bricks: 'nether_bricks',
  cracked_deepslate_bricks: 'deepslate_bricks',
  cracked_deepslate_tiles: 'deepslate_tiles',
  cracked_polished_blackstone_bricks: 'polished_blackstone_bricks',
  sponge: 'wet_sponge',
  green_dye: 'cactus',
  lime_dye: 'sea_pickle',
  popped_chorus_fruit: 'chorus_fruit',
  smooth_sandstone: 'sandstone',
  smooth_red_sandstone: 'red_sandstone',
  smooth_quartz: 'quartz_block',
  smooth_basalt: 'basalt',
  cooked_beef: 'beef',
  cooked_porkchop: 'porkchop',
  cooked_mutton: 'mutton',
  cooked_chicken: 'chicken',
  cooked_rabbit: 'rabbit',
  cooked_cod: 'cod',
  cooked_salmon: 'salmon',
  baked_potato: 'potato',
  dried_kelp: 'kelp',
  white_glazed_terracotta: 'white_terracotta',
  orange_glazed_terracotta: 'orange_terracotta',
  magenta_glazed_terracotta: 'magenta_terracotta',
  light_blue_glazed_terracotta: 'light_blue_terracotta',
  yellow_glazed_terracotta: 'yellow_terracotta',
  lime_glazed_terracotta: 'lime_terracotta',
  pink_glazed_terracotta: 'pink_terracotta',
  gray_glazed_terracotta: 'gray_terracotta',
  light_gray_glazed_terracotta: 'light_gray_terracotta',
  cyan_glazed_terracotta: 'cyan_terracotta',
  purple_glazed_terracotta: 'purple_terracotta',
  blue_glazed_terracotta: 'blue_terracotta',
  brown_glazed_terracotta: 'brown_terracotta',
  green_glazed_terracotta: 'green_terracotta',
  red_glazed_terracotta: 'red_terracotta',
  black_glazed_terracotta: 'black_terracotta',
});

const EXTRA_NON_SMELT_JUNK = new Set([
  'coarse_dirt', 'rooted_dirt', 'red_sand', 'stick', 'oak_log', 'spruce_log', 'birch_log',
  'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
  'bone', 'string', 'spider_eye', 'gunpowder', 'wheat_seeds',
]);
const isNonSmeltOutputJunk = (name) => Boolean(globalThis.__SURVIVAL_CATALOGS?.BULK_JUNK_ITEMS?.has(name) || EXTRA_NON_SMELT_JUNK.has(name));

const DO_NOT_AUTO_BURN = new Set([
  'crafting_table', 'chest', 'trapped_chest', 'barrel', 'lectern', 'bookshelf',
  'chiseled_bookshelf', 'jukebox', 'note_block', 'loom', 'composter',
  'cartography_table', 'fletching_table', 'smithing_table', 'daylight_detector',
  'bow', 'crossbow', 'fishing_rod', 'lava_bucket',
  'ladder', 'scaffolding', 'azalea', 'flowering_azalea', 'mangrove_propagule', 'bamboo_block', 'stripped_bamboo_block',
]);

function isCharcoalBurnableWood(name) {
  if (typeof name !== 'string') return false;
  if (name.startsWith('crimson_') || name.startsWith('warped_') || name.startsWith('stripped_crimson_') || name.startsWith('stripped_warped_')) {
    return false;
  }
  return name.endsWith('_log') || name.endsWith('_wood');
}

function resolveCharcoalInput(snap) {
  const inv = snap?.inventory ?? {};
  for (const [name, count] of Object.entries(inv)) {
    if (count > 0 && isCharcoalBurnableWood(name)) return name;
  }
  return 'oak_log';
}

function pickBestFuelFromInventory(snap, catalog, excludeItem = null) {
  const inv = snap?.inventory ?? {};
  for (const f of (catalog?.PREFERRED_FUELS ?? globalThis.__SURVIVAL_CATALOGS.PREFERRED_FUELS)) {
    if (f !== excludeItem && (inv[f] ?? 0) > 0) return f;
  }
  let bestName = null;
  let bestUnits = 0;
  for (const [name, count] of Object.entries(inv)) {
    if (count <= 0 || name === excludeItem || !canAutoBurn(name)) continue;
    const units = catalog.fuelUnitsFor(name);
    if (units > bestUnits) {
      bestUnits = units;
      bestName = name;
    }
  }
  return bestName;
}

const canAutoBurn = (item) => !DO_NOT_AUTO_BURN.has(item) &&
  !/_(?:sword|pickaxe|axe|hoe|shovel|bed|boat|chest_boat|raft|chest_raft|door|trapdoor|fence|fence_gate|sign|hanging_sign|stairs|slab|pressure_plate|button|wool|carpet|sapling|log|stem|wood|hyphae)$/.test(item);

// Look at real stock, not just one preferred wood or ore name. A smelt step
// reserves both the feedstock and the fuel before we spend either.
function smeltDependencies(output, count, bag, catalog) {
  const direct = Object.hasOwn(SMELT_INPUT_FOR_OUTPUT, output) ? SMELT_INPUT_FOR_OUTPUT[output] : null;
  if (!direct) return [];
  const carried = Object.keys(bag);
  const inputs = [...new Set([...carried.filter((i) => catalog.expectedSmeltOutputFor(i) === output ||
    (output === 'charcoal' && isCharcoalBurnableWood(i))), direct])];
  const woods = carried.filter(isCharcoalBurnableWood).map((i) => i.replace(/^stripped_/, '').replace(/_(log|wood)$/, '_planks'));
  const fuels = [pickBestFuelFromInventory({ inventory: bag }, catalog), ...carried.filter(canAutoBurn), ...woods].filter(Boolean);
  return inputs.flatMap((input) => [...new Set(fuels)].flatMap((fuel) => {
    const units = catalog.fuelUnitsFor(fuel);
    if (!units) return [];
    const fuelCount = Math.ceil(count / units);
    return [{ smelt: { input, fuel }, ingredients: { [input]: count, [fuel]: fuelCount + (input === fuel ? count : 0) } }];
  }));
}

export async function run(params = {}, ctx = {}) {
  const { mc, helpers, budget } = ctx;
  const fail = (opts = {}) => helpers.failReceipt({ playbook: 'produce', ...opts });
  const rawMethod = params.method ?? (params.input || params.fuel || params.fuelItem || params.furnacePos ? 'smelt' : 'auto');
  let snap = await mc.observe({ what: 'state' });
  let method = rawMethod;
  let initialRecipesRes = null;
  let initialRecipesUseTable = null;
  if (method === 'auto') {
    if (params.input || params.station) method = 'smelt';
    else if (params.item) {
      initialRecipesUseTable = params.useTable ?? true;
      initialRecipesRes = await mc.find({ kind: 'recipes', name: params.item, useTable: initialRecipesUseTable, limit: 4 });
      if ((initialRecipesRes?.recipes?.length ?? 0) > 0) method = 'craft';
      else if (Object.hasOwn(SMELT_INPUT_FOR_OUTPUT, params.item)) method = 'smelt';
      else method = 'craft';
    } else {
      method = 'craft';
    }
  }

  if (method === 'craft') {
    const item = params.item;
    if (!item) {
      return fail({ reason: 'missing_item', decision: ['specify_item_to_craft'], snap });
    }
    const requestedCount = Math.max(1, params.count ?? 1);
    const maxCraftBatch = Math.max(1, Math.min(64, params.maxCraftBatch ?? 64));
    const useTable = params.useTable ?? true;
    const before = helpers.countItem(snap, item);
    let tablePos = params.stationPos ?? params.pos ?? null;
    let movedToTable = false, initialMovePartial = false;

    const approachTable = async (pos, curSnap) => {
      if (typeof mc.move !== 'function') return { reached: false, reason: 'no_mc' };
      let mv = await helpers.retryOnReflexPause(
        () => mc.move({ work: { op: 'use', targets: [helpers.floorPos(pos)] }, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 8000 }),
        { allowPartial: true }
      );
      if (helpers.classifyReceipt(mv).isUnknown) return mv;
      if (!mv?.reached && mv?.reason === 'no_path' && typeof helpers.moveSafeOrThroughDoor === 'function') {
        mv = await helpers.moveSafeOrThroughDoor(pos, { near: pos, range: 3.5, snap: curSnap });
      }
      return mv;
    };

    if (useTable && tablePos && helpers.dist3(snap.pos, tablePos) > 3.8) {
      const mv = await approachTable(tablePos, snap);
      if (helpers.classifyReceipt(mv).isUnknown) return fail({ ...helpers.mutationFailure(mv), remaining: requestedCount, snap });
      if (!mv.reached) return fail({ reason: mv.reason ?? 'no_path', remaining: requestedCount, snap });
      movedToTable = true;
      initialMovePartial = helpers.classifyReceipt(mv).isPartial;
      if (mv?.pos) snap = { ...snap, pos: mv.pos };
      else snap = await mc.observe({ what: 'state' });
    }

    let recipesRes = initialRecipesRes && !movedToTable && initialRecipesUseTable === useTable
      ? initialRecipesRes
      : await mc.find({ kind: 'recipes', name: item, useTable, limit: 4 });
    const pickBestRecipe = (res) => {
      const list = Array.isArray(res?.recipes) ? res.recipes : [];
      const deficit = (r) => {
        const reps = Math.ceil(requestedCount / Math.max(1, r?.yield || 1));
        let miss = 0;
        for (const [ing, units] of Object.entries(r?.ingredients ?? {})) {
          miss += Math.max(0, units * reps - helpers.countItem(snap, ing));
        }
        return miss;
      };
      return list.length > 1 ? [...list].sort((a, b) => deficit(a) - deficit(b))[0] : list[0];
    };
    const isEnoughFor = (r) => Boolean(r && Object.entries(r.ingredients ?? {}).every(([ing, units]) =>
      helpers.countItem(snap, ing) >= units * Math.ceil(requestedCount / (r.yield || 1))));
    let recipe = pickBestRecipe(recipesRes);
    let enough = isEnoughFor(recipe);
    let gained = 0, effects = 'confirmed';
    const finish = (reason = null, certainty = effects) => ({
      status: reason ? (['budget_slice', 'paused_by_reflex'].includes(reason) ? 'checkpoint' : 'escalate') : 'ok', playbook: 'produce',
      item, methodUsed: 'craft', produced: gained, confirmed: gained, confirmedByItem: gained ? { [item]: gained } : {},
      remaining: Math.max(0, requestedCount - gained), ...(tablePos && { stationPos: tablePos }),
      effects: certainty, ...(reason && { reason }),
    });
    if (useTable && !tablePos && (recipe?.requiresTable || (!enough && params.autoDependencies !== false))) {
      const tables = await mc.find({ kind: 'blocks', name: 'crafting_table', radius: params.radius ?? 20, limit: 6 });
      const sorted = Array.isArray(tables)
        ? [...tables].filter((t) => t?.pos).sort((a, b) => (snap?.pos ? helpers.dist3(snap.pos, a.pos) - helpers.dist3(snap.pos, b.pos) : 0))
        : [];
      let lastMoveErr = null;
      for (const cand of sorted) {
        if (!snap?.pos || helpers.dist3(snap.pos, cand.pos) <= 3.8) { tablePos = cand.pos; break; }
        const mv = await approachTable(cand.pos, snap);
        if (helpers.classifyReceipt(mv).isUnknown) return finish('unconfirmed_effect', 'unknown');
        if (helpers.classifyReceipt(mv).isPartial) effects = 'partial';
        if (mv?.reached) {
          tablePos = cand.pos;
          snap = await mc.observe({ what: 'state' });
          // #36: Re-query recipes after walking up to a 5–20m crafting table so 3x3 recipes become visible.
          recipesRes = await mc.find({ kind: 'recipes', name: item, useTable: true, limit: 4 });
          recipe = pickBestRecipe(recipesRes) ?? recipe;
          enough = isEnoughFor(recipe);
          break;
        }
        lastMoveErr = mv?.reason ?? 'no_path';
      }
      if (!tablePos && sorted.length > 0 && lastMoveErr && params.autoPlaceTable === false) return finish(lastMoveErr);
    }
    if (recipe && params.autoDependencies === false && !enough) return finish('missing_ingredients');
    const planOptions = {
      recipe, table: useTable && Boolean(tablePos), allowTable: useTable, placeTable: params.autoPlaceTable !== false,
      maxSteps: params.maxDependencySteps ?? 16, maxBatch: maxCraftBatch,
      smelting: (name, count, stock) => name === item ? [] : smeltDependencies(name, count, stock, helpers.catalog),
    };
    const needsTablePlace = Boolean(enough && recipe?.requiresTable && useTable && !tablePos);
    let steps = enough && !needsTablePlace
      ? [{ item, count: Math.ceil(requestedCount / (recipe.yield || 1)), yield: recipe.yield || 1, useTable: recipe.requiresTable ?? useTable,
          ...(recipe.ingredients && { recipe: { yield: recipe.yield || 1, cost: recipe.ingredients } }) }]
      : needsTablePlace && params.autoPlaceTable !== false && helpers.countItem(snap, 'crafting_table') > 0
        ? [
            { place: 'crafting_table' },
            { item, count: Math.ceil(requestedCount / (recipe.yield || 1)), yield: recipe.yield || 1, useTable: true,
              ...(recipe.ingredients && { recipe: { yield: recipe.yield || 1, cost: recipe.ingredients } }) },
          ]
        : params.autoDependencies === false ? null : helpers.makeCraftPlan(item, requestedCount, snap.inventory, {
            ...planOptions, hasFurnace: () => true,
          });
    if (steps?.steps?.some((step) => step.smelt)) {
      const stations = await mc.find({ kind: 'blocks', names: ['furnace', 'smoker', 'blast_furnace'], radius: params.radius ?? 20, limit: 6 });
      steps = helpers.makeCraftPlan(item, requestedCount, snap.inventory, {
        ...planOptions, placeFurnace: params.autoPlaceFurnace !== false,
        hasFurnace: (input) => stations.some((f) => helpers.catalog.compatibleFurnacesFor(input).includes(f.block)),
      });
    }
    const plan = Array.isArray(steps) ? steps : steps?.steps;
    if (!plan) return finish(steps?.reason ?? 'no_craftable_recipe');
    if (movedToTable) effects = initialMovePartial ? 'partial' : effects;
    let intermediate = 0;
    let smeltStation = null;
    const placedStations = [];
    let smeltFurnaceEmpty = false;
    const done = async (reason = null, eff = effects, extra = null) => {
      let outReason = reason;
      let outEff = eff;
      if (outReason !== 'budget_slice' && outEff !== 'unknown' && effects !== 'unknown' && placedStations.length > 0 && typeof helpers.reclaimStation === 'function') {
        for (const st of placedStations.splice(0).reverse()) {
          const rec = await helpers.reclaimStation(st.pos, st.item, snap, {
            ctx, budget, keepStation: params.keepStation, furnaceEmpty: st.item === 'crafting_table' ? true : smeltFurnaceEmpty,
          });
          if (rec?.snap) snap = rec.snap;
          if (rec?.effects === 'unknown') { outEff = 'unknown'; outReason = rec.reason ?? 'unconfirmed_effect'; break; }
          if (rec?.effects === 'partial' && outEff === 'confirmed') outEff = 'partial';
        }
      }
      const res = finish(outReason, outEff);
      return extra && outEff !== 'unknown' ? { ...res, ...extra } : res;
    };
    for (const step of plan) {
      if (budget?.nearLimit?.(4, 6)) return done('budget_slice');
      if (step.place) {
        const placed = await helpers.placeStation(step.place, snap, { ctx, ...(params.maxBreak !== undefined && { maxBreak: params.maxBreak }) });
        if (!placed.ok) return done(placed.reason, placed.effects ?? effects);
        if (placed.placed && placed.pos) placedStations.push({ pos: placed.pos, item: step.place });
        if (step.place === 'crafting_table') tablePos = placed.pos;
        else smeltStation = placed.pos;
        snap = placed.snap;
        continue;
      }
      if (step.smelt) {
        const smelt = await run({ method: 'smelt', item: step.item, input: step.smelt.input, fuelItem: step.smelt.fuel, count: step.count,
          ...(smeltStation && { stationPos: smeltStation }), autoPlaceFurnace: false, keepStation: true, useTable,
          ...(params.maxPolls && { maxPolls: params.maxPolls }), ...(params.pollMs && { pollMs: params.pollMs }) }, ctx);
        if (helpers.classifyReceipt(smelt).isUnknown) return done(smelt.reason ?? 'unconfirmed_effect', 'unknown');
        if (helpers.classifyReceipt(smelt).isPartial) effects = 'partial';
        smeltFurnaceEmpty = smelt.furnaceEmpty === true;
        if (smelt.status !== 'ok') return done(smelt.reason ?? 'smelt_dependency_incomplete');
        snap = await mc.observe({ what: 'state' });
        intermediate++;
        continue;
      }
      const perCraft = step.yield ?? 1;
      const batchTarget = step.item === item ? Math.min(step.count * perCraft, requestedCount - gained) : step.count * perCraft;
      for (let completed = 0; completed < batchTarget;) {
        if (budget?.nearLimit?.(4, 6)) return done('budget_slice');
        const prior = helpers.countItem(snap, step.item);
        const count = Math.min(maxCraftBatch, Math.ceil((batchTarget - completed) / perCraft));
        let used;
        try {
          used = await mc.window({
            action: 'craft',
            item: step.item,
            count,
            useTable: step.useTable,
            ...(step.recipe && { recipe: step.recipe }),
          });
        } catch (err) {
          if (helpers.classifyReceipt(err?.details).isUnknown) return done('unconfirmed_effect', 'unknown');
          if (helpers.classifyReceipt(err?.details).isNotSent) return done(err.details.reason ?? 'craft_rejected');
          throw err;
        }
        let proof = helpers.classifyReceipt(used);
        if (proof.isNotSent && (used?.reason === 'no_recipe' || used?.reason === 'missing_recipe' || used?.reason === 'recipe_unavailable')) {
          used = await mc.window({ action: 'place_recipe', item: step.item, count, useTable: step.useTable });
          proof = helpers.classifyReceipt(used);
        }
        if (proof.isUnknown) return done('unconfirmed_effect', 'unknown');
        if (proof.isPartial) effects = 'partial';
        if (proof.isNotSent || (used?.status !== 'ok' && used?.status !== 'partial')) return done(used?.reason ?? 'craft_incomplete');
        snap = await mc.observe({ what: 'state' });
        const gain = helpers.countItem(snap, step.item) - prior;
        if (gain <= 0) return done(used.reason ?? 'craft_incomplete');
        completed += gain;
        if (step.item === item) gained = Math.max(0, helpers.countItem(snap, item) - before);
        else intermediate++;
      }
    }
    if (gained < requestedCount) return done('craft_incomplete');
    return done(null, effects, intermediate ? { dependencySteps: intermediate } : null);
  }

  // Smelting mode (method === 'smelt')
  const outputItem = params.output ?? params.item ?? null;
  const inputItem = params.input ?? (
    params.item === 'charcoal'
      ? resolveCharcoalInput(snap)
      : (params.item ? (SMELT_INPUT_FOR_OUTPUT[params.item] ?? params.item) : null)
  );
  const targetCount = Math.max(1, params.count ?? 1);
  const explicitFuel = params.fuelItem ?? params.fuel ?? null;
  const preferredFuel = explicitFuel ?? pickBestFuelFromInventory(snap, helpers.catalog, inputItem);

  if (!inputItem) {
    return fail({ reason: 'missing_smelt_input', decision: ['specify_input_item'], snap });
  }

  const catalog = helpers.catalog;
  const expectedOutputItem = outputItem ?? (
    typeof catalog.expectedSmeltOutputFor === 'function'
      ? catalog.expectedSmeltOutputFor(inputItem)
      : null
  );
  const vanillaOutput = catalog.expectedSmeltOutputFor(inputItem);
  if (outputItem && vanillaOutput && outputItem !== vanillaOutput) {
    return fail({ reason: 'smelt_output_mismatch', confirmed: 0, remaining: targetCount, snap });
  }
  const knownSmeltOutputs = catalog.KNOWN_SMELT_OUTPUTS;
  const inputCategory = catalog.smeltCategoryFor(inputItem || outputItem);
  const isExpectedOutputItem = (name) => {
    if (typeof name !== 'string' || !name) return false;
    if (expectedOutputItem) return name === expectedOutputItem;
    if (name === inputItem || isNonSmeltOutputJunk(name)) return false;
    if (knownSmeltOutputs && typeof knownSmeltOutputs.has === 'function' && knownSmeltOutputs.has(name)) {
      return false;
    }
    if (inputCategory === 'ore' || inputCategory === 'food') {
      return catalog.smeltCategoryFor(name) === inputCategory;
    }
    return true;
  };

  const allowedStations = catalog.compatibleFurnacesFor(inputItem || outputItem);
  const compatibleStations = params.station ? allowedStations.filter((name) => name === params.station) : allowedStations;
  if (compatibleStations.length === 0) return fail({ reason: 'incompatible_furnace', confirmed: 0, remaining: targetCount, snap });
  const observeBlocksMap = async (positions) => {
    if (typeof mc.observe !== 'function' || positions.length === 0) return null;
    const obs = await mc.observe({ what: 'blocks', positions }).catch(() => null);
    return new Map(
      (Array.isArray(obs?.blocks) ? obs.blocks : [])
        .filter((b) => b?.pos)
        .map((b) => [helpers.cellKey(b.pos.x, b.pos.y, b.pos.z), b])
    );
  };
  const classifyBelowBlock = (rec) => (
    rec?.state === 'known'
      ? (rec.block === 'hopper' ? 'hopper' : 'ok')
      : 'uncertain'
  );

  const slot2Delta = (ext, fallback) => {
    const d = Array.isArray(ext?.changedSlots) ? ext.changedSlots.find((s) => s?.slot === 2) : null;
    if (d) return (d.before !== undefined || d.after !== undefined)
      ? Math.max(0, (Number.isFinite(d.before?.count) ? d.before.count : fallback) - (Number.isFinite(d.after?.count) ? d.after.count : 0))
      : (Number.isFinite(d.countDelta) ? Math.max(0, -d.countDelta) : 0);
    return Number.isFinite(ext?.count ?? ext?.transferred) ? Math.max(0, ext.count ?? ext.transferred) : null;
  };
  if (params.collectOnly === true) {
    const rawPos = params.stationPos ?? params.furnacePos ?? params.pos ?? null;
    if (!rawPos) return fail({ reason: 'missing_station_pos', confirmed: 0, remaining: targetCount, snap });
    const fp = helpers.floorPos(rawPos), bp = { x: fp.x, y: fp.y - 1, z: fp.z }, dim = snap?.dimension ?? null;
    const obsMap = await observeBlocksMap([fp, bp]), ks = obsMap?.get(helpers.cellKey(fp.x, fp.y, fp.z));
    const meta = { stationPos: fp, dimension: dim, item: expectedOutputItem, methodUsed: 'smelt' };
    const cShort = async (reason, extra = {}) => ({ ...await fail({ reason, confirmed: 0, remaining: targetCount, snap, ...extra }), ...meta, phase: 'shortfall', objective_complete: false, shortfall: targetCount, ...extra });
    if (!ks || ks.state !== 'known') return cShort('furnace_unobserved', { decision: ['approach_and_inspect_furnace'] });
    if (ks.block === 'air' || ks.block === 'cave_air' || ks.block === 'void_air') return cShort('furnace_missing', { actualBlock: ks.block, furnace: { pos: fp, dimension: dim, block: ks.block }, decision: ['reconcile_missing_furnace'] });
    if (!compatibleStations.includes(ks.block)) return cShort('furnace_replaced', { actualBlock: ks.block, furnace: { pos: fp, dimension: dim, block: ks.block }, decision: ['reconcile_replaced_furnace'] });
    const bagBefore = expectedOutputItem ? helpers.countItem(snap, expectedOutputItem) : 0;
    const hopperBelow = classifyBelowBlock(obsMap?.get(helpers.cellKey(bp.x, bp.y, bp.z))) === 'hopper';
    let slotMoved = 0, collectedItem = null, unconfirmed = false, fx = 'confirmed', winMismatch = false, collectFail = null, reconcileInfo = null;
    let fState = { pos: fp, dimension: dim, block: ks.block, inputItem: null, inputCount: 0, fuelUnits: 0, outputRemaining: 0, burnRemaining: 0, cookProgress: 0, cookTicks: 200, hopperBelow };
    const mkRec = (exp, reason) => ({ operation: 'smelt_collect', stationPos: fp, dimension: dim, item: collectedItem ?? expectedOutputItem, inputItem, targetCount, expectedDelta: exp, ...(reason ? { reason } : {}) });
    const cReconcile = async (reason, certainty, rec, decision) => ({ ...await fail({ reason, effects: certainty, confirmed: 0, remaining: targetCount, ...(decision ? { decision } : {}), snap }), ...meta, item: rec.item, phase: 'reconcile_required', objective_complete: false, furnace: fState, reconciliation: rec, unconfirmed: [rec] });
    const winRes = await helpers.withContainerWindow(fp, { acceptFamilies: compatibleStations, snap, maxDist: 3.8, approachRange: 3, route: 'safe' }, async (win, { fenceArgs, winId, winGen }) => {
      const cs = win.containerSlots ?? [], at = (i) => cs.find((s) => s.slot === i && (s.count ?? 0) > 0) ?? null;
      const inS = at(0), fS = at(1), oS = at(2), burn = Number(win.properties?.['0'] ?? 0);
      const cookP = Number(win.properties?.['2'] ?? win.properties?.cookProgress ?? 0);
      const cookT = Number(win.properties?.['3'] ?? win.properties?.cookTotal ?? 0) || (['smoker', 'blast_furnace'].includes(win.type) ? 100 : 200);
      const fPer = fS ? helpers.catalog.fuelUnitsFor(fS.name) : 0;
      const fUnits = (burn > 0 ? burn / cookT : 0) + (fS && fPer > 0 ? fS.count * fPer : 0);
      fState = { pos: fp, dimension: dim, block: ks.block, furnaceType: win.type ?? ks.block, inputItem: inS?.name ?? null, inputCount: inS?.count ?? 0, fuelItem: fS?.name ?? null, fuelCount: fS?.count ?? 0, fuelUnits: Number(fUnits.toFixed(2)), outputRemaining: oS && isExpectedOutputItem(oS.name) ? (oS.count ?? 0) : 0, burnRemaining: burn, cookProgress: cookP, cookTicks: cookT, hopperBelow };
      if (!oS || !oS.count || !isExpectedOutputItem(oS.name)) return;
      const ext = await mc.window({ action: 'quickMove', slot: 2, ...fenceArgs }), proof = helpers.classifyReceipt(ext);
      if (proof.isPartial) fx = 'partial';
      if (proof.isUnknown) { unconfirmed = true; collectedItem = oS.name; reconcileInfo = mkRec(oS.count); return; }
      if (!proof.isNotSent && (ext?.status === 'ok' || ext?.status === 'partial')) {
        let mv = slot2Delta(ext, oS.count);
        if (mv == null) {
          const aw = await mc.observe({ what: 'window' }), aid = aw?.id ?? null, agen = aw?.windowGeneration ?? aw?.generation ?? null;
          if (!aw || (winId !== null && aid !== winId) || (winGen !== null && agen !== winGen)) { winMismatch = true; return; }
          const ao = (aw.containerSlots ?? []).find((s) => s.slot === 2);
          mv = Math.max(0, oS.count - (ao && isExpectedOutputItem(ao.name) ? (ao.count ?? 0) : 0));
        }
        slotMoved = Math.max(0, mv); collectedItem = oS.name; fState.outputRemaining = Math.max(0, oS.count - slotMoved);
      } else if (ext?.reason === 'inventory_full') collectFail = 'inventory_full';
    });
    if (unconfirmed || winRes.closeUnconfirmed || winRes.fatal || winRes.closeBlocked) {
      return cReconcile(unconfirmed ? 'unconfirmed_effect' : winRes.closeReason ?? winRes.reason, unconfirmed ? 'unknown' : winRes.closeEffects ?? winRes.effects ?? fx, reconcileInfo ?? mkRec(slotMoved || targetCount));
    }
    if (!winRes.ok) return cShort(winRes.reason === 'incompatible_window_type' ? 'furnace_replaced' : winRes.reason ?? 'furnace_open_failed', { furnace: fState });
    snap = await mc.observe({ what: 'state' });
    if (winMismatch) return cShort('window_mismatch', { furnace: fState, decision: ['reopen_furnace_window'] });
    const outKey = collectedItem ?? expectedOutputItem, hasBag = Boolean(snap?.inventory && typeof snap.inventory === 'object');
    const bagDelta = Math.max(0, (outKey && hasBag ? helpers.countItem(snap, outKey) : bagBefore) - bagBefore);
    if (slotMoved > 0 && hasBag && bagDelta === 0) return cReconcile('unconfirmed_effect', 'unknown', mkRec(slotMoved, 'inventory_delta_unverified'), ['reconcile_furnace_and_bag']);
    const verified = hasBag ? Math.min(slotMoved, bagDelta) : slotMoved, remaining = Math.max(0, targetCount - verified);
    const base = { ...meta, item: outKey, produced: verified, dimension: snap?.dimension ?? dim, ...(verified > 0 && outKey ? { confirmedByItem: { [outKey]: verified } } : {}), furnace: fState };
    if (remaining === 0) return { ...helpers.buildReceipt({ status: 'ok', playbook: 'produce', confirmed: verified, remaining: 0, stateSummary: helpers.summarizeState(snap) }), ...base, phase: 'smelt_collected', objective_complete: true, shortfall: 0, effects: fx };
    const hasFuel = fState.burnRemaining > 0 || fState.fuelUnits > 0;
    const hasIn = fState.inputCount > 0 && (fState.inputItem === inputItem || (expectedOutputItem === 'charcoal' && isCharcoalBurnableWood(fState.inputItem)));
    let reason = 'output_missing', stillSmelting = false, decision = ['reconcile_missing_output'];
    if (collectFail === 'inventory_full') { reason = verified > 0 ? 'partial_collected' : 'inventory_full'; stillSmelting = Boolean(hasIn && hasFuel); decision = ['clear_bag_and_recheck_furnace']; }
    else if (hasIn && !hasFuel) { reason = 'fuel_exhausted'; decision = ['add_fuel_and_resume_smelt']; }
    else if (hasIn && hasFuel) { reason = verified > 0 ? 'partial_collected' : 'smelt_in_progress'; stillSmelting = true; decision = ['wait_for_remaining_smelt']; }
    else if (fState.outputRemaining > 0) { reason = 'partial_collected'; decision = ['clear_bag_and_recheck_furnace']; }
    const cooking = stillSmelting ? Math.min(remaining, fState.inputCount) : 0;
    const ticksLeft = cooking > 0 ? Math.max(1, fState.cookTicks - fState.cookProgress) + Math.max(0, cooking - 1) * fState.cookTicks : 0;
    return { ...helpers.buildReceipt({ status: 'escalate', playbook: 'produce', confirmed: verified, remaining, reason, decision, stateSummary: helpers.summarizeState(snap) }), ...base, phase: 'shortfall', objective_complete: false, shortfall: remaining, ...(verified > 0 ? { partial: true } : {}), ...(stillSmelting ? { stillSmelting: true, expectedReadyMs: Math.max(1000, ticksLeft * 50 + 500) } : {}), ...(collectFail ? { blockedBy: collectFail } : {}), effects: fx };
  }
  if (Array.isArray(params.furnacePositions) && params.furnacePositions.length) {
    let bank = 0, fx = 'confirmed', it = expectedOutputItem ?? null;
    const empties = [];
    for (const rp of params.furnacePositions) {
      if (bank >= targetCount) break;
      const fp = helpers.floorPos(rp), op = await mc.use({ via: 'block', aim: { pos: fp }, want: { window: true }, autoApproach: true });
      if (helpers.classifyReceipt(op).isUnknown) return fail({ ...helpers.mutationFailure(op), confirmed: bank, remaining: Math.max(0, targetCount - bank), snap });
      if (!helpers.confirmedOk(op)) continue;
      let wid = op?.window?.id ?? null;
      try {
        const w = await mc.observe({ what: 'window' });
        if (!w) continue;
        wid ??= w.id ?? null;
        const cs = Array.isArray(w.containerSlots) ? w.containerSlots : [], has = (i) => cs.find((s) => s?.slot === i && (s.count ?? 0) > 0);
        const inS = has(0), fS = has(1), oS = has(2), burn = Number(w.properties?.['0']) || 0;
        if (oS && isExpectedOutputItem(oS.name)) {
          const ext = await mc.window({ action: 'quickMove', slot: 2, ...(wid != null && { windowId: wid }) }), ep = helpers.classifyReceipt(ext);
          if (ep.isPartial) fx = 'partial';
          if (ep.isUnknown) return fail({ ...helpers.mutationFailure(ext), confirmed: bank, remaining: Math.max(0, targetCount - bank), snap });
          const mv = slot2Delta(ext, oS.count) ?? oS.count;
          if (mv > 0) { bank += mv; it = oS.name; }
          if (burn <= 0 && !inS && !fS && mv >= oS.count) empties.push(fp);
        } else if (burn <= 0 && !inS && !fS && !oS) empties.push(fp);
      } finally { await mc.window({ action: 'close', ...(wid != null && { windowId: wid }) }).catch(() => {}); }
    }
    if (params.recoverFurnaces === true && typeof mc.dig === 'function') for (const fp of empties) await mc.dig({ pos: fp, collect: true, autoApproach: true }).catch(() => {});
    snap = await mc.observe({ what: 'state' });
    const rem = Math.max(0, targetCount - bank);
    return helpers.buildReceipt({ status: rem === 0 ? 'ok' : (bank > 0 ? 'partial' : 'escalate'), playbook: 'produce', item: it ?? outputItem, produced: bank, confirmed: bank, remaining: rem, methodUsed: 'smelt', effects: fx, stateSummary: helpers.summarizeState(snap) });
  }
  let furnacePos = params.stationPos ?? params.furnacePos ?? params.pos ?? null, placedFurnaceItem = null, hopperBlockedAll = false, uncertainBelowAll = false;
  if (!furnacePos) {
    const furnaces = await mc.find({ kind: 'blocks', names: [...compatibleStations], radius: params.radius ?? 20, limit: 6 });
    const compatible = (Array.isArray(furnaces) ? furnaces : []).filter((f) => !f.block || compatibleStations.includes(f.block));
    if (furnaces.length > 0 && compatible.length === 0) return fail({ reason: 'incompatible_furnace', remaining: targetCount, decision: [`find_or_place_${compatibleStations[0]}`], snap });
    let filtered = compatible;
    if (compatible.length > 0) {
      const seenBelow = new Set(), belowPositions = [];
      for (const cand of compatible) {
        if (!cand?.pos) continue;
        const fp = helpers.floorPos(cand.pos), bp = { x: fp.x, y: fp.y - 1, z: fp.z };
        if (snap?.pos && helpers.dist3(snap.pos, bp) > 48) continue;
        const bk = helpers.cellKey(bp.x, bp.y, bp.z);
        if (!seenBelow.has(bk)) { seenBelow.add(bk); belowPositions.push(bp); }
      }
      const belowMap = await observeBlocksMap(belowPositions);
      if (!belowMap) { uncertainBelowAll = true; filtered = []; }
      else {
        filtered = compatible.filter((cand) => {
          if (!cand?.pos) return false;
          const fp = helpers.floorPos(cand.pos), st = classifyBelowBlock(belowMap.get(helpers.cellKey(fp.x, fp.y - 1, fp.z)));
          if (st === 'hopper') { hopperBlockedAll = true; return false; }
          if (st !== 'ok') { uncertainBelowAll = true; return false; }
          return true;
        });
        if (filtered.length > 0) { hopperBlockedAll = false; uncertainBelowAll = false; }
      }
    }
    furnacePos = filtered[0]?.pos ?? null;
    if (!furnacePos && !hopperBlockedAll && !uncertainBelowAll && params.autoPlaceFurnace !== false && helpers.countItem(snap, inputItem) > 0 && preferredFuel) {
      const station = compatibleStations.find((name) => helpers.countItem(snap, name) > 0) ?? (params.station ?? 'furnace');
      if (helpers.countItem(snap, station) === 0 && params.autoDependencies !== false && !(station === 'furnace' && helpers.countItem(snap, ['cobblestone', 'cobbled_deepslate', 'blackstone']) < 8)) {
        const cr = await run({ method: 'craft', item: station, count: 1, autoPlaceTable: params.autoPlaceTable, keepStation: params.keepStation, useTable: params.useTable, maxDependencySteps: params.maxDependencySteps }, ctx);
        if (helpers.classifyReceipt(cr).isUnknown) return fail({ ...helpers.mutationFailure(cr), confirmed: 0, remaining: targetCount, snap });
        if (cr.status === 'ok') snap = await mc.observe({ what: 'state' });
      }
      if (helpers.countItem(snap, station) > 0) {
        const placed = await helpers.placeStation(station, snap, { ctx, ...(params.maxBreak !== undefined && { maxBreak: params.maxBreak }) });
        if (!placed.ok) return fail({ reason: placed.reason, remaining: targetCount, snap });
        furnacePos = placed.pos; if (placed.placed) placedFurnaceItem = station; snap = placed.snap;
      }
    }
  } else {
    const fp = helpers.floorPos(furnacePos), bp = { x: fp.x, y: fp.y - 1, z: fp.z }, obsMap = await observeBlocksMap([fp, bp]);
    const ks = obsMap?.get(helpers.cellKey(fp.x, fp.y, fp.z));
    if (ks?.state === 'known' && !compatibleStations.includes(ks.block)) {
      return fail({ reason: ['furnace', 'blast_furnace', 'smoker'].includes(ks.block) ? 'incompatible_furnace' : 'invalid_station', remaining: targetCount, decision: [`find_or_place_${compatibleStations[0]}`], snap });
    }
    const bs = classifyBelowBlock(obsMap?.get(helpers.cellKey(bp.x, bp.y, bp.z)));
    if (bs !== 'ok') return fail({ reason: bs === 'hopper' ? 'hopper_attached_furnace' : 'furnace_below_uncertain', remaining: targetCount, decision: ['choose_unhoppered_furnace', bs === 'hopper' ? 'remove_hopper_below_furnace' : 'inspect_below_furnace'], snap });
  }
  if (!furnacePos) {
    const r = hopperBlockedAll && !uncertainBelowAll ? 'hopper_attached_furnace' : (uncertainBelowAll ? 'furnace_below_uncertain' : 'no_furnace_found');
    return fail({ reason: r, decision: r === 'no_furnace_found' ? ['place_furnace_or_provide_pos'] : ['choose_unhoppered_furnace', 'remove_hopper_below_furnace'], snap });
  }

  let collected = 0;
  let unconfirmed = false, effects = 'confirmed';
  let windowMismatch = false;
  let earlyFailReason = null;
  let collectedItem = null;
  let furnaceEmpty = false;
  let loadedOnly = false;
  let loadedInputTotal = 0;
  let loadedFuelUnitsTotal = 0;
  let observedCookTicks = 200;
  let observedCookProgress = 0;
  let observedAlreadyReadyOut = 0;
  let observedFurnaceType = 'furnace';
  let reconcileInfo = null;
  const smeltFields = () => ({
    item: expectedOutputItem ?? collectedItem, produced: collected, methodUsed: 'smelt', stationPos: furnacePos,
    ...(collectedItem && { confirmedByItem: { [collectedItem]: collected } }),
    ...(furnaceEmpty && { furnaceEmpty: true }),
  });

  const winRes = await helpers.withContainerWindow(
    furnacePos,
    {
      acceptFamilies: compatibleStations,
      snap,
      maxDist: 3.8,
      approachRange: 3,
      route: 'safe',
    },
    async (initialWin, { fenceArgs, winId: fenceWinId, winGen: fenceWinGen }) => {
      let win = initialWin;
      const invStart = win.inventoryStart ?? 3;
      
      const slotMap = new Map((win.containerSlots ?? []).map((s) => [s.slot, s]));

      let belowVerified = false;
      const verifyBelowSafe = async () => {
        if (belowVerified) return true;
        const fp = helpers.floorPos(furnacePos);
        const bp = { x: fp.x, y: fp.y - 1, z: fp.z };
        const obsMap = await observeBlocksMap([bp]);
        const status = classifyBelowBlock(obsMap?.get(helpers.cellKey(bp.x, bp.y, bp.z)));
        if (status !== 'ok') {
          earlyFailReason = status === 'hopper' ? 'hopper_attached_furnace' : 'furnace_below_uncertain';
          return false;
        }
        belowVerified = true;
        return true;
      };

      // #45: Clear mismatched residual item in output slot 2 or empty bucket in fuel slot 1 before loading.
      const existingOutputInit = slotMap.get(2);
      if (existingOutputInit && !isExpectedOutputItem(existingOutputInit.name)) {
        const clr = await mc.window({ action: 'quickMove', slot: 2, ...fenceArgs });
        if (helpers.classifyReceipt(clr).isUnknown) { unconfirmed = true; }
        else if (helpers.confirmedOk(clr)) { slotMap.delete(2); }
      }
      if (!unconfirmed && slotMap.get(1)?.name === 'bucket') {
        const clrB = await mc.window({ action: 'quickMove', slot: 1, ...fenceArgs });
        if (helpers.classifyReceipt(clrB).isUnknown) { unconfirmed = true; }
        else if (helpers.confirmedOk(clrB)) { slotMap.delete(1); }
      }

      // Load input into slot 0 if needed (supporting multi-slot stacks).
      const existingInput = slotMap.get(0);
      const existingOutput = slotMap.get(2);
      const alreadyReadyOut = existingOutput && isExpectedOutputItem(existingOutput.name) ? (existingOutput.count ?? 0) : 0;
      const inputMatchesExisting = existingInput && (
        existingInput.name === inputItem ||
        (expectedOutputItem === 'charcoal' && isCharcoalBurnableWood(existingInput.name))
      );
      const haveInInput = inputMatchesExisting ? existingInput.count : 0;
      loadedInputTotal = haveInInput;
      observedAlreadyReadyOut = alreadyReadyOut;
      observedFurnaceType = win.type ?? 'furnace';
      observedCookProgress = Number(win.properties?.['2'] ?? win.properties?.cookProgress ?? 0);
      let needInput = Math.max(0, Math.min(targetCount - haveInInput - alreadyReadyOut, 64 - haveInInput));
      let missingBagInput = false;
      if (needInput && existingInput && !inputMatchesExisting) earlyFailReason = 'furnace_input_occupied';
      if (!unconfirmed && needInput > 0 && !earlyFailReason) {
        const pInputs = (win.playerSlots ?? []).filter((s) =>
          s && s.slot >= 9 && s.slot <= 44 && s.count > 0 && (
            s.name === inputItem || (expectedOutputItem === 'charcoal' && isCharcoalBurnableWood(s.name))
          )
        );
        if (!pInputs.length) {
          if (haveInInput > 0 || alreadyReadyOut > 0) missingBagInput = true;
          else earlyFailReason = `missing_${inputItem}`;
        } else if (await verifyBelowSafe()) {
          for (const pInput of pInputs) {
            if (needInput <= 0) break;
            const take = Math.min(needInput, pInput.count);
            const mv = await mc.window({
              action: 'move',
              from: helpers.playerWindowSlot(pInput, invStart),
              to: 0,
              count: take,
              ...fenceArgs,
            });
            const proof = helpers.classifyReceipt(mv);
            if (proof.isPartial) effects = 'partial';
            if (proof.isUnknown) {
              unconfirmed = true;
              reconcileInfo = { operation: 'smelt_load', stationPos: furnacePos, dimension: snap?.dimension ?? null, item: expectedOutputItem, inputItem, targetCount, expectedDelta: take, slot: 0 };
              break;
            }
            const movedIn = helpers.extractWindowMovedCount(mv, helpers.playerWindowSlot(pInput, invStart), pInput.count, 0, {
              invStart, direction: 'to_container', sourceItem: pInput,
            });
            if (movedIn <= 0 && !helpers.confirmedOk(mv)) {
              earlyFailReason = mv?.reason ?? 'input_load_failed';
              break;
            }
            const addedIn = movedIn > 0 ? movedIn : take;
            loadedInputTotal += addedIn;
            needInput -= addedIn;
          }
        }
      }

      // Load fuel into slot 1 using exact fuelUnitsFor(fuelItem), accounting for active burn & existing slot 1 fuel.
      const burnRemaining = Number(win.properties?.['0'] ?? 0);
      const existingFuelSlot = slotMap.get(1);
      const cookTicks = Number(win.properties?.['3']) || (['smoker', 'blast_furnace'].includes(win.type) ? 100 : 200);
      observedCookTicks = cookTicks;
      const existingFuelPerUnit = existingFuelSlot ? helpers.catalog.fuelUnitsFor(existingFuelSlot.name) : 0;
      const existingFuelUnits = (burnRemaining > 0 ? burnRemaining / cookTicks : 0) +
        (existingFuelSlot && existingFuelPerUnit > 0 ? existingFuelSlot.count * existingFuelPerUnit : 0);
      loadedFuelUnitsTotal = existingFuelUnits;
      const smeltsStillNeeded = Math.max(0, targetCount - alreadyReadyOut);

      if (!unconfirmed && !earlyFailReason && smeltsStillNeeded > 0 && existingFuelUnits < smeltsStillNeeded) {
        const playerSlots = (win.playerSlots ?? []).filter((s) => s && s.slot >= 9 && s.slot <= 44 && s.count > 0);
        const loadFuel = (existingFuelSlot && existingFuelPerUnit > 0 ? existingFuelSlot.name : null) ?? preferredFuel;
        let fuelCandidates = loadFuel ? playerSlots.filter((s) => s.name === loadFuel) : [];
        if (!fuelCandidates.length && !explicitFuel && !(existingFuelSlot && existingFuelPerUnit > 0)) {
          const fallbackFuel = playerSlots.find(
            (s) => s.name !== inputItem && canAutoBurn(s.name) && helpers.catalog.fuelUnitsFor(s.name) > 0
          );
          if (fallbackFuel) fuelCandidates = playerSlots.filter((s) => s.name === fallbackFuel.name);
        }
        if (!fuelCandidates.length) {
          if (burnRemaining <= 0 && !(existingFuelSlot && existingFuelPerUnit > 0)) {
            earlyFailReason = 'no_fuel';
          }
        } else if (await verifyBelowSafe()) {
          let deficitSmelts = Math.max(0, smeltsStillNeeded - existingFuelUnits);
          let loadedAnyFuel = false;
          for (const pFuel of fuelCandidates) {
            if (deficitSmelts <= 0) break;
            const unitsPerFuel = Math.max(0.25, helpers.catalog.fuelUnitsFor(pFuel.name));
            const wantFuel = Math.min(pFuel.count, Math.max(1, Math.ceil(deficitSmelts / unitsPerFuel)));
            const mv = await mc.window({
              action: 'move',
              from: helpers.playerWindowSlot(pFuel, invStart),
              to: 1,
              count: wantFuel,
              ...fenceArgs,
            });
            const proof = helpers.classifyReceipt(mv);
            if (proof.isPartial) effects = 'partial';
            if (proof.isUnknown) {
              unconfirmed = true;
              reconcileInfo = { operation: 'smelt_load', stationPos: furnacePos, dimension: snap?.dimension ?? null, item: expectedOutputItem, inputItem, fuelItem: pFuel.name, targetCount, expectedDelta: wantFuel, slot: 1 };
              break;
            }
            const movedF = helpers.extractWindowMovedCount(mv, helpers.playerWindowSlot(pFuel, invStart), pFuel.count, 1, {
              invStart, direction: 'to_container', sourceItem: pFuel,
            });
            if (movedF <= 0 && !helpers.confirmedOk(mv)) {
              if (!loadedAnyFuel && burnRemaining <= 0 && !(existingFuelSlot && existingFuelPerUnit > 0)) {
                earlyFailReason = mv?.reason ?? 'no_fuel';
              }
              break;
            }
            loadedAnyFuel = true;
            const addedUnits = (movedF > 0 ? movedF : wantFuel) * unitsPerFuel;
            loadedFuelUnitsTotal += addedUnits;
            deficitSmelts -= addedUnits;
          }
        }
      }

      if (params.wait === false && !unconfirmed && !earlyFailReason) {
        loadedOnly = true;
        return;
      }

      // Adaptive polling bounded by budget.remainingWallMs() (while respecting explicit params.maxPolls).
      const pollMs = params.pollMs ?? 2500;
      let maxPolls;
      if (params.maxPolls !== undefined) {
        maxPolls = Math.max(1, params.maxPolls);
      } else {
        const remWall = typeof budget?.remainingWallMs === 'function' ? budget.remainingWallMs() : Infinity;
        const safeWallMs = Number.isFinite(remWall) ? Math.max(10_000, remWall - 10_000) : Math.max(60_000, targetCount * 12_000);
        const targetWindowMs = Math.min(safeWallMs, Math.max(15_000, targetCount * 12_000));
        maxPolls = Math.max(4, Math.min(240, Math.ceil(targetWindowMs / Math.max(250, pollMs)) + 2));
      }

      let idleNoFuelPolls = 0;
      let prevOutCount = alreadyReadyOut;
      let prevInCount = -1;
      for (let poll = 0; !unconfirmed && (!earlyFailReason || (poll === 0 && alreadyReadyOut > 0)) && poll < maxPolls; poll++) {
        if (budget?.nearLimit?.(4, 6)) break;
        const wallLeft = typeof budget?.remainingWallMs === 'function' ? budget.remainingWallMs() : Infinity;
        if (poll > 0 && Number.isFinite(wallLeft) && wallLeft <= 5_000) break;

        win = await mc.observe({ what: 'window' });
        const pollWinId = win?.id ?? null;
        const pollWinGen = win?.windowGeneration ?? win?.generation ?? null;
        if (
          !win ||
          (fenceWinId !== null && pollWinId !== fenceWinId) ||
          (fenceWinGen !== null && pollWinGen !== fenceWinGen)
        ) {
          windowMismatch = true;
          break;
        }

        const cSlots = win.containerSlots ?? [];
        const inSlot = cSlots.find((s) => s.slot === 0);
        const fuelSlot = cSlots.find((s) => s.slot === 1);
        const outSlot = cSlots.find((s) => s.slot === 2);
        const liveBurn = Number(win.properties?.['0'] ?? 0);
        const cookProgNow = Number(win.properties?.['2'] ?? win.properties?.cookProgress ?? 0);
        const curOutCount = outSlot && isExpectedOutputItem(outSlot.name) ? (outSlot.count ?? 0) : 0;
        const curInCount = inSlot ? (inSlot.count ?? 0) : 0;
        const madeProgress = curOutCount > prevOutCount || (prevInCount >= 0 && curInCount < prevInCount);
        prevOutCount = curOutCount;
        prevInCount = curInCount;
        if (liveBurn > 0 || fuelSlot || cookProgNow > 0 || madeProgress) idleNoFuelPolls = 0;
        else idleNoFuelPolls++;
        const isLastPoll = Boolean(earlyFailReason) || poll + 1 === maxPolls;
        const furnaceIdleOut = liveBurn <= 0 && !fuelSlot && cookProgNow <= 0 && (!inSlot || idleNoFuelPolls >= 2);
        const inputExhausted = !inSlot && (missingBagInput || (outSlot && outSlot.count > 0));
        const remainingNeeded = Math.max(0, targetCount - collected);
        furnaceEmpty = liveBurn <= 0 && !inSlot && !fuelSlot && !outSlot;

        if (remainingNeeded > 0 && outSlot && outSlot.count > 0 && isExpectedOutputItem(outSlot.name) && (!collectedItem || collectedItem === outSlot.name) &&
            (outSlot.count >= remainingNeeded || isLastPoll || furnaceIdleOut || inputExhausted)) {
          const expectedMoved = outSlot.count, ext = await mc.window({ action: 'quickMove', slot: 2, ...fenceArgs }), proof = helpers.classifyReceipt(ext);
          if (proof.isPartial) effects = 'partial';
          if (proof.isUnknown) { unconfirmed = true; break; }
          if (!proof.isNotSent && (ext?.status === 'ok' || ext?.status === 'partial')) {
            let moved = slot2Delta(ext, outSlot.count);
            if (moved == null) {
              const aw = await mc.observe({ what: 'window' }), aid = aw?.id ?? null, agen = aw?.windowGeneration ?? aw?.generation ?? null;
              if (!aw || (fenceWinId !== null && aid !== fenceWinId) || (fenceWinGen !== null && agen !== fenceWinGen)) { windowMismatch = true; break; }
              const ao = (aw.containerSlots ?? []).find((s) => s.slot === 2);
              moved = Math.max(0, outSlot.count - (ao && isExpectedOutputItem(ao.name) ? (ao.count ?? 0) : 0));
            }
            if (moved > 0) {
              collected += moved; collectedItem = outSlot.name;
              if (moved >= expectedMoved && liveBurn <= 0 && !inSlot && !fuelSlot) furnaceEmpty = true;
            }
            if (furnaceIdleOut && inSlot && collected < targetCount) earlyFailReason = 'no_fuel';
            else if (missingBagInput && !inSlot && collected < targetCount) earlyFailReason = `missing_${inputItem}`;
            if (collected >= targetCount || moved < expectedMoved || furnaceIdleOut || (missingBagInput && !inSlot)) break;
          } else if (ext?.reason === 'inventory_full') { earlyFailReason = 'inventory_full'; break; }
        }
        if (idleNoFuelPolls >= 2 && liveBurn <= 0 && (!fuelSlot || helpers.catalog.fuelUnitsFor(fuelSlot.name) <= 0)) {
          // #45: Attempt mid-poll fuel refill if player bag still holds burnable fuel.
          const refillFuel = (win.playerSlots ?? []).find((s) =>
            s && s.slot >= 9 && s.slot <= 44 && s.count > 0 && s.name !== inputItem &&
            (explicitFuel ? s.name === explicitFuel : canAutoBurn(s.name)) &&
            helpers.catalog.fuelUnitsFor(s.name) > 0
          );
          if (refillFuel && inSlot && (!fuelSlot || (fuelSlot.name === 'bucket' && fuelSlot.count > 0))) {
            if (fuelSlot?.name === 'bucket' && fuelSlot.count > 0) {
              await mc.window({ action: 'quickMove', slot: 1, ...fenceArgs }).catch(() => {});
            }
            const refUnits = Math.max(0.25, helpers.catalog.fuelUnitsFor(refillFuel.name));
            const refQty = Math.min(refillFuel.count, Math.max(1, Math.ceil(remainingNeeded / refUnits)));
            const rMv = await mc.window({ action: 'move', from: helpers.playerWindowSlot(refillFuel, invStart), to: 1, count: refQty, ...fenceArgs });
            if (helpers.classifyReceipt(rMv).isUnknown) { unconfirmed = true; break; }
            if (helpers.confirmedOk(rMv)) { idleNoFuelPolls = 0; continue; }
          }
          earlyFailReason = 'no_fuel';
          break;
        }
        if (missingBagInput && !inSlot && collected < targetCount) {
          earlyFailReason = `missing_${inputItem}`;
          break;
        }

        if (!isLastPoll) {
          let delayMs = pollMs;
          if (params.pollMs === undefined || params.pollMs >= 250) {
            const cookProgress = Number(win.properties?.['2'] ?? win.properties?.cookProgress ?? 0);
            const cookTotal = Number(win.properties?.['3'] ?? win.properties?.cookTotal ?? 0) || (win.type === 'blast_furnace' || win.type === 'smoker' ? 100 : 200);
            const outCount = outSlot && isExpectedOutputItem(outSlot.name) ? (outSlot.count ?? 0) : 0;
            const itemsLeft = Math.max(1, remainingNeeded - outCount);
            const ticksToNext = Math.max(1, cookTotal - cookProgress);
            const ticksLeft = cookProgress > 0 || itemsLeft === 1
              ? ticksToNext + Math.max(0, itemsLeft - 1) * cookTotal
              : 0;
            if (ticksLeft > 0) {
              let estMs = ticksLeft * 50 + 100;
              if (liveBurn > 0 && !fuelSlot) estMs = Math.min(estMs, liveBurn * 50 + 100);
              delayMs = Math.max(250, Math.min(params.pollMs !== undefined ? Math.min(5000, params.pollMs) : 5000, estMs));
            } else if (liveBurn > 0 && !fuelSlot) {
              delayMs = Math.max(250, Math.min(5000, liveBurn * 50 + 100));
            }
          }
          await mc.wait({ durationMs: delayMs });
        }
      }
    }
  );

  if (unconfirmed || winRes.closeUnconfirmed || winRes.fatal || winRes.closeBlocked) {
    const reason = unconfirmed ? 'unconfirmed_effect' : winRes.closeReason ?? winRes.reason;
    const certainty = unconfirmed ? 'unknown' : winRes.closeEffects ?? winRes.effects ?? effects;
    const rec = reconcileInfo ?? { operation: params.wait === false ? 'smelt_load' : 'smelt', stationPos: furnacePos, dimension: snap?.dimension ?? null, item: expectedOutputItem ?? collectedItem, inputItem, targetCount, expectedDelta: Math.max(0, targetCount - collected) };
    return { ...await fail({ reason, effects: certainty, confirmed: collected, remaining: Math.max(0, targetCount - collected), snap }), ...smeltFields(), phase: 'reconcile_required', objective_complete: false, dimension: snap?.dimension ?? null, reconciliation: rec, unconfirmed: [rec] };
  }
  if (!winRes.ok) {
    const otherFurnace = ['furnace', 'blast_furnace', 'smoker'].includes(winRes.actualType);
    const reason = winRes.reason === 'incompatible_window_type' ? (otherFurnace ? 'incompatible_furnace' : 'invalid_station')
      : winRes.reason === 'window_open_failed' ? 'furnace_open_failed' : winRes.reason ?? 'furnace_open_failed';
    return fail({ reason, confirmed: 0, remaining: targetCount });
  }

  snap = await mc.observe({ what: 'state' });
  if (placedFurnaceItem && !unconfirmed && effects !== 'unknown' && typeof helpers.reclaimStation === 'function') {
    const rec = await helpers.reclaimStation(furnacePos, placedFurnaceItem, snap, {
      ctx, budget, keepStation: params.keepStation, wait: params.wait, furnaceEmpty,
    });
    if (rec?.snap) snap = rec.snap;
    if (rec?.effects === 'unknown') {
      return { ...await fail({ reason: rec.reason ?? 'unconfirmed_effect', effects: 'unknown', confirmed: collected, remaining: Math.max(0, targetCount - collected), snap }), ...smeltFields() };
    }
    if (rec?.effects === 'partial' && effects === 'confirmed') effects = 'partial';
  }
  if (windowMismatch) {
    return fail({ reason: 'window_mismatch', confirmed: collected, remaining: Math.max(0, targetCount - collected), decision: ['reopen_furnace_window'], snap });
  }
  if (loadedOnly && !earlyFailReason) {
    const remainingCount = Math.max(0, targetCount - collected);
    const itemsToCook = Math.max(0, Math.min(Math.max(0, targetCount - observedAlreadyReadyOut), loadedInputTotal));
    const ticksForItems = itemsToCook > 0
      ? Math.max(1, observedCookTicks - observedCookProgress) + Math.max(0, itemsToCook - 1) * observedCookTicks
      : 0;
    const fullCookMs = ticksForItems > 0 ? ticksForItems * 50 + 500 : 1000;
    const fuelLimitedMs = loadedFuelUnitsTotal > 0 && loadedFuelUnitsTotal < itemsToCook
      ? Math.ceil(loadedFuelUnitsTotal * observedCookTicks * 50) + 500
      : fullCookMs;
    const expectedReadyMs = Math.max(1000, Math.min(fullCookMs, fuelLimitedMs));
    return { ...helpers.buildReceipt({
      status: 'ok',
      playbook: 'produce',
      confirmed: collected,
      remaining: remainingCount,
      reason: 'smelt_loaded',
      stateSummary: helpers.summarizeState(snap),
    }), ...smeltFields(), phase: 'smelt_loaded', objective_complete: false, loaded: true, dimension: snap?.dimension ?? null, furnaceType: observedFurnaceType, inputItem, targetCount, loadedInput: loadedInputTotal, fuelUnits: Number(loadedFuelUnitsTotal.toFixed(2)), cookTicks: observedCookTicks, expectedReadyMs, effects };
  }
  if (earlyFailReason && collected === 0) {
    return fail({
      reason: earlyFailReason,
      confirmed: 0,
      remaining: targetCount,
      decision: (earlyFailReason === 'hopper_attached_furnace' || earlyFailReason === 'furnace_below_uncertain')
        ? ['choose_unhoppered_furnace', 'remove_hopper_below_furnace']
        : earlyFailReason === 'no_fuel'
          ? ['gather_coal_or_wood_fuel']
          : ['gather_smelt_input'],
      snap,
    });
  }
  return { ...helpers.buildReceipt({
    status: collected >= targetCount ? 'ok' : collected > 0 ? 'checkpoint' : 'escalate',
    playbook: 'produce',
    confirmed: collected,
    remaining: Math.max(0, targetCount - collected),
    ...(collected === 0
      ? { reason: earlyFailReason ?? 'smelt_incomplete', decision: ['wait_longer_or_add_fuel'] }
      : (collected < targetCount && earlyFailReason ? { reason: earlyFailReason } : {})),
    stateSummary: helpers.summarizeState(snap),
  }), ...smeltFields(), effects };
}
