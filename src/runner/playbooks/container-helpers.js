const STORAGE_CONTAINER_EXACT = new Set(['chest', 'trapped_chest', 'barrel', 'shulker_box']);
export const STORAGE_WINDOW_FAMILIES = Object.freeze(['storage', 'chest', 'trapped_chest', 'barrel', 'shulker_box']);
const STORAGE_RAW_TYPES = new Set(['storage', 'container', 'chest', 'trapped_chest', 'barrel', 'ender_chest', 'shulker_box']);
const FURNACE_WINDOW_FAMILIES = new Set(['furnace', 'blast_furnace', 'smoker']);

const stripNs = (name) => (typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '');
const cellKey = (x, y, z) => `${x},${y},${z}`;
const floorPos = (p) => ({ x: Math.floor(p?.x ?? 0), y: Math.floor(p?.y ?? 0), z: Math.floor(p?.z ?? 0) });

export function isStorageContainerBlock(name) {
  const c = stripNs(name);
  return Boolean(c && (STORAGE_CONTAINER_EXACT.has(c) || c.endsWith('_shulker_box')));
}

function containerSummary(slots, lastSeen) {
  if (!Array.isArray(slots)) return { contents: 'never_inspected' };
  const stacks = slots.filter(s => s && (s.count > 0 || s.state === 'present_unknown')).length;
  const contents = lastSeen ? (lastSeen.stale ? 'cached_stale' : 'last_seen') : (stacks === 0 ? 'inspected_empty' : 'inspected_nonempty');
  return { contents, stacks, ...(Number.isFinite(lastSeen?.updatedAt) && { lastSeenAt: lastSeen.updatedAt }) };
}

export function canonicalChestKey(pos, partnerPos = null) {
  const p1 = floorPos(pos);
  const k1 = cellKey(p1.x, p1.y, p1.z);
  if (partnerPos && Number.isFinite(partnerPos.x) && Number.isFinite(partnerPos.y) && Number.isFinite(partnerPos.z)) {
    const p2 = floorPos(partnerPos);
    const k2 = cellKey(p2.x, p2.y, p2.z);
    if (k2 !== k1) return k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
  }
  return k1;
}

export function windowMatchesFamilies(win, opened, acceptFamilies) {
  if (!Array.isArray(acceptFamilies) || acceptFamilies.length === 0) return true;
  if (!win || win.isPlayerInventory === true) return false;
  const accepted = acceptFamilies.map(stripNs).filter(Boolean);
  if (accepted.length === 0) return true;
  const rawType = stripNs(win.family ?? win.type ?? opened?.window?.family ?? opened?.window?.type ?? '');
  if (rawType === 'player') return false;
  if (rawType) {
    const okType = accepted.some((fam) =>
      rawType === fam ||
      ((fam === 'storage' || STORAGE_RAW_TYPES.has(fam)) && (STORAGE_RAW_TYPES.has(rawType) || rawType.endsWith('_shulker_box') || rawType.startsWith('generic_9x'))) ||
      (fam.endsWith('shulker_box') && (rawType.endsWith('shulker_box') || rawType === 'generic_9x3')) ||
      ((fam === 'crafting_table' || fam === 'crafting') && (rawType === 'crafting' || rawType === 'crafting_table'))
    );
    if (!okType) return false;
  }
  if (Number.isInteger(win.inventoryStart)) {
    if (accepted.every((f) => FURNACE_WINDOW_FAMILIES.has(f)) && win.inventoryStart !== 3) return false;
    if (accepted.every((f) => f === 'storage' || isStorageContainerBlock(f) || f === 'ender_chest') && win.inventoryStart < 27) return false;
  }
  return true;
}

export function createContainerHelpers(mc, _state, core) {
  const { dist3, itemVariantSig, matchesItemVariant, retryOnReflexPause, moveSegmented, moveSafeOrThroughDoor, classifyReceipt } = core;

  const withContainerWindow = async (pos, opts = {}, fn) => {
    const activeMc = opts.mc ?? mc;
    if (!activeMc || typeof activeMc.use !== 'function' || typeof activeMc.window !== 'function') return { ok: false, reason: 'no_mc' };
    const maxDist = Number.isFinite(opts.maxDist) ? opts.maxDist : 3.8, approachRange = Number.isFinite(opts.approachRange) ? opts.approachRange : 3, route = opts.route ?? 'safe';
    let snap = opts.snap ?? null;
    const refSnap = async () => { if (typeof activeMc.observe === 'function') snap = await activeMc.observe({ what: 'state' }).catch(() => snap); };
    const tryApp = async (r = approachRange) => {
      const o = { near: pos, range: r, snap, ...(opts.openTimeoutMs != null && { timeoutMs: opts.openTimeoutMs }) };
      const mv = route === 'safe' && opts.allowDoorFallback !== false ? await moveSafeOrThroughDoor(pos, o) : await moveSegmented(pos, { ...o, route });
      if (classifyReceipt(mv).isUnknown) return { ok: false, fatal: true, ...core.mutationFailure(mv), snap };
      if (!mv?.reached) return { ok: false, moveFailed: true, reason: mv?.reason ?? 'no_path', snap };
      if (mv?.pos) snap = { ...(snap ?? {}), pos: mv.pos };
      return null;
    };
    if (opts.approach !== false && typeof activeMc.move === 'function') {
      if (!snap?.pos) await refSnap();
      if (snap?.pos && dist3(snap.pos, pos) > maxDist) { const e = await tryApp(); if (e) return e; }
    }
    const useArgs = { via: 'block', aim: { pos }, want: { window: true }, autoApproach: opts.approach !== false, ...(Number.isSafeInteger(opts.openTimeoutMs) && opts.openTimeoutMs > 0 && { timeoutMs: opts.openTimeoutMs }) };
    let opened = await retryOnReflexPause(() => activeMc.use(useArgs));
    if (opened?.status === 'blocked' && opened.reason === 'out_of_reach' && !classifyReceipt(opened).isUnknown && opts.approach !== false && typeof activeMc.move === 'function') {
      await refSnap();
      const e = await tryApp(snap?.pos ? Math.min(approachRange, Math.max(0.1, Number((dist3(snap.pos, pos) * 0.5).toFixed(2)))) : Math.min(approachRange, 1.5));
      if (e) return e;
      opened = await retryOnReflexPause(() => activeMc.use(useArgs));
    }
    if (classifyReceipt(opened).isUnknown) return { ok: false, fatal: true, ...core.mutationFailure(opened), opened, snap };
    if (opened?.status !== 'ok') return { ok: false, openFailed: true, reason: opened?.reason ?? 'window_open_failed', opened, snap };
    opts.onOpened?.(opened);

    const expId = opened?.window?.id ?? null, expGen = opened?.window?.generation ?? opened?.window?.windowGeneration ?? null;
    const win = await activeMc.observe({ what: 'window' }).catch(() => null);
    const actId = win?.id ?? null, actGen = win?.windowGeneration ?? win?.generation ?? null;
    const mkFence = (id, gen) => ({ ...(id != null && { windowId: id }), ...(gen != null && { generation: gen }) });
    const closeWin = async (cArgs) => {
      let receipt;
      try {
        receipt = await retryOnReflexPause(() => activeMc.window({ action: 'close', ...cArgs }));
      } catch (err) {
        receipt = { ...err?.details, reason: err?.details?.reason ?? err?.code?.toLowerCase() };
      }
      const { isUnknown, isNotSent } = classifyReceipt(receipt);
      const closeReason = receipt?.reason ?? 'window_close_failed';
      if (isUnknown) return { closeUnconfirmed: true, closeReason, closeEffects: 'unknown' };
      if (core.confirmedOk(receipt)) return {};
      if (isNotSent && closeReason === 'window_stale') {
        if (!win?.cursor) return {};
        const live = await activeMc.observe({ what: 'window' }).catch(() => null);
        if (live && !live.cursor && !live.inventoryStateStale) return {};
        return { closeUnconfirmed: true, closeReason: 'cursor_unknown', closeEffects: 'unknown' };
      }
      return { closeBlocked: true, closeReason };
    };
    if (!win || win.isPlayerInventory === true || (expId !== null && actId !== expId) || (expGen !== null && actGen !== expGen)) {
      const mArgs = mkFence(expId, expGen);
      return { ok: false, reason: 'window_mismatch', ...(await closeWin(mArgs)), opened, win, fenceArgs: mArgs, snap };
    }
    const fenceWinId = expId ?? actId, fenceWinGen = expGen ?? actGen, fenceArgs = mkFence(fenceWinId, fenceWinGen);
    if (opts.acceptFamilies && !windowMatchesFamilies(win, opened, opts.acceptFamilies)) {
      const actualType = stripNs(win.family ?? win.type ?? opened?.window?.family ?? opened?.window?.type ?? '') || null;
      return { ok: false, reason: 'incompatible_window_type', actualType, ...(await closeWin(fenceArgs)), opened, win, fenceArgs, snap };
    }
    if (win.cursor) return { ok: false, reason: 'cursor_dirty', ...(await closeWin(fenceArgs)), opened, win, fenceArgs, snap };
    let value, closeMeta;
    try { value = typeof fn === 'function' ? await fn(win, { opened, fenceArgs, winId: fenceWinId, winGen: fenceWinGen, snap }) : null; }
    finally { closeMeta = await closeWin(fenceArgs); }
    return { ok: true, value, ...closeMeta, opened, win, fenceArgs, snap };
  };

  const resolveExactPartnerPos = async (_mc, _pos, invStart, _blk, _kp, opened, win) => {
    if (!Number.isInteger(invStart) || invStart < 54) return null;
    const live = opened?.window?.partnerPos ?? win?.partnerPos ?? opened?.partnerPos ?? null;
    return live && Number.isFinite(live.x) && Number.isFinite(live.y) && Number.isFinite(live.z) ? floorPos(live) : null;
  };

  const findWindowDestSlot = (usedMap, minSlot, maxSlot, itemOrName, stackLimit, blockedDest = null) => {
    const wName = typeof itemOrName === 'string' ? stripNs(itemOrName) : stripNs(itemOrName?.name);
    const wSig = itemOrName && typeof itemOrName === 'object' ? itemVariantSig(itemOrName) : null;
    const blocked = (s) => Boolean(blockedDest && ((wSig && blockedDest.has(`${s}:${wSig}`)) || blockedDest.has(`${s}:${wName}`)));
    for (let s = minSlot; s < maxSlot; s++) {
      if (blocked(s)) continue;
      const cur = usedMap.get(s);
      if (cur && matchesItemVariant(cur, wName, wSig) && cur.count < (cur.stackSize ?? cur.maxStackSize ?? stackLimit)) return s;
    }
    for (let s = minSlot; s < maxSlot; s++) if (!blocked(s) && !usedMap.has(s)) return s;
    return -1;
  };

  const extractWindowMovedCount = (mv, srcSlot, fb = 0, dstSlot = null, opts = null) => {
    const { isUnknown, isNotSent } = classifyReceipt(mv);
    if (isUnknown || isNotSent) return 0;
    const cs = mv?.changedSlots;
    if (Array.isArray(cs)) {
      const fin = Number.isFinite;
      const srcE = Number.isInteger(srcSlot) ? cs.find((s) => s?.slot === srcSlot) : null;
      let wName = stripNs(opts?.sourceItem?.name ?? opts?.itemName ?? '');
      let wSig = opts?.sourceItem ? itemVariantSig(opts.sourceItem) : null;
      if (!wSig && srcE?.before?.name) {
        const sb = stripNs(srcE.before.name);
        if (!wName || sb === wName) { wName = wName || sb; wSig = itemVariantSig(srcE.before); }
      }
      if (srcE && srcE.before !== undefined && (!srcE.before || !matchesItemVariant(srcE.before, wName, wSig))) return 0;
      const invS = opts?.invStart, dir = opts?.direction;
      if ((mv?.status === 'partial' || (invS != null && dir)) && Number.isInteger(invS) && (dir === 'to_container' || dir === 'to_player') && wName) {
        const toC = dir === 'to_container';
        if (!wSig) {
          const fs = cs.find((d) => d && Number.isInteger(d.slot) && (toC ? (d.slot >= invS && d.slot < invS + 36) : (d.slot >= 0 && d.slot < invS)) && d.before?.name && stripNs(d.before.name) === wName);
          if (fs) wSig = itemVariantSig(fs.before);
        }
        let loss = 0, gain = 0, sourceLoss = 0;
        for (const d of cs) {
          if (!d || !Number.isInteger(d.slot)) continue;
          const bOk = matchesItemVariant(d.before, wName, wSig), aOk = matchesItemVariant(d.after, wName, wSig);
          if (!bOk && !aOk) continue;
          const bC = bOk && fin(d.before?.count) ? d.before.count : 0, aC = aOk && fin(d.after?.count) ? d.after.count : 0, s = d.slot;
          if (toC ? (s >= invS && s < invS + 36) : (s >= 0 && s < invS)) {
            loss += bC - aC;
            if (s === srcSlot) sourceLoss = bC - aC;
          }
          else if (toC ? (s >= 0 && s < invS) : (s >= invS && s < invS + 36)) gain += aC - bC;
        }
        return Math.max(0, Math.min(sourceLoss, loss, gain));
      }
      const delta = (slot, dst) => {
        const d = cs.find((x) => x?.slot === slot);
        if (!d) return null;
        if ((d.before === undefined && d.after === undefined) || (!dst && d.before === undefined && fin(d.countDelta))) {
          return fin(d.countDelta) ? Math.max(0, dst ? d.countDelta : -d.countDelta) : null;
        }
        const b = d.before === undefined ? (dst ? 0 : fb) : (matchesItemVariant(d.before, wName, wSig) && fin(d.before?.count) ? d.before.count : 0);
        const a = matchesItemVariant(d.after, wName, wSig) && fin(d.after?.count) ? d.after.count : 0;
        return Math.max(0, dst ? a - b : b - a);
      };
      const s = delta(srcSlot, false), t = dstSlot != null ? delta(dstSlot, true) : null;
      if (s !== null) return t !== null && mv?.action !== 'quickMove' ? Math.min(s, t) : s;
      if (t !== null) return t;
      return 0;
    }
    const c = mv?.count ?? mv?.transferred;
    return Number.isFinite(c) ? Math.max(0, c) : 0;
  };

  const applyWindowDeltas = (slots, min, max, receipt) => {
    if (!Array.isArray(receipt.changedSlots)) return false;
    for (const change of receipt.changedSlots) {
      if (change.slot < min || change.slot >= max) continue;
      if (change.after?.count > 0) slots.set(change.slot, { ...change.after, slot: change.slot });
      else if (change.after !== undefined) slots.delete(change.slot);
    }
    return true;
  };

  const windowCapacityFor = (slots, min, max, item, blockedDest = null) => {
    const signature = itemVariantSig(item), limit = item.stackSize ?? item.maxStackSize ?? core.getCatalog().maxStackSizeFor(item.name);
    let room = 0;
    for (let i = min; i < max; i++) {
      if (blockedDest?.has(`${i}:${signature}`)) continue;
      const stack = slots.get(i);
      if (!stack) room += limit;
      else if (matchesItemVariant(stack, item.name, signature)) room += Math.max(0, (stack.stackSize ?? stack.maxStackSize ?? limit) - stack.count);
    }
    return room;
  };

  const discoverStorageContainers = async (activeMc, opts = {}) => {
    const radius = Math.max(1, Math.min(64, opts.radius ?? 16)), limit = Math.max(1, Math.min(128, opts.limit ?? 12)), snap = opts.snap ?? null;
    const includeNearby = opts.includeNearby !== false && typeof activeMc.find === 'function';
    const [contObs, foundChests] = await Promise.all([
      typeof activeMc.observe === 'function' ? activeMc.observe({ what: 'containers', radius }).catch(() => null) : Promise.resolve(null),
      includeNearby ? activeMc.find({ kind: 'blocks', names: ['chest', 'barrel', 'trapped_chest'], radius, limit }).catch(() => []) : Promise.resolve([]),
    ]);
    const remembered = Array.isArray(contObs?.containers) ? contObs.containers : [];
    const rememberedByKey = new Map(), partnerByKey = new Map(), entries = [], seenKeys = new Set();
    const pushEntry = (pos, block, partnerPos, distance, mem, isPrimaryRemembered) => {
      const ck = cellKey(pos.x, pos.y, pos.z);
      if (seenKeys.has(ck)) return;
      seenKeys.add(ck);
      entries.push({ pos, key: ck, block, partnerPos, canonicalKey: canonicalChestKey(pos, partnerPos), distance, mem, isRemembered: Boolean(mem), isPrimaryRemembered });
    };
    for (const rec of remembered) {
      if (!rec?.pos || (rec.containerType && !isStorageContainerBlock(rec.containerType))) continue;
      const rp = floorPos(rec.pos), rk = cellKey(rp.x, rp.y, rp.z), pp = rec.partnerPos ? floorPos(rec.partnerPos) : null;
      rememberedByKey.set(rk, rec);
      if (pp) {
        const pk = cellKey(pp.x, pp.y, pp.z);
        partnerByKey.set(rk, pp);
        if (!partnerByKey.has(pk)) partnerByKey.set(pk, rp);
        if (!rememberedByKey.has(pk)) rememberedByKey.set(pk, rec);
      }
      pushEntry(rp, rec.containerType ?? 'chest', pp, snap?.pos ? dist3(snap.pos, rp) : 0, rec, true);
    }
    for (const e of entries) if (!e.partnerPos) { e.partnerPos = partnerByKey.get(e.key) ?? null; e.canonicalKey = canonicalChestKey(e.pos, e.partnerPos); }
    for (const ch of (Array.isArray(foundChests) ? foundChests : [])) {
      if (!ch?.pos || !isStorageContainerBlock(ch.block ?? 'chest')) continue;
      const p = floorPos(ch.pos), ck = cellKey(p.x, p.y, p.z), mem = rememberedByKey.get(ck) ?? null;
      const pp = partnerByKey.get(ck) ?? (mem?.partnerPos ? floorPos(mem.partnerPos) : null);
      pushEntry(p, ch.block ?? 'chest', pp, ch.distance ?? (snap?.pos ? dist3(snap.pos, p) : 0), mem, false);
    }
    return { entries, remembered, rememberedByKey, partnerByKey };
  };

  return {
    withContainerWindow,
    resolveExactPartnerPos,
    discoverStorageContainers,
    findWindowDestSlot,
    extractWindowMovedCount,
    applyWindowDeltas,
    windowCapacityFor,
    canonicalChestKey,
    isStorageContainerBlock,
    containerSummary,
    STORAGE_WINDOW_FAMILIES,
  };
}
