export const META = Object.freeze({
  id: 'place',
  version: 1,
  description: 'Batch block placement, area lighting, gap repair, and portal ignition with server confirmation.',
});

const isReplaceable = (b) => Boolean(b && globalThis.__BLOCK_CLASSES?.REPLACEABLE_BLOCKS?.has(b));
const AIR_OR_FLUID_BLOCKS = new Set(['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava']);
const NATURAL_FILL = ['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'netherrack'];
const POCKET_GROUND = /^(?:grass_block|dirt|coarse_dirt|rooted_dirt|dirt_path|farmland|podzol|stone|cobblestone|cobbled_deepslate|deepslate|netherrack|sand|gravel)$/;
const BLOCK_TO_ITEM = { wall_torch: 'torch', soul_wall_torch: 'soul_torch', redstone_wall_torch: 'redstone_torch', redstone_wire: 'redstone', wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds', tripwire: 'string' };
const WALL_RE = /^(.+)_wall_(sign|hanging_sign|banner|head|skull|fan)$/;
const WALL_TORCH_RE = /^(.+)_wall_(torch|sign|hanging_sign|banner|head|skull|fan)$/;
const mvSafe = (mc, h, a) => h.retryOnReflexPause(() => mc.move({ route: 'safe', ...a }), { allowPartial: true });

function expandShapes(shapes, keyOf) {
  const seen = new Set(), out = [];
  const inOpening = (x, y, z, openings) => Array.isArray(openings) && openings.some((op) => op.pos
    ? (x === op.pos.x && y === op.pos.y && z === op.pos.z)
    : (x >= op.min.x && x <= op.max.x && y >= op.min.y && y <= op.max.y && z >= op.min.z && z <= op.max.z));
  for (const s of shapes) {
    const o = s.origin, sx = s.size.x, sy = s.type === 'floor' ? 1 : (s.size.y ?? 1), sz = s.size.z;
    const x1 = o.x + sx - 1, y1 = o.y + sy - 1, z1 = o.z + sz - 1;
    for (let y = o.y; y <= y1; y++) {
      for (let z = o.z; z <= z1; z++) {
        for (let x = o.x; x <= x1; x++) {
          const keep = s.type === 'box' || s.type === 'floor'
            || (s.type === 'wall' ? (x === o.x || x === x1 || z === o.z || z === z1)
              : (x === o.x || x === x1 || y === o.y || y === y1 || z === o.z || z === z1));
          if (!keep || inOpening(x, y, z, s.openings)) continue;
          const pos = { x, y, z }, k = keyOf(pos);
          if (seen.has(k)) continue;
          seen.add(k);
          out.push({ pos, ...(s.block && { block: s.block }), ...(s.item && { item: s.item }), ...(s.posture && { posture: s.posture }) });
        }
      }
    }
  }
  return out;
}

async function terraform(params, { mc, helpers, budget }, mode) {
  const { boxFrom, columns, boxWithin, padColumn, atY, isAir, confirmedOk, mutationFailure, classifyReceipt, retryOnReflexPause } = helpers;
  const clearList = mode === 'clear' && Array.isArray(params.cells) && params.cells.length > 0 ? params.cells.map((c) => ({ pos: helpers.floorPos(c.pos ?? c), block: c.block })) : null;
  const bounds = clearList ? { min: clearList[0].pos, max: clearList[0].pos } : (params.box ?? boxFrom(params.origin, params.size));
  const targetY = params.targetY ?? bounds.min.y, top = mode === 'level' ? Math.max(targetY + 2, bounds.max.y) : bounds.max.y;
  const min = atY(bounds.min, mode === 'level' ? Math.max(-64, bounds.min.y - 1) : bounds.min.y), max = atY(bounds.max, top);
  const autoApproach = params.autoApproach !== false, collectClear = params.collect === true;
  let cleared = 0, filled = 0, remaining = 1, certainty = 'confirmed';
  const track = (r) => { const s = classifyReceipt(r); if (s.isPartial) certainty = 'partial'; return s; };
  const finish = (reason = null, blockedCell = null, effects = certainty) => ({
    status: reason ? (['budget_slice', 'paused_by_reflex'].includes(reason) ? 'checkpoint' : 'escalate') : 'ok', playbook: 'place', mode,
    ...(!clearList && { box: bounds }), ...(mode === 'level' && { targetY }), cleared, filled, placed: filled, confirmed: cleared + filled, remaining, effects,
    ...(reason ? { reason, ...(blockedCell && { blockedCell }) } : (!cleared && !filled && { reason: 'already_satisfied' })),
  });
  const failedWrite = (r, fb, pos) => { const e = mutationFailure(r, fb); return finish(e.reason, pos, e.effects); };
  let snap = await mc.observe({ what: 'state' }), grid = null;
  const clear = [], fill = [], clearExp = new Map();
  if (clearList) {
    if (autoApproach && helpers.dist3(snap.pos, clearList[0].pos) > 44) {
      const mv = await mvSafe(mc, helpers, { near: clearList[0].pos, range: 4 });
      if (track(mv).isUnknown || !mv?.reached) return failedWrite(mv, 'no_path');
      snap = await mc.observe({ what: 'state' });
    }
    const liveMap = await helpers.readBlocks(clearList.map((e) => e.pos).filter((p) => helpers.dist3(snap.pos, p) <= 46));
    for (const e of clearList) {
      const k = helpers.keyOf(e.pos), b = liveMap.get(k);
      if (b?.state === 'known' && AIR_OR_FLUID_BLOCKS.has(b.block)) continue;
      if (b?.state === 'known' && e.block && b.block !== e.block) continue;
      clear.push(e.pos);
      if (b?.state === 'known' && b.block) clearExp.set(k, b.block);
      else if (e.block) clearExp.set(k, e.block);
    }
  } else {
    if (!boxWithin(snap.pos, min, max) && autoApproach) {
      const mv = await mvSafe(mc, helpers, { near: helpers.floorPos({ x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: (min.z + max.z) / 2 }), range: 4 });
      if (track(mv).isUnknown || !mv?.reached) return failedWrite(mv, 'no_path');
      snap = await mc.observe({ what: 'state' });
    }
    if (!boxWithin(snap.pos, min, max)) return finish('region_out_of_range');
    grid = helpers.decodeBox(await mc.observe({ what: 'box', min, max, includeProps: true }));
    const isFillable = (b) => isAir(b) || b === 'water' || b === 'flowing_water';
    for (const column of columns(bounds)) {
      if (mode === 'level') {
        const d = padColumn(grid, atY(column, targetY), bounds.min.y, top);
        if (!d) return finish('unsuitable_pad_column', atY(column, targetY));
        clear.push(...d.clear); fill.push(...d.fill); continue;
      }
      for (let y = bounds.min.y; y <= top; y++) {
        const p = atY(column, y), b = grid.at(p.x, p.y, p.z);
        if (!b || ['unloaded', 'uncertain', 'unknown'].includes(b)) return finish('unobserved_terrain', p);
        if (mode === 'fill' && isFillable(b)) fill.push(p);
        if (mode === 'fill' && (b === 'lava' || b === 'flowing_lava')) return finish('lava_in_fill_region', p);
        if (mode === 'clear' && !isAir(b)) { if (AIR_OR_FLUID_BLOCKS.has(b)) return finish('fluid_requires_fill', p); clear.push(p); }
      }
    }
  }
  clear.sort((a, b) => b.y - a.y); fill.sort((a, b) => a.y - b.y); remaining = clear.length + fill.length;
  const allowedFill = params.item || params.block ? [params.item ?? params.block] : NATURAL_FILL, stock = { ...snap.inventory };
  if (fill.length && !allowedFill.some((i) => stock[i] > 0)) return finish('missing_fill_blocks');
  for (const pos of clear) {
    if (budget?.nearLimit?.(4, 4)) return finish('budget_slice');
    const feet = helpers.floorPos(snap.pos);
    if (feet.x === pos.x && feet.z === pos.z && feet.y === pos.y + 1) {
      const mv = await mvSafe(mc, helpers, { awayFrom: pos, distance: 2 });
      if (track(mv).isUnknown || !mv?.reached) return failedWrite(mv, 'no_safe_clear_stance', pos);
      snap = { ...snap, pos: mv.pos };
    }
    const exp = grid ? grid.at(pos.x, pos.y, pos.z) : clearExp.get(helpers.keyOf(pos));
    const dug = await retryOnReflexPause(() => mc.dig({ pos, ...(exp && { expectedBlock: exp }), collect: collectClear, autoApproach }));
    if (track(dug).isUnknown || (!dug?.broken && dug?.reason !== 'air')) return failedWrite(dug, 'clear_failed', pos);
    if (dug.playerPos) snap = { ...snap, pos: dug.playerPos };
    cleared++; remaining--;
  }
  const hand = helpers.handUse();
  for (const pos of fill) {
    if (budget?.nearLimit?.(3, 4)) return finish('budget_slice');
    const item = allowedFill.find((i) => stock[i] > 0);
    if (!item) return finish('missing_fill_blocks', pos);
    let used = await hand.use({ via: 'block', held: item, aim: { pos }, want: { block: params.block ?? item }, autoApproach }), proof = track(used);
    if (used?.reason === 'occupied_by_entity' && autoApproach && proof.isNotSent && typeof mc.move === 'function') {
      const mv = await mvSafe(mc, helpers, { awayFrom: pos, distance: 2, maxBreak: 0, maxPlace: 0, timeoutMs: 5000 });
      if (track(mv).isUnknown) return failedWrite(mv, 'fill_failed', pos);
      if (mv?.pos) snap = { ...snap, pos: mv.pos };
      if (mv?.reached) { used = await hand.use({ via: 'block', held: item, aim: { pos }, want: { block: params.block ?? item }, autoApproach }); proof = track(used); }
    }
    if (!confirmedOk(used) && !(proof.isPartial && (await helpers.readBlocks([pos])).get(helpers.keyOf(pos))?.block === (params.block ?? item))) return failedWrite(used, 'fill_failed', pos);
    stock[item]--; filled++; remaining--;
  }
  return finish();
}

async function transferFluid(params, { mc, helpers: h, budget }) {
  const { atY, keyOf, isAir, isSource, confirmedOk, mutationFailure, classifyReceipt, readBlocks, countItem, retryOnReflexPause: rrp } = h;
  const action = params.action ?? 'place', fluid = params.fluid ?? 'water', origin = params.pos ?? params.origin;
  const inf = action === 'infinite_water', scoop = action === 'scoop', autoApproach = params.autoApproach !== false;
  const cells = inf ? [origin, { ...origin, x: origin.x + 1 }, { ...origin, z: origin.z + 1 }, { ...origin, x: origin.x + 1, z: origin.z + 1 }] : [origin];
  const full = `${fluid}_bucket`, from = scoop ? 'bucket' : full, to = scoop ? full : 'bucket';
  let snap = await mc.observe({ what: 'state' }), sc = [], poured = 0, scooped = 0, excavated = 0, cert = 'confirmed';
  const track = (r) => { const pr = classifyReceipt(r); if (pr.isPartial) cert = 'partial'; return pr; };
  const fin = (reason = null, effects = cert) => ({
    status: reason ? (reason === 'paused_by_reflex' ? 'checkpoint' : 'escalate') : 'ok', playbook: 'place', mode: 'fluid', fluid, action, fluidPos: origin,
    ...(fluid === 'water' && !scoop && sc.length > 0 && { waterPos: sc[0] }), sourceCells: sc, poured, scooped, excavated,
    confirmed: scoop ? scooped : sc.length, placed: poured, remaining: scoop ? 1 - scooped : cells.length - sc.length, effects,
    ...(reason ? { reason } : (!scooped && !poured && { reason: 'already_satisfied' })),
  });
  const fw = (r, fb) => { const e = mutationFailure(r, fb); return fin(e.reason, e.effects); };
  if (!scoop && fluid === 'water' && (snap.ultrawarm === true || /^(?:minecraft:)?(?:the_)?nether$/.test(snap.dimension ?? ''))) return fin('water_evaporates');
  if (h.dist3(snap.pos, origin) > 43) {
    if (!autoApproach) return fin('region_out_of_range');
    const mv = await mvSafe(mc, h, { near: origin, range: 3 });
    if (track(mv).isUnknown || !mv?.reached) return fw(mv, 'no_path');
    snap = await mc.observe({ what: 'state' });
  }
  const bottoms = inf ? cells.map((p) => atY(p, p.y - 1)) : [];
  let blocks = await readBlocks([...cells, ...bottoms]);
  const sources = () => cells.filter((p) => isSource(blocks.get(keyOf(p)), fluid));
  if (!scoop) sc = sources();
  if (scoop && !sources().length) return fin('not_fluid_source');
  if (!scoop && sc.length === cells.length) return fin();
  if (inf && bottoms.some((p) => { const b = blocks.get(keyOf(p)); return b?.state !== 'known' || isAir(b.block) || (AIR_OR_FLUID_BLOCKS.has(b.block) && !isSource(b)); })) return fin('pool_needs_support');
  const hasS = (p) => sc.some((c) => keyOf(c) === keyOf(p));
  const targets = inf ? [[cells[0], cells[3]], [cells[1], cells[2]]].map((d) => d.filter((p) => !hasS(p))).sort((a, b) => a.length - b.length)[0] : cells;
  if (countItem(snap, from) < targets.length) return fin(`missing_${from}`);
  if (!scoop) {
    for (const pos of cells) {
      if (hasS(pos)) continue;
      const b = blocks.get(keyOf(pos));
      if (b?.state !== 'known') return fin('unobserved_fluid_cell');
      if (isAir(b.block) || b.block === fluid || b.block === `flowing_${fluid}`) continue;
      if (!params.excavate || !POCKET_GROUND.test(b.block)) return fin('fluid_cell_occupied');
    }
    for (const pos of cells) {
      if (!POCKET_GROUND.test(blocks.get(keyOf(pos))?.block)) continue;
      if (budget?.nearLimit?.(4, 6)) return fin('budget_slice');
      const f = h.floorPos(snap.pos);
      if (f.x === pos.x && f.z === pos.z && f.y === pos.y + 1) {
        if (!autoApproach) return fin('occupied_fluid_cell');
        const mv = await mvSafe(mc, h, { awayFrom: pos, distance: 2 });
        if (track(mv).isUnknown || !mv?.reached) return fw(mv, 'no_safe_clear_stance');
        snap = { ...snap, pos: mv.pos };
      }
      const dug = await rrp(() => mc.dig({ pos, expectedBlock: blocks.get(keyOf(pos)).block, collect: false, autoApproach }));
      if (track(dug).isUnknown || !dug?.broken) return fw(dug, 'excavate_failed');
      if (dug.playerPos) snap = { ...snap, pos: dug.playerPos };
      excavated++;
    }
  }
  for (const pos of targets) {
    if (budget?.nearLimit?.(3, 5)) return fin('budget_slice');
    const eq = await mc.equip({ item: from, destination: 'hand' });
    if (track(eq).isUnknown || !confirmedOk(eq) || eq.equipped === false) return fw(eq, 'equip_failed');
    const used = await rrp(() => mc.use({ via: 'held', held: from, aim: { fluidSource: pos }, autoApproach })), pr = track(used);
    if (!confirmedOk(used) && !(pr.isPartial && !pr.isNotSent)) return fw(used, 'bucket_use_failed');
    const mw = pr.isPartial ? 'partial' : 'unknown', after = await mc.observe({ what: 'state' });
    if (countItem(after, from) >= countItem(snap, from) || countItem(after, to) <= countItem(snap, to)) return fin('bucket_exchange_not_verified', mw);
    snap = after; blocks = await readBlocks(cells);
    if (scoop) {
      const rem = used.observed?.changedBlocks?.some((b) => keyOf(b.pos) === keyOf(pos) && isAir(b.afterState)), live = blocks.get(keyOf(pos));
      if (!rem && (live?.state !== 'known' || isSource(live, fluid))) return fin('fluid_source_not_verified', mw);
      scooped++;
    } else { sc = sources(); if (!hasS(pos)) return fin('fluid_source_not_verified', mw); poured++; }
  }
  for (let i = 0; inf && sc.length < cells.length && i < 3; i++) { await mc.wait({ durationMs: 350 }); blocks = await readBlocks(cells); sc = sources(); }
  return fin(!scoop && sc.length < cells.length ? 'infinite_source_incomplete' : null);
}

function propsMatch(wantProps, liveProps) {
  if (!wantProps || typeof wantProps !== 'object') return true;
  for (const [k, v] of Object.entries(wantProps)) {
    if (liveProps?.[k] !== v) return false;
  }
  return true;
}

export async function run(params = {}, /** @type {any} */ ctx = {}) {
  const { mc, helpers, budget } = ctx;
  const fail = (opts = {}) => helpers.failReceipt({ playbook: 'place', ...opts });
  const mode = params.mode ?? (params.ignite ? 'ignite' : 'build');
  if (mode === 'fluid') return transferFluid(params, ctx);
  if (mode === 'level' || mode === 'clear' || mode === 'fill') return terraform(params, ctx, mode);
  const isLightMode = mode === 'light';
  const isRepairMode = mode === 'repair';
  const isIgniteMode = mode === 'ignite';

  const defaultItem = params.item ?? params.block ?? (isLightMode ? 'torch' : undefined);
  const defaultBlock = params.block ?? params.item ?? (isLightMode ? 'torch' : undefined);
  const defaultPosture = params.posture;
  const autoClear = params.clearBeforePlace !== false;
  const replaceMismatched = params.replaceMismatched === true;
  const autoApproach = params.autoApproach !== false;

  let snap = await mc.observe({ what: 'state' });
  let cells = Array.isArray(params.cells)
    ? params.cells
    : Array.isArray(params.shapes)
      ? expandShapes(params.shapes, helpers.keyOf)
      : (params.pos ? [{ pos: params.pos, normal: params.normal, want: params.want, block: params.block, item: params.item }] : []);

  let autoLit = false;
  if (isLightMode && !cells.length) {
    const lr = Math.max(2, Math.min(16, params.radius ?? 12)), base = helpers.floorPos(snap?.pos ?? { x: 0, y: 64, z: 0 });
    const tPos = (typeof mc.find === 'function' ? await mc.find({ kind: 'blocks', names: ['torch', 'wall_torch', 'soul_torch', 'soul_wall_torch'], radius: Math.min(96, lr + 6), limit: 64 }).catch(() => []) : []).map((t) => t?.pos).filter(Boolean);
    const br = Math.min(8, lr), box = await mc.observe({ what: 'box', min: { x: base.x - br, y: Math.max(-64, base.y - 3), z: base.z - br }, max: { x: base.x + br, y: Math.min(319, base.y + 4), z: base.z + br } }).catch(() => null);
    if (box?.min && box.max && Array.isArray(box.palette) && Array.isArray(box.rle)) {
      const g = helpers.decodeBox(box), cands = [];
      const badF = /(?:slab|stairs|ice|leaves|rail|chest|farmland|glass|carpet|fence|wall|pane|door|trapdoor|gate|bed|snow|pressure_plate|button|sign|banner|hopper|cauldron|composter|anvil|enchanting_table|brewing_stand|campfire|lantern|torch|candle|dirt_path|soul_sand|honey_block)/;
      for (let y = g.min.y + 1; y <= g.max.y; y++) for (let z = g.min.z; z <= g.max.z; z++) for (let x = g.min.x; x <= g.max.x; x++) {
        if (!g.isAirLike(x, y, z)) continue;
        if (snap.env?.light > 7 && Array.from({ length: g.max.y - y }, (_, i) => y + i + 1).every((h) => g.isAirLike(x, h, z))) continue;
        const fl = g.at(x, y - 1, z);
        if (!fl || fl === 'unloaded' || fl === 'uncertain' || g.isPassable(x, y - 1, z) || g.isHazard(x, y - 1, z) || badF.test(fl)) continue;
        const p = { x, y, z };
        if (helpers.dist3(base, p) <= lr) cands.push(p);
      }
      cands.sort((a, b) => helpers.dist3(base, a) - helpers.dist3(base, b));
      const chosen = [], cap = Math.max(1, Math.min(16, (snap?.inventory ? helpers.countItem(snap, defaultItem) : 16) || 16));
      for (const p of cands) {
        if (chosen.length >= cap) break;
        if (tPos.some((q) => helpers.dist3(q, p) < 6) || chosen.some((q) => helpers.dist3(q, p) < 6)) continue;
        chosen.push(p);
      }
      if (!chosen.length) autoLit = true;
      else cells = chosen.map((pos) => ({ pos, normal: helpers.UP, item: defaultItem, block: defaultBlock }));
    }
  }

  let confirmed = 0;
  let alreadySatisfied = 0;
  const remaining = [], dynamicScaffolds = [], blocked = [];
  let lastReason = null, effects = 'confirmed';

  const blockToItemName = (blk) => {
    if (!blk) return blk;
    if (BLOCK_TO_ITEM[blk]) return BLOCK_TO_ITEM[blk];
    const wm = blk.match(WALL_RE);
    return wm ? `${wm[1]}_${wm[2]}` : blk;
  };
  const normalizeCell = (entry) => {
    const p = entry.pos ?? entry, posture = entry.posture !== undefined ? entry.posture : defaultPosture;
    const blockName = entry.want?.block ?? entry.block ?? entry.item ?? defaultBlock;
    const itemName = entry.item ?? (entry.block ? blockToItemName(entry.block) : (entry.want?.block ? blockToItemName(entry.want.block) : defaultItem));
    return { pos: helpers.floorPos(p), normal: entry.normal ?? params.normal, want: entry.want ?? null, item: itemName, block: blockName, ...(posture !== undefined && { posture }) };
  };

  const willIgnite = Boolean(params.ignite || isIgniteMode || Array.isArray(params.portalFrame));

  if (cells.length === 0 && !willIgnite) {
    if (autoLit) {
      return helpers.buildReceipt({
        status: 'ok',
        playbook: 'place',
        confirmed: 0,
        remaining: 0,
        reason: 'already_satisfied',
        stateSummary: helpers.summarizeState(snap),
      });
    }
    return fail({ confirmed: 0, remaining: 1, reason: isRepairMode ? 'missing_repair_cells' : 'missing_cells', decision: ['provide_target_cells'], snap });
  }

  if (cells.length > 0 && !(isIgniteMode && !cells.some((c) => c.want?.block || c.block))) {
    const normalized = cells.map(normalizeCell);
    if (mode === 'build' && normalized.length > 1) normalized.sort((a, b) => a.pos.y - b.pos.y);
    for (let a = 0; a < normalized.length; a++) {
      const ca = normalized[a];
      if ((ca.block !== 'chest' && ca.block !== 'trapped_chest') || ca.want?.props?.type === 'single' || ca.want?.props?.facing) continue;
      for (let b = a + 1; b < normalized.length; b++) {
        const cb = normalized[b];
        if (cb.block !== ca.block || cb.want?.props?.type === 'single' || cb.want?.props?.facing) continue;
        const dx = cb.pos.x - ca.pos.x, dy = cb.pos.y - ca.pos.y, dz = cb.pos.z - ca.pos.z;
        if (dy !== 0 || Math.abs(dx) + Math.abs(dz) !== 1) continue;
        const facing = dx !== 0
          ? ((snap?.pos?.z ?? ca.pos.z) < ca.pos.z + 0.5 ? 'north' : 'south')
          : ((snap?.pos?.x ?? ca.pos.x) < ca.pos.x + 0.5 ? 'west' : 'east');
        ca.want = { ...(ca.want ?? {}), block: ca.block, props: { ...(ca.want?.props ?? {}), facing } };
        cb.want = { ...(cb.want ?? {}), block: cb.block, props: { ...(cb.want?.props ?? {}), facing } };
        break;
      }
    }
    const keyOf = helpers.keyOf;
    const matchesBlockName = (wantBlock, actualBlock) => {
      if (!wantBlock || !actualBlock) return false;
      if (wantBlock === actualBlock || actualBlock === `wall_${wantBlock}`) return true;
      const m = actualBlock.match(WALL_TORCH_RE);
      return Boolean(m && `${m[1]}_${m[2]}` === wantBlock);
    };
    const isSatisfied = (cell, block) => block?.state === 'known' && matchesBlockName(cell.block, block.block) &&
      propsMatch(cell.want?.props, block.properties ?? block.props);
    const observed = await helpers.readBlocks(normalized.filter((cell) => helpers.dist3(snap.pos, cell.pos) <= 46).map((cell) => cell.pos));
    const hand = helpers.handUse(snap.equipment?.hand);
    const targetCellKeys = new Set(normalized.map((c) => keyOf(c.pos)));
    let covered = new Set();
    const track = (r) => { const p = helpers.classifyReceipt(r); if (p.isPartial) effects = 'partial'; return p; };
    const withDyn = (o) => (dynamicScaffolds.length ? { ...o, dynamicScaffolds } : o);
    const failed = (r) => fail(withDyn({ ...helpers.mutationFailure(r), confirmed, remaining: normalized.length - confirmed, snap }));
    const goToWork = async (list, idx, one = false) => {
      const first = list[idx].pos, picked = one ? [list[idx]] : [];
      if (!one) {
        const seen = new Set();
        for (const c of list) {
          if (picked.length >= 32) break;
          const k = keyOf(c.pos);
          if (seen.has(k) || isSatisfied(c, observed.get(k)) || helpers.dist3(c.pos, first) > 6) continue;
          seen.add(k); picked.push(c);
        }
      }
      const targets = picked.map((c) => c.pos);
      const specs = picked.map((c) => (c.block ? { block: c.block, ...(c.want?.props ? { props: c.want.props } : {}) } : null));
      const workArg = { op: 'place', targets, specs };
      let res = await mvSafe(mc, helpers, { work: workArg, maxBreak: 0, maxPlace: 0, timeoutMs: 8000 });
      if (!res?.reached && res?.reason === 'no_path' && typeof helpers.moveSafeOrThroughDoor === 'function' && helpers.dist3(snap.pos, first) > 4.5) {
        const ap = await helpers.moveSafeOrThroughDoor(first, { near: first, range: 3.5, snap });
        if (track(ap).isUnknown) return ap;
        if (ap?.pos) snap = { ...snap, pos: ap.pos };
        if (ap?.reached) res = await mvSafe(mc, helpers, { work: workArg, maxBreak: 0, maxPlace: 0, timeoutMs: 8000 });
      }
      covered = res?.reached ? helpers.workCoverage(res, res.coveredIds ? [] : targets) : new Set();
      if (res?.pos) snap = { ...snap, pos: res.pos };
      return res;
    };
    const tryTempStep = async (tp) => {
      if (mode !== 'build' || !autoApproach || !snap?.pos || tp.y < snap.pos.y + 3) return { ok: false };
      const inv = snap.inventory, mat = Array.isArray(inv)
        ? NATURAL_FILL.find((m) => inv.some((it) => it?.name === m && (it.count ?? 1) > 0))
        : (inv && typeof inv === 'object' ? NATURAL_FILL.find((m) => (inv[m] ?? 0) > 0) : null);
      if (!mat) return { ok: false };
      const fx = Math.floor(snap.pos.x), fy = Math.floor(snap.pos.y), fz = Math.floor(snap.pos.z);
      const sp = { x: fx + Math.sign(tp.x - fx), y: fy, z: fz + Math.sign(tp.z - fz) }, sk = keyOf(sp);
      if (targetCellKeys.has(sk) || (sp.x === fx && sp.z === fz)) return { ok: false };
      const sup = { x: sp.x, y: sp.y - 1, z: sp.z }, obs = await helpers.readBlocks([sp, sup]);
      const lv = obs.get(sk), sb = obs.get(keyOf(sup));
      if (lv?.state !== 'known' || !AIR_OR_FLUID_BLOCKS.has(lv.block) || sb?.state !== 'known' || AIR_OR_FLUID_BLOCKS.has(sb.block)) return { ok: false };
      const r = await hand.use({ via: 'block', held: mat, aim: { pos: sp }, want: { block: mat }, autoApproach: false });
      const rp = track(r);
      if (rp.isUnknown) return { ok: false, unknown: r };
      if (rp.isReflexPause) return { ok: false, reflex: r };
      if (!helpers.confirmedOk(r)) return { ok: false };
      if (!Array.isArray(inv) && inv && typeof inv === 'object' && typeof inv[mat] === 'number') inv[mat] = Math.max(0, inv[mat] - 1);
      dynamicScaffolds.push({ pos: sp, block: mat });
      return { ok: true };
    };
    const belowKey = (p) => keyOf({ x: p.x, y: p.y - 1, z: p.z });
    const pushRest = (list, head) => remaining.push(...(head ? [head] : []), ...list.filter((c) => !isSatisfied(c, observed.get(keyOf(c.pos)))).map((c) => c.pos));

    let queue = normalized;
    let lastProgressAt = Date.now();
    const maxRounds = mode === 'build' ? 3 : 1;
    for (let round = 0; round < maxRounds && queue.length > 0; round++) {
      const nextQueue = [], pending = [...queue].sort((a, b) => a.pos.y - b.pos.y), failedCells = new Set();
      let roundPlaced = 0, stopRetries = false;
      remaining.length = 0;
      while (pending.length > 0) {
        let pickIdx = -1;
        if (covered.size > 0) {
          for (let j = 0; j < pending.length; j++) {
            const c = pending[j];
            if (covered.has(keyOf(c.pos)) && !failedCells.has(belowKey(c.pos))) { pickIdx = j; break; }
          }
        }
        if (pickIdx < 0) {
          let bestDist = Infinity;
          const minY = pending[0].pos.y;
          for (let j = 0; j < pending.length; j++) {
            const c = pending[j];
            if (c.pos.y > minY) break;
            if (failedCells.has(belowKey(c.pos))) continue;
            if (!autoApproach) { pickIdx = j; break; }
            const d = snap?.pos ? helpers.dist3(snap.pos, c.pos) : 0;
            if (d < bestDist) { bestDist = d; pickIdx = j; }
          }
          if (pickIdx < 0) pickIdx = 0;
        }
        const cell = pending.splice(pickIdx, 1)[0], key = keyOf(cell.pos);
        let live = observed.get(key);
        if (isSatisfied(cell, live)) { alreadySatisfied++; confirmed++; continue; }
        const defer = (r) => {
          if (r) { lastReason = r; if (blocked.length < 2) blocked.push({ pos: cell.pos, reason: r }); }
          remaining.push(cell.pos); nextQueue.push(cell); failedCells.add(key);
        };
        if (failedCells.has(belowKey(cell.pos))) { defer(); continue; }
        if (budget?.nearLimit?.(6, 12)) {
          lastReason = 'budget_slice';
          pushRest(pending, cell.pos);
          stopRetries = true;
          break;
        }
        if (roundPlaced === 0 && failedCells.size > 0 && Date.now() - lastProgressAt >= 5000) { lastReason ??= 'no_progress_5s'; pushRest(pending, cell.pos); stopRetries = true; break; }
        if (autoApproach && helpers.dist3(snap.pos, cell.pos) > 46) {
          const mv = await helpers.moveSegmented(cell.pos, { near: cell.pos, range: 3.8, route: 'wilderness', snap });
          if (track(mv).isUnknown) return failed(mv);
          if (mv?.pos) snap = { ...snap, pos: mv.pos };
          if (helpers.dist3(snap.pos, cell.pos) > 46) { remaining.push(cell.pos); nextQueue.push(cell); failedCells.add(key); lastReason = mv?.reason ?? 'out_of_reach'; continue; }
          live = (await helpers.readBlocks([cell.pos])).get(key);
          if (isSatisfied(cell, live)) { alreadySatisfied++; confirmed++; continue; }
        }

        const liveName = live?.state === 'known' ? live.block : null;
        const soft = isReplaceable(liveName) && (autoClear || isRepairMode);
        const occupied = liveName && !AIR_OR_FLUID_BLOCKS.has(liveName) && !isReplaceable(liveName);
        const wrongBlock = cell.block && !matchesBlockName(cell.block, liveName);
        const wrongProps = !wrongBlock && occupied && cell.block && !isSatisfied(cell, live);
        const slabMerge = cell.block?.endsWith('_slab') && cell.want?.props?.type === 'double' && liveName === cell.block;
        if ((wrongProps || (occupied && wrongBlock && !slabMerge)) && !replaceMismatched) {
          lastReason = wrongProps ? 'property_mismatch' : 'block_mismatch';
          remaining.push(cell.pos);
          continue;
        }
        if (soft || (replaceMismatched && occupied && (wrongBlock || wrongProps))) {
          const dug = await helpers.retryOnReflexPause(() =>
            mc.dig({ pos: cell.pos, expectedBlock: liveName, collect: false, autoApproach }));
          if (track(dug).isUnknown) return failed(dug);
          if (!dug?.broken && dug?.reason !== 'air') { remaining.push(cell.pos); nextQueue.push(cell); failedCells.add(key); lastReason = dug?.reason ?? 'clear_failed'; continue; }
          if (dug.playerPos) snap = { ...snap, pos: dug.playerPos };
          covered.clear();
          hand.reset();
        }
        if (autoClear && cell.block?.endsWith('_door') && helpers.dist3(snap.pos, cell.pos) <= 45) {
          const up = { x: cell.pos.x, y: cell.pos.y + 1, z: cell.pos.z }, ul = (await helpers.readBlocks([up])).get(keyOf(up));
          if (ul?.state === 'known' && isReplaceable(ul.block)) {
            const du = await helpers.retryOnReflexPause(() => mc.dig({ pos: up, expectedBlock: ul.block, collect: false, autoApproach }));
            if (track(du).isUnknown) return failed(du);
            if (!du?.broken && du?.reason !== 'air') { remaining.push(cell.pos); nextQueue.push(cell); failedCells.add(key); lastReason = du?.reason ?? 'clear_failed'; continue; }
            covered.clear(); hand.reset();
          }
        }

        const aim = cell.normal
          ? { pos: { x: cell.pos.x - cell.normal.x, y: cell.pos.y - cell.normal.y, z: cell.pos.z - cell.normal.z }, normal: cell.normal }
          : { pos: cell.pos };
        const want = cell.want ?? (cell.block && { block: cell.block });
        const use = (allowApproach) => {
          const args = { via: 'block', ...(cell.item && { held: cell.item }), ...(cell.posture && { posture: cell.posture }),
            aim, ...(want && { want }), autoApproach: allowApproach };
          return cell.item ? hand.use(args) : helpers.retryOnReflexPause(() => mc.use(args));
        };
        const workList = [cell, ...pending];
        const needsMove = autoApproach && typeof mc.move === 'function' && !covered.has(key) && (helpers.dist3(snap.pos, cell.pos) > 4.2 || (ctx.tactical && pending.length > 0));
        if (needsMove) {
          let mv = await goToWork(workList, 0);
          let proof = track(mv);
          if (proof.isUnknown) return failed(mv);
          if (proof.isReflexPause) {
            lastReason = 'paused_by_reflex';
            pushRest(pending, cell.pos);
            stopRetries = true;
            break;
          }
          if (!covered.has(key) && covered.size) {
            const cov = (p) => covered.has(keyOf(p.pos)) && p.pos.y <= cell.pos.y;
            if (pending.some(cov)) { pending.sort((a, b) => Number(cov(b)) - Number(cov(a))); defer(); continue; }
          }
          if (!covered.has(key)) {
            const ts = await tryTempStep(cell.pos);
            if (ts.unknown) return failed(ts.unknown);
            if (ts.reflex) { lastReason = 'paused_by_reflex'; pushRest(pending, cell.pos); stopRetries = true; break; }
            if (ts.ok) {
              mv = await goToWork(workList, 0, true);
              proof = track(mv);
              if (proof.isUnknown) return failed(mv);
              if (proof.isReflexPause) { lastReason = 'paused_by_reflex'; pushRest(pending, cell.pos); stopRetries = true; break; }
            }
          }
          if (!covered.has(key)) { defer(mv?.reason ?? 'no_stance'); continue; }
        }
        let res = await use(autoApproach && !covered.has(key)), proof = track(res);
        if (proof.isUnknown) return failed(res);
        if (res?.playerPos) snap = { ...snap, pos: res.playerPos };
        const occupiedByEntity = res?.reason === 'occupied_by_entity';
        const reachMiss = ['out_of_reach', 'no_stance'].includes(res?.reason);
        if (reachMiss) covered.delete(key);
        if (autoApproach && proof.isNotSent && !proof.isReflexPause && typeof mc.move === 'function' &&
            (occupiedByEntity || (reachMiss && !needsMove))) {
          if (reachMiss) covered.clear();
          let mv = occupiedByEntity
            ? await mvSafe(mc, helpers, { awayFrom: cell.pos, distance: 2, maxBreak: 0, maxPlace: 0, timeoutMs: 5000 })
            : await goToWork(workList, 0, true);
          let moveProof = track(mv);
          if (moveProof.isUnknown) return failed(mv);
          if (!occupiedByEntity && !covered.has(key)) {
            const ts = await tryTempStep(cell.pos);
            if (ts.unknown) return failed(ts.unknown);
            if (ts.reflex) { res = ts.reflex; proof = track(res); }
            else if (ts.ok) {
              mv = await goToWork(workList, 0, true);
              moveProof = track(mv);
              if (moveProof.isUnknown) return failed(mv);
            }
          }
          if (moveProof.isReflexPause) { res = mv; proof = moveProof; }
          else if (mv?.reached && (occupiedByEntity || covered.has(key))) {
            if (mv.pos) snap = { ...snap, pos: mv.pos };
            if (occupiedByEntity) covered.clear();
            res = await use(false);
            proof = track(res);
            if (proof.isUnknown) return failed(res);
          }
        }
        const verified = helpers.confirmedOk(res) || (proof.isPartial && cell.block &&
          isSatisfied(cell, (await helpers.readBlocks([cell.pos])).get(key)));
        if (verified) {
          confirmed++;
          roundPlaced++;
          lastProgressAt = Date.now();
          if (cell.block) observed.set(key, { state: 'known', block: cell.block, properties: cell.want?.props });
        } else {
          defer(res?.reason ?? 'place_failed');
          if (res?.reason === 'missing_material') { nextQueue.pop(); stopRetries = true; }
        }
        if (proof.isReflexPause) {
          lastReason = 'paused_by_reflex';
          pushRest(pending);
          stopRetries = true;
          break;
        }
      }
      if (stopRetries || roundPlaced === 0 || nextQueue.length === 0) break;
      covered.clear();
      queue = nextQueue;
    }
  }

  if (remaining.length > 0) {
    return fail({ status: ['budget_slice', 'paused_by_reflex'].includes(lastReason) ? 'checkpoint' : 'escalate',
      confirmed, remaining: remaining.length + (willIgnite ? 1 : 0), reason: lastReason ?? 'partial_placement', effects, snap,
      ...(blocked.length && { blockedCells: blocked }),
      ...(dynamicScaffolds.length && { dynamicScaffolds }) });
  }

  let portalIgnited = false;
  if (willIgnite) {
    const normal = params.igniteNormal ?? helpers.UP;
    const interior = params.portalFrame?.[0];
    const basePos = params.ignitePos ?? (interior && { x: interior.x - normal.x, y: interior.y - normal.y, z: interior.z - normal.z }) ?? cells[0]?.pos;
    if (!basePos) {
      return fail({ reason: 'missing_ignite_target', confirmed, remaining: remaining.length + 1, snap });
    }
    const interiorCells = params.portalFrame ?? [];
    if (interiorCells.length && interiorCells.every((pos) => helpers.dist3(snap.pos, pos) <= 46)) {
      const live = await helpers.readBlocks(interiorCells);
      if (interiorCells.every((pos) => live.get(helpers.keyOf(pos))?.block === 'nether_portal')) {
        return { status: 'ok', playbook: 'place', confirmed: confirmed + 1, placed: confirmed - alreadySatisfied, remaining: 0,
          portalIgnited: true, effects, ...(dynamicScaffolds.length && { dynamicScaffolds }), ...(confirmed === alreadySatisfied && { reason: 'already_satisfied' }) };
      }
    }
    const eq = await mc.equip({ item: 'flint_and_steel', destination: 'hand' });
    if (helpers.classifyReceipt(eq).isUnknown) return fail({ ...helpers.mutationFailure(eq), confirmed, remaining: 1, snap });
    if (!helpers.confirmedOk(eq) || eq.equipped === false) return fail({ reason: eq.reason ?? 'missing_flint_and_steel', confirmed, remaining: remaining.length + 1, decision: ['craft_or_fetch_flint_and_steel'], snap });
    const ign = await helpers.retryOnReflexPause(() => mc.use({ via: 'block', held: 'flint_and_steel', aim: { pos: basePos, normal }, want: { ...(Array.isArray(params.portalFrame) && { portalFrame: params.portalFrame }) }, autoApproach }));
    if (helpers.classifyReceipt(ign).isUnknown) return fail({ ...helpers.mutationFailure(ign), confirmed, remaining: 1, snap });
    if (ign?.portal !== true && !ign?.observed?.changedBlocks?.some((b) => b.afterState === 'nether_portal')) return fail({ reason: ign?.reason ?? 'portal_ignite_failed', confirmed, remaining: remaining.length + 1, decision: ['verify_obsidian_frame_geometry'] });
    portalIgnited = true;
    confirmed++;
  }

  snap = await mc.observe({ what: 'state' });
  const newlyPlaced = confirmed - alreadySatisfied;
  return { ...helpers.buildReceipt({ status: 'ok', playbook: 'place', confirmed, remaining: 0, ...(alreadySatisfied > 0 && newlyPlaced === 0 && !portalIgnited && { reason: 'already_satisfied' }), ...(portalIgnited && { checkpoint: { portalIgnited: true } }), stateSummary: helpers.summarizeState(snap) }), placed: newlyPlaced - (portalIgnited ? 1 : 0), ...(portalIgnited && { portalIgnited }), ...(dynamicScaffolds.length && { dynamicScaffolds }), effects };
}
