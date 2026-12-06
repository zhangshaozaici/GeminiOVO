/**
 * Pure ESM MC 1.20.1 smelting compatibility and input -> output catalog.
 * Zero external or workspace dependencies so runner preloads can inline it on demand for produce.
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
const kv = (s: string): Record<string, string> => Object.fromEntries(pairs(s));
const hasOwn = Object.hasOwn;

const SMELT_DYE_COLORS = w('white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black');
const SMELT_ORE_SPECS = pairs('iron:raw_iron:1 gold:raw_gold:1 copper:raw_copper:1 coal:coal:0 diamond:diamond:0 emerald:emerald:0 lapis:lapis_lazuli:1 redstone:redstone:0')
  .map(([f, d, r]) => [f, d, `${f}_ore`, `deepslate_${f}_ore`, r === '1'] as const);

/**
 * Compatible smelting stations per recipe category in MC 1.20.1.
 */
export const SMELT_COMPATIBILITY = deepFreezeObj({
  ore: ['blast_furnace', 'furnace'],
  food: ['smoker', 'furnace'],
  general: ['furnace'],
});

const ORE_SMELT_ITEMS = new Set([
  ...SMELT_ORE_SPECS.flatMap(([f, d, o, de, raw]) =>
    f === 'gold' ? [d, 'gold_ingot', 'gold_nugget', o, de, 'nether_gold_ore']
      : raw && f !== 'lapis' ? [d, `${f}_ingot`, ...(f === 'iron' ? ['iron_nugget'] : []), o, de]
      : [d, o, de]
  ),
  'nether_quartz_ore', 'quartz', 'ancient_debris', 'netherite_scrap',
]);

const FOOD_SMELT_PAIRS = pairs('beef:cooked_beef porkchop:cooked_porkchop mutton:cooked_mutton chicken:cooked_chicken rabbit:cooked_rabbit cod:cooked_cod salmon:cooked_salmon potato:baked_potato kelp:dried_kelp');
const FOOD_SMELT_ITEMS = new Set(FOOD_SMELT_PAIRS.flat());

const CHARCOAL_SMELT_ENTRIES = Object.fromEntries(
  w('oak spruce birch jungle acacia dark_oak mangrove cherry').flatMap((wood) => [
    [`${wood}_log`, 'charcoal'], [`stripped_${wood}_log`, 'charcoal'],
    [`${wood}_wood`, 'charcoal'], [`stripped_${wood}_wood`, 'charcoal'],
  ])
);
const GLAZED_TERRACOTTA_SMELT_ENTRIES = Object.fromEntries(
  SMELT_DYE_COLORS.map((c) => [`${c}_terracotta`, `${c}_glazed_terracotta`])
);
const GEAR_SMELT_ENTRIES = Object.fromEntries([
  ...w('sword pickaxe axe shovel hoe helmet chestplate leggings boots horse_armor').flatMap((t) => [[`iron_${t}`, 'iron_nugget'], [`golden_${t}`, 'gold_nugget']]),
  ...w('helmet chestplate leggings boots').map((a) => [`chainmail_${a}`, 'iron_nugget']),
]);
const ORE_SMELT_ENTRIES = Object.fromEntries([
  ...SMELT_ORE_SPECS.flatMap(([f, d, o, de, raw]) => {
    const out = raw && f !== 'lapis' ? `${f}_ingot` : d;
    const list: Array<[string, string]> = [[o, out], [de, out]];
    if (raw && f !== 'lapis') list.unshift([d, out]);
    if (f === 'gold') list.push(['nether_gold_ore', 'gold_ingot']);
    return list;
  }),
  ['nether_quartz_ore', 'quartz'], ['ancient_debris', 'netherite_scrap'],
]);

/**
 * Comprehensive vanilla MC 1.20.1 smelting input -> output registry map.
 */
export const SMELT_OUTPUT_FOR_INPUT: Readonly<Record<string, string>> = Object.freeze({
  ...ORE_SMELT_ENTRIES,
  ...Object.fromEntries(FOOD_SMELT_PAIRS),
  ...kv('cobblestone:stone stone:smooth_stone cobbled_deepslate:deepslate sand:glass red_sand:glass clay_ball:brick clay:terracotta netherrack:nether_brick stone_bricks:cracked_stone_bricks nether_bricks:cracked_nether_bricks deepslate_bricks:cracked_deepslate_bricks deepslate_tiles:cracked_deepslate_tiles polished_blackstone_bricks:cracked_polished_blackstone_bricks wet_sponge:sponge cactus:green_dye sea_pickle:lime_dye chorus_fruit:popped_chorus_fruit sandstone:smooth_sandstone red_sandstone:smooth_red_sandstone quartz_block:smooth_quartz basalt:smooth_basalt'),
  ...GEAR_SMELT_ENTRIES,
  ...CHARCOAL_SMELT_ENTRIES,
  ...GLAZED_TERRACOTTA_SMELT_ENTRIES,
});

/**
 * Complete set of known vanilla MC 1.20.1 smelting output registry names.
 */
export const KNOWN_SMELT_OUTPUTS: ReadonlySet<string> = Object.freeze(new Set(Object.values(SMELT_OUTPUT_FOR_INPUT)));

export function smeltCategoryFor(inputOrOutput: unknown): 'ore' | 'food' | 'general' {
  const clean = stripNamespace(inputOrOutput);
  if (ORE_SMELT_ITEMS.has(clean) || clean.endsWith('_ore')) return 'ore';
  const out = hasOwn(SMELT_OUTPUT_FOR_INPUT, clean) ? SMELT_OUTPUT_FOR_INPUT[clean] : null;
  if (out === 'iron_nugget' || out === 'gold_nugget') return 'ore';
  if (FOOD_SMELT_ITEMS.has(clean)) return 'food';
  return 'general';
}

export function compatibleFurnacesFor(inputOrOutput: unknown): readonly string[] {
  return SMELT_COMPATIBILITY[smeltCategoryFor(inputOrOutput)];
}

export function expectedSmeltOutputFor(inputName: unknown): string | null {
  const clean = stripNamespace(inputName);
  if (!clean) return null;
  if (hasOwn(SMELT_OUTPUT_FOR_INPUT, clean)) return SMELT_OUTPUT_FOR_INPUT[clean];
  if (!clean.startsWith('crimson_') && !clean.startsWith('warped_') && !clean.startsWith('stripped_crimson_') && !clean.startsWith('stripped_warped_') && (clean.endsWith('_log') || clean.endsWith('_wood'))) {
    return 'charcoal';
  }
  return null;
}
