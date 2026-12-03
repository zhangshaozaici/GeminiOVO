import { createHash } from 'node:crypto';
import { itemVariantKey } from './capacity.js';
import { extractItemDamage, extractItemEnchants } from './player-slots.js';

function normalizeEnchants(enchants: any): Array<[string, number]> {
  if (!Array.isArray(enchants)) return [];
  return enchants
    .map((e): [string, number] => [String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, ''), Number(e?.lvl ?? e?.level ?? 0)])
    .filter(([name]) => Boolean(name))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
}

const DEFAULT_ENCHANT_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({
  mending: 30,
  silk_touch: 28,
  fortune: 26,
  looting: 24,
  infinity: 24,
  sharpness: 14,
  smite: 10,
  bane_of_arthropods: 6,
  power: 14,
  efficiency: 12,
  protection: 12,
  unbreaking: 10,
  feather_falling: 10,
  respiration: 10,
  aqua_affinity: 10,
  depth_strider: 10,
  fire_aspect: 8,
  flame: 8,
  punch: 6,
  knockback: 4,
  quick_charge: 12,
  multishot: 16,
  piercing: 10,
  sweeping: 10,
  thorns: 6,
});

function normalizedEnchantsOf(item: any) {
  if (!item || typeof item !== 'object') return [];
  const raw = Array.isArray(item.enchants) && item.enchants.length > 0
    ? item.enchants
    : extractItemEnchants(item.nbt ?? null, null);
  return normalizeEnchants(raw);
}

export function buildEnchantSignature(item: any) {
  const enchants = normalizedEnchantsOf(item);
  if (!enchants.length) return '';
  return enchants.map(([name, lvl]) => `${name}:${lvl}`).join(',');
}

export function extractItemDurability(item: any, registryData: any = null) {
  if (!item || typeof item !== 'object' || typeof item.name !== 'string') return null;
  const maxDurability = Number.isFinite(item.maxDurability) && item.maxDurability > 0
    ? Math.floor(item.maxDurability)
    : (Number.isFinite(registryData?.itemsByName?.[item.name]?.maxDurability)
      ? Math.floor(registryData.itemsByName[item.name].maxDurability)
      : null);
  const usedRaw = Number.isFinite(item.durabilityUsed)
    ? item.durabilityUsed
    : (Number.isFinite(item.damage) ? item.damage : extractItemDamage(item.nbt ?? null));
  const used = Number.isFinite(usedRaw) && usedRaw >= 0 ? Math.floor(usedRaw) : null;
  if (maxDurability == null && used == null) return null;
  const safeUsed = used ?? 0;
  const remaining = maxDurability != null ? Math.max(0, maxDurability - safeUsed) : null;
  return {
    used: safeUsed,
    ...(maxDurability != null ? { max: maxDurability, remaining } : {}),
  };
}

export function computeItemNbtHash(item: any, registryData = null) {
  if (!item || typeof item !== 'object' || typeof item.name !== 'string') return '';
  const variant = itemVariantKey(item);
  const dur = extractItemDurability(item, registryData);
  const enchSig = buildEnchantSignature(item);
  const payload = JSON.stringify([variant, dur ? dur.used : null, enchSig]);
  return createHash('sha256').update(payload).digest('hex').slice(0, 12);
}

/**
 * Generates a verifiable, generation-bound handle for an exact item stack in a slot.
 */
export function makeItemRef(item: any, { epoch = 0, containerRev = 0, windowId = 0, slot = null, registryData = null }: Record<string, any> = {}) {
  if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name) return null;
  const resolvedSlot = Number.isSafeInteger(slot) ? slot : (Number.isSafeInteger(item.slot) ? item.slot : 0);
  const durability = extractItemDurability(item, registryData);
  const enchantSig = buildEnchantSignature(item);
  const nbtHash = computeItemNbtHash(item, registryData);
  return {
    epoch: Number.isSafeInteger(epoch) ? epoch : 0,
    containerRev: Number.isSafeInteger(containerRev) ? containerRev : 0,
    windowId: Number.isSafeInteger(windowId) ? windowId : 0,
    slot: resolvedSlot,
    itemId: item.name,
    durability: durability ? durability.used : null,
    enchantSig,
    nbtHash,
  };
}

export function sameItemRefIdentity(a: any, b: any) {
  if (!a || !b) return false;
  if (a.itemId !== b.itemId) return false;
  if ((a.enchantSig ?? '') !== (b.enchantSig ?? '')) return false;
  if ((a.durability ?? null) !== (b.durability ?? null)) return false;
  if ((a.nbtHash ?? '') !== (b.nbtHash ?? '')) return false;
  return true;
}

/**
 * Verifies an itemRef against current epoch, window/container revision, slot, and live item.
 * Any epoch/revision drift or item/enchant/durability mismatch immediately invalidates the ref.
 */
export function verifyItemRef(ref: any, liveItem: any, { epoch, containerRev, windowId = 0, slot = undefined, registryData = null }: Record<string, any> = {}) {
  if (!ref || typeof ref !== 'object') {
    return { ok: false, reason: 'item_ref_invalid' };
  }
  if (epoch !== undefined && ref.epoch !== epoch) {
    return { ok: false, reason: 'item_ref_epoch_stale' };
  }
  if (ref.windowId !== undefined && windowId !== undefined && ref.windowId !== windowId) {
    return { ok: false, reason: 'item_ref_window_stale' };
  }
  if (containerRev !== undefined && ref.containerRev !== containerRev) {
    return { ok: false, reason: 'item_ref_rev_stale' };
  }
  if (slot !== undefined && ref.slot !== slot) {
    return { ok: false, reason: 'item_ref_slot_mismatch' };
  }
  if (!liveItem || typeof liveItem !== 'object' || !liveItem.name) {
    return { ok: false, reason: 'item_ref_slot_empty' };
  }
  if (liveItem.name !== ref.itemId) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  const liveRef = makeItemRef(liveItem, {
    epoch: ref.epoch,
    containerRev: ref.containerRev,
    windowId: ref.windowId ?? windowId,
    slot: ref.slot,
    registryData,
  });
  if (!liveRef) return { ok: false, reason: 'item_ref_mismatch' };
  if (ref.enchantSig !== undefined && liveRef.enchantSig !== ref.enchantSig) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  if (ref.durability !== undefined && liveRef.durability !== ref.durability) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  if (ref.nbtHash !== undefined && ref.nbtHash !== '' && liveRef.nbtHash !== ref.nbtHash) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  return { ok: true, liveRef };
}

export function enchantScore(item: any, preferredEnchants: any = null) {
  const enchants = normalizedEnchantsOf(item);
  if (!enchants.length) return 0;
  let total = 0;
  for (const [name, lvl] of enchants) {
    const custom = preferredEnchants && Number.isFinite(preferredEnchants[name]) ? preferredEnchants[name] : null;
    const base = custom ?? (DEFAULT_ENCHANT_WEIGHTS[name] ?? 5);
    total += base * Math.max(1, lvl);
  }
  return total;
}

export function isHighValueEnchanted(item: any) {
  return normalizedEnchantsOf(item).length > 0;
}

/**
 * Selects the best matching stack from `{ slot, item, itemRef? }` entries,
 * supporting either best-enchanted tool selection or unenchanted-first consumption.
 */
export function selectBestItemByRef(
  entries: any,
  {
    predicate = null,
    preferredEnchants = null,
    preferUnenchanted = false,
    minRemainingDurability = 0,
    registryData = null,
    epoch = 0,
    containerRev = 0,
    windowId = 0,
  }: Record<string, any> = {}
) {
  let best = null;
  let bestScore = -Infinity;
  for (const raw of Array.isArray(entries) ? entries : []) {
    if (!raw) continue;
    const item = raw.item ?? raw;
    if (!item || typeof item.name !== 'string') continue;
    const slot = Number.isSafeInteger(raw.slot) ? raw.slot : (Number.isSafeInteger(item.slot) ? item.slot : 0);
    if (typeof predicate === 'function' && !predicate(item, slot)) continue;
    const dur = extractItemDurability(item, registryData);
    if (minRemainingDurability > 0 && dur?.remaining != null && dur.remaining < minRemainingDurability) {
      continue;
    }
    const eScore = enchantScore(item, preferredEnchants);
    const durBonus = dur?.remaining != null ? Math.min(20, dur.remaining / 50) : 0;
    const score = preferUnenchanted
      ? (isHighValueEnchanted(item) ? -1000 - eScore : 100 - (item.count ?? 0) * 0.01)
      : eScore + durBonus;
    if (score > bestScore) {
      bestScore = score;
      const itemRef = raw.itemRef ?? makeItemRef(item, { epoch, containerRev, windowId, slot, registryData });
      best = { slot, item, itemRef, score };
    }
  }
  return best;
}
