import { RISKY_FOODS } from '../survival/food-catalog.js';
import type {
  BuildToolSnapshotOptions,
  FoodSnapshotEntry,
  ItemEnchant,
  ItemDamageSource,
  ItemLike,
  RawEnchantLike,
  StatusEffectLike,
  ToolInfo,
  ToolSnapshot,
  ToolSnapshotEffect,
  UsableToolEntry,
} from './types.js';

const TOOL_TYPE_RE = /^(wooden|golden|stone|iron|diamond|netherite)_(pickaxe|axe|shovel|hoe|sword)$/;
const STANDALONE_TOOLS = new Set([
  'shears',
  'flint_and_steel',
  'fishing_rod',
  'bow',
  'crossbow',
  'trident',
  'shield',
  'brush',
  'spyglass',
]);

export function parseToolInfo(name: unknown): ToolInfo | null {
  if (typeof name !== 'string' || !name.length) return null;
  const match = TOOL_TYPE_RE.exec(name);
  if (match) {
    return { type: match[2], tier: match[1] };
  }
  if (STANDALONE_TOOLS.has(name)) {
    return { type: name, tier: null };
  }
  return null;
}

function readNbtDamage(nbt: unknown): unknown {
  if (!nbt || typeof nbt !== 'object' || !('value' in nbt)) return undefined;
  const value = nbt.value;
  if (!value || typeof value !== 'object' || !('Damage' in value)) return undefined;
  const damage = value.Damage;
  if (!damage || typeof damage !== 'object' || !('value' in damage)) return undefined;
  return damage.value;
}

export function itemDamageUsed(item: ItemDamageSource | null | undefined): number {
  if (!item) return 0;
  if (typeof item.durabilityUsed === 'number' && Number.isFinite(item.durabilityUsed)) {
    return Math.max(0, item.durabilityUsed);
  }
  const nbtDamage = readNbtDamage(item.nbt);
  if (typeof nbtDamage === 'number' && Number.isFinite(nbtDamage)) {
    return Math.max(0, nbtDamage);
  }
  if (typeof item.damage === 'number' && Number.isFinite(item.damage)) {
    return Math.max(0, item.damage);
  }
  return 0;
}

function readNbtEnchantEntry(raw: unknown): ItemEnchant | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as { id?: { value?: unknown }; name?: unknown; lvl?: { value?: unknown } | number };
  const rawName = entry.id?.value ?? entry.name ?? '';
  const name = String(rawName).replace(/^minecraft:/, '');
  const rawLvl =
    entry.lvl && typeof entry.lvl === 'object' && 'value' in entry.lvl
      ? entry.lvl.value
      : entry.lvl ?? 1;
  const lvl = Number(rawLvl);
  if (!name.length || !Number.isFinite(lvl)) return null;
  return { name, lvl };
}

export function extractItemEnchants(item: ItemLike | null | undefined): ItemEnchant[] {
  if (!item) return [];
  if (Array.isArray(item.enchants) && item.enchants.length) {
    const out: ItemEnchant[] = [];
    for (const e of item.enchants) {
      if (!e) continue;
      out.push({
        name: String(e.name ?? '').replace(/^minecraft:/, ''),
        lvl: typeof e.lvl === 'number' ? e.lvl : 1,
      });
    }
    return out;
  }
  const nbt = item.nbt as { value?: { Enchantments?: { value?: { value?: unknown } }; ench?: { value?: { value?: unknown } } } } | null | undefined;
  const nbtEnchants = nbt?.value?.Enchantments?.value?.value ?? nbt?.value?.ench?.value?.value;
  if (Array.isArray(nbtEnchants)) {
    const out: ItemEnchant[] = [];
    for (const raw of nbtEnchants) {
      const parsed = readNbtEnchantEntry(raw);
      if (parsed) out.push(parsed);
    }
    return out;
  }
  return [];
}

/**
 * Builds an authoritative ToolSnapshot from verified slots, held hotbar slot, food, and entity effects.
 */
export function buildToolSnapshot({
  scope = {},
  epoch = null,
  dimension = null,
  inventorySeq = 0,
  heldSlot = null,
  items = [],
  totals = null,
  foodsByName = {},
  mcData = null,
  foodLevel = 20,
  foodSaturation = null,
  entityEffects = null,
  helmetEffects = null,
}: BuildToolSnapshotOptions = {}): ToolSnapshot {
  const usableTools: UsableToolEntry[] = [];
  const materials: Record<string, number> = Object.create(null);
  const foodItems: FoodSnapshotEntry[] = [];
  let foodTotalCount = 0;
  let safeFoodCount = 0;

  const seenMaterials = totals ? null : materials;
  for (const item of items) {
    if (!item?.name) continue;
    const count = item.count ?? 1;
    if (count <= 0) continue;

    if (seenMaterials) {
      seenMaterials[item.name] = (seenMaterials[item.name] ?? 0) + count;
    }

    const toolInfo = parseToolInfo(item.name);
    if (toolInfo) {
      const def = mcData?.itemsByName?.[item.name];
      const maxDurability = item.maxDurability ?? def?.maxDurability ?? null;
      const damage = itemDamageUsed(item);
      if (maxDurability == null || damage < maxDurability) {
        usableTools.push({
          slot: item.slot ?? null,
          type: toolInfo.type,
          name: item.name,
          itemId: item.type ?? def?.id ?? null,
          tier: toolInfo.tier,
          damage,
          ...(maxDurability != null ? { maxDurability } : {}),
          enchants: extractItemEnchants(item),
        });
      }
    }

    const foodDef = foodsByName?.[item.name];
    if (foodDef) {
      const safe = !RISKY_FOODS.has(item.name);
      foodTotalCount += count;
      if (safe) safeFoodCount += count;
      foodItems.push({
        slot: item.slot ?? null,
        name: item.name,
        count,
        foodPoints: foodDef.foodPoints ?? 0,
        safe,
      });
    }
  }

  if (totals) {
    for (const [name, count] of Object.entries(totals)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) materials[name] = count;
    }
  }

  foodItems.sort((a, b) => Number(b.safe) - Number(a.safe) || b.foodPoints - a.foodPoints || (a.slot ?? 99) - (b.slot ?? 99));

  const effects: ToolSnapshotEffect[] = [];
  if (entityEffects && typeof entityEffects === 'object') {
    const list: ReadonlyArray<StatusEffectLike | null | undefined> = entityEffects instanceof Map
      ? [...entityEffects.values()]
      : Array.isArray(entityEffects)
        ? entityEffects
        : Object.values(entityEffects);
    for (const eff of list) {
      if (!eff) continue;
      const effName = eff.name ?? (eff.id != null ? mcData?.effects?.[eff.id]?.name : null) ?? null;
      effects.push({
        id: eff.id,
        ...(effName ? { name: effName } : {}),
        amplifier: eff.amplifier ?? 0,
        duration: eff.duration ?? 0,
      });
    }
  }

  const resolvedHelmetEffects: ItemEnchant[] = Array.isArray(helmetEffects)
    ? helmetEffects
        .filter((e): e is RawEnchantLike => Boolean(e))
        .map((e) => ({
          name: String(e.name ?? '').replace(/^minecraft:/, ''),
          lvl: typeof e.lvl === 'number' ? e.lvl : 1,
        }))
    : extractItemEnchants(items.find((i) => i?.slot === 5));

  return {
    scope: {
      epoch,
      dimension,
      ...(scope && typeof scope === 'object' ? scope : {}),
    },
    inventorySeq,
    heldSlot: heldSlot ?? null,
    usableTools,
    materials,
    food: {
      level: foodLevel,
      saturation: foodSaturation,
      items: foodItems,
      totalCount: foodTotalCount,
      safeCount: safeFoodCount,
      bestSafe: foodItems.find((f) => f.safe)?.name ?? null,
    },
    effects,
    ...(resolvedHelmetEffects.length > 0 ? { helmetEffects: resolvedHelmetEffects } : {}),
  };
}
