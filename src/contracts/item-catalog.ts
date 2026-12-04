/**
 * Pure ESM survival domain catalogs and lookup helpers for MC 1.20.1.
 * Zero external or workspace module dependencies so runner preloads can inline/serialize it directly.
 */

function stripNamespace(name: any) {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

function deepFreezeObj(obj: any) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj)) deepFreezeObj(val);
  }
  return obj;
}

function freezeSet(values: any) {
  const readOnly = () => { throw new TypeError('Catalog set is read-only.'); };
  return Object.freeze(Object.defineProperties(new Set(values), {
    add: { value: readOnly }, delete: { value: readOnly }, clear: { value: readOnly },
  }));
}

const w = (s: any): string[] => s.trim().split(/\s+/);
const pairs = (s: any): string[][] => w(s).map((p: any) => p.split(':'));
const kv = (s: any): Record<string, string> => Object.fromEntries(pairs(s));
const hasOwn = Object.hasOwn;

const DYE_COLORS = w('white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black');
const WOOD_LOGS = w('oak_log spruce_log birch_log jungle_log acacia_log dark_oak_log mangrove_log cherry_log crimson_stem warped_stem bamboo_block');
const ORE_SPECS: Array<[string, string, string, string, boolean, number]> = pairs('iron:raw_iron:1:2 gold:raw_gold:1:3 copper:raw_copper:1:2 coal:coal:0:1 diamond:diamond:0:3 emerald:emerald:0:3 lapis:lapis_lazuli:1:2 redstone:redstone:0:3')
  .map(([f, d, r, t]) => [f, d, `${f}_ore`, `deepslate_${f}_ore`, r === '1', Number(t)]);

/**
 * All 16 vanilla Minecraft 1.20.1 bed block registry names.
 */
export const ALL_BED_BLOCKS = Object.freeze(DYE_COLORS.map((c: any) => `${c}_bed`));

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
  ...ORE_SPECS.flatMap(([, , o, de, , t]) => [[o, t], [de, t]]),
  ...([
    [1, w('stone cobblestone mossy_cobblestone deepslate cobbled_deepslate nether_quartz_ore nether_gold_ore netherrack basalt polished_basalt smooth_basalt blackstone polished_blackstone gilded_blackstone end_stone sandstone red_sandstone stone_bricks deepslate_bricks deepslate_tiles andesite diorite granite tuff calcite dripstone_block coal_block quartz_block redstone_block furnace blast_furnace smoker stonecutter anvil chipped_anvil damaged_anvil enchanting_table ender_chest')],
    [2, w('iron_block raw_iron_block copper_block raw_copper_block cut_copper exposed_copper weathered_copper oxidized_copper waxed_copper_block lightning_rod lapis_block')],
    [3, w('gold_block raw_gold_block diamond_block emerald_block')],
    [4, w('obsidian crying_obsidian ancient_debris netherite_block respawn_anchor')],
  ] as Array<[number, string[]]>).flatMap(([tier, blocks]) => blocks.map((b: any) => [b, tier])),
]));

export function pickaxeTier(name: any) {
  const clean = stripNamespace(name);
  return hasOwn(PICKAXE_TIERS, clean) ? PICKAXE_TIERS[clean] : 0;
}

export function requiredPickaxeTier(blockName: any) {
  const clean = stripNamespace(blockName);
  if (clean === '#ores') return 1;
  return hasOwn(BLOCK_REQUIRED_TIER, clean) ? BLOCK_REQUIRED_TIER[clean] : 0;
}

const ARMOR_RANKS = { leather: 1, golden: 2, chainmail: 3, iron: 4, diamond: 5, netherite: 6 };

/**
 * Per-slot armor ranking for MC 1.20.1 armor pieces.
 */
export const ARMOR_SLOT_RANK = deepFreezeObj(
  Object.fromEntries(
    pairs('head:helmet torso:chestplate legs:leggings feet:boots').map(([slot, suf]) => {
      const entries = Object.entries(ARMOR_RANKS).map(([mat, rank]) => [`${mat}_${suf}`, rank]);
      if (slot === 'head') entries.splice(3, 0, ['turtle_helmet', 3]);
      return [slot, Object.fromEntries(entries)];
    })
  )
);

export function armorSlotFor(name: any) {
  const clean = stripNamespace(name);
  if (!clean) return null;
  for (const slot of ['head', 'torso', 'legs', 'feet']) {
    if (hasOwn(ARMOR_SLOT_RANK[slot], clean)) return slot;
  }
  return null;
}

export function armorRank(name: any) {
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

export function weaponRank(name: any) {
  const clean = stripNamespace(name);
  return hasOwn(WEAPON_RANK, clean) ? WEAPON_RANK[clean] : 0;
}

const NON_STACKABLE_EXACT = new Set([
  ...w('turtle_helmet elytra shield bow crossbow trident shears flint_and_steel fishing_rod carrot_on_a_stick warped_fungus_on_a_stick brush spyglass totem_of_undying potion splash_potion lingering_potion shulker_box enchanted_book writable_book mushroom_stew rabbit_stew beetroot_soup suspicious_stew cake saddle minecart goat_horn bundle knowledge_book debug_stick decorated_pot'),
  ...w('water lava powder_snow milk cod salmon tropical_fish pufferfish axolotl tadpole').map((x: any) => `${x}_bucket`),
  ...w('chest furnace tnt hopper command_block').map((x: any) => `${x}_minecart`),
]);
const NON_STACKABLE_SUFFIX_RE = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|bed|boat|chest_boat|raft|chest_raft|horse_armor|shulker_box|banner_pattern)$/;

export function isNonStackableItem(name: any) {
  const clean = stripNamespace(name);
  return Boolean(clean && (NON_STACKABLE_EXACT.has(clean) || NON_STACKABLE_SUFFIX_RE.test(clean) || clean.startsWith('music_disc_')));
}

/**
 * Ranked safe survival foods for MC 1.20.1 (preferred everyday staples first,
 * rare emergency golden apples last; excludes raw meats/fish and risky foods).
 */
export const SAFE_FOODS_RANKED = Object.freeze(w('cooked_beef cooked_porkchop cooked_mutton cooked_salmon cooked_cod cooked_chicken cooked_rabbit bread baked_potato golden_carrot pumpkin_pie rabbit_stew mushroom_stew beetroot_soup honey_bottle apple carrot melon_slice sweet_berries glow_berries beetroot dried_kelp cookie potato golden_apple enchanted_golden_apple'));

/**
 * Read-only canonical set of safe MC 1.20.1 survival food registry names.
 */
export const KNOWN_SAFE_FOODS = freezeSet(SAFE_FOODS_RANKED);

export function isSafeFood(name: any) {
  const clean = stripNamespace(name);
  return Boolean(clean && KNOWN_SAFE_FOODS.has(clean));
}

/**
 * Exact item sets per mineral resource category (never includes tools/armor/gear).
 */
export const MINERAL_CATEGORY_ITEMS = deepFreezeObj(
  Object.fromEntries(ORE_SPECS.map(([f, d, o, de, r]) => [
    f,
    f === 'gold' ? [d, 'gold_ingot', 'gold_nugget', o, de, 'nether_gold_ore', 'gold_block', 'raw_gold_block']
      : r && f !== 'lapis' ? [d, `${f}_ingot`, ...(f === 'iron' ? ['iron_nugget'] : []), o, de, `${f}_block`, `raw_${f}_block`]
      : [d, o, de, `${f}_block`],
  ]))
);

const HIGH_VALUE_EXACT = new Set([
  ...SAFE_FOODS_RANKED,
  ...Object.values(MINERAL_CATEGORY_ITEMS).flat(),
  ...w('turtle_helmet elytra shield bow crossbow trident shears flint_and_steel fishing_rod totem_of_undying enchanted_book spyglass saddle bucket ender_pearl ender_eye blaze_rod nether_star beacon heart_of_the_sea nautilus_shell shulker_box torch soul_torch arrow spectral_arrow tipped_arrow charcoal quartz quartz_block amethyst_shard ancient_debris netherite_scrap netherite_ingot netherite_block obsidian crying_obsidian flint bamboo_block stripped_bamboo_block crafting_table furnace blast_furnace smoker chest trapped_chest ender_chest barrel anvil chipped_anvil damaged_anvil enchanting_table smithing_table stonecutter grindstone loom cartography_table brewing_stand composter lectern cauldron hopper beef chicken cod mutton porkchop rabbit salmon'),
]);

const HIGH_VALUE_SUFFIX_RE = /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|horse_armor|shulker_box|bed|ore|ingot|log|stem|planks|bucket)$/;

export function isHighValueDrop(name: any) {
  const clean = stripNamespace(name);
  return Boolean(clean && (HIGH_VALUE_EXACT.has(clean) || HIGH_VALUE_SUFFIX_RE.test(clean)));
}

/**
 * Exact vanilla furnace smelt counts per fuel item.
 */
export const FUEL_ITEMS_PER_UNIT: Readonly<Record<string, number>> = Object.freeze({
  lava_bucket: 100, coal_block: 80, dried_kelp_block: 20, blaze_rod: 12,
  coal: 8, charcoal: 8, stick: 0.5, scaffolding: 0.25, bamboo: 0.25, bowl: 0.5,
  ...Object.fromEntries(w('crafting_table chest trapped_chest barrel lectern bookshelf chiseled_bookshelf jukebox note_block loom composter cartography_table fletching_table smithing_table daylight_detector ladder bow crossbow fishing_rod bamboo_block stripped_bamboo_block').map((x: any) => [x, 1.5])),
});

const WOOD_FUEL_1_5_RE = /^(?:wooden_|.*_(?:planks|log|wood|hyphae|boat|chest_boat|raft|chest_raft|fence|fence_gate|stairs|door|trapdoor|pressure_plate|sign|hanging_sign)$)/;
const WOOD_FUEL_0_5_RE = /_(?:sapling|button)$/;

export function fuelUnitsFor(name: any) {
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

export function isFuelItem(name: any) {
  return fuelUnitsFor(name) > 0;
}

/**
 * Compatible smelting stations per recipe category in MC 1.20.1.
 */
export const SMELT_COMPATIBILITY = deepFreezeObj({
  ore: ['blast_furnace', 'furnace'],
  food: ['smoker', 'furnace'],
  general: ['furnace'],
});

const ORE_SMELT_ITEMS = new Set([
  ...(Object.values(MINERAL_CATEGORY_ITEMS) as readonly (readonly string[])[]).flat().filter((x) => !x.endsWith('_block')),
  'nether_quartz_ore', 'quartz', 'ancient_debris', 'netherite_scrap',
]);
const FOOD_SMELT_PAIRS = pairs('beef:cooked_beef porkchop:cooked_porkchop mutton:cooked_mutton chicken:cooked_chicken rabbit:cooked_rabbit cod:cooked_cod salmon:cooked_salmon potato:baked_potato kelp:dried_kelp');
const FOOD_SMELT_ITEMS = new Set(FOOD_SMELT_PAIRS.flat());

export function smeltCategoryFor(inputOrOutput: any) {
  const clean = stripNamespace(inputOrOutput);
  if (ORE_SMELT_ITEMS.has(clean) || clean.endsWith('_ore')) return 'ore';
  const out = hasOwn(SMELT_OUTPUT_FOR_INPUT, clean) ? SMELT_OUTPUT_FOR_INPUT[clean] : null;
  if (out === 'iron_nugget' || out === 'gold_nugget') return 'ore';
  if (FOOD_SMELT_ITEMS.has(clean)) return 'food';
  return 'general';
}

export function compatibleFurnacesFor(inputOrOutput: any) {
  return SMELT_COMPATIBILITY[smeltCategoryFor(inputOrOutput)];
}

const CHARCOAL_SMELT_ENTRIES = Object.fromEntries(
  w('oak spruce birch jungle acacia dark_oak mangrove cherry').flatMap((wood: any) => [
    [`${wood}_log`, 'charcoal'], [`stripped_${wood}_log`, 'charcoal'],
    [`${wood}_wood`, 'charcoal'], [`stripped_${wood}_wood`, 'charcoal'],
  ])
);
const GLAZED_TERRACOTTA_SMELT_ENTRIES = Object.fromEntries(DYE_COLORS.map((c: any) => [`${c}_terracotta`, `${c}_glazed_terracotta`]));
const GEAR_SMELT_ENTRIES = Object.fromEntries([
  ...w('sword pickaxe axe shovel hoe helmet chestplate leggings boots horse_armor').flatMap((t: any) => [[`iron_${t}`, 'iron_nugget'], [`golden_${t}`, 'gold_nugget']]),
  ...w('helmet chestplate leggings boots').map((a: any) => [`chainmail_${a}`, 'iron_nugget']),
]);
const ORE_SMELT_ENTRIES = Object.fromEntries([
  ...ORE_SPECS.flatMap(([f, d, o, de, raw]) => {
    const out = raw && f !== 'lapis' ? `${f}_ingot` : d;
    const list = [[o, out], [de, out]];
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
export const KNOWN_SMELT_OUTPUTS = Object.freeze(new Set(Object.values(SMELT_OUTPUT_FOR_INPUT)));

export function expectedSmeltOutputFor(inputName: any) {
  const clean = stripNamespace(inputName);
  if (!clean) return null;
  if (hasOwn(SMELT_OUTPUT_FOR_INPUT, clean)) return SMELT_OUTPUT_FOR_INPUT[clean];
  if (!clean.startsWith('crimson_') && !clean.startsWith('warped_') && !clean.startsWith('stripped_crimson_') && !clean.startsWith('stripped_warped_') && (clean.endsWith('_log') || clean.endsWith('_wood'))) {
    return 'charcoal';
  }
  return null;
}

const MINERAL_ZH_ENTRIES = Object.fromEntries([
  ...pairs('iron:铁 gold:金 copper:铜').flatMap(([m, zh]) => [
    [`raw_${m}`, `粗${zh}`], [`${m}_ingot`, `${zh}锭`], [`${m}_ore`, `${zh}矿石`], [`deepslate_${m}_ore`, `深板岩${zh}矿石`], [`${m}_block`, `${zh}块`], [`raw_${m}_block`, `粗${zh}块`],
  ]),
  ...pairs('diamond:钻石 emerald:绿宝石').flatMap(([m, zh]) => [
    [m, zh], [`${m}_ore`, `${zh}矿石`], [`deepslate_${m}_ore`, `深板岩${zh}矿石`], [`${m}_block`, `${zh}块`],
  ]),
  ...pairs('coal:煤炭:coal redstone:红石粉:redstone lapis:青金石:lapis_lazuli').flatMap(([m, dzh, drop]) => {
    const bzh = m === 'redstone' ? '红石' : m === 'coal' ? '煤' : dzh;
    return [[drop, dzh], [`${m}_ore`, `${bzh}矿石`], [`deepslate_${m}_ore`, `深板岩${bzh}矿石`], [`${m}_block`, `${m === 'coal' ? dzh : bzh}块`]];
  }),
  ...pairs('porkchop:猪排 mutton:羊肉 chicken:鸡肉 cod:鳕鱼 salmon:鲑鱼').flatMap(([m, zh]) => [
    [m, `生${zh}`], [`cooked_${m}`, `熟${zh}`],
  ]),
]);

/**
 * Chinese labels for common MC 1.20.1 survival items.
 */
export const ITEM_ZH_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ...MINERAL_ZH_ENTRIES,
  ...kv('iron_nugget:铁粒 gold_nugget:金粒 nether_gold_ore:下界金矿石 charcoal:木炭 ancient_debris:远古残骸 netherite_scrap:下界合金碎片 netherite_ingot:下界合金锭 netherite_block:下界合金块 quartz:下界石英 nether_quartz_ore:下界石英矿石 cobblestone:圆石 stone:石头 deepslate:深板岩 cobbled_deepslate:深板岩圆石 obsidian:黑曜石 crying_obsidian:哭泣的黑曜石 netherrack:下界岩 dirt:泥土 sand:沙子 red_sand:红沙 gravel:沙砾 flint:燧石 clay_ball:黏土球 glass:玻璃 torch:火把 soul_torch:灵魂火把 redstone_torch:红石火把 crafting_table:工作台 furnace:熔炉 blast_furnace:高炉 smoker:烟熏炉 chest:箱子 trapped_chest:陷阱箱 ender_chest:末影箱 barrel:木桶 anvil:铁砧 enchanting_table:附魔台 smithing_table:锻造台 stonecutter:切石机 shield:盾牌 bow:弓 crossbow:弩 arrow:箭 trident:三叉戟 shears:剪刀 flint_and_steel:打火石 fishing_rod:钓鱼竿 bucket:铁桶 water_bucket:水桶 lava_bucket:岩浆桶 milk_bucket:奶桶 powder_snow_bucket:细雪桶 bread:面包 cooked_beef:牛排 beef:生牛肉 cooked_rabbit:熟兔肉 baked_potato:烤马铃薯 potato:马铃薯 carrot:胡萝卜 apple:苹果 golden_apple:金苹果 enchanted_golden_apple:附魔金苹果 golden_carrot:金胡萝卜 melon_slice:西瓜片 sweet_berries:甜浆果 glow_berries:发光浆果 dried_kelp:干海带 dried_kelp_block:干海带块 wheat:小麦 wheat_seeds:小麦种子 stick:木棍 ender_pearl:末影珍珠 ender_eye:末影之眼 blaze_rod:烈焰棒 bone:骨头 string:线 gunpowder:火药 leather:皮革 feather:羽毛 paper:纸 book:书 enchanted_book:附魔书 totem_of_undying:不死图腾 elytra:鞘翅 turtle_helmet:海龟壳 rotten_flesh:腐肉 spider_eye:蜘蛛眼 sugar_cane:甘蔗 tall_grass:高草丛 grass:草 fern:蕨 large_fern:大型蕨 beetroot:甜菜根 beetroot_seeds:甜菜种子 nether_wart:下界疣 melon:西瓜 pumpkin:南瓜'),
});

const DYE_ZH = w('白色 橙色 品红色 淡蓝色 黄色 黄绿色 粉红色 灰色 淡灰色 青色 紫色 蓝色 棕色 绿色 红色 黑色');
const PREFIX_ZH = [
  ...pairs('stripped_:去皮 deepslate_:深板岩 waxed_:涂蜡 wooden_:木 stone_:石 iron_:铁 golden_:金 diamond_:钻石 netherite_:下界合金 leather_:皮革 chainmail_:锁链 oak_:橡木 spruce_:云杉 birch_:白桦 jungle_:丛林 acacia_:金合欢 dark_oak_:深色橡木 mangrove_:红树 cherry_:樱花 crimson_:绯红 warped_:诡异 bamboo_:竹'),
  ...DYE_COLORS.map((c: any, i: any) => [`${c}_`, DYE_ZH[i]]),
];
const SUFFIX_ZH = pairs('_pickaxe:镐 _axe:斧 _sword:剑 _shovel:锹 _hoe:锄 _helmet:头盔 _chestplate:胸甲 _leggings:护腿 _boots:靴子 _chest_boat:运输船 _chest_raft:运输竹筏 _boat:船 _raft:竹筏 _shulker_box:潜影盒 _hanging_sign:悬挂式告示牌 _sign:告示牌 _planks:木板 _log:原木 _stem:菌柄 _wood:木 _hyphae:菌核 _stairs:楼梯 _slab:台阶 _fence_gate:栅栏门 _fence:栅栏 _trapdoor:活板门 _door:门 _pressure_plate:压力板 _button:按钮 _sapling:树苗 _leaves:树叶 _bed:床 _wool:羊毛 _carpet:地毯 _concrete_powder:混凝土粉末 _concrete:混凝土 _terracotta:陶瓦 _ore:矿石 _ingot:锭 _nugget:粒 _block:块 _bucket:桶 _horse_armor:马铠');

export function formatItemZh(name: any) {
  const clean = stripNamespace(name);
  if (!clean) return '';
  if (hasOwn(ITEM_ZH_LABELS, clean)) return ITEM_ZH_LABELS[clean];

  let rest = clean, prefixText = '';
  for (let i = 0; i < 2; i++) {
    let matched = false;
    for (const [pre, zh] of PREFIX_ZH) {
      if (rest.startsWith(pre)) { prefixText += zh; rest = rest.slice(pre.length); matched = true; break; }
    }
    if (!matched) break;
  }
  for (const [suf, zh] of SUFFIX_ZH) {
    const bare = suf.slice(1);
    if (rest === bare && prefixText) return suf === '_wood' && prefixText.endsWith('木') ? prefixText : `${prefixText}${zh}`;
    if (rest.endsWith(suf)) {
      const mid = rest.slice(0, -suf.length);
      if (mid === '' || hasOwn(ITEM_ZH_LABELS, mid)) return `${prefixText}${mid ? ITEM_ZH_LABELS[mid] : ''}${zh}`;
    }
  }
  return clean;
}

const GROUP_TAG_ENTRIES = pairs('#logs:#logs logs:#logs wood:#logs #ores:#ores ores:#ores ore:#ores #stations:#stations stations:#stations #fluids:#fluids fluids:#fluids #beds:#beds beds:#beds');
const GROUP_TAG_ALIAS_SET = new Set(GROUP_TAG_ENTRIES.map(([k]) => k));

/**
 * Single-source query/target/shorthand -> matching block names or #tags.
 */
export const BLOCK_MATCH_GROUPS = deepFreezeObj((() => {
  const map: Record<string, string[]> = {
    quartz: ['nether_quartz_ore'], nether_quartz_ore: ['nether_quartz_ore'],
    ancient_debris: ['ancient_debris'], netherite_scrap: ['ancient_debris'],
    cobblestone: ['stone', 'cobblestone'], stone: ['stone', 'cobblestone'],
    cobbled_deepslate: ['deepslate', 'cobbled_deepslate'], deepslate: ['deepslate', 'cobbled_deepslate'],
    clay_ball: ['clay'], clay: ['clay'], flint: ['gravel'], gravel: ['gravel'],
    glowstone_dust: ['glowstone'], glowstone: ['glowstone'], obsidian: ['obsidian'],
    nether_gold_ore: ['nether_gold_ore'], gold_nugget: ['nether_gold_ore'],
    wheat_seeds: ['grass', 'tall_grass', 'fern', 'large_fern'],
    grass: ['grass', 'tall_grass'],
    tall_grass: ['tall_grass', 'grass'],
    sugar_cane: ['sugar_cane'],
    melon_slice: ['melon'],
    melon: ['melon'],
  };
  for (const [family, drop, ore, deepOre] of ORE_SPECS) {
    const pair = family === 'gold' ? ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'] : [ore, deepOre];
    map[family] = pair; map[drop] = pair; map[ore] = [ore, deepOre]; map[deepOre] = [deepOre, ore];
  }
  for (const log of WOOD_LOGS) map[log] = [log, `stripped_${log}`];
  for (const [alias, tag] of GROUP_TAG_ENTRIES) map[alias] = [tag];
  return map;
})());

function resolveMapped(table: any, input: any, skipTags: any) {
  const out: any[] = [], seen = new Set();
  for (const entry of (Array.isArray(input) ? input : [input])) {
    const clean = stripNamespace(entry);
    if (!clean || hasOwn(Object.prototype, clean)) continue;
    if (skipTags && (clean.startsWith('#') || GROUP_TAG_ALIAS_SET.has(clean))) continue;
    for (const v of (hasOwn(table, clean) ? table[clean] : [clean])) {
      if (!seen.has(v)) { seen.add(v); out.push(v); }
    }
  }
  return out;
}

export function resolveBlockMatchNames(name: any) {
  return resolveMapped(BLOCK_MATCH_GROUPS, name, false);
}

/**
 * Natural block or shorthand -> valid harvested drop item(s) without conflating ore vs nugget vs ingot.
 */
export const HARVEST_PRODUCT_MAP = deepFreezeObj((() => {
  const map: Record<string, string[]> = {
    nether_quartz_ore: ['quartz', 'nether_quartz_ore'], ancient_debris: ['netherite_scrap', 'ancient_debris'],
    stone: ['cobblestone', 'stone'], deepslate: ['cobbled_deepslate', 'deepslate'],
    clay: ['clay_ball', 'clay'], gravel: ['flint', 'gravel'], glowstone: ['glowstone_dust', 'glowstone'],
    nether_gold_ore: ['gold_nugget', 'nether_gold_ore'],
    grass: ['wheat_seeds'],
    tall_grass: ['wheat_seeds'],
    fern: ['wheat_seeds'],
    large_fern: ['wheat_seeds'],
    sugar_cane: ['sugar_cane'],
    melon: ['melon_slice', 'melon'],
  };
  for (const [family, drop, ore, deepOre, hasShorthand] of ORE_SPECS) {
    map[ore] = [drop, ore, deepOre]; map[deepOre] = [drop, deepOre, ore];
    if (hasShorthand) map[family] = family === 'gold' ? ['raw_gold', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'] : [drop, ore, deepOre];
  }
  for (const log of WOOD_LOGS) map[log] = [log, `stripped_${log}`];
  return map;
})());

const ORE_HARVEST_ITEMS = new Set(w('raw_iron raw_gold gold_nugget raw_copper diamond coal redstone lapis_lazuli emerald quartz ancient_debris netherite_scrap'));

export function isLogItemName(name: any) {
  const clean = stripNamespace(name);
  return Boolean(clean && (clean.endsWith('_log') || clean.endsWith('_stem') || clean === 'bamboo_block' || clean === 'stripped_bamboo_block'));
}

export function isOreItemName(name: any) {
  const clean = stripNamespace(name);
  return Boolean(clean && (ORE_HARVEST_ITEMS.has(clean) || clean.endsWith('_ore')));
}

export function resolveHarvestProducts(nameOrList: any) {
  return resolveMapped(HARVEST_PRODUCT_MAP, nameOrList, true);
}

/**
 * Mineral/material family mapping for reporting/survey display only (never for harvest crediting).
 */
export const DISPLAY_FAMILY_MAP = deepFreezeObj((() => {
  const map: Record<string, string> = { iron: 'iron', gold: 'gold', copper: 'copper', lapis: 'lapis' };
  for (const [family, items] of Object.entries(MINERAL_CATEGORY_ITEMS) as Array<[string, readonly string[]]>) for (const item of items) map[item] = family;
  for (const [family, list] of pairs('quartz:quartz,nether_quartz_ore,quartz_block netherite:ancient_debris,netherite_scrap,netherite_ingot,netherite_block stone:stone,cobblestone,deepslate,cobbled_deepslate clay:clay,clay_ball gravel:gravel,flint glowstone:glowstone,glowstone_dust obsidian:obsidian,crying_obsidian')) {
    for (const item of list.split(',')) map[item] = family;
  }
  for (const log of WOOD_LOGS) { map[log] = 'wood'; map[`stripped_${log}`] = 'wood'; }
  return map;
})());

export function resolveDisplayFamily(name: any) {
  const clean = stripNamespace(name);
  return clean && hasOwn(DISPLAY_FAMILY_MAP, clean) ? DISPLAY_FAMILY_MAP[clean] : null;
}
