import {
  BULK_JUNK_ITEMS,
  ContractError,
  ERROR_CODES as E,
  KNOWN_SAFE_FOODS,
  RISKY_FOODS,
  isProtectedGearItem,
  maxStackSizeFor,
} from '../../contracts/index.js';
import { cell, pickupGap, withinPickupBox } from '../navigation/terrain.js';
import { groundCorridor } from '../navigation/corridor.js';
import type { TerrainViewLike as NavTerrainViewLike } from '../navigation/types.js';
import {
  asRecord,
  type EnchantEntryLike,
  type MinecraftDataLike,
  type SlotItemLike,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
} from '../protocol/types.js';

export type RegistryDataInput = MinecraftDataLike | UnknownRecord | null | undefined;
export type ItemVariantInput = SlotItemLike | UnknownRecord | string | null | undefined;

export interface NormalizedSlotItem extends SlotItemLike {
  slot: number;
  name: string;
  count: number;
  maxStackSize: number;
  nbt: unknown;
  variantKey: string | null;
}

export interface NormalizedSlots {
  storage: Map<number, NormalizedSlotItem>;
  armor: Map<number, NormalizedSlotItem>;
  offhand: NormalizedSlotItem | null;
}

export interface NormalizedItemSpec extends SlotItemLike {
  name: string;
  count: number;
  maxStackSize: number;
  variantKey: string | null;
}

export interface SimulateCraftOptions {
  cost?: unknown;
  item?: ItemVariantInput;
  yield?: number;
  count?: number;
  returns?: unknown;
}

export type HeadingInput = number | { x?: number; z?: number; dx?: number; dz?: number } | null | undefined;

export interface DiscardCorridorOptions {
  avoidHeading?: HeadingInput;
  workHeading?: HeadingInput;
  requireStepAway?: boolean;
}

export interface RoomClearOptions {
  ledger?: unknown;
  terrain?: TerrainViewLike | UnknownRecord | null;
  pos?: Vec3Like | null;
  allowAutoDrop?: boolean;
  keepItems?: string[];
  data?: RegistryDataInput;
  requireCorridor?: boolean;
  requireStepAway?: boolean;
  avoidHeading?: HeadingInput;
  workHeading?: HeadingInput;
}

interface TerrainLikeWithSurface {
  at: (pos: Vec3Like) => { loaded?: boolean; isHazard?: boolean; isAir?: boolean; isWater?: boolean; shapes?: unknown[] } | null | undefined;
  surfaceAt?: (pos: Vec3Like) => number | null | undefined;
  hasBodyClearance?: (pos: Vec3Like, surfaceY: number) => boolean;
}

export const STORAGE_SLOTS_START = 9;
export const STORAGE_SLOTS_END = 44;
export const OFFHAND_SLOT = 45;
export const STORAGE_SLOT_COUNT = STORAGE_SLOTS_END - STORAGE_SLOTS_START + 1; // 36

const CUSTOM_NAME_CONTROL_RE = /[\x00-\x1f\x7f]+/g;
const MAX_CUSTOM_NAME_LENGTH = 64;

/**
 * Strips ASCII control characters (`\x00-\x1f`, `\x7f`), trims whitespace, and caps length at 64 chars.
 */
export function sanitizeCustomName(raw: unknown): string | null {
  if (raw == null) return null;
  const cleaned = String(raw).replace(CUSTOM_NAME_CONTROL_RE, '').trim().slice(0, MAX_CUSTOM_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => canonicalizeValue(v));
  if (ArrayBuffer.isView(value)) {
    if (
      value instanceof Int8Array ||
      value instanceof Uint8Array ||
      value instanceof Uint8ClampedArray ||
      value instanceof Int16Array ||
      value instanceof Uint16Array ||
      value instanceof Int32Array ||
      value instanceof Uint32Array ||
      value instanceof Float32Array ||
      value instanceof Float64Array
    ) {
      return Array.from(value);
    }
    if (value instanceof BigInt64Array || value instanceof BigUint64Array) {
      return Array.from(value, (v) => `${v}n`);
    }
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }

  const obj = value as UnknownRecord;
  // Normalize prismarine-nbt compound wrapper when empty or structured.
  if (obj.type === 'compound' && obj.value && typeof obj.value === 'object') {
    const inner = canonicalizeValue(obj.value);
    if (!inner || (typeof inner === 'object' && Object.keys(inner as UnknownRecord).length === 0)) return undefined;
    return inner;
  }

  const keys = Object.keys(obj).sort();
  const out: UnknownRecord = {};
  for (const k of keys) {
    const normalized = canonicalizeValue(obj[k]);
    if (normalized !== undefined) out[k] = normalized;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeEnchants(enchants: unknown): Array<{ name: string; lvl: number }> | undefined {
  if (!Array.isArray(enchants) || enchants.length === 0) return undefined;
  return enchants
    .map((e) => {
      const rec = asRecord(e);
      return {
        name: String(rec?.name ?? rec?.id ?? ''),
        lvl: Number(rec?.lvl ?? rec?.level ?? 1),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.lvl - b.lvl);
}

/**
 * Computes a deterministic variant key distinguishing NBT, enchantments,
 * durability/damage, potions, custom names, and non-zero metadata.
 */
export function itemVariantKey(item: ItemVariantInput): string | null {
  if (item == null) return null;
  if (typeof item === 'string') return item || null;
  const rec = asRecord(item);
  if (!rec) return null;
  const name = typeof rec.name === 'string' ? rec.name : null;
  if (!name) return null;

  const variant: UnknownRecord = {};
  const nbt = canonicalizeValue(rec.nbt ?? rec.nbtData);
  if (nbt !== undefined) {
    variant.nbt = nbt;
  } else {
    const enchants = normalizeEnchants(rec.enchants);
    if (enchants !== undefined) variant.enchants = enchants;

    if (typeof rec.durabilityUsed === 'number' && Number.isFinite(rec.durabilityUsed) && rec.durabilityUsed > 0) {
      variant.durabilityUsed = rec.durabilityUsed;
    } else if (typeof rec.damage === 'number' && Number.isFinite(rec.damage) && rec.damage > 0) {
      variant.damage = rec.damage;
    } else if (typeof rec.durability === 'number' && Number.isFinite(rec.durability)) {
      variant.durability = rec.durability;
    }

    const cleanCustomName = sanitizeCustomName(rec.customName);
    if (cleanCustomName != null) variant.customName = cleanCustomName;
  }

  if (rec.potion != null && rec.potion !== '') variant.potion = String(rec.potion);
  if (rec.variant != null && rec.variant !== '') variant.variant = canonicalizeValue(rec.variant);
  if (typeof rec.metadata === 'number' && Number.isInteger(rec.metadata) && rec.metadata !== 0) variant.metadata = rec.metadata;

  if (Object.keys(variant).length === 0) return name;
  return `${name}#${JSON.stringify(canonicalizeValue(variant))}`;
}

export function resolveMaxStackSize(itemOrSpec: ItemVariantInput, registryData: RegistryDataInput = null): number {
  const specRec = asRecord(itemOrSpec);
  if (specRec) {
    const explicit = specRec.maxStackSize ?? specRec.stackSize;
    if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0) return explicit;
  }
  const name = typeof itemOrSpec === 'string' ? itemOrSpec : (typeof specRec?.name === 'string' ? specRec.name : null);
  if (!name) return 64;

  const reg = asRecord(registryData);
  const itemsByName = asRecord(reg?.itemsByName);
  const byNameEntry = asRecord(itemsByName?.[name]);
  const getMaxStackSize = typeof reg?.getMaxStackSize === 'function'
    ? (reg.getMaxStackSize as (itemName: string) => unknown)
    : null;
  const fromRegistry = byNameEntry?.stackSize ?? (getMaxStackSize ? getMaxStackSize(name) : null);
  if (typeof fromRegistry === 'number' && Number.isInteger(fromRegistry) && fromRegistry > 0) return fromRegistry;

  if (reg?.items && !Array.isArray(reg.items) && typeof reg.items === 'object') {
    const itemsMap = reg.items as UnknownRecord;
    const direct = asRecord(itemsMap[name])?.stackSize;
    if (typeof direct === 'number' && Number.isInteger(direct) && direct > 0) return direct;
  }

  return maxStackSizeFor(name);
}

function normalizeSlotItem(raw: unknown, slot: number, registryData: RegistryDataInput): NormalizedSlotItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const name = typeof rec.name === 'string' ? rec.name : null;
  const count = Number(rec.count ?? 0);
  if (!name || !Number.isFinite(count) || count <= 0) return null;

  const cleanCustomName = sanitizeCustomName(rec.customName);
  const enchants = Array.isArray(rec.enchants) && rec.enchants.length
    ? rec.enchants.map((e) => ({ ...(asRecord(e) ?? {}) }) as EnchantEntryLike)
    : undefined;
  const item: NormalizedSlotItem = {
    slot,
    name,
    count: Math.floor(count),
    maxStackSize: resolveMaxStackSize(rec, registryData),
    nbt: rec.nbt ?? rec.nbtData ?? null,
    variantKey: null,
    ...(enchants ? { enchants } : {}),
    ...(typeof rec.durabilityUsed === 'number' && Number.isFinite(rec.durabilityUsed) ? { durabilityUsed: rec.durabilityUsed } : {}),
    ...(typeof rec.damage === 'number' && Number.isFinite(rec.damage) ? { damage: rec.damage } : {}),
    ...(typeof rec.durability === 'number' && Number.isFinite(rec.durability) ? { durability: rec.durability } : {}),
    ...(rec.potion != null ? { potion: rec.potion } : {}),
    ...(cleanCustomName != null ? { customName: cleanCustomName } : {}),
    ...(rec.variant != null ? { variant: rec.variant as string } : {}),
    ...(typeof rec.metadata === 'number' && Number.isInteger(rec.metadata) && rec.metadata !== 0 ? { metadata: rec.metadata } : {}),
  };
  item.variantKey = itemVariantKey(item);
  return item;
}

/**
 * Normalizes PlayerSlots, Map, Array, or plain slot dictionaries into
 * isolated { storage: Map<9..44, item>, armor: Map<5..8, item>, offhand: item|null }.
 */
export function normalizeSlots(slots: unknown, registryData: RegistryDataInput = null): NormalizedSlots {
  const storage = new Map<number, NormalizedSlotItem>();
  const armor = new Map<number, NormalizedSlotItem>();
  let offhand: NormalizedSlotItem | null = null;

  const put = (slotNum: number, raw: unknown) => {
    if (!Number.isInteger(slotNum) || slotNum < 5 || slotNum > 45) return;
    const item = normalizeSlotItem(raw, slotNum, registryData);
    if (!item) return;
    if (slotNum >= STORAGE_SLOTS_START && slotNum <= STORAGE_SLOTS_END) {
      storage.set(slotNum, item);
    } else if (slotNum >= 5 && slotNum <= 8) {
      armor.set(slotNum, item);
    } else if (slotNum === OFFHAND_SLOT) {
      offhand = item;
    }
  };

  if (!slots) return { storage, armor, offhand };

  if (slots instanceof Map) {
    for (const [k, v] of slots.entries()) put(Number(k), v);
    return { storage, armor, offhand };
  }

  if (Array.isArray(slots)) {
    for (let i = 0; i < slots.length; i++) {
      const entry = slots[i];
      if (!entry) continue;
      const entryRec = asRecord(entry);
      const slotNum = typeof entryRec?.slot === 'number' && Number.isInteger(entryRec.slot) ? entryRec.slot : i;
      put(slotNum, entry);
    }
    return { storage, armor, offhand };
  }

  const obj = asRecord(slots);
  if (!obj) return { storage, armor, offhand };

  if (obj.slots instanceof Map || obj.armorSlots instanceof Map) {
    if (obj.armorSlots instanceof Map) {
      for (const [k, v] of obj.armorSlots.entries()) put(Number(k), v);
    }
    if (obj.slots instanceof Map) {
      for (const [k, v] of obj.slots.entries()) put(Number(k), v);
    }
    return { storage, armor, offhand };
  }

  if (obj.storage instanceof Map) {
    for (const [k, v] of obj.storage.entries()) put(Number(k), v);
    if (obj.armor instanceof Map) {
      for (const [k, v] of obj.armor.entries()) put(Number(k), v);
    }
    if (obj.offhand) put(OFFHAND_SLOT, obj.offhand);
    return { storage, armor, offhand };
  }

  if (obj.slots && typeof obj.slots === 'object') {
    for (const [k, v] of Object.entries(obj.slots as UnknownRecord)) put(Number(k), v);
    if (obj.armorSlots && typeof obj.armorSlots === 'object') {
      for (const [k, v] of Object.entries(obj.armorSlots as UnknownRecord)) put(Number(k), v);
    }
    return { storage, armor, offhand };
  }

  for (const [k, v] of Object.entries(obj)) {
    const slotNum = Number(k);
    if (Number.isInteger(slotNum)) put(slotNum, v);
  }
  return { storage, armor, offhand };
}

export function cloneNormalizedSlots(norm: NormalizedSlots): NormalizedSlots {
  const storage = new Map<number, NormalizedSlotItem>();
  for (const [slot, item] of norm.storage.entries()) storage.set(slot, { ...item });
  const armor = new Map<number, NormalizedSlotItem>();
  for (const [slot, item] of norm.armor.entries()) armor.set(slot, { ...item });
  const offhand = norm.offhand ? { ...norm.offhand } : null;
  return { storage, armor, offhand };
}

function normalizeItemSpecs(specs: unknown, registryData: RegistryDataInput): NormalizedItemSpec[] {
  if (specs == null) return [];
  if (Array.isArray(specs)) {
    return specs.flatMap((entry) => normalizeItemSpecs(entry, registryData));
  }
  if (typeof specs === 'string') {
    return [{
      name: specs,
      count: 1,
      maxStackSize: resolveMaxStackSize(specs, registryData),
      variantKey: specs,
    }];
  }
  const rec = asRecord(specs);
  if (rec && !rec.name) {
    const out: NormalizedItemSpec[] = [];
    for (const [name, rawCount] of Object.entries(rec)) {
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
        throw new ContractError(ERROR_CODE_BAD(), `Invalid item count for "${name}": ${String(rawCount)}`);
      }
      if (count > 0) {
        out.push({
          name,
          count,
          maxStackSize: resolveMaxStackSize(name, registryData),
          variantKey: name,
        });
      }
    }
    return out;
  }
  if (rec && typeof rec.name === 'string') {
    const count = rec.count === undefined ? 1 : Number(rec.count);
    if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
      throw new ContractError(ERROR_CODE_BAD(), `Invalid item count for "${rec.name}": ${String(rec.count)}`);
    }
    if (count === 0) return [];
    const maxStackSize = resolveMaxStackSize(rec, registryData);
    return [{
      ...rec,
      name: rec.name,
      count,
      maxStackSize,
      variantKey: itemVariantKey(rec),
    }];
  }
  throw new ContractError(ERROR_CODE_BAD(), 'Invalid item specification.');
}

function ERROR_CODE_BAD(): string {
  return E.BAD_ARGUMENT;
}

interface OverflowEntry {
  name: string;
  count: number;
  variantKey: string | null;
  maxStackSize: number;
}

interface MissingOrDeductedEntry {
  name: string;
  count: number;
  variantKey: string | null;
}

function insertIntoStorage(
  storage: Map<number, NormalizedSlotItem>,
  specs: NormalizedItemSpec[],
  registryData: RegistryDataInput,
): { ok: boolean; newSlotsOpened: number; overflow: OverflowEntry[] } {
  const overflow: OverflowEntry[] = [];
  let newSlotsOpened = 0;

  for (const spec of specs) {
    const maxStack = resolveMaxStackSize(spec, registryData);
    const vKey = spec.variantKey ?? itemVariantKey(spec);
    let remaining = spec.count;

    // Fill existing matching partial stacks in ascending slot order (9..44).
    for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END && remaining > 0; slot++) {
      const existing = storage.get(slot);
      if (!existing || existing.variantKey !== vKey || existing.count >= maxStack) continue;
      const room = maxStack - existing.count;
      const take = Math.min(room, remaining);
      existing.count += take;
      remaining -= take;
    }

    // Spill remaining units into empty storage slots (9..44).
    for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END && remaining > 0; slot++) {
      if (storage.has(slot)) continue;
      const take = Math.min(maxStack, remaining);
      storage.set(slot, {
        ...spec,
        slot,
        count: take,
        maxStackSize: maxStack,
        nbt: spec.nbt ?? null,
        variantKey: vKey,
      });
      newSlotsOpened++;
      remaining -= take;
    }

    if (remaining > 0) {
      overflow.push({
        name: spec.name,
        count: remaining,
        variantKey: vKey,
        maxStackSize: maxStack,
      });
    }
  }

  return { ok: overflow.length === 0, newSlotsOpened, overflow };
}

function deductFromStorage(
  storage: Map<number, NormalizedSlotItem>,
  specs: NormalizedItemSpec[],
): { ok: boolean; deducted: MissingOrDeductedEntry[]; missing: MissingOrDeductedEntry[] } {
  const missing: MissingOrDeductedEntry[] = [];
  const deducted: MissingOrDeductedEntry[] = [];

  for (const spec of specs) {
    const hasExplicitVariant = Boolean(spec.variantKey && spec.variantKey !== spec.name);
    let remaining = spec.count;

    for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END && remaining > 0; slot++) {
      const existing = storage.get(slot);
      if (!existing) continue;
      const matches = hasExplicitVariant
        ? existing.variantKey === spec.variantKey
        : existing.name === spec.name;
      if (!matches) continue;

      const take = Math.min(existing.count, remaining);
      existing.count -= take;
      remaining -= take;
      if (existing.count === 0) storage.delete(slot);
    }

    const taken = spec.count - remaining;
    if (taken > 0) deducted.push({ name: spec.name, count: taken, variantKey: spec.variantKey });
    if (remaining > 0) missing.push({ name: spec.name, count: remaining, variantKey: spec.variantKey });
  }

  return { ok: missing.length === 0, deducted, missing };
}

/**
 * Batch-by-batch simulation of crafting: deducts cost, inserts yield and container returns,
 * allowing 0-empty-slot crafts when ingredient consumption frees a slot and stopping at the
 * exact batch before output/returns overflow.
 */
export function simulateCraft(
  slots: unknown,
  { cost = {}, item, yield: yieldCount = 1, count = 1, returns = null }: SimulateCraftOptions = {},
  registryData: RegistryDataInput = null,
) {
  if (!item) {
    throw new ContractError(E.BAD_ARGUMENT, 'simulateCraft requires output item.');
  }
  if (!Number.isInteger(count) || count < 0) {
    throw new ContractError(E.BAD_ARGUMENT, 'simulateCraft count must be a non-negative integer.');
  }
  if (!Number.isInteger(yieldCount) || yieldCount <= 0) {
    throw new ContractError(E.BAD_ARGUMENT, 'simulateCraft yield must be a positive integer.');
  }

  const initial = normalizeSlots(slots, registryData);
  const emptyBefore = STORAGE_SLOT_COUNT - initial.storage.size;
  const costSpecs = normalizeItemSpecs(cost, registryData);
  const outBase = typeof item === 'string' ? { name: item } : { ...item };
  const outputSpec = normalizeItemSpecs({ ...outBase, count: yieldCount }, registryData);
  const returnSpecs = normalizeItemSpecs(returns, registryData);

  let current = cloneNormalizedSlots(initial);
  let craftableCount = 0;
  let failReason: string | null = null;
  let failMissing: MissingOrDeductedEntry[] = [];
  let failOverflow: OverflowEntry[] = [];

  for (let batch = 0; batch < count; batch++) {
    const candidate = cloneNormalizedSlots(current);
    const ded = deductFromStorage(candidate.storage, costSpecs);
    if (!ded.ok) {
      failReason = 'insufficient_materials';
      failMissing = ded.missing;
      break;
    }

    const insOut = insertIntoStorage(candidate.storage, outputSpec, registryData);
    if (!insOut.ok) {
      failReason = 'inventory_full';
      failOverflow = insOut.overflow;
      break;
    }

    if (returnSpecs.length > 0) {
      const insRet = insertIntoStorage(candidate.storage, returnSpecs, registryData);
      if (!insRet.ok) {
        failReason = 'inventory_full';
        failOverflow = insRet.overflow;
        break;
      }
    }

    current = candidate;
    craftableCount++;
  }

  const emptyAfter = STORAGE_SLOT_COUNT - current.storage.size;
  const ok = craftableCount === count;
  const partial = !ok && craftableCount > 0;

  return {
    ok,
    partial,
    requestedCount: count,
    craftableCount,
    producedCount: craftableCount * yieldCount,
    ...(ok ? {} : {
      reason: failReason,
      stoppedAtBatch: craftableCount + 1,
      ...(failMissing.length ? { missing: failMissing } : {}),
      ...(failOverflow.length ? { overflow: failOverflow } : {}),
    }),
    emptyBefore,
    emptyAfter,
    afterSlots: current,
  };
}

const CARDINAL_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const DISCARD_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

const PROTECTED_TORCHES = new Set(['torch', 'soul_torch', 'redstone_torch']);

function isClearThrowVoxel(terrain: TerrainLikeWithSurface, p: Vec3Like): boolean {
  const b = terrain.at(p);
  if (!b || !b.loaded || b.isHazard) return false;
  return Boolean(b.isAir || !b.shapes?.length);
}

interface WalkableCellHit {
  x: number;
  y: number;
  z: number;
  cellY: number;
}

function findWalkableCell(terrain: TerrainLikeWithSurface, x: number, baseY: number, z: number): WalkableCellHit | null {
  if (typeof terrain.surfaceAt !== 'function') return null;
  for (const dy of [0, 1, -1]) {
    const p = { x, y: baseY + dy, z };
    const surfaceY = terrain.surfaceAt(p);
    if (surfaceY == null) continue;
    if (typeof terrain.hasBodyClearance === 'function' && !terrain.hasBodyClearance(p, surfaceY)) continue;
    return { x: x + 0.5, y: surfaceY, z: z + 0.5, cellY: Math.floor(surfaceY) };
  }
  return null;
}

function normalizeHeading(avoidHeading: HeadingInput, workHeading: HeadingInput): { x: number; z: number } | null {
  const raw = avoidHeading ?? workHeading;
  if (raw == null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return { x: -Math.sin(raw), z: -Math.cos(raw) };
  }
  if (typeof raw !== 'object') return null;
  const x = Number(raw.x ?? raw.dx);
  const z = Number(raw.z ?? raw.dz);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  const len = Math.hypot(x, z);
  if (len <= 1e-6) return null;
  return { x: x / len, z: z / len };
}

/**
 * Checks whether a candidate standing position is outside MC 1.20.1's ±1.3m
 * item pickup box around `itemPos` (with safety margin beyond item half-width).
 */
export function isOutsidePickupZone(feet: Vec3Like | null | undefined, itemPos: Vec3Like | null | undefined): boolean {
  if (!feet || !itemPos) return false;
  if (withinPickupBox(feet, itemPos)) return false;
  if (itemPos.y < feet.y - 0.75 || itemPos.y > feet.y + 2.3) return true;
  return pickupGap(feet, itemPos) >= 0.05 || Math.max(Math.abs(feet.x - itemPos.x), Math.abs(feet.z - itemPos.z)) > 1.3;
}

/**
 * Checks whether storage slots (9..44) have room to fit `item` (empty slot or compatible partial stack).
 */
export function canInventoryFitItem(ledger: unknown, item: ItemVariantInput, registryData: RegistryDataInput = null): boolean {
  const rec = asRecord(item);
  const rawCount = rec?.count;
  const needed = typeof rawCount === 'number' && Number.isFinite(rawCount) ? Math.max(1, Math.floor(rawCount)) : 1;
  return freeStorageFor(ledger, item, registryData) >= needed;
}

export function freeStorageFor(ledger: unknown, item: ItemVariantInput, registryData: RegistryDataInput = null): number {
  const reqItem = typeof item === 'string' ? { name: item, count: 1 } : asRecord(item);
  if (!reqItem || typeof reqItem.name !== 'string' || !reqItem.name) return 0;
  const maxStack = resolveMaxStackSize(reqItem, registryData);
  const wantKey = itemVariantKey(reqItem);

  const ledgerRec = asRecord(ledger);
  const ledgerItemFn = typeof ledgerRec?.item === 'function'
    ? (ledgerRec.item as (slot: number) => SlotItemLike | null | undefined).bind(ledger)
    : null;
  const readSlot: (slot: number) => SlotItemLike | null = ledgerItemFn
    ? (slot: number) => ledgerItemFn(slot) ?? null
    : (() => {
        const norm = normalizeSlots(ledger, registryData);
        return (slot: number) => norm.storage.get(slot) ?? null;
      })();

  let freeCapacity = 0;
  for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END; slot++) {
    const stack = readSlot(slot);
    if (!stack || (stack.count ?? 0) <= 0) {
      if (stack?.state === 'present_unknown') continue;
      freeCapacity += maxStack;
    } else if (
      stack.state !== 'present_unknown' &&
      stack.name === reqItem.name &&
      itemVariantKey(stack) === wantKey &&
      (stack.count ?? 0) < maxStack
    ) {
      freeCapacity += maxStack - (stack.count ?? 0);
    }
  }
  return freeCapacity;
}

function isDiagonalClearAtY(terrain: TerrainLikeWithSurface, cx: number, y: number, cz: number, dx: number, dz: number): boolean {
  if (!isClearThrowVoxel(terrain, { x: cx + dx, y, z: cz + dz })) return false;
  if (dx !== 0 && dz !== 0) {
    if (!isClearThrowVoxel(terrain, { x: cx + dx, y, z: cz })) return false;
    if (!isClearThrowVoxel(terrain, { x: cx, y, z: cz + dz })) return false;
  }
  return true;
}

interface StepAwayQueueNode {
  x: number;
  y: number;
  z: number;
  depth: number;
  pose?: WalkableCellHit;
}

function isNavTerrainView(t: TerrainLikeWithSurface): t is TerrainLikeWithSurface & NavTerrainViewLike {
  return typeof (t as { describe?: unknown }).describe === 'function';
}

function findStepAwayPos(
  terrain: TerrainLikeWithSurface,
  feet: { x: number; y: number; z: number },
  dx: number,
  dz: number,
  isSafeStep: (pos: Vec3Like) => boolean,
  start: Vec3Like | null = null,
): { pos: { x: number; y: number; z: number } | null; oppositeDist: number } {
  const dirLen = Math.hypot(dx, dz) || 1;
  const ux = dx / dirLen;
  const uz = dz / dirLen;

  const startKey = `${feet.x},${feet.y},${feet.z}`;
  const visited = new Map<string, number>([[startKey, 0]]);
  const queue: StepAwayQueueNode[] = [{ x: feet.x, y: feet.y, z: feet.z, depth: 0 }];
  let head = 0;
  const candidates: Array<{ pos: { x: number; y: number; z: number }; depth: number; proj: number; distFromOrigin: number }> = [];

  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.depth >= 3) continue;
    for (const [nx, nz] of CARDINAL_DIRS) {
      const hit = findWalkableCell(terrain, cur.x + nx, cur.y, cur.z + nz);
      if (!hit || (start && isNavTerrainView(terrain) && !groundCorridor(terrain, cur.pose ?? start, hit))) continue;
      const cellX = Math.floor(hit.x);
      const cellZ = Math.floor(hit.z);
      const k = `${cellX},${hit.cellY},${cellZ}`;
      const nextDepth = cur.depth + 1;
      if (visited.has(k) && visited.get(k)! <= nextDepth) continue;

      const relX = hit.x - (feet.x + 0.5);
      const relZ = hit.z - (feet.z + 0.5);
      const proj = relX * ux + relZ * uz;
      const perp = Math.abs(relX * (-uz) + relZ * ux);
      // Avoid walking directly down the throw axis into freshly thrown items.
      if (cur.depth === 0 && proj > 0.7 && perp < 1.1) continue;

      visited.set(k, nextDepth);
      queue.push({ x: cellX, y: hit.cellY, z: cellZ, depth: nextDepth, pose: hit });

      const pos = { x: hit.x, y: hit.y, z: hit.z };
      const outsideCone = proj <= 0.25 || perp >= 1.4;
      if (outsideCone && isSafeStep(pos)) {
        candidates.push({ pos, depth: nextDepth, proj, distFromOrigin: Math.hypot(relX, relZ) });
      }
    }
  }

  // Fallback for non-contiguous walkable islands reachable at distance 2..3 (e.g. gap step)
  if (!start && candidates.length === 0) {
    const oppX = -Math.sign(dx);
    const oppZ = -Math.sign(dz);
    for (const d of [3, 2]) {
      const hit = findWalkableCell(terrain, feet.x + oppX * d, feet.y, feet.z + oppZ * d);
      if (hit) {
        const pos = { x: hit.x, y: hit.y, z: hit.z };
        if (isSafeStep(pos)) return { pos, oppositeDist: d };
      }
    }
  }

  if (candidates.length === 0) return { pos: null, oppositeDist: 0 };

  candidates.sort((a, b) => {
    const aRear = a.proj <= -0.5 ? 1 : 0;
    const bRear = b.proj <= -0.5 ? 1 : 0;
    if (bRear !== aRear) return bRear - aRear;
    if (Math.abs(a.proj - b.proj) > 0.25) return a.proj - b.proj;
    return b.depth - a.depth || b.distFromOrigin - a.distFromOrigin;
  });

  const chosen = candidates[0];
  return {
    pos: chosen.pos,
    oppositeDist: chosen.proj <= -0.5 ? chosen.depth : 0,
  };
}

/**
 * Selects a clear 8-way throw direction and safe step-away cell (depth-3 BFS)
 * so dropped items do not bounce back from adjacent walls or get re-collected.
 */
function isTerrainWithSurface(value: unknown): value is TerrainLikeWithSurface {
  return typeof value === 'object' && value !== null && typeof (value as UnknownRecord).at === 'function';
}

export function planDiscardCorridor(
  terrain: TerrainViewLike | UnknownRecord | null | undefined,
  pos: Vec3Like | null | undefined,
  { avoidHeading, workHeading, requireStepAway = false }: DiscardCorridorOptions = {},
) {
  if (!isTerrainWithSurface(terrain) || !pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) {
    return null;
  }
  const terrainLike = terrain;
  const feet = cell(pos);
  const actualEyeY = pos.y + 1.62;
  const eyeVoxelY = Math.floor(actualEyeY);
  const heading = normalizeHeading(avoidHeading, workHeading);
  const candidates: Array<{
    dx: number;
    dz: number;
    isDiag: boolean;
    clearDist: number;
    selfClearingThrow: boolean;
    hasStep2: boolean;
    feet1Clear: boolean;
    feetClearScore: number;
    notWater: boolean;
    stepAwayPos: { x: number; y: number; z: number } | null;
    oppositeDist: number;
    dot: number;
    headingTier: number;
  }> = [];

  for (const [dx, dz] of DISCARD_DIRS) {
    if (!isDiagonalClearAtY(terrainLike, feet.x, eyeVoxelY, feet.z, dx, dz)) continue;
    const isDiag = dx !== 0 && dz !== 0;
    const dirLen = Math.hypot(dx, dz);
    const ux = dx / dirLen;
    const uz = dz / dirLen;

    let clearDist = 1;
    for (let step = 2; step <= 4; step++) {
      const prevX = feet.x + dx * (step - 1);
      const prevZ = feet.z + dz * (step - 1);
      if (!isDiagonalClearAtY(terrainLike, prevX, eyeVoxelY, prevZ, dx, dz)) break;
      clearDist = step;
    }

    const v1 = terrainLike.at({ x: feet.x + dx, y: eyeVoxelY, z: feet.z + dz });
    const v2Pos = { x: feet.x + dx * 2, y: eyeVoxelY, z: feet.z + dz * 2 };
    const v2 = terrainLike.at(v2Pos);
    const hasStep2 = clearDist >= 2;
    const feet1Clear = isDiagonalClearAtY(terrainLike, feet.x, feet.y, feet.z, dx, dz);
    const feet2Clear = hasStep2 && isDiagonalClearAtY(terrainLike, feet.x + dx, feet.y, feet.z + dz, dx, dz);
    const notWater = !v1?.isWater && (!hasStep2 || !v2?.isWater);

    // Check drop-off at step 2 (empty floor below at d=2 so thrown item drops below pickup Y)
    const dropOff = hasStep2 &&
      isClearThrowVoxel(terrainLike, { x: feet.x + dx * 2, y: feet.y, z: feet.z + dz * 2 }) &&
      isClearThrowVoxel(terrainLike, { x: feet.x + dx * 2, y: feet.y - 1, z: feet.z + dz * 2 });

    const selfClearingThrow = clearDist >= 3 || (clearDist >= 2 && dropOff);
    const throwDist = hasStep2 ? 2 : 1;
    const origin = requireStepAway ? pos : { x: feet.x + .5, y: feet.y, z: feet.z + .5 };
    const nearDist = clearDist === 1 ? .55 : .85;
    const nearDrop = { x: origin.x + ux * nearDist, y: origin.y, z: origin.z + uz * nearDist };
    const farDrop = { x: origin.x + dx * throwDist, y: origin.y, z: origin.z + dz * throwDist };
    const dot = heading ? ux * heading.x + uz * heading.z : 0;
    if (requireStepAway && dot > 1e-6) continue;
    const clears = (p: Vec3Like, d: Vec3Like) => isOutsidePickupZone(p, d) && (!requireStepAway || pickupGap(p, d) >= .35);
    const stepAway = findStepAwayPos(terrainLike, feet, dx, dz, (cand: Vec3Like) => clears(cand, nearDrop) && clears(cand, farDrop),
      requireStepAway ? pos : null);
    if (requireStepAway && !stepAway.pos && !selfClearingThrow) continue;
    const headingTier = heading ? (dot < -1e-6 ? 2 : Math.abs(dot) <= 1e-6 ? 1 : 0) : 0;

    candidates.push({
      dx,
      dz,
      isDiag,
      clearDist,
      selfClearingThrow,
      hasStep2,
      feet1Clear,
      feetClearScore: (feet1Clear ? 1 : 0) + (feet2Clear ? 1 : 0),
      notWater,
      stepAwayPos: stepAway.pos,
      oppositeDist: stepAway.oppositeDist,
      dot,
      headingTier,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (!requireStepAway && heading) {
      return (
        b.headingTier - a.headingTier ||
        Number(b.hasStep2) - Number(a.hasStep2) ||
        a.dot - b.dot ||
        Number(a.isDiag) - Number(b.isDiag) ||
        Number(b.notWater) - Number(a.notWater) ||
        Number(b.selfClearingThrow) - Number(a.selfClearingThrow) ||
        b.feetClearScore - a.feetClearScore
      );
    }
    return (
      Number(b.stepAwayPos != null || b.selfClearingThrow) - Number(a.stepAwayPos != null || a.selfClearingThrow) ||
      Number(b.stepAwayPos != null) - Number(a.stepAwayPos != null) ||
      b.headingTier - a.headingTier ||
      Number(b.hasStep2) - Number(a.hasStep2) ||
      Number(b.selfClearingThrow) - Number(a.selfClearingThrow) ||
      Number(b.notWater) - Number(a.notWater) ||
      b.feetClearScore - a.feetClearScore ||
      a.dot - b.dot ||
      Number(a.isDiag) - Number(b.isDiag) ||
      b.oppositeDist - a.oppositeDist
    );
  });

  const best = candidates[0];
  const throwDist = best.hasStep2 ? 2 : 1;
  // Level aim avoids dropping items at feet; 1-block corridors pitch up only when ceiling won't deflect back.
  const hasHighCeiling =
    isClearThrowVoxel(terrainLike, { x: feet.x, y: eyeVoxelY + 1, z: feet.z }) &&
    isClearThrowVoxel(terrainLike, { x: feet.x + best.dx, y: eyeVoxelY + 1, z: feet.z + best.dz });
  const aimY = !best.hasStep2 && hasHighCeiling ? actualEyeY + 0.35 : actualEyeY;
  return {
    throwDir: { dx: best.dx, dz: best.dz },
    throwAim: {
      x: (requireStepAway ? pos.x : feet.x + .5) + best.dx * throwDist,
      y: aimY,
      z: (requireStepAway ? pos.z : feet.z + .5) + best.dz * throwDist,
    },
    stepAwayPos: best.stepAwayPos,
    selfClearingThrow: best.selfClearingThrow,
    clearDist: best.clearDist,
  };
}

function isProtectedToolOrGear(stack: SlotItemLike & { name: string }): boolean {
  const name = stack.name;
  if (isProtectedGearItem(name)) return true;
  if (Array.isArray(stack.enchants) && stack.enchants.length > 0) return true;
  if (sanitizeCustomName(stack.customName) != null) return true;
  const vKey = (typeof stack.variantKey === 'string' ? stack.variantKey : null) ?? itemVariantKey(stack);
  return Boolean(vKey && vKey !== name);
}

function isEssentialNonTool(name: string, data: RegistryDataInput): boolean {
  if (name === 'bucket' || name.endsWith('_bucket')) return true;
  if (PROTECTED_TORCHES.has(name)) return true;
  const foodsByName = asRecord(asRecord(data)?.foodsByName);
  const isFood = foodsByName ? Boolean(foodsByName[name]) : KNOWN_SAFE_FOODS.has(name);
  return Boolean(isFood && !RISKY_FOODS.has(name));
}

/**
 * Selects the safest discardable non-essential inventory stack (respecting allowAutoDrop,
 * keepItems, protected tools/gear, and essential supplies) and pairs it with a clear
 * discard corridor and step-away position.
 */
export function planRoomClear({
  ledger,
  terrain,
  pos,
  allowAutoDrop = true,
  keepItems = [],
  data = null,
  requireCorridor = true,
  requireStepAway = false,
  avoidHeading = null,
  workHeading = null,
}: RoomClearOptions = {}) {
  if (allowAutoDrop === false) {
    return { ok: false, reason: 'auto_drop_disabled' };
  }

  const keep = new Set(Array.isArray(keepItems) ? keepItems : []);
  const ledgerRec = asRecord(ledger);
  const ledgerItemFn = typeof ledgerRec?.item === 'function'
    ? (ledgerRec.item as (slot: number) => SlotItemLike | null | undefined).bind(ledger)
    : null;
  const readSlot: (slot: number) => SlotItemLike | null = ledgerItemFn
    ? (slot: number) => ledgerItemFn(slot) ?? null
    : (() => {
        const norm = normalizeSlots(ledger, data);
        return (slot: number) => norm.storage.get(slot) ?? null;
      })();

  const candidates: Array<{ slot: number; stack: SlotItemLike & { name: string; count: number }; tier: number }> = [];
  for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END; slot++) {
    const stack = readSlot(slot);
    if (!stack || stack.state === 'present_unknown' || !stack.name || !(typeof stack.count === 'number' && stack.count > 0)) continue;
    const namedStack = stack as SlotItemLike & { name: string; count: number };
    if (keep.has(namedStack.name)) continue;
    if (isProtectedToolOrGear(namedStack)) continue;

    if (BULK_JUNK_ITEMS.has(namedStack.name)) {
      candidates.push({ slot, stack: namedStack, tier: 0 });
      continue;
    }
    if (isEssentialNonTool(namedStack.name, data)) continue;
    candidates.push({ slot, stack: namedStack, tier: 1 });
  }

  if (candidates.length === 0) {
    return { ok: false, reason: 'no_discardable_item' };
  }

  candidates.sort((a, b) =>
    a.tier - b.tier ||
    b.stack.count - a.stack.count ||
    a.slot - b.slot
  );

  const chosen = candidates[0];
  const corridor = planDiscardCorridor(terrain,pos,{avoidHeading,workHeading,requireStepAway});
  if (requireStepAway && !corridor) return { ok:false,reason:'no_step_away_exit' };
  if (requireCorridor && !corridor) return { ok:false,reason:'no_discard_corridor' };
  return {
    ok: true,
    slot: chosen.slot,
    item: chosen.stack.name,
    count: chosen.stack.count,
    throwDir: corridor?.throwDir ?? null,
    throwAim: corridor?.throwAim ?? null,
    stepAwayPos: corridor?.stepAwayPos ?? null,
    selfClearingThrow: Boolean(corridor?.selfClearingThrow),
  };
}
