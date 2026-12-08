/**
 * Pure ESM survival domain catalogs and lookup helpers for MC 1.20.1.
 * Zero external or workspace module dependencies so runner preloads can inline/serialize it directly.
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

function freezeSet<T = string>(values: Iterable<T>): ReadonlySet<T> {
  const readOnly = () => { throw new TypeError('Catalog set is read-only.'); };
  return Object.freeze(Object.defineProperties(new Set(values), {
    add: { value: readOnly }, delete: { value: readOnly }, clear: { value: readOnly },
  }));
}

const w = (s: string): string[] => s.trim().split(/\s+/);
const pairs = (s: string): string[][] => w(s).map((p) => p.split(':'));
const hasOwn = Object.hasOwn;

const BED_COLORS = w('white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black');
const ORE_TIER_SPECS: Array<[string, string, string, string, boolean, number]> = pairs('iron:raw_iron:1:2 gold:raw_gold:1:3 copper:raw_copper:1:2 coal:coal:0:1 diamond:diamond:0:3 emerald:emerald:0:3 lapis:lapis_lazuli:1:2 redstone:redstone:0:3')
  .map(([f, d, r, t]) => [f, d, `${f}_ore`, `deepslate_${f}_ore`, r === '1', Number(t)]);

/**
 * All 16 vanilla Minecraft 1.20.1 bed block registry names.
 */
export const ALL_BED_BLOCKS: readonly string[] = Object.freeze(BED_COLORS.map((c) => `${c}_bed`));

/**
 * Harvest tiers matching MC 1.20.1 pickaxe harvestability.
 */
export const PICKAXE_TIERS: Readonly<Record<string, number>> = Object.freeze({
  wooden_pickaxe: 1, golden_pickaxe: 1, stone_pickaxe: 2,
  iron_pickaxe: 3, diamond_pickaxe: 4, netherite_pickaxe: 5,
});

export const TIER_TO_PICKAXE: Readonly<Record<number, string>> = Object.freeze({
  1: 'wooden_pickaxe', 2: 'stone_pickaxe', 3: 'iron_pickaxe', 4: 'diamond_pickaxe', 5: 'netherite_pickaxe',
});

/**
 * Minimum pickaxe tier required to harvest block drops in MC 1.20.1.
 */
export const BLOCK_REQUIRED_TIER: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries([
  ...ORE_TIER_SPECS.flatMap(([, , o, de, , t]) => [[o, t], [de, t]]),
  ...([
    [1, w('stone cobblestone mossy_cobblestone deepslate cobbled_deepslate nether_quartz_ore nether_gold_ore netherrack basalt polished_basalt smooth_basalt blackstone polished_blackstone gilded_blackstone end_stone sandstone red_sandstone stone_bricks deepslate_bricks deepslate_tiles andesite diorite granite tuff calcite dripstone_block coal_block quartz_block redstone_block furnace blast_furnace smoker stonecutter anvil chipped_anvil damaged_anvil enchanting_table ender_chest')],
    [2, w('iron_block raw_iron_block copper_block raw_copper_block cut_copper exposed_copper weathered_copper oxidized_copper waxed_copper_block lightning_rod lapis_block')],
    [3, w('gold_block raw_gold_block diamond_block emerald_block')],
    [4, w('obsidian crying_obsidian ancient_debris netherite_block respawn_anchor')],
  ] as Array<[number, string[]]>).flatMap(([tier, blocks]) => blocks.map((b) => [b, tier])),
]));

export function pickaxeTier(name: unknown): number {
  const clean = stripNamespace(name);
  return hasOwn(PICKAXE_TIERS, clean) ? PICKAXE_TIERS[clean] : 0;
}

export function requiredPickaxeTier(blockName: unknown): number {
  const clean = stripNamespace(blockName);
  if (clean === '#ores') return 1;
  return hasOwn(BLOCK_REQUIRED_TIER, clean) ? BLOCK_REQUIRED_TIER[clean] : 0;
}

const TOOL_MAT_TIERS: Readonly<Record<string, number>> = Object.freeze({ wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 });
const TIER_MAT = ['', 'wooden', 'stone', 'iron', 'diamond', 'netherite'];
const SHOVEL_EXACT = new Set(w('dirt grass_block coarse_dirt rooted_dirt podzol mycelium mud sand red_sand gravel clay soul_sand soul_soil snow snow_block dirt_path farmland'));
const AXE_EXACT = new Set(w('bamboo_block crafting_table chest trapped_chest barrel bookshelf melon pumpkin carved_pumpkin jack_o_lantern composter lectern loom cartography_table fletching_table smithing_table'));
export function preferredToolKind(blockName: unknown): 'pickaxe' | 'axe' | 'shovel' | null {
  const c = stripNamespace(blockName);
  if (!c) return null;
  if (requiredPickaxeTier(c) > 0 || c.endsWith('_ore')) return 'pickaxe';
  if (c === '#logs' || AXE_EXACT.has(c) || /_(?:log|wood|stem|hyphae|planks|fence|fence_gate)$/.test(c)) return 'axe';
  return SHOVEL_EXACT.has(c) || c.endsWith('_concrete_powder') ? 'shovel' : null;
}
export function toolKindTier(name: unknown, kind: 'pickaxe' | 'axe' | 'shovel'): number {
  const c = stripNamespace(name), suf = `_${kind}`;
  if (!c.endsWith(suf)) return 0;
  const mat = c.slice(0, -suf.length);
  return hasOwn(TOOL_MAT_TIERS, mat) ? TOOL_MAT_TIERS[mat] : 0;
}
export function tierToTool(tier: number, kind: 'pickaxe' | 'axe' | 'shovel' = 'pickaxe'): string {
  return `${TIER_MAT[Math.max(1, Math.min(5, Math.floor(Number(tier) || 1)))]}_${kind}`;
}

const ARMOR_RANKS = { leather: 1, golden: 2, chainmail: 3, iron: 4, diamond: 5, netherite: 6 };

/**
 * Per-slot armor ranking for MC 1.20.1 armor pieces.
 */
export const ARMOR_SLOT_RANK: Readonly<Record<string, Readonly<Record<string, number>>>> = deepFreezeObj(
  Object.fromEntries(
    pairs('head:helmet torso:chestplate legs:leggings feet:boots').map(([slot, suf]) => {
      const entries = Object.entries(ARMOR_RANKS).map(([mat, rank]) => [`${mat}_${suf}`, rank]);
      if (slot === 'head') entries.splice(3, 0, ['turtle_helmet', 3]);
      return [slot, Object.fromEntries(entries)];
    })
  )
);

export function armorSlotFor(name: unknown): 'head' | 'torso' | 'legs' | 'feet' | null {
  const clean = stripNamespace(name);
  if (!clean) return null;
  for (const slot of ['head', 'torso', 'legs', 'feet'] as const) {
    if (hasOwn(ARMOR_SLOT_RANK[slot], clean)) return slot;
  }
  return null;
}

export function armorRank(name: unknown): number {
  const clean = stripNamespace(name);
  const slot = armorSlotFor(clean);
  return slot ? ARMOR_SLOT_RANK[slot][clean] : 0;
}

/**
 * Melee weapon DPS scores matching `src/body/combat/melee.js` (`baseDamage / periodS`).
 */
export const WEAPON_RANK: Readonly<Record<string, number>> = Object.freeze({
  netherite_sword: 12.8, diamond_sword: 11.2, netherite_axe: 10, iron_sword: 9.6,
  trident: 9.47, diamond_axe: 9, stone_sword: 8, iron_axe: 7.83, stone_axe: 7.2,
  golden_axe: 7, wooden_sword: 6.4, golden_sword: 6.4, wooden_axe: 5.6,
});

export function weaponRank(name: unknown): number {
  const clean = stripNamespace(name);
  return hasOwn(WEAPON_RANK, clean) ? WEAPON_RANK[clean] : 0;
}

const NON_STACKABLE_EXACT = new Set([
  ...w('turtle_helmet elytra shield bow crossbow trident shears flint_and_steel fishing_rod carrot_on_a_stick warped_fungus_on_a_stick brush spyglass totem_of_undying potion splash_potion lingering_potion shulker_box enchanted_book writable_book mushroom_stew rabbit_stew beetroot_soup suspicious_stew cake saddle minecart goat_horn bundle knowledge_book debug_stick decorated_pot'),
  ...w('water lava powder_snow milk cod salmon tropical_fish pufferfish axolotl tadpole').map((x) => `${x}_bucket`),
  ...w('chest furnace tnt hopper command_block').map((x) => `${x}_minecart`),
]);
const NON_STACKABLE_SUFFIX_RE = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|bed|boat|chest_boat|raft|chest_raft|horse_armor|shulker_box|banner_pattern)$/;

const STACK_16_EXACT = new Set(w('ender_pearl egg snowball bucket honey_bottle armor_stand written_book'));
const STACK_16_SUFFIX_RE = /_(?:sign|hanging_sign|banner)$/;

export function isNonStackableItem(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && (NON_STACKABLE_EXACT.has(clean) || NON_STACKABLE_SUFFIX_RE.test(clean) || clean.startsWith('music_disc_')));
}

export function maxStackSizeFor(name: unknown): number {
  const clean = stripNamespace(name);
  if (!clean) return 64;
  if (isNonStackableItem(clean)) return 1;
  if (STACK_16_EXACT.has(clean) || STACK_16_SUFFIX_RE.test(clean)) return 16;
  return 64;
}

export const DEFAULT_ENCHANT_WEIGHTS: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries(
  pairs('mending:30 silk_touch:28 fortune:26 looting:24 infinity:24 sharpness:14 smite:10 bane_of_arthropods:6 power:14 efficiency:12 protection:12 blast_protection:8 fire_protection:8 projectile_protection:8 unbreaking:10 feather_falling:10 respiration:10 aqua_affinity:10 depth_strider:10 frost_walker:6 soul_speed:6 swift_sneak:8 fire_aspect:8 flame:8 punch:6 knockback:4 quick_charge:12 multishot:16 piercing:10 sweeping:10 thorns:6 binding_curse:-40 vanishing_curse:-20').map(([k, v]) => [k, Number(v)])
));
export const SAFE_FOODS_RANKED = Object.freeze(w('cooked_beef cooked_porkchop cooked_mutton cooked_salmon cooked_cod cooked_chicken cooked_rabbit bread baked_potato golden_carrot pumpkin_pie rabbit_stew mushroom_stew beetroot_soup honey_bottle apple carrot melon_slice sweet_berries glow_berries beetroot dried_kelp cookie potato golden_apple enchanted_golden_apple'));
export const KNOWN_SAFE_FOODS = freezeSet(SAFE_FOODS_RANKED);
export function isSafeFood(name: unknown): boolean { const c = stripNamespace(name); return Boolean(c && KNOWN_SAFE_FOODS.has(c)); }
export const MINERAL_CATEGORY_ITEMS: Readonly<Record<string, readonly string[]>> = deepFreezeObj(
  Object.fromEntries(ORE_TIER_SPECS.map(([f, d, o, de, r]) => [
    f,
    f === 'gold' ? [d, 'gold_ingot', 'gold_nugget', o, de, 'nether_gold_ore', 'gold_block', 'raw_gold_block']
      : r && f !== 'lapis' ? [d, `${f}_ingot`, ...(f === 'iron' ? ['iron_nugget'] : []), o, de, `${f}_block`, `raw_${f}_block`]
      : [d, o, de, `${f}_block`],
  ]))
);
const PROTECTED_GEAR_SUFFIX_RE = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|shulker_box|bed|smithing_template|horse_armor)$/;
export const PROTECTED_GEAR_ITEMS: ReadonlySet<string> = freezeSet(w(
  'shield bow crossbow trident shears flint_and_steel fishing_rod turtle_helmet elytra totem_of_undying spyglass compass recovery_compass clock shulker_box enchanted_book diamond diamond_block emerald emerald_block netherite_ingot netherite_scrap netherite_block ancient_debris ender_pearl ender_eye blaze_rod blaze_powder nether_star beacon dragon_egg ender_chest enchanting_table anvil crafting_table furnace blast_furnace smoker golden_apple enchanted_golden_apple saddle name_tag heart_of_the_sea nautilus_shell echo_shard'
));
export function isProtectedGearItem(name: unknown): boolean { const c = stripNamespace(name); return Boolean(c && (PROTECTED_GEAR_ITEMS.has(c) || PROTECTED_GEAR_SUFFIX_RE.test(c))); }

const HIGH_VALUE_EXACT = new Set([
  ...SAFE_FOODS_RANKED,
  ...Object.values(MINERAL_CATEGORY_ITEMS).flat(),
  ...PROTECTED_GEAR_ITEMS,
  ...w('bucket torch soul_torch arrow spectral_arrow tipped_arrow charcoal quartz quartz_block amethyst_shard obsidian crying_obsidian flint bamboo_block stripped_bamboo_block chest trapped_chest barrel chipped_anvil damaged_anvil smithing_table stonecutter grindstone loom cartography_table brewing_stand composter lectern cauldron hopper beef chicken cod mutton porkchop rabbit salmon'),
]);

const HIGH_VALUE_SUFFIX_RE = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|horse_armor|shulker_box|smithing_template|bed|ore|ingot|log|stem|planks|bucket)$/;

export function isHighValueDrop(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && (HIGH_VALUE_EXACT.has(clean) || HIGH_VALUE_SUFFIX_RE.test(clean)));
}

/**
 * Exact vanilla furnace smelt counts per fuel item.
 */
export const FUEL_ITEMS_PER_UNIT: Readonly<Record<string, number>> = Object.freeze({
  lava_bucket: 100, coal_block: 80, dried_kelp_block: 20, blaze_rod: 12,
  coal: 8, charcoal: 8, stick: 0.5, scaffolding: 0.25, bamboo: 0.25, bowl: 0.5,
  ...Object.fromEntries(w('crafting_table chest trapped_chest barrel lectern bookshelf chiseled_bookshelf jukebox note_block loom composter cartography_table fletching_table smithing_table daylight_detector ladder bow crossbow fishing_rod bamboo_block stripped_bamboo_block').map((x) => [x, 1.5])),
});

const WOOD_FUEL_1_5_RE = /^(?:wooden_|.*_(?:planks|log|wood|hyphae|boat|chest_boat|raft|chest_raft|fence|fence_gate|stairs|door|trapdoor|pressure_plate|sign|hanging_sign)$)/;
const WOOD_FUEL_0_5_RE = /_(?:sapling|button)$/;

export function fuelUnitsFor(name: unknown): number {
  const clean = stripNamespace(name);
  if (!clean) return 0;
  if (hasOwn(FUEL_ITEMS_PER_UNIT, clean)) return FUEL_ITEMS_PER_UNIT[clean];
  if (clean.endsWith('_slab') && !/(?:stone|brick|quartz|copper|sandstone|prismarine|purpur|blackstone|basalt|deepslate|andesite|diorite|granite|tuff|mud|cut|smooth)_slab$/.test(clean)) return 0.75;
  if (WOOD_FUEL_1_5_RE.test(clean)) return 1.5;
  if (WOOD_FUEL_0_5_RE.test(clean) || clean === 'azalea' || clean === 'flowering_azalea' || clean === 'mangrove_propagule') return 0.5;
  if (clean.endsWith('_wool')) return 0.5;
  if (clean.endsWith('_carpet')) return 0.335;
  return 0;
}

export function isFuelItem(name: unknown): boolean {
  return fuelUnitsFor(name) > 0;
}

const ORE_HARVEST_ITEMS = new Set(w('raw_iron raw_gold gold_nugget raw_copper diamond coal redstone lapis_lazuli emerald quartz ancient_debris netherite_scrap'));

export function isLogItemName(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && (clean.endsWith('_log') || clean.endsWith('_stem') || clean === 'bamboo_block' || clean === 'stripped_bamboo_block'));
}

export function isWildTreeLogName(name: unknown): boolean {
  const clean = stripNamespace(name);
  if (!clean || clean.startsWith('stripped_')) return false;
  return clean.endsWith('_log') || clean.endsWith('_stem') || clean === 'bamboo_block';
}

export const SILK_TOUCH_REQUIRED_BLOCKS: ReadonlySet<string> = Object.freeze(new Set(w(
  'ender_chest bee_nest beehive glass tinted_glass glass_pane ice packed_ice blue_ice turtle_egg'
)));

export const SILK_TOUCH_PREFERRED_BLOCKS: ReadonlySet<string> = Object.freeze(new Set([
  ...SILK_TOUCH_REQUIRED_BLOCKS,
  ...w('sculk_sensor calibrated_sculk_sensor sculk_shrieker sculk_catalyst bookshelf chiseled_bookshelf gilded_blackstone sea_lantern glowstone melon grass_block mycelium podzol'),
]));

export const FORTUNE_BENEFIT_BLOCKS: ReadonlySet<string> = Object.freeze(new Set([
  ...ORE_TIER_SPECS.flatMap(([, , o, de]) => [o, de]),
  ...w('nether_quartz_ore nether_gold_ore amethyst_cluster glowstone'),
]));

export function prefersSilkTouch(name: unknown): boolean {
  const clean = stripNamespace(name);
  if (!clean) return false;
  return SILK_TOUCH_PREFERRED_BLOCKS.has(clean) || clean.endsWith('_stained_glass') || clean.endsWith('_stained_glass_pane');
}

export function benefitsFromFortune(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && FORTUNE_BENEFIT_BLOCKS.has(clean));
}

export function isOreItemName(name: unknown): boolean {
  const clean = stripNamespace(name);
  return Boolean(clean && (ORE_HARVEST_ITEMS.has(clean) || clean.endsWith('_ore')));
}
