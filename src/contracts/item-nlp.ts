import { MINERAL_CATEGORY_ITEMS } from './item-catalog.js';
import { RESOURCE_CATEGORY_LABELS_ZH } from './locale/zh-CN.js';

function stripNamespace(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

const MINERAL_CATEGORY_SETS: Record<string, Set<string>> = Object.freeze(
  Object.fromEntries(Object.entries(MINERAL_CATEGORY_ITEMS).map(([k, list]) => [k, new Set(list)]))
);
const TOOL_OR_ARMOR_QUERY_RE = /镐|剑|斧|锹|铲|锄|头盔|胸甲|护腿|靴子|装备|工具|武器|\b(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots|tool|weapon)\b/i;

const TOOL_EXTRA_ITEMS = new Set(['shears', 'flint_and_steel', 'fishing_rod', 'compass', 'clock', 'spyglass', 'brush']);
const WEAPON_EXTRA_ITEMS = new Set(['bow', 'crossbow', 'trident', 'shield']);
const FURNACE_ITEMS = new Set(['furnace', 'blast_furnace', 'smoker']);

export function isToolItem(itemName: unknown): boolean {
  const clean = stripNamespace(itemName);
  if (!clean) return false;
  return /_(?:pickaxe|axe|shovel|hoe)$/.test(clean) || TOOL_EXTRA_ITEMS.has(clean);
}

export function isWeaponItem(itemName: unknown): boolean {
  const clean = stripNamespace(itemName);
  if (!clean) return false;
  return clean.endsWith('_sword') || WEAPON_EXTRA_ITEMS.has(clean);
}

export function isFurnaceItem(itemName: unknown): boolean {
  const clean = stripNamespace(itemName);
  return FURNACE_ITEMS.has(clean);
}

interface ResourceCategoryRule {
  label: string;
  re: RegExp;
  match: (n: string) => boolean;
}

const RESOURCE_CATEGORY_RULES: readonly ResourceCategoryRule[] = [
  { label: RESOURCE_CATEGORY_LABELS_ZH.emerald, re: /绿宝石|\bemerald\b/i, match: (n) => MINERAL_CATEGORY_SETS.emerald.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.lapis, re: /青金石|\blapis(?:_lazuli)?\b/i, match: (n) => MINERAL_CATEGORY_SETS.lapis.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.diamond, re: /钻石|\bdiamond\b/i, match: (n) => MINERAL_CATEGORY_SETS.diamond.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.redstone, re: /红石|\bredstone\b/i, match: (n) => MINERAL_CATEGORY_SETS.redstone.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.charcoal, re: /木炭|\bcharcoal\b/i, match: (n) => n === 'charcoal' },
  { label: RESOURCE_CATEGORY_LABELS_ZH.coal, re: /煤炭|煤矿|\bcoal\b/i, match: (n) => MINERAL_CATEGORY_SETS.coal.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.iron, re: /铁矿|粗铁|铁锭|铁块|\biron\b|(?<![a-z])铁(?![砧桶镐剑斧锹铲锄盔甲靴])/i, match: (n) => MINERAL_CATEGORY_SETS.iron.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.gold, re: /金矿|黄金|粗金|金锭|金粒|金块|\bgold\b|(?<![青合])金(?![苹果胡萝卜镐剑斧锹铲锄盔甲靴])/i, match: (n) => MINERAL_CATEGORY_SETS.gold.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.copper, re: /铜矿|粗铜|铜锭|铜块|\bcopper\b/i, match: (n) => MINERAL_CATEGORY_SETS.copper.has(n) },
  { label: RESOURCE_CATEGORY_LABELS_ZH.stone, re: /圆石|石头|石料|\bcobblestone\b|\bstone\b/i, match: (n) => n === 'cobblestone' || n === 'stone' || n === 'cobbled_deepslate' || n === 'deepslate' },
  { label: RESOURCE_CATEGORY_LABELS_ZH.wood, re: /原木|木头|木材|\blogs?\b|\bwood\b/i, match: (n) => /_(?:log|stem|planks|wood|hyphae)$/.test(n) || n === 'bamboo_block' || n === 'stripped_bamboo_block' },
  { label: RESOURCE_CATEGORY_LABELS_ZH.torch, re: /火把|\btorch\b/i, match: (n) => n === 'torch' || n === 'soul_torch' },
];

function findResourceCategoryRule(queryText: unknown): ResourceCategoryRule | null {
  const query = String(queryText ?? '').trim();
  if (!query || TOOL_OR_ARMOR_QUERY_RE.test(query)) return null;
  for (const rule of RESOURCE_CATEGORY_RULES) if (rule.re.test(query)) return rule;
  return null;
}

export function matchResourceCategoryLabel(queryText: unknown): string | null {
  return findResourceCategoryRule(queryText)?.label ?? null;
}

export function matchResourceCategory(queryText: unknown, itemName: unknown): boolean {
  const cleanItem = stripNamespace(itemName);
  if (!cleanItem) return false;
  const rule = findResourceCategoryRule(queryText);
  return rule ? rule.match(cleanItem) : false;
}
