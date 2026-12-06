/**
 * Pure ESM block-match, harvest-product, and display-family catalogs for MC 1.20.1.
 * Zero external or workspace dependencies so runner preloads can inline it on demand for
 * survey and gather without duplicating item-catalog, smelting, or zh-CN locale tables.
 */

function stripNamespace(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

function deepFreezeObj<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) deepFreezeObj(val);
  }
  return obj;
}

const w = (s: string): string[] => s.trim().split(/\s+/);
const pairs = (s: string): string[][] => w(s).map((p) => p.split(':'));
const listMap = (s: string): Record<string, string[]> =>
  Object.fromEntries(pairs(s).map(([k, v]) => [k, v.split(',')]));
const hasOwn = Object.hasOwn;

const LOG_FAMILIES = w('oak_log spruce_log birch_log jungle_log acacia_log dark_oak_log mangrove_log cherry_log crimson_stem warped_stem bamboo_block');
const ORE_MATCH_FAMILIES = pairs('iron:raw_iron:1 gold:raw_gold:1 copper:raw_copper:1 coal:coal:0 diamond:diamond:0 emerald:emerald:0 lapis:lapis_lazuli:1 redstone:redstone:0')
  .map(([f, d, r]) => [f, d, `${f}_ore`, `deepslate_${f}_ore`, r === '1'] as const);

const GROUP_TAG_ENTRIES = pairs('#logs:#logs logs:#logs wood:#logs #ores:#ores ores:#ores ore:#ores #stations:#stations stations:#stations #fluids:#fluids fluids:#fluids #beds:#beds beds:#beds');
const GROUP_TAG_ALIAS_SET = new Set(GROUP_TAG_ENTRIES.map(([k]) => k));

/**
 * Single-source query/target/shorthand -> matching block names or #tags.
 */
export const BLOCK_MATCH_GROUPS: Readonly<Record<string, readonly string[]>> = deepFreezeObj((() => {
  const map = listMap(
    'quartz:nether_quartz_ore nether_quartz_ore:nether_quartz_ore ancient_debris:ancient_debris netherite_scrap:ancient_debris cobblestone:stone,cobblestone stone:stone,cobblestone cobbled_deepslate:deepslate,cobbled_deepslate deepslate:deepslate,cobbled_deepslate clay_ball:clay clay:clay flint:gravel gravel:gravel glowstone_dust:glowstone glowstone:glowstone obsidian:obsidian nether_gold_ore:nether_gold_ore gold_nugget:nether_gold_ore wheat_seeds:grass,tall_grass,fern,large_fern grass:grass,tall_grass tall_grass:tall_grass,grass sugar_cane:sugar_cane melon_slice:melon melon:melon'
  );
  for (const [family, drop, ore, deepOre] of ORE_MATCH_FAMILIES) {
    const pair = family === 'gold' ? ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'] : [ore, deepOre];
    map[family] = pair;
    map[drop] = pair;
    map[ore] = [ore, deepOre];
    map[deepOre] = [deepOre, ore];
  }
  for (const log of LOG_FAMILIES) map[log] = [log, `stripped_${log}`];
  for (const [alias, tag] of GROUP_TAG_ENTRIES) map[alias] = [tag];
  return map;
})());

function resolveMapped(table: Readonly<Record<string, readonly string[]>>, input: unknown, skipTags: boolean): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of (Array.isArray(input) ? input : [input])) {
    const clean = stripNamespace(entry);
    if (!clean || hasOwn(Object.prototype, clean)) continue;
    if (skipTags && (clean.startsWith('#') || GROUP_TAG_ALIAS_SET.has(clean))) continue;
    for (const v of (hasOwn(table, clean) ? table[clean] : [clean])) {
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  }
  return out;
}

export function resolveBlockMatchNames(name: unknown): string[] {
  return resolveMapped(BLOCK_MATCH_GROUPS, name, false);
}

/**
 * Natural block or shorthand -> valid harvested drop item(s) without conflating ore vs nugget vs ingot.
 */
export const HARVEST_PRODUCT_MAP: Readonly<Record<string, readonly string[]>> = deepFreezeObj((() => {
  const map = listMap(
    'nether_quartz_ore:quartz,nether_quartz_ore ancient_debris:netherite_scrap,ancient_debris netherite_scrap:ancient_debris,netherite_scrap stone:cobblestone,stone deepslate:cobbled_deepslate,deepslate clay:clay_ball,clay gravel:flint,gravel glowstone:glowstone_dust,glowstone nether_gold_ore:gold_nugget,nether_gold_ore grass:wheat_seeds tall_grass:wheat_seeds fern:wheat_seeds large_fern:wheat_seeds sugar_cane:sugar_cane melon:melon_slice,melon'
  );
  for (const [family, drop, ore, deepOre, hasShorthand] of ORE_MATCH_FAMILIES) {
    map[ore] = [drop, ore, deepOre];
    map[deepOre] = [drop, deepOre, ore];
    if (hasShorthand) {
      map[family] = family === 'gold'
        ? ['raw_gold', 'gold_nugget', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore']
        : [drop, ore, deepOre];
    }
  }
  for (const log of LOG_FAMILIES) map[log] = [log, `stripped_${log}`];
  return map;
})());

export function resolveHarvestProducts(nameOrList: unknown): string[] {
  return resolveMapped(HARVEST_PRODUCT_MAP, nameOrList, true);
}

/**
 * Mineral/material family mapping for reporting/survey display only (never for harvest crediting).
 */
export const DISPLAY_FAMILY_MAP: Readonly<Record<string, string>> = deepFreezeObj((() => {
  const map: Record<string, string> = { iron: 'iron', gold: 'gold', copper: 'copper', lapis: 'lapis' };
  for (const [family, drop, ore, deepOre, hasRaw] of ORE_MATCH_FAMILIES) {
    const items = family === 'gold'
      ? [drop, 'gold_ingot', 'gold_nugget', ore, deepOre, 'nether_gold_ore', 'gold_block', 'raw_gold_block']
      : hasRaw && family !== 'lapis'
        ? [drop, `${family}_ingot`, ...(family === 'iron' ? ['iron_nugget'] : []), ore, deepOre, `${family}_block`, `raw_${family}_block`]
        : [drop, ore, deepOre, `${family}_block`];
    for (const item of items) map[item] = family;
  }
  for (const [family, list] of pairs('quartz:quartz,nether_quartz_ore,quartz_block netherite:ancient_debris,netherite_scrap,netherite_ingot,netherite_block stone:stone,cobblestone,deepslate,cobbled_deepslate clay:clay,clay_ball gravel:gravel,flint glowstone:glowstone,glowstone_dust obsidian:obsidian,crying_obsidian')) {
    for (const item of list.split(',')) map[item] = family;
  }
  for (const log of LOG_FAMILIES) {
    map[log] = 'wood';
    map[`stripped_${log}`] = 'wood';
  }
  return map;
})());

export function resolveDisplayFamily(name: unknown): string | null {
  const clean = stripNamespace(name);
  return clean && hasOwn(DISPLAY_FAMILY_MAP, clean) ? DISPLAY_FAMILY_MAP[clean] : null;
}
