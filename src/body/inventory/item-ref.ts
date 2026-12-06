import { createHash } from 'node:crypto';
import { DEFAULT_ENCHANT_WEIGHTS } from '../../contracts/index.js';
import { itemVariantKey, type RegistryDataInput } from './capacity.js';
import { extractItemDamage, extractItemEnchants } from './player-slots.js';
import { asRecord, type SlotItemLike, type UnknownRecord } from '../protocol/types.js';

export type ItemRefSource = SlotItemLike | UnknownRecord | null | undefined;

export interface ItemDurabilityInfo {
  used: number;
  max?: number;
  remaining?: number | null;
}

export interface ItemRef {
  epoch: number;
  containerRev: number;
  windowId: number;
  slot: number;
  itemId: string;
  durability: number | null;
  enchantSig: string;
  nbtHash: string;
}

export interface MakeItemRefOptions {
  epoch?: number;
  containerRev?: number;
  windowId?: number;
  slot?: number | null;
  registryData?: RegistryDataInput;
}

export interface VerifyItemRefOptions {
  epoch?: number;
  containerRev?: number;
  windowId?: number;
  slot?: number;
  registryData?: RegistryDataInput;
}

export interface ItemRefEntry {
  slot?: number;
  item?: SlotItemLike | UnknownRecord | null;
  itemRef?: ItemRef | null;
  [key: string]: unknown;
}

export interface SelectBestItemOptions {
  predicate?: ((item: SlotItemLike, slot: number) => boolean) | null;
  preferredEnchants?: Record<string, number> | null;
  preferUnenchanted?: boolean;
  minRemainingDurability?: number;
  registryData?: RegistryDataInput;
  epoch?: number;
  containerRev?: number;
  windowId?: number;
}

function normalizeEnchants(enchants: unknown): Array<[string, number]> {
  if (!Array.isArray(enchants)) return [];
  return enchants
    .map((e): [string, number] => {
      const rec = asRecord(e);
      return [String(rec?.name ?? rec?.id ?? '').replace(/^minecraft:/, ''), Number(rec?.lvl ?? rec?.level ?? 0)];
    })
    .filter(([name]) => Boolean(name))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
}

function normalizedEnchantsOf(item: ItemRefSource): Array<[string, number]> {
  const rec = asRecord(item);
  if (!rec) return [];
  const raw = Array.isArray(rec.enchants) && rec.enchants.length > 0
    ? rec.enchants
    : extractItemEnchants(rec.nbt ?? null, null);
  return normalizeEnchants(raw);
}

export function buildEnchantSignature(item: ItemRefSource): string {
  const enchants = normalizedEnchantsOf(item);
  if (!enchants.length) return '';
  return enchants.map(([name, lvl]) => `${name}:${lvl}`).join(',');
}

export function extractItemDurability(item: ItemRefSource, registryData: RegistryDataInput = null): ItemDurabilityInfo | null {
  const rec = asRecord(item);
  if (!rec || typeof rec.name !== 'string') return null;
  const regItemsByName = asRecord(asRecord(registryData)?.itemsByName);
  const regMaxDur = asRecord(regItemsByName?.[rec.name])?.maxDurability;
  const maxDurability = typeof rec.maxDurability === 'number' && Number.isFinite(rec.maxDurability) && rec.maxDurability > 0
    ? Math.floor(rec.maxDurability)
    : (typeof regMaxDur === 'number' && Number.isFinite(regMaxDur)
      ? Math.floor(regMaxDur)
      : null);
  const usedRaw = typeof rec.durabilityUsed === 'number' && Number.isFinite(rec.durabilityUsed)
    ? rec.durabilityUsed
    : (typeof rec.damage === 'number' && Number.isFinite(rec.damage) ? rec.damage : extractItemDamage(rec.nbt ?? null));
  const used = typeof usedRaw === 'number' && Number.isFinite(usedRaw) && usedRaw >= 0 ? Math.floor(usedRaw) : null;
  if (maxDurability == null && used == null) return null;
  const safeUsed = used ?? 0;
  const remaining = maxDurability != null ? Math.max(0, maxDurability - safeUsed) : null;
  return {
    used: safeUsed,
    ...(maxDurability != null ? { max: maxDurability, remaining } : {}),
  };
}

export function computeItemNbtHash(item: ItemRefSource, registryData: RegistryDataInput = null): string {
  const rec = asRecord(item);
  if (!rec || typeof rec.name !== 'string') return '';
  const variant = itemVariantKey(rec);
  const dur = extractItemDurability(rec, registryData);
  const enchSig = buildEnchantSignature(rec);
  const payload = JSON.stringify([variant, dur ? dur.used : null, enchSig]);
  return createHash('sha256').update(payload).digest('hex').slice(0, 12);
}

/**
 * Generates a verifiable, generation-bound handle for an exact item stack in a slot.
 */
export function makeItemRef(
  item: ItemRefSource,
  { epoch = 0, containerRev = 0, windowId = 0, slot = null, registryData = null }: MakeItemRefOptions = {},
): ItemRef | null {
  const rec = asRecord(item);
  if (!rec || typeof rec.name !== 'string' || !rec.name) return null;
  const resolvedSlot = typeof slot === 'number' && Number.isSafeInteger(slot)
    ? slot
    : (typeof rec.slot === 'number' && Number.isSafeInteger(rec.slot) ? rec.slot : 0);
  const durability = extractItemDurability(rec, registryData);
  const enchantSig = buildEnchantSignature(rec);
  const nbtHash = computeItemNbtHash(rec, registryData);
  return {
    epoch: Number.isSafeInteger(epoch) ? epoch : 0,
    containerRev: Number.isSafeInteger(containerRev) ? containerRev : 0,
    windowId: Number.isSafeInteger(windowId) ? windowId : 0,
    slot: resolvedSlot,
    itemId: rec.name,
    durability: durability ? durability.used : null,
    enchantSig,
    nbtHash,
  };
}

export function sameItemRefIdentity(
  a: Partial<ItemRef> | UnknownRecord | null | undefined,
  b: Partial<ItemRef> | UnknownRecord | null | undefined,
): boolean {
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
export function verifyItemRef(
  ref: Partial<ItemRef> | UnknownRecord | null | undefined,
  liveItem: ItemRefSource,
  { epoch, containerRev, windowId = 0, slot = undefined, registryData = null }: VerifyItemRefOptions = {},
): { ok: true; liveRef: ItemRef } | { ok: false; reason: string } {
  const refRec = asRecord(ref);
  if (!refRec) {
    return { ok: false, reason: 'item_ref_invalid' };
  }
  if (epoch !== undefined && refRec.epoch !== epoch) {
    return { ok: false, reason: 'item_ref_epoch_stale' };
  }
  if (refRec.windowId !== undefined && windowId !== undefined && refRec.windowId !== windowId) {
    return { ok: false, reason: 'item_ref_window_stale' };
  }
  if (containerRev !== undefined && refRec.containerRev !== containerRev) {
    return { ok: false, reason: 'item_ref_rev_stale' };
  }
  if (slot !== undefined && refRec.slot !== slot) {
    return { ok: false, reason: 'item_ref_slot_mismatch' };
  }
  const liveRec = asRecord(liveItem);
  if (!liveRec || typeof liveRec.name !== 'string' || !liveRec.name) {
    return { ok: false, reason: 'item_ref_slot_empty' };
  }
  if (liveRec.name !== refRec.itemId) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  const liveRef = makeItemRef(liveRec, {
    epoch: typeof refRec.epoch === 'number' ? refRec.epoch : 0,
    containerRev: typeof refRec.containerRev === 'number' ? refRec.containerRev : 0,
    windowId: typeof refRec.windowId === 'number' ? refRec.windowId : windowId,
    slot: typeof refRec.slot === 'number' ? refRec.slot : null,
    registryData,
  });
  if (!liveRef) return { ok: false, reason: 'item_ref_mismatch' };
  if (refRec.enchantSig !== undefined && liveRef.enchantSig !== refRec.enchantSig) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  if (refRec.durability !== undefined && liveRef.durability !== refRec.durability) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  if (refRec.nbtHash !== undefined && refRec.nbtHash !== '' && liveRef.nbtHash !== refRec.nbtHash) {
    return { ok: false, reason: 'item_ref_mismatch' };
  }
  return { ok: true, liveRef };
}

export function enchantScore(item: ItemRefSource, preferredEnchants: Record<string, number> | null = null): number {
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

export function isHighValueEnchanted(item: ItemRefSource): boolean {
  return normalizedEnchantsOf(item).length > 0;
}

/**
 * Selects the best matching stack from `{ slot, item, itemRef? }` entries,
 * supporting either best-enchanted tool selection or unenchanted-first consumption.
 */
export function selectBestItemByRef(
  entries: Array<ItemRefEntry | SlotItemLike | UnknownRecord | null | undefined> | null | undefined,
  {
    predicate = null,
    preferredEnchants = null,
    preferUnenchanted = false,
    minRemainingDurability = 0,
    registryData = null,
    epoch = 0,
    containerRev = 0,
    windowId = 0,
  }: SelectBestItemOptions = {},
): { slot: number; item: SlotItemLike; itemRef: ItemRef | null; score: number } | null {
  let best: { slot: number; item: SlotItemLike; itemRef: ItemRef | null; score: number } | null = null;
  let bestScore = -Infinity;
  for (const raw of Array.isArray(entries) ? entries : []) {
    const rawRec = asRecord(raw);
    if (!rawRec) continue;
    const item = asRecord(rawRec.item) ?? rawRec;
    if (!item || typeof item.name !== 'string') continue;
    const slotItem = item as SlotItemLike;
    const slot = typeof rawRec.slot === 'number' && Number.isSafeInteger(rawRec.slot)
      ? rawRec.slot
      : (typeof slotItem.slot === 'number' && Number.isSafeInteger(slotItem.slot) ? slotItem.slot : 0);
    if (typeof predicate === 'function' && !predicate(slotItem, slot)) continue;
    const dur = extractItemDurability(slotItem, registryData);
    if (minRemainingDurability > 0 && dur?.remaining != null && dur.remaining < minRemainingDurability) {
      continue;
    }
    const eScore = enchantScore(slotItem, preferredEnchants);
    const durBonus = dur?.remaining != null ? Math.min(20, dur.remaining / 50) : 0;
    const score = preferUnenchanted
      ? (isHighValueEnchanted(slotItem) ? -1000 - eScore : 100 - (slotItem.count ?? 0) * 0.01)
      : eScore + durBonus;
    if (score > bestScore) {
      bestScore = score;
      const existingRef = asRecord(rawRec.itemRef) as ItemRef | null;
      const itemRef = existingRef ?? makeItemRef(slotItem, { epoch, containerRev, windowId, slot, registryData });
      best = { slot, item: slotItem, itemRef, score };
    }
  }
  return best;
}
