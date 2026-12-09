export const META = Object.freeze({
  id: 'survey',
  version: 1,
  description: 'Find actionable sites, work faces and drops; optionally inspect a reachable container.',
});

const FARM_ANIMALS = new Set(['cow', 'mooshroom', 'sheep', 'pig', 'chicken', 'rabbit', 'goat', 'horse', 'donkey', 'llama', 'camel', 'fox', 'turtle']);
const CHESTS = ['chest', 'trapped_chest', 'barrel'];
const CONTAINER_STATIONS = new Set(['furnace', 'blast_furnace', 'smoker', 'hopper', 'brewing_stand']);

async function surveySite(params, { mc, helpers }, snap, radius) {
  const base = helpers.floorPos(params.origin ?? snap.pos);
  const footprint = params.siteSize ?? params.footprint ?? { x: 9, z: 9 };
  const { x: width, z: depth } = typeof footprint === 'number'
    ? { x: footprint, z: footprint }
    : (typeof footprint === 'string' ? { x: Number(footprint.split('x')[0]), z: Number(footprint.split('x')[1]) } : footprint);
  const maxRadius = Math.min(radius, 16);
  const ox = Math.floor((width - 1) / 2), oz = Math.floor((depth - 1) / 2);
  const low = Math.max(-64, base.y - 5), high = Math.min(319, base.y + 4);
  const x0 = base.x - maxRadius - ox, z0 = base.z - maxRadius - oz;
  const x1 = base.x + maxRadius - ox + width - 1, z1 = base.z + maxRadius - oz + depth - 1;
  const tiles = new Map();
  for (let z = z0; z <= z1; z += 16) {
    for (let x = x0; x <= x1; x += 16) {
      const min = { x, y: low, z }, max = { x: Math.min(x + 15, x1), y: high, z: Math.min(z + 15, z1) };
      if (helpers.boxWithin(snap.pos, min, max)) {
        tiles.set(`${x},${z}`, helpers.decodeBox(await mc.observe({ what: 'box', min, max, includeProps: true })));
      }
    }
  }
  if (!tiles.size) return null;
  const water = await mc.find({ kind: 'blocks', name: 'water', props: { level: 0 }, origin: base, radius: Math.min(48, Math.max(12, radius)), limit: 16 });
  let best = null;
  for (let y = Math.max(low + 3, base.y - 2); y <= Math.min(high - 2, base.y + 2); y++) {
    const columns = new Map();
    for (const grid of tiles.values()) {
      for (let z = grid.min.z; z <= grid.max.z; z++) {
        for (let x = grid.min.x; x <= grid.max.x; x++) {
          const delta = helpers.padColumn(grid, { x, y, z }, y - 2, y + 2);
          if (delta) columns.set(`${x},${z}`, delta);
        }
      }
    }
    for (let z = z0; z <= z1 - depth + 1; z++) {
      for (let x = x0; x <= x1 - width + 1; x++) {
        const center = { x: x + Math.floor(width / 2), y, z: z + Math.floor(depth / 2) };
        const distance = Math.hypot(x + ox - base.x, z + oz - base.z);
        if (distance > maxRadius) continue;
        const anchor = { x, y, z };
        const box = helpers.boxFrom({ x, y: y - 2, z }, { x: width, y: 5, z: depth });
        const deltas = [...helpers.columns(box)].map((p) => columns.get(`${p.x},${p.z}`));
        if (deltas.some((d) => !d)) continue;
        const edits = deltas.reduce((sum, d) => sum + d.clear.length + d.fill.length, 0);
        const waterPos = water.reduce((closest, entry) => !closest || helpers.dist3(center, entry.pos) < helpers.dist3(center, closest) ? entry.pos : closest, null);
        const waterDistance = waterPos ? helpers.dist3(center, waterPos) : null;
        const cost = edits + 0.35 * distance + 0.2 * Math.abs(y - (base.y - 1)) + 0.12 * Math.min(16, waterDistance ?? 16);
        if (edits > 256 || (best && cost >= best.cost)) continue;
        const flat = deltas.filter((d) => !d.clear.length && !d.fill.length).length;
        best = {
          kind: 'site', cost, anchor, box, targetY: y, footprint: { x: width, z: depth },
          area: { min: anchor, max: { x: box.max.x, y, z: box.max.z } },
          flatness: Number((flat / (width * depth)).toFixed(3)),
          clear: deltas.flatMap((d) => d.clear),
          fill: deltas.flatMap((d) => d.fill),
          waterCenter: center,
          waterDistance: waterDistance == null ? null : Number(waterDistance.toFixed(2)),
          ...(waterPos && { waterPos }),
        };
      }
    }
  }
  if (!best) return null;
  const { cost, ...site } = best;
  return site;
}

async function findOpenings(mc, helpers, snap, origin, radius) {
  const r = Math.min(9, radius);
  const p = helpers.floorPos(origin);
  const min = { x: p.x - r, y: Math.max(-64, p.y - 4), z: p.z - r };
  const max = { x: p.x + r, y: Math.min(319, p.y + 5), z: p.z + r };
  if (!helpers.boxWithin(snap.pos, min, max)) return [];
  const grid = helpers.decodeBox(await mc.observe({ what: 'box', min, max }));
  const dry = helpers.dryStances(grid, origin);
  const standByCell = new Map(dry.map((q) => [helpers.keyOf(helpers.floorPos(q)), q]));
  const roof = ({ x, y, z }) => {
    const b = grid.at(x, y + 2, z);
    return b && !['unknown', 'uncertain', 'unloaded'].includes(b) && !grid.isHazard(x, y + 2, z) && !grid.isPassable(x, y + 2, z);
  };
  const openings = [];
  for (const stand of dry) {
    const cell = helpers.floorPos(stand);
    if (roof(cell) || !grid.isPassable(cell.x, cell.y + 2, cell.z)) continue;
    for (const [dx, dz] of helpers.CARDINAL) {
      const inside = { x: cell.x + dx, y: cell.y, z: cell.z + dz };
      const inner = { x: inside.x + dx, y: inside.y, z: inside.z + dz };
      if (roof(inside) && roof(inner) && standByCell.has(helpers.keyOf(inside)) && standByCell.has(helpers.keyOf(inner))) {
        openings.push({ kind: 'shelter', pos: cell, entrance: stand, interior: standByCell.get(helpers.keyOf(inner)), approach: { to: stand, intent: 'exact' } });
        break;
      }
    }
    if (openings.length >= 8) break;
  }
  return openings;
}

async function findPens(animals, mc, helpers, snap) {
  const pens = [];
  for (const animal of animals.slice(0, 8)) {
    const { x, y, z } = helpers.floorPos(animal.pos);
    const min = { x: x - 5, y: y - 1, z: z - 5 }, max = { x: x + 5, y: y + 1, z: z + 5 };
    if (pens.some((p) => p.cells.has(helpers.keyOf({ x, y, z }))) || !helpers.boxWithin(snap.pos, min, max)) continue;
    const grid = helpers.decodeBox(await mc.observe({ what: 'box', min, max, includeProps: true }));
    const queue = [{ x, y, z }], cells = new Set([helpers.keyOf(queue[0])]), gates = [];
    let leaks = false, fences = 0;
    for (const p of queue) {
      for (const [dx, dz] of helpers.CARDINAL) {
        const q = { x: p.x + dx, y, z: p.z + dz };
        const k = helpers.keyOf(q);
        if (cells.has(k)) continue;
        const b = grid.at(q.x, y, q.z);
        if (!b || ['unknown', 'unloaded', 'uncertain'].includes(b)) { leaks = true; break; }
        const gate = b.endsWith('_fence_gate');
        if (gate && grid.propsAt(q.x, y, q.z)?.open !== false) { leaks = true; break; }
        if (gate || /_(fence|wall)$/.test(b)) {
          if (gate && !gates.some((v) => helpers.keyOf(v) === k)) gates.push(q);
          fences++;
        } else if (grid.isPassable(q.x, y, q.z)) {
          cells.add(k);
          queue.push(q);
        }
      }
      if (leaks) break;
    }
    if (!leaks && fences > 0) pens.push({ kind: 'pen', pos: queue[0], cells, gates });
  }
  return pens.map(({ cells, ...pen }) => ({
    ...pen,
    animalIds: animals.filter((a) => cells.has(helpers.keyOf(helpers.floorPos(a.pos)))).map((a) => a.id),
    approach: pen.gates.length ? { near: pen.gates[0], intent: 'work_face' } : { near: pen.pos, intent: 'work_face' },
  }));
}

function describeWork(entries, kind, origin, helpers, aquatic = false) {
  const workOp = kind === 'ores' || kind === 'work_face' ? 'dig' : 'use';
  return entries.flatMap((entry) => {
    const pos = entry.samplePos ?? entry.pos;
    if (!pos) return [];
    const distance = helpers.dist3(origin, pos);
    return [{
      ...entry, kind, pos, score: scoreCandidate({ ...entry, distance }),
      approach: kind === 'fluids' ? { near: pos, intent: 'dry_shore' } : { near: pos, intent: 'work_face', workOp },
      ...(kind === 'fluids' && { fluid: entry.block, source: true }),
      ...(kind === 'stations' && { stationPos: pos }),
      ...(kind === 'chests' && { chestPos: pos }),
    }];
  }).sort((a, b) => (aquatic ? 0 : helpers.exposureTier(a) - helpers.exposureTier(b)) || (b.score - a.score) || ((a.distance ?? 0) - (b.distance ?? 0)));
}

const queryCoverage = (found, tactical) => found?.coverage ??
  { ratio: null, returned: Array.isArray(found) ? found.length : 0,
    ...(tactical?.terrain?.loadedRatio != null && { localLoadedRatio: tactical.terrain.loadedRatio }),
    ...(tactical?.coverage && { local: tactical.coverage }) };

function resolveBlockNames(params, helpers) {
  const raw = [];
  if (typeof params.name === 'string') raw.push(params.name);
  if (Array.isArray(params.names)) raw.push(...params.names);
  if (typeof params.target === 'string') raw.push(params.target);
  if (Array.isArray(params.targets)) raw.push(...params.targets);
  const cat = helpers?.catalog ?? helpers?.getCatalog?.() ?? globalThis.__ITEM_CATALOG;
  const out = raw.length ? cat.resolveBlockMatchNames(raw) : [];
  return out.length ? out.slice(0, 16) : ['#ores'];
}

function scoreCandidate(entry) {
  const count = entry.count ?? 1;
  const dist = entry.distance ?? 0;
  return Number((count * 2.5 - dist * 0.4).toFixed(2));
}

async function scanContainers(params, ctx, snap, origin, radius, limit, kind, selector = null) {
  const { mc, helpers, budget } = ctx;
  const onlyStorage = kind === 'containers' || selector === '#containers';
  const names = kind === 'chests' ? CHESTS : selector && !selector.startsWith('#') ? [selector] : ['#stations'];
  const asContainer = (entry) => helpers.isStorageContainerBlock(entry.block) ? 'storage'
    : CONTAINER_STATIONS.has(entry.block) ? entry.block : null;
  const found = await mc.find({ kind: 'blocks', names, origin, radius, limit: onlyStorage ? 128 : limit,
    exposedOnly: params.exposedOnly ?? (kind === 'chests' || kind === 'stations' ? 'open_face' : false), cluster: false,
    ...(params.props && { props: params.props }), ...(params.yMin !== undefined && { yMin: params.yMin }),
    ...(params.yMax !== undefined && { yMax: params.yMax }) });
  const raw = Array.isArray(found) ? found : found?.matches ?? [];
  const matches = onlyStorage ? raw.filter(entry => asContainer(entry) === 'storage') : raw;
  const siteKind = kind === 'stations' || selector === '#stations' ? 'stations' : 'chests';
  const candidates = describeWork(matches, siteKind, origin, helpers).slice(0, Math.min(8, limit)).map(entry => ({
    kind: entry.kind, block: entry.block, pos: entry.pos, distance: entry.distance, score: entry.score, approach: entry.approach,
    ...(entry.chestPos && { chestPos: entry.chestPos }), ...(entry.stationPos && { stationPos: entry.stationPos }),
  }));
  const result = { status: 'ok', playbook: 'survey', kind, count: Math.min(matches.length, limit), candidates,
    coverage: queryCoverage(found, ctx.tactical), stateSummary: helpers.summarizeState(snap) };
  if (!candidates.some(asContainer)) return result;
  const remembered = await mc.observe({ what: 'containers', origin, radius: Math.min(64, radius) });
  const byPos = new Map();
  for (const rec of remembered?.containers ?? []) {
    if (rec.pos) byPos.set(helpers.keyOf(rec.pos), rec);
    if (rec.partnerPos) byPos.set(helpers.keyOf(rec.partnerPos), rec);
  }
  const peeks = new Map();
  const applySummary = (entry, summary) => {
    if (summary.contents?.startsWith('inspected_')) delete entry.lastSeenAt;
    Object.assign(entry, summary);
  };
  for (const entry of candidates) {
    const family = asContainer(entry);
    if (!family) continue;
    const prior = byPos.get(helpers.keyOf(entry.pos));
    Object.assign(entry, helpers.containerSummary(prior?.items, prior));
    if (!params.inspect) continue;
    if (!snap?.pos) { entry.inspectReason = 'pos_unknown'; continue; }
    const centerPos = { x: entry.pos.x + 0.5, y: entry.pos.y + 0.5, z: entry.pos.z + 0.5 };
    if (helpers.dist3(snap.pos, centerPos) > radius + 1) { entry.inspectReason = 'out_of_radius'; continue; }
    const key = helpers.canonicalChestKey(entry.pos, prior?.partnerPos);
    if (peeks.has(key)) { applySummary(entry, peeks.get(key)); continue; }
    if (peeks.size >= 4) { entry.inspectReason = 'inspect_limit_reached'; continue; }
    if (budget?.nearLimit?.(2, 3)) { entry.inspectReason = 'budget_slice'; continue; }
    const peek = await helpers.withContainerWindow(entry.pos, { snap, approach: true, route: 'safe', maxDist: 4.4, acceptFamilies: [family] }, (win) =>
      win.inventoryStateStale || !Array.isArray(win.containerSlots) ? null : helpers.containerSummary(win.containerSlots));
    if (peek.snap) snap = peek.snap;
    if (peek.fatal || peek.closeUnconfirmed) return { ...result, status: 'escalate', reason: 'unconfirmed_effect', effects: 'unknown' };
    if (peek.closeBlocked || peek.closeReason === 'paused_by_reflex' || peek.reason === 'paused_by_reflex') {
      const reason = peek.closeReason ?? peek.reason;
      return { ...result, status: reason === 'paused_by_reflex' ? 'checkpoint' : 'escalate', reason };
    }
    const summary = peek.value ?? { inspectReason: peek.reason ?? 'contents_unobserved' };
    peeks.set(key, summary);
    applySummary(entry, summary);
  }
  return result;
}

export async function run(params = {}, /** @type {any} */ ctx = {}) {
  const { mc, helpers } = ctx;
  const kind = params.kind ?? (params.siteSize || params.footprint ? 'site' : 'blocks');
  const radius = Math.max(1, Math.min(96, params.radius ?? (params.deathPos ? 12 : 32)));
  const limit = Math.max(1, Math.min(128, params.limit ?? 16));
  const cluster = params.cluster ?? (kind === 'blocks');
  const checkHazards = params.avoidHazards ?? params.checkHazards ?? true;
  const selector = kind === 'blocks' && !params.targets && !params.names ? helpers.stripNs(params.target ?? params.name) : '';
  const h = helpers;
  const bFilt = { ...(params.yMin !== undefined && { yMin: params.yMin }), ...(params.yMax !== undefined && { yMax: params.yMax }), ...(params.props !== undefined && { props: params.props }) };
  const hasDry = (r) => r.candidates.length > 0 && (!r.dryExhausted || r.candidates.some((c) => h.exposureTier(c) === 0));
  const canRoam = (s) => params.roam === true && !params.inspect && kind !== 'drops' && kind !== 'recipes' && (!params.origin || (s?.pos && h.dist3(s.pos, params.origin) <= 12));
  const roamWrap = async (snap, res, onHop, okFn) => {
    if (!canRoam(snap) || okFn(res)) return { snap, res };
    const rm = await h.roamFrontier({ mc, helpers: h, snap, radius, maxHops: params.maxHops ?? 3, route: 'safe', maxBreak: 0, maxPlace: 0, budget: ctx.budget, probe: async (s) => { const r = await onHop(s); return { found: okFn(r), r }; } });
    const out = rm.probeResult?.r?.candidates?.length ? rm.probeResult.r : res;
    const roamed = { hops: rm.hops, visitedSectorsCount: rm.visitedSectorsCount, movedDistance: rm.movedDistance, stopReason: rm.stopReason };
    return rm.effects === 'unknown'
      ? { snap: rm.snap, res: { ...out, status: 'escalate', reason: 'unconfirmed_effect', effects: 'unknown', roamed }, done: true }
      : { snap: rm.snap, res: { ...out, ...(rm.paused && { status: 'checkpoint', reason: 'paused_by_reflex' }), roamed }, done: rm.paused };
  };
  const findDry = async (opts, aq, pre) => {
    let f = pre ?? await mc.find({ ...opts, exposedOnly: params.exposedOnly ?? (aq ? 'open_face' : 'open_air') }), dryExhausted = false;
    if (params.exposedOnly === undefined && !aq && !(Array.isArray(f) ? f : f?.matches ?? []).length) {
      dryExhausted = true; f = await mc.find({ ...opts, exposedOnly: 'open_face' });
    }
    return { found: f, list: Array.isArray(f) ? f : (f?.recipes ?? f?.matches ?? []), dryExhausted };
  };
  if (['chests', 'containers', 'stations'].includes(kind) || ['#containers', '#stations'].includes(selector) || (selector && h.isStorageContainerBlock(selector))) {
    const snap = await mc.observe({ what: 'state' });
    const res = await scanContainers(params, ctx, snap, params.origin ?? snap.pos, radius, limit, kind, selector);
    return (await roamWrap(snap, res, (s) => scanContainers(params, ctx, s, s.pos, radius, limit, kind, selector), (r) => r.status !== 'ok' || r.candidates.length > 0)).res;
  }
  const dSnap = (params.deathPos || ctx?.runtimeCtx?.lastDeathHint) && kind === 'drops' ? await mc.observe({ what: 'state' }) : null;
  if (dSnap) {
    const dHint = ctx?.runtimeCtx?.lastDeathHint ?? dSnap?.lastDeathHint ?? null;
    if (!params.deathPos && dHint?.dimension && dSnap?.dimension && dHint.dimension !== dSnap.dimension) {
      return { status: 'escalate', playbook: 'survey', kind, count: 0, candidates: [], reason: 'death_in_other_dimension' };
    }
    if (params.deathPos && (!dSnap.pos || h.dist3(dSnap.pos, params.deathPos) > radius)) {
      return { status: 'escalate', playbook: 'survey', kind, count: 0, candidates: [], reason: 'not_at_death_site' };
    }
  }
  if (['site', 'shelter', 'animals', 'pens', 'villagers', 'ores', 'work_face', 'fluids'].includes(kind)) {
    const scanSp = async (s) => {
      const origin = (params.origin && s === s0) ? params.origin : s.pos;
      const result = { status: 'ok', playbook: 'survey', kind, stateSummary: h.summarizeState(s) };
      let cands;
      if (kind === 'site') {
        const site = await surveySite(params, ctx, s, radius);
        if (site) result.site = site;
        cands = site ? [{ kind: 'site', pos: site.anchor, anchor: site.anchor, flatness: site.flatness, waterDistance: site.waterDistance }] : [];
      } else if (kind === 'shelter') {
        cands = await findOpenings(mc, h, s, origin, radius);
      } else if (['animals', 'pens', 'villagers'].includes(kind)) {
        const ents = await mc.find({ kind: 'entities', category: 'passive', ...(params.name || kind === 'villagers' ? { name: params.name ?? 'villager' } : {}), origin, radius, limit: Math.max(32, limit) });
        const ms = ents.filter((e) => e.pos && (kind === 'villagers' || FARM_ANIMALS.has(e.name)));
        cands = kind === 'pens' ? await findPens(ms, mc, h, s) : ms.map((e) => ({
          ...e, kind: kind === 'villagers' ? 'villager' : 'animal', entityId: e.id, approach: { entityId: e.id, intent: 'escort' },
        }));
      } else {
        const names = kind === 'fluids' ? [params.name ?? 'water', ...(!params.name ? ['lava'] : [])] : resolveBlockNames(params, h);
        const aq = kind === 'fluids' || h.isAquaticTarget(names);
        const q = await findDry({ kind: 'blocks', names, origin, radius, limit, cluster: params.cluster ?? (kind === 'ores' || kind === 'work_face'), ...(kind === 'fluids' ? { props: { level: 0 } } : bFilt) }, aq);
        if (q.dryExhausted) result.dryExhausted = true;
        cands = describeWork(q.list, kind, origin, h, aq);
        result.coverage = queryCoverage(q.found, ctx.tactical);
      }
      return { ...result, count: cands.length, candidates: cands.slice(0, Math.min(8, limit)) };
    };
    const s0 = await mc.observe({ what: 'state' });
    return (await roamWrap(s0, await scanSp(s0), scanSp, (r) => kind === 'fluids' || hasDry(r))).res;
  }

  /** @type {Record<string, any>} */
  const fOpts = { kind, radius, limit, ...(params.exposedOnly !== undefined && { exposedOnly: params.exposedOnly }), ...((params.origin ?? params.deathPos) && { origin: params.origin ?? params.deathPos }) };
  let aqBlk = false;
  if (kind === 'blocks') {
    const names = resolveBlockNames(params, h);
    aqBlk = h.isAquaticTarget(names);
    if (names.length === 1) fOpts.name = names[0]; else fOpts.names = names;
    Object.assign(fOpts, { cluster: Boolean(cluster), ...(params.exposedOnly === undefined && !aqBlk && { exposedOnly: 'open_air' }), ...bFilt });
  } else if (kind === 'entities') { if (params.name) fOpts.name = params.name; if (params.category) fOpts.category = params.category; }
  else if (kind === 'drops' && params.name) fOpts.name = params.name;
  else if (kind === 'recipes') { if (params.name) fOpts.name = params.name; if (params.useTable !== undefined) fOpts.useTable = params.useTable; }

  let [snap, f0, scan] = await Promise.all([dSnap ?? mc.observe({ what: 'state' }), mc.find(fOpts), params.includeScan ? mc.observe({ what: 'scan', radius: 12 }) : Promise.resolve(null)]);
  const mkList = async (s, pre) => {
    const q = kind === 'blocks' ? await findDry({ ...fOpts, ...(!pre && { origin: s.pos }) }, aqBlk, pre) : { found: pre ?? await mc.find({ ...fOpts, origin: s.pos }), list: null, dryExhausted: false };
    const list = (q.list ?? (Array.isArray(q.found) ? q.found : q.found?.recipes ?? q.found?.matches ?? [])).map((e) => {
      const p = e.samplePos ?? e.pos ?? e.center ?? null, { nbt, ...compact } = e;
      return { ...(kind === 'drops' && dSnap ? compact : e), ...(kind === 'blocks' && { score: scoreCandidate(e) }), ...(p && { pos: p }) };
    });
    if (kind === 'blocks') list.sort((a, b) => (aqBlk ? 0 : h.exposureTier(a) - h.exposureTier(b)) || (b.score - a.score) || ((a.distance ?? 0) - (b.distance ?? 0)));
    return { candidates: list, count: list.length, dryExhausted: q.dryExhausted, coverage: kind === 'blocks' ? queryCoverage(q.found, ctx.tactical) : q.found?.coverage };
  };
  const rw = await roamWrap(snap, await mkList(snap, f0), (s) => mkList(s, null), (st) => (kind !== 'blocks' && kind !== 'entities') || (kind === 'blocks' ? hasDry(st) : st.candidates.length > 0));
  if (rw.done) return { playbook: 'survey', kind, ...rw.res, candidates: rw.res.candidates.slice(0, Math.min(8, rw.res.candidates.length)) };
  snap = rw.snap;
  const { candidates: scored, coverage, dryExhausted, roamed = null } = rw.res;

  let topHaz = null;
  if (checkHazards !== false && kind === 'blocks' && scored.length > 0 && snap?.pos) {
    const top = scored[0], p = top.samplePos ?? top.pos;
    if (p && h.dist3(snap.pos, p) <= 42) {
      const fp = h.floorPos(p);
      const grid = h.decodeBox(await mc.observe({ what: 'box', min: { x: fp.x - 2, y: fp.y - 2, z: fp.z - 2 }, max: { x: fp.x + 2, y: fp.y + 2, z: fp.z + 2 } }));
      topHaz = {
        safeToBreakSample: h.isSafeToBreak(grid, fp.x, fp.y, fp.z),
        lavaCount: grid.findCells((b) => b === 'lava' || b === 'flowing_lava').length,
        waterCount: grid.findCells((b) => b === 'water' || b === 'flowing_water').length,
      };
    }
  }

  let conts;
  if (params.includeContainers) {
    const nearby = await scanContainers({ inspect: params.inspect }, ctx, snap, params.origin ?? snap.pos, radius, limit, 'containers');
    if (nearby.status !== 'ok') return nearby;
    conts = nearby.candidates;
  }
  return {
    status: 'ok',
    playbook: 'survey',
    kind,
    count: scored.length,
    candidates: scored.slice(0, Math.min(8, scored.length)),
    ...(dryExhausted && { dryExhausted: true }),
    ...(roamed && { roamed }),
    ...(conts && { containers: conts }),
    ...(dSnap && { dropStatus: scored.length ? 'observed' : 'none_observed' }),
    ...(coverage && { coverage }),
    ...(topHaz && { topHazard: topHaz }),
    ...(scan?.hazards && { nearbyHazards: scan.hazards.counts }),
    stateSummary: h.summarizeState(snap),
  };
}
