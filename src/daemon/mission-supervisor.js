import {
  BLOCK_MATCH_GROUPS,
  ContractError,
  DISPLAY_FAMILY_MAP,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  KNOWN_SAFE_FOODS,
  LIMITS,
  PLAYBOOK_CATALOG,
  classifyReceipt,
  expectedSmeltOutputFor,
  isLogItemName,
  isOreItemName,
  isValidPoint,
  matchResourceCategory,
  matchResourceCategoryLabel,
  mergeEffects,
  normalizeError,
  resolveHarvestProducts,
  getCapability,
  toCellKey,
  tryNormalizeAvoidHeading,
} from '../contracts/index.js';
import { DiagnosticLedger, classifyDiagnosticRow, readDiagnosticRows } from '../runner/index.js';
import { journeyEditDefaults } from '../runner/playbooks/travel.js';
import { RISKY_FOODS } from '../body/survival/food-catalog.js';

const DEFAULT_FOOD_MIN_HEALTH = 12;
const DEFAULT_FOOD_MIN_LEVEL = 12;
const DEFAULT_MAX_SEGMENTS = 12;
const DEFAULT_MAX_SUSTAIN_TOOL_SEGMENTS = 2;
const ESCALATION_MAX_BYTES = 400;
const BOOK_STATE_MAX_BYTES = 1024;

const PHYSICAL_PLAYBOOKS = new Set(['gather', 'travel', 'produce', 'place', 'tend']);
const DIAMOND_TOOL_TARGETS = new Set(['obsidian', 'crying_obsidian', 'ancient_debris']);
const TOOL_TIER_NAMES = Object.freeze({
  wood: 1,
  wooden: 1,
  gold: 1,
  golden: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
});

const FOOD_BLOCK_REASONS = new Set(['low_food', 'low_health', 'hungry', 'starving', 'need_food', 'food_low']);
const ROOM_BLOCK_REASONS = new Set(['inventory_full', 'bag_full', 'no_space', 'make_room', 'need_room']);
const TOOL_BLOCK_REASONS = new Set(['needs_tool', 'tool_broken', 'tool_depleted', 'no_tool', 'missing_tool', 'pickaxe_tier']);
const UNRECOVERABLE_REASONS = new Set([
  'protected_region',
  'policy_denied',
  'diamond_craft_requires_approval',
  'cross_dimension_forbidden',
  'player_protected',
  'cheat_disabled',
  'unbreakable',
  'bed_unsafe_dimension',
  'owner_halt_unacknowledged',
]);
const BENIGN_COMPLETION_REASONS = new Set(['already_satisfied', 'no_crops_found', 'completed', 'ok']);

function cloneJsonSafe(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

function clipStr(str, maxLen) {
  if (typeof str !== 'string') return '';
  if (str.length <= maxLen) return str;
  return maxLen <= 3 ? str.slice(0, maxLen) : `${str.slice(0, maxLen - 3)}...`;
}

function byteLen(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

const ACTION_LEDGER_KEYS = new Set(['broken', 'placed', 'opened', 'hits']);
const NON_PLACE_ACTION_LEDGER_KEYS = new Set(['broken', 'opened', 'hits']);
const ITEM_OBJECTIVE_PLAYBOOKS = new Set(['gather', 'produce', 'transfer']);
const GENERIC_ITEM_CONFIRMED_PRECEDENCE = ['obtained', 'confirmed', 'crafted'];
const GENERIC_ITEM_CONFIRMED_KEYS = new Set(GENERIC_ITEM_CONFIRMED_PRECEDENCE);

function stripMcPrefix(name) {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

function safeWorldRev(body, snapshot) {
  try {
    const wq = typeof body?.worldQuery === 'function' ? body.worldQuery() : body?.worldQuery;
    if (Number.isFinite(wq?.sectionRev)) return wq.sectionRev;
  } catch {}
  if (Number.isFinite(snapshot?.sectionRev)) return snapshot.sectionRev;
  return 0;
}

export function computeWorldRevBucket(worldRev) {
  return Math.floor(Math.max(0, Number.isFinite(worldRev) ? worldRev : 0) / 4);
}

export function buildInventorySignature(snapshot) {
  const inv = snapshot?.inventory;
  if (!inv) return '';
  const counts = new Map();
  if (Array.isArray(inv)) {
    for (const s of inv) {
      const name = stripMcPrefix(s?.name ?? s?.item ?? '');
      const count = Number.isFinite(s?.count) && s.count > 0 ? Math.floor(s.count) : 0;
      if (name && count > 0) counts.set(name, (counts.get(name) ?? 0) + count);
    }
  } else if (typeof inv === 'object') {
    for (const [k, v] of Object.entries(inv)) {
      const name = stripMcPrefix(k);
      if (name && Number.isFinite(v) && v > 0) counts.set(name, (counts.get(name) ?? 0) + Math.floor(v));
    }
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join(',');
}

export function buildStallFingerprint({ playbook, params, snapshot, worldRev } = {}) {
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

function buildSegmentLoopSignature({ playbook, params, snapshot, worldRev, retObj, bookState } = {}) {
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

function extractObjectiveTargets(objectivePlaybook, objectiveParams) {
  const targets = [];
  const addTarget = (raw) => {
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

function isObjectiveItemMatch(key, objectivePlaybook, objectiveParams) {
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

function deduplicateItemConfirmedKeys(out) {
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

function filterObjectiveConfirmed(countsObj, objectivePlaybook, objectiveParams, { deduplicate = true } = {}) {
  if (!countsObj || typeof countsObj !== 'object' || Array.isArray(countsObj)) {
    return Object.create(null);
  }
  const out = Object.create(null);
  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook);
  for (const [k, v] of Object.entries(countsObj)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (isItemObjective && !isObjectiveItemMatch(k, objectivePlaybook, objectiveParams)) continue;
    out[k] = (out[k] ?? 0) + v;
  }
  return isItemObjective && deduplicate ? deduplicateItemConfirmedKeys(out) : out;
}

function sumConfirmedNumbers(confirmed, excludeKeys = null) {
  if (!confirmed || typeof confirmed !== 'object') return 0;
  let sum = 0;
  for (const [k, v] of Object.entries(confirmed)) {
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += v;
  }
  return sum;
}

function mergeConfirmedCounts(target, src, excludeKeys = null) {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return;
  for (const [k, v] of Object.entries(src)) {
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      target[k] = (target[k] ?? 0) + v;
    }
  }
}

function mergeObjectiveCheckpointConfirmed(target, extracted, objectivePlaybook) {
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

function extractObjectiveConfirmed(segRes, retObj, objectivePlaybook, params, { includeProgress = true } = {}) {
  const out = Object.create(null);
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
    const itemized = Object.entries(progress).filter(([key, qty]) => Number.isFinite(qty) && qty > 0 &&
      !ACTION_LEDGER_KEYS.has(key) && !GENERIC_ITEM_CONFIRMED_KEYS.has(key));
    // A scalar count cannot relabel itemized evidence for another product.
    if (itemized.length) return filterObjectiveConfirmed(Object.fromEntries(itemized), objectivePlaybook, params);
  }
  const scalarKey = (fallback) => {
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

function isZeroRemaining(rem) {
  if (rem === 0) return true;
  if (Array.isArray(rem)) return rem.length === 0;
  if (rem && typeof rem === 'object') {
    return Object.values(rem).every((v) => typeof v === 'number' && Number.isFinite(v) && v <= 0);
  }
  return false;
}

function hasObjectiveCompletionEvidence({
  retObj,
  segRes,
  checkpoint,
  objectivePlaybook,
  objectiveParams,
  isRecovery = false,
} = {}) {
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
    const sumNamedForItem = (obj, reqItem) => {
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

function resolveObjectiveRequirements(objectivePlaybook, objectiveParams) {
  if (objectivePlaybook === 'gather' && objectiveParams?.quotas) {
    return { totalCount: sumConfirmedNumbers(objectiveParams.quotas), byItem: new Map(Object.entries(objectiveParams.quotas)) };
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

function planStockGoal(playbook, params) {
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

function objectiveInventory(body, playbook, params) {
  const inventory = body.slotSnapshot();
  if (inventory.stale || inventory.epoch !== body.epoch) {
    throw new ContractError(E.INTERRUPTED, 'Objective inventory is not current.', {
      details: { reason: 'inventory_unobserved', wholeCallNotSent: true },
    });
  }
  const counts = Object.create(null);
  for (const slot of inventory.slots) {
    if (slot?.state !== 'present_unknown' && slot?.count > 0 && isObjectiveItemMatch(slot.name, playbook, params)) {
      counts[slot.name] = (counts[slot.name] ?? 0) + slot.count;
    }
  }
  return counts;
}

function refreshPlanStock(state, goal, counts) {
  const baseline = state.inventoryBaseline ??= counts;
  const confirmed = Object.create(null);
  if (goal.byItem) {
    state.remainingByItem = Object.create(null);
    for (const [item, target] of Object.entries(goal.byItem)) {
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
    for (const [item, count] of Object.entries(counts)) {
      const gain = Math.min(net, count - (baseline[item] ?? 0));
      if (gain > 0) { confirmed[item] = gain; net -= gain; }
    }
  }
  return confirmed;
}

function captureTransfer(body, state, goal, params, cap, args) {
  const credit = (item, amount) => {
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
  const item = slots.find(slot => (intoPlayer ? slot.slot : slot.windowSlot) === from)?.name;
  return res => {
    const proof = classifyReceipt(res);
    if (proof.isUnknown || proof.isNotSent || proof.isRejected) return;
    const playerDelta = res?.changedSlots?.reduce((total, { slot, before, after }) => slot < window.inventoryStart
      ? total : total + (after?.name === item ? after.count : 0) - (before?.name === item ? before.count : 0), 0);
    credit(item, playerDelta !== undefined ? (intoPlayer ? playerDelta : -playerDelta) : res?.count);
  };
}

function appendBoundedStdout(acc, chunk, limit = LIMITS.STDOUT_MAX_CHARS) {
  if (typeof chunk !== 'string' || !chunk.length) return { stdout: acc, omitted: 0 };
  const room = Math.max(0, limit - acc.length);
  const added = chunk.slice(0, room);
  return {
    stdout: acc + added,
    omitted: chunk.length - added.length,
  };
}

function appendSegmentDiagnostics(ledger, segment, reasonCounts) {
  let hasDiagnostic=false, hasHardDiagnostic=false, hasSoftDiagnostic=false;
  const counts=segment.progress?.diagnostic_reasons;
  const addCount=(key,n)=>{ reasonCounts[key]=(reasonCounts[key] ?? 0)+n; };
  if (counts) for (const [key,n] of Object.entries(counts)) addCount(key,n);
  for (const row of readDiagnosticRows(segment)) {
    const classification=classifyDiagnosticRow(row), isClean=classification==='clean';
    hasDiagnostic ||= !isClean;
    hasHardDiagnostic ||= classification==='hard';
    hasSoftDiagnostic ||= classification==='soft';
    if (!counts && classification==='soft') {
      if (row.reason) addCount(row.id+':'+row.reason,row.calls ?? 1);
      for (const [reason,n] of Object.entries(row.recovered_blocked ?? {})) {
        addCount(reason.includes(':') ? reason : row.id+':'+reason,n);
      }
    }
    ledger.add(row,isClean ? JSON.stringify(row) : null,{isClean,classification});
  }
  return { hasDiagnostic, hasHardDiagnostic, hasSoftDiagnostic };
}

function hasAuthorizedFood(snapshot, toolSnap, policy) {
  if (policy?.allowFood === false) return false;
  if (toolSnap?.food && Number.isFinite(toolSnap.food.safeCount)) {
    return toolSnap.food.safeCount > 0;
  }
  const inv = snapshot?.inventory;
  if (!inv || typeof inv !== 'object') return false;
  for (const [name, count] of Object.entries(inv)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    if (RISKY_FOODS.has(name)) continue;
    if (KNOWN_SAFE_FOODS.has(name)) return true;
  }
  return false;
}

export function resolveAvoidHeading(ret, snapshot) {
  const candidates = [];
  if (ret && typeof ret === 'object') {
    if (ret.avoidHeading !== undefined) candidates.push(ret.avoidHeading);
    if (ret.workHeading !== undefined) candidates.push(ret.workHeading);
    if (ret.checkpoint?.avoidHeading !== undefined) candidates.push(ret.checkpoint.avoidHeading);
  }
  if (Number.isFinite(snapshot?.yaw)) {
    candidates.push(snapshot.yaw);
  }
  for (const candidate of candidates) {
    const normalized = tryNormalizeAvoidHeading(candidate);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

function isRoomAcquiringPlaybook(playbook, params) {
  return (
    playbook === 'gather' ||
    playbook === 'tend' ||
    playbook === 'produce' ||
    (playbook === 'transfer' && params?.mode === 'fetch')
  );
}

function sanitizeBookState(raw, prev = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return prev ?? undefined;
  const out = {};

  const clusters = [];
  const clusterSeen = new Set();
  const addCluster = (v) => {
    if (typeof v !== 'string' && typeof v !== 'number') return;
    const s = clipStr(String(v), 32);
    if (!s || clusterSeen.has(s)) return;
    clusterSeen.add(s);
    clusters.push(s);
  };
  if (Array.isArray(prev?.failedClusters)) prev.failedClusters.forEach(addCluster);
  if (Array.isArray(raw.failedClusters)) raw.failedClusters.forEach(addCluster);
  if (clusters.length > 0) out.failedClusters = clusters.slice(-32);

  const dropIds = [];
  const dropSeen = new Set();
  const addDrop = (v) => {
    const val = typeof v === 'number' && Number.isSafeInteger(v)
      ? v
      : (typeof v === 'string' && v.length > 0 ? clipStr(v, 32) : null);
    if (val === null) return;
    const k = String(val);
    if (dropSeen.has(k)) return;
    dropSeen.add(k);
    dropIds.push(val);
  };
  if (Array.isArray(prev?.failedDropIds)) prev.failedDropIds.forEach(addDrop);
  if (Array.isArray(raw.failedDropIds)) raw.failedDropIds.forEach(addDrop);
  if (dropIds.length > 0) out.failedDropIds = dropIds.slice(-32);

  const prevUsed = typeof prev?.blocksBrokenUsed === 'number' && Number.isFinite(prev.blocksBrokenUsed) && prev.blocksBrokenUsed >= 0
    ? Math.floor(prev.blocksBrokenUsed)
    : 0;
  const rawUsedVal = raw.blocksBrokenUsed !== undefined ? raw.blocksBrokenUsed : raw.blocksBroken;
  const hasRawUsed = typeof rawUsedVal === 'number' && Number.isFinite(rawUsedVal) && rawUsedVal >= 0;
  if (hasRawUsed || prev?.blocksBrokenUsed !== undefined) {
    out.blocksBrokenUsed = Math.max(prevUsed, hasRawUsed ? Math.floor(rawUsedVal) : 0);
  }
  const inventoryBaseline = prev?.inventoryBaseline ?? raw.inventoryBaseline;
  if (Number.isSafeInteger(inventoryBaseline) && inventoryBaseline >= 0) out.inventoryBaseline = inventoryBaseline;
  const placed = Math.max(prev?.blocksPlacedUsed ?? 0, raw.blocksPlacedUsed ?? 0);
  if (Number.isSafeInteger(placed) && placed > 0) out.blocksPlacedUsed = placed;
  const quotaBaseline = prev?.quotaBaseline ?? raw.quotaBaseline;
  if (quotaBaseline && typeof quotaBaseline === 'object') {
    out.quotaBaseline = Object.fromEntries(Object.entries(quotaBaseline)
      .filter(([item,count])=>/^[a-z0-9_]{1,64}$/.test(item) && Number.isSafeInteger(count) && count>=0).slice(0,16));
  }

  if (Object.keys(out).length === 0) return prev ?? undefined;

  while (byteLen(out) > BOOK_STATE_MAX_BYTES) {
    const cLen = out.failedClusters?.length ?? 0;
    const dLen = out.failedDropIds?.length ?? 0;
    if (cLen >= dLen && cLen > 0) {
      out.failedClusters.shift();
      if (out.failedClusters.length === 0) delete out.failedClusters;
    } else if (dLen > 0) {
      out.failedDropIds.shift();
      if (out.failedDropIds.length === 0) delete out.failedDropIds;
    } else {
      break;
    }
  }
  return byteLen(out) <= BOOK_STATE_MAX_BYTES ? out : undefined;
}

function extractMinToolTier(ret) {
  if (!ret || typeof ret !== 'object') return undefined;
  const raw = ret.minToolTier;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(TOOL_TIER_NAMES, key)) return TOOL_TIER_NAMES[key];
    const parsed = Number(key);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

function extractRequestedTool(ret) {
  if (!ret || typeof ret !== 'object') return undefined;
  for (const cand of [ret.needed_tool, ret.toolItem, ret.tool]) {
    if (typeof cand === 'string' && cand.trim().length > 0) return cand.trim();
  }
  return undefined;
}

function requiresUnauthorizedDiamonds(ret, objectiveParams, policy, { wantsTool = false } = {}) {
  const allowed = Boolean(objectiveParams?.allowDiamondCraft === true || policy?.allowDiamondCraft === true);
  if (allowed) return false;
  const needed = extractRequestedTool(ret) ?? objectiveParams?.toolItem ?? objectiveParams?.tool ?? null;
  if (typeof needed === 'string' && (needed.includes('diamond') || needed.includes('netherite'))) return true;
  const tier = extractMinToolTier(ret);
  if (tier !== undefined && tier >= 4) return true;
  if (ret?.requiresDiamond === true) return true;
  if (Array.isArray(ret?.missing_materials) && ret.missing_materials.includes('diamond')) return true;
  if (wantsTool) {
    if (typeof objectiveParams?.item === 'string' && DIAMOND_TOOL_TARGETS.has(objectiveParams.item)) return true;
    if (
      Array.isArray(objectiveParams?.items) &&
      objectiveParams.items.length > 0 &&
      objectiveParams.items.every((it) => typeof it === 'string' && DIAMOND_TOOL_TARGETS.has(it))
    ) {
      return true;
    }
    const decisions = Array.isArray(ret?.decision) ? ret.decision : (typeof ret?.decision === 'string' ? [ret.decision] : []);
    if (decisions.some((d) => typeof d === 'string' && /(?:tier_[45]\b|diamond_pickaxe|diamond)/i.test(d))) {
      return true;
    }
  }
  return false;
}

function requiresCrossDimension(ret, objectiveParams, policy) {
  const allowed = Boolean(objectiveParams?.allowDimensionTravel === true || policy?.allowDimensionTravel === true);
  if (allowed) return false;
  return Boolean(ret?.cross_dimension === true || ret?.requires_dimension_travel === true);
}

function compactConfirmedForEscalation(confirmed) {
  if (!confirmed || typeof confirmed !== 'object') return {};
  const entries = Object.entries(confirmed).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (entries.length <= 3) return Object.fromEntries(entries);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  return { total };
}

function compactRemainingForEscalation(remaining) {
  if (remaining === undefined) return null;
  if (remaining === null || typeof remaining === 'number' || typeof remaining === 'boolean') return remaining;
  if (typeof remaining === 'string') return clipStr(remaining, 48);
  if (Array.isArray(remaining)) return remaining.length;
  if (typeof remaining === 'object') {
    if (typeof remaining.count === 'number') return remaining.count;
    const entries = Object.entries(remaining).slice(0, 2);
    return Object.fromEntries(entries);
  }
  return null;
}

function formatEscalationDecision(decision, reason) {
  if (typeof decision === 'string' && decision.trim().length > 0) {
    return clipStr(decision.trim(), 64);
  }
  if (Array.isArray(decision)) {
    const parts = decision
      .filter((d) => typeof d === 'string' && d.trim().length > 0)
      .map((d) => clipStr(d.trim(), 48))
      .slice(0, 2);
    if (parts.length > 0) return parts;
  }
  return clipStr(suggestEscalationDecision(reason), 64);
}

export function buildCompactEscalationReceipt({
  playbook,
  checkpoint,
  confirmed,
  remaining,
  reason,
  attempts,
  decision,
} = {}) {
  const out = {
    status: 'escalate',
    playbook: String(playbook ?? 'unknown'),
    checkpoint: {
      book: String(checkpoint?.book ?? playbook ?? 'unknown'),
      ...(Number.isFinite(checkpoint?.attempts) ? { step: checkpoint.attempts } : {}),
    },
    confirmed: compactConfirmedForEscalation(confirmed ?? checkpoint?.confirmed),
    remaining: compactRemainingForEscalation(remaining ?? checkpoint?.remaining),
    reason: clipStr(String(reason ?? 'unrecoverable_blocker'), 64),
    attempts: Number.isFinite(attempts) ? attempts : (checkpoint?.attempts ?? 1),
    decision: formatEscalationDecision(decision, reason),
  };

  if (byteLen(out) < ESCALATION_MAX_BYTES) return out;

  out.checkpoint = { book: clipStr(out.checkpoint.book, 24) };
  out.reason = clipStr(out.reason, 40);
  out.decision = Array.isArray(out.decision)
    ? clipStr(out.decision[0] ?? 'replan_or_abort', 32)
    : clipStr(out.decision, 32);
  if (byteLen(out) < ESCALATION_MAX_BYTES) return out;

  const total = sumConfirmedNumbers(out.confirmed);
  out.confirmed = total > 0 ? { total } : {};
  if (typeof out.remaining === 'object' && out.remaining !== null) out.remaining = null;
  out.playbook = clipStr(out.playbook, 24);
  out.reason = clipStr(out.reason, 24);
  out.decision = clipStr(String(out.decision), 24);
  return out;
}

export function suggestEscalationDecision(reason) {
  switch (reason) {
    case 'unknown_effects':
    case 'unconfirmed_effect':
      return 'inspect_world_before_retry';
    case 'partial_unresolved':
      return 'verify_partial_progress';
    case 'diamond_craft_requires_approval':
      return 'confirm_diamond_spend';
    case 'cross_dimension_forbidden':
      return 'confirm_dimension_travel';
    case 'protected_region':
    case 'policy_denied':
      return 'choose_unprotected_target';
    case 'inventory_full':
    case 'bag_full':
    case 'no_space':
      return 'clear_bag_or_place_chest';
    case 'needs_tool':
    case 'tool_broken':
    case 'tool_depleted':
    case 'no_tool':
    case 'pickaxe_tier':
      return 'supply_or_authorize_tool';
    case 'low_food':
    case 'low_health':
    case 'hungry':
    case 'starving':
    case 'need_food':
    case 'food_low':
      return 'supply_food_or_retreat';
    case 'bed_unsafe_dimension':
      return 'do_not_sleep_in_nether_or_end';
    case 'no_fuel':
      return 'supply_fuel_for_furnace';
    case 'no_safe_disposal':
    case 'no_step_away_exit':
      return 'move_to_open_space_or_chest';
    case 'owner_halt_unacknowledged':
      return 'acknowledge_owner_halt';
    case 'paused_by_reflex':
      return 'clear_threat_before_resuming';
    case 'break_budget_exhausted':
      return 'increase_break_budget_or_relocate';
    case 'no_targets_found':
      return 'expand_search_radius_or_relocate';
    case 'stall_deferred':
      return 'defer_stalled_target_and_replan';
    case 'zero_progress_loop':
      return 'relocate_or_change_target';
    default:
      return 'replan_or_abort';
  }
}

export class MissionSupervisor {
  constructor({
    getRunner,
    getBody,
    getPolicy,
    getOverrideDir,
    overrideDir,
    getMemoryStore = null,
    getWorldKey = null,
    stallThreshold = 3,
    wallMs = LIMITS.RUN_SCRIPT_WALL_MS,
    maxWriteCalls,
    maxReadCalls,
    maxSegments = DEFAULT_MAX_SEGMENTS,
  } = {}) {
    this.getRunner = typeof getRunner === 'function' ? getRunner : () => getRunner;
    this.getBody = typeof getBody === 'function' ? getBody : () => getBody;
    this.getPolicy = typeof getPolicy === 'function' ? getPolicy : () => (getPolicy ?? {});
    this.getOverrideDir = typeof getOverrideDir === 'function'
      ? getOverrideDir
      : () => (overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined);
    this.getMemoryStore = typeof getMemoryStore === 'function' ? getMemoryStore : () => getMemoryStore;
    this.getWorldKey = typeof getWorldKey === 'function' ? getWorldKey : () => (getWorldKey ?? 'local');
    this.stallThreshold = Number.isSafeInteger(stallThreshold) && stallThreshold >= 2 ? stallThreshold : 3;
    this.wallMs = Math.min(wallMs, LIMITS.RUN_SCRIPT_WALL_MS);
    this.maxWriteCalls = maxWriteCalls;
    this.maxReadCalls = maxReadCalls;
    this.maxSegments = Math.max(2, maxSegments);
    this._activeMission = null;
    this._localStalls = new Map();
  }

  _recordStall({ playbook, params, snapshot, worldRev, reason }) {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.recordStall) {
      return store.recordStall({
        worldKey: this.getWorldKey?.() || 'local',
        ...fp,
        reason,
        threshold: this.stallThreshold,
      });
    }
    const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
    const prev = this._localStalls.get(key) ?? { count: 0 };
    const count = prev.count + 1;
    const entry = {
      fingerprint: key,
      ...fp,
      count,
      reason: String(reason ?? 'blocked'),
      stalled: count >= this.stallThreshold,
      deferredUntil: count >= this.stallThreshold ? Date.now() + 5 * 60_000 : 0,
    };
    this._localStalls.set(key, entry);
    if (this._localStalls.size > 128) this._localStalls.delete(this._localStalls.keys().next().value);
    return entry;
  }

  _checkStallDeferred({ playbook, params, snapshot, worldRev }) {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.isStallDeferred) {
      return store.isStallDeferred({ worldKey: this.getWorldKey?.() || 'local', ...fp });
    }
    const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
    const entry = this._localStalls.get(key);
    return entry?.stalled && entry.deferredUntil > Date.now() ? entry : null;
  }

  _clearStall({ playbook, params, snapshot, worldRev }) {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.clearStall) {
      store.clearStall({ worldKey: this.getWorldKey?.() || 'local', targetKey: fp.targetKey });
    }
    for (const [k, entry] of this._localStalls.entries()) {
      if (entry.targetKey === fp.targetKey) this._localStalls.delete(k);
    }
  }

  getActiveMissionProgress() {
    const active = this._activeMission;
    if (!active) return null;
    const { invocation, checkpoint, primaryCheckpoint } = active;
    const params = invocation?.params ?? {};
    const target = [params.net_gain, params.count, params.target, params.amount, sumConfirmedNumbers(params.quotas)].find(
      (v) => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    if (!target) return null;
    const item = params.item ?? params.block ?? params.crop ?? params.material ?? params.target_item ?? null;
    const confObj = primaryCheckpoint?.confirmed ?? checkpoint?.confirmed ?? {};
    let confirmedFromMap = 0;
    if (item && typeof confObj[item] === 'number' && Number.isFinite(confObj[item])) {
      confirmedFromMap = Math.max(0, confObj[item]);
    } else {
      for (const k of ['obtained', 'placed', 'planted', 'crafted', 'harvested', 'confirmed']) {
        if (typeof confObj[k] === 'number' && Number.isFinite(confObj[k]) && confObj[k] > 0) {
          confirmedFromMap = Math.max(confirmedFromMap, confObj[k]);
        }
      }
      if (confirmedFromMap === 0) {
        for (const v of Object.values(confObj)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            confirmedFromMap += v;
          }
        }
      }
    }
    const rawRem = primaryCheckpoint?.remaining ?? checkpoint?.remaining;
    let confirmed;
    let remaining;
    if (typeof rawRem === 'number' && Number.isFinite(rawRem)) {
      remaining = Math.max(0, rawRem);
      confirmed = Math.max(0, Math.min(target, confirmedFromMap > 0 ? confirmedFromMap : target - remaining));
    } else {
      confirmed = Math.max(0, Math.min(target, confirmedFromMap));
      remaining = Math.max(0, target - confirmed);
    }
    return {
      playbook: invocation?.playbook ?? checkpoint?.book ?? null,
      item,
      target,
      confirmed,
      remaining,
    };
  }

  _resolvedWriteLimit() {
    return this.maxWriteCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS;
  }

  _resolvedReadLimit() {
    return this.maxReadCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS;
  }

  _safeSnapshots() {
    const body = this.getBody?.();
    let snapshot = null;
    let toolSnapshot = null;
    try { snapshot = body?.snapshot?.() ?? null; } catch {}
    try { toolSnapshot = body?.toolSnapshot?.() ?? null; } catch {}
    return { snapshot, toolSnapshot };
  }

  _isMakeRoomAuthorized(policy, objectiveParams) {
    if (objectiveParams?.allowMakeRoom === false) return false;
    return policy?.allowAutoDrop !== false;
  }

  _evaluateRecoveryRule({
    objectivePlaybook,
    objectiveParams,
    ret,
    snapshot,
    toolSnapshot,
    policy,
    attemptedStrategies,
    failedStrategies,
    sustainCraftCount,
  }) {
    const retObj = ret && typeof ret === 'object' ? ret : null;
    const reason = typeof retObj?.reason === 'string' ? retObj.reason : null;
    const status = typeof retObj?.status === 'string' ? retObj.status : null;
    const needs = Array.isArray(retObj?.needs) ? retObj.needs : [];

    if (reason === 'diamond_craft_requires_authorization') {
      return { action: 'escalate', reason: 'diamond_craft_requires_approval' };
    }
    if (reason && UNRECOVERABLE_REASONS.has(reason)) {
      return { action: 'escalate', reason };
    }
    if (requiresCrossDimension(retObj, objectiveParams, policy)) {
      return { action: 'escalate', reason: 'cross_dimension_forbidden' };
    }

    const wantsTool =
      TOOL_BLOCK_REASONS.has(reason) ||
      status === 'need_tool' ||
      needs.includes('tool');
    const needsUnauthorizedDiamonds =
      wantsTool && requiresUnauthorizedDiamonds(retObj, objectiveParams, policy, { wantsTool: true });

    const wantsFood =
      FOOD_BLOCK_REASONS.has(reason) ||
      needs.includes('food') ||
      (PHYSICAL_PLAYBOOKS.has(objectivePlaybook) &&
        snapshot &&
        (((Number.isFinite(snapshot.health) && snapshot.health <= DEFAULT_FOOD_MIN_HEALTH) &&
          (snapshot.food ?? 20) < 18) ||
         (Number.isFinite(snapshot.food) && snapshot.food <= DEFAULT_FOOD_MIN_LEVEL)));

    if (wantsFood && !failedStrategies.has('sustain:food') && !attemptedStrategies.has('sustain:food')) {
      if (hasAuthorizedFood(snapshot, toolSnapshot, policy)) {
        return {
          action: 'recover',
          strategyKey: 'sustain:food',
          segment: {
            playbook: 'sustain',
            params: { needs: ['food'] },
            isRecovery: true,
            strategyKey: 'sustain:food',
          },
        };
      }
      if (FOOD_BLOCK_REASONS.has(reason) || needs.includes('food')) {
        return { action: 'escalate', reason: reason ?? 'low_food' };
      }
    }

    const wantsRoom =
      ROOM_BLOCK_REASONS.has(reason) ||
      status === 'make_room' ||
      status === 'need_room' ||
      needs.includes('make_room') ||
      needs.includes('room') ||
      (objectiveParams?.recoverDrops !== true && isRoomAcquiringPlaybook(objectivePlaybook, objectiveParams) && snapshot?.emptySlots === 0);

    if (wantsRoom && !failedStrategies.has('transfer:make_room') && !attemptedStrategies.has('transfer:make_room')) {
      if (this._isMakeRoomAuthorized(policy, objectiveParams)) {
        const avoidHeading = resolveAvoidHeading(retObj, snapshot);
        return {
          action: 'recover',
          strategyKey: 'transfer:make_room',
          segment: {
            playbook: 'transfer',
            params: {
              mode: 'make_room',
              ...(avoidHeading !== undefined && { avoidHeading }),
            },
            isRecovery: true,
            strategyKey: 'transfer:make_room',
          },
        };
      }
      if (ROOM_BLOCK_REASONS.has(reason) || status === 'make_room' || status === 'need_room' || snapshot?.emptySlots === 0) {
        return { action: 'escalate', reason: reason ?? 'inventory_full' };
      }
    }

    if (wantsTool && !failedStrategies.has('sustain:tool') && !attemptedStrategies.has('sustain:tool')) {
      const toolCraftDisabled = objectiveParams?.allowToolCraft === false;
      if (!toolCraftDisabled && sustainCraftCount >= DEFAULT_MAX_SUSTAIN_TOOL_SEGMENTS) {
        return { action: 'escalate', reason: reason ?? 'tool_craft_budget_exhausted' };
      }
      const toolNeeds = Array.isArray(retObj?.needs) && retObj.needs.length ? retObj.needs : ['tool'];
      const requestedTool = extractRequestedTool(retObj);
      const minToolTier = extractMinToolTier(retObj);
      const minDurability = retObj?.minDurability ?? objectiveParams?.minDurability;
      const diamondAuthorized = Boolean(
        !toolCraftDisabled && (objectiveParams?.allowDiamondCraft === true || policy?.allowDiamondCraft === true)
      );
      const forwardedCraftBudget = Array.isArray(objectiveParams?.craftBudget)
        ? (diamondAuthorized
            ? [...objectiveParams.craftBudget]
            : objectiveParams.craftBudget.filter((m) => m !== 'diamond'))
        : null;
      return {
        action: 'recover',
        strategyKey: 'sustain:tool',
        isToolCraft: !toolCraftDisabled,
        segment: {
          playbook: 'sustain',
          params: {
            needs: toolNeeds,
            ...(requestedTool ? { toolItem: requestedTool } : {}),
            ...(minToolTier !== undefined ? { minToolTier } : {}),
            ...(Number.isFinite(minDurability) && minDurability > 0 && { minDurability }),
            allowChestSearch: true,
            ...(toolCraftDisabled ? { maxCrafts: 0 } : {}),
            ...(forwardedCraftBudget ? { craftBudget: forwardedCraftBudget } : {}),
            ...(diamondAuthorized ? { allowDiamondCraft: true } : {}),
          },
          isRecovery: true,
          strategyKey: 'sustain:tool',
          toolCraftDisabled,
          needsUnauthorizedDiamonds,
        },
      };
    }

    if (needsUnauthorizedDiamonds && (failedStrategies.has('sustain:tool') || attemptedStrategies.has('sustain:tool'))) {
      return { action: 'escalate', reason: 'diamond_craft_requires_approval' };
    }

    if (status === 'escalate') {
      return { action: 'escalate', reason: reason ?? 'playbook_escalated' };
    }

    return { action: 'none', reason };
  }

  _launchSegment({ segment, checkpoint, primaryCheckpoint, overrideDir, dispatch, policy, snapshot, wallMs, missionGate,
    onDispatchOutcome, getTactical, captureReceipt }) {
    const runner = this.getRunner();
    const remWrite = Math.max(0, checkpoint.budget.writeCalls - checkpoint.budget.usedWriteCalls);
    const remRead = Math.max(0, checkpoint.budget.readCalls - checkpoint.budget.usedReadCalls);
    const segmentWallMs = Math.max(1, Math.min(this.wallMs, wallMs ?? checkpoint.budget.wallMs));
    const cpRef = primaryCheckpoint ?? checkpoint;
    const profileHints = { home: cloneJsonSafe(policy?.home ?? null),
      ...(!policy?.home && policy?.baseAnchor && { baseAnchor: cloneJsonSafe(policy.baseAnchor) }),
      defensiveEditAllowance: policy?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE };

    const runtimeCtx = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      mission: {
        playbook: cpRef.objective.playbook,
        params: cloneJsonSafe(cpRef.objective.params ?? {}),
        attempts: checkpoint.attempts + 1,
        isRecovery: Boolean(segment.isRecovery),
      },
      checkpoint: {
        objective: cloneJsonSafe(cpRef.objective),
        book: segment.playbook,
        confirmed: cloneJsonSafe(cpRef.confirmed),
        ...(checkpoint.uncertain.length ? { uncertain: cloneJsonSafe(checkpoint.uncertain) } : {}),
        ...(cpRef.remaining !== undefined ? { remaining: cloneJsonSafe(cpRef.remaining) } : {}),
        ...(!segment.isRecovery && cpRef.bookState ? { bookState: cloneJsonSafe(cpRef.bookState) } : {}),
        attempts: checkpoint.attempts,
        budget: { ...checkpoint.budget },
      },
      policy: {
        ...profileHints,
        allowAutoDrop: policy?.allowAutoDrop !== false,
        keepItems: Array.isArray(policy?.keepItems) ? [...policy.keepItems] : [],
        cheatShortcuts: Boolean(policy?.cheatShortcuts),
        ...(policy?.worldProfile ? { worldProfile: policy.worldProfile } : {}),
        ...(policy?.dimension ? { dimension: policy.dimension } : {}),
        allowDiamondCraft: Boolean(policy?.allowDiamondCraft),
      },
      ...(snapshot ? {
        snapshot: {
          ...profileHints,
          ...(snapshot.lastDeathHint && { lastDeathHint: cloneJsonSafe(snapshot.lastDeathHint) }),
          dimension: snapshot.dimension ?? null,
          health: snapshot.health ?? null,
          food: snapshot.food ?? null,
          emptySlots: snapshot.emptySlots ?? null,
          pos: snapshot.pos ? { ...snapshot.pos } : null,
        },
      } : {}),
    };

    const segDispatch = (cap, args, ctx = {}) => {
      if (missionGate?.isStopping?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission stopped.');
      }
      if (missionGate?.isSoftYielded?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission yielded to owner query.', {
          details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'yielded_to_owner', effects: FX.CONFIRMED },
        });
      }
      if (
        missionGate?.isTimedOut?.() ||
        (missionGate?.deadlineMono !== undefined && performance.now() >= missionGate.deadlineMono)
      ) {
        missionGate?.markTimedOut?.();
        throw new ContractError(E.TIMEOUT, `Mission wall-clock limit (${checkpoint.budget.wallMs}ms) reached.`);
      }
      const kind = getCapability(cap)?.kind;
      if (kind === 'write') {
        if (checkpoint.budget.usedWriteCalls >= checkpoint.budget.writeCalls) {
          throw new ContractError(E.LIMIT_EXCEEDED, `${checkpoint.budget.writeCalls}-write mission budget exhausted.`);
        }
        checkpoint.budget.usedWriteCalls++;
      } else {
        if (checkpoint.budget.usedReadCalls >= checkpoint.budget.readCalls) {
          throw new ContractError(E.LIMIT_EXCEEDED, `${checkpoint.budget.readCalls}-read mission budget exhausted.`);
        }
        checkpoint.budget.usedReadCalls++;
      }
      if (captureReceipt && !segment.isRecovery) ctx.captureReceipt = captureReceipt;
      const res = dispatch(cap, args, ctx);
      if (typeof onDispatchOutcome === 'function') {
        if (res && typeof res.then === 'function') {
          return res.then((resolved) => {
            onDispatchOutcome(cap, resolved);
            return resolved;
          });
        }
        onDispatchOutcome(cap, res);
      }
      return res;
    };

    const runOpts = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      ...(segment.version !== undefined && { version: segment.version }),
      ...(overrideDir !== undefined && { overrideDir }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
      getTactical,
      dispatch: segDispatch,
    };

    // Support both M3-B ScriptRunner.start/run(sourceOrOpts, opts) conventions (function dispatch or { dispatch } opts).
    const dispatchArg = Object.assign((cap, args, ctx) => segDispatch(cap, args, ctx), {
      dispatch: segDispatch,
      ...(overrideDir !== undefined && { overrideDir }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
    });

    const normalizeHandle = (raw) => {
      if (raw && typeof raw.done?.then === 'function') return raw;
      return { pid: raw?.pid ?? null, done: Promise.resolve(raw), stop: () => Promise.resolve(raw) };
    };
    if (typeof runner?.start === 'function') {
      return normalizeHandle(runner.start(runOpts, dispatchArg));
    }
    if (typeof runner?.run === 'function') {
      return normalizeHandle(runner.run(runOpts, dispatchArg));
    }
    throw new ContractError(E.API_UNKNOWN, 'Playbook execution requires ScriptRunner.start/run (M3-B).');
  }

  start(invocation, { dispatch, checkAdmission, waitForResume, plan, objectiveState, getTactical, onRunnerPhases, onVerified } = {}) {
    const startMono = performance.now();
    const missionDeadlineMono = Math.min(startMono + this.wallMs, plan?.deadlineMono ?? Infinity);
    const overrideDir = invocation.overrideDir ?? this.getOverrideDir?.();
    const stockGoal = objectiveState && planStockGoal(invocation.playbook, invocation.params ?? {});
    const captureReceipt = stockGoal?.transferMode && !stockGoal.absolute
      ? (cap, args) => captureTransfer(this.getBody(), objectiveState, stockGoal, invocation.params, cap, args)
      : null;

    const primaryCheckpoint = {
      objective: {
        playbook: invocation.playbook,
        params: cloneJsonSafe(invocation.params ?? {}),
        ...(invocation.version !== undefined && { version: invocation.version }),
      },
      confirmed: Object.create(null),
      remaining: invocation.params?.net_gain ?? invocation.params?.count ??
        (invocation.params?.quotas && sumConfirmedNumbers(invocation.params.quotas)),
      bookState: undefined,
      spentEdits: objectiveState?.spentEdits ?? { broken: 0, placed: 0 },
    };

    const checkpoint = {
      objective: primaryCheckpoint.objective,
      book: invocation.playbook,
      confirmed: primaryCheckpoint.confirmed,
      uncertain: [],
      get remaining() { return primaryCheckpoint.remaining; },
      set remaining(v) { primaryCheckpoint.remaining = v; },
      attempts: 0,
      budget: plan?.budget ?? {
        writeCalls: this._resolvedWriteLimit(),
        readCalls: this._resolvedReadLimit(),
        wallMs: this.wallMs,
        usedWriteCalls: 0,
        usedReadCalls: 0,
      },
    };

    let stopping = false;
    let softYielded = false;
    let timedOut = false;
    let currentHandle = null;
    const stopListeners = new Set();
    const softYieldListeners = new Set();
    const activeEntry = { invocation, checkpoint, primaryCheckpoint };
    this._activeMission = activeEntry;
    const missionTimer = setTimeout(() => {
      if (stopping || timedOut) return;
      timedOut = true;
      try { Promise.resolve(currentHandle?.stop?.()).catch(() => {}); } catch {}
    }, Math.max(0, missionDeadlineMono - startMono));
    missionTimer.unref?.();

    const done = (async () => {
      try {
      let aggApiCalls = 0;
      let aggEffects = FX.CONFIRMED;
      let aggStdout = '';
      let aggStdoutOmitted = 0;
      let aggStdoutLines = 0;
      const aggLedger = new DiagnosticLedger(LIMITS.STDERR_MAX_CHARS);
      let hasAggregateDiagnostics=false;
      const aggDiagnosticReasons = Object.create(null);
      let aggStderrCharsTruncated = 0;
      let aggStderrRecordsTruncated = 0;
      let aggReturnedCharsTruncated = 0;
      let aggCompactEligible = true;
      let aggFirstBlocker = null;
      let lastSegProgress = null;
      const aggUnconfirmed = [];
      const unconfirmedSeen = new Set();
      const aggPhases = { action_gaps_ms: [] };
      let firstForkRecorded = false;

      const attemptedStrategies = new Set();
      const failedStrategies = new Set();
      let sustainCraftCount = 0;
      let primarySegments = 0;
      let lastProgressScore = 0;
      let lastRemaining = primaryCheckpoint.remaining;
      let prevZeroProgressPrimarySig = null;

      const recordUnconfirmed = (items) => {
        if (items === undefined || items === null) return;
        const list = Array.isArray(items) ? items : [items];
        for (const item of list) {
          const k = JSON.stringify(item);
          if (!unconfirmedSeen.has(k)) {
            unconfirmedSeen.add(k);
            if (aggUnconfirmed.length < 8) aggUnconfirmed.push(item);
            if (checkpoint.uncertain.length < 8) checkpoint.uncertain.push(item);
          }
        }
      };

      const buildAggregatedResult = ({ state, error, returned, clearSolvedBlocker = false } = {}) => {
        const stderr = aggLedger.render();
        const truncated = {
          stdout_chars: aggStdoutOmitted,
          stdout_lines: aggStdoutLines,
          stderr_chars: aggStderrCharsTruncated + aggLedger.chars,
          stderr_records: aggStderrRecordsTruncated + aggLedger.omitted,
          returned_chars: aggReturnedCharsTruncated,
        };
        const hasDiagnosticReasons = Object.keys(aggDiagnosticReasons).length > 0;
        const hasProgress =
          Object.keys(checkpoint.confirmed).length > 0 ||
          checkpoint.remaining !== undefined ||
          (!clearSolvedBlocker && aggFirstBlocker) ||
          aggUnconfirmed.length > 0 ||
          hasDiagnosticReasons;
        const progressSummary = hasProgress
          ? {
              ...(Object.keys(checkpoint.confirmed).length && { confirmed: { ...checkpoint.confirmed } }),
              ...(checkpoint.remaining !== undefined && { remaining: checkpoint.remaining }),
              ...(!clearSolvedBlocker && aggFirstBlocker && { first_blocker: aggFirstBlocker }),
              ...(aggUnconfirmed.length && {
                unconfirmed: [...aggUnconfirmed],
                unconfirmed_count: unconfirmedSeen.size,
              }),
              ...(lastSegProgress?.recovered_blocked && {
                recovered_blocked: { ...lastSegProgress.recovered_blocked },
              }),
              ...(hasDiagnosticReasons && { diagnostic_reasons: { ...aggDiagnosticReasons } }),
            }
          : null;

        const out = {
          state,
          ...(error && { error }),
          elapsed_ms: Math.round(performance.now() - startMono),
          api_calls: aggApiCalls,
          effects: aggEffects,
          stdout: aggStdout,
          stderr,
          returned: returned === undefined ? null : returned,
          truncated,
        };
        return Object.defineProperties(out, {
          phases: { value: aggPhases },
          compactEligible: { value: aggCompactEligible },
          progress: { value: progressSummary ?? lastSegProgress },
          stderrRows: { value: aggLedger.records() },
        });
      };

      const escalateResult = ({ reason, state = J.OK, error = null, decision, stall = null } = {}) => {
        aggCompactEligible = false;
        const receipt = buildCompactEscalationReceipt({
          playbook: invocation.playbook,
          checkpoint,
          confirmed: checkpoint.confirmed,
          remaining: checkpoint.remaining,
          reason,
          attempts: checkpoint.attempts,
          decision: decision !== undefined ? decision : suggestEscalationDecision(reason),
        });
        if (stall) receipt.stall = stall;
        return buildAggregatedResult({
          state,
          ...(error && { error }),
          returned: receipt,
          clearSolvedBlocker: false,
        });
      };

      const runOneSegment = async (segment, { onDispatchOutcome } = {}) => {
        const remainingWallMs = missionDeadlineMono - performance.now();
        if (stopping || softYielded) {
          return {
            state: J.STOPPED,
            effects: FX.CONFIRMED,
            api_calls: 0,
            stdout: '',
            stderr: '',
            returned: null,
            truncated: {},
          };
        }
        if (timedOut || remainingWallMs <= 0) {
          timedOut = true;
          return {
            state: J.ERROR,
            error: normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.')),
            effects: FX.CONFIRMED,
            api_calls: 0,
            stdout: '',
            stderr: '',
            returned: null,
            truncated: {},
          };
        }
        checkpoint.book = segment.playbook;
        checkpoint.attempts += 1;
        const { snapshot } = this._safeSnapshots();
        const policy = this.getPolicy?.() ?? {};
        let handle;
        try {
          handle = this._launchSegment({
            segment,
            checkpoint,
            primaryCheckpoint,
            overrideDir,
            dispatch,
            policy,
            snapshot,
            wallMs: remainingWallMs,
            onDispatchOutcome,
            getTactical,
            captureReceipt,
            missionGate: {
              isStopping: () => stopping,
              isSoftYielded: () => softYielded,
              isTimedOut: () => timedOut,
              markTimedOut: () => { timedOut = true; },
              deadlineMono: missionDeadlineMono,
            },
          });
        } catch (err) {
          return {
            state: J.ERROR,
            error: normalizeError(err),
            effects: FX.CONFIRMED,
            api_calls: 0,
            stdout: '',
            stderr: '',
            returned: null,
            truncated: {},
          };
        }
        currentHandle = handle;
        const onStop = () => handle.stop?.();
        const onSoftYield = (opts) => (typeof handle.softYield === 'function' ? handle.softYield(opts) : handle.stop?.());
        stopListeners.add(onStop);
        softYieldListeners.add(onSoftYield);
        if (stopping || timedOut) onStop();
        else if (softYielded) onSoftYield({ reason: 'owner_query_yield' });
        let segRes;
        try {
          segRes = await Promise.resolve(handle.done).catch((err) => ({
            state: stopping || softYielded ? J.STOPPED : J.ERROR,
            error: normalizeError(err),
            effects: FX.UNKNOWN,
            ...(err?.phases ? { phases: err.phases } : {}),
          }));
        } finally {
          stopListeners.delete(onStop);
          softYieldListeners.delete(onSoftYield);
          if (currentHandle === handle) currentHandle = null;
        }
        onRunnerPhases?.(segRes.phases);
        return segRes;
      };

      const mergeSegmentOutput = (segment, segRes, { hostVerifiedProgress = false } = {}) => {
        aggApiCalls += segRes.api_calls ?? 0;
        aggEffects = mergeEffects(aggEffects, segRes.effects);

        const segPhases = segRes.phases;
        if (segPhases) {
          if (!firstForkRecorded) {
            firstForkRecorded = true;
            if (segPhases.fork_to_ready_ms !== undefined) aggPhases.fork_to_ready_ms = segPhases.fork_to_ready_ms;
            if (segPhases.first_rpc_ms !== undefined) aggPhases.first_rpc_ms = segPhases.first_rpc_ms;
            if (segPhases.prewarm_outcome !== undefined) aggPhases.prewarm_outcome = segPhases.prewarm_outcome;
          }
          if (Array.isArray(segPhases.action_gaps_ms)) {
            aggPhases.action_gaps_ms.push(...segPhases.action_gaps_ms);
          }
        }

        const outJoin = appendBoundedStdout(aggStdout, segRes.stdout);
        aggStdout = outJoin.stdout;
        aggStdoutOmitted += (segRes.truncated?.stdout_chars ?? 0) + outJoin.omitted;
        aggStdoutLines += segRes.truncated?.stdout_lines ?? 0;
        aggStderrCharsTruncated += segRes.truncated?.stderr_chars ?? 0;
        aggStderrRecordsTruncated += segRes.truncated?.stderr_records ?? 0;
        aggReturnedCharsTruncated += segRes.truncated?.returned_chars ?? 0;

        const stderrMerge = appendSegmentDiagnostics(aggLedger, segRes, aggDiagnosticReasons);
        hasAggregateDiagnostics ||= stderrMerge.hasDiagnostic;
        const segHasRecoverableDiagnostic = stderrMerge.hasSoftDiagnostic || Boolean(segRes.progress?.recovered_blocked);
        const segOnlyRecoverablePartial = Boolean(
          segRes.state === J.OK &&
          !segRes.error &&
          segRes.effects !== FX.UNKNOWN &&
          aggEffects !== FX.UNKNOWN &&
          aggUnconfirmed.length === 0 &&
          !stderrMerge.hasHardDiagnostic &&
          segHasRecoverableDiagnostic
        );

        if (
          (segRes.compactEligible === false && !segOnlyRecoverablePartial) ||
          (segRes.effects !== FX.CONFIRMED && !segOnlyRecoverablePartial) ||
          segRes.state !== J.OK ||
          Boolean(segRes.error) ||
          stderrMerge.hasHardDiagnostic ||
          (stderrMerge.hasDiagnostic && !segOnlyRecoverablePartial) ||
          aggStdoutOmitted > 0 ||
          aggStdoutLines > 0 ||
          aggStderrCharsTruncated > 0 ||
          aggStderrRecordsTruncated > 0 ||
          aggLedger.omitted > 0 || aggLedger.chars > 0 ||
          aggReturnedCharsTruncated > 0
        ) {
          aggCompactEligible = false;
        }

        const ret = segRes.returned;
        const retObj = ret && typeof ret === 'object' && !Array.isArray(ret) ? ret : null;
        let segConfirmedGain = 0;
        let segRemainingDropped = false;
        let unbackedZeroRemaining = false;

        if (!segment.isRecovery) {
          primarySegments += 1;
          const prevProgressScore = lastProgressScore;
          const objectiveParams = segment.params
            ? { ...(primaryCheckpoint.objective.params ?? {}), ...segment.params }
            : primaryCheckpoint.objective.params;
          if (!stockGoal) {
            const extractedConfirmed = extractObjectiveConfirmed(segRes, retObj, invocation.playbook, objectiveParams);
            mergeObjectiveCheckpointConfirmed(primaryCheckpoint.confirmed, extractedConfirmed, invocation.playbook);
          }

          const progressScore = sumConfirmedNumbers(primaryCheckpoint.confirmed);
          segConfirmedGain = Math.max(0, progressScore - prevProgressScore);
          const reqCheck = primaryCheckpoint.objective.playbook
            ? resolveObjectiveRequirements(primaryCheckpoint.objective.playbook, objectiveParams)
            : { totalCount: null, byItem: null };
          const reportedZeroRemaining = isZeroRemaining(retObj?.remaining) || isZeroRemaining(segRes.progress?.remaining);
          unbackedZeroRemaining = Boolean(
            reportedZeroRemaining &&
            !hostVerifiedProgress &&
            segConfirmedGain === 0 &&
            reqCheck.totalCount !== null &&
            progressScore < reqCheck.totalCount &&
            !(
              retObj?.reason === 'already_satisfied' ||
              (primaryCheckpoint.objective.playbook === 'gather' &&
                typeof objectiveParams?.target === 'number' &&
                Number.isFinite(retObj?.checkpoint?.initialCount) &&
                retObj.checkpoint.initialCount >= objectiveParams.target)
            )
          );

          if (!stockGoal && !unbackedZeroRemaining) {
            if (retObj?.remaining !== undefined) {
              primaryCheckpoint.remaining = retObj.remaining;
            } else if (segRes.progress?.remaining !== undefined) {
              primaryCheckpoint.remaining = segRes.progress.remaining;
            } else if (typeof primaryCheckpoint.objective.params?.net_gain === 'number') {
              primaryCheckpoint.remaining = Math.max(0, primaryCheckpoint.objective.params.net_gain - progressScore);
            }
          }

          const incomingBookState = retObj?.checkpoint?.bookState ?? retObj?.bookState;
          if (incomingBookState && typeof incomingBookState === 'object' && !Array.isArray(incomingBookState)) {
            const sanitized = sanitizeBookState(incomingBookState, primaryCheckpoint.bookState);
            if (sanitized) primaryCheckpoint.bookState = sanitized;
          }

          segRemainingDropped =
            !unbackedZeroRemaining &&
            typeof lastRemaining === 'number' &&
            typeof primaryCheckpoint.remaining === 'number' &&
            primaryCheckpoint.remaining < lastRemaining;
          if (progressScore > lastProgressScore || segRemainingDropped || hostVerifiedProgress) {
            lastProgressScore = Math.max(lastProgressScore, progressScore);
            lastRemaining = primaryCheckpoint.remaining;
            attemptedStrategies.clear();
            failedStrategies.clear();
          }
          if (segRes.progress) lastSegProgress = segRes.progress;
        }

        recordUnconfirmed(segRes.progress?.unconfirmed);
        recordUnconfirmed(retObj?.unconfirmed);
        if (segRes.progress?.first_blocker && !aggFirstBlocker) {
          aggFirstBlocker = segRes.progress.first_blocker;
        }
        return { segConfirmedGain, segRemainingDropped, unbackedZeroRemaining };
      };

      const buildStoppedResult = (segRes = null) =>
        buildAggregatedResult({
          state: J.STOPPED,
          returned:
            !segRes || checkpoint.attempts === 1
              ? (segRes ? segRes.returned : primaryCheckpoint.confirmed)
              : {
                  status: 'stopped',
                  playbook: invocation.playbook,
                  confirmed: { ...primaryCheckpoint.confirmed },
                  ...(primaryCheckpoint.remaining !== undefined && { remaining: primaryCheckpoint.remaining }),
                  attempts: checkpoint.attempts,
                },
        });

      const checkBoundaryGates = (check = checkAdmission) => {
        if (stopping || softYielded) {
          return { halt: true, result: buildStoppedResult() };
        }
        try {
          check?.();
        } catch (err) {
          const norm = normalizeError(err);
          if (aggEffects === FX.UNKNOWN || aggUnconfirmed.length > 0) {
            return { halt: true, result: escalateResult({ reason: norm.code ?? 'admission_aborted', state: J.ERROR, error: norm }) };
          }
          return { halt: true, result: buildAggregatedResult({ state: J.ERROR, error: norm, returned: null }) };
        }
        if (timedOut || performance.now() >= missionDeadlineMono) {
          timedOut = true;
          const err = normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.'));
          if (aggEffects === FX.UNKNOWN || aggUnconfirmed.length > 0) {
            return { halt: true, result: escalateResult({ reason: E.TIMEOUT, state: J.ERROR, error: err }) };
          }
          return { halt: true, result: buildAggregatedResult({ state: J.ERROR, error: err, returned: null }) };
        }
        return { halt: false };
      };

      const refreshStock = () => {
        if (!stockGoal) return;
        const counts = objectiveInventory(this.getBody(), invocation.playbook, invocation.params);
        const confirmed = refreshPlanStock(objectiveState, stockGoal, counts);
        for (const key of Object.keys(primaryCheckpoint.confirmed)) delete primaryCheckpoint.confirmed[key];
        Object.assign(primaryCheckpoint.confirmed, confirmed);
        primaryCheckpoint.remaining = objectiveState.remaining;
        if (invocation.playbook === 'gather') {
          const baseline = objectiveState.inventoryBaseline;
          primaryCheckpoint.bookState = {
            ...primaryCheckpoint.bookState,
            blocksBrokenUsed: objectiveState.spentEdits.broken,
            blocksPlacedUsed: objectiveState.spentEdits.placed,
            ...(stockGoal.byItem ? { quotaBaseline: Object.fromEntries(Object.keys(stockGoal.byItem).map(item=>[item,baseline[item] ?? 0])) }
              : { inventoryBaseline: sumConfirmedNumbers(baseline) }),
          };
        }
      };

      const buildPrimarySegment = () => {
        const params = cloneJsonSafe(invocation.params ?? {});
        const origNetGain = primaryCheckpoint.objective.params?.net_gain;
        const origCount = primaryCheckpoint.objective.params?.count;
        if (
          typeof origNetGain === 'number' &&
          typeof primaryCheckpoint.remaining === 'number' &&
          primaryCheckpoint.remaining > 0 &&
          primaryCheckpoint.remaining <= origNetGain
        ) {
          params.net_gain = primaryCheckpoint.remaining;
        } else if (
          origNetGain === undefined &&
          typeof origCount === 'number' &&
          typeof primaryCheckpoint.remaining === 'number' &&
          primaryCheckpoint.remaining > 0 &&
          primaryCheckpoint.remaining <= origCount
        ) {
          params.count = primaryCheckpoint.remaining;
        }
        if (stockGoal?.transferMode && !stockGoal.absolute && objectiveState.remaining > 0) {
          delete params.item;
          delete params.count;
          params.items = Object.entries(objectiveState.remainingByItem)
            .filter(([, count]) => count > 0).map(([item, count]) => ({ item, count }));
        }
        if (invocation.playbook === 'travel') {
          const defaults = journeyEditDefaults(params.intent);
          for (const [limit, edit] of [['maxBreak','broken'],['maxPlace','placed']]) {
            const spent = primaryCheckpoint.spentEdits[edit];
            if (spent > 0) params[limit] = Math.max(0, (params[limit] ?? (params.route==='safe' ? 0 : defaults[limit])) - spent);
          }
        }
        const origMaxBreakBudget = primaryCheckpoint.objective.params?.maxBreakBudget;
        if (typeof origMaxBreakBudget === 'number' && Number.isFinite(origMaxBreakBudget)) {
          params.maxBreakBudget = Math.floor(origMaxBreakBudget);
        }
        return {
          playbook: invocation.playbook,
          params,
          ...(invocation.version !== undefined && { version: invocation.version }),
          isRecovery: false,
        };
      };

      const stockComplete = () => stockGoal && primaryCheckpoint.remaining === 0;
      const completeStock = (retObj = {}) => {
        onVerified?.();
        const { reason, decision, continue:more, escalation, ...fields } = retObj;
        const confirmedByItem = { ...primaryCheckpoint.confirmed };
        const confirmed = typeof retObj.confirmed === 'object' && retObj.confirmed !== null
          ? confirmedByItem : sumConfirmedNumbers(confirmedByItem);
        return buildAggregatedResult({ state:J.OK, clearSolvedBlocker:true, returned:{
          ...fields,status:'ok',playbook:invocation.playbook,remaining:0,confirmed,confirmedByItem,attempts:checkpoint.attempts,
          ...(objectiveState.remainingByItem && { remainingByItem:{ ...objectiveState.remainingByItem } }),
        } });
      };

      // Admission check (Rule 1 + Rule 3 pre-flight for physical / item-acquiring playbooks).
      const admissionGate = checkBoundaryGates(() => { checkAdmission?.(); refreshStock(); });
      if (admissionGate.halt) return admissionGate.result;
      if (stockComplete()) return completeStock({ reason:'already_satisfied' });

      const needsPreflight =
        PHYSICAL_PLAYBOOKS.has(invocation.playbook) ||
        isRoomAcquiringPlaybook(invocation.playbook, invocation.params);

      let nextSegment = buildPrimarySegment();
      const tryScheduleRecovery = ({ ret = null, snapshot, toolSnapshot, policy, apply = true } = {}) => {
        const snaps = snapshot !== undefined || toolSnapshot !== undefined ? { snapshot, toolSnapshot } : this._safeSnapshots();
        const evalRes = this._evaluateRecoveryRule({
          objectivePlaybook: invocation.playbook, objectiveParams: invocation.params, ret,
          snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy: policy ?? (this.getPolicy?.() ?? {}),
          attemptedStrategies, failedStrategies, sustainCraftCount,
        });
        const canSchedule = apply && evalRes.action === 'recover';
        if (canSchedule) {
          attemptedStrategies.add(evalRes.strategyKey);
          if (evalRes.isToolCraft) sustainCraftCount++;
          nextSegment = evalRes.segment;
        }
        return { ...evalRes, scheduled: canSchedule };
      };

      if (needsPreflight) {
        const preflight = tryScheduleRecovery();
        if (preflight.action === 'escalate') {
          return escalateResult({ reason: preflight.reason });
        }
      }

      while (checkpoint.attempts < this.maxSegments) {
        if (checkpoint.attempts > 0) {
          const handoff = this.getRunner()?.waitForHandoff?.();
          if (handoff) await handoff;
        }
        for (let pause; !stopping && !softYielded && (pause = waitForResume?.());) await pause;
        const gateBefore = checkBoundaryGates(() => {
          checkAdmission?.();
          if (checkpoint.attempts > 0 && !nextSegment.isRecovery && stockGoal) {
            refreshStock();
            nextSegment = buildPrimarySegment();
          }
        });
        if (gateBefore.halt) return gateBefore.result;
        if (stockComplete()) return completeStock();

        const segment = nextSegment;
        const preSnap = this._safeSnapshots().snapshot;
        let lastDispatchPos = isValidPoint(preSnap?.pos) ? { ...preSnap.pos } : null;
        let segDispatchItemGain = false;
        let segDispatchRouteProgress = false;
        let segDispatchUnknown = false;

        const onDispatchOutcome = (cap, res) => {
          if (!res || typeof res !== 'object') return;
          if (classifyReceipt(res).isUnknown ||
              (Array.isArray(res.unconfirmed) ? res.unconfirmed.length > 0 : res.unconfirmed != null)) {
            segDispatchUnknown = true;
            return;
          }
          if (!objectiveState && invocation.playbook === 'travel' && !segment.isRecovery && cap === 'mc.move') {
            for (const key of ['broken','placed']) {
              const count = res.edits?.[key];
              if (Number.isFinite(count) && count > 0) primaryCheckpoint.spentEdits[key] += count;
            }
          }
          for (const key of ['obtained', 'confirmed', 'crafted', 'placed', 'deposited', 'withdrawn', 'collected', 'harvested']) {
            if (typeof res[key] === 'number' && Number.isFinite(res[key]) && res[key] > 0) {
              segDispatchItemGain = true;
              break;
            }
          }
          if (cap === 'mc.move') {
            if (res.reached === true || res.status === 'ok') {
              segDispatchRouteProgress = true;
            } else if (isValidPoint(res.pos)) {
              if (lastDispatchPos) {
                const dist = Math.hypot(
                  res.pos.x - lastDispatchPos.x,
                  res.pos.y - lastDispatchPos.y,
                  res.pos.z - lastDispatchPos.z
                );
                if (dist >= 0.25) segDispatchRouteProgress = true;
              }
              lastDispatchPos = { ...res.pos };
            }
          }
        };

        const segRes = await runOneSegment(segment, { onDispatchOutcome });
        for (let pause; !stopping && !softYielded && (pause = waitForResume?.());) await pause;
        const postSnap = this._safeSnapshots().snapshot;
        const postWorldRev = safeWorldRev(this.body, postSnap);
        const hostPoseMoved = Boolean(
          isValidPoint(preSnap?.pos) &&
          isValidPoint(postSnap?.pos) &&
          Math.hypot(
            postSnap.pos.x - preSnap.pos.x,
            postSnap.pos.y - preSnap.pos.y,
            postSnap.pos.z - preSnap.pos.z
          ) >= 0.25
        );
        let hostInvGain = false;
        if (
          preSnap?.inventory &&
          postSnap?.inventory &&
          typeof preSnap.inventory === 'object' &&
          typeof postSnap.inventory === 'object'
        ) {
          const isItemObj = Boolean(invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(invocation.playbook));
          for (const [k, rawAfter] of Object.entries(postSnap.inventory)) {
            const after = typeof rawAfter === 'number' && Number.isFinite(rawAfter) ? rawAfter : 0;
            const before = typeof preSnap.inventory[k] === 'number' && Number.isFinite(preSnap.inventory[k])
              ? preSnap.inventory[k]
              : 0;
            if (after > before) {
              if (!isItemObj || isObjectiveItemMatch(k, invocation.playbook, invocation.params)) {
                hostInvGain = true;
                break;
              }
            }
          }
        }
        const segHostVerified = Boolean(
          !segDispatchUnknown &&
          segRes.effects !== FX.UNKNOWN &&
          aggEffects !== FX.UNKNOWN &&
          aggUnconfirmed.length === 0 &&
          (segDispatchItemGain || segDispatchRouteProgress || hostPoseMoved || hostInvGain)
        );
        let scopeError;
        if (!stopping && !softYielded) {
          try {
            checkAdmission?.();
            if (stockGoal && !segDispatchUnknown && !objectiveState.unresolvedDispatch && !classifyReceipt(segRes).isUnknown)
              refreshStock();
          } catch (err) { scopeError = err; }
        }
        const segStats = mergeSegmentOutput(segment, segRes, { hostVerifiedProgress: segHostVerified });

        // Rule 1: Stop / soft-yield / epoch / disconnect / wall-clock
        if (stopping || softYielded) {
          return buildStoppedResult(segRes);
        }
        if (segRes.error?.code === E.TIMEOUT && performance.now() >= missionDeadlineMono) timedOut = true;
        const gateAfter = checkBoundaryGates(() => { if (scopeError) throw scopeError; });
        if (gateAfter.halt) return gateAfter.result;
        if (segRes.state === J.STOPPED) {
          return buildStoppedResult(segRes);
        }

        // Rule 2: Unknown effects, fence errors, or unconfirmed cells -> immediate stop & escalate!
        if (
          aggEffects === FX.UNKNOWN || segDispatchUnknown || objectiveState?.unresolvedDispatch ||
          classifyReceipt(segRes).isUnknown || classifyReceipt(segRes.returned).isUnknown ||
          aggUnconfirmed.length > 0 ||
          segRes.error?.code === E.UNCONFIRMED_EFFECT ||
          (segRes.error?.code === 'WRITE_FENCE' && classifyReceipt({ ...segRes.error.details, reason: 'write_fence' }).isUnknown)
        ) {
          aggEffects = FX.UNKNOWN;
          const retUnknown = segRes.returned && typeof segRes.returned === 'object' && !Array.isArray(segRes.returned)
            ? segRes.returned
            : null;
          const reason =
            segRes.error?.code ??
            (typeof retUnknown?.reason === 'string' ? retUnknown.reason : null) ??
            'unknown_effects';
          return escalateResult({
            reason,
            state: segRes.state === J.ERROR ? J.ERROR : J.OK,
            error: segRes.state === J.ERROR ? segRes.error : null,
            ...(retUnknown?.reason === reason && retUnknown?.decision !== undefined ? { decision: retUnknown.decision } : {}),
          });
        }

        const ret = segRes.returned;
        const retObj = ret && typeof ret === 'object' && !Array.isArray(ret) ? ret : null;
        const retStatus = typeof retObj?.status === 'string' ? retObj.status : null;
        const reason = retObj?.reason ?? segRes.error?.details?.reason;
        const isResumableReflexPause = classifyReceipt({ ...retObj, effects: mergeEffects(segRes.effects, retObj?.effects), reason }).isReflexPause;

        const needsRecoverySignal =
          segRes.state === J.ERROR ||
          isResumableReflexPause ||
          retStatus === 'escalate' ||
          retStatus === 'checkpoint' ||
          retStatus === 'blocked' ||
          retStatus === 'failed' ||
          retStatus === 'partial' ||
          retStatus === 'need_sustain' ||
          retStatus === 'make_room' ||
          retStatus === 'need_room' ||
          retStatus === 'need_tool';

        // Fast-path clean completion for confirmed or credibly completed partial primary segments (preserving historical aggEffects!).
        const isCleanPrimary = !segment.isRecovery && segRes.state === J.OK && !segRes.error && !needsRecoverySignal && retObj?.continue !== true;
        if (stockComplete() && (isResumableReflexPause || segRes.state === J.OK && !segRes.error)) return completeStock(segment.isRecovery ? undefined : retObj ?? undefined);
        const hasObjectiveEvidence = !stockGoal && (!invocation.playbook || hasObjectiveCompletionEvidence({
          retObj,
          segRes,
          checkpoint,
          objectivePlaybook: invocation.playbook,
          objectiveParams: invocation.params,
        }));
        const isConfirmedComplete = isCleanPrimary && segRes.effects === FX.CONFIRMED && (!invocation.playbook || hasObjectiveEvidence);
        const isPartialComplete = isCleanPrimary && segRes.effects === FX.PARTIAL && retStatus === 'ok' && hasObjectiveEvidence;
        if (isConfirmedComplete || isPartialComplete) {
          if (aggEffects !== FX.UNKNOWN) onVerified?.();
          const isItemObjective = Boolean(invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(invocation.playbook));
          const filteredRetConfirmed =
            isItemObjective &&
            retObj?.confirmed &&
            typeof retObj.confirmed === 'object' &&
            !Array.isArray(retObj.confirmed)
              ? filterObjectiveConfirmed(retObj.confirmed, invocation.playbook, invocation.params)
              : null;
          const hasRetConfirmedByItem = Boolean(
            (!retObj?.confirmed || typeof retObj.confirmed !== 'object' || Array.isArray(retObj.confirmed)) &&
            retObj?.confirmedByItem &&
            typeof retObj.confirmedByItem === 'object' &&
            !Array.isArray(retObj.confirmedByItem)
          );
          const filteredRetConfirmedByItem =
            isItemObjective && hasRetConfirmedByItem
              ? filterObjectiveConfirmed(retObj.confirmedByItem, invocation.playbook, invocation.params)
              : null;
          const filteredProgressConfirmed =
            isItemObjective &&
            segRes.progress?.confirmed &&
            typeof segRes.progress.confirmed === 'object' &&
            !Array.isArray(segRes.progress.confirmed)
              ? filterObjectiveConfirmed(segRes.progress.confirmed, invocation.playbook, invocation.params)
              : null;
          const hadFilteredOutKeys = Boolean(
            (filteredRetConfirmed &&
              Object.keys(retObj.confirmed).some((k) => !Object.hasOwn(filteredRetConfirmed, k))) ||
            (filteredRetConfirmedByItem &&
              Object.keys(retObj.confirmedByItem).some((k) => !Object.hasOwn(filteredRetConfirmedByItem, k))) ||
            (filteredProgressConfirmed &&
              Object.keys(segRes.progress.confirmed).some((k) => !Object.hasOwn(filteredProgressConfirmed, k)))
          );
          const scalarByItemMismatch = Boolean(
            filteredRetConfirmedByItem &&
            typeof retObj?.confirmed === 'number' &&
            Number.isFinite(retObj.confirmed) &&
            retObj.confirmed !== sumConfirmedNumbers(filteredRetConfirmedByItem)
          );
          if (
            checkpoint.attempts === 1 &&
            segRes.effects === FX.CONFIRMED &&
            aggEffects === FX.CONFIRMED &&
            !hadFilteredOutKeys &&
            !scalarByItemMismatch &&
            !hasAggregateDiagnostics &&
            Object.keys(aggDiagnosticReasons).length === 0
          ) {
            return segRes;
          }
          if (
            checkpoint.attempts === 1 &&
            !hadFilteredOutKeys &&
            !scalarByItemMismatch &&
            aggEffects !== FX.UNKNOWN
          ) {
            return buildAggregatedResult({ state: J.OK, returned: ret, clearSolvedBlocker: true });
          }
          let resolvedConfirmed;
          if (
            typeof retObj?.confirmed === 'number' &&
            Object.keys(checkpoint.confirmed).length === 1 &&
            Object.hasOwn(checkpoint.confirmed, 'confirmed')
          ) {
            resolvedConfirmed = checkpoint.confirmed.confirmed;
          } else if (
            primarySegments === 1 &&
            !hadFilteredOutKeys &&
            !scalarByItemMismatch &&
            typeof retObj?.confirmed === 'number' &&
            Number.isFinite(retObj.confirmed) &&
            filteredRetConfirmedByItem
          ) {
            resolvedConfirmed = retObj.confirmed;
          } else if (Object.keys(checkpoint.confirmed).length > 0) {
            resolvedConfirmed = isItemObjective
              ? { ...filterObjectiveConfirmed(checkpoint.confirmed, invocation.playbook, invocation.params, { deduplicate: false }) }
              : { ...checkpoint.confirmed };
          } else if (isItemObjective) {
            resolvedConfirmed = filteredRetConfirmed
              ? { ...filteredRetConfirmed }
              : (typeof retObj?.confirmed === 'number' ? retObj.confirmed : {});
          } else {
            resolvedConfirmed = retObj?.confirmed;
          }
          let sanitizedConfirmedByItem;
          if (filteredRetConfirmedByItem) {
            if (primarySegments > 1 && resolvedConfirmed && typeof resolvedConfirmed === 'object') {
              const mergedByItem = {};
              for (const [k, v] of Object.entries(resolvedConfirmed)) {
                if (!GENERIC_ITEM_CONFIRMED_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
                  mergedByItem[k] = v;
                }
              }
              sanitizedConfirmedByItem = mergedByItem;
            } else {
              sanitizedConfirmedByItem = { ...filteredRetConfirmedByItem };
            }
          }
          const finalReturned = retObj && typeof retObj === 'object'
            ? {
                ...retObj,
                confirmed: resolvedConfirmed,
                ...(sanitizedConfirmedByItem !== undefined && { confirmedByItem: sanitizedConfirmedByItem }),
                attempts: checkpoint.attempts,
              }
            : ret;
          return buildAggregatedResult({ state: J.OK, returned: finalReturned, clearSolvedBlocker: true });
        }
        if (isCleanPrimary && segRes.effects === FX.CONFIRMED && !hasObjectiveEvidence) {
          return escalateResult({
            reason: retObj?.reason ?? 'incomplete_objective',
            decision: retObj?.decision,
          });
        }

        const { snapshot, toolSnapshot } = this._safeSnapshots();
        const policy = this.getPolicy?.() ?? {};

        if (segment.isRecovery) {
          if (isResumableReflexPause) {
            nextSegment = segment;
            continue;
          }
          const recoveryStatus = typeof retObj?.status === 'string' ? retObj.status : null;
          const recoverySucceeded =
            segRes.state === J.OK &&
            !segRes.error &&
            recoveryStatus === 'ok' &&
            (segRes.effects === FX.CONFIRMED ||
              (segRes.effects === FX.PARTIAL &&
                hasObjectiveCompletionEvidence({
                  retObj,
                  segRes,
                  checkpoint,
                  objectivePlaybook: segment.playbook,
                  objectiveParams: segment.params,
                  isRecovery: true,
                })));
          if (!recoverySucceeded) {
            if (segment.strategyKey) failedStrategies.add(segment.strategyKey);
            const isDiamondApprovalBlock =
              retObj?.reason === 'diamond_craft_requires_approval' ||
              retObj?.reason === 'diamond_craft_requires_authorization' ||
              (segment.strategyKey === 'sustain:tool' &&
                segment.needsUnauthorizedDiamonds === true &&
                !segment.toolCraftDisabled &&
                segRes.state !== J.ERROR &&
                (!retObj?.reason || !UNRECOVERABLE_REASONS.has(retObj.reason)));
            if (isDiamondApprovalBlock) {
              return escalateResult({
                reason: 'diamond_craft_requires_approval',
                state: J.OK,
              });
            }
            if (recoveryStatus === 'escalate' || segRes.state === J.ERROR) {
              return escalateResult({
                reason: retObj?.reason ?? segRes.error?.code ?? (recoveryStatus === 'escalate' ? 'recovery_escalated' : 'recovery_failed'),
                state: segRes.state === J.ERROR ? J.ERROR : J.OK,
                ...(segRes.state === J.ERROR && segRes.error ? { error: segRes.error } : {}),
                decision: retObj?.decision,
              });
            }
            if (failedStrategies.size >= 2) {
              return escalateResult({
                reason: retObj?.reason ?? segRes.error?.code ?? 'recovery_failed',
                state: J.OK,
                decision: retObj?.decision,
              });
            }
            const altRecovery = tryScheduleRecovery({ ret: retObj, snapshot, toolSnapshot, policy });
            if (altRecovery.scheduled) continue;
            const altReason = altRecovery.reason ?? retObj?.reason ?? segRes.error?.code ?? 'recovery_failed';
            return escalateResult({
              reason: altReason,
              ...(altReason === retObj?.reason ? { decision: retObj?.decision } : {}),
            });
          }

          // Recovery succeeded -> check if another pre-flight condition holds, else resume primary objective book!
          if (needsPreflight) {
            const followUp = tryScheduleRecovery({ snapshot, toolSnapshot, policy });
            if (followUp.action === 'escalate') {
              return escalateResult({ reason: followUp.reason });
            }
            if (followUp.scheduled) continue;
          }
          nextSegment = buildPrimarySegment();
          continue;
        }

        // Resume against the live pose and the unspent objective budgets.
        if (isResumableReflexPause) {
          if (needsPreflight && tryScheduleRecovery().scheduled) continue;
          nextSegment = buildPrimarySegment();
          continue;
        }

        // Primary segment did not finish cleanly -> evaluate Rule 3 + Rule 4!
        const curSegSig = buildSegmentLoopSignature({
          playbook: segment.playbook,
          params: segment.params,
          snapshot: postSnap ?? snapshot,
          worldRev: postWorldRev,
          retObj,
          bookState: primaryCheckpoint.bookState,
        });
        const madeProgress = Boolean(
          segHostVerified ||
          segStats.segConfirmedGain > 0 ||
          segStats.segRemainingDropped
        );
        if (madeProgress) {
          this._clearStall({
            playbook: segment.playbook,
            params: segment.params,
            snapshot: postSnap ?? snapshot,
            worldRev: postWorldRev,
          });
        }
        const hasHardBlocker = Boolean(
          aggEffects === FX.UNKNOWN ||
          segRes.effects === FX.UNKNOWN ||
          aggUnconfirmed.length > 0 ||
          segRes.state !== J.OK ||
          Boolean(segRes.error) ||
          segStats.unbackedZeroRemaining ||
          (typeof retObj?.reason === 'string' && UNRECOVERABLE_REASONS.has(retObj.reason))
        );
        const stallReason = retObj?.reason ?? segRes.error?.code ?? 'blocked';
        const stallEntry = !madeProgress
          ? this._recordStall({
              playbook: segment.playbook,
              params: segment.params,
              snapshot: postSnap ?? snapshot,
              worldRev: postWorldRev,
              reason: stallReason,
            })
          : null;
        if (stallEntry?.stalled) {
          return escalateResult({
            reason: 'stall_deferred',
            decision: `Target stalled ${stallEntry.count}x (${stallReason}) with unchanged inventory/world; defer and switch strategy.`,
            stall: {
              fingerprint: stallEntry.fingerprint,
              targetKey: stallEntry.targetKey,
              count: stallEntry.count,
              underlyingReason: stallReason,
              deferred: true,
              deferredUntil: stallEntry.deferredUntil,
            },
          });
        }
        const isRepeatedZeroProgressLoop = Boolean(
          !madeProgress &&
          prevZeroProgressPrimarySig !== null &&
          curSegSig === prevZeroProgressPrimarySig
        );

        const evalRes = tryScheduleRecovery({ ret: retObj, snapshot, toolSnapshot, policy, apply: false });

        const requestedContinuation = retStatus === 'checkpoint' || retObj?.continue === true;
        const isContinuation = segRes.effects === FX.PARTIAL
          ? segHostVerified || stockGoal && segStats.segConfirmedGain > 0 : requestedContinuation;
        if (isContinuation && !hasHardBlocker && evalRes.action === 'none') {
          if (isRepeatedZeroProgressLoop) {
            return escalateResult({ reason: 'zero_progress_loop', decision: retObj?.decision });
          }
          prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;
          nextSegment = buildPrimarySegment();
          continue;
        }
        prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;

        // Rule 4: if primary book already failed across 2 distinct recovery strategies without progress -> escalate!
        if (failedStrategies.size >= 2) {
          return escalateResult({
            reason: retObj?.reason ?? segRes.error?.code ?? 'two_strategies_exhausted',
            decision: retObj?.decision,
          });
        }

        if (evalRes.action === 'recover') {
          attemptedStrategies.add(evalRes.strategyKey);
          if (evalRes.isToolCraft) sustainCraftCount++;
          nextSegment = evalRes.segment;
          continue;
        }

        if (evalRes.action === 'escalate') {
          const keepPlaybookDecision =
            evalRes.reason === retObj?.reason ||
            evalRes.reason === 'playbook_escalated';
          return escalateResult({
            reason: evalRes.reason,
            ...(keepPlaybookDecision ? { decision: retObj?.decision } : {}),
          });
        }

        // A partial without a proved residual or a viable recovery rule still needs a decision.
        return escalateResult({
          reason: segRes.error?.code ?? (segRes.effects === FX.PARTIAL && (!retObj?.reason || retObj.reason === 'budget_slice')
            ? 'partial_unresolved' : retObj?.reason) ?? (segRes.state === J.ERROR ? 'segment_error' : 'unrecoverable_blocker'),
          state: segRes.state === J.ERROR ? J.ERROR : J.OK,
          error: segRes.state === J.ERROR ? segRes.error : null,
          decision: retObj?.decision,
        });
      }

      return escalateResult({ reason: 'max_segments_reached' });
      } finally {
        clearTimeout(missionTimer);
        if (this._activeMission === activeEntry) this._activeMission = null;
      }
    })();

    return {
      get pid() { return currentHandle?.pid ?? null; },
      done,
      softYield: (opts = {}) => {
        if (!stopping && !softYielded) {
          softYielded = true;
          clearTimeout(missionTimer);
          for (const listener of [...softYieldListeners]) listener(opts);
        }
        return done;
      },
      stop: () => {
        if (!stopping) {
          stopping = true;
          clearTimeout(missionTimer);
          for (const listener of [...stopListeners]) listener();
          currentHandle?.stop?.();
        }
        return done;
      },
    };
  }
}
