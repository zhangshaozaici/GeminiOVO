// Built-in Minecraft Java 1.20.1 vanilla survival knowledge cards (zero I/O, zero external deps).
import { isOreYDeviated } from './survival-rules.js';

export const KNOWLEDGE_CATEGORIES = Object.freeze([
  'starter',
  'mining',
  'combat',
  'farming_magic',
  'late_game',
]);

export const SURVIVAL_KNOWLEDGE_CARDS = Object.freeze([
  // --- Starter (5) ---
  Object.freeze({
    id: 'starter_day1',
    category: 'starter',
    title: 'MC 1.20.1 第一天开局与避夜节奏',
    tags: Object.freeze(['day1', 'starter', 'shelter', 'bed', '开局', '第一天', '庇护所', '床']),
    keywords: Object.freeze(['开局', '第一天', '砍树', '工作台', '羊', '羊毛', '床', '夜晚', '避夜', 'day1', 'wood', 'crafting_table', 'bed', 'night']),
    summary: '白昼仅约 10 分钟（12000 ticks）：优先采集原木做工作台与木镐，迅速挖圆石升级石器，顺手收集 3 羊毛合成床或挖简易山洞封门过夜。',
    tips: Object.freeze([
      '木镐只用于挖 3~16 块圆石，立即换石镐、石斧与熔炉，避免浪费耐久。',
      '首夜若无床，用火把照亮 3x3 封闭土/石庇护所并留观察口，等天亮（timeOfDay < 12000）再出门。',
      '记录初始出生点或临时家址坐标，便于回城熔炼与死亡后寻回遗物。',
    ]),
    micro: '入夜无床先封简易庇护所并插火把，记家址等天亮再出门。',
    priority: 1,
    cooldownMs: 300_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      dimensions: Object.freeze(['overworld']),
      failureReasons: Object.freeze(['missing_home', 'bed_unsafe', 'night_danger']),
    }),
  }),
  Object.freeze({
    id: 'starter_tools_progression',
    category: 'starter',
    title: '工具与装备升级路线（木→石→铁→钻）',
    tags: Object.freeze(['tools', 'progression', 'pickaxe', 'armor', '工具', '镐', '铁器', '钻石']),
    keywords: Object.freeze(['工具', '升级', '木镐', '石镐', '铁镐', '钻石镐', '铁甲', '盾牌', 'pickaxe', 'axe', 'iron', 'diamond', 'shield', 'progression']),
    summary: '原版 1.20.1 挖掘等级严格分层：木镐挖石/煤，石镐挖铁/铜/青金石，铁镐挖金/红石/钻石/绿宝石，钻石镐挖黑曜石与远古残骸。',
    tips: Object.freeze([
      '前 3 块铁锭优先做铁镐或盾牌+铁桶（水桶救命+盾牌挡箭/苦力怕），随后补铁胸甲与护腿。',
      '石斧/铁斧在 Java 1.20.1 单击伤害高于同级剑（但冷却更慢），前期可兼顾砍树与爆发清怪。',
      '下矿前始终保留备用木棍与圆石/原木，避免主镐断掉后无工具脱困。',
    ]),
    micro: '镐级严格分层：石镐挖铁，铁镐挖钻/金/红石，钻镐挖黑曜石/残骸。',
    priority: 2,
    cooldownMs: 180_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      failureReasons: Object.freeze(['needs_tool', 'tool_broken', 'no_tool', 'missing_tool', 'pickaxe_tier']),
    }),
  }),
  Object.freeze({
    id: 'starter_food_shelter',
    category: 'starter',
    title: '早期食物来源、饥饿值与回血机制',
    tags: Object.freeze(['food', 'hunger', 'saturation', 'heal', '食物', '饥饿', '饱食度', '回血']),
    keywords: Object.freeze(['食物', '饿', '饥饿', '回血', '饱食度', '面包', '牛排', '猪排', '烤土豆', '浆果', 'food', 'hunger', 'saturation', 'cooked_beef', 'bread']),
    summary: 'Java 1.20.1 饥饿值 >= 18（9 格鸡腿）才自动回血，满饱食度（20 且有饱和度）时高速回血；<= 6 格时无法疾跑。',
    tips: Object.freeze([
      '生肉务必先熔炉烤熟：熟牛排/熟猪排回复 8 饥饿与 12.8 饱和度，是前期续航首选。',
      '缺动物时优先打草收集小麦种子种田，或采甜浆果/烤马铃薯过渡，避免生吃腐肉与毒马铃薯。',
      '生命值低于 10 且附近有怪时先脱离视线、举盾或垫高再进食。',
    ]),
    micro: '1.20.1 饱食>=18才回血、<=6不能疾跑；低血低食先脱离安全补熟食。',
    priority: 2,
    cooldownMs: 180_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused', 'vital_emergency']),
      failureReasons: Object.freeze(['low_food', 'low_health', 'hungry', 'starving', 'need_food', 'food_low']),
      hpMax: 12,
      foodMax: 16,
    }),
  }),
  Object.freeze({
    id: 'starter_wood_charcoal',
    category: 'starter',
    title: '木炭替代煤炭与早期照明燃料',
    tags: Object.freeze(['charcoal', 'coal', 'torch', 'fuel', '木炭', '火把', '燃料', '照明']),
    keywords: Object.freeze(['木炭', '煤炭', '火把', '燃料', '照明', '熔炉', '原木', '木板', 'charcoal', 'coal', 'torch', 'fuel', 'furnace']),
    summary: '地表找不到煤矿时，用木板/木棍在熔炉烧任意原木即可获得木炭，燃烧时长与煤炭完全相同（8 物品/个），可做 4 根火把。',
    tips: Object.freeze([
      '1 块原木可分解 4 块木板（烧 6 物品），而 1 块木炭可烧 8 物品，规模熔炼时先烧木炭更省木头。',
      '1.20.1 怪物仅在方块光照等级为 0 时生成，矿道每隔 10~12 格插一根火把即可基本压制刷怪。',
      '岩浆桶可烧 100 物品、煤炭块烧 80 物品，批量烧矿建议优先用高炉（速度翻倍）。',
    ]),
    micro: '缺煤可直接熔炉烧原木制木炭造火把；矿道每10格插火把抑怪。',
    priority: 1,
    cooldownMs: 240_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      noTorchesWithLogs: true,
      failureReasons: Object.freeze(['no_targets_found', 'missing_fuel', 'missing_torch']),
    }),
  }),
  Object.freeze({
    id: 'starter_death_recovery',
    category: 'starter',
    title: '死亡掉落 5 分钟区块加载规则与拾荒策略',
    tags: Object.freeze(['death', 'drops', 'recovery', 'despawn', '死亡', '遗物', '掉落物', '捡回']),
    keywords: Object.freeze(['死亡', '掉落', '遗物', '消失', '5分钟', '区块', '捡回', 'death', 'drops', 'despawn', 'recover']),
    summary: '掉落物只在所在区块被加载时计时 5 分钟（6000 ticks）后消失；未加载的远距区块会暂停倒计时，冲进范围前先整备装备与路线。',
    tips: Object.freeze([
      '复活后先记录同维度 deathPos，带齐武器、食物、盾牌与垫脚方块再靠近，避免裸奔二次送命。',
      '到达死亡点附近先清怪与确认危险源（岩浆/深坑/苦力怕），再扫描并核对背包净增。',
      '死亡点只是线索而非证据：掉落物可能已烧毁、超时消失或被其他玩家拾取，核实后再报数。',
    ]),
    micro: '掉落物仅加载时计5分钟消失；整备武器食物再近deathPos，先清危再核实拾取。',
    priority: 3,
    cooldownMs: 60_000,
    triggers: Object.freeze({
      events: Object.freeze(['death']),
    }),
  }),

  // --- Mining & Y-Level Distribution (4) ---
  Object.freeze({
    id: 'mining_y_distribution_1201',
    category: 'mining',
    title: 'MC 1.20.1 原版矿石最佳 Y 层分布表',
    tags: Object.freeze(['mining', 'ores', 'y_level', 'diamond', 'iron', 'coal', '采矿', '矿层', 'Y层', '钻石', '铁矿']),
    keywords: Object.freeze(['矿层', 'Y层', '高度', '钻石', '铁', '煤', '铜', '金', '红石', '青金石', '远古残骸', '1.20.1', 'diamond', 'iron', 'coal', 'copper', 'gold', 'redstone', 'lapis', 'ancient_debris', 'y=-59', 'y=16']),
    summary: '1.20.1 矿石按三角/均匀分布：煤峰值 Y=96（高山地表最富），铜 Y=48，铁 Y=16（高山 Y=232 亦有），青金石 Y=0，金 Y=-16（恶地地表丰富），红石与钻石越深越多，最佳挖矿层为 Y=-58 至 -59（避开基岩与岩浆湖）。',
    tips: Object.freeze([
      '找铁矿首选 Y=15~16 分支矿道或高山暴露山脊；深层板岩矿脉偶现大型铁矿脉（含凝灰岩）。',
      '挖钻石首选 Y=-58 或 Y=-59：空气暴露减产机制让封闭鱼骨矿道收益极稳，且脚下紧贴基岩少掉岩浆。',
      '下界远古残骸峰值在 Y=15（主要分布 Y=8~22），需钻石镐以上挖掘。',
    ]),
    micro: '1.20.1 最佳矿层: 煤96/铜48/铁16/青金石0/金-16/红石钻-59/残骸15。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      playbooks: Object.freeze(['gather', 'survey']),
      failureReasons: Object.freeze(['no_targets_found', 'stalled', 'stall_deferred']),
      oreYDeviated: true,
    }),
  }),
  Object.freeze({
    id: 'mining_branch_and_cave',
    category: 'mining',
    title: '鱼骨分支采矿与天然洞穴/水淹洞穴取舍',
    tags: Object.freeze(['mining', 'branch', 'cave', 'aquifer', '鱼骨', '矿道', '洞穴', '水淹']),
    keywords: Object.freeze(['分支采矿', '鱼骨', '矿道', '天然洞穴', '水淹洞穴', '深板岩', 'branch', 'strip_mine', 'cave', 'aquifer']),
    summary: '前期找铁和煤可探索浅层干燥洞穴（效率高、省镐）；找钻石与红石优先鱼骨矿道（巷道间隔 3 格、高 2 格），兼顾安全与暴露率。',
    tips: Object.freeze([
      '大型深板岩洞穴刷怪密集且常有骨架交叉火力，装备未达全铁+盾牌+火把充足前勿孤身深入。',
      '1.20.1 常见地下含水层（水淹洞穴），若无水肺/门换气手段优先绕行或堵水改道。',
      '矿道入口做明显火把标记（如火把统一插右侧，回城时火把在左侧即朝出口），避免迷路。',
    ]),
    micro: '深层找钻优先封闭鱼骨矿道（间隔3格）；遇含水洞无换气手段先改道。',
    priority: 2,
    cooldownMs: 240_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      playbooks: Object.freeze(['gather']),
      yMax: 0,
      failureReasons: Object.freeze(['no_path', 'insufficient_air', 'stalled']),
    }),
  }),
  Object.freeze({
    id: 'mining_lava_safety',
    category: 'mining',
    title: '地下岩浆防护、黑曜石硬化与挖矿禁忌',
    tags: Object.freeze(['lava', 'mining', 'water_bucket', 'safety', '岩浆', '水桶', '安全', '黑曜石']),
    keywords: Object.freeze(['岩浆', '熔岩', '挖矿安全', '脚下', '头顶', '水桶', '黑曜石', 'lava', 'water_bucket', 'obsidian', 'dig_down']),
    summary: '永不垂直脚下挖空、不贴脸垂直向上猛挖；快捷栏常备水桶与廉价垫脚方块（圆石/泥土），遇岩浆优先浇水造黑曜石通道。',
    tips: Object.freeze([
      'Y=-54 及以下大量生成地下岩浆湖，横挖听见岩浆冒泡声时保持 2 格距离试探。',
      '下界维度（ultrawarm）禁止倒水，需改用防火药水、方块封堵与潜行搭路应对岩浆。',
      '挖到砾石/沙子上方时脚底放火把可快速破坏整柱重力方块，防止窒息。',
    ]),
    micro: '遇岩浆保持2格试探，主世界用水桶硬化通路，下界改方块封堵/抗火。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['vital_emergency', 'death', 'decision_needed']),
      hazards: Object.freeze(['lava', 'fire']),
    }),
  }),
  Object.freeze({
    id: 'mining_fortune_silk',
    category: 'mining',
    title: '时运与精准采集的矿石收益与背包管理',
    tags: Object.freeze(['fortune', 'silk_touch', 'ore', 'mining', '时运', '精准采集', '背包']),
    keywords: Object.freeze(['时运', '精准采集', '粗铁', '粗金', '钻石', '绿宝石', '煤炭', '背包', 'fortune', 'silk_touch', 'raw_iron', 'raw_gold']),
    summary: '1.20.1 时运 III 对粗铁、粗铜、粗金、钻石、煤、红石、青金石、绿宝石均有效（平均收益可达 2.2 倍）；精准采集适合省背包并带回家统一时运敲开。',
    tips: Object.freeze([
      '粗矿（粗铁/粗铜/粗金）9 个可合成粗矿块压缩背包空间，回家再拆开进高炉烧炼。',
      '未出时运镐前，遇到钻石矿脉只需挖够附魔台/钻石镐用量，其余可标地标留待时运 III 再采。',
      '精准采集还能直接回收书架、玻璃、冰块与紫水晶母岩外的普通方块。',
    ]),
    micro: '背包满时可将9粗矿合成粗矿块压缩空间，或先回城存箱再采。',
    priority: 1,
    cooldownMs: 240_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      playbooks: Object.freeze(['gather']),
      failureReasons: Object.freeze(['inventory_full', 'bag_full', 'no_space']),
    }),
  }),

  // --- Combat & Hazard Escape (3) ---
  Object.freeze({
    id: 'combat_shield_crit',
    category: 'combat',
    title: 'Java 1.20.1 攻击冷却、盾牌格挡与跳劈暴击',
    tags: Object.freeze(['combat', 'shield', 'crit', 'cooldown', '战斗', '盾牌', '暴击', '冷却']),
    keywords: Object.freeze(['战斗', '盾牌', '格挡', '暴击', '跳劈', '攻击冷却', '破盾', 'combat', 'shield', 'crit', 'cooldown', 'axe', 'sword']),
    summary: 'Java 1.20.1 必须等武器攻击冷却接近蓄满再出手（剑约 0.625s，斧约 1.0~1.25s）；下落过程中非疾跑攻击触发 1.5 倍暴击，副手举盾可完全挡住正面箭矢与苦力怕爆炸伤害。',
    tips: Object.freeze([
      '手持斧头的卫道士与猪灵蛮兵会造成 5 秒破盾硬直，对付它们以拉扯走位和远程/方块阻挡为主。',
      '多怪围攻时不要原地硬换血：后退卡窄口、利用地形高度差或先拉远进食回满状态再反打。',
      '疾跑第一击可打出高击退，对苦力怕可“疾跑敲一下后退”防引爆。',
    ]),
    micro: '卫道士/猪灵蛮兵会破盾5秒，改拉扯走位或远程/方块阻挡，勿硬举盾换血。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['vital_emergency', 'death', 'decision_needed', 'queue_paused']),
      mobs: Object.freeze(['vindicator', 'piglin_brute']),
    }),
  }),
  Object.freeze({
    id: 'combat_mobs_counters',
    category: 'combat',
    title: '原版常见敌对生物克制要点',
    tags: Object.freeze(['mobs', 'creeper', 'skeleton', 'enderman', 'witch', '怪物', '苦力怕', '骷髅', '末影人']),
    keywords: Object.freeze(['苦力怕', '骷髅', '末影人', '女巫', '溺尸', '蜘蛛', '史莱姆', '幻翼', 'creeper', 'skeleton', 'enderman', 'witch', 'drowned', 'phantom']),
    summary: '针对性克制能大幅降低损耗：苦力怕靠击退与盾牌，骷髅靠举盾反弹/近身压制，末影人搭 2 格高顶棚安全修脚，女巫需爆发秒杀打断喝药，三叉戟溺尸优先贴近或举盾。',
    tips: Object.freeze([
      '末影人高 3 格且怕水：头顶留 2 格高顶棚即可无伤击杀，切忌直视其双眼诱发仇恨。',
      '连续 3 天未睡觉夜间会刷幻翼，定期在床睡一下或室内避夜可避免高空骚扰。',
      '女巫免疫大部分伤害药水并会投掷剧毒/虚弱，血量健康时疾跑近身连斩或远程拉弓解决。',
    ]),
    micro: '苦力怕击退举盾、末影人搭2格顶棚避直视、女巫需近身爆发防喝药。',
    priority: 2,
    cooldownMs: 180_000,
    triggers: Object.freeze({
      events: Object.freeze(['death', 'decision_needed', 'queue_paused']),
      mobs: Object.freeze(['creeper', 'skeleton', 'enderman', 'witch', 'drowned', 'phantom']),
    }),
  }),
  Object.freeze({
    id: 'combat_hazard_escape',
    category: 'combat',
    title: '高空坠落、溺水换气与深坑脱困原则',
    tags: Object.freeze(['escape', 'water', 'breath', 'fall', 'trapped', '脱险', '溺水', '坠落', '换气']),
    keywords: Object.freeze(['坠落', '落地水', '溺水', '换气', '水下', '气泡柱', '岩浆块', '深坑', '脱困', 'mlg', 'drowning', 'bubble_column', 'magma_block', 'escape']),
    summary: '高空坠落前优先瞄准落点倒水桶（下界改用干草块/粉雪/缠怨藤减伤）；水下长距移动提前预留氧气，利用上浮水面、水下门气穴或岩浆块气泡柱（需潜行防烫）补气。',
    tips: Object.freeze([
      'Java 1.20.1 水下放置木门会形成 2 格高永久空气腔，是海底探索最廉价的换气站。',
      '站在岩浆块上按住潜行（Shift）可完全免疫烫伤，同时在水中享受气泡柱瞬间回满氧气。',
      '深坑脱困优先阶梯斜挖或确认上方安全后垫脚上行，禁止在有水流/岩浆/细雪处盲目硬顶。',
    ]),
    micro: '水下可用木门造2格永久气穴或潜行站岩浆气泡柱换气，勿在低氧处死磕。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['vital_emergency', 'death', 'decision_needed', 'queue_paused']),
      hazards: Object.freeze(['drowning', 'suffocation', 'fall']),
      failureReasons: Object.freeze(['insufficient_air', 'vital_trapped']),
    }),
  }),

  // --- Farming, Villagers, Enchanting & Brewing (3) ---
  Object.freeze({
    id: 'farming_crops_animals',
    category: 'farming_magic',
    title: '农田水润半径、甘蔗种植与畜牧繁殖',
    tags: Object.freeze(['farming', 'wheat', 'sugarcane', 'animals', '农田', '小麦', '甘蔗', '畜牧']),
    keywords: Object.freeze(['农田', '种地', '小麦', '种子', '甘蔗', '马铃薯', '胡萝卜', '牛', '猪', '羊', '鸡', '繁殖', 'wheat', 'sugar_cane', 'farmland', 'breed']),
    summary: '1 格水源可湿润同层 9x9（水平半径 4 格）耕地；甘蔗必须紧邻水且种在泥土/草方块/沙子上；隔行混种不同作物可使随机刻生长速度接近翻倍。',
    tips: Object.freeze([
      '在农田边缘加围栏或插满火把，避免踩踏破坏耕地及夜间怪物踏平作物。',
      '牛/羊用小麦繁殖，猪用胡萝卜/马铃薯/甜菜根，鸡用任意种子；繁殖后有 5 分钟冷却。',
      '收割前优先保留至少 1/3 种子或留种田，确保随时能补种循环。',
    ]),
    micro: '1格水源润9x9耕地，甘蔗须紧邻水；耕地防跳踩并保留1/3种子。',
    priority: 1,
    cooldownMs: 240_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed', 'queue_paused']),
      playbooks: Object.freeze(['tend']),
      failureReasons: Object.freeze(['no_water_nearby', 'no_farmland', 'no_seeds']),
    }),
  }),
  Object.freeze({
    id: 'villager_trading_iron',
    category: 'farming_magic',
    title: '村民职业站点、交易刷新与防袭击注意',
    tags: Object.freeze(['villager', 'trading', 'emerald', 'lectern', '村民', '交易', '绿宝石', '讲台']),
    keywords: Object.freeze(['村民', '交易', '讲台', '制箭台', '铁匠', '图书管理员', '绿宝石', '补货', 'villager', 'trade', 'lectern', 'fletching_table', 'mending']),
    summary: '未交易过的普通村民可通过反复拆放工作站点方块（如讲台刷新经验修补书）刷新初始交易；交易一次后职业永久锁定，村民需能接触自己的工作站点才能每天补货 2 次。',
    tips: Object.freeze([
      '制箭师（32 木棍换 1 绿宝石）与农民（作物换绿宝石）是前期最稳的绿宝石来源。',
      '保护村庄务必先插满火把并围墙封门，带“不祥之兆”效果前先喝牛奶再进村，避免触发袭击。',
      '经验修补（Mending）与耐久 III 附魔书是中后期装备永动的核心目标。',
    ]),
    micro: '未交易村民可拆放工作站刷交易；带不祥之兆先喝牛奶再进村防袭击。',
    priority: 1,
    cooldownMs: 300_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed']),
      items: Object.freeze(['emerald', 'lectern', 'fletching_table']),
    }),
  }),
  Object.freeze({
    id: 'enchanting_brewing_1201',
    category: 'farming_magic',
    title: '30 级附魔台布局、铁砧惩罚与实用药水配方',
    tags: Object.freeze(['enchanting', 'brewing', 'anvil', 'potion', '附魔', '炼药', '铁砧', '药水']),
    keywords: Object.freeze(['附魔', '书架', '30级', '青金石', '铁砧', '炼药', '抗火', '治疗', '夜视', '水肺', 'enchant', 'bookshelf', 'anvil', 'brewing', 'fire_resistance', 'water_breathing']),
    summary: '附魔台周围隔 1 格空隙（中间不得放火把或地毯）摆满 15 个书架即可解锁满级 30 级附魔；炼药先用下界疣+水瓶制粗制药水，再加主原料，红石延长时长、萤石增强等级。',
    tips: Object.freeze([
      '抗火药水（粗制药水 + 岩浆膏 + 红石 = 8 分钟）是下界探索和打烈焰人的保命核心。',
      '水肺药水（粗制药水 + 河豚 + 红石 = 8 分钟）与夜视（金胡萝卜）可极大简化海底神殿与沉船探索。',
      '铁砧合并装备按二叉树两两合并（而非一本本硬砸主武器），能显著降低“过于昂贵”等级惩罚。',
    ]),
    micro: '附魔台隔1格空隙围15书架达30级（空隙禁放火把地毯）；炼药先加下界疣。',
    priority: 1,
    cooldownMs: 300_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed']),
      items: Object.freeze(['enchanting_table', 'brewing_stand', 'anvil']),
    }),
  }),

  // --- Late Game: Nether, Fortress, Stronghold, Dragon, Deep Dark (5) ---
  Object.freeze({
    id: 'nether_portal_survival',
    category: 'late_game',
    title: '下界传送门、1:8 坐标换算与猪灵/恶魂防线',
    tags: Object.freeze(['nether', 'portal', 'piglin', 'ghast', '下界', '传送门', '猪灵', '恶魂']),
    keywords: Object.freeze(['下界', '地狱', '传送门', '黑曜石', '金甲', '猪灵', '恶魂', '坐标', 'nether', 'portal', 'obsidian', 'piglin', 'ghast']),
    summary: '主世界与下界水平坐标为 8:1 换算；进下界必穿至少 1 件金甲防止普通猪灵主动敌对（开箱或挖金矿仍会激怒），传送门落地立即用圆石围保护房防恶魂炸灭门。',
    tips: Object.freeze([
      '下界无法倒水，且点床会直接爆炸；务必随身携带打火石与圆石，恶魂火球无法炸毁圆石。',
      '用金锭向猪灵以物易物可稳定获取末影珍珠、抗火药水、黑曜石与灵魂疾行书。',
      '记住下界门坐标并留圆石地标柱，灵魂沙峡谷与玄武岩三角洲地形极险，优先沿安全高度搭桥。',
    ]),
    micro: '下界未穿金甲会被猪灵主动攻击；下界禁水禁床，落地先用圆石护门防恶魂。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['dimension', 'death', 'decision_needed', 'vital_emergency']),
      dimensions: Object.freeze(['the_nether']),
      missingArmorPrefix: 'golden_',
    }),
  }),
  Object.freeze({
    id: 'nether_fortress_blaze',
    category: 'late_game',
    title: '下界要塞搜索、烈焰人刷怪笼与下界疣',
    tags: Object.freeze(['fortress', 'blaze', 'wither_skeleton', 'nether_wart', '要塞', '烈焰人', '凋灵骷髅', '下界疣']),
    keywords: Object.freeze(['下界要塞', '烈焰人', '烈焰棒', '下界疣', '凋灵骷髅', '刷怪笼', 'fortress', 'blaze', 'blaze_rod', 'wither_skeleton', 'nether_wart']),
    summary: '下界要塞沿南北向长桥延伸，主要产出烈焰棒（合成末影之眼与酿造台）和下界疣（所有增益药水基底）；至少刷够 6~8 根烈焰棒再准备寻找要塞。',
    tips: Object.freeze([
      '打烈焰人喝抗火药水可免疫火球灼烧，配盾牌与弓/雪球可极低风险刷烈焰棒。',
      '凋灵骷髅高约 2.4 格：在要塞走廊过道距地面第 3 格横搭一排方块即可卡住它们安全输出。',
      '离开要塞前记得顺手带走几块灵魂沙与下界疣，回家建室内种植区即可量产药水。',
    ]),
    micro: '打烈焰人喝抗火+举盾，走廊第3格横搭方块可卡住2.4格高凋灵骷髅。',
    priority: 2,
    cooldownMs: 180_000,
    triggers: Object.freeze({
      events: Object.freeze(['vital_emergency', 'death', 'decision_needed']),
      dimensions: Object.freeze(['the_nether']),
      mobs: Object.freeze(['blaze', 'wither_skeleton']),
    }),
  }),
  Object.freeze({
    id: 'stronghold_eye_of_ender',
    category: 'late_game',
    title: '末影之眼三角定位要塞与末地门激活',
    tags: Object.freeze(['stronghold', 'eye_of_ender', 'end_portal', '要塞', '末影之眼', '末地门']),
    keywords: Object.freeze(['要塞', '主世界要塞', '末影之眼', '末地传送门', '三角定位', '蠹虫', 'stronghold', 'eye_of_ender', 'end_portal', 'silverfish']),
    summary: '准备 12~16 颗末影之眼（约 20% 投掷碎裂率）：长途移动每隔 200~300 格投掷一次，或相距百格各投一次做两射线交点；当眼睛向下坠入地下时在附近安全竖井/阶梯下挖。',
    tips: Object.freeze([
      '末地传送门最多需要 12 颗末影之眼补齐，进门前在门口设床定重生点并放补给箱。',
      '门前刷怪笼会刷蠹虫，先插满火把或敲掉刷怪笼，避免被推入下方岩浆池。',
      '若主世界要塞被洞穴切碎，重点检查石砖走廊与图书馆附近隐藏通道。',
    ]),
    micro: '末地门前先设床定重生点并敲掉蠹虫刷怪笼，备12~16颗末影之眼。',
    priority: 2,
    cooldownMs: 240_000,
    triggers: Object.freeze({
      events: Object.freeze(['decision_needed']),
      dimensions: Object.freeze(['overworld']),
      items: Object.freeze(['ender_eye']),
    }),
  }),
  Object.freeze({
    id: 'end_dragon_fight',
    category: 'late_game',
    title: '末影龙实战流程：黑曜石柱水晶与安全输出',
    tags: Object.freeze(['end', 'dragon', 'crystal', 'enderman', '末地', '末影龙', '水晶', '水桶']),
    keywords: Object.freeze(['末影龙', '末地', '水晶', '龙息', '黑曜石柱', '缓慢降落', '南瓜头', '床炸龙', 'ender_dragon', 'end_crystal', 'slow_falling']),
    summary: '进末地优先拆掉全部黑曜石柱上的末地水晶（铁栏杆柱搭方块靠近，放方块挡爆炸再敲），随后等龙落回中心喷泉时用剑/斧贴龙首下方输出，远离紫色龙息池。',
    tips: Object.freeze([
      '必带弓箭、水桶（击飞保命+驱赶末影人）、大量垫脚方块、抗摔/缓慢降落药水与足够熟食。',
      '进入末地平台若刷在虚空边缘，潜行搭桥到主岛并用方块留退路；不要直视周围末影人。',
      '可用玻璃瓶右键龙息收集龙息药水材料，击杀后别忘拿经验并谨慎用末影珍珠穿折跃门。',
    ]),
    micro: '进末地先拆柱顶水晶，潜行搭桥避虚空与末影人视线，远离紫色龙息。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['dimension', 'death', 'vital_emergency', 'decision_needed']),
      dimensions: Object.freeze(['the_end']),
    }),
  }),
  Object.freeze({
    id: 'deep_dark_warden',
    category: 'late_game',
    title: '深暗之域静音潜行、羊毛隔音与规避监守者',
    tags: Object.freeze(['deep_dark', 'warden', 'sculk', 'wool', '深暗之域', '监守者', '幽匿', '羊毛']),
    keywords: Object.freeze(['深暗之域', '远古城市', '监守者', '幽匿', '尖啸体', '感测体', '羊毛', '潜行', 'deep_dark', 'ancient_city', 'warden', 'sculk', 'wool']),
    summary: '深暗之域与远古城市核心机制是声音震动：全程按住潜行（Shift）、踩羊毛行动并用羊毛包住感测体/宝箱四周隔绝震动；触发 4 次天然幽匿尖啸体将召唤监守者。',
    tips: Object.freeze([
      '带足羊毛、锄头（快速清幽匿块与尖啸体）与雪球（远投引开监守者注意力）。',
      '监守者血量高达 500 且音爆穿透护甲与盾牌，纯生存遇到召唤优先静音潜行拉远 48 格以上等待其 60 秒后钻地消失。',
      '进城前标记撤离阶梯与临时安全箱，拿到迅捷潜行附魔书优先回传存档。',
    ]),
    micro: '监守者音爆穿透护甲盾牌！立刻静音潜行拉远48格等60秒钻地消失。',
    priority: 3,
    cooldownMs: 120_000,
    triggers: Object.freeze({
      events: Object.freeze(['vital_emergency', 'death', 'decision_needed']),
      mobs: Object.freeze(['warden']),
    }),
  }),
]);

export interface KnowledgeCardTrigger {
  readonly events?: readonly string[];
  readonly dimensions?: readonly string[];
  readonly yMin?: number;
  readonly yMax?: number;
  readonly playbooks?: readonly string[];
  readonly failureReasons?: readonly string[];
  readonly hazards?: readonly string[];
  readonly mobs?: readonly string[];
  readonly items?: readonly string[];
  readonly hpMax?: number;
  readonly foodMax?: number;
  readonly missingArmorPrefix?: string;
  readonly oreYDeviated?: boolean;
  readonly noTorchesWithLogs?: boolean;
}

export interface SurvivalKnowledgeCard {
  readonly id: string;
  readonly category: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly keywords: readonly string[];
  readonly summary: string;
  readonly tips: readonly string[];
  readonly micro: string;
  readonly priority: number;
  readonly cooldownMs: number;
  readonly triggers: KnowledgeCardTrigger;
}

export interface KnowledgeTriggerContext {
  eventType?: unknown;
  dimension?: unknown;
  y?: unknown;
  hp?: unknown;
  food?: unknown;
  playbook?: unknown;
  failureReason?: unknown;
  hazards?: unknown;
  mobs?: unknown;
  items?: unknown;
  armorNames?: unknown;
  hasGoldArmor?: unknown;
  noTorchesWithLogs?: unknown;
  [key: string]: unknown;
}

const CARD_BY_ID: Map<string, SurvivalKnowledgeCard> = new Map(
  SURVIVAL_KNOWLEDGE_CARDS.map((card) => [card.id, card])
);

export function getSurvivalKnowledgeCard(id: string): SurvivalKnowledgeCard | null {
  if (typeof id !== 'string') return null;
  return CARD_BY_ID.get(id.trim()) ?? null;
}

function tokenizeQuery(raw: unknown): string[] {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!clean) return [];
  const tokens = new Set<string>();
  // ASCII words / numbers / hyphenated tokens (e.g. y=-59, 1.20.1, iron_pickaxe)
  for (const m of clean.matchAll(/[a-z0-9_.-]+/g)) {
    if (m[0].length >= 2) tokens.add(m[0]);
  }
  // CJK contiguous spans + bigrams for zero-dep Chinese keyword matching
  for (const m of clean.matchAll(/[\u4e00-\u9fff]+/g)) {
    const span = m[0];
    tokens.add(span);
    if (span.length >= 2) {
      for (let i = 0; i < span.length - 1; i++) {
        tokens.add(span.slice(i, i + 2));
      }
    }
  }
  return [...tokens];
}

function normalizeDim(dim: unknown): string | null {
  if (typeof dim !== 'string' || !dim.trim()) return null;
  return dim.trim().toLowerCase().replace(/^minecraft:/, '');
}

function normalizeTokenList(list: unknown): Set<string> {
  const out = new Set<string>();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().replace(/^minecraft:/, '');
    if (clean) out.add(clean);
  }
  return out;
}

/**
 * Pure synchronous declarative trigger matcher for the 20 built-in 1.20.1 cards.
 */
export function matchKnowledgeTriggers(
  ctx: KnowledgeTriggerContext = {},
  { forgottenIds = null }: { forgottenIds?: Set<string> | readonly string[] | null } = {}
) {
  const forgotten = forgottenIds instanceof Set
    ? forgottenIds
    : new Set(Array.isArray(forgottenIds) ? forgottenIds : []);
  const eventType = typeof ctx.eventType === 'string' ? ctx.eventType.trim() : '';
  const dim = normalizeDim(ctx.dimension);
  const y = typeof ctx.y === 'number' && Number.isFinite(ctx.y) ? Math.floor(ctx.y) : null;
  const hp = typeof ctx.hp === 'number' && Number.isFinite(ctx.hp) ? ctx.hp : null;
  const food = typeof ctx.food === 'number' && Number.isFinite(ctx.food) ? ctx.food : null;
  const playbook = typeof ctx.playbook === 'string' ? ctx.playbook.trim().toLowerCase() : null;
  const failureReason = typeof ctx.failureReason === 'string' ? ctx.failureReason.trim().toLowerCase() : null;
  const hazards = normalizeTokenList(ctx.hazards);
  const mobs = normalizeTokenList(ctx.mobs);
  const items = normalizeTokenList(ctx.items);
  const armorNames = normalizeTokenList(ctx.armorNames);
  const hasGoldArmor = typeof ctx.hasGoldArmor === 'boolean'
    ? ctx.hasGoldArmor
    : [...armorNames].some((n) => n.startsWith('golden_'));
  const noTorchesWithLogs = ctx.noTorchesWithLogs === true;

  const matches = [];
  for (const card of SURVIVAL_KNOWLEDGE_CARDS as readonly SurvivalKnowledgeCard[]) {
    if (forgotten.has(card.id)) continue;
    const tr: KnowledgeCardTrigger | undefined = card.triggers;
    if (!tr) continue;

    if (tr.events?.length && (!eventType || !tr.events.includes(eventType))) continue;
    if (tr.dimensions?.length && (!dim || !tr.dimensions.includes(dim))) continue;
    if (typeof tr.yMin === 'number' && Number.isFinite(tr.yMin) && (y === null || y < tr.yMin)) continue;
    if (typeof tr.yMax === 'number' && Number.isFinite(tr.yMax) && (y === null || y > tr.yMax)) continue;
    if (tr.playbooks?.length && (!playbook || !tr.playbooks.includes(playbook))) continue;

    let score = (card.priority ?? 1) * 10;
    let specificHits = 0;
    let microOverride: string | null = null;

    if (tr.missingArmorPrefix) {
      const prefix = tr.missingArmorPrefix;
      const missing = prefix === 'golden_'
        ? !hasGoldArmor
        : ![...armorNames].some((n) => n.startsWith(prefix));
      if (!missing) continue;
      score += 12;
      specificHits++;
    }

    if (tr.oreYDeviated) {
      const dev = isOreYDeviated([...items], y, dim ?? 'overworld');
      if (!dev || !dev.deviated) continue;
      score += 18;
      specificHits++;
      microOverride = dev.wrongDimension
        ? `${dev.ore}在${dev.band.dimension}最佳Y=${dev.band.bestY}(当前维度${dim ?? 'unknown'})`
        : `${dev.ore}最佳Y=${dev.band.bestY}(当前Y=${dev.currentY}),建议到Y=${dev.band.recommendMinY}~${dev.band.recommendMaxY}采矿`;
    }

    if (tr.noTorchesWithLogs) {
      if (!noTorchesWithLogs) continue;
      score += 8;
      specificHits++;
    }

    const hasHpMax = typeof tr.hpMax === 'number' && Number.isFinite(tr.hpMax);
    const hasFoodMax = typeof tr.foodMax === 'number' && Number.isFinite(tr.foodMax);
    const hasConditionGroup = Boolean(
      tr.hazards?.length ||
      tr.mobs?.length ||
      tr.failureReasons?.length ||
      tr.items?.length ||
      hasHpMax ||
      hasFoodMax
    );

    if (hasConditionGroup) {
      let groupMatched = false;
      if (tr.hazards?.length && tr.hazards.some((h) => hazards.has(h))) {
        groupMatched = true;
        score += 14;
        specificHits++;
      }
      if (tr.mobs?.length && tr.mobs.some((m) => mobs.has(m))) {
        groupMatched = true;
        score += 14;
        specificHits++;
      }
      if (tr.failureReasons?.length && failureReason && tr.failureReasons.includes(failureReason)) {
        groupMatched = true;
        score += 10;
        specificHits++;
      }
      if (tr.items?.length && tr.items.some((it) => items.has(it))) {
        groupMatched = true;
        score += 8;
        specificHits++;
      }
      if (hasHpMax && hasFoodMax) {
        if (hp !== null && food !== null && hp <= tr.hpMax! && food <= tr.foodMax!) {
          groupMatched = true;
          score += 10;
          specificHits++;
        }
      } else if (hasHpMax && hp !== null && hp <= tr.hpMax!) {
        groupMatched = true;
        score += 8;
        specificHits++;
      } else if (hasFoodMax && food !== null && food <= tr.foodMax!) {
        groupMatched = true;
        score += 8;
        specificHits++;
      }
      if (!groupMatched) continue;
    }

    matches.push({
      id: card.id,
      card,
      tip: microOverride ?? card.micro,
      priority: card.priority ?? 1,
      cooldownMs: card.cooldownMs ?? 180_000,
      score: score + specificHits * 2,
    });
  }

  matches.sort((a, b) => b.score - a.score || b.priority - a.priority || a.id.localeCompare(b.id));
  return matches;
}

export function searchSurvivalKnowledge({ query = '', category = null, tags = null, limit = 5 }: { query?: unknown; category?: string | null; tags?: readonly unknown[] | null; limit?: number } = {}) {
  const maxResults = Math.max(1, Math.min(20, Number.isSafeInteger(limit) ? limit : 5));
  const cleanCategory = typeof category === 'string' && category.trim() ? category.trim().toLowerCase() : null;
  const tagSet = Array.isArray(tags)
    ? new Set<string>(tags.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))
    : null;
  const cleanQuery = String(query ?? '').trim().toLowerCase();
  const tokens = tokenizeQuery(cleanQuery);

  const scored = [];
  for (const card of SURVIVAL_KNOWLEDGE_CARDS) {
    if (cleanCategory && card.category !== cleanCategory) continue;
    if (tagSet && tagSet.size > 0) {
      const cardTagLower = new Set([
        ...card.tags.map((t) => t.toLowerCase()),
        ...card.keywords.map((k) => k.toLowerCase()),
        card.category,
      ]);
      let tagMatched = false;
      for (const t of tagSet) {
        if (cardTagLower.has(t)) { tagMatched = true; break; }
      }
      if (!tagMatched) continue;
    }

    if (!cleanQuery) {
      scored.push({ card, score: 1 });
      continue;
    }

    const idLower = card.id.toLowerCase();
    const titleLower = card.title.toLowerCase();
    const summaryLower = card.summary.toLowerCase();
    const tipsLower = card.tips.join(' ').toLowerCase();
    const tagsLower = card.tags.map((t) => t.toLowerCase());
    const keywordsLower = card.keywords.map((k) => k.toLowerCase());

    let score = 0;
    if (idLower === cleanQuery) score += 20;
    else if (idLower.includes(cleanQuery)) score += 10;
    if (titleLower.includes(cleanQuery)) score += 12;
    if (tagsLower.some((t) => t === cleanQuery) || keywordsLower.some((k) => k === cleanQuery)) score += 12;
    if (summaryLower.includes(cleanQuery)) score += 6;
    if (tipsLower.includes(cleanQuery)) score += 4;

    for (const tok of tokens) {
      if (tok === cleanQuery) continue;
      if (idLower.includes(tok)) score += 4;
      if (tagsLower.some((t) => t === tok) || keywordsLower.some((k) => k === tok)) score += 6;
      else if (tagsLower.some((t) => t.includes(tok)) || keywordsLower.some((k) => k.includes(tok))) score += 3;
      if (titleLower.includes(tok)) score += 4;
      if (summaryLower.includes(tok)) score += 2;
      if (tipsLower.includes(tok)) score += 1;
    }

    if (score > 0) scored.push({ card, score });
  }

  scored.sort((a, b) => b.score - a.score || a.card.id.localeCompare(b.card.id));
  const results = scored.slice(0, maxResults).map(({ card, score }) => ({
    id: card.id,
    category: card.category,
    title: card.title,
    summary: card.summary,
    tips: [...card.tips],
    tags: [...card.tags],
    score,
  }));

  return {
    query: cleanQuery,
    category: cleanCategory,
    total_cards: SURVIVAL_KNOWLEDGE_CARDS.length,
    matched: scored.length,
    results,
  };
}
