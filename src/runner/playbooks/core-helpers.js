export function stripNs(name) {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

const canonVal = (v) => {
  if (v == null) return undefined;
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonVal);
  if (ArrayBuffer.isView(v)) return v instanceof DataView ? Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) : Array.from(/** @type {any} */ (v));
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
    const loc = globalThis.__LOCALE_ZH;
    if (typeof loc?.formatItemZh === 'function') return loc.formatItemZh(name);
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

  const withReflexSafeHand = async (item, fn, opts = {}) => {
    const destination = opts.destination ?? 'hand';
    const equipItem = async () => {
      if (!item) return { status: 'ok', effects: 'confirmed', equipped: true };
      const eq = await mc.equip({ item, destination });
      if (!confirmedOk(eq) || eq.equipped === false) {
        return { status: 'blocked', ...mutationFailure(eq, 'equip_failed') };
      }
      return eq;
    };
    return retryOnReflexPause(async () => {
      const eq = await equipItem();
      if (!confirmedOk(eq) || eq.equipped === false) return eq;
      const res = await fn();
      const proof = classifyReceipt(res);
      if (!proof.isUnknown && proof.isNotSent && res?.reason === 'held_item_mismatch' && item) {
        const reEq = await equipItem();
        if (!confirmedOk(reEq) || reEq.equipped === false) return reEq;
        return fn();
      }
      return res;
    }, opts);
  };

  // Batches may exhaust the equipped stack while another stack of the same item remains.
  const handUse = (initial = null) => {
    let held = initial;
    return {
      reset: () => { held = null; },
      async use(args) {
        if (held === args.held) {
          const result = await retryOnReflexPause(() => mc.use(args));
          const proof = classifyReceipt(result);
          if (proof.isUnknown || !proof.isNotSent || result.reason !== 'held_item_mismatch') return result;
          held = null;
        }
        const res = await withReflexSafeHand(args.held, () => mc.use(args));
        if (confirmedOk(res)) held = args.held;
        else held = null;
        return res;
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
      const timeoutMs = opts.timeoutMs ?? 8000;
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
      const use = await runStep(() => mc.use({ via: 'held', held: food, gesture: 'hold', holdMs: 2100 }), (r) => r?.status !== 'ok' && !classifyReceipt(r).isPartial, 'eat_blocked');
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
    /** @type {Record<string, any>} */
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

  const isOsc = (r) => r?.reason === 'oscillation_loop' || r?.diagnosis?.code === 'oscillation_loop';
  const clampTo = (ms) => Math.max(1000, Math.min(120_000, Math.floor(ms)));

  const moveSegmented = async (target, o = {}) => {
    if (!mc) throw new Error('mc is required for moveSegmented.');
    const rt = o.route ?? 'wilderness', rr = o.range ?? (o.near ? 3 : 1.5), mr = Math.max(0, Math.min(8, rr));
    const hasTo = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0, lim = hasTo ? o.timeoutMs : 120_000, mrty = o.maxRetries ?? 2, t0 = Date.now();
    const rc = (c, u) => (rt === 'safe' ? 0 : Math.max(0, c - u));
    let sn = o.snap ?? null, cur = sn?.pos ?? null, brk = 0, plc = 0, att = 0, fx = 'confirmed';
    const ro = { ...(o.allowBridge != null && rt === 'wilderness' && { allowBridge: o.allowBridge }), ...(o.allowPillar != null && rt === 'wilderness' && { allowPillar: o.allowPillar }), ...(o.leash && { leash: o.leash }) };
    const hop = async (a, caps) => {
      let r, rem;
      do {
        r = await retryOnReflexPause(async () => {
          rem = { maxBreak: rc(caps.maxBreak, brk), maxPlace: rc(caps.maxPlace, plc) };
          const left = lim - (Date.now() - t0);
          if (att > 0 && left < 1000) return { reason: 'timeout' };
          att++;
          const res = await mc.move({ ...a, ...moveEditCaps(rem), ...(hasTo && { timeoutMs: clampTo(left) }) });
          brk += res?.edits?.broken ?? 0; plc += res?.edits?.placed ?? 0;
          if (res?.pos) cur = res.pos;
          const pr = classifyReceipt(res);
          if (pr.isUnknown) fx = 'unknown'; else if (pr.isPartial && fx !== 'unknown') fx = 'partial';
          return res;
        });
      } while (fx !== 'unknown' && canContinueEditLeg(r, rem) && Date.now() - t0 + 1000 <= lim);
      return r;
    };
    if (o.entityId != null) {
      const r = await hop({ entityId: o.entityId, range: mr, route: rt, ...ro }, { maxBreak: o.maxBreak ?? 16, maxPlace: o.maxPlace ?? 16 });
      return r && typeof r === 'object' ? { ...r, edits: { broken: brk, placed: plc }, effects: fx, attempts: att } : r;
    }
    const gp = o.near ?? o.to ?? target, gt = o.near ? { x: Math.floor(gp.x) + .5, y: Math.floor(gp.y) + .5, z: Math.floor(gp.z) + .5 } : gp;
    const out = (ok, ov = {}) => ({ ...(ov.raw ?? {}), status: ov.status ?? (ok ? 'ok' : 'blocked'), reached: ok, ...(cur && { pos: cur, distance: dist3(cur, ok ? gt : gp) }), edits: { broken: brk, placed: plc }, attempts: att, effects: fx, ...(ov.reason !== undefined && { reason: ov.reason }) });
    const inG = (p) => !o.near && dist3(p, gp) <= rr;
    if (!sn) sn = await mc.observe({ what: 'state' });
    cur = sn?.pos;
    if (!cur) return out(false, { reason: 'position_unobserved' });
    let td = dist3(cur, gp);
    if (inG(cur)) return out(true);
    const hasSeg = Number.isFinite(o.segmentDist) && o.segmentDist > 0, sd = hasSeg ? Math.max(1, o.segmentDist) : Infinity;
    const mh = Number.isFinite(sd) ? Math.max(2, Math.ceil(td / sd) + 2) : 2;
    let hb = mh, relU = false;
    const caps = { maxBreak: o.maxBreak ?? (hasSeg ? Math.min(128, Math.max(16, mh * 12)) : 32), maxPlace: o.maxPlace ?? (hasSeg ? Math.min(128, Math.max(16, mh * 12)) : 16) };
    const rOk = (r) => { const p = classifyReceipt(r); return !p.isUnknown && !isOsc(r) && (r?.status === 'blocked' || r?.status === 'partial') && (p.isNotSent || r?.reason === 'search_budget' || r?.reason === 'no_stance') && (r.reason === undefined || RETRYABLE_MOVE_REASONS.has(r.reason)); };
    const probe = globalThis.__BOX_HELPERS?.probeTerrainWaypoint ?? globalThis.__MINING_HELPERS?.probeTerrainWaypoint ?? null;
    for (let h = 0; h < hb; h++) {
      td = dist3(cur, gp);
      if (inG(cur)) return out(true);
      if (h > 0 && lim - (Date.now() - t0) < 1000) return out(false, { reason: 'timeout' });
      const fin = !Number.isFinite(sd) || td <= sd, hs = { ...cur }, hd = td;
      let a = fin && o.near ? { near: floorPos(gp), range: mr } : { to: gp, range: mr };
      if (!fin) {
        const s = sd / td, ip = { x: +(cur.x + (gp.x - cur.x) * s).toFixed(2), y: +(cur.y + (gp.y - cur.y) * s).toFixed(2), z: +(cur.z + (gp.z - cur.z) * s).toFixed(2) };
        const hr = Math.min(2.5, Math.max(.8, +(sd * .6).toFixed(2))), cf = floorPos(cur), cc = cellKey(cf.x, cf.y, cf.z), ma = Math.min(1.5, sd * .25);
        const okW = (p) => p && keyOf(floorPos(p)) !== cc && dist3(p, cur) > hr && dist3(p, cur) <= sd + hr && dist3(p, gp) < td - ma;
        const pr = typeof probe === 'function' ? await probe(mc, cur, ip) : null, wp = okW(pr?.point) ? pr.point : ip;
        if (!okW(wp)) return out(false, { reason: 'no_progress' });
        a = { to: wp, range: hr };
      }
      a = { ...a, route: rt, ...ro };
      let r = await hop(a, caps), lr = a.range ?? 1.5, pR = lr, pB = rc(caps.maxBreak, brk), pP = rc(caps.maxPlace, plc), pPos = hs;
      if (classifyReceipt(r).isUnknown) return out(false, { raw: r, reason: r.reason });
      const done = (x, tr) => Boolean(inG(cur) || (fin && x?.reached === true && tr <= rr + 1e-6 && (Boolean(o.near) || !x.pos)));
      let prog = Boolean(r?.reached);
      for (let k = 0; !done(r, lr) && !prog && k < mrty && rOk(r) && lim - (Date.now() - t0) >= 1000; k++) {
        const rB = rc(caps.maxBreak, brk), rP = rc(caps.maxPlace, plc), bs = a.range ?? 1.5;
        const rel = +(fin ? Math.min(8, Math.max(bs, Math.min(4.2, bs + .8 * (k + 1)))) : Math.min(4.5, Math.max(bs, bs + k + 1))).toFixed(2);
        if ((dist3(cur, pPos) < .25 && rel <= pR + 1e-6 && rB === pB && rP === pP) || (!hasSeg && (r?.reason === 'no_path' || r?.reason === 'no_stance') && dist3(hs, cur) < .25 && dist3(cur, gp) > rel + 4)) break;
        pR = lr = rel; pB = rB; pP = rP; pPos = cur;
        r = await hop({ ...a, range: rel }, caps);
        if (classifyReceipt(r).isUnknown) return out(false, { raw: r, reason: r.reason });
        if (inG(cur) || (r?.reached && (rel <= rr + 1e-6 || !fin || dist3(cur, gp) < hd - .1))) { prog = true; break; }
        if (r?.reached) break;
      }
      if (!prog) return out(false, { raw: r, status: 'blocked', reason: r?.reason ?? 'out_of_reach' });
      if (done(r, lr)) return out(true, { raw: r });
      if (dist3(hs, cur) < .25 && dist3(cur, gp) >= hd - .1) return out(false, { raw: r, status: 'blocked', reason: fin ? 'out_of_reach' : 'no_progress' });
      if (fin) { if (lr > rr + 1e-6) relU = true; if (hb < mh + 4) hb++; }
    }
    return inG(cur) ? out(true) : out(false, { reason: relU ? 'out_of_reach' : 'hop_limit' });
  };

  const moveSafeOrThroughDoor = async (target, opts = {}) => {
    const first = await moveSegmented(target, { ...opts, route: 'safe' });
    if (first && !first.reached && !classifyReceipt(first).isUnknown && first.reason === 'no_path' && opts.allowDoorFallback !== false) {
      const retry = await moveSegmented(target, { ...opts, route: 'wilderness', maxBreak: 0, maxPlace: 0, allowBridge: false, allowPillar: false, ...(first.pos ? { snap: { ...(opts.snap ?? {}), pos: first.pos } } : {}) });
      return retry && typeof retry === 'object' ? { ...retry, effects: classifyReceipt(retry).isUnknown ? 'unknown' : first.effects === 'partial' ? 'partial' : retry.effects, edits: { broken: (first.edits?.broken ?? 0) + (retry.edits?.broken ?? 0), placed: (first.edits?.placed ?? 0) + (retry.edits?.placed ?? 0) }, attempts: (first.attempts ?? 0) + (retry.attempts ?? 0) } : retry;
    }
    return first;
  };
  return { get catalog() { return getCatalog(); }, getCatalog, stripNs, countItem, countFreeSlots, toolTier, tierToPickaxe, bestPickaxeTier, bestPickaxeName, requiredPickaxeTier, hasPickaxeFor, pickSafeFood, eatIfNeeded, sweepDrops, moveSafeOrThroughDoor, itemVariantSig, matchesItemVariant, retryOnReflexPause, withReflexSafeHand, moveEditCaps, canContinueEditLeg, handUse, moveSegmented, narrate, formatItemZh, buildReceipt, failReceipt, summarizeState, isProtectedKeepItem, isLogItemName, isOreItemName, isHighValueDrop, get SAFE_FOODS() { return Object.freeze([...getSafeFoodsList()]); }, dist3, runtimePoint, floorPos, cellKey, UP, CARDINAL, atY, keyOf, isAir, isSource, confirmedOk, classifyReceipt, mutationFailure, mutationReason, workCoverage, playerWindowSlot, boxFrom, boxWithin, columns, readBlocks, durabilityLeft };
}
