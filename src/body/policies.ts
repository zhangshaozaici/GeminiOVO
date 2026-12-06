import { AsyncLocalStorage } from 'node:async_hooks';
import { benefitsFromFortune, prefersSilkTouch } from '../contracts/index.js';
import { RISKY_FOODS } from './survival/food-catalog.js';
import { itemDamageUsed, parseToolInfo } from './world-query/tool-snapshot.js';

export interface PolicyEnchantLike {
  name?: unknown;
  lvl?: unknown;
  level?: unknown;
}

export interface PolicyItemLike {
  name?: string | null;
  slot?: number | null;
  itemId?: number | null;
  type?: number | string | null;
  maxDurability?: number | null;
  damage?: number | null;
  durabilityUsed?: number | null;
  enchants?: readonly (PolicyEnchantLike | null | undefined)[] | null;
}

export interface PolicyItemDefLike {
  maxDurability?: number | null;
}

export interface MiningEffectLike {
  id?: number | null;
  name?: string | null;
  amplifier?: number | null;
  duration?: number | null;
}

export interface NormalizedMiningEffect {
  id: number;
  amplifier: number;
  duration?: number;
}

export type MiningEffectsInput =
  | readonly (MiningEffectLike | null | undefined)[]
  | Map<unknown, MiningEffectLike | null | undefined>
  | Record<string, MiningEffectLike | number | null | undefined>
  | Readonly<Record<string | number, unknown>>
  | null
  | undefined;

/** Same shape as world-query `HarvestToolsSpec` (kept local so policies stays a leaf). */
export type PolicyHarvestTools =
  | Readonly<Record<string | number, boolean | undefined>>
  | readonly number[]
  | ReadonlySet<number>;

function harvestsWithTool(spec: PolicyHarvestTools | null | undefined, tid: number | null): boolean {
  if (!spec || tid == null) return false;
  if (Array.isArray(spec)) return spec.includes(tid);
  if (spec instanceof Set) return spec.has(tid);
  return Boolean((spec as Readonly<Record<string | number, boolean | undefined>>)[tid]);
}

export interface MiningBlockLike {
  name?: string;
  hardness?: number | null;
  harvestTools?: PolicyHarvestTools | null;
  canHarvest?: (toolTypeId: number | null) => boolean;
  digTime?: (
    toolTypeId: number | null,
    creative: boolean,
    inWater: boolean,
    notOnGround: boolean,
    enchants: readonly PolicyEnchantLike[],
    effects: Record<string, MiningEffectLike>,
  ) => number | undefined;
}

export type MiningAdmissionFn = (item: PolicyItemLike | null) => boolean;

export interface ChooseMiningToolOptions<T extends PolicyItemLike = PolicyItemLike> {
  block?: MiningBlockLike | null;
  items?: readonly (T | null | undefined)[];
  held?: T | null;
  requirePick?: boolean;
  requireHarvestTool?: boolean;
  harvestTools?: PolicyHarvestTools | null;
  harvestToolNames?: ReadonlySet<string> | null;
  submerged?: boolean;
  grounded?: boolean;
  effects?: MiningEffectsInput;
  helmetEffects?: readonly PolicyEnchantLike[];
  admitsItem?: (item: T | null) => boolean;
  allowFinalDurability?: boolean;
  reserveFinalWhenSpare?: boolean;
  allowBreakEnchanted?: boolean;
  allowDestroyEnderChest?: boolean;
  preferSilkTouch?: boolean;
  itemsByName?: Record<string, PolicyItemDefLike | undefined> | null;
}

export interface MiningToolChoice<T extends PolicyItemLike = PolicyItemLike> {
  item: T | null;
  timeMs: number;
  costMs: number;
  swap?: boolean;
  reason?: string;
}

export interface FoodItemLike {
  name: string;
  slot?: number | null;
}

export interface FoodDefLike {
  foodPoints?: number;
}

export interface ChooseFoodOptions {
  item?: string | null;
  safeOnly?: boolean;
  preferHealing?: boolean;
}

export interface ThreatScoreEntityLike {
  name?: string | null;
  type?: string | null;
  related?: boolean;
}

export interface EntityDefinitionLike {
  type?: string | null;
}

function getEnchantLevel(item: PolicyItemLike | null | undefined, enchName: string): number {
  const list = item?.enchants;
  if (!Array.isArray(list)) return 0;
  let best = 0;
  for (const e of list) {
    const n = String(e?.name ?? '').replace(/^minecraft:/, '');
    if (n === enchName) best = Math.max(best, Number(e?.lvl ?? e?.level ?? 1));
  }
  return best;
}

const tiers = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];
const steady = (a: PolicyItemLike, b: PolicyItemLike): number =>
  (a.slot ?? Infinity) - (b.slot ?? Infinity) || (a.name ?? '').localeCompare(b.name ?? '');

const toolTypeId = (i: PolicyItemLike | null | undefined): number | null =>
  typeof i?.itemId === 'number' ? i.itemId : typeof i?.type === 'number' ? i.type : null;
const EFFECT_IDS_BY_NAME: Readonly<Record<string, number>> = Object.freeze({
  haste: 3, Haste: 3,
  mining_fatigue: 4, MiningFatigue: 4,
  conduit_power: 29, ConduitPower: 29,
});

function isEffectRecord(val: unknown): val is MiningEffectLike {
  return typeof val === 'object' && val !== null;
}

export function normalizeMiningEffects(effects: unknown): Record<string, MiningEffectLike> {
  if (!effects) return {};
  if (Array.isArray(effects) || effects instanceof Map) {
    const out: Record<string, MiningEffectLike> = {};
    const list: Iterable<unknown> = effects instanceof Map ? effects.values() : effects;
    for (const eff of list) {
      if (!isEffectRecord(eff)) continue;
      const id = eff.id ?? EFFECT_IDS_BY_NAME[String(eff.name ?? '').replace(/^minecraft:/, '')];
      if (id != null) out[id] = { id, amplifier: eff.amplifier ?? 0, duration: eff.duration ?? 0 };
    }
    return out;
  }
  if (typeof effects === 'object') {
    const out: Record<string, MiningEffectLike> = {};
    for (const [k, v] of Object.entries(effects)) {
      if (isEffectRecord(v)) {
        out[k] = v;
      }
      const id = EFFECT_IDS_BY_NAME[k.replace(/^minecraft:/, '')];
      if (id == null) continue;
      out[id] = typeof v === 'number'
        ? { id, amplifier: Math.max(0, v - 1) }
        : { id, amplifier: isEffectRecord(v) ? (v.amplifier ?? 0) : 0 };
    }
    return out;
  }
  return {};
}

// Plan conservatively even with Unbreaking. Keep the item usable after the
// swing; one durability point left is not a navigation mining reserve.
export const miningWear = (item: PolicyItemLike | null | undefined): number =>
  item ? (item.name?.endsWith('_sword') ? 2 : 1) : 0;

export function miningDurability(item: PolicyItemLike | null | undefined, def?: PolicyItemDefLike | null): number {
  const max = item?.maxDurability ?? def?.maxDurability;
  return typeof max === 'number' && Number.isFinite(max)
    ? Math.max(0, max - (item?.damage ?? itemDamageUsed(item)))
    : Infinity;
}

export function hasToolDurability(
  item: PolicyItemLike | null | undefined,
  def?: PolicyItemDefLike | null,
  { allowFinalDurability = true }: { allowFinalDurability?: boolean } = {},
): boolean {
  if (!item) return true;
  const remaining = miningDurability(item, def);
  if (!Number.isFinite(remaining)) return true;
  return allowFinalDurability ? remaining > 0 : remaining > miningWear(item);
}

// The navigation lease may restrict tool choice for an individual cut. The
// driver reuses the same chooser, with other callers' selection unchanged.
const miningAdmission = new AsyncLocalStorage<MiningAdmissionFn | null | undefined>();
export const withMiningAdmission = <T>(admits: MiningAdmissionFn | null | undefined, run: () => T): T =>
  miningAdmission.run(admits, run);

// `items` have already been reconciled to the server's slot view. The same
// assessment prices a search edge and chooses the item when it is executed.
export function chooseMiningTool<T extends PolicyItemLike = PolicyItemLike>({
  block,
  items = [],
  held = null,
  requirePick = false,
  requireHarvestTool = false,
  harvestTools = block?.harvestTools,
  harvestToolNames = null,
  submerged = false,
  grounded = true,
  effects = {},
  helmetEffects = [],
  admitsItem = (_i: T | null) => true,
  allowFinalDurability = true,
  reserveFinalWhenSpare = true,
  allowBreakEnchanted = false,
  allowDestroyEnderChest = false,
  preferSilkTouch = false,
  itemsByName = null,
}: ChooseMiningToolOptions<T>): MiningToolChoice<T> {
  if (!block) return { item: null, timeMs: Infinity, costMs: Infinity, reason: 'changed' };
  const harvests = (i: T | null): boolean => {
    const tid = toolTypeId(i);
    if (harvestTools && harvestsWithTool(harvestTools, tid)) return true;
    if (harvestToolNames && i?.name && harvestToolNames.has(i.name)) return true;
    if (block.canHarvest) return Boolean(block.canHarvest(tid));
    return !harvestTools && !harvestToolNames;
  };
  const scopedAdmission = miningAdmission.getStore();
  const isToolItem = (i: T | null | undefined): i is T =>
    Boolean(i && (parseToolInfo(i.name) || (typeof i.type === 'string' && ['pickaxe', 'axe', 'shovel', 'hoe', 'sword', 'shears'].includes(i.type))));
  const isEnchantedTool = (i: T | null | undefined): boolean =>
    Boolean(i && isToolItem(i) && Array.isArray(i.enchants) && i.enchants.length > 0);
  const isPreciousTool = (i: T | null | undefined): boolean =>
    Boolean(i && isToolItem(i) && (isEnchantedTool(i) || /^(diamond|netherite)_/.test(i.name ?? '')));
  const durable = (i: T | null): boolean => {
    if (!i || !isToolItem(i)) return true;
    const def = i.name ? itemsByName?.[i.name] : undefined;
    if (!allowBreakEnchanted && isEnchantedTool(i) && miningDurability(i, def) <= Math.max(2, miningWear(i))) {
      return false;
    }
    return hasToolDurability(i, def, { allowFinalDurability });
  };
  const needsSilkForEnderChest = block.name === 'ender_chest' && !allowDestroyEnderChest;
  const legal = (i: T | null): boolean =>
    durable(i) && admitsItem(i) && (!scopedAdmission || scopedAdmission(i)) &&
    (!requirePick || Boolean(i?.name?.endsWith('_pickaxe'))) && (!(requirePick || requireHarvestTool) || harvests(i)) &&
    (!needsSilkForEnderChest || getEnchantLevel(i, 'silk_touch') > 0);
  const toolWear = (i: T | null): number => (isToolItem(i) ? miningWear(i) : 0);
  const hasHealthySpare = (i: T | null): boolean => {
    if (!i || !isToolItem(i)) return true;
    const rem = miningDurability(i, i.name ? itemsByName?.[i.name] : undefined);
    return isPreciousTool(i) ? rem > Math.max(3, miningWear(i) + 1) : rem > miningWear(i);
  };
  const candidates: Array<T | null> = [
    ...(legal(held) ? [held] : []),
    ...items.filter((i): i is T => Boolean(i && i !== held && (held?.slot == null || i.slot !== held.slot) && legal(i))),
    ...(held != null && !(requirePick || requireHarvestTool || needsSilkForEnderChest) && legal(null) ? [null] : []),
  ];
  if (!candidates.length) {
    return { item: null, timeMs: Infinity, costMs: Infinity, reason: needsSilkForEnderChest ? 'needs_silk_touch' : 'pickaxe_tier' };
  }
  const blockName = block.name ?? '';
  const wantSilk = Boolean(preferSilkTouch || prefersSilkTouch(blockName));
  const wantFortune = Boolean(!wantSilk && benefitsFromFortune(blockName));
  const enchantScore = (i: T | null): number => {
    if (!i) return 0;
    const silk = getEnchantLevel(i, 'silk_touch');
    const fort = getEnchantLevel(i, 'fortune');
    if (wantSilk) return silk > 0 ? 10 : 0;
    if (wantFortune) return fort > 0 ? 10 + fort : (silk > 0 ? 1 : 0);
    return 0;
  };
  const normEffects = normalizeMiningEffects(effects);
  const hasAqua = helmetEffects?.some?.((e) => String(e?.name ?? '').includes('aqua_affinity'));
  const hasHealthyCandidate = reserveFinalWhenSpare && candidates.some((i) => i && isToolItem(i) && hasHealthySpare(i));
  let choice: MiningToolChoice<T> | undefined;
  for (const item of candidates) {
    const swap = item !== held;
    const itemSlot = item?.slot ?? -1;
    const swapMs = swap ? (item ? (itemSlot >= 36 && itemSlot <= 44 ? 50 : 250) : (held && parseToolInfo(held.name) ? 50 : 0)) : 0;
    const tid = toolTypeId(item);
    const enchants = [...(item?.enchants ?? []), ...helmetEffects]
      .filter((e): e is PolicyEnchantLike => e != null);
    let timeMs = block.digTime?.(tid, false, submerged, !grounded, enchants, normEffects);
    if (timeMs === undefined) {
      const itemName = item?.name ?? '';
      const matching = Boolean(
        item &&
        (harvestsWithTool(harvestTools, tid) ||
          (harvestToolNames && itemName && harvestToolNames.has(itemName)) ||
          (/_(?:ore|stone)$|^stone$/.test(blockName) && itemName.endsWith('_pickaxe')) ||
          (/_log$|_stem$/.test(blockName) && /_axe$/.test(itemName)))
      );
      const tier = item ? tiers.indexOf(itemName.split('_')[0] ?? '') : -1;
      let mult = matching ? Math.max(2, tier + 2) : 1;
      if (submerged && !hasAqua) mult /= 5;
      if (!grounded) mult /= 5;
      timeMs = (block.hardness ?? 1) * 1500 / mult;
    }
    const costMs = timeMs + swapMs;
    const wear = toolWear(item);
    const bestWear = choice ? toolWear(choice.item) : Infinity;
    const healthy = !hasHealthyCandidate || hasHealthySpare(item);
    const bestHealthy = choice ? (!hasHealthyCandidate || hasHealthySpare(choice.item)) : false;
    const eScore = enchantScore(item);
    const bestEScore = choice ? enchantScore(choice.item) : -Infinity;
    const better = !choice ||
      eScore > bestEScore ||
      (eScore === bestEScore && (
        Number(healthy) > Number(bestHealthy) ||
        (healthy === bestHealthy && (
          costMs < choice.costMs ||
          (costMs === choice.costMs && (
            wear < bestWear ||
            (wear === bestWear && (!swap && Boolean(choice.swap) ||
              (swap === choice.swap && item && choice.item && steady(item, choice.item) < 0)))
          ))
        ))
      ));
    if (better) choice = { item, timeMs, costMs, swap };
  }
  return choice ?? { item: null, timeMs: Infinity, costMs: Infinity, reason: needsSilkForEnderChest ? 'needs_silk_touch' : 'pickaxe_tier' };
}

const HEALING_PRIORITY_FOODS = new Set(['enchanted_golden_apple', 'golden_apple']);

export function chooseFood<T extends FoodItemLike>(
  items: readonly T[],
  foods: Record<string, FoodDefLike | undefined> | null | undefined,
  { item, safeOnly = true, preferHealing = false }: ChooseFoodOptions = {},
): T | null {
  if (item) return items.find((i) => i.name === item && Boolean(foods?.[item]) && (!safeOnly || !RISKY_FOODS.has(item))) ?? null;
  return items
    .filter((i) => Boolean(foods?.[i.name]) && (!safeOnly || !RISKY_FOODS.has(i.name)))
    .sort((a, b) =>
      (preferHealing ? Number(HEALING_PRIORITY_FOODS.has(b.name)) - Number(HEALING_PRIORITY_FOODS.has(a.name)) : 0) ||
      Number(RISKY_FOODS.has(a.name)) - Number(RISKY_FOODS.has(b.name)) ||
      (foods?.[b.name]?.foodPoints ?? 0) - (foods?.[a.name]?.foodPoints ?? 0) ||
      steady(a, b)
    )[0] ?? null;
}

export function scoreThreat(
  entity: ThreatScoreEntityLike,
  definitions: Record<string, EntityDefinitionLike | undefined> = {},
  related = entity.related === true,
): number {
  if (related) return 3;
  if (entity.type === 'hostile' || (entity.name ? definitions[entity.name]?.type === 'hostile' : false)) return 2;
  return entity.type === 'player' ? 1 : 0;
}
