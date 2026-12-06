/**
 * Pure ESM extended survival catalogs (smelting, Chinese display labels, block/harvest mappings).
 * Zero external or workspace dependencies so runner preloads can inline it on demand for playbooks
 * that need smelting/mining/survey labels without bloating lightweight preloads such as sustain.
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

const DYE_COLORS = w('white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black');
const WOOD_LOGS = w('oak_log spruce_log birch_log jungle_log acacia_log dark_oak_log mangrove_log cherry_log crimson_stem warped_stem bamboo_block');
const ORE_SPECS: Array<[string, string, string, string, boolean, number]> = pairs('iron:raw_iron:1:2 gold:raw_gold:1:3 copper:raw_copper:1:2 coal:coal:0:1 diamond:diamond:0:3 emerald:emerald:0:3 lapis:lapis_lazuli:1:2 redstone:redstone:0:3')
  .map(([f, d, r, t]) => [f, d, `${f}_ore`, `deepslate_${f}_ore`, r === '1', Number(t)]);

const MINERAL_CATEGORY_ITEMS_LOCAL: Record<string, string[]> = Object.fromEntries(
  ORE_SPECS.map(([f, d, o, de, r]) => [
    f,
    f === 'gold' ? [d, 'gold_ingot', 'gold_nugget', o, de, 'nether_gold_ore', 'gold_block', 'raw_gold_block']
      : r && f !== 'lapis' ? [d, `${f}_ingot`, ...(f === 'iron' ? ['iron_nugget'] : []), o, de, `${f}_block`, `raw_${f}_block`]
      : [d, o, de, `${f}_block`],
  ])
);

/**
 * Compatible smelting stations per recipe category in MC 1.20.1.
 */
export const SMELT_COMPATIBILITY = deepFreezeObj({
  ore: ['blast_furnace', 'furnace'],
  food: ['smoker', 'furnace'],
  general: ['furnace'],
});

const ORE_SMELT_ITEMS = new Set([
  ...Object.values(MINERAL_CATEGORY_ITEMS_LOCAL).flat().filter((x) => !x.endsWith('_block')),
  'nether_quartz_ore', 'quartz', 'ancient_debris', 'netherite_scrap',
]);
const FOOD_SMELT_PAIRS = pairs('beef:cooked_beef porkchop:cooked_porkchop mutton:cooked_mutton chicken:cooked_chicken rabbit:cooked_rabbit cod:cooked_cod salmon:cooked_salmon potato:baked_potato kelp:dried_kelp');
const FOOD_SMELT_ITEMS = new Set(FOOD_SMELT_PAIRS.flat());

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

const CHARCOAL_SMELT_ENTRIES = Object.fromEntries(
  w('oak spruce birch jungle acacia dark_oak mangrove cherry').flatMap((wood) => [
    [`${wood}_log`, 'charcoal'], [`stripped_${wood}_log`, 'charcoal'],
    [`${wood}_wood`, 'charcoal'], [`stripped_${wood}_wood`, 'charcoal'],
  ])
);
const GLAZED_TERRACOTTA_SMELT_ENTRIES = Object.fromEntries(DYE_COLORS.map((c) => [`${c}_terracotta`, `${c}_glazed_terracotta`]));
const GEAR_SMELT_ENTRIES = Object.fromEntries([
  ...w('sword pickaxe axe shovel hoe helmet chestplate leggings boots horse_armor').flatMap((t) => [[`iron_${t}`, 'iron_nugget'], [`golden_${t}`, 'gold_nugget']]),
  ...w('helmet chestplate leggings boots').map((a) => [`chainmail_${a}`, 'iron_nugget']),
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

export function expectedSmeltOutputFor(inputName: unknown): string | null {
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
  ...DYE_COLORS.map((c, i) => [`${c}_`, DYE_ZH[i]]),
];
const SUFFIX_ZH = pairs('_pickaxe:镐 _axe:斧 _sword:剑 _shovel:锹 _hoe:锄 _helmet:头盔 _chestplate:胸甲 _leggings:护腿 _boots:靴子 _chest_boat:运输船 _chest_raft:运输竹筏 _boat:船 _raft:竹筏 _shulker_box:潜影盒 _hanging_sign:悬挂式告示牌 _sign:告示牌 _planks:木板 _log:原木 _stem:菌柄 _wood:木 _hyphae:菌核 _stairs:楼梯 _slab:台阶 _fence_gate:栅栏门 _fence:栅栏 _trapdoor:活板门 _door:门 _pressure_plate:压力板 _button:按钮 _sapling:树苗 _leaves:树叶 _bed:床 _wool:羊毛 _carpet:地毯 _concrete_powder:混凝土粉末 _concrete:混凝土 _terracotta:陶瓦 _ore:矿石 _ingot:锭 _nugget:粒 _block:块 _bucket:桶 _horse_armor:马铠');

export function formatItemZh(name: unknown): string {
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

function resolveMapped(table: Readonly<Record<string, readonly string[]>>, input: unknown, skipTags: boolean): string[] {
  const out: string[] = [], seen = new Set<string>();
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

export function resolveBlockMatchNames(name: unknown): string[] {
  return resolveMapped(BLOCK_MATCH_GROUPS, name, false);
}

/**
 * Natural block or shorthand -> valid harvested drop item(s) without conflating ore vs nugget vs ingot.
 */
export const HARVEST_PRODUCT_MAP = deepFreezeObj((() => {
  const map: Record<string, string[]> = {
    nether_quartz_ore: ['quartz', 'nether_quartz_ore'],
    ancient_debris: ['netherite_scrap', 'ancient_debris'],
    netherite_scrap: ['ancient_debris', 'netherite_scrap'],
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
    if (hasShorthand) map[family] = family === 'gold' ? ['raw_gold', 'gold_nugget', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'] : [drop, ore, deepOre];
  }
  for (const log of WOOD_LOGS) map[log] = [log, `stripped_${log}`];
  return map;
})());

export function resolveHarvestProducts(nameOrList: unknown): string[] {
  return resolveMapped(HARVEST_PRODUCT_MAP, nameOrList, true);
}

/**
 * Mineral/material family mapping for reporting/survey display only (never for harvest crediting).
 */
export const DISPLAY_FAMILY_MAP = deepFreezeObj((() => {
  const map: Record<string, string> = { iron: 'iron', gold: 'gold', copper: 'copper', lapis: 'lapis' };
  for (const [family, items] of Object.entries(MINERAL_CATEGORY_ITEMS_LOCAL)) for (const item of items) map[item] = family;
  for (const [family, list] of pairs('quartz:quartz,nether_quartz_ore,quartz_block netherite:ancient_debris,netherite_scrap,netherite_ingot,netherite_block stone:stone,cobblestone,deepslate,cobbled_deepslate clay:clay,clay_ball gravel:gravel,flint glowstone:glowstone,glowstone_dust obsidian:obsidian,crying_obsidian')) {
    for (const item of list.split(',')) map[item] = family;
  }
  for (const log of WOOD_LOGS) { map[log] = 'wood'; map[`stripped_${log}`] = 'wood'; }
  return map;
})());

export function resolveDisplayFamily(name: unknown): string | null {
  const clean = stripNamespace(name);
  return clean && hasOwn(DISPLAY_FAMILY_MAP, clean) ? DISPLAY_FAMILY_MAP[clean] : null;
}
