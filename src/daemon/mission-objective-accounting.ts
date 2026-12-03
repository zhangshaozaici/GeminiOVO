import {
  BLOCK_MATCH_GROUPS,
  ContractError,
  DISPLAY_FAMILY_MAP,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  classifyReceipt,
  expectedSmeltOutputFor,
  isLogItemName,
  isOreItemName,
  isValidPoint,
  matchResourceCategory,
  matchResourceCategoryLabel,
  resolveHarvestProducts,
  toCellKey,
} from '../contracts/index.js';

export const BENIGN_COMPLETION_REASONS = new Set(['already_satisfied', 'no_crops_found', 'completed', 'ok']);

export function cloneJsonSafe<T = any>(value: T): T {
  if (value === undefined) return undefined as T;
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

export function clipStr(str: any, maxLen: number): string {
  if (typeof str !== 'string') return '';
  if (str.length <= maxLen) return str;
  return maxLen <= 3 ? str.slice(0, maxLen) : `${str.slice(0, maxLen - 3)}...`;
}

export function byteLen(obj: any): number {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

export const ACTION_LEDGER_KEYS = new Set(['broken', 'placed', 'opened', 'hits']);
export const NON_PLACE_ACTION_LEDGER_KEYS = new Set(['broken', 'opened', 'hits']);
export const ITEM_OBJECTIVE_PLAYBOOKS = new Set(['gather', 'produce', 'transfer']);
export const GENERIC_ITEM_CONFIRMED_PRECEDENCE = ['obtained', 'confirmed', 'crafted'];
export const GENERIC_ITEM_CONFIRMED_KEYS = new Set(GENERIC_ITEM_CONFIRMED_PRECEDENCE);

export function stripMcPrefix(name: any): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

export function safeWorldRev(body: any, snapshot?: any): number {
  try {
    const wq = typeof body?.worldQuery === 'function' ? body.worldQuery() : body?.worldQuery;
    if (Number.isFinite(wq?.sectionRev)) return wq.sectionRev;
  } catch {}
  if (Number.isFinite(snapshot?.sectionRev)) return snapshot.sectionRev;
  return 0;
}

export function computeWorldRevBucket(worldRev: any): number {
  return Math.floor(Math.max(0, Number.isFinite(worldRev) ? worldRev : 0) / 4);
}

export function buildInventorySignature(snapshot: any): string {
  const inv = snapshot?.inventory;
  if (!inv) return '';
  const counts = new Map<string, number>();
  if (Array.isArray(inv)) {
    for (const s of inv) {
      const name = stripMcPrefix(s?.name ?? s?.item ?? '');
      const count = Number.isFinite(s?.count) && s.count > 0 ? Math.floor(s.count) : 0;
      if (name && count > 0) counts.set(name, (counts.get(name) ?? 0) + count);
    }
  } else if (typeof inv === 'object') {
    for (const [k, v] of Object.entries(inv)) {
      const name = stripMcPrefix(k);
      if (name && Number.isFinite(v) && (v as number) > 0) counts.set(name, (counts.get(name) ?? 0) + Math.floor(v as number));
    }
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join(',');
}

export function buildStallFingerprint({ playbook, params, snapshot, worldRev }: { playbook?: any; params?: any; snapshot?: any; worldRev?: any } = {}): { targetKey: string; inventorySig: string; worldRevBucket: number } {
  const targetKey = JSON.stringify({
    playbook: playbook ?? null,
    item: params?.item ?? null,
    items: params?.items ?? null,
    block: params?.block ?? null,
    blocks: params?.blocks ?? null,
    to: params?.to ?? null,
    near: params?.near ?? null,
    anchor: params?.anchor ?? null,
    entityId: params?.entityId ?? null,
    mode: params?.mode ?? null,
    intent: params?.intent ?? null,
  });
  const inventorySig = buildInventorySignature(snapshot);
  const worldRevBucket = computeWorldRevBucket(worldRev);
  return { targetKey, inventorySig, worldRevBucket };
}

export function buildSegmentLoopSignature({ playbook, params, snapshot, worldRev, retObj, bookState }: { playbook?: any; params?: any; snapshot?: any; worldRev?: any; retObj?: any; bookState?: any } = {}): string {
  const poseKey = toCellKey(snapshot?.pos) ?? 'no_pose';
  const exitKey = String(retObj?.checkpoint?.exitKey ?? retObj?.exitKey ?? '');
  const targetKey = JSON.stringify({
    playbook,
    item: params?.item ?? null,
    items: params?.items ?? null,
    block: params?.block ?? null,
    blocks: params?.blocks ?? null,
    to: params?.to ?? null,
    near: params?.near ?? null,
    returnTo: params?.returnTo ?? null,
    anchor: params?.anchor ?? null,
    entityId: params?.entityId ?? null,
    mode: params?.mode ?? null,
    cells: params?.cells ?? null,
    failedClusters: Array.isArray(bookState?.failedClusters) ? bookState.failedClusters : null,
  });
  return JSON.stringify([poseKey, exitKey, targetKey, worldRev ?? 0]);
}

export function extractObjectiveTargets(objectivePlaybook: string, objectiveParams: any): { hasTargets: boolean; targets: string[] } {
  const targets: string[] = [];
  const addTarget = (raw: any) => {
    const clean = stripMcPrefix(raw);
    if (clean) targets.push(clean);
  };
  if (objectivePlaybook === 'gather') {
    addTarget(objectiveParams?.item);
    if (Array.isArray(objectiveParams?.items)) objectiveParams.items.forEach(addTarget);
    // Source blocks restrict where to work, not what can satisfy an item objective.
    if (targets.length === 0) {
      addTarget(objectiveParams?.block);
      if (Array.isArray(objectiveParams?.blocks)) objectiveParams.blocks.forEach(addTarget);
    }
  } else if (objectivePlaybook === 'produce') {
    const smeltFallback = objectiveParams?.input ? expectedSmeltOutputFor(objectiveParams.input) : null;
    addTarget(objectiveParams?.item ?? objectiveParams?.output ?? smeltFallback);
  } else if (objectivePlaybook === 'transfer') {
    if (objectiveParams?.mode === 'make_room') return { hasTargets: false, targets: [] };
    addTarget(objectiveParams?.item);
    if (Array.isArray(objectiveParams?.items)) {
      for (const entry of objectiveParams.items) {
        if (typeof entry === 'string') addTarget(entry);
        else if (entry && typeof entry === 'object') addTarget(entry.item);
      }
    } else if (objectiveParams?.items && typeof objectiveParams.items === 'object') {
      Object.keys(objectiveParams.items).forEach(addTarget);
    }
  }
  return { hasTargets: targets.length > 0, targets };
}

export function isObjectiveItemMatch(key: any, objectivePlaybook: string, objectiveParams: any): boolean {
  if (typeof key !== 'string' || !key) return false;
  if (!ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook)) return true;
  if (ACTION_LEDGER_KEYS.has(key)) return false;
  if (key === 'obtained' || key === 'confirmed') return true;
  if (objectivePlaybook === 'produce' && key === 'crafted') return true;
  if (objectivePlaybook === 'gather' && objectiveParams?.quotas) return Object.hasOwn(objectiveParams.quotas, stripMcPrefix(key));

  const { hasTargets, targets } = extractObjectiveTargets(objectivePlaybook, objectiveParams);
  if (!hasTargets) return objectivePlaybook === 'transfer';

  const cleanKey = stripMcPrefix(key);
  if (!cleanKey) return false;
  if (objectivePlaybook === 'gather' && objectiveParams?.recoverDrops === true) return targets.includes(cleanKey);

  for (const cleanTarget of targets) {
    if (objectivePlaybook !== 'gather') {
      if (cleanKey === cleanTarget) return true;
      continue;
    }
    const targetTag = Object.hasOwn(BLOCK_MATCH_GROUPS, cleanTarget) ? BLOCK_MATCH_GROUPS[cleanTarget][0] : null;
    if (targetTag === '#logs') {
      if (isLogItemName(cleanKey)) return true;
      continue;
    }
    if (targetTag === '#ores') {
      if (isOreItemName(cleanKey)) return true;
      continue;
    }
    if (resolveHarvestProducts(cleanTarget).includes(cleanKey)) return true;
    const isRegistryLike = /^[a-z0-9_]+$/.test(cleanTarget);
    if (!isRegistryLike && !Object.hasOwn(DISPLAY_FAMILY_MAP, cleanTarget)) {
      if (matchResourceCategory(cleanTarget, cleanKey)) return true;
      const targetLabel = matchResourceCategoryLabel(cleanTarget);
      const keyLabel = matchResourceCategoryLabel(cleanKey);
      if (targetLabel && keyLabel && targetLabel === keyLabel) return true;
    }
  }
  return false;
}

export function deduplicateItemConfirmedKeys(out: Record<string, number>): Record<string, number> {
  const keys = Object.keys(out);
  const hasSpecificKey = keys.some((k) => !GENERIC_ITEM_CONFIRMED_KEYS.has(k));
  if (hasSpecificKey) {
    for (const genericKey of GENERIC_ITEM_CONFIRMED_KEYS) {
      delete out[genericKey];
    }
  } else if (keys.length > 1) {
    let kept = null;
    for (const genericKey of GENERIC_ITEM_CONFIRMED_PRECEDENCE) {
      if (Object.hasOwn(out, genericKey)) {
        if (kept === null) kept = genericKey;
        else delete out[genericKey];
      }
    }
  }
  return out;
}

export function filterObjectiveConfirmed(countsObj: any, objectivePlaybook: string, objectiveParams: any, { deduplicate = true }: { deduplicate?: boolean } = {}): Record<string, number> {
  if (!countsObj || typeof countsObj !== 'object' || Array.isArray(countsObj)) {
    return Object.create(null);
  }
  const out: Record<string, number> = Object.create(null);
  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook);
  for (const [k, v] of Object.entries(countsObj)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (isItemObjective && !isObjectiveItemMatch(k, objectivePlaybook, objectiveParams)) continue;
    out[k] = (out[k] ?? 0) + v;
  }
  return isItemObjective && deduplicate ? deduplicateItemConfirmedKeys(out) : out;
}

export function sumConfirmedNumbers(confirmed: any, excludeKeys: Set<string> | null = null): number {
  if (!confirmed || typeof confirmed !== 'object') return 0;
  let sum = 0;
  for (const [k, v] of Object.entries(confirmed)) {
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += v;
  }
  return sum;
}

export function mergeConfirmedCounts(target: Record<string, number>, src: any, excludeKeys: Set<string> | null = null): void {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return;
  for (const [k, v] of Object.entries(src)) {
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      target[k] = (target[k] ?? 0) + v;
    }
  }
}

export function mergeObjectiveCheckpointConfirmed(target: Record<string, number>, extracted: any, objectivePlaybook: string): void {
  if (!extracted || typeof extracted !== 'object') return;
  if (!ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook)) {
    mergeConfirmedCounts(target, extracted);
    return;
  }
  let hasExtractedGeneric = false;
  for (const [k, v] of Object.entries(extracted)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (GENERIC_ITEM_CONFIRMED_KEYS.has(k)) {
      hasExtractedGeneric = true;
    } else {
      target[k] = (target[k] ?? 0) + v;
    }
  }
  if (!hasExtractedGeneric) return;

  let keptGenericKey = null;
  let genericSum = 0;
  for (const g of GENERIC_ITEM_CONFIRMED_PRECEDENCE) {
    const targetVal = Object.hasOwn(target, g) ? target[g] : undefined;
    const extractedVal = Object.hasOwn(extracted, g) ? extracted[g] : undefined;
    const hasTargetVal = typeof targetVal === 'number' && Number.isFinite(targetVal) && targetVal > 0;
    const hasExtractedVal = typeof extractedVal === 'number' && Number.isFinite(extractedVal) && extractedVal > 0;
    if ((hasTargetVal || hasExtractedVal) && keptGenericKey === null) {
      keptGenericKey = g;
    }
    if (Object.hasOwn(target, g)) {
      if (hasTargetVal) genericSum += targetVal;
      delete target[g];
    }
    if (hasExtractedVal) genericSum += extractedVal;
  }
  if (keptGenericKey !== null && genericSum > 0) {
    target[keptGenericKey] = genericSum;
  }
}

export function extractObjectiveConfirmed(segRes: any, retObj: any, objectivePlaybook: string, params: any, { includeProgress = true }: { includeProgress?: boolean } = {}): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook);
  const excludeKeys = isItemObjective
    ? ACTION_LEDGER_KEYS
    : (objectivePlaybook === 'place' ? NON_PLACE_ACTION_LEDGER_KEYS : ACTION_LEDGER_KEYS);
  if (params?.recoverDrops === true && !(retObj?.drops?.recovered > 0)) return out;

  if (retObj?.confirmed && typeof retObj.confirmed === 'object' && !Array.isArray(retObj.confirmed)) {
    mergeConfirmedCounts(out, retObj.confirmed, isItemObjective ? ACTION_LEDGER_KEYS : null);
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  if (retObj?.confirmedByItem && typeof retObj.confirmedByItem === 'object' && !Array.isArray(retObj.confirmedByItem)) {
    mergeConfirmedCounts(out, retObj.confirmedByItem, isItemObjective ? ACTION_LEDGER_KEYS : null);
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  const progress = segRes?.progress?.confirmed;
  if (objectivePlaybook === 'gather' && progress && typeof progress === 'object' && !Array.isArray(progress)) {
    const itemized = Object.entries(progress).filter(([key, qty]) => Number.isFinite(qty) && (qty as number) > 0 &&
      !ACTION_LEDGER_KEYS.has(key) && !GENERIC_ITEM_CONFIRMED_KEYS.has(key));
    // A scalar count cannot relabel itemized evidence for another product.
    if (itemized.length) return filterObjectiveConfirmed(Object.fromEntries(itemized), objectivePlaybook, params);
  }
  const scalarKey = (fallback: string): string => {
    if (objectivePlaybook !== 'gather') return params?.item ?? fallback;
    if (params?.recoverDrops === true) return params.item ?? fallback;
    const { targets } = extractObjectiveTargets(objectivePlaybook, params);
    const products = targets.length === 1 ? resolveHarvestProducts(targets[0]) : [];
    return products.length === 1 ? products[0] : fallback;
  };
  if (typeof retObj?.confirmed === 'number' && Number.isFinite(retObj.confirmed)) {
    if (retObj.confirmed > 0) {
      out[scalarKey('confirmed')] = retObj.confirmed;
    }
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  if (typeof retObj?.obtained === 'number' && Number.isFinite(retObj.obtained)) {
    if (retObj.obtained > 0) {
      out[scalarKey('obtained')] = retObj.obtained;
    }
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  if (includeProgress && progress && typeof progress === 'object' && !Array.isArray(progress)) {
    mergeConfirmedCounts(out, progress, excludeKeys);
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  return out;
}

export function isZeroRemaining(rem: any): boolean {
  if (rem === 0) return true;
  if (Array.isArray(rem)) return rem.length === 0;
  if (rem && typeof rem === 'object') {
    return Object.values(rem).every((v) => typeof v === 'number' && Number.isFinite(v) && v <= 0);
  }
  return false;
}

export function hasObjectiveCompletionEvidence({
  retObj,
  segRes,
  checkpoint,
  objectivePlaybook,
  objectiveParams,
  isRecovery = false,
}: {
  retObj?: any;
  segRes?: any;
  checkpoint?: any;
  objectivePlaybook?: any;
  objectiveParams?: any;
  isRecovery?: boolean;
} = {}): boolean {
  if (!retObj || typeof retObj !== 'object' || retObj.status !== 'ok' || retObj.continue === true) return false;
  if (segRes?.state !== J.OK || segRes?.error || segRes.effects === FX.UNKNOWN || retObj.unconfirmed != null) return false;
  if (retObj.unresolved?.length || retObj.failed?.length) return false;
  if (typeof retObj.reason === 'string' && retObj.reason && !BENIGN_COMPLETION_REASONS.has(retObj.reason)) return false;
  if (!isRecovery && objectivePlaybook === 'survey') {
    return Array.isArray(retObj.candidates) && typeof retObj.count === 'number' &&
      (retObj.remaining === undefined || isZeroRemaining(retObj.remaining));
  }
  if (objectiveParams?.recoverDrops === true && !(retObj.drops?.recovered > 0)) return false;
  const allowFiniteTendRemaining =
    !isRecovery &&
    objectivePlaybook === 'tend' &&
    segRes?.effects === FX.CONFIRMED &&
    typeof retObj.remaining === 'number' &&
    Number.isFinite(retObj.remaining) &&
    retObj.remaining >= 0;
  if (!allowFiniteTendRemaining && !isZeroRemaining(retObj.remaining)) return false;

  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook);
  const excludeKeys = isItemObjective ? ACTION_LEDGER_KEYS : null;
  const filteredRetObj = extractObjectiveConfirmed(segRes, retObj, objectivePlaybook, objectiveParams, { includeProgress:false });
  const filteredCheckpointObj = !isRecovery
    ? (isItemObjective
        ? filterObjectiveConfirmed(checkpoint?.confirmed, objectivePlaybook, objectiveParams, { deduplicate: false })
        : (checkpoint?.confirmed ?? null))
    : null;
  const bestTotal = Math.max(
    sumConfirmedNumbers(filteredRetObj, excludeKeys),
    isRecovery ? 0 : sumConfirmedNumbers(filteredCheckpointObj, excludeKeys)
  );
  const req = resolveObjectiveRequirements(objectivePlaybook, objectiveParams);
  const hasGain = bestTotal > 0 || (Number(retObj.harvested) > 0) || (Number(retObj.replanted) > 0);
  const allowAlreadySatisfiedEmpty = retObj.reason === 'already_satisfied' && req.totalCount === null && !(req.byItem?.size);
  const satisfiedEmpty = allowAlreadySatisfiedEmpty || retObj.reason === 'no_crops_found' ||
    (objectivePlaybook === 'sustain' && segRes?.effects === FX.CONFIRMED && isZeroRemaining(retObj.remaining)) ||
    (objectivePlaybook === 'gather' && typeof objectiveParams?.target === 'number' &&
      Number.isFinite(retObj.checkpoint?.initialCount) && retObj.checkpoint.initialCount >= objectiveParams.target) ||
    (objectivePlaybook === 'transfer' && objectiveParams?.mode === 'make_room' &&
      Number.isFinite(retObj.checkpoint?.freeSlots));
  if (!hasGain && !satisfiedEmpty) return false;
  if (req.totalCount !== null && bestTotal < req.totalCount) {
    return false;
  }
  if (req.byItem && req.byItem.size > 0) {
    const sumNamedForItem = (obj: any, reqItem: string): number => {
      if (!obj || typeof obj !== 'object') return 0;
      let sum = 0;
      for (const [k, v] of Object.entries(obj)) {
        if (GENERIC_ITEM_CONFIRMED_KEYS.has(k) || (excludeKeys && excludeKeys.has(k))) continue;
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
        if (stripMcPrefix(k) === reqItem) sum += v;
      }
      return sum;
    };
    for (const [reqItem, reqNeed] of req.byItem) {
      const retNamed = sumNamedForItem(filteredRetObj, reqItem);
      const cpNamed = isRecovery ? 0 : sumNamedForItem(filteredCheckpointObj, reqItem);
      if (Math.max(retNamed, cpNamed) < reqNeed) {
        return false;
      }
    }
  }
  return true;
}

export function resolveObjectiveRequirements(objectivePlaybook: string, objectiveParams: any): { totalCount: number | null; byItem: Map<string, number> | null } {
  if (objectivePlaybook === 'gather' && objectiveParams?.quotas) {
    return { totalCount: sumConfirmedNumbers(objectiveParams.quotas), byItem: new Map<string, number>(Object.entries(objectiveParams.quotas) as [string, number][]) };
  }
  const rawNetGain = objectiveParams?.net_gain;
  const positiveNetGain =
    typeof rawNetGain === 'number' && Number.isFinite(rawNetGain) && rawNetGain > 0 ? rawNetGain : null;

  if (objectivePlaybook === 'transfer' && objectiveParams?.mode !== 'make_room' && objectiveParams?.items != null) {
    const byItem = new Map();
    let unnamedCount = 0;
    if (Array.isArray(objectiveParams.items)) {
      for (const entry of objectiveParams.items) {
        if (entry && typeof entry === 'object' && typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count > 0) {
          const cleanItem = stripMcPrefix(entry.item);
          if (cleanItem) {
            byItem.set(cleanItem, (byItem.get(cleanItem) ?? 0) + entry.count);
          } else {
            unnamedCount += entry.count;
          }
        }
      }
    } else if (typeof objectiveParams.items === 'object') {
      for (const [rawItem, v] of Object.entries(objectiveParams.items)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          const cleanItem = stripMcPrefix(rawItem);
          if (cleanItem) {
            byItem.set(cleanItem, (byItem.get(cleanItem) ?? 0) + v);
          } else {
            unnamedCount += v;
          }
        }
      }
    }
    let itemSum = unnamedCount;
    for (const c of byItem.values()) itemSum += c;
    const rawTotal = Math.max(itemSum, positiveNetGain ?? 0);
    return {
      totalCount: rawTotal > 0 ? rawTotal : null,
      byItem: byItem.size > 0 ? byItem : null,
    };
  }

  if (positiveNetGain !== null) {
    return { totalCount: positiveNetGain, byItem: null };
  }
  if (!ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook)) {
    return { totalCount: null, byItem: null };
  }
  if (objectiveParams?.mode === 'make_room' || objectiveParams?.target != null) {
    return { totalCount: null, byItem: null };
  }
  const val = objectiveParams?.count;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return { totalCount: val, byItem: null };
  }
  return { totalCount: null, byItem: null };
}

export function planStockGoal(playbook: string, params: any): any {
  if (params.recoverDrops === true) return null;
  const { totalCount } = resolveObjectiveRequirements(playbook, params);
  if (playbook === 'gather' && params.quotas) return { byItem: params.quotas, absolute: params.basis !== 'net_gain' };
  if (playbook === 'gather' || playbook === 'produce') {
    return { total: params.target ?? totalCount, absolute: params.target != null };
  }
  if (playbook !== 'transfer' || params.mode === 'make_room') return null;
  const byItem = Object.create(null);
  for (const entry of params.items ?? (params.item ? [params.item] : [])) {
    const item = typeof entry === 'string' ? entry : entry.item;
    const count = entry.count ?? params.count ?? (params.mode === 'restock' ? 1 : null);
    if (!count) return null; // Flexible transfers don't promise a fixed quantity.
    byItem[item] = (byItem[item] ?? 0) + count;
  }
  return Object.keys(byItem).length ? { byItem, absolute: params.mode === 'restock', transferMode: params.mode } : null;
}

export function objectiveInventory(body: any, playbook: string, params: any): Record<string, number> {
  const inventory = body.slotSnapshot();
  if (inventory.stale || inventory.epoch !== body.epoch) {
    throw new ContractError(E.INTERRUPTED, 'Objective inventory is not current.', {
      details: { reason: 'inventory_unobserved', wholeCallNotSent: true },
    });
  }
  const counts: Record<string, number> = Object.create(null);
  for (const slot of inventory.slots) {
    if (slot?.state !== 'present_unknown' && slot?.count > 0 && isObjectiveItemMatch(slot.name, playbook, params)) {
      counts[slot.name] = (counts[slot.name] ?? 0) + slot.count;
    }
  }
  return counts;
}

export function refreshPlanStock(state: any, goal: any, counts: Record<string, number>): Record<string, number> {
  const baseline = state.inventoryBaseline ??= counts;
  const confirmed: Record<string, number> = Object.create(null);
  if (goal.byItem) {
    state.remainingByItem = Object.create(null);
    for (const [item, target] of Object.entries(goal.byItem) as [string, number][]) {
      const credited = goal.transferMode && !goal.absolute ? state.transferred?.[item] ?? 0
        : Math.max(0, (counts[item] ?? 0) - (goal.absolute ? 0 : baseline[item] ?? 0));
      if (credited > 0) confirmed[item] = Math.min(credited, target);
      state.remainingByItem[item] = Math.max(0, target - credited);
    }
    state.remaining = sumConfirmedNumbers(state.remainingByItem);
  } else {
    const baselineTotal = sumConfirmedNumbers(baseline), currentTotal = sumConfirmedNumbers(counts);
    let net = Math.max(0, currentTotal - baselineTotal);
    state.remaining = Math.max(0, goal.total - (goal.absolute ? currentTotal : net));
    for (const [item, count] of Object.entries(counts) as [string, number][]) {
      const gain = Math.min(net, count - (baseline[item] ?? 0));
      if (gain > 0) { confirmed[item] = gain; net -= gain; }
    }
  }
  return confirmed;
}

export function captureTransfer(body: any, state: any, goal: any, params: any, cap: string, args: any): ((res: any) => void) | undefined {
  const credit = (item: any, amount: any) => {
    if (!Object.hasOwn(goal.byItem, item) || !(amount > 0)) return;
    const transferred = state.transferred ??= Object.create(null);
    transferred[item] = (transferred[item] ?? 0) + amount;
  };
  if (goal.transferMode === 'give') {
    if (cap !== 'mc.drop' || args.toPlayer !== params.toPlayer) return;
    return res => {
      const proof = classifyReceipt(res);
      if (proof.canContinue && !proof.isNotSent) credit(res?.item, res?.count);
    };
  }
  if (goal.absolute || cap !== 'mc.window' || !['move','quickMove'].includes(args.action)) return;
  const window = body.inspectWindow();
  if (window.isPlayerInventory || args.windowId != null && args.windowId !== window.id) return;
  const from = args.from ?? args.slot, intoPlayer = from < window.inventoryStart;
  if (intoPlayer !== (goal.transferMode === 'fetch') ||
      (args.to !== undefined && (args.to < window.inventoryStart) === (from < window.inventoryStart))) return;
  const slots = intoPlayer ? window.containerSlots : window.playerSlots;
  const item = slots.find((slot: any) => (intoPlayer ? slot.slot : slot.windowSlot) === from)?.name;
  return res => {
    const proof = classifyReceipt(res);
    if (proof.isUnknown || proof.isNotSent || proof.isRejected) return;
    const playerDelta = res?.changedSlots?.reduce((total: any, { slot, before, after }: any) => slot < window.inventoryStart
      ? total : total + (after?.name === item ? after.count : 0) - (before?.name === item ? before.count : 0), 0);
    credit(item, playerDelta !== undefined ? (intoPlayer ? playerDelta : -playerDelta) : res?.count);
  };
}
