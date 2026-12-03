import {
  LIMITS,
  CONNECTION_STATES as C,
  MINERAL_CATEGORY_ITEMS,
  formatItemZh,
  isHighValueDrop,
  isSafeFood,
  isValidPoint,
  matchResourceCategory,
  matchResourceCategoryLabel,
  toCellKey,
} from '../contracts/index.js';
import { isHostileEntity, isOwnerStopPhrase } from '../policy/index.js';
import { AUTONOMY_TIERS } from '../body/autonomy-stack.js';
import { raycastFirstHit } from '../body/navigation/work-geometry.js';

export const DEFAULT_OWNER_ACK_COOLDOWN_MS = LIMITS.SAY_MIN_INTERVAL_MS;
export const DEFAULT_AMBIENT_COOLDOWN_MS = 18_000;
export const DEFAULT_OWNER_AWAY_THRESHOLD_MS = 60_000;

const FACT_LIFE_MS = 3000;
const PICKUP_WINDOW_MS = 900;
const OFFER_WINDOW_MS = 6000;
const RECENT_LINES = 4;
const WEATHER_LINES: Record<string, string[]> = {
  clear: ['雨停啦，云终于肯让路了。', '放晴了，伞的事先不用想啦。'],
  rain: ['外头下雨啦，矿镐可没带伞。', '外面落雨了，今天的背景音换成滴滴答答。'],
  thunder: ['打雷了！耳朵比矿镐先吓一跳。', '轰一声，打雷啦。咱留个神。'],
};
const AMBIENT_LINES: Record<string, string[]> = {
  dusk: ['太阳快收工啦。', '哎，天快黑了。'],
  night: ['入夜啦，暗处多看一眼。', '天黑了，留神脚边。'],
  ownerNear: ['哎，你回来啦。', '又见到你啦，单刷先告一段落。'],
  drowning: ['呼，喘上气了。', '能喘气了！这口气可算续上了。'],
  escape: ['呼，刚才那阵危险过去了。', '脱险啦，我先缓口气。'],
};
const BIOME_ZH: Record<string, string> = {
  plains:'平原', desert:'沙漠', swamp:'沼泽', mangrove_swamp:'红树林', cherry_grove:'樱花林',
  forest:'森林', taiga:'针叶林', snowy_plains:'雪原', badlands:'恶地', jungle:'丛林',
  mushroom_fields:'蘑菇岛', lush_caves:'繁茂洞穴', dripstone_caves:'溶洞', deep_dark:'深暗之域',
};
const SIGHT_LINES: Record<string, string[]> = {
  diamond_ore: ['看见钻石矿啦！到手再报数。', '噢，蓝点点！这边有钻石矿。'],
  ancient_debris: ['远古残骸！这趟眼睛挺争气。', '看见远古残骸啦，先认准这块。'],
  creeper: ['苦力怕在冒火花，先让它一让。', '苦力怕的引信亮了，离它远点！'],
};
const NEXT_LINES: Record<string, string[]> = {
  survey: ['我先摸摸这片的底。', '先让我四下瞧一圈。'],
  gather: ['该找材料啦，到手再报数。', '我去找这趟要的材料，眼睛睁大点。'],
  travel: ['下一站，走着！', '腿脚准备好啦，这就出发。'],
  transfer: ['轮到我理物资啦。', '我来挪挪这些东西，数清再报。'],
  sustain: ['先顾补给，把小命养好。', '我先补一补，活儿不急这一下。'],
  produce: ['轮到手艺活儿啦。', '好，我来做这批东西。'],
  place: ['来，一块一块搭。', '我来放这几块，放稳再说。'],
  tend: ['我去照看一下农场。', '轮到田里的活儿啦。'],
};
const DONE_LINES: Record<string, string[]> = {
  survey: ['这片看过啦，心里有数了。', '好，这一带我瞧过一圈啦。'],
  gather: ['齐啦！这趟要的数够了。', '到数啦，这趟材料收齐了。'],
  travel: ['到啦，脚能歇歇了。', '嘿，地方走对了，已经到了。'],
  transfer: ['物资这份理妥啦。', '这批东西都过完手啦。'],
  sustain: ['补给妥啦，缓过来了。', '好，补给这关过啦。'],
  produce: ['做齐啦！这份可以收工了。', '成啦，要做的这一批够数了。'],
  place: ['这批放稳了，我对过方块啦。', '好，这一步的方块都对上了。'],
  tend: ['这份农活妥了。', '好，农场这一步照看完啦。'],
};
const separation = (a: any, b: any): number => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const bareName = (name: any): string => typeof name==='string' ? name.replace(/^minecraft:/,'') : '';
const blockPos = (block: any): any => block.samplePos ?? block.pos;
const rareBlockName = (block: any): string | null => {
  const name = bareName(block.block ?? block.name).replace(/^deepslate_(?=diamond_ore$)/, '');
  return name === 'diamond_ore' || name === 'ancient_debris' ? name : null;
};
const isFusingCreeper = (entity: any): boolean => bareName(entity.name) === 'creeper' && entity.fusing === true &&
  entity.type !== 'player' && entity.category !== 'player';

function tacticalSightings(frame: any): Map<string, string> {
  const sightings = new Map<string, string>();
  for (const block of frame?.targets ?? []) {
    if (block.state !== 'visible') continue;
    const name = rareBlockName(block), pos = blockPos(block);
    if (!name || !isValidPoint(pos)) continue;
    // Group nearby ore samples into one vein rather than remarking on each exposed cell.
    const vein = toCellKey({ x:pos.x/8, y:pos.y/8, z:pos.z/8 });
    sightings.set(`${name}:${vein}`, name);
  }
  const fuse = frame?.threats?.visibleFusingCreeper;
  const id = fuse?.spawnKey ?? fuse?.uuid ?? fuse?.id;
  if (id != null && fuse.state === 'visible' && fuse.fusing === true)
    sightings.set(`creeper:${id}`, 'creeper');
  return sightings;
}

const ACTION_ZH: Record<string, string> = Object.freeze({
  'mc.dig': '正在挖方块',
  'mc.move': '正在赶路',
  'mc.use': '正忙手上这一下',
  'mc.attack': '正应付旁边的敌怪',
  'mc.window': '正忙着眼前的格子',
  'mc.equip': '正换装备',
  'mc.drop': '正腾手里的东西',
});

const PLAYBOOK_ZH: Record<string, string> = Object.freeze({
  survey: '正在探查周边',
  gather: '正在采集资源',
  travel: '正在赶路',
  transfer: '正在整理物资',
  sustain: '正在补给休整',
  produce: '正在制作冶炼',
  place: '正在放置建造',
  tend: '正在照料农牧',
});

const HOSTILE_ZH: Record<string, string> = Object.freeze({
  zombie: '僵尸',
  zombie_villager: '僵尸村民',
  husk: '尸壳',
  drowned: '溺尸',
  skeleton: '骷髅',
  stray: '流浪者',
  wither_skeleton: '凋灵骷髅',
  creeper: '苦力怕',
  spider: '蜘蛛',
  cave_spider: '洞穴蜘蛛',
  enderman: '末影人',
  witch: '女巫',
  slime: '史莱姆',
  magma_cube: '岩浆怪',
  phantom: '幻翼',
  pillager: '掠夺者',
  vindicator: '卫道士',
  evoker: '唤魔者',
  ravager: '劫掠兽',
  blaze: '烈焰人',
  ghast: '恶魂',
  piglin_brute: '猪灵蛮兵',
  hoglin: '疣猪兽',
  zoglin: '僵尸疣猪兽',
  silverfish: '蠹虫',
  guardian: '守卫者',
  warden: '监守者',
});

function hostileLabel(target: any): string | null {
  if (typeof target !== 'string') return null;
  const name = target.replace(/^minecraft:/, '');
  return Object.hasOwn(HOSTILE_ZH, name) ? HOSTILE_ZH[name] : null;
}

const ALL_MINERAL_ITEMS = new Set([
  ...Object.values(MINERAL_CATEGORY_ITEMS).flat(),
  'charcoal',
  'quartz',
  'ancient_debris',
  'netherite_scrap',
  'netherite_ingot',
]);

const SPECIFIC_ITEM_EXTRACT_RE = /(?:下界合金|钻石|深板岩|黄金|去皮)?(?:木|石|铁|金|钻石|下界合金|皮革|锁链)?(?:镐|剑|斧|锹|铲|锄|头盔|胸甲|护腿|靴子)|水桶|岩浆桶|铁桶|火把|盾牌|打火石|面包|牛排|熟猪排|苹果|金苹果|胡萝卜|马铃薯|土豆|甜菜根|小麦种子|甜菜种子|小麦|甘蔗|西瓜|南瓜|弓|弩|箭|床|工作台|熔炉|高炉|烟熏炉|木炭|煤炭|铁矿石?|粗铁|铁锭|金矿石?|粗金|金锭|钻石矿?|绿宝石|青金石|红石|黑曜石|圆石|石头|原木|木板|木头|木棍|纸|书|皮革|羽毛|线|骨头|火药/;

const GENERIC_CLASS_RULES = Object.freeze([
  { re: /(?<![木石铁金钻合])镐/, match: (n: any) => n.endsWith('_pickaxe'), label: '镐' },
  { re: /(?<![木石铁金钻合])剑/, match: (n: any) => n.endsWith('_sword'), label: '剑' },
  { re: /(?<![木石铁金钻合])斧/, match: (n: any) => n.endsWith('_axe'), label: '斧' },
  { re: /(?<![木石铁金钻合])(?:锹|铲)/, match: (n: any) => n.endsWith('_shovel'), label: '锹' },
  { re: /(?<![木石铁金钻合])锄/, match: (n: any) => n.endsWith('_hoe'), label: '锄' },
  { re: /(?<![小甜南西]瓜?|麦|菜)种子/, match: (n: any) => n.endsWith('_seeds'), label: '种子' },
  { re: /食物|吃的|口粮/, match: (n: any) => isSafeFood(n), label: '食物' },
  { re: /床/, match: (n: any) => n.endsWith('_bed'), label: '床' },
  { re: /矿石?|矿产/, match: (n: any) => ALL_MINERAL_ITEMS.has(n) || n.endsWith('_ore') || n.startsWith('raw_'), label: '矿石' },
]);

const ISSUE_ZH_MAP: Record<string, string> = Object.freeze({
  BAD_ARGUMENT: '刚才参数或条件没对上',
  UNCONFIRMED_EFFECT: '刚才动作没收到服务端确认，先稳了一步',
  PAUSED_BY_REFLEX: '刚才先避开了一点危险状况',
  TIMED_OUT: '刚才那步超时没过去',
  CONNECTION_LOST: '刚才连接抖了一下',
  JOB_CANCELLED: '刚才那步已经收住停下来了',
  STOPPED_BY_OWNER: '刚才按你的意思停手了',
  BUSY: '刚才手头正占着，缓了一拍',
  unconfirmed_effect: '刚才动作没收到服务端确认，先稳了一步',
  paused_by_reflex: '刚才先避开了一点危险状况',
  no_craftable_recipe: '手里材料还不够凑出配方',
  missing_crafting_table: '身边还没工作台',
  missing_materials: '手里材料还不够',
  target_missing: '附近没看到目标',
  no_targets_found: '附近没找到对应目标',
  out_of_reach: '那边有点够不着',
  no_path: '那边一时绕不过去',
  goal_unreachable: '那边暂时走不过去',
  inventory_full: '背包快装满了，得腾点格',
  needs_tool: '得先换把趁手的工具',
  drowning_escape_failed: '刚才在水里没找到顺路浮上去',
});

function humanizeIssueReason(reason: any): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(ISSUE_ZH_MAP, trimmed)) return ISSUE_ZH_MAP[trimmed];
  if (/[\u4e00-\u9fff]/.test(trimmed) && !/[A-Z0-9_]{3,}|[a-z]+_[a-z]+/.test(trimmed)) return trimmed;
  return '刚才遇到点小状况卡了一下';
}

const IMPERATIVE_PREFIX_RE = /(?:帮我(?!看|查)|去帮|顺便|待会|等会儿?|快去|快回|快过来|给我(?!看)|麻烦你?去|请去|准备去)/;
const IMPERATIVE_DIRECTIVE_RE = /(?:过来|跟着我|跟我来|回家吧|回来吧|走吧|出发|去挖|去砍|去打|去杀|去找|去采|去拿|去放|去建|去造|去盖|去做|去烧|去炼|去合成|去睡|去吃|做把|做个|造个|盖个|建个|烧一|炼一|合成一|挖点|砍点|采点|找点|拿点|拿把|拿个|放个|给我拿|给我做|帮我挖|帮我砍|帮我打|帮我造|帮我做|帮我烧|帮我拿|帮我找|把.+(?:放|存|扔|丢|给|拿|带|交|递|送|搬|取)|(?:副手|主手|左手|右手)(?:里|上)?(?:放|拿|切(?:换)?|换(?:成|上|为)?|装(?:上)?|举(?:起)?|配)(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\s]|(?:有怪|遇怪|遇敌|遇到怪|见到怪|看到怪|看见怪|被打|挨打).*(?:切|换|举|拿|用|挡|防|打|跑|撤|退|躲))/;

const ORDER_CLAUSES = /[，,。！!；;\n]+/;
const CN_ORDER_LEAD = /^(?:(?:请|麻烦|拜托|你|先|现在|接着|然后|改(?:成|为)?|转去|立刻|马上|赶快|赶紧|快点|快速|快|帮我|给我|去(?=帮我))\s*)+/;
const CN_ORDER = /^(?:回(?:家|基地|营地|来|去)|过来|跟(?:着我|我来)(?:[吧呀啊]|$)|出发|走吧|前往.+|换个地方|(?:去)?(?:挖|砍|采|捡|找|拿|放|带|建|造|盖|做|烧|炼|合成|睡|吃|打|种|整理|清理|修|补|扔|丢|换上|穿上|脱下|切(?:换)?(?:到|成|为)?|换(?:成|为)|装上|举(?:起)?)\s*(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\s]|把.+(?:放|存|扔|丢|给|拿|带|交|递|送|搬|取|补|修)|(?:副手|主手|左手|右手)(?:里|上)?(?:放|拿|切(?:换)?|换(?:成|上|为)?|装(?:上)?|举(?:起)?|配)\s*(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\s]|(?:(?:如果|要是|一旦|等会儿?)?(?:有怪|遇怪|遇敌|遇到怪|见到怪|看到怪|看见怪|被打|挨打|遇险)).*(?:切|换|举|拿|用|防|挡|打|撤|跑|退|躲))/;
const EN_ORDER = /^(?:(?:please|first|then|instead|now|go(?:\s+and)?)\s+)*(?:come (?:here|back)|go (?:home|back|to\s+\S+)|return (?:home|to\s+\S+)|follow me|(?:mine|dig|collect|pick up|gather|find|craft|build|place|bring|drop|equip)\s+\S+)/i;
const CANCEL_CURRENT_TASK = /^(?:(?:先)?(?:别|不要)(?:再)?\s*(?:挖|砍|打|攻击|追|采|建|捡|走|干|做|继续)了|don['’]t (?:dig|mine|chop|attack|follow|continue))$/i;

function isOrderClause(clause: string): boolean {
  if (/[？?]$|(?:没有|没|吗|么|呢|什么|啥|怎么样|咋样)$/.test(clause)) return false;
  const rest = clause.replace(CN_ORDER_LEAD, '').trim();
  return CN_ORDER.test(rest) || EN_ORDER.test(clause);
}

export function classifyOwnerOrder(text: any): 'stop' | 'directive' | null {
  const clauses = String(text ?? '').trim().split(ORDER_CLAUSES).map(clause => clause.trim()).filter(Boolean);
  const replacement = clauses.findIndex(isOrderClause);
  // “别挖了，先回家” replaces a task. An explicit “停手” still wins in any clause.
  if (clauses.some((clause, i) => !(i < replacement && CANCEL_CURRENT_TASK.test(clause)) && isOwnerStopPhrase(clause))) {
    return 'stop';
  }
  return replacement < 0 ? null : 'directive';
}

export function isOwnerDirectiveOrCorrection(text: any): boolean {
  return classifyOwnerOrder(text) === 'directive';
}

const NONFACTUAL_QUERY_RE = /^(?:你)?(?:不是|不对|别|不要|该|应该|穿上|脱下|卸下|换上)|为什么|为何|为啥|怎么(?!样)|如何|(?<!在)做(?:啥|什么)|\b(?:why|how (?:to|do|should|come))\b/i;
const BOX_ZH = '(?:储物箱|末影箱|箱子|木桶|熔炉|容器)';
const BOX_EN = '(?:chests?|barrels?|furnaces?|containers?)';
const BOX_SUBJECT = `(?:附近的?|[这那]个)?${BOX_ZH}`;
const BOX_INSIDE = '(?:里(?:面)?|内|中)';
const CLAUSE_CHAR = '[^，。！？,.?!；;]';
const QUESTION_END = '[？?。！!.]*$';
const CONTAINER_QUERY_RE = new RegExp(`${BOX_ZH}|\\b${BOX_EN}\\b`, 'i');
const CONTAINER_CONTENTS_RE = new RegExp(
  `^(?:请问|(?:帮我|给我)?(?:看|查)(?:一下)?)?${BOX_SUBJECT}${BOX_INSIDE}?(?:现在|目前)?(?:还|都)?` +
  `(?:(?:有(?:啥|什么|多少|几|没有|没)|剩(?:多少|几)|(?:装|放|存)(?:了|着)?(?:啥|什么|多少|几))${CLAUSE_CHAR}*` +
  `|有${CLAUSE_CHAR}+(?:吗|没有|没))${QUESTION_END}`,
);
const CONTAINER_POSITION_RE = new RegExp(
  `^(?:${BOX_SUBJECT}在?哪(?:里|儿|边)?|哪(?:里|儿)?(?:有|[放存]着)${BOX_ZH}` +
  `|where (?:is|are) (?:the )?${BOX_EN})${QUESTION_END}`, 'i',
);
const CONTAINER_ITEM_LOCATION_RE = new RegExp(
  `^(?:(?:${BOX_ZH}${BOX_INSIDE})?哪(?:里|儿)?[放存]着${CLAUSE_CHAR}+` +
  `|${CLAUSE_CHAR}+?在哪(?:个|口)${BOX_ZH}${BOX_INSIDE}?` +
  `|哪(?:个|口)${BOX_ZH}${BOX_INSIDE}?(?:有|放着|存着)${CLAUSE_CHAR}+` +
  `|which ${BOX_EN} (?:has|holds|contains) ${CLAUSE_CHAR}+)${QUESTION_END}`, 'i',
);
const ENGLISH_CONTAINER_CONTENTS_RE = new RegExp(
  `^(?:(?:what(?:'s| is| are)|(?:how (?:much|many)|is there|are there) ${CLAUSE_CHAR}+) in (?:the |this |that )?${BOX_EN}` +
  `|does (?:the|this|that) ${BOX_EN} have ${CLAUSE_CHAR}+)${QUESTION_END}`, 'i',
);
const CONTAINER_OVERVIEW_RE = /(?:有|装|放|存)(?:了|着)?(?:什么|啥)|(?:有没有|有)(?:东西|物品)|多少(?:东西|物品)|^what(?:'s| is| are) in/i;
const GEAR_QUERY_RE = /(?:穿(?:着|的)?(?:什么|啥)|身上穿(?:着|了)?(?:什么|啥)?|(?:副手|主手|手里|手上)(?:里|上)?(?:(?:拿|握|装|放|带)(?:着|了|的)?|是|有)(?:什么|啥|哪个|啥东西|吗|没)|(?:装备|护甲|盔甲|防具)(?:怎么样|咋样|如何|还有|有(?:什么|啥|多少|没|吗)|是(?:什么|啥)|满了吗|够吗|坏了吗|耐久|情况|状态|呢|[？?])|(?:什么|啥|哪[套个件把])(?:装备|护甲|盔甲|防具)|(?:看看|查一下|说一下)(?:你的?)?(?:装备|护甲|副手|手里)|拿着(?:什么|啥)|拿的(?:什么|啥)|\b(?:what\s+(?:gear|armor|armour|equipment|are you (?:wearing|holding))|(?:gear|armor|armour|equipment)\s*(?:status|check|\?)|holding\?)\b)/i;
const VITALS_QUERY_RE = /(?:血量|多少血|还有.*血|掉血|残血|生命值?|饥饿|饱食|饿吗|饿不|饿了|健康|受伤|\b(?:vitals|hp|health|food|hunger)\b)/i;
const INVENTORY_QUERY_RE = /(?:包里|背包|身上有|库存|带了多少|带了几个|挖了多少|采了多少|砍了多少|有多少|还有多少|还有几|几个|几块|几颗|几组|够了没|够不够|够了吗|\binventory\b)/i;
const MISSION_QUOTA_QUERY_RE = /(?:(?:到底|一共|总共|还要|准备|打算|计划|需要|还得)?(?:弄|收|收集|挖|采|砍|打|攒|种|造|做|烧|抓|凑|集齐)(?:多少|几[个组颗根块把张件份])|(?:目标|配额|数量)(?:是|有)?(?:多少|几)|还差(?:多少|几))/;
const RESOURCE_PROGRESS_QUERY_RE = /(?:(?:挖|采|砍|打|拿|弄|收集|捡|找)到|有没有|有没|还有|有).*(?:了吗|了没|吗|没|\?|？)/;
const HOME_CHECK_RE = /(?:回来了吗|回来没|到家了吗|到家没|回家了吗|回到家了吗|在家吗|离家多远)/;
const LOCATION_QUERY_RE = /(?:在哪|哪儿|哪里|到哪了|去哪了|位置|坐标|什么地方|没看到你|看不到你|找不到你|回来了吗|回来没|到家了吗|到家没|回家了吗|回到家了吗|在家吗|离家多远|\bwhere\b)/i;
const ACTIVITY_QUERY_RE = /^(?:你)?干(?:嘛|啥|什么)(?:呢)?[？?。！!]*$|(?:在干(?:嘛|啥|什么)|在做(?:啥|什么)|在忙什么|在忙啥|忙啥呢|忙什么|弄啥呢|进度|找到没|找到了吗|找着没|挖到没|挖到了吗|采到没|采到了吗|砍到没|砍到了吗|挖完没|挖完了吗|弄好没|弄好了吗|好了吗|搞定没|做完没|做完了吗|怎么样了|咋样了|\b(?:doing|progress|status)\b)/i;
const GREETING_QUERY_RE = /^(?:你?在吗|在不在|在么|还在吗|你好|您好|哈喽|嗨|早安|早上好|晚上好|hi|hello|hey|yo)(?:[\s？?。!！~～,，]*)$/i;

function formatDimZh(dim: any): string | null {
  if (typeof dim !== 'string' || !dim) return null;
  const clean = dim.replace(/^minecraft:/, '');
  if (clean === 'the_nether') return '下界';
  if (clean === 'the_end') return '末地';
  if (clean === 'overworld') return '主世界';
  return clean;
}

function formatCoords(pos: any): string | null {
  if (!isValidPoint(pos)) return null;
  return `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})`;
}

function sanitizeChatLine(text: any): string | null {
  const cleaned = String(text ?? '').replace(/[\r\n\u0000-\u001f\u007f§]/g, ' ').trim().replace(/^\/+/, '');
  return cleaned ? cleaned.slice(0, LIMITS.SAY_MAX_CHARS) : null;
}

export class OwnerChatController {
  getBody: (() => any) | undefined;
  getCommandPolicy: (() => any) | undefined;
  getEvents: (() => any) | undefined;
  getStopLatch: (() => any) | undefined;
  getArbiter: (() => any) | undefined;
  getActiveJob: (() => any) | undefined;
  getActiveMissionProgress: () => any;
  getProfileMeta: (() => any) | undefined;
  getState: (() => any) | undefined;
  getEpoch: (() => any) | undefined;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  isReflexTransition: () => boolean;
  getLastIssue: () => any;
  getBaseAnchor: () => any;
  getMetrics: () => any;
  getMemoryStore: () => any;
  getWorldKey: () => string;
  ownerAck: boolean;
  ownerAckCooldownMs: number;
  ambientChat: boolean;
  ambientCooldownMs: number;
  ownerAwayThresholdMs: number;
  clock: () => number;
  deferredSpawnAcks: Map<any, any>;
  _lastOwnerAckAt: number;
  _lastWireChatAt: number;
  _lastAmbientAt: number;
  _lastSocialAt: number;
  _recentLines: string[];
  _socialBuffer: any[];
  _containerTotals: Map<string, Map<string, number>>;
  _seen!: Set<string>;
  _ownerPresence!: Map<string, number>;
  _drops!: Map<any, any>;
  _pickups!: Map<any, any>;
  _weather!: string | null;
  _biome!: string | null;
  _night!: boolean;
  _offer: any;
  _inventory!: { seq: number; counts: Map<string, number> } | null;
  _gain!: { seq: number; before: number; at: number; counts: Map<string, number> } | null;
  _candidate: any;

  constructor({
    getBody,
    getCommandPolicy,
    getEvents,
    getStopLatch,
    getArbiter,
    getActiveJob,
    getActiveMissionProgress,
    getProfileMeta,
    getState,
    getEpoch,
    isClosed,
    isDisconnecting,
    isReflexTransition,
    getLastIssue,
    getBaseAnchor,
    getMetrics,
    getMemoryStore,
    getWorldKey,
    ownerAck = true,
    ownerAckCooldownMs = DEFAULT_OWNER_ACK_COOLDOWN_MS,
    ambientChat = true,
    ambientCooldownMs = DEFAULT_AMBIENT_COOLDOWN_MS,
    ownerAwayThresholdMs = DEFAULT_OWNER_AWAY_THRESHOLD_MS,
    clock = Date.now,
  }: {
    getBody?: () => any;
    getCommandPolicy?: () => any;
    getEvents?: () => any;
    getStopLatch?: () => any;
    getArbiter?: () => any;
    getActiveJob?: () => any;
    getActiveMissionProgress?: () => any;
    getProfileMeta?: () => any;
    getState?: () => any;
    getEpoch?: () => any;
    isClosed?: () => boolean;
    isDisconnecting?: () => boolean;
    isReflexTransition?: () => boolean;
    getLastIssue?: () => any;
    getBaseAnchor?: () => any;
    getMetrics?: () => any;
    getMemoryStore?: () => any;
    getWorldKey?: () => string;
    ownerAck?: boolean;
    ownerAckCooldownMs?: number;
    ambientChat?: boolean;
    ambientCooldownMs?: number;
    ownerAwayThresholdMs?: number;
    clock?: () => number;
  } = {}) {
    this.getBody = getBody;
    this.getCommandPolicy = getCommandPolicy;
    this.getEvents = getEvents;
    this.getStopLatch = getStopLatch;
    this.getArbiter = getArbiter;
    this.getActiveJob = getActiveJob;
    this.getActiveMissionProgress = getActiveMissionProgress ?? (() => null);
    this.getProfileMeta = getProfileMeta;
    this.getState = getState;
    this.getEpoch = getEpoch;
    this.isClosed = isClosed ?? (() => false);
    this.isDisconnecting = isDisconnecting ?? (() => false);
    this.isReflexTransition = isReflexTransition ?? (() => false);
    this.getLastIssue = getLastIssue ?? (() => null);
    this.getBaseAnchor = getBaseAnchor ?? (() => null);
    this.getMetrics = getMetrics ?? (() => null);
    this.getMemoryStore = getMemoryStore ?? (() => null);
    this.getWorldKey = getWorldKey ?? (() => 'local');
    this.ownerAck = ownerAck !== false;
    this.ownerAckCooldownMs = Number.isFinite(ownerAckCooldownMs) && ownerAckCooldownMs >= 0 ? ownerAckCooldownMs : DEFAULT_OWNER_ACK_COOLDOWN_MS;
    this.ambientChat = ambientChat !== false;
    this.ambientCooldownMs = Number.isFinite(ambientCooldownMs) && ambientCooldownMs >= 0 ? ambientCooldownMs : DEFAULT_AMBIENT_COOLDOWN_MS;
    this.ownerAwayThresholdMs = Number.isFinite(ownerAwayThresholdMs) && ownerAwayThresholdMs >= 0 ? ownerAwayThresholdMs : DEFAULT_OWNER_AWAY_THRESHOLD_MS;
    this.clock = clock;

    this.deferredSpawnAcks = new Map();
    this._lastOwnerAckAt = -Infinity;
    this._lastWireChatAt = -Infinity;
    this._lastAmbientAt = -Infinity;
    this._lastSocialAt = -Infinity;
    this._recentLines = [];
    this._socialBuffer = [];
    this._containerTotals = new Map();
    this.resetFacts();
  }

  _recordMetric(kind: string, latencyMs?: number): void {
    try {
      this.getMetrics?.()?.recordCompanionChat?.({
        kind,
        ...(Number.isFinite(latencyMs) ? { latencyMs } : {}),
      });
    } catch {}
  }

  _isOwnerAckEnabled() {
    if (!this.ownerAck || this.isClosed() || this.isDisconnecting()) return false;
    if (this.getProfileMeta?.()?.ownerAck === false) return false;
    return true;
  }

  _isAmbientEnabled() {
    if (!this.ambientChat || this.isClosed() || this.isDisconnecting()) return false;
    if (this.getProfileMeta?.()?.ambientChat === false) return false;
    return true;
  }

  _mentionsItemOrResource(q: string): boolean {
    return Boolean(
      matchResourceCategoryLabel(q) ||
      SPECIFIC_ITEM_EXTRACT_RE.test(q) ||
      GENERIC_CLASS_RULES.some((r) => r.re.test(q))
    );
  }

  classifyTier1(queryText: any, { skipStopCheck = false }: { skipStopCheck?: boolean } = {}): string | null {
    const q = String(queryText ?? '').trim();
    if (!q || (!skipStopCheck && isOwnerStopPhrase(q))) return null;
    if (GREETING_QUERY_RE.test(q)) return 'greeting';
    if (NONFACTUAL_QUERY_RE.test(q) || IMPERATIVE_PREFIX_RE.test(q) || IMPERATIVE_DIRECTIVE_RE.test(q) || classifyOwnerOrder(q) === 'directive') return null;
    if (CONTAINER_POSITION_RE.test(q) || CONTAINER_ITEM_LOCATION_RE.test(q)) return 'containers';
    if (CONTAINER_QUERY_RE.test(q)) {
      return CONTAINER_CONTENTS_RE.test(q) || ENGLISH_CONTAINER_CONTENTS_RE.test(q) ? 'containers' : null;
    }
    if (GEAR_QUERY_RE.test(q)) return 'gear';
    if (VITALS_QUERY_RE.test(q)) return 'vitals';
    if (MISSION_QUOTA_QUERY_RE.test(q)) {
      const mp = this.getActiveMissionProgress?.();
      return mp && Number.isFinite(mp.target) && mp.target > 0 ? 'mission_quota' : null;
    }
    if (INVENTORY_QUERY_RE.test(q) || (RESOURCE_PROGRESS_QUERY_RE.test(q) && this._mentionsItemOrResource(q))) return 'inventory';
    if (LOCATION_QUERY_RE.test(q)) return 'location';
    if (ACTIVITY_QUERY_RE.test(q)) return 'activity';
    return null;
  }

  _pickLine(...lines: string[]): string {
    return (lines.find(line => !this._recentLines.includes(line))
      ?? this._recentLines.find(line => lines.includes(line))) as string;
  }

  _rememberLine(line: string): void {
    this._recentLines = [...this._recentLines.filter(recent => recent !== line).slice(1 - RECENT_LINES), line];
  }

  _sendBestEffort(safeText: string, { lane, now, onResolve, onReject }: { lane: string; now: number; onResolve?: () => void; onReject?: () => void }): 'blocked' | 'failed' | 'pending' | 'sent' {
    if (!this.canSpeak({ lane, now })) return 'blocked';
    const body = this.getBody?.();
    if (typeof body?.chat !== 'function') return 'failed';
    const previousWire = this._lastWireChatAt, previousAmbient = this._lastAmbientAt;
    try {
      const policy = this.getCommandPolicy?.();
      const dispatch = (line: any) => body.chat(line);
      const res = policy ? policy.dispatchPlainChat(safeText, dispatch) : dispatch(safeText);
      this.recordSpeech({ lane, now });
      if (res && typeof res.then === 'function') {
        Promise.resolve(res).then(
          () => {
            this._rememberLine(safeText);
            try { onResolve?.(); } catch {}
          },
          () => {
            if (this._lastWireChatAt === now) this._lastWireChatAt = previousWire;
            if (lane === 'ambient' && this._lastAmbientAt === now) this._lastAmbientAt = previousAmbient;
            try { onReject?.(); } catch {}
          },
        );
        return 'pending';
      }
      this._rememberLine(safeText);
      return 'sent';
    } catch {
      return 'failed';
    }
  }

  _markEventLocalAcked(seq: any, safeText: string, { answered = false }: { answered?: boolean } = {}): boolean {
    return Boolean(this.getEvents?.()?.markQueryLocalAcked?.(seq, safeText, { answered: Boolean(answered) }));
  }

  _clearEventLocalAcked(seq: any): void {
    this.getEvents?.()?.clearQueryLocalAcked?.(seq);
  }

  _snapshotContext() {
    const body = this.getBody?.();
    let snap = null;
    try { snap = body?.snapshot?.() ?? null; } catch {}
    const pos = isValidPoint(snap?.pos) ? snap.pos : null;
    const posStr = formatCoords(pos);
    let dimRaw = snap?.dimension ?? null;
    if (!dimRaw) {
      try { dimRaw = body?.dimension?.() ?? null; } catch {}
    }
    const dimLabel = formatDimZh(dimRaw);
    const dimPrefix = dimLabel ? `${dimLabel} ` : '';
    const activeJob = this.getActiveJob?.() ?? null;
    const arbiter = this.getArbiter?.();
    const stopLatch = this.getStopLatch?.();
    const activeAction = arbiter?.lease?.action ?? null;
    const actionLabel = activeAction ? (ACTION_ZH[activeAction] ?? null) : null;
    const playbookId = activeJob?.stepPlaybook ?? activeJob?.inputSummary?.playbook ?? null;
    const playbookLabel = playbookId ? (PLAYBOOK_ZH[playbookId] ?? `正在处理${playbookId}这摊事`) : null;
    const inWater = snap?.inWater === true;
    const breathState = typeof snap?.breathState === 'string' ? snap.breathState : null;
    const activeReflex = snap?.activeReflex && typeof snap.activeReflex === 'object' ? snap.activeReflex : null;
    let bodySituation = null;
    if (breathState === 'danger' || activeReflex?.hazard === 'drowning') {
      bodySituation = '正赶紧往水面上躲着喘气';
    } else if (breathState === 'recovering') {
      bodySituation = '刚从水里喘过气来';
    } else if (activeReflex?.action === 'mc.attack') {
      const targetZh = hostileLabel(activeReflex.target);
      bodySituation = targetZh ? `正应对旁边的${targetZh}` : '正应对附近的敌怪';
    } else if (activeReflex) {
      bodySituation = '正先躲开眼前这点危险';
    } else if (inWater) {
      bodySituation = activeJob ? `${actionLabel ?? playbookLabel ?? '在水里干活'}` : '这会儿在水里呆着';
    }
    const halted = Boolean(stopLatch?.halted);
    const activity = bodySituation ?? actionLabel
      ?? (activeJob ? (playbookLabel ?? '正在忙手头的活') : (halted ? '已经收手，在等你' : '手头空闲着'));
    const hp = Number.isFinite(snap?.health) ? Math.round(snap.health) : null;
    const food = Number.isFinite(snap?.food) ? Math.round(snap.food) : null;
    const healthSummary = hp === 20
      ? (food !== null && food < 16 ? `满血，饱食 ${food}/20` : '满血')
      : (hp !== null && food !== null ? `血量 ${hp}/20，饱食 ${food}/20` : (hp !== null ? `血量 ${hp}/20` : null));
    const nearbyHostiles = Array.isArray(snap?.nearby) ? snap.nearby.filter((e: any) => isHostileEntity(e, undefined)) : [];
    const issue = this.getLastIssue?.();
    const rawIssue = !activeJob && issue?.reason && (this.clock() - (issue.at ?? 0) <= 30_000)
      ? issue.reason
      : null;
    const recentIssue = humanizeIssueReason(rawIssue);
    return {
      snap, pos, posStr, dimRaw, dimLabel, dimPrefix, activeJob, halted,
      actionLabel, playbookLabel, activity, inWater, breathState, activeReflex, bodySituation,
      hp, food, healthSummary, nearbyHostiles, recentIssue,
    };
  }

  _readInventoryCounts() {
    const body = this.getBody?.();
    let raw = null;
    try {
      raw = body?.slotSnapshot?.() ?? body?.driver?.slotSnapshot?.() ?? null;
    } catch {}
    const stale = Boolean(raw?.stale);
    const slots = Array.isArray(raw) ? raw : (Array.isArray(raw?.slots) ? raw.slots : null);
    if (slots) {
      const counts = new Map();
      let emptySlots = 0;
      for (let slot = 9; slot <= 45; slot++) {
        const stack = slots[slot];
        if (!stack?.name) {
          if (slot <= 44) emptySlots++;
          continue;
        }
        const cleanName = String(stack.name).replace(/^minecraft:/, '');
        counts.set(cleanName, (counts.get(cleanName) ?? 0) + (stack.count ?? 1));
      }
      return { counts, emptySlots, stale };
    }
    let snap = null;
    try { snap = body?.snapshot?.() ?? null; } catch {}
    if (snap?.inventory && typeof snap.inventory === 'object') {
      const counts = new Map<string, number>();
      for (const [name, cnt] of Object.entries(snap.inventory)) {
        if ((cnt as number) > 0) counts.set(String(name).replace(/^minecraft:/, ''), cnt as number);
      }
      return { counts, emptySlots: Number.isFinite(snap.emptySlots) ? snap.emptySlots : null, stale: Boolean(snap.stale) };
    }
    return null;
  }

  _summarizeInventory(queryText: any): string | null {
    const inv = this._readInventoryCounts();
    if (!inv) return null;
    const { counts, emptySlots, stale } = inv;
    const q = String(queryText ?? '');
    const space = emptySlots !== null ? `，还空着 ${emptySlots} 格` : '';
    const age = stale ? '（背包数据可能滞后）' : '';
    const present = (detail: any) => this._pickLine(
      `我包里有${detail}${space}。${age}`, `数了下背包，有${detail}${space}。${age}`,
    );
    const absent = (label: any) => this._pickLine(
      `我包里暂时没有${label}${space}。${age}`, `翻了眼背包，还没有${label}${space}。${age}`,
    );

    // 1. Exact resource category match via contracts matchResourceCategory (ignores tools/armor!).
    const catLabel = matchResourceCategoryLabel(q);
    if (catLabel) {
      let total = 0;
      const parts = [];
      for (const [name, cnt] of counts.entries()) {
        if (matchResourceCategory(q, name)) {
          total += cnt;
          parts.push(`${formatItemZh(name)} ${cnt}`);
        }
      }
      if (total > 0) {
        return present(`${catLabel}共 ${total} 个（${parts.slice(0, 3).join('、')}）`);
      }
      return absent(catLabel);
    }

    // 2. Specific Chinese item name match (tools, buckets, food, etc.) via formatItemZh.
    const matchedSpecific = [];
    for (const [name, cnt] of counts.entries()) {
      const zh = formatItemZh(name);
      if ((zh && zh.length >= 2 && q.includes(zh)) || q.toLowerCase().includes(name.toLowerCase())) {
        matchedSpecific.push([zh || name, cnt]);
      }
    }
    if (matchedSpecific.length > 0) {
      const total = matchedSpecific.reduce((s, [, c]) => s + c, 0);
      const parts = matchedSpecific.slice(0, 3).map(([zh, c]) => `${zh} ${c}个`).join('、');
      return present(`${parts}（共 ${total} 个）`);
    }

    // 3. Explicit item or generic class absent from bag.
    const explicitMention = SPECIFIC_ITEM_EXTRACT_RE.exec(q)?.[0] ?? null;
    if (explicitMention) return absent(explicitMention);

    for (const rule of GENERIC_CLASS_RULES) {
      if (!rule.re.test(q)) continue;
      const hits = [];
      for (const [name, cnt] of counts.entries()) {
        if (rule.match(name)) hits.push([formatItemZh(name), cnt]);
      }
      if (hits.length > 0) {
        const parts = hits.slice(0, 3).map(([zh, c]) => `${zh} ${c}个`).join('、');
        return present(parts);
      }
      return absent(rule.label);
    }

    // 4. General inventory overview in Chinese.
    if (counts.size === 0) {
      return this._pickLine(`背包空空的${space}。${age}`, `这会儿背包是空的${space}。${age}`);
    }
    const top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([name, cnt]) => `${formatItemZh(name)} ${cnt}个`);
    return this._pickLine(
      `包里主要有 ${top.join('、')}${space}。${age}`,
      `翻了翻，包里大头是 ${top.join('、')}${space}。${age}`,
    );
  }

  _summarizeGear(ctx: any, queryText: any): string | null {
    const eq = ctx.snap?.equipment;
    if (!eq || typeof eq !== 'object') return null;
    const armorSlots = ['head', 'torso', 'legs', 'feet'];
    const armorKnown = armorSlots.every(slot => slot in eq);
    if ((/副手/.test(queryText) && !('offhand' in eq))
      || (/手里|手上|拿着什么|拿的什么|\bholding\b/i.test(queryText) && !('hand' in eq))
      || (/穿|护甲|盔甲|防具|\barmou?r\b/i.test(queryText) && !armorKnown)) return null;
    const armor = armorSlots.map(slot => eq[slot]).filter(Boolean).map(formatItemZh);
    const parts = [];
    if ('hand' in eq) parts.push(eq.hand ? `主手拿着${formatItemZh(eq.hand)}` : '主手空着');
    if ('offhand' in eq) parts.push(eq.offhand ? `副手拿着${formatItemZh(eq.offhand)}` : '副手空着');
    if (armor.length) parts.push(`身上穿着${armor.join('、')}`);
    else if (armorKnown) parts.push('身上没穿护甲');
    return parts.length ? this._pickLine(`我${parts.join('，')}。`, `嗯，${parts.join('，')}。`) : null;
  }

  _summarizeContainers(queryText: any): string | null {
    let records;
    try { records = this.getBody?.()?.knownContainers?.(32); } catch {}
    if (!Array.isArray(records)) return null;
    const q = String(queryText ?? '');
    const noun = CONTAINER_QUERY_RE.exec(q)?.[0] ?? '';
    const [label, type] = /^(?:箱子|储物箱|chests?)$/i.test(noun) ? ['箱子', /^(?:trapped_)?chest$/]
      : /^(?:木桶|barrels?)$/i.test(noun) ? ['木桶', /^barrel$/]
        : /^(?:熔炉|furnaces?)$/i.test(noun) ? ['熔炉', /^(?:blast_)?furnace$/]
          : noun === '末影箱' ? ['末影箱', /^ender_chest$/] : ['容器', null];
    const containers = records.filter(c => Array.isArray(c?.items) && (!type || !c.containerType || type.test(bareName(c.containerType))));
    if (!containers.length) return null;

    if (CONTAINER_POSITION_RE.test(q)) {
      const places = containers.map(c => formatCoords(c.pos)).filter(Boolean).slice(0, 3).join('、');
      return places ? this._pickLine(`我记的${label}在 ${places}。`, `上次在 ${places} 看过${label}。`) : null;
    }

    const where = CONTAINER_ITEM_LOCATION_RE.test(q);
    const explicitMention = SPECIFIC_ITEM_EXTRACT_RE.exec(q)?.[0] ?? null;
    const namedMineral = /^(?:粗[铁金]|[铁金]锭|(?:铁|金|钻石)矿石?)$/.test(explicitMention ?? '');
    const matchedCatLabel = namedMineral ? null : matchResourceCategoryLabel(q);
    const genericRule = !matchedCatLabel && !explicitMention
      ? (GENERIC_CLASS_RULES.find((r) => r.re.test(q)) ?? null)
      : null;

    const itemMatchesQuery = (itemName: any) => {
      const clean = String(itemName ?? '').replace(/^minecraft:/, '');
      if (!clean) return false;
      if (matchedCatLabel) return matchResourceCategory(q, clean);
      const zh = formatItemZh(clean);
      if (explicitMention) {
        return zh.includes(explicitMention);
      }
      if (genericRule) return genericRule.match(clean);
      return (zh && zh.length >= 2 && q.includes(zh)) || q.toLowerCase().includes(clean.toLowerCase());
    };

    const isTargeted = matchedCatLabel || explicitMention || genericRule ||
      containers.some(c => c.items.some((it: any) => itemMatchesQuery(it?.name)));
    if (isTargeted) {
      const hits = [];
      let total = 0;
      for (const c of containers) {
        const posStr = formatCoords(c.pos);
        if (where && !posStr) continue;
        const chestCounts = new Map();
        for (const it of c.items) {
          if (!it?.name || !itemMatchesQuery(it.name)) continue;
          const clean = bareName(it.name);
          const cnt = it.count ?? 1;
          chestCounts.set(clean, (chestCounts.get(clean) ?? 0) + cnt);
          total += cnt;
        }
        if (chestCounts.size > 0) {
          const detail = [...chestCounts.entries()]
            .slice(0, 2)
            .map(([n, cnt]) => `${formatItemZh(n)} ${cnt}个`)
            .join('、');
          hits.push(`${posStr ? `${posStr} 的` : ''}${label}里有${detail}`);
        }
      }
      if (hits.length > 0) {
        const detail = hits.slice(0, 2).join('，');
        return this._pickLine(
          `上次开箱看到 ${detail}。我翻过的加起来是 ${total} 个。`,
          `我记得上次 ${detail}。记过的合起来是 ${total} 个。`,
        );
      }
      if (where) return null;
      const wanted = matchedCatLabel ?? explicitMention ?? genericRule?.label;
      return this._pickLine(
        `我上次翻的 ${containers.length} 处${label}里没见到${wanted}。`,
        `上次那 ${containers.length} 处${label}我看过，里面没找到${wanted}。`,
      );
    }

    if (where || !CONTAINER_OVERVIEW_RE.test(q)) return null;
    const totals = new Map();
    for (const c of containers) {
      for (const it of c.items) {
        if (!it?.name) continue;
        const clean = String(it.name).replace(/^minecraft:/, '');
        totals.set(clean, (totals.get(clean) ?? 0) + (it.count ?? 1));
      }
    }
    if (totals.size === 0) {
      return this._pickLine(
        `上次翻的 ${containers.length} 处${label}空空的。`,
        `我记得上次看的 ${containers.length} 处${label}都还是空的。`,
      );
    }
    const top = [...totals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([n, cnt]) => `${formatItemZh(n)} ${cnt}个`)
      .join('、');
    const count = /多少(?:东西|物品)/.test(q) ? `共 ${[...totals.values()].reduce((sum, n) => sum + n, 0)} 个，` : '';
    return this._pickLine(
      `上次看的 ${containers.length} 处${label}${count}主要有 ${top}。`,
      `我记得上回开的 ${containers.length} 处${label}${count}大头是 ${top}。`,
    );
  }

  _summarizeLocation(queryText: any, ctx: any): string | null {
    const q = String(queryText ?? '');
    const anchor = this.getBaseAnchor?.() ?? null;
    const anchorPos = anchor ? (anchor.pos ?? anchor) : null;
    const hasHome = Boolean(anchor && isValidPoint(anchorPos));
    const anchorDim = hasHome && anchor.dimension ? String(anchor.dimension).replace(/^minecraft:/, '') : null;
    const curDim = ctx.dimRaw ? String(ctx.dimRaw).replace(/^minecraft:/, '') : null;
    const sameDim = !anchorDim || anchorDim === curDim;
    const dist = hasHome && ctx.pos && sameDim
      ? Math.round(Math.hypot(ctx.pos.x - anchorPos.x, ctx.pos.y - anchorPos.y, ctx.pos.z - anchorPos.z))
      : null;
    const radius = Number.isFinite(anchor?.radius) ? anchor.radius : 24;
    const inHome = dist !== null && dist <= radius;

    if (HOME_CHECK_RE.test(q)) {
      const actionNote = ctx.bodySituation || ctx.activeJob || ctx.halted ? `，${ctx.activity}` : '';
      if (!hasHome || (anchorDim && !curDim)) return null;
      if (!sameDim) {
        return `还没回来，我还在${ctx.dimLabel ?? curDim} ${ctx.posStr ?? '这边'}（家在${formatDimZh(anchorDim)}）${actionNote}。`;
      }
      if (!ctx.pos) return null;
      if (inHome) {
        return `已经回到家附近了，现在在${ctx.dimPrefix}${ctx.posStr}（离家约 ${dist} 格）${actionNote}。`;
      }
      return `还没到家，我现在在${ctx.dimPrefix}${ctx.posStr}，离家还有约 ${dist} 格${actionNote}。`;
    }

    if (!ctx.posStr) return null;
    const homeHint = dist !== null ? (inHome ? '（在家附近）' : `（离家约 ${dist} 格）`) : '';
    const stateTail = ctx.bodySituation
      ? `，${ctx.bodySituation}`
      : (ctx.activeJob ? `，${ctx.activity}` : (ctx.halted ? '，刚才先停手了' : ''));
    const place = `${ctx.dimPrefix}${ctx.posStr}${homeHint}${stateTail}${ctx.healthSummary ? `，${ctx.healthSummary}` : ''}`;
    return this._pickLine(`我在${place}。`, `在这儿：${place}。`);
  }

  buildTier1Outcome(category: string, queryText: any): { text: string | null; answered: boolean } {
    const ctx = this._snapshotContext();
    let reply = null;
    switch (category) {
      case 'containers':
        reply = this._summarizeContainers(queryText);
        break;
      case 'gear':
        reply = this._summarizeGear(ctx, queryText);
        break;
      case 'vitals': {
        if ((ctx.hp === null && /血|生命值|\b(?:hp|health)\b/i.test(queryText))
          || (ctx.food === null && /饱食|饥饿|饿|\b(?:food|hunger)\b/i.test(queryText))) break;
        const vitalsText = [
          ctx.hp !== null && `血量 ${ctx.hp}/20`, ctx.food !== null && `饱食 ${ctx.food}/20`,
        ].filter(Boolean).join('，');
        if (!vitalsText) break;
        const threatHint = ctx.nearbyHostiles.length > 0
          ? `，附近有 ${ctx.nearbyHostiles.length} 只敌怪`
          : '';
        const sitHint = ctx.bodySituation || ctx.activeJob ? `，${ctx.activity}` : '';
        const detail = `${vitalsText}${threatHint}${sitHint}${ctx.posStr ? `，在 ${ctx.posStr}` : ''}`;
        reply = this._pickLine(`我这会儿${detail}。`, `喏，${detail}。`);
        break;
      }
      case 'inventory':
        reply = this._summarizeInventory(queryText);
        break;
      case 'mission_quota': {
        const mp = this.getActiveMissionProgress?.();
        if (!mp || !Number.isFinite(mp.target) || mp.target <= 0 || !Number.isFinite(mp.confirmed)) break;
        const item = mp.item ? formatItemZh(mp.item) : '';
        const unit = mp.item === 'diamond' ? '颗' : '个';
        const goal = `${item ? `${item} ` : ''}${mp.target} ${unit}`;
        const confirmed = Math.max(0, mp.confirmed);
        const remaining = Number.isFinite(mp.remaining) ? Math.max(0, mp.remaining) : Math.max(0, mp.target - confirmed);
        reply = remaining !== 0 || confirmed < mp.target
          ? this._pickLine(
            `这趟要 ${goal}。数过 ${confirmed} ${unit}啦，还差 ${remaining} ${unit}。`,
            `还差 ${remaining} ${unit}！目标 ${goal}，账上已经有 ${confirmed} ${unit}。`,
          )
          : this._pickLine(
            `${goal}，齐啦！${confirmed > mp.target ? `我数到 ${confirmed} ${unit}。` : '这趟的数够了。'}`,
            `够数啦！目标 ${goal}，我数到 ${confirmed} ${unit}。`,
          );
        break;
      }
      case 'location':
        reply = this._summarizeLocation(queryText, ctx);
        break;
      case 'activity': {
        const active = ctx.bodySituation || ctx.halted || ctx.activeJob || ctx.actionLabel;
        if (!active && !ctx.snap) break;
        const place = ctx.posStr ? `，在${ctx.dimPrefix}${ctx.posStr}` : '';
        const issue = ctx.recentIssue ? `（${ctx.recentIssue}）` : '';
        if (active) {
          const detail = `${ctx.activity}${place}${issue || (ctx.healthSummary ? `，${ctx.healthSummary}` : '')}`;
          reply = this._pickLine(`我${detail}。`, `嗯，${detail}。`);
        } else {
          reply = this._pickLine(
            `这会儿手头空闲着${place}${issue}。要搭把手吗？`,
            `我这会儿空闲${place}${issue}，你说吧。`,
          );
        }
        break;
      }
      case 'greeting': {
        const statusBit = ctx.bodySituation || ctx.activeJob || ctx.actionLabel
          ? `，${ctx.activity}`
          : (ctx.halted ? '，刚先停着呢' : '');
        const place = ctx.posStr ? `，我在 ${ctx.posStr}` : '';
        reply = this._pickLine(`在呢${statusBit}${place}。`, `哎，听着呢${statusBit}${place}。`, `我在这儿${statusBit}${place}。`);
        break;
      }
      default:
        return { text: null, answered: false };
    }
    const text = sanitizeChatLine(reply);
    return { text, answered: Boolean(text) };
  }

  buildTier1Reply(category: string, queryText: any): string | null {
    return this.buildTier1Outcome(category, queryText).text;
  }

  triggerMicroExpression(kind: string, { entityId = null, ownerName = null }: { entityId?: any; ownerName?: string | null } = {}): boolean {
    if (kind !== 'turn' && kind !== 'wave' && kind !== 'nod') return false;
    if (this.isClosed() || this.isDisconnecting() || this.getState?.() !== C.READY) return false;
    const stopLatch = this.getStopLatch?.();
    if (stopLatch?.halted) return false;
    if (this.getActiveJob?.() || this.isReflexTransition?.()) return false;
    const arbiter = this.getArbiter?.();
    if (!arbiter || arbiter.lease || arbiter.pausedLease || arbiter.revoking || arbiter.dirty) return false;
    const body = this.getBody?.();
    if (typeof body?.express !== 'function') return false;

    let resolvedEntityId = entityId;
    if (resolvedEntityId == null && ownerName) {
      try {
        const list = body.nearbyEntities?.(16) ?? body.snapshot?.()?.nearby ?? [];
        const target = Array.isArray(list)
          ? list.find((e) => e && (e.type === 'player') && ((e.username ?? e.name) === ownerName))
          : null;
        if (target?.id != null) resolvedEntityId = target.id;
      } catch {}
    }

    let lease = null;
    try {
      lease = arbiter.acquire('express', this.getEpoch?.() ?? 0, AUTONOMY_TIERS.IDLE_AUTONOMY, {
        nonPreemptible: false,
        action: 'express',
      });
      return Boolean(body.express(kind, { ...(resolvedEntityId != null ? { entityId: resolvedEntityId } : {}) }));
    } catch {
      return false;
    } finally {
      if (lease) arbiter.release(lease);
    }
  }

  _dispatchAckChat({
    safeText,
    epoch = this.getEpoch?.(),
    now = this.clock(),
    seq = null,
    pendingAckBox = null,
    chatKind = null,
    metricStartAt = now,
    ownerName = null,
    withTurnExpression = false,
  }: {
    safeText: string;
    epoch?: any;
    now?: number;
    seq?: any;
    pendingAckBox?: any;
    chatKind?: string | null;
    metricStartAt?: number;
    ownerName?: string | null;
    withTurnExpression?: boolean;
  }) {
    const prevOwnerAckAt = this._lastOwnerAckAt;
    const getSeq = () => pendingAckBox?.seq ?? seq;
    const finishSuccess = (at: any) => {
      if (this.isClosed() || (epoch != null && this.getEpoch?.() !== epoch)) return;
      const targetSeq = getSeq();
      if (targetSeq != null) this._markEventLocalAcked(targetSeq, safeText, { answered: true });
      if (chatKind) this._recordMetric(chatKind, Math.max(0, at - metricStartAt));
    };
    const sendStatus = this._sendBestEffort(safeText, {
      lane: 'owner', now,
      onResolve: () => finishSuccess(this.clock()),
      onReject: () => {
        if (this._lastOwnerAckAt === now) this._lastOwnerAckAt = prevOwnerAckAt;
        const targetSeq = getSeq();
        if (targetSeq != null) this._clearEventLocalAcked(targetSeq);
      },
    });
    if (sendStatus === 'failed' || sendStatus === 'blocked') return sendStatus;
    this._lastOwnerAckAt = now;
    if (withTurnExpression) this.triggerMicroExpression('turn', { ownerName });
    if (sendStatus === 'pending') return 'pending';
    finishSuccess(now);
    return 'sent';
  }

  prepareOwnerQuery(msg: any, { epoch, isSpawning = false, stopChecked = false,
    order = stopChecked ? null : classifyOwnerOrder(msg?.text) }: { epoch?: any; isSpawning?: boolean; stopChecked?: boolean; order?: string | null } = {}) {
    const now = this.clock();
    this._candidate = null;
    this._recordMetric('owner_query');
    if (!this._isOwnerAckEnabled() || msg?.silent === true) {
      return { local_acked: false, answered: false, kind: 'disabled' };
    }
    const text = String(msg?.text ?? '');
    if (order === 'stop') {
      return { local_acked: false, answered: false, kind: 'stop' };
    }
    const tier1Category = order === 'directive' ? null : this.classifyTier1(text, { skipStopCheck: true });
    if (tier1Category) {
      if (now - this._lastOwnerAckAt < this.ownerAckCooldownMs) {
        return { local_acked: false, answered: false, kind: 'tier1_cooldown' };
      }
      if (isSpawning) {
        return {
          local_acked: false,
          answered: false,
          kind: 'tier1_deferred_spawn',
          deferred: { category: tier1Category, queryText: text, epoch, createdAt: now, chatKind: 'tier1_factual', ownerName: msg?.name ?? null },
        };
      }
      const { text: safeText, answered } = this.buildTier1Outcome(tier1Category, text);
      if (!answered || !safeText) return { local_acked: false, answered: false, kind: 'tier1_empty' };
      const targetEpoch = epoch ?? this.getEpoch?.();
      const pendingAckBox = { seq: null, safeText, epoch: targetEpoch };
      const status = this._dispatchAckChat({
        safeText,
        epoch: targetEpoch,
        now,
        pendingAckBox,
        chatKind: 'tier1_factual',
        ownerName: msg?.name ?? null,
        withTurnExpression: true,
      });
      if (status === 'failed') return { local_acked: false, answered: false, kind: 'tier1_send_failed' };
      if (status === 'blocked') return { local_acked: false, answered: false, kind: 'tier1_cooldown' };
      if (status === 'pending') {
        return { local_acked: false, answered: false, tier1Answered: true, kind: 'tier1_pending', pendingAckBox };
      }
      return { local_acked: true, answered: true, local_ack_text: safeText, kind: 'tier1' };
    }

    return { local_acked: false, answered: false, kind: 'defer_to_brain', epoch, createdAt: now, ownerName: msg?.name ?? null };
  }

  afterQueryAppended(event: any, msg: any, prep: any): void {
    if (!event || !prep) return;
    if (prep.pendingAckBox) {
      prep.pendingAckBox.seq = event.seq;
    }
    if (prep.deferred) {
      this.deferredSpawnAcks.set(event.seq, { seq: event.seq, ...prep.deferred });
      return;
    }
    if (prep.kind === 'defer_to_brain') {
      this.triggerMicroExpression('turn', { ownerName: msg?.name ?? null });
    }
  }

  flushDeferredSpawnAcks() {
    if (!this.deferredSpawnAcks.size) return;
    if (this.getState?.() !== C.READY || this.isClosed() || this.isDisconnecting()) return;
    const curEpoch = this.getEpoch?.();
    const byCategory = new Map();
    for (const item of this.deferredSpawnAcks.values()) {
      if (item.epoch === curEpoch) byCategory.set(item.category ?? item.seq, item);
    }
    this.deferredSpawnAcks.clear();
    if (!this._isOwnerAckEnabled()) return;

    for (const item of byCategory.values()) {
      const now = this.clock();
      const { text: safeText, answered } = this.buildTier1Outcome(item.category, item.queryText);
      if (!answered || !safeText) continue;
      this._dispatchAckChat({
        safeText,
        epoch: curEpoch,
        now,
        seq: item.seq,
        chatKind: item.chatKind,
        metricStartAt: item.createdAt ?? now,
        ownerName: item.ownerName ?? null,
        withTurnExpression: true,
      });
    }
  }

  clearDeferredSpawnAcks() {
    this.deferredSpawnAcks.clear();
  }

  cancelPendingAcks({ replyTo = null, clearAll = false }: { replyTo?: any; clearAll?: boolean } = {}): void {
    if (clearAll) {
      this.deferredSpawnAcks.clear();
    } else if (replyTo != null) {
      this.deferredSpawnAcks.delete(replyTo);
    }
  }

  _silent() {
    const job=this.getActiveJob?.();
    return job?.stepSilent || job?.inputSummary?.params?.silent===true || job?.yieldRequested;
  }

  canSpeak({ lane = 'ambient', silent = false, now = this.clock() }: { lane?: string; silent?: boolean; now?: number } = {}): boolean {
    const arbiter = this.getArbiter?.();
    if (silent || this.getState?.() !== C.READY || this.isClosed() || this.isDisconnecting() ||
      this.getStopLatch?.()?.halted || arbiter?.dirty || arbiter?.revoking || this.isReflexTransition() ||
      arbiter?.lease?.tier <= AUTONOMY_TIERS.COMBAT_DEFENSE ||
      now - this._lastWireChatAt < LIMITS.SAY_MIN_INTERVAL_MS) return false;
    if (lane === 'owner') return now - this._lastOwnerAckAt >= this.ownerAckCooldownMs;
    if (this._silent()) return false;
    return lane === 'playbook' || (lane === 'ambient' && this._isAmbientEnabled() &&
      now - this._lastAmbientAt >= this.ambientCooldownMs);
  }

  canNarrate(now = this.clock()) {
    return this.canSpeak({ lane: 'ambient', now });
  }

  recordSpeech({ lane = 'ambient', now = this.clock() }: { lane?: string; now?: number } = {}): void {
    this._lastWireChatAt = now;
    if (lane === 'ambient') this._lastAmbientAt = now;
    this._candidate = null;
  }

  _offerFact(kind: string, subject: any, evidence: any, significance: number, episode: any): void {
    if (!this._isAmbientEnabled()) return;
    const key=JSON.stringify([kind,subject,episode]);
    if (this._seen.has(key)) return;
    this._seen.add(key);
    if (this._seen.size>128) this._seen.delete(this._seen.values().next().value!);
    if (this._silent() || evidence.silent) return;
    const now=this.clock();
    if (this._candidate?.expiresAt<=now) this._candidate=null;
    if (!this._candidate) queueMicrotask(()=>this._speakFact());
    if (!this._candidate || significance>this._candidate.significance)
      this._candidate={ kind,subject,evidence,significance,expiresAt:now+FACT_LIFE_MS };
  }

  _speakFact() {
    const fact=this._candidate, now=this.clock();
    this._candidate=null;
    if (!fact || now>=fact.expiresAt) return;
    const { lines, expression }=fact.evidence;
    const text=sanitizeChatLine(this._pickLine(...lines));
    if (!text) return;
    const status=this._sendBestEffort(text,{
      lane:'ambient', now,
      onResolve:()=>this._recordMetric('ambient'),
    });
    if (status==='sent') this._recordMetric('ambient');
    if (expression && (status==='sent' || status==='pending')) this.triggerMicroExpression('wave',expression);
  }

  handleEnvironment(evt: any): void {
    if (evt.silent===true) return;
    const now=this.clock();
    if (evt.type==='weather' && evt.prev!==evt.weather && this._weather!==evt.weather && Object.hasOwn(WEATHER_LINES,evt.weather)) {
      this._weather=evt.weather;
      if (evt.weather!=='clear' || evt.prev==='rain' || evt.prev==='thunder')
        this._offerFact('weather',evt.weather,{ lines:WEATHER_LINES[evt.weather],prev:evt.prev },1,now);
    } else if (evt.type==='dayPhase') {
      if (evt.dayPhase==='dawn' || evt.dayPhase==='day') this._night=false;
      if (!this._night && (evt.dayPhase==='dusk' || evt.dayPhase==='night')) {
        this._night=true;
        this._offerFact('night','sky',{ lines:AMBIENT_LINES[evt.dayPhase] },1,now);
      }
    } else if (evt.type==='owner_near') {
      const key=evt.uuid ?? evt.player ?? 'owner';
      const away=evt.awayMs ?? now-(this._ownerPresence.get(key) ?? -Infinity);
      this._ownerPresence.set(key,now);
      if (away>this.ownerAwayThresholdMs) this._offerFact('greeting',key,{
        lines:AMBIENT_LINES.ownerNear, expression:{ entityId:evt.entityId,ownerName:evt.player },
      },3,now);
    } else if (evt.type==='biome') this._observeBiome(evt.biome,evt.pos);
  }

  _observeBiome(biome: any, pos: any): void {
    if (!biome || this._biome===biome) return;
    const was=this._biome;
    this._biome=biome;
    const label = BIOME_ZH[biome];
    if (was && Object.hasOwn(BIOME_ZH,biome))
      this._offerFact('biome',biome,{ lines:[`到${label}这边啦。`, `换地方啦，这儿是${label}。`] },2,
        isValidPoint(pos) ? toCellKey({ x:pos.x/16,y:0,z:pos.z/16 }) : null);
  }

  handleTacticalTransition(prevFrame: any, nextFrame: any): void {
    if (!nextFrame || !this._isAmbientEnabled()) return;
    const sameScope = prevFrame?.epoch === nextFrame.epoch && prevFrame?.dimension === nextFrame.dimension;
    const previous = tacticalSightings(sameScope ? prevFrame : null);
    for (const [episode, name] of tacticalSightings(nextFrame)) {
      if (previous.has(episode)) continue;
      this._offerFact('sighting',name,{ lines:SIGHT_LINES[name],silent:nextFrame.silent },
        name==='creeper' ? 7 : 3,`${nextFrame.dimension ?? ''}:${episode}`);
    }
  }

  handleObservation(cap: string, args: any, result: any): void {
    if (!this._isAmbientEnabled()) return;
    const body=this.getBody?.();
    let entities=[], blocks=[];
    if ((cap==='mc.observe' && args.what==='state') || cap==='mc.move') {
      const snap=cap==='mc.move' ? body?.snapshot?.() : result;
      this._observeBiome(snap?.env?.biome,snap?.pos);
      entities=snap?.nearby ?? [];
    } else if (cap==='mc.find' && Array.isArray(result)) {
      if (args.kind==='entities') entities=result;
      if (args.kind==='blocks') blocks=result;
    } else if (cap==='mc.observe' && args.what==='scan') {
      blocks=[...(result?.hazards?.cells ?? []),...Object.values(result?.markers ?? {}).flat()];
    }
    const mayBeVisible=(e: any)=>e.state==null || e.state==='visible';
    blocks=blocks.filter(b=>rareBlockName(b) && isValidPoint(blockPos(b)) && mayBeVisible(b)).slice(0,8);
    entities=entities.filter((e: any)=>isFusingCreeper(e) && isValidPoint(e.pos) && mayBeVisible(e)).slice(0,8);
    if (!entities.length && !blocks.length) return;
    const { feet,eyeHeight=1.62 }=body?.workPose?.() ?? {};
    const eye=feet && { x:feet.x,y:feet.y+eyeHeight,z:feet.z }, terrain=eye && body.terrain();
    const visibleBlocks=blocks.filter(b=>{
      if (b.state==='visible') return true;
      const name=bareName(b.block ?? b.name), pos=blockPos(b);
      if (!terrain || separation(eye,pos)>10) return false;
      const cell=terrain.at(pos), point={ x:pos.x+0.5,y:pos.y+0.5,z:pos.z+0.5 };
      if (cell.name!==name || cell.fenced) return false;
      return cell.shapes?.length ? toCellKey(raycastFirstHit(terrain,eye,point,{ maxDist:12 })?.pos)===toCellKey(pos)
        : terrain.clearRay(eye,point);
    });
    const fuse=entities.find((e: any)=>e.state==='visible' || (terrain && separation(eye,e.pos)<=12 &&
      terrain.clearRay(eye,{ ...e.pos,y:e.pos.y+(e.height ?? 1)*0.6 })));
    const asVisible=(e: any)=>({ ...e,state:'visible' });
    this.handleTacticalTransition(null,{
      dimension:body?.dimension?.(), targets:visibleBlocks.map(asVisible),
      threats:{ visibleFusingCreeper:fuse && asVisible(fuse) },
    });
  }

  observeCurrentBiome() {
    if (!this._isAmbientEnabled()) return;
    const snapshot=this.getBody!().snapshot();
    this._observeBiome(snapshot.env?.biome,snapshot.pos);
  }

  handleOwnerOffer(msg: any): void {
    if (!this._isAmbientEnabled()) return;
    const offer=/^(?:我)?(给你)?(?:丢|扔|放)了\s*(?:(\d+|一|两|二|三)\s*[个颗块根把份]\s*)?([\p{L}_:]+?)(给你)?[。！!]?$/u.exec(String(msg.text).trim());
    if (!offer || !offer[1] && !offer[4]) return;
    const player=this.getBody!().trackPlayer?.(msg.name)?.();
    if (!isValidPoint(player?.pos) || msg.uuid && player.uuid && msg.uuid!==player.uuid) return;
    const [, , qty, label]=offer;
    this._offer={ at:this.clock(), pos:player.pos, label, qty:(({ 一:1,两:2,二:2,三:3 } as Record<string, number>)[qty] ?? Number(qty)) || null };
  }

  handleDrop(packet: any, { discarded = false }: { discarded?: boolean } = {}): void {
    if (!this._isAmbientEnabled()) return;
    const { type,entityId=packet.drop?.id,drop }=packet, now=this.clock();
    if (entityId==null) return;
    if (type==='spawn') {
      this._drops.set(entityId,{ ...drop, at:now });
      if (this._drops.size>64) this._drops.delete(this._drops.keys().next().value);
      return;
    }
    if (type!=='collect' && type!=='despawn') return;
    const spawn=this._drops.get(entityId);
    this._drops.delete(entityId);
    this._pickups.delete(entityId);
    if (type!=='collect') return;
    if (packet.self!==true) {
      if (this._matchesOffer(spawn,bareName(packet.item),now)) this._offer=null;
      return;
    }
    if (discarded || !packet.item || !Number.isSafeInteger(packet.inventorySeq)) return;
    this._pickups.set(entityId,{ ...packet,spawn,at:now,silent:this._silent() });
    if (this._pickups.size>16) this._pickups.delete(this._pickups.keys().next().value);
    this._matchPickups(now);
  }

  handleInventory() {
    const body = this.getBody?.();
    if (typeof body?.slotSnapshot !== 'function') return;
    const frame=body.slotSnapshot();
    if (frame.stale || frame.epoch!==this.getEpoch!()) {
      this._inventory=null; this._gain=null; this._pickups.clear();
      return;
    }
    const seq=frame.inventorySeq, prev=this._inventory;
    if (seq===prev?.seq) return;
    const counts=new Map();
    for (const slot of frame.slots.slice(9,46)) {
      if (slot) counts.set(slot.name,(counts.get(slot.name) ?? 0)+slot.count);
    }
    this._inventory={ seq,counts };
    const now=this.clock();
    if (prev && seq>prev.seq) {
      const deltas = new Map();
      const allNames = new Set([...counts.keys(), ...prev.counts.keys()]);
      for (const name of allNames) {
        const d = (counts.get(name) ?? 0) - (prev.counts.get(name) ?? 0);
        if (d !== 0) deltas.set(name, d);
      }
      this._gain={ seq, before:prev.seq, at:now, counts:deltas };
      this._verifyCommitmentsFromInventoryDelta(deltas, now);
    } else {
      this._gain=null;
    }
    if (this._isAmbientEnabled()) this._matchPickups(now);
  }

  _detectCommitmentRequest(text: any): { kind: string; item: string | null; count: number; note: string } | null {
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    const isReq = /(给我|带点|带些|拿点|送我|借我|分我|放箱子|帮忙拿|give\s+me|bring\s+me|drop\s+me|spare\s+some)/i.test(raw);
    if (!isReq) return null;
    const qtyMatch = raw.match(/(\d{1,2})\s*(?:个|块|根|组|颗)?/);
    const count = qtyMatch ? Math.max(1, Math.min(64, Number(qtyMatch[1]))) : 1;
    const itemMap: Array<[RegExp, string]> = [
      [/铁锭|iron_ingot/i, 'iron_ingot'],
      [/铁矿|粗铁|raw_iron/i, 'raw_iron'],
      [/煤炭?|coal/i, 'coal'],
      [/木头|原木|oak_log/i, 'oak_log'],
      [/木板|planks/i, 'oak_planks'],
      [/火把|torch/i, 'torch'],
      [/圆石|石头|cobblestone/i, 'cobblestone'],
      [/面包|bread/i, 'bread'],
      [/牛肉|牛排|cooked_beef/i, 'cooked_beef'],
      [/钻石|diamond/i, 'diamond'],
      [/箭|arrow/i, 'arrow'],
    ];
    let item: string | null = null;
    for (const [re, id] of itemMap) {
      if (re.test(raw)) { item = id; break; }
    }
    return { kind: 'deliver', item, count, note: raw.slice(0, 120) };
  }

  _estimateOnlinePlayers(fallback = 2): number {
    try {
      const snap = this.getBody?.()?.snapshot?.();
      const nearbyPlayers = (snap?.nearby ?? []).filter((e: any) => e.type === 'player').length;
      return Math.max(fallback, nearbyPlayers + 1);
    } catch {
      return fallback;
    }
  }

  /**
   * Handles multiplayer social chat with bounded 8-entry dedup buffer,
   * 2-player / 3+-player / whisper turn-taking, and owner/friend/stranger trust tiers.
   */
  handleSocialChat(msg: any, {
    role = 'stranger',
    channel = null,
    onlinePlayers = null,
    memoryStore = null,
    worldKey = null,
    allowReply = true,
  }: {
    role?: string;
    channel?: string | null;
    onlinePlayers?: number | null;
    memoryStore?: any;
    worldKey?: string | null;
    allowReply?: boolean;
  } = {}) {
    const now = this.clock();
    const sender = String(msg?.name ?? '').trim();
    const text = String(msg?.text ?? '').trim();
    if (!sender || !text) return { accepted: false, reason: 'empty' };

    const resolvedChannel = channel ?? (msg?.whisper === true || msg?.channel === 'whisper' ? 'whisper' : 'public');
    const dedupeKey = `${sender.toLowerCase()}|${resolvedChannel}|${text}`;
    if (this._socialBuffer.some((e) => e.dedupeKey === dedupeKey && now - e.at <= 10_000)) {
      return { accepted: false, deduplicated: true, role, channel: resolvedChannel };
    }
    const entry = { name: sender, role, text, channel: resolvedChannel, at: now, dedupeKey };
    this._socialBuffer.push(entry);
    if (this._socialBuffer.length > 8) this._socialBuffer.shift();

    const botName = String(this.getProfileMeta?.()?.username ?? 'GeminiOVO').toLowerCase();
    const addressed = resolvedChannel === 'whisper' || text.toLowerCase().includes(botName) || /^(嗨|你好|哈喽|hello|hi|hey|在吗)/i.test(text);
    const req = this._detectCommitmentRequest(text);
    const isOrder = classifyOwnerOrder(text) !== null;
    const players = Number.isFinite(onlinePlayers) ? onlinePlayers : this._estimateOnlinePlayers(resolvedChannel === 'whisper' ? 2 : 2);
    const store = memoryStore ?? this.getMemoryStore?.();
    const wKey = worldKey ?? this.getWorldKey?.() ?? 'local';

    let decision = 'observe_only';
    let commitment = null;
    let replyText = null;

    if (role === 'stranger') {
      if (req || isOrder) {
        decision = 'decline_stranger';
        replyText = '不好意思，物资和操作只能听主人或白名单好友的安排，闲聊随时欢迎。';
      } else if (resolvedChannel === 'whisper' || addressed) {
        decision = 'friendly_chat';
        replyText = `嗨 ${sender}，我在这边忙生存呢，有空随时聊。`;
      }
    } else if (role === 'friend' || role === 'owner') {
      if (req && store) {
        commitment = store.addCommitment(wKey, {
          player: sender,
          role,
          kind: req.kind,
          item: req.item,
          count: req.count,
          note: req.note,
        });
        decision = 'commitment_recorded';
        const label = req.item ? `${req.count}个${formatItemZh(req.item)}` : '这批物资';
        replyText = `记下了，备好${label}交给你后再跟你说。`;
      } else if (resolvedChannel === 'whisper' || players! <= 2 || addressed) {
        decision = 'friendly_chat';
        replyText = resolvedChannel === 'whisper'
          ? `收到，${sender}，我在呢。`
          : `在呢 ${sender}，有需要帮忙随时叫我。`;
      }
    }

    let sent = false;
    const busyWithJob = Boolean(this.getActiveJob?.());
    if (replyText && allowReply && !busyWithJob && now - this._lastSocialAt >= 2000) {
      const safe = sanitizeChatLine(replyText);
      if (safe) {
        const res = this._sendBestEffort(safe, { lane: 'ambient', now });
        if (res === 'sent' || res === 'pending') {
          this._lastSocialAt = now;
          sent = true;
        }
      }
    }

    return {
      accepted: true,
      role,
      channel: resolvedChannel,
      onlinePlayers: players,
      decision,
      commitment,
      replyText,
      sent,
      bufferSize: this._socialBuffer.length,
    };
  }

  getSocialBuffer() {
    return this._socialBuffer.map(({ name, role, text, channel, at }) => ({ name, role, text, channel, at }));
  }

  _verifyCommitmentsFromInventoryDelta(deltas: Map<string, number>, now = this.clock()): any[] {
    const store = this.getMemoryStore?.();
    if (!store || !deltas || deltas.size === 0) return [];
    const wKey = this.getWorldKey?.() ?? 'local';
    const pending = store.listCommitments(wKey, { status: 'open' });
    const fulfilled = [];
    for (const c of pending) {
      if (!c.item) continue;
      const delta = deltas.get(c.item) ?? 0;
      // Fulfillment requires verified net decrease in our inventory matching committed count
      if (delta <= -(c.count ?? 1)) {
        const done = store.fulfillCommitment(wKey, c.id, {
          inventory_delta: { [c.item]: delta },
          item: c.item,
          delta,
          observedAt: now,
        });
        fulfilled.push(done);
        const safe = sanitizeChatLine(`${c.player}，${c.count}个${formatItemZh(c.item)}已经交付核对完了。`);
        if (safe && !this.getActiveJob?.()) this._sendBestEffort(safe, { lane: 'ambient', now });
      }
    }
    return fulfilled;
  }

  verifyCommitmentsFromContainerSnapshot({ containerKey, items = [] }: { containerKey?: string; items?: any[] } = {}, now = this.clock()): any[] {
    const store = this.getMemoryStore?.();
    if (!containerKey) return [];
    const nextCounts = new Map();
    for (const it of Array.isArray(items) ? items : []) {
      if (it?.name && Number.isFinite(it.count) && it.count > 0) {
        nextCounts.set(it.name, (nextCounts.get(it.name) ?? 0) + it.count);
      }
    }
    const prevCounts = this._containerTotals.get(containerKey) ?? null;
    this._containerTotals.set(containerKey, nextCounts);
    if (!prevCounts || !store) return [];

    const wKey = this.getWorldKey?.() ?? 'local';
    const pending = store.listCommitments(wKey, { status: 'open' });
    const fulfilled = [];
    for (const c of pending) {
      if (!c.item) continue;
      const gain = (nextCounts.get(c.item) ?? 0) - (prevCounts.get(c.item) ?? 0);
      if (gain >= (c.count ?? 1)) {
        const done = store.fulfillCommitment(wKey, c.id, {
          container_delta: { [c.item]: gain },
          containerKey,
          item: c.item,
          delta: gain,
          observedAt: now,
        });
        fulfilled.push(done);
        const safe = sanitizeChatLine(`${c.player}，${c.count}个${formatItemZh(c.item)}已经放进箱子核对好了。`);
        if (safe && !this.getActiveJob?.()) this._sendBestEffort(safe, { lane: 'ambient', now });
      }
    }
    return fulfilled;
  }

  _matchPickups(now: number): void {
    const gain=this._gain;
    for (const [id,pickup] of this._pickups) {
      if (now-pickup.at>PICKUP_WINDOW_MS) { this._pickups.delete(id); continue; }
      if (!gain || now-gain.at>PICKUP_WINDOW_MS || pickup.inventorySeq<gain.before || pickup.inventorySeq>gain.seq) continue;
      const item=bareName(pickup.item), delta=gain.counts.get(item) ?? 0;
      const count=pickup.countKnown===false ? 1 : pickup.count;
      if (!(count>0 && delta>=count)) continue;
      this._pickups.delete(id);
      gain.counts.set(item,delta-count);
      const { spawn }=pickup, label=formatItemZh(item);
      const gift=pickup.countKnown!==false && delta===count && spawn?.count===count && this._matchesOffer(spawn,item,now) &&
        (this._offer.qty===null || this._offer.qty===count) &&
        ![...this._drops.values()].some(drop=>this._matchesOffer(drop,item,now));
      if (gift) this._offer=null;
      if (gift || isHighValueDrop(item)) this._offerFact(gift ? 'gift' : 'pickup',item,{
        lines:gift ? [`谢谢，收到你说的${label}啦！`, `你给的${label}进包啦，多谢！`]
          : [`叮，捡到${label}啦。`, `${label}捡到啦，稳稳在包里。`],
        count, entityId:id, inventorySeq:gain.seq, silent:pickup.silent,
      },gift ? 6 : 4,spawn?.uuid ?? spawn?.spawnSeq ?? `${id}:${pickup.inventorySeq}`);
    }
  }

  _matchesOffer(drop: any, item: string, now: number): boolean {
    const offer=this._offer;
    return offer && now-offer.at<=OFFER_WINDOW_MS && (offer.label===formatItemZh(item) || bareName(offer.label)===item) &&
      drop?.item===item && isValidPoint(drop.pos) &&
      Math.abs(drop.at-offer.at)<=OFFER_WINDOW_MS && separation(drop.pos,offer.pos)<=3;
  }

  handleMilestone({ playbook, episode, phase, silent, fact }: { playbook?: any; episode?: any; phase?: any; silent?: any; fact?: any }): void {
    const verified=phase==='verified';
    const item=verified && fact?.key==='item' ? formatItemZh(fact.value) : null;
    const lines=(verified ? DONE_LINES : NEXT_LINES)[playbook] ??
      (item ? [`包里有${item}啦。`, `核过背包了，${item}在里头。`] : null);
    if (lines) this._offerFact(phase,playbook ?? fact.value,{ lines,silent },verified ? 4 : 3,episode);
  }

  handlePostCombat({ target, killed, killCredit, escaped, episode, silent }: { target?: any; killed?: boolean; killCredit?: any; escaped?: boolean; episode?: any; silent?: any }): void {
    const label=hostileLabel(target) ?? '敌怪';
    if (killed===true) this._offerFact('combat',label,{
      lines:killCredit==='self' ? [`呼，刚解决那只${label}啦。`, `那只${label}让我打趴了。呼！`]
        : [`刚才那只${label}倒下啦。`, `瞧，那只${label}已经倒下了。`], silent,
    },5,episode);
    else if (escaped===true) this._offerFact('escape',target,{
      lines:target==='drowning' ? AMBIENT_LINES.drowning : AMBIENT_LINES.escape,silent,
    },6,episode);
  }

  resetFacts() {
    this._seen=new Set(); this._ownerPresence=new Map();
    this._drops=new Map(); this._pickups=new Map();
    this._weather=null; this._biome=null; this._night=false;
    this._offer=null; this._inventory=null; this._gain=null; this._candidate=null;
  }

  resetForEpoch() {
    this.clearDeferredSpawnAcks();
    this.resetFacts();
  }
}
