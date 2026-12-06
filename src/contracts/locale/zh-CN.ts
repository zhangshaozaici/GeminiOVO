/**
 * Self-contained Simplified Chinese (zh-CN) survival locale catalog and message templates.
 * Inlined on demand into ShadowRealm playbook preloads only when a playbook declares `locale: true`.
 */

function stripNamespace(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

const w = (s: string): string[] => s.trim().split(/\s+/);
const pairs = (s: string): string[][] => w(s).map((p) => p.split(':'));
const kv = (s: string): Record<string, string> => Object.fromEntries(pairs(s));
const hasOwn = Object.hasOwn;

const DYE_COLORS_ZH: readonly (readonly [string, string])[] = pairs(
  'white:白色 orange:橙色 magenta:品红色 light_blue:淡蓝色 yellow:黄色 lime:黄绿色 pink:粉红色 gray:灰色 light_gray:淡灰色 cyan:青色 purple:紫色 blue:蓝色 brown:棕色 green:绿色 red:红色 black:黑色'
).map(([en, zh]) => [en, zh] as const);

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

const PREFIX_ZH: readonly (readonly [string, string])[] = [
  ...pairs('stripped_:去皮 deepslate_:深板岩 waxed_:涂蜡 wooden_:木 stone_:石 iron_:铁 golden_:金 diamond_:钻石 netherite_:下界合金 leather_:皮革 chainmail_:锁链 oak_:橡木 spruce_:云杉 birch_:白桦 jungle_:丛林 acacia_:金合欢 dark_oak_:深色橡木 mangrove_:红树 cherry_:樱花 crimson_:绯红 warped_:诡异 bamboo_:竹').map(([p, zh]) => [p, zh] as const),
  ...DYE_COLORS_ZH.map(([c, zh]) => [`${c}_`, zh] as const),
];
const SUFFIX_ZH: readonly (readonly [string, string])[] = pairs(
  '_pickaxe:镐 _axe:斧 _sword:剑 _shovel:锹 _hoe:锄 _helmet:头盔 _chestplate:胸甲 _leggings:护腿 _boots:靴子 _chest_boat:运输船 _chest_raft:运输竹筏 _boat:船 _raft:竹筏 _shulker_box:潜影盒 _hanging_sign:悬挂式告示牌 _sign:告示牌 _planks:木板 _log:原木 _stem:菌柄 _wood:木 _hyphae:菌核 _stairs:楼梯 _slab:台阶 _fence_gate:栅栏门 _fence:栅栏 _trapdoor:活板门 _door:门 _pressure_plate:压力板 _button:按钮 _sapling:树苗 _leaves:树叶 _bed:床 _wool:羊毛 _carpet:地毯 _concrete_powder:混凝土粉末 _concrete:混凝土 _terracotta:陶瓦 _ore:矿石 _ingot:锭 _nugget:粒 _block:块 _bucket:桶 _horse_armor:马铠'
).map(([s, zh]) => [s, zh] as const);

export function formatItemZh(name: unknown): string {
  const clean = stripNamespace(name);
  if (!clean) return '';
  if (hasOwn(ITEM_ZH_LABELS, clean)) return ITEM_ZH_LABELS[clean];

  let rest = clean;
  let prefixText = '';
  for (let i = 0; i < 2; i++) {
    let matched = false;
    for (const [pre, zh] of PREFIX_ZH) {
      if (rest.startsWith(pre)) {
        prefixText += zh;
        rest = rest.slice(pre.length);
        matched = true;
        break;
      }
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

/**
 * Resource category display labels shared by item NLP matching and reports.
 */
export const RESOURCE_CATEGORY_LABELS_ZH: Readonly<Record<string, string>> = Object.freeze({
  emerald: '绿宝石',
  lapis: '青金石',
  diamond: '钻石',
  redstone: '红石',
  charcoal: '木炭',
  coal: '煤炭',
  iron: '铁矿/铁',
  gold: '金矿/金',
  copper: '铜矿/铜',
  stone: '石料',
  wood: '木材',
  torch: '火把',
});

/**
 * Structured Chinese survival and LAN connection hints (launcher-agnostic, MC Java 1.20.1).
 */
export const SURVIVAL_ERROR_HINTS_ZH: Readonly<Record<string, string>> = Object.freeze({
  NOT_CONNECTED: '未连接 MC 1.20.1 服务器或局域网世界，请先调用 connect。',
  AUTH_FAILED: '认证失败：请确认离线模式或账号配置匹配。',
  TIMEOUT: '操作超时：请检查本地服务/局域网端口及区块加载。',
  OUT_OF_REACH: '目标超出交互距离，请先靠近工作面。',
  NO_PATH: '当前地形无法安全寻路，可调整预算或先清障。',
  OBJECTIVE_BLOCKED: '生存目标受阻，请按回执补足工具/材料或解除障碍。',
  UNCONFIRMED_EFFECT: '写操作未获服务端确认，请先 observe 核对现场。',
  BODY_BUSY: '身体正在执行其他写操作或保护反射，请稍后重试。',
  PROTECTED_REGION: '目标位于受保护区域或地标内，禁止改动。',
  LAN_CONNECT_HINT: '请在 MC 1.20.1 开启“对局域网开放”并核对主机与端口。',
});

/**
 * Compact reusable Chinese narration templates for playbooks.
 */
export const PLAYBOOK_NARRATION_TEMPLATES_ZH: Readonly<Record<string, string>> = Object.freeze({
  gather_flora: '这片挺热闹，我来挑些{item}带走。',
  gather_start: '发现{item}目标，开始采集。',
  produce_prep: '开工啦，先把{item}的材料理一理。',
});

export function formatLocaleTemplate(
  templateKey: string,
  vars?: Readonly<Record<string, string | number>>,
): string {
  const tpl = hasOwn(PLAYBOOK_NARRATION_TEMPLATES_ZH, templateKey)
    ? PLAYBOOK_NARRATION_TEMPLATES_ZH[templateKey]
    : templateKey;
  if (!vars) return tpl;
  return tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, k: string) =>
    hasOwn(vars, k) ? String(vars[k]) : full
  );
}
