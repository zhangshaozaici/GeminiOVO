const NF = new Set('air cave_air void_air water flowing_water lava flowing_lava fire soul_fire hopper chest trapped_chest barrel ender_chest shulker_box farmland dirt_path soul_sand honey_block ice packed_ice blue_ice glass snow cactus magma_block campfire soul_campfire rail torch wall_torch soul_torch lantern soul_lantern anvil chipped_anvil damaged_anvil enchanting_table brewing_stand cauldron composter lectern stonecutter grindstone bell respawn_anchor scaffolding moss_carpet'.split(' '));
const BF = /_(?:bed|door|trapdoor|slab|stairs|carpet|fence|fence_gate|wall|pane|pressure_plate|button|sign|hanging_sign|banner|shulker_box|leaves|rail|candle|glass|head|skull|coral|sapling|tulip|azalea)$/;
const DOOR_RE = /_(?:door|fence_gate)$/;
const isRep = (b) => Boolean(globalThis.__BLOCK_CLASSES?.REPLACEABLE_BLOCKS?.has(b));
const replaceableCell = (b, isAir) => Boolean(isAir(b) || isRep(b));
const safeFloor = (b) => Boolean(b && !NF.has(b) && !BF.test(b) && !isRep(b));
export const dependencyRecipes = (i, b) => globalThis.__CRAFT_CATALOG?.dependencyRecipes(i, b) ?? [];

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
    const amc = opts.mc ?? mc, b = floorPos(snap.pos), below = (c) => atY(c, c.y - 1);
    const overlaps = (c) => Boolean(snap.pos && c.y === b.y && Math.abs(snap.pos.x - (c.x + 0.5)) < 0.78 && Math.abs(snap.pos.z - (c.z + 0.5)) < 0.78);
    const card = (c, dy = 0, d = 1) => CARDINAL.map(([x, z]) => ({ x: c.x + x * d, y: c.y + dy, z: c.z + z * d }));
    const bmOf = async (ps) => new Map(((await amc.observe({ what: 'blocks', positions: ps.slice(0, 128) }))?.blocks ?? []).map((k) => [keyOf(k.pos), k]));
    const probe = async (cells) => {
      const bm = await bmOf([...new Map([...cells, ...cells.map(below), ...cells.flatMap((c) => card(c))].map((p) => [keyOf(p), p])).values()]);
      return cells
        .filter((c) => {
          const cl = bm.get(keyOf(c)), fl = bm.get(keyOf(below(c)));
          const flOk = fl ? (fl.state === 'known' && safeFloor(fl.block)) : (opts.tolerateMissingFloor === true && c.y <= b.y);
          return cl?.state === 'known' && replaceableCell(cl.block, core.isAir) && flOk && !card(c).some((n) => DOOR_RE.test(bm.get(keyOf(n))?.block ?? ''));
        })
        .sort((a, d) => Number(core.isAir(bm.get(keyOf(d))?.block)) - Number(core.isAir(bm.get(keyOf(a))?.block)) || Number(overlaps(a)) - Number(overlaps(d)));
    };
    let spots = await probe(card(b));
    if (!spots.length) spots = await probe([...card(b, 1), ...card(b, -1), ...[[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([x, z]) => ({ x: b.x + x, y: b.y, z: b.z + z })), ...card(b, 0, 2), ...card(b, 0, 3)]);
    if (!spots.length && opts.maxBreak !== 0 && opts.route !== 'safe' && core.bestPickaxeTier(snap) >= 1) {
      const hm = opts.ctx?.runtimeCtx?.policy?.home ?? opts.ctx?.runtimeCtx?.home ?? opts.home;
      if (!(hm && (!hm.dimension || !snap.dimension || hm.dimension === snap.dimension) && Math.hypot(b.x - hm.x, b.y - hm.y, b.z - hm.z) <= 24)) {
        const walls = card(b), bm = await bmOf([...new Map(walls.flatMap((w) => [w, below(w), atY(w, w.y + 1), ...card(w)]).map((p) => [keyOf(p), p])).values()]);
        for (const w of walls) {
          const cl = bm.get(keyOf(w)), fl = bm.get(keyOf(below(w))), up = bm.get(keyOf(atY(w, w.y + 1)));
          if (cl?.state !== 'known' || core.isAir(cl.block) || !safeFloor(cl.block) || /bedrock|obsidian|spawner|portal|sand|gravel|furnace|dispenser|dropper/.test(cl.block)) continue;
          if (fl?.state !== 'known' || !safeFloor(fl.block) || up?.state !== 'known' || /water|lava|sand|gravel|anvil/.test(up.block)) continue;
          if (card(w).some((n) => { const nb = bm.get(keyOf(n)); return nb?.state !== 'known' || /water|lava|chest|barrel|shulker|door|sign|portal/.test(nb.block); })) continue;
          const pk = core.bestPickaxeName(snap);
          if (pk) await amc.equip({ item: pk, destination: 'hand' }).catch(() => {});
          const dg = await amc.dig({ pos: w, expectedBlock: cl.block, requireDrops: false, autoApproach: true });
          if (classifyReceipt(dg).isUnknown) return { ok: false, ...mutationFailure(dg), fatal: true, snap };
          if (confirmedOk(dg)) { spots = [w]; break; }
        }
      }
    }
    if (!spots.length) return { ok: false, reason: item === 'crafting_table' ? 'no_table_spot' : 'no_station_spot', snap };
    const eq = await amc.equip({ item, destination: 'hand' });
    if (!confirmedOk(eq) || eq.equipped === false) return { ok: false, fatal: classifyReceipt(eq).isUnknown, ...mutationFailure(eq, 'equip_failed'), snap };
    let last = null;
    for (const spot of spots) {
      const placeAt = () => amc.use({ via: 'block', held: item, aim: { pos: below(spot), normal: core.UP }, want: { block: item }, autoApproach: true });
      let p = await placeAt();
      if (p?.reason === 'occupied_by_entity' && typeof amc.move === 'function') {
        const alt = spots.find((s) => keyOf(s) !== keyOf(spot) && !overlaps(s)) ?? { x: b.x * 2 - spot.x, y: b.y, z: b.z * 2 - spot.z };
        await amc.move({ pos: { x: alt.x + 0.5, y: alt.y, z: alt.z + 0.5 }, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2000 }).catch(() => {});
        p = await placeAt();
      }
      if (classifyReceipt(p).isUnknown) return { ok: false, ...mutationFailure(p), fatal: true, snap };
      if (confirmedOk(p)) return { ok: true, pos: spot, placed: true, snap: await amc.observe({ what: 'state' }) };
      last = p?.reason ?? 'table_place_failed';
      if (!classifyReceipt(p).isNotSent) break;
    }
    return { ok: false, reason: last ?? 'station_place_failed', snap };
  };

  const reclaimStation = async (pos, item, snapArg, o = {}) => {
    let snap = snapArg ?? null, eff = 'confirmed';
    const amc = o.mc ?? mc, rc = o.ctx?.runtimeCtx;
    const next = o.nextStepPlaybook ?? rc?.nextStepPlaybook ?? rc?.nextStep?.playbook ?? rc?.pipeline?.nextStep?.playbook ?? o.ctx?.nextStepPlaybook;
    const skip = () => ({ reclaimed: false, effects: 'confirmed', snap });
    if (!pos || !item || o.keepStation === true || next === 'produce' || o.budget?.nearLimit?.(2, 4) || !amc?.dig) return skip();
    const home = o.home ?? core.runtimePoint?.(o.ctx ?? {}, snap, 'home', 'baseAnchor', 'homeHint');
    if (home && ((snap?.pos && core.dist3(snap.pos, home) <= 24) || core.dist3(pos, home) <= 24)) return skip();
    const isF = item === 'furnace' || item === 'blast_furnace' || item === 'smoker';
    if (isF && (o.wait === false || o.furnaceEmpty !== true || core.bestPickaxeTier(snap) < 1)) return skip();
    const dug = await core.retryOnReflexPause(() => amc.dig({ pos, expectedBlock: item, requireDrops: isF, collect: true, autoApproach: true }));
    const dp = classifyReceipt(dug);
    if (dp.isUnknown) return { reclaimed: false, effects: 'unknown', reason: dug?.reason ?? 'unconfirmed_effect', snap };
    if (dp.isPartial) eff = 'partial';
    if (!dug?.broken) return { reclaimed: false, effects: eff, snap };
    const sw = core.sweepDrops ? await core.sweepDrops({ mc: amc, snap, origin: pos, radius: 6, match: item, maxMoves: 4 }) : null;
    if (sw?.snap) snap = sw.snap;
    const sp = classifyReceipt(sw);
    if (sp.isUnknown) return { reclaimed: false, effects: 'unknown', reason: sw?.reason ?? 'unconfirmed_effect', snap };
    if (sp.isPartial) eff = 'partial';
    if (amc.observe) snap = await amc.observe({ what: 'state' });
    return { reclaimed: true, effects: eff, snap };
  };

  return {
    dependencyRecipes,
    makeCraftPlan,
    placeStation,
    reclaimStation,
    runCraftWin,
  };
}
