import { RISKY_FOODS } from '../survival/food-catalog.js';

const TOOL_TIERS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];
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

export function parseToolInfo(name: any) {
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

export function itemDamageUsed(item: any) {
  if (!item) return 0;
  if (Number.isFinite(item.durabilityUsed)) return Math.max(0, item.durabilityUsed);
  const nbtDamage = item.nbt?.value?.Damage?.value;
  if (Number.isFinite(nbtDamage)) return Math.max(0, nbtDamage);
  if (Number.isFinite(item.damage)) return Math.max(0, item.damage);
  return 0;
}

export function extractItemEnchants(item: any) {
  if (!item) return [];
  if (Array.isArray(item.enchants) && item.enchants.length) {
    return item.enchants.map((e: any) => ({ name: String(e.name ?? '').replace(/^minecraft:/, ''), lvl: e.lvl ?? 1 }));
  }
  const nbtEnchants = item.nbt?.value?.Enchantments?.value?.value ?? item.nbt?.value?.ench?.value?.value;
  if (Array.isArray(nbtEnchants)) {
    return nbtEnchants
      .map((e) => ({
        name: String(e?.id?.value ?? e?.name ?? '').replace(/^minecraft:/, ''),
        lvl: Number(e?.lvl?.value ?? e?.lvl ?? 1),
      }))
      .filter((e) => e.name.length > 0 && Number.isFinite(e.lvl));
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
}: Record<string, any> = {}) {
  const usableTools = [];
  const materials = Object.create(null);
  const foodItems = [];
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
    for (const [name, count] of Object.entries(totals) as [string, any][]) {
      if (Number.isFinite(count) && count > 0) materials[name] = count;
    }
  }

  foodItems.sort((a, b) => Number(b.safe) - Number(a.safe) || b.foodPoints - a.foodPoints || (a.slot ?? 99) - (b.slot ?? 99));

  const effects = [];
  if (entityEffects && typeof entityEffects === 'object') {
    const list = entityEffects instanceof Map
      ? [...entityEffects.values()]
      : Array.isArray(entityEffects)
        ? entityEffects
        : Object.values(entityEffects);
    for (const eff of list) {
      if (!eff) continue;
      const effName = eff.name ?? mcData?.effects?.[eff.id]?.name ?? null;
      effects.push({
        id: eff.id,
        ...(effName ? { name: effName } : {}),
        amplifier: eff.amplifier ?? 0,
        duration: eff.duration ?? 0,
      });
    }
  }

  const resolvedHelmetEffects = Array.isArray(helmetEffects)
    ? helmetEffects.map((e: any) => ({ name: String(e.name ?? '').replace(/^minecraft:/, ''), lvl: e.lvl ?? 1 }))
    : extractItemEnchants(items.find((i: any) => i?.slot === 5));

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
