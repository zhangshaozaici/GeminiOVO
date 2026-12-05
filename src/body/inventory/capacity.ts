import { BULK_JUNK_ITEMS, ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import { cell, pickupGap, withinPickupBox } from '../navigation/terrain.js';
import { groundCorridor } from '../navigation/corridor.js';
import { RISKY_FOODS } from '../survival/food-catalog.js';

export const STORAGE_SLOTS_START = 9;
export const STORAGE_SLOTS_END = 44;
export const OFFHAND_SLOT = 45;
export const STORAGE_SLOT_COUNT = STORAGE_SLOTS_END - STORAGE_SLOTS_START + 1; // 36

const STACK_1_ITEMS = new Set([
  'turtle_helmet', 'elytra', 'shield', 'bow', 'crossbow', 'trident',
  'fishing_rod', 'flint_and_steel', 'shears', 'carrot_on_a_stick',
  'warped_fungus_on_a_stick', 'brush', 'spyglass', 'totem_of_undying',
  'water_bucket', 'lava_bucket', 'milk_bucket', 'powder_snow_bucket',
  'cod_bucket', 'salmon_bucket', 'tropical_fish_bucket', 'pufferfish_bucket',
  'axolotl_bucket', 'tadpole_bucket', 'potion', 'splash_potion', 'lingering_potion',
  'enchanted_book', 'mushroom_stew', 'rabbit_stew', 'beetroot_soup', 'suspicious_stew',
  'cake', 'saddle', 'minecart', 'chest_minecart', 'furnace_minecart',
  'tnt_minecart', 'hopper_minecart', 'command_block_minecart',
  'goat_horn', 'bundle', 'compass', 'recovery_compass', 'clock',
]);

const STACK_16_ITEMS = new Set([
  'ender_pearl', 'snowball', 'egg', 'bucket', 'honey_bottle', 'armor_stand',
  'writable_book', 'written_book',
]);

const STACK_1_SUFFIXES = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|bed|boat|chest_boat|raft|chest_raft|horse_armor|shulker_box)$/;
const STACK_16_SUFFIXES = /_(?:sign|hanging_sign|banner)$/;

function canonicalizeValue(value: any): any {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => canonicalizeValue(v));
  if (ArrayBuffer.isView(value)) return Array.from(value as any);

  // Normalize prismarine-nbt compound wrapper when empty or structured.
  if (value.type === 'compound' && value.value && typeof value.value === 'object') {
    const inner = canonicalizeValue(value.value);
    if (!inner || Object.keys(inner).length === 0) return undefined;
    return inner;
  }

  const keys = Object.keys(value).sort();
  const out: Record<string, any> = {};
  for (const k of keys) {
    const normalized = canonicalizeValue(value[k]);
    if (normalized !== undefined) out[k] = normalized;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeEnchants(enchants: any) {
  if (!Array.isArray(enchants) || enchants.length === 0) return undefined;
  return enchants
    .map((e) => ({
      name: String(e?.name ?? e?.id ?? ''),
      lvl: Number(e?.lvl ?? e?.level ?? 1),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.lvl - b.lvl);
}

/**
 * Computes a deterministic variant key distinguishing NBT, enchantments,
 * durability/damage, potions, custom names, and non-zero metadata.
 */
export function itemVariantKey(item: any) {
  if (item == null) return null;
  if (typeof item === 'string') return item || null;
  const name = typeof item.name === 'string' ? item.name : null;
  if (!name) return null;

  const variant: Record<string, any> = {};
  const nbt = canonicalizeValue(item.nbt ?? item.nbtData);
  if (nbt !== undefined) {
    variant.nbt = nbt;
  } else {
    const enchants = normalizeEnchants(item.enchants);
    if (enchants !== undefined) variant.enchants = enchants;

    if (Number.isFinite(item.durabilityUsed) && item.durabilityUsed > 0) {
      variant.durabilityUsed = item.durabilityUsed;
    } else if (Number.isFinite(item.damage) && item.damage > 0) {
      variant.damage = item.damage;
    } else if (Number.isFinite(item.durability)) {
      variant.durability = item.durability;
    }

    if (item.customName != null && item.customName !== '') variant.customName = String(item.customName);
  }

  if (item.potion != null && item.potion !== '') variant.potion = String(item.potion);
  if (item.variant != null && item.variant !== '') variant.variant = canonicalizeValue(item.variant);
  if (Number.isInteger(item.metadata) && item.metadata !== 0) variant.metadata = item.metadata;

  if (Object.keys(variant).length === 0) return name;
  return `${name}#${JSON.stringify(canonicalizeValue(variant))}`;
}

export function resolveMaxStackSize(itemOrSpec: any, registryData: any = null) {
  if (itemOrSpec && typeof itemOrSpec === 'object') {
    const explicit = itemOrSpec.maxStackSize ?? itemOrSpec.stackSize;
    if (Number.isInteger(explicit) && explicit > 0) return explicit;
  }
  const name = typeof itemOrSpec === 'string' ? itemOrSpec : itemOrSpec?.name;
  if (!name) return 64;

  const fromRegistry =
    registryData?.itemsByName?.[name]?.stackSize ??
    (typeof registryData?.getMaxStackSize === 'function' ? registryData.getMaxStackSize(name) : null);
  if (Number.isInteger(fromRegistry) && fromRegistry > 0) return fromRegistry;

  if (registryData?.items && !Array.isArray(registryData.items)) {
    const direct = registryData.items[name]?.stackSize;
    if (Number.isInteger(direct) && direct > 0) return direct;
  }

  if (STACK_1_ITEMS.has(name) || STACK_1_SUFFIXES.test(name) || name === 'shulker_box') return 1;
  if (STACK_16_ITEMS.has(name) || STACK_16_SUFFIXES.test(name)) return 16;
  return 64;
}

function normalizeSlotItem(raw: any, slot: any, registryData: any) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name : null;
  const count = Number(raw.count ?? 0);
  if (!name || !Number.isFinite(count) || count <= 0) return null;

  const item: Record<string, any> = {
    slot,
    name,
    count: Math.floor(count),
    maxStackSize: resolveMaxStackSize(raw, registryData),
    nbt: raw.nbt ?? raw.nbtData ?? null,
    ...(Array.isArray(raw.enchants) && raw.enchants.length ? { enchants: raw.enchants.map((e: any) => ({ ...e })) } : {}),
    ...(Number.isFinite(raw.durabilityUsed) ? { durabilityUsed: raw.durabilityUsed } : {}),
    ...(Number.isFinite(raw.damage) ? { damage: raw.damage } : {}),
    ...(Number.isFinite(raw.durability) ? { durability: raw.durability } : {}),
    ...(raw.potion != null ? { potion: raw.potion } : {}),
    ...(raw.customName != null ? { customName: raw.customName } : {}),
    ...(raw.variant != null ? { variant: raw.variant } : {}),
    ...(Number.isInteger(raw.metadata) && raw.metadata !== 0 ? { metadata: raw.metadata } : {}),
  };
  item.variantKey = itemVariantKey(item);
  return item;
}

/**
 * Normalizes PlayerSlots, Map, Array, or plain slot dictionaries into
 * isolated { storage: Map<9..44, item>, armor: Map<5..8, item>, offhand: item|null }.
 */
export function normalizeSlots(slots: any, registryData = null) {
  const storage = new Map();
  const armor = new Map();
  let offhand = null;

  const put = (slotNum: any, raw: any) => {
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
      const slotNum = Number.isInteger(entry.slot) ? entry.slot : i;
      put(slotNum, entry);
    }
    return { storage, armor, offhand };
  }

  if (slots.slots instanceof Map || slots.armorSlots instanceof Map) {
    if (slots.armorSlots instanceof Map) {
      for (const [k, v] of slots.armorSlots.entries()) put(Number(k), v);
    }
    if (slots.slots instanceof Map) {
      for (const [k, v] of slots.slots.entries()) put(Number(k), v);
    }
    return { storage, armor, offhand };
  }

  if (slots.storage instanceof Map) {
    for (const [k, v] of slots.storage.entries()) put(Number(k), v);
    if (slots.armor instanceof Map) {
      for (const [k, v] of slots.armor.entries()) put(Number(k), v);
    }
    if (slots.offhand) put(OFFHAND_SLOT, slots.offhand);
    return { storage, armor, offhand };
  }

  if (slots.slots && typeof slots.slots === 'object') {
    for (const [k, v] of Object.entries(slots.slots)) put(Number(k), v);
    if (slots.armorSlots && typeof slots.armorSlots === 'object') {
      for (const [k, v] of Object.entries(slots.armorSlots)) put(Number(k), v);
    }
    return { storage, armor, offhand };
  }

  for (const [k, v] of Object.entries(slots)) {
    const slotNum = Number(k);
    if (Number.isInteger(slotNum)) put(slotNum, v);
  }
  return { storage, armor, offhand };
}

export function cloneNormalizedSlots(norm: any) {
  const storage = new Map();
  for (const [slot, item] of norm.storage.entries()) storage.set(slot, { ...item });
  const armor = new Map();
  for (const [slot, item] of norm.armor.entries()) armor.set(slot, { ...item });
  const offhand = norm.offhand ? { ...norm.offhand } : null;
  return { storage, armor, offhand };
}

function normalizeItemSpecs(specs: any, registryData: any): any[] {
  if (specs == null) return [];
  if (Array.isArray(specs)) {
    return specs.flatMap((entry) => normalizeItemSpecs(entry, registryData));
  }
  if (typeof specs === 'object' && !specs.name) {
    const out = [];
    for (const [name, rawCount] of Object.entries(specs)) {
      const count = Number(rawCount);
      if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
        throw new ContractError(ERROR_CODE_BAD(), `Invalid item count for "${name}": ${rawCount}`);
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
  if (typeof specs === 'string') {
    return [{
      name: specs,
      count: 1,
      maxStackSize: resolveMaxStackSize(specs, registryData),
      variantKey: specs,
    }];
  }
  if (typeof specs === 'object' && typeof specs.name === 'string') {
    const count = specs.count === undefined ? 1 : Number(specs.count);
    if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
      throw new ContractError(ERROR_CODE_BAD(), `Invalid item count for "${specs.name}": ${specs.count}`);
    }
    if (count === 0) return [];
    const maxStackSize = resolveMaxStackSize(specs, registryData);
    return [{
      ...specs,
      count,
      maxStackSize,
      variantKey: itemVariantKey(specs),
    }];
  }
  throw new ContractError(ERROR_CODE_BAD(), 'Invalid item specification.');
}

function ERROR_CODE_BAD() {
  return E.BAD_ARGUMENT;
}

function insertIntoStorage(storage: any, specs: any, registryData: any) {
  const overflow = [];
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

function deductFromStorage(storage: any, specs: any) {
  const missing = [];
  const deducted = [];

  for (const spec of specs) {
    const hasExplicitVariant = spec.variantKey && spec.variantKey !== spec.name;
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
  slots: any,
  { cost = {}, item, yield: yieldCount = 1, count = 1, returns = null }: Record<string, any> = {},
  registryData = null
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
  let failReason = null;
  let failMissing: any[] = [];
  let failOverflow: any[] = [];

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

const CARDINAL_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const DISCARD_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

const PROTECTED_GEAR_SUFFIX = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|shulker_box|bed|smithing_template|horse_armor)$/;
const PROTECTED_GEAR_ITEMS = new Set([
  'shield',
  'bow',
  'crossbow',
  'trident',
  'shears',
  'flint_and_steel',
  'fishing_rod',
  'turtle_helmet',
  'elytra',
  'totem_of_undying',
  'spyglass',
  'compass',
  'recovery_compass',
  'clock',
  'shulker_box',
  'enchanted_book',
  'diamond',
  'diamond_block',
  'emerald',
  'emerald_block',
  'netherite_ingot',
  'netherite_scrap',
  'netherite_block',
  'ancient_debris',
  'ender_pearl',
  'ender_eye',
  'blaze_rod',
  'blaze_powder',
  'nether_star',
  'beacon',
  'dragon_egg',
  'ender_chest',
  'enchanting_table',
  'anvil',
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'golden_apple',
  'enchanted_golden_apple',
  'saddle',
  'name_tag',
  'heart_of_the_sea',
  'nautilus_shell',
  'echo_shard',
]);

const PROTECTED_TORCHES = new Set(['torch', 'soul_torch', 'redstone_torch']);
const FALLBACK_SAFE_FOODS = new Set([
  'apple', 'baked_potato', 'beef', 'beetroot', 'beetroot_soup', 'bread', 'carrot',
  'cooked_beef', 'cooked_chicken', 'cooked_cod', 'cooked_mutton', 'cooked_porkchop',
  'cooked_rabbit', 'cooked_salmon', 'cookie', 'dried_kelp', 'enchanted_golden_apple',
  'glow_berries', 'golden_apple', 'golden_carrot', 'honey_bottle', 'melon_slice',
  'mushroom_stew', 'potato', 'pumpkin_pie', 'rabbit_stew', 'sweet_berries',
]);

function isClearThrowVoxel(terrain: any, p: any) {
  const b = terrain.at(p);
  if (!b || !b.loaded || b.isHazard) return false;
  return Boolean(b.isAir || !b.shapes?.length);
}

function findWalkableCell(terrain: any, x: any, baseY: any, z: any) {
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

function normalizeHeading(avoidHeading: any, workHeading: any) {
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
export function isOutsidePickupZone(feet: any, itemPos: any) {
  if (!feet || !itemPos) return false;
  if (withinPickupBox(feet, itemPos)) return false;
  if (itemPos.y < feet.y - 0.75 || itemPos.y > feet.y + 2.3) return true;
  return pickupGap(feet, itemPos) >= 0.05 || Math.max(Math.abs(feet.x - itemPos.x), Math.abs(feet.z - itemPos.z)) > 1.3;
}

/**
 * Checks whether storage slots (9..44) have room to fit `item` (empty slot or compatible partial stack).
 */
export function canInventoryFitItem(ledger: any, item: any, registryData = null) {
  const needed=Number.isFinite(item?.count)?Math.max(1,Math.floor(item.count)):1;
  return freeStorageFor(ledger,item,registryData)>=needed;
}

export function freeStorageFor(ledger: any, item: any, registryData = null) {
  const reqItem = typeof item === 'string' ? { name: item, count: 1 } : item;
  if (!reqItem?.name) return 0;
  const maxStack = resolveMaxStackSize(reqItem, registryData);
  const wantKey = itemVariantKey(reqItem);

  const readSlot = typeof ledger?.item === 'function'
    ? (slot: any) => ledger.item(slot) ?? null
    : (() => {
        const norm = normalizeSlots(ledger, registryData);
        return (slot: any) => norm.storage.get(slot) ?? null;
      })();

  let freeCapacity = 0;
  for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END; slot++) {
    const stack = readSlot(slot);
    if (!stack || (stack.count ?? 0) <= 0) {
      if (stack?.state === 'present_unknown') continue;
      freeCapacity += maxStack;
    } else if (stack.state !== 'present_unknown' && stack.name === reqItem.name && itemVariantKey(stack) === wantKey && stack.count < maxStack) {
      freeCapacity += maxStack - stack.count;
    }
  }
  return freeCapacity;
}

function isDiagonalClearAtY(terrain: any, cx: any, y: any, cz: any, dx: any, dz: any) {
  if (!isClearThrowVoxel(terrain, { x: cx + dx, y, z: cz + dz })) return false;
  if (dx !== 0 && dz !== 0) {
    if (!isClearThrowVoxel(terrain, { x: cx + dx, y, z: cz })) return false;
    if (!isClearThrowVoxel(terrain, { x: cx, y, z: cz + dz })) return false;
  }
  return true;
}

function findStepAwayPos(terrain: any, feet: any, dx: any, dz: any, isSafeStep: any, start = null) {
  const dirLen = Math.hypot(dx, dz) || 1;
  const ux = dx / dirLen;
  const uz = dz / dirLen;

  const startKey = `${feet.x},${feet.y},${feet.z}`;
  const visited = new Map([[startKey, 0]]);
  const queue: Array<Record<string, any>> = [{ x: feet.x, y: feet.y, z: feet.z, depth: 0 }];
  let head = 0;
  const candidates = [];

  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.depth >= 3) continue;
    for (const [nx, nz] of CARDINAL_DIRS) {
      const hit = findWalkableCell(terrain, cur.x + nx, cur.y, cur.z + nz);
      if (!hit || start && !groundCorridor(terrain,cur.pose??start,hit)) continue;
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
export function planDiscardCorridor(terrain: any, pos: any, { avoidHeading, workHeading, requireStepAway=false }: Record<string, any> = {}) {
  if (!terrain || typeof terrain.at !== 'function' || !pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) {
    return null;
  }
  const feet = cell(pos);
  const actualEyeY = pos.y + 1.62;
  const eyeVoxelY = Math.floor(actualEyeY);
  const heading = normalizeHeading(avoidHeading, workHeading);
  const candidates = [];

  for (const [dx, dz] of DISCARD_DIRS) {
    if (!isDiagonalClearAtY(terrain, feet.x, eyeVoxelY, feet.z, dx, dz)) continue;
    const isDiag = dx !== 0 && dz !== 0;
    const dirLen = Math.hypot(dx, dz);
    const ux = dx / dirLen;
    const uz = dz / dirLen;

    let clearDist = 1;
    for (let step = 2; step <= 4; step++) {
      const prevX = feet.x + dx * (step - 1);
      const prevZ = feet.z + dz * (step - 1);
      if (!isDiagonalClearAtY(terrain, prevX, eyeVoxelY, prevZ, dx, dz)) break;
      clearDist = step;
    }

    const v1 = terrain.at({ x: feet.x + dx, y: eyeVoxelY, z: feet.z + dz });
    const v2Pos = { x: feet.x + dx * 2, y: eyeVoxelY, z: feet.z + dz * 2 };
    const v2 = terrain.at(v2Pos);
    const hasStep2 = clearDist >= 2;
    const feet1Clear = isDiagonalClearAtY(terrain, feet.x, feet.y, feet.z, dx, dz);
    const feet2Clear = hasStep2 && isDiagonalClearAtY(terrain, feet.x + dx, feet.y, feet.z + dz, dx, dz);
    const notWater = !v1.isWater && (!hasStep2 || !v2?.isWater);

    // Check drop-off at step 2 (empty floor below at d=2 so thrown item drops below pickup Y)
    const dropOff = hasStep2 &&
      isClearThrowVoxel(terrain, { x: feet.x + dx * 2, y: feet.y, z: feet.z + dz * 2 }) &&
      isClearThrowVoxel(terrain, { x: feet.x + dx * 2, y: feet.y - 1, z: feet.z + dz * 2 });

    const selfClearingThrow = clearDist >= 3 || (clearDist >= 2 && dropOff);
    const throwDist = hasStep2 ? 2 : 1;
    const origin=requireStepAway ? pos : {x:feet.x+.5,y:feet.y,z:feet.z+.5};
    const nearDist=clearDist===1 ? .55 : .85;
    const nearDrop={x:origin.x+ux*nearDist,y:origin.y,z:origin.z+uz*nearDist};
    const farDrop={x:origin.x+dx*throwDist,y:origin.y,z:origin.z+dz*throwDist};
    const dot = heading ? ux * heading.x + uz * heading.z : 0;
    if (requireStepAway && dot>1e-6) continue;
    const clears=(p: any,d: any)=>isOutsidePickupZone(p,d) && (!requireStepAway || pickupGap(p,d)>=.35);
    const stepAway = findStepAwayPos(terrain,feet,dx,dz,(cand: any)=>clears(cand,nearDrop) && clears(cand,farDrop),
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
    isClearThrowVoxel(terrain, { x: feet.x, y: eyeVoxelY + 1, z: feet.z }) &&
    isClearThrowVoxel(terrain, { x: feet.x + best.dx, y: eyeVoxelY + 1, z: feet.z + best.dz });
  const aimY = !best.hasStep2 && hasHighCeiling ? actualEyeY + 0.35 : actualEyeY;
  return {
    throwDir: { dx: best.dx, dz: best.dz },
    throwAim: {
      x:(requireStepAway?pos.x:feet.x+.5)+best.dx*throwDist,
      y:aimY,
      z:(requireStepAway?pos.z:feet.z+.5)+best.dz*throwDist,
    },
    stepAwayPos: best.stepAwayPos,
    selfClearingThrow: best.selfClearingThrow,
    clearDist: best.clearDist,
  };
}

function isProtectedToolOrGear(stack: any) {
  const name = stack.name;
  if (PROTECTED_GEAR_ITEMS.has(name) || PROTECTED_GEAR_SUFFIX.test(name)) return true;
  if (Array.isArray(stack.enchants) && stack.enchants.length > 0) return true;
  if (stack.customName != null && stack.customName !== '') return true;
  const vKey = stack.variantKey ?? itemVariantKey(stack);
  return Boolean(vKey && vKey !== name);
}

function isEssentialNonTool(name: any, data: any) {
  if (name === 'bucket' || name.endsWith('_bucket')) return true;
  if (PROTECTED_TORCHES.has(name)) return true;
  const isFood = data?.foodsByName ? Boolean(data.foodsByName[name]) : FALLBACK_SAFE_FOODS.has(name);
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
}: Record<string, any> = {}) {
  if (allowAutoDrop === false) {
    return { ok: false, reason: 'auto_drop_disabled' };
  }

  const keep = new Set(Array.isArray(keepItems) ? keepItems : []);
  const readSlot = typeof ledger?.item === 'function'
    ? (slot: any) => ledger.item(slot) ?? null
    : (() => {
        const norm = normalizeSlots(ledger, data);
        return (slot: any) => norm.storage.get(slot) ?? null;
      })();

  const candidates = [];
  for (let slot = STORAGE_SLOTS_START; slot <= STORAGE_SLOTS_END; slot++) {
    const stack = readSlot(slot);
    if (!stack || stack.state === 'present_unknown' || !stack.name || !(stack.count > 0)) continue;
    if (keep.has(stack.name)) continue;
    if (isProtectedToolOrGear(stack)) continue;

    if (BULK_JUNK_ITEMS.has(stack.name)) {
      candidates.push({ slot, stack, tier: 0 });
      continue;
    }
    if (isEssentialNonTool(stack.name, data)) continue;
    candidates.push({ slot, stack, tier: 1 });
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
