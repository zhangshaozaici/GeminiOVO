export function stripNs(name) {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

const canonVal = (v) => {
  if (v == null) return undefined;
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonVal);
  if (ArrayBuffer.isView(v)) return [...v];
  if (v.type === 'compound' && v.value && typeof v.value === 'object') {
    const x = canonVal(v.value);
    return x && Object.keys(x).length ? x : undefined;
  }
  const o = {};
  for (const k of Object.keys(v).sort()) {
    const n = canonVal(v[k]);
    if (n !== undefined) o[k] = n;
  }
  return Object.keys(o).length ? o : undefined;
};

export const itemVariantSig = (e) => {
  if (!e || typeof e !== 'object') return '';
  const n = stripNs(e.name);
  if (!n) return '';
  const v = {}, f = Number.isFinite, nbt = canonVal(e.nbt ?? e.nbtData);
  if (nbt !== undefined) v.nbt = nbt;
  if (Array.isArray(e.enchants) && e.enchants.length) {
    v.enchants = e.enchants
      .map((x) => ({ name: String(x?.name ?? x?.id ?? ''), lvl: Number(x?.lvl ?? x?.level ?? 1) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.lvl - b.lvl);
  }
  if (f(e.durabilityUsed) && e.durabilityUsed > 0) v.durabilityUsed = e.durabilityUsed;
  else if (f(e.damage) && e.damage > 0) v.damage = e.damage;
  else if (f(e.durability)) v.durability = e.durability;
  if (e.customName != null && e.customName !== '') v.customName = String(e.customName);
  if (e.potion != null && e.potion !== '') v.potion = String(e.potion);
  if (e.variant != null && e.variant !== '') v.variant = canonVal(e.variant);
  if (Number.isInteger(e.metadata) && e.metadata !== 0) v.metadata = e.metadata;
  const vk = typeof e.variantKey === 'string' ? stripNs(e.variantKey) : '';
  if (vk && vk !== n && !vk.startsWith(`${n}#{"`)) {
    if (!Object.keys(v).length) return vk.startsWith(`${n}#`) ? vk : `${n}#${vk}`;
    v.variantKey = vk;
  }
  return Object.keys(v).length ? `${n}#${JSON.stringify(canonVal(v))}` : (vk && vk !== n ? vk : n);
};

export const matchesItemVariant = (e, wName, wSig = null) =>
  Boolean(e && typeof e === 'object' && stripNs(e.name) && (!wName || stripNs(e.name) === stripNs(wName)) && (!wSig || itemVariantSig(e) === wSig));

export function getCatalog() {
  const injected = globalThis.__ITEM_CATALOG;
  if (!injected) throw new Error('Playbook item catalog missing: globalThis.__ITEM_CATALOG must be installed before calling playbook helpers.');
  return injected;
}

export const getSafeFoodsList = () => getCatalog().SAFE_FOODS_RANKED;
export const isLogItemName = (name) => getCatalog().isLogItemName(name);
export const isOreItemName = (name) => getCatalog().isOreItemName(name);
export const isHighValueDrop = (name) => getCatalog().isHighValueDrop(name);

export function isProtectedKeepItem(name) {
  if (!name) return true;
  const c = stripNs(name);
  return getCatalog().isHighValueDrop(c) || c === 'stick';
}

export const cellKey = (x, y, z) => `${x},${y},${z}`;
export const floorPos = (p) => ({
  x: Math.floor(p?.x ?? 0),
  y: Math.floor(p?.y ?? 0),
  z: Math.floor(p?.z ?? 0),
});
export const dist3 = (a, b) => Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0), (a.z ?? 0) - (b.z ?? 0));
export function runtimePoint(ctx, snap, ...keys) {
  const rt = ctx.runtimeCtx, dimension = stripNs(snap?.dimension ?? rt?.policy?.dimension), profile = rt?.policy?.worldProfile;
  for (const source of [snap, rt?.snapshot, rt, rt?.policy, ctx.tactical]) {
    for (const key of keys) {
      const hint = source?.[key], pos = hint?.pos ?? hint;
      const scope = hint?.dimension ?? (key === 'deathPos' ? source?.deathDimension : null);
      if (scope && dimension && stripNs(scope) !== dimension) continue;
      if (hint?.worldProfile && profile && hint.worldProfile !== profile) continue;
      if (pos && [pos.x, pos.y, pos.z].every(Number.isFinite)) return { x: pos.x, y: pos.y, z: pos.z };
    }
  }
  return null;
}

export const UP = Object.freeze({ x: 0, y: 1, z: 0 });
export const CARDINAL = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1]]);
export const atY = (pos, y) => ({ x: pos.x, y, z: pos.z });
export const keyOf = ({ x, y, z }) => cellKey(x, y, z);
export const isAir = (block) => ['air', 'cave_air', 'void_air'].includes(block);
export const isSource = (block, fluid = 'water') =>
  block?.state === 'known' && block.block === fluid && Number(block.properties?.level ?? block.props?.level) === 0;
export const { classifyReceipt } = globalThis.__PROTOCOL;

export const confirmedOk = (receipt) => {
  const { isUnknown, isNotSent } = classifyReceipt(receipt);
  return !isUnknown && !isNotSent && receipt?.status === 'ok' && receipt.confirmed !== false;
};
export const mutationFailure = (receipt, fallback) => classifyReceipt(receipt).isUnknown
  ? { reason: 'unconfirmed_effect', effects: 'unknown' }
  : { reason: receipt?.reason ?? fallback };
export const mutationReason = (receipt, fallback) => mutationFailure(receipt, fallback).reason;
export const workCoverage = (receipt, targets) => {
  const ids = new Set(receipt?.coveredIds ?? []);
  if (receipt?.selected?.id != null) ids.add(receipt.selected.id);
  if (receipt?.reached && ids.size === 0 && targets.length) ids.add(keyOf(floorPos(targets[0])));
  return ids;
};
export const playerWindowSlot = (slot, start) => slot.windowSlot ?? start + slot.slot - 9;
export const boxFrom = (origin, size) => ({
  min: origin,
  max: { x: origin.x + size.x - 1, y: origin.y + (size.y ?? 1) - 1, z: origin.z + size.z - 1 },
});
export function boxWithin(origin, min, max, radius = 48) {
  const p = floorPos(origin);
  return Math.hypot(...['x', 'y', 'z'].map((k) => Math.max(Math.abs(min[k] - p[k]), Math.abs(max[k] - p[k])))) <= radius;
}

// Rows share the same end as the next row's start, minimizing approach hops.
export function* columns({ min, max }) {
  for (let z = min.z; z <= max.z; z++) {
    const forward = (z - min.z) % 2 === 0;
    for (let n = 0; n <= max.x - min.x; n++) yield { x: forward ? min.x + n : max.x - n, y: min.y, z };
  }
}

export function durabilityLeft(slot) {
  const [, material, kind] = /^(wooden|stone|iron|golden|diamond|netherite|leather|chainmail|turtle)_(\w+)$/.exec(slot?.name ?? '') ?? [];
  const tools = { wooden: 59, stone: 131, iron: 250, golden: 32, diamond: 1561, netherite: 2031 };
  const armor = { leather: 5, golden: 7, chainmail: 15, iron: 15, diamond: 33, netherite: 37, turtle: 25 };
  const factor = { helmet: 11, chestplate: 16, leggings: 15, boots: 13 }[kind];
  const max = slot?.maxDurability ?? (factor ? factor * armor[material] : tools[material])
    ?? { shield: 336, shears: 238, flint_and_steel: 64 }[slot?.name];
  return Number.isFinite(max)
    ? max - (slot.durabilityUsed ?? slot.damage ?? slot.nbt?.value?.Damage?.value ?? 0)
    : Infinity;
}

const RETRYABLE_MOVE_REASONS = new Set([
  'out_of_reach', 'goal_unreachable', 'no_path', 'transient_interrupt', 'path_blocked', 'stuck', 'no_stance', 'search_budget',
]);
const RECEIPT_FIELDS = [
  'checkpoint', 'bookState', 'confirmed', 'confirmedByItem', 'thrown', 'delivered', 'recipientCollected',
  'harvested', 'replanted', 'remaining', 'reason', 'effects', 'needed_tool',
  'minToolTier', 'attempts', 'decision', 'stateSummary', 'edits',
];

// mc.move accepts 32 edits of each kind per call, even when the objective authorizes more.
const MOVE_EDIT_LIMIT = 32;
const moveEditCaps = ({ maxBreak, maxPlace }) => ({
  maxBreak: Math.min(MOVE_EDIT_LIMIT, maxBreak),
  maxPlace: Math.min(MOVE_EDIT_LIMIT, maxPlace),
});
const canContinueEditLeg = (r, caps) =>
  !r?.reached && r?.reason === 'edit_budget' &&
  ((caps.maxBreak > MOVE_EDIT_LIMIT && r.edits?.broken > 0) || (caps.maxPlace > MOVE_EDIT_LIMIT && r.edits?.placed > 0));

export function createCoreHelpers(mc, state = {}) {
  const countItem = (snap, itemOrList) => {
    const inv = snap?.inventory ?? {};
    if (typeof itemOrList === 'function') {
      let sum = 0;
      for (const [name, c] of Object.entries(inv)) if (c > 0 && itemOrList(name)) sum += c;
      return sum;
    }
    if (!Array.isArray(itemOrList) && itemOrList !== '#logs' && itemOrList !== '#ores') return inv[itemOrList] ?? 0;
    const items = new Set(Array.isArray(itemOrList) ? itemOrList : [itemOrList]);
    const logs = items.delete('#logs'), ores = items.delete('#ores');
    let sum = 0;
    for (const item of items) if (typeof item === 'string') sum += inv[item] ?? 0;
    if (logs || ores) {
      sum += countItem(snap, (name) => !items.has(name) &&
        (logs && isLogItemName(name) || ores && isOreItemName(name)));
    }
    return sum;
  };

  const countFreeSlots = (snap) => {
    if (Number.isSafeInteger(snap?.emptySlots)) return snap.emptySlots;
    return Math.max(0, 36 - Object.values(snap?.inventory ?? {}).filter((c) => c > 0).length);
  };

  const readBlocks = async (positions) => {
    const unique = [...new Map(positions.map((p) => [keyOf(p), p])).values()];
    const result = new Map();
    for (let i = 0; i < unique.length; i += 128) {
      const { blocks } = await mc.observe({ what: 'blocks', positions: unique.slice(i, i + 128), includeProps: true });
      for (const b of blocks) result.set(keyOf(b.pos), b);
    }
    return result;
  };

  const toolTier = (name) => getCatalog().pickaxeTier(name);
  const tierToPickaxe = (tier) => getCatalog().TIER_TO_PICKAXE?.[Math.max(1, Math.min(5, Math.floor(Number(tier) || 1)))] ?? 'iron_pickaxe';

  const bestPickaxeName = (snap) => {
    const held = snap?.equipment?.hand;
    let best = toolTier(held), bestName = best ? held : null;
    for (const [name, count] of Object.entries(snap?.inventory ?? {})) {
      if (!(count > 0)) continue;
      const t = toolTier(name);
      if (t > best) { best = t; bestName = name; }
    }
    return bestName;
  };
  const bestPickaxeTier = (snap) => toolTier(bestPickaxeName(snap));

  const requiredPickaxeTier = (blockName) => getCatalog().requiredPickaxeTier(blockName);
  const hasPickaxeFor = (snap, blockName) => bestPickaxeTier(snap) >= requiredPickaxeTier(blockName);
  const pickSafeFood = (snap) => getSafeFoodsList().find((f) => (snap?.inventory?.[f] ?? 0) > 0) ?? null;

  const formatItemZh = (name) => {
    const cat = getCatalog();
    return typeof cat.formatItemZh === 'function' ? cat.formatItemZh(name) : stripNs(name);
  };

  const narrate = async (ctx, stage, text, opts = {}) => {
    if (opts.silent === true || ctx?.runtimeCtx?.params?.silent === true) return null;
    if (!ctx || typeof ctx.emit !== 'function') return null;
    const raw = typeof text === 'function' ? text(formatItemZh) : text;
    if (typeof raw !== 'string') return null;
    const clean = raw.replace(/[\r\n]/g, ' ').trim();
    if (!clean || clean.startsWith('/')) return null;
    const cooldownMs = Number.isFinite(opts.cooldownMs) ? opts.cooldownMs : 12_000;
    if (!opts.force && state.lastNarratedAt && (Date.now() - state.lastNarratedAt) < cooldownMs) return null;
    try {
      const res = await ctx.emit(clean);
      if (res?.status === 'ok' && res.sent !== false) {
        state.lastNarratedAt = Date.now();
        state.lastNarratedStage = stage;
      }
      return res;
    } catch {
      return null;
    }
  };

  const retryOnReflexPause = async (fn, opts = {}) => {
    const maxRetries = Math.max(0, opts.maxRetries ?? 3);
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fn(attempt);
      const { isReflexPause, isPartial } = classifyReceipt(res);
      // A pause with proven progress belongs to the caller's residual logic.
      if (!isReflexPause || isPartial || res.status === 'partial' || res.dispatch === 'sent' || attempt >= maxRetries) break;
    }
    return res;
  };

  // Batches may exhaust the equipped stack while another stack of the same item remains.
  const handUse = (initial = null) => {
    let held = initial;
    return {
      reset: () => { held = null; },
      async use(args) {
        const call = () => retryOnReflexPause(() => mc.use(args));
        if (held === args.held) {
          const result = await call();
          const proof = classifyReceipt(result);
          if (proof.isUnknown || !proof.isNotSent || result.reason !== 'held_item_mismatch') return result;
          held = null;
        }
        const eq = await mc.equip({ item: args.held, destination: 'hand' });
        if (!confirmedOk(eq) || eq.equipped === false) {
          return { status: 'blocked', ...mutationFailure(eq, 'equip_failed') };
        }
        held = args.held;
        return call();
      },
    };
  };

  const sweepDrops = async (opts = {}) => {
    const activeMc = opts.mc ?? mc;
    if (opts.collectDrops === false || !activeMc || typeof activeMc.find !== 'function' || typeof activeMc.move !== 'function') {
      return { fatal: null, swept: 0, snap: opts.snap ?? null };
    }
    let snap = opts.snap ?? null, swept = 0;
    const failedDropIds = opts.failedDropIds instanceof Set ? opts.failedDropIds : null;
    const attemptCounts = opts.attemptCounts instanceof Map ? opts.attemptCounts : new Map(), handled = new Set();
    const matchFn = typeof opts.match === 'function' ? opts.match : (typeof opts.match === 'string' ? (n) => stripNs(n) === stripNs(opts.match) : () => true);
    const rankOf = typeof opts.rankOf === 'function' ? opts.rankOf : null;
    const maxMoves = Math.max(1, opts.maxMoves ?? 24), maxPerDrop = Math.max(1, opts.maxAttemptsPerDrop ?? 2);
    const refOrigin = () => snap?.pos ?? opts.origin ?? null;
    const dropDist = (d) => {
      const origin = refOrigin();
      return (d.pos && origin ? Math.hypot(d.pos.x - origin.x, d.pos.z - origin.z) + Math.abs(d.pos.y - origin.y) * 2.5 : (d.distance ?? 99));
    };
    const dropFailKey = (d) => (d?.id != null ? (d.spawnSeq != null ? `${d.id}:${d.item ?? ''}:${d.spawnSeq}` : `${d.id}:${d.item ?? ''}`) : null);
    const isFailedDrop = (d) => {
      if (d?.id == null || !failedDropIds) return false;
      if (d.spawnSeq != null) return Boolean(failedDropIds.has(`${d.id}:${d.item ?? ''}:${d.spawnSeq}`) || failedDropIds.has(d.id));
      return Boolean(failedDropIds.has(`${d.id}:${d.item ?? ''}`) || failedDropIds.has(d.id));
    };
    const markFailedDrop = (d) => {
      const fk = dropFailKey(d);
      if (fk && failedDropIds) failedDropIds.add(fk);
    };
    const keyOf = (d, i) => dropFailKey(d) ?? (d.pos ? `p:${Math.floor(d.pos.x)},${Math.floor(d.pos.y)},${Math.floor(d.pos.z)}` : `i:${i}`);

    for (let step = 0; step < maxMoves; step++) {
      if (opts.budget?.nearLimit?.(2, 4)) break;
      const drops = await activeMc.find({ kind: 'drops', radius: opts.radius ?? 14, limit: opts.limit ?? 24, ...(opts.origin && { origin: opts.origin }) }).catch(() => []);
      const cands = (Array.isArray(drops) ? drops : []).filter((d, i) => d && !handled.has(keyOf(d, i)) && !isFailedDrop(d) && matchFn(d.item));
      if (!cands.length) break;
      cands.sort((a, b) => (rankOf ? rankOf(b.item) - rankOf(a.item) : 0) || (dropDist(a) - dropDist(b)));
      const drop = cands[0], dk = keyOf(drop, step);
      const prevAttempts = attemptCounts.get(dk) ?? 0;
      const attempts = prevAttempts + 1;
      attemptCounts.set(dk, attempts);
      if (attempts > maxPerDrop) { markFailedDrop(drop); handled.add(dk); continue; }
      const timeoutMs = opts.timeoutMs ?? 3500;
      const target = drop.id != null ? { entityId: drop.id } : drop.pos ? { to: drop.pos, range: 1.1 } : null;
      const moveArgs = target && { ...target, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs };
      if (!moveArgs) { handled.add(dk); continue; }
      const prePos = snap?.pos ? { ...snap.pos } : null;
      const mv = await retryOnReflexPause(() => activeMc.move(moveArgs));
      if (classifyReceipt(mv).isUnknown) return { fatal: 'unconfirmed_effect', effects: 'unknown', swept, snap };
      if (classifyReceipt(mv).isPartial && mv.reason === 'target_gone' &&
          !mv.edits?.broken && !mv.edits?.placed && !mv.edits?.opened && !mv.obtained) {
        handled.add(dk);
        if (mv.pos) snap = { ...(snap ?? {}), pos: mv.pos };
        continue;
      }
      if (mv?.pos) snap = { ...(snap ?? {}), pos: mv.pos };
      if (mv?.reached === true && mv?.collected !== true && mv?.status !== 'blocked' && typeof activeMc.wait === 'function') {
        await activeMc.wait({ durationMs: 250, until: 'drop' }).catch(() => {});
      }
      const durableFail = mv?.status === 'blocked' && (mv?.reason === 'no_path' || mv?.reason === 'no_stance');
      const refBefore = prePos ?? opts.origin ?? null;
      const transientSkip = mv?.status === 'blocked' && (
        mv?.reason === 'write_fence' ||
        (mv?.reason === 'search_budget' && (mv?.dispatch === 'notSent' || !refBefore || !mv?.pos || dist3(refBefore, mv.pos) < 0.25))
      );
      if (durableFail) {
        markFailedDrop(drop);
        handled.add(dk);
      } else if (transientSkip) {
        if (prevAttempts > 0) attemptCounts.set(dk, prevAttempts);
        else attemptCounts.delete(dk);
        handled.add(dk);
      } else if (mv?.collected === true || mv?.reason === 'target_missing' || mv?.reason === 'collected_by_other' || mv?.reason === 'drop_vanished' || (mv?.reached === true && attempts >= maxPerDrop)) {
        handled.add(dk);
      }
      if (mv?.collected === true) swept++;
      if (opts.checkSatisfied && (mv?.collected === true || (mv?.obtained ?? 0) > 0 || mv?.reached === true) && typeof activeMc.observe === 'function') {
        snap = await activeMc.observe({ what: 'state' }).catch(() => snap);
        if (opts.checkSatisfied(snap)) break;
      }
    }
    return { fatal: null, swept, snap };
  };

  const eatIfNeeded = async (snap, opts = {}) => {
    if (!mc) return { ate: false, reachedTarget: false, bites: 0, reason: 'no_mc' };
    let cur = snap ?? await mc.observe({ what: 'state' });
    const minFood = opts.minFood ?? 14, maxBites = Math.max(1, opts.maxBites ?? 20);
    if ((cur.food ?? 20) >= minFood) return { ate: false, reachedTarget: true, bites: 0, food: cur.food ?? 20 };
    let bites = 0, lastFood = null, lastRes = null, failReason = null, pauseSkips = 0;

    const runStep = async (fn, isBad, fallback) => {
      const r = await retryOnReflexPause(fn);
      if (classifyReceipt(r).isUnknown) return { fatal: true };
      if (isBad(r)) {
        if (r?.reason === 'paused_by_reflex' && pauseSkips < 4) {
          pauseSkips++;
          return { skip: true };
        }
        failReason = r?.reason ?? fallback;
        return { stop: true };
      }
      return { ok: true, res: r };
    };

    while ((cur.food ?? 20) < minFood && bites < maxBites) {
      const food = pickSafeFood(cur);
      if (!food) { failReason = 'no_safe_food'; break; }
      const eq = await runStep(() => mc.equip({ item: food, destination: 'hand' }), (r) => !confirmedOk(r) || r.equipped === false, 'equip_blocked');
      if (eq.fatal) return { ate: bites > 0, reachedTarget: false, fatal: true, bites, food: cur.food ?? 20, reason: 'unconfirmed_effect', effects: 'unknown' };
      if (eq.skip) continue;
      if (eq.stop) break;
      const prevFood = cur.food ?? 20;
      const use = await runStep(() => mc.use({ via: 'held', held: food, gesture: 'hold', holdMs: 1800 }), (r) => r?.status !== 'ok' && !classifyReceipt(r).isPartial, 'eat_blocked');
      if (use.fatal) return { ate: bites > 0, reachedTarget: false, fatal: true, bites, food: prevFood, reason: 'unconfirmed_effect', effects: 'unknown' };
      if (use.skip) continue;
      if (use.stop) break;
      bites++; lastFood = food; lastRes = use.res;
      cur = await mc.observe({ what: 'state' });
      if ((cur.food ?? 20) <= prevFood) { failReason = 'food_unchanged'; break; }
    }
    const food = cur.food ?? 20, reachedTarget = food >= minFood;
    return {
      ate: bites > 0, reachedTarget, bites, food,
      ...(lastFood && { foodItem: lastFood }),
      ...(lastRes && { res: lastRes }),
      ...(!reachedTarget && failReason && { reason: failReason }),
    };
  };

  const compactCheckpoint = (cp) => {
    if (typeof cp === 'string') return cp.length > 32 ? `${cp.slice(0, 29)}...` : cp;
    if (Array.isArray(cp)) return cp.slice(0, 4).map(compactCheckpoint);
    if (!cp || typeof cp !== 'object') return cp;
    const out = {};
    for (const [k, v] of Object.entries(cp)) {
      if (typeof v === 'string') out[k] = v.length > 32 ? `${v.slice(0, 29)}...` : v;
      else if (Array.isArray(v)) out[k] = v.slice(0, 4).map(compactCheckpoint);
      else if (v && typeof v === 'object') out[k] = compactCheckpoint(v);
      else out[k] = v;
    }
    return out;
  };
  const buildReceipt = (fields = {}) => {
    const receipt = { status: fields.status ?? 'ok', playbook: fields.playbook ?? state.playbook ?? 'unknown' };
    for (const k of RECEIPT_FIELDS) if (fields[k] !== undefined) receipt[k] = fields[k];
    if (JSON.stringify(receipt).length <= 400) return receipt;
    const compact = { ...receipt };
    if (Array.isArray(compact.decision) && compact.decision.length > 2) compact.decision = compact.decision.slice(0, 2);
    if (typeof compact.reason === 'string' && compact.reason.length > 64) compact.reason = compact.reason.slice(0, 61) + '...';
    if (compact.checkpoint !== undefined) compact.checkpoint = compactCheckpoint(compact.checkpoint);
    if (JSON.stringify(compact).length > 400 && compact.bookState && typeof compact.bookState === 'object') {
      compact.bookState = {
        ...compact.bookState,
        failedClusters: Array.isArray(compact.bookState.failedClusters) ? compact.bookState.failedClusters.slice(-4) : [],
        failedDropIds: Array.isArray(compact.bookState.failedDropIds) ? compact.bookState.failedDropIds.slice(-4) : [],
      };
    }
    if (JSON.stringify(compact).length > 400) delete compact.stateSummary;
    if (JSON.stringify(compact).length > 400) delete compact.decision;
    if (JSON.stringify(compact).length > 400) delete compact.checkpoint;
    return compact;
  };

  const summarizeState = (snap) => {
    if (!snap) return null;
    const pos = snap.pos ? { x: Math.round(snap.pos.x), y: Math.round(snap.pos.y), z: Math.round(snap.pos.z) } : undefined;
    return {
      ...(pos && { pos }),
      ...(snap.health !== undefined && { health: snap.health }),
      ...(snap.food !== undefined && { food: snap.food }),
      ...(snap.emptySlots !== undefined && { freeSlots: snap.emptySlots }),
    };
  };

  const failReceipt = async (opts = {}) => {
    let s = opts.snap ?? null;
    if (!s && opts.observe !== false && mc && typeof mc.observe === 'function') {
      s = await mc.observe({ what: 'state' }).catch(() => opts.fallbackSnap ?? null);
    }
    const { snap: _s, fallbackSnap: _fb, observe: _o, ...fields } = opts;
    return buildReceipt({
      status: 'escalate',
      ...fields,
      ...(s && { stateSummary: summarizeState(s) }),
    });
  };

  const moveSegmented = async (target, opts = {}) => {
    if (!mc) throw new Error('mc is required for moveSegmented.');
    const route = opts.route ?? 'wilderness';
    const rawRange = opts.range ?? (opts.near ? 3 : 1.5);
    const mcMoveRange = Math.max(0, Math.min(8, rawRange));
    const totalTimeoutMs = opts.timeoutMs ?? 25_000;
    const maxRetries = opts.maxRetries ?? 2;
    const startedAt = Date.now();
    const clampMs = (ms) => Math.max(1000, Math.min(120_000, Math.floor(ms)));
    const remCap = (cap, used) => route === 'safe' ? 0 : Math.max(0, cap - used);
    let snap = opts.snap ?? null, cur = snap?.pos ?? null, totalBroken = 0, totalPlaced = 0, attempts = 0, effects = 'confirmed';

    const goalPos = opts.entityId != null ? null : (opts.near ?? opts.to ?? target);
    const goalTarget = goalPos ? (opts.near ? { x: Math.floor(goalPos.x) + 0.5, y: Math.floor(goalPos.y) + 0.5, z: Math.floor(goalPos.z) + 0.5 } : goalPos) : null;
    const moveResult = (reached, ov = {}) => ({
      ...(ov.raw ?? {}),
      status: ov.status ?? (reached ? 'ok' : 'blocked'),
      reached,
      ...(cur && { pos: cur }),
      ...(goalTarget && cur && { distance: dist3(cur, reached ? goalTarget : goalPos) }),
      edits: { broken: totalBroken, placed: totalPlaced },
      attempts,
      effects,
      ...(ov.reason !== undefined && { reason: ov.reason }),
    });
    const unkResult = (r) => moveResult(false, { raw: r, reason: r.reason });

    const runMoveHop = async (args, caps) => {
      let res, remaining;
      do {
        res = await retryOnReflexPause(async () => {
          remaining = { maxBreak: remCap(caps.maxBreak, totalBroken), maxPlace: remCap(caps.maxPlace, totalPlaced) };
          const left = totalTimeoutMs - (Date.now() - startedAt);
          if (attempts > 0 && left < 1000) return { reason: 'timeout' };
          attempts++;
          const r = await mc.move({ ...args, ...moveEditCaps(remaining), timeoutMs: clampMs(left) });
          totalBroken += r?.edits?.broken ?? 0;
          totalPlaced += r?.edits?.placed ?? 0;
          if (r?.pos) cur = r.pos;
          const proof = classifyReceipt(r);
          if (proof.isUnknown) effects = 'unknown';
          else if (proof.isPartial) effects = 'partial';
          return r;
        });
      } while (effects !== 'unknown' && canContinueEditLeg(res, remaining) && Date.now() - startedAt + 1000 <= totalTimeoutMs);
      return res;
    };

    const routeOpts = {
      ...(opts.allowBridge !== undefined && route === 'wilderness' && { allowBridge: opts.allowBridge }),
      ...(opts.allowPillar !== undefined && route === 'wilderness' && { allowPillar: opts.allowPillar }),
      ...(opts.leash && { leash: opts.leash }),
    };

    if (opts.entityId != null) {
      const res = await runMoveHop({
        entityId: opts.entityId, range: mcMoveRange, route, ...routeOpts,
      }, { maxBreak: opts.maxBreak ?? 16, maxPlace: opts.maxPlace ?? 16 });
      return res && typeof res === 'object' ? { ...res, edits: { broken: totalBroken, placed: totalPlaced }, effects, attempts } : res;
    }

    const isWithinGoal = (p) => (!opts.near && dist3(p, goalPos) <= rawRange);
    if (!snap) snap = await mc.observe({ what: 'state' });
    cur = snap?.pos;
    if (!cur) return moveResult(false, { reason: 'position_unobserved' });
    let totalDist = dist3(cur, goalPos);
    if (isWithinGoal(cur)) return moveResult(true);

    const hasExplicitSeg = Number.isFinite(opts.segmentDist) && opts.segmentDist > 0;
    const requestedSpan = hasExplicitSeg ? Math.max(1, opts.segmentDist) : 48;
    const segmentDist = Math.abs(cur.y - goalPos.y) > 24 ? Math.min(requestedSpan, 24) : requestedSpan;
    const maxHops = Number.isFinite(segmentDist) ? Math.max(2, Math.ceil(totalDist / segmentDist) + 2) : 1;
    let hopBudget = maxHops, relaxedRecoveryUsed = false;
    const defaultPlace = 16;
    const totalMaxBreak = opts.maxBreak ?? (hasExplicitSeg ? Math.min(128, Math.max(16, maxHops * 12)) : 32);
    const totalMaxPlace = opts.maxPlace ?? (hasExplicitSeg ? Math.min(128, Math.max(16, maxHops * 12)) : defaultPlace);
    const budgetCaps = { maxBreak: totalMaxBreak, maxPlace: totalMaxPlace };
    const isRetryable = (r) => !classifyReceipt(r).isUnknown && (r?.status === 'blocked' || r?.status === 'partial') &&
      (classifyReceipt(r).isNotSent || r?.reason === 'search_budget' || r?.reason === 'no_stance') &&
      (r.reason === undefined || RETRYABLE_MOVE_REASONS.has(r.reason));

    const probeFn = typeof globalThis !== 'undefined'
      ? (globalThis.__BOX_HELPERS?.probeTerrainWaypoint ?? globalThis.__MINING_HELPERS?.probeTerrainWaypoint ?? null)
      : null;

    for (let hop = 0; hop < hopBudget; hop++) {
      totalDist = dist3(cur, goalPos);
      if (isWithinGoal(cur)) return moveResult(true);
      const remWall = totalTimeoutMs - (Date.now() - startedAt);
      if (hop > 0 && remWall < 1000) return moveResult(false, { reason: 'timeout' });
      const isFinalHop = !Number.isFinite(segmentDist) || totalDist <= segmentDist;
      const hopStartCur = { ...cur }, hopStartDist = totalDist;

      let moveArgs = isFinalHop && opts.near ? { near: floorPos(goalPos), range: mcMoveRange } : { to: goalPos, range: mcMoveRange };
      if (!isFinalHop) {
        const stepRatio = segmentDist / totalDist;
        const interp = { x: Number((cur.x + (goalPos.x - cur.x) * stepRatio).toFixed(2)), y: Number((cur.y + (goalPos.y - cur.y) * stepRatio).toFixed(2)), z: Number((cur.z + (goalPos.z - cur.z) * stepRatio).toFixed(2)) };
        const probed = typeof probeFn === 'function' ? await probeFn(mc, cur, interp) : { kind: 'unchanged', point: interp };
        const hopRange = Math.min(2.5, Math.max(0.8, Number((segmentDist * 0.6).toFixed(2))));
        const cf = floorPos(cur), curCell = cellKey(cf.x, cf.y, cf.z), minAdv = Math.min(1.5, segmentDist * 0.25);
        const okWp = (pt) => pt && keyOf(floorPos(pt)) !== curCell && dist3(pt, cur) > hopRange &&
          dist3(pt, cur) <= segmentDist + hopRange && dist3(pt, goalPos) < totalDist - minAdv;
        const wp = okWp(probed.point) ? probed.point : interp;
        if (!okWp(wp)) return moveResult(false, { reason: 'no_progress' });
        moveArgs = { to: wp, range: hopRange };
      }
      moveArgs = { ...moveArgs, route, ...routeOpts };

      const beforeB = remCap(totalMaxBreak, totalBroken), beforeP = remCap(totalMaxPlace, totalPlaced);
      let res = await runMoveHop(moveArgs, budgetCaps);
      if (classifyReceipt(res).isUnknown) return unkResult(res);

      let lastTriedRange = moveArgs.range ?? 1.5;
      const isFinalDone = (r, tried) => Boolean(isWithinGoal(cur) || (isFinalHop && r?.reached === true && tried <= rawRange + 1e-6 && (Boolean(opts.near) || !r.pos)));
      let hopProgressed = Boolean(res?.reached);
      if (!isFinalDone(res, lastTriedRange) && !hopProgressed) {
        let prevRange = lastTriedRange, prevB = beforeB, prevP = beforeP, prevPose = hopStartCur;
        for (let retry = 0; retry < maxRetries && isRetryable(res); retry++) {
          const retryRemWall = totalTimeoutMs - (Date.now() - startedAt);
          if (retryRemWall < 1000) break;
          const rB = remCap(totalMaxBreak, totalBroken), rP = remCap(totalMaxPlace, totalPlaced), base = moveArgs.range ?? 1.5;
          const relaxed = Number((isFinalHop ? Math.min(8, Math.max(base, Math.min(4.2, base + 0.8 * (retry + 1)))) : Math.min(4.5, Math.max(base, base + (retry + 1)))).toFixed(2));
          const advanced = dist3(cur, prevPose) >= 0.25;
          if (!advanced && relaxed <= prevRange + 1e-6 && rB === prevB && rP === prevP) break;
          if (!hasExplicitSeg && (res?.reason === 'no_path' || res?.reason === 'no_stance') && dist3(hopStartCur, cur) < 0.25 && dist3(cur, goalPos) > relaxed + 4.0) break;
          prevRange = lastTriedRange = relaxed; prevB = rB; prevP = rP; prevPose = cur;
          res = await runMoveHop({ ...moveArgs, range: relaxed }, budgetCaps);
          if (classifyReceipt(res).isUnknown) return unkResult(res);
          if (isWithinGoal(cur)) { hopProgressed = true; break; }
          if (res?.reached) {
            if (relaxed <= rawRange + 1e-6 || !isFinalHop || dist3(cur, goalPos) < hopStartDist - 0.1) hopProgressed = true;
            break;
          }
        }
      }
      if (hopProgressed) {
        if (isFinalDone(res, lastTriedRange)) return moveResult(true, { raw: res });
        if (dist3(hopStartCur, cur) < 0.25 && dist3(cur, goalPos) >= hopStartDist - 0.1) {
          return moveResult(false, { raw: res, status: 'blocked', reason: isFinalHop ? 'out_of_reach' : 'no_progress' });
        }
        if (isFinalHop) {
          if (lastTriedRange > rawRange + 1e-6) relaxedRecoveryUsed = true;
          if (hopBudget < maxHops + 4) hopBudget++;
        }
        continue;
      }
      return moveResult(false, { raw: res, status: 'blocked', reason: res?.reason ?? 'out_of_reach' });
    }
    return isWithinGoal(cur) ? moveResult(true) : moveResult(false, { reason: relaxedRecoveryUsed ? 'out_of_reach' : 'hop_limit' });
  };

  const moveSafeOrThroughDoor = async (target, opts = {}) => {
    const first = await moveSegmented(target, { ...opts, route: 'safe' });
    if (first && !first.reached && !classifyReceipt(first).isUnknown && first.reason === 'no_path' && opts.allowDoorFallback !== false) {
      const retry = await moveSegmented(target, {
        ...opts,
        route: 'wilderness',
        maxBreak: 0,
        maxPlace: 0,
        allowBridge: false,
        allowPillar: false,
        ...(first.pos ? { snap: { ...(opts.snap ?? {}), pos: first.pos } } : {}),
      });
      return retry && typeof retry === 'object' ? {
        ...retry,
        effects: classifyReceipt(retry).isUnknown ? 'unknown' : first.effects === 'partial' ? 'partial' : retry.effects,
        edits: { broken: (first.edits?.broken ?? 0) + (retry.edits?.broken ?? 0), placed: (first.edits?.placed ?? 0) + (retry.edits?.placed ?? 0) },
        attempts: (first.attempts ?? 0) + (retry.attempts ?? 0),
      } : retry;
    }
    return first;
  };

  return {
    get catalog() { return getCatalog(); },
    getCatalog,
    stripNs,
    countItem,
    countFreeSlots,
    toolTier,
    tierToPickaxe,
    bestPickaxeTier,
    bestPickaxeName,
    requiredPickaxeTier,
    hasPickaxeFor,
    pickSafeFood,
    eatIfNeeded,
    sweepDrops,
    moveSafeOrThroughDoor,
    itemVariantSig,
    matchesItemVariant,
    retryOnReflexPause,
    moveEditCaps,
    canContinueEditLeg,
    handUse,
    moveSegmented,
    narrate,
    formatItemZh,
    buildReceipt,
    failReceipt,
    summarizeState,
    isProtectedKeepItem,
    isLogItemName,
    isOreItemName,
    isHighValueDrop,
    get SAFE_FOODS() { return Object.freeze([...getSafeFoodsList()]); },
    dist3,
    runtimePoint,
    floorPos,
    cellKey,
    UP,
    CARDINAL,
    atY,
    keyOf,
    isAir,
    isSource,
    confirmedOk,
    classifyReceipt,
    mutationFailure,
    mutationReason,
    workCoverage,
    playerWindowSlot,
    boxFrom,
    boxWithin,
    columns,
    readBlocks,
    durabilityLeft,
  };
}
