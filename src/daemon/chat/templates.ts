import { LIMITS, isValidPoint } from '../../contracts/index.js';

export const DEFAULT_CHAT_LOCALE = 'zh-CN';

export interface ChatSocialTemplates {
  readonly declineStranger: string;
  readonly friendlyStranger: (sender: string) => string;
  readonly friendCommitmentRequest: (sender: string) => string;
  readonly friendlyWhisper: (sender: string) => string;
  readonly friendlyPublic: (sender: string) => string;
  readonly ownerCommitmentRecorded: (itemLabel: string) => string;
  readonly fallbackSupplyLabel: string;
}

export interface ChatLocaleBundle {
  readonly locale: string;
  readonly weather: Readonly<Record<string, readonly string[]>>;
  readonly ambient: Readonly<Record<string, readonly string[]>>;
  readonly biomes: Readonly<Record<string, string>>;
  readonly sight: Readonly<Record<string, readonly string[]>>;
  readonly next: Readonly<Record<string, readonly string[]>>;
  readonly done: Readonly<Record<string, readonly string[]>>;
  readonly actions: Readonly<Record<string, string>>;
  readonly playbooks: Readonly<Record<string, string>>;
  readonly hostiles: Readonly<Record<string, string>>;
  readonly issues: Readonly<Record<string, string>>;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly fallbackIssue: string;
  readonly fallbackHostile: string;
  readonly formatUnknownPlaybook: (playbookId: string) => string;
  readonly formatBiomeArrival: (biomeLabel: string) => readonly string[];
  readonly formatGiftPickup: (itemLabel: string) => readonly string[];
  readonly formatValuablePickup: (itemLabel: string) => readonly string[];
  readonly formatMilestoneItem: (itemLabel: string) => readonly string[];
  readonly formatCombatKillSelf: (hostileName: string) => readonly string[];
  readonly formatCombatKillOther: (hostileName: string) => readonly string[];
  readonly social: ChatSocialTemplates;
}

const ZH_CN_TEMPLATES: ChatLocaleBundle = Object.freeze({
  locale: 'zh-CN',
  weather: Object.freeze({
    clear: Object.freeze(['雨停啦，云终于肯让路了。', '放晴了，伞的事先不用想啦。']),
    rain: Object.freeze(['外头下雨啦，矿镐可没带伞。', '外面落雨了，今天的背景音换成滴滴答答。']),
    thunder: Object.freeze(['打雷了！耳朵比矿镐先吓一跳。', '轰一声，打雷啦。咱留个神。']),
  }),
  ambient: Object.freeze({
    dusk: Object.freeze(['太阳快收工啦。', '哎，天快黑了。']),
    night: Object.freeze(['入夜啦，暗处多看一眼。', '天黑了，留神脚边。']),
    ownerNear: Object.freeze(['哎，你回来啦。', '又见到你啦，单刷先告一段落。']),
    drowning: Object.freeze(['呼，喘上气了。', '能喘气了！这口气可算续上了。']),
    escape: Object.freeze(['呼，刚才那阵危险过去了。', '脱险啦，我先缓口气。']),
  }),
  biomes: Object.freeze({
    plains: '平原',
    desert: '沙漠',
    swamp: '沼泽',
    mangrove_swamp: '红树林',
    cherry_grove: '樱花林',
    forest: '森林',
    taiga: '针叶林',
    snowy_plains: '雪原',
    badlands: '恶地',
    jungle: '丛林',
    mushroom_fields: '蘑菇岛',
    lush_caves: '繁茂洞穴',
    dripstone_caves: '溶洞',
    deep_dark: '深暗之域',
  }),
  sight: Object.freeze({
    diamond_ore: Object.freeze(['看见钻石矿啦！到手再报数。', '噢，蓝点点！这边有钻石矿。']),
    ancient_debris: Object.freeze(['远古残骸！这趟眼睛挺争气。', '看见远古残骸啦，先认准这块。']),
    creeper: Object.freeze(['苦力怕在冒火花，先让它一让。', '苦力怕的引信亮了，离它远点！']),
  }),
  next: Object.freeze({
    survey: Object.freeze(['我先摸摸这片的底。', '先让我四下瞧一圈。']),
    gather: Object.freeze(['该找材料啦，到手再报数。', '我去找这趟要的材料，眼睛睁大点。']),
    travel: Object.freeze(['下一站，走着！', '腿脚准备好啦，这就出发。']),
    transfer: Object.freeze(['轮到我理物资啦。', '我来挪挪这些东西，数清再报。']),
    sustain: Object.freeze(['先顾补给，把小命养好。', '我先补一补，活儿不急这一下。']),
    produce: Object.freeze(['轮到手艺活儿啦。', '好，我来做这批东西。']),
    place: Object.freeze(['来，一块一块搭。', '我来放这几块，放稳再说。']),
    tend: Object.freeze(['我去照看一下农场。', '轮到田里的活儿啦。']),
  }),
  done: Object.freeze({
    survey: Object.freeze(['这片看过啦，心里有数了。', '好，这一带我瞧过一圈啦。']),
    gather: Object.freeze(['齐啦！这趟要的数够了。', '到数啦，这趟材料收齐了。']),
    travel: Object.freeze(['到啦，脚能歇歇了。', '嘿，地方走对了，已经到了。']),
    transfer: Object.freeze(['物资这份理妥啦。', '这批东西都过完手啦。']),
    sustain: Object.freeze(['补给妥啦，缓过来了。', '好，补给这关过啦。']),
    produce: Object.freeze(['做齐啦！这份可以收工了。', '成啦，要做的这一批够数了。']),
    place: Object.freeze(['这批放稳了，我对过方块啦。', '好，这一步的方块都对上了。']),
    tend: Object.freeze(['这份农活妥了。', '好，农场这一步照看完啦。']),
  }),
  actions: Object.freeze({
    'mc.dig': '正在挖方块',
    'mc.move': '正在赶路',
    'mc.use': '正忙手上这一下',
    'mc.attack': '正应付旁边的敌怪',
    'mc.window': '正忙着眼前的格子',
    'mc.equip': '正换装备',
    'mc.drop': '正腾手里的东西',
  }),
  playbooks: Object.freeze({
    survey: '正在探查周边',
    gather: '正在采集资源',
    travel: '正在赶路',
    transfer: '正在整理物资',
    sustain: '正在补给休整',
    produce: '正在制作冶炼',
    place: '正在放置建造',
    tend: '正在照料农牧',
  }),
  hostiles: Object.freeze({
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
  }),
  issues: Object.freeze({
    BAD_ARGUMENT: '刚才参数或条件没对上',
    OBJECTIVE_BLOCKED: '刚才那步受条件或地形限制，暂时没法继续执行',
    objective_blocked: '刚才那步受条件或地形限制，暂时没法继续执行',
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
  }),
  dimensions: Object.freeze({
    overworld: '主世界',
    the_nether: '下界',
    the_end: '末地',
  }),
  fallbackIssue: '刚才遇到点小状况卡了一下',
  fallbackHostile: '敌怪',
  formatUnknownPlaybook: (playbookId: string) => `正在处理${playbookId}这摊事`,
  formatBiomeArrival: (label: string) => [`到${label}这边啦。`, `换地方啦，这儿是${label}。`],
  formatGiftPickup: (label: string) => [`谢谢，收到你说的${label}啦！`, `你给的${label}进包啦，多谢！`],
  formatValuablePickup: (label: string) => [`叮，捡到${label}啦。`, `${label}捡到啦，稳稳在包里。`],
  formatMilestoneItem: (item: string) => [`包里有${item}啦。`, `核过背包了，${item}在里头。`],
  formatCombatKillSelf: (label: string) => [`呼，刚解决那只${label}啦。`, `那只${label}让我打趴了。呼！`],
  formatCombatKillOther: (label: string) => [`刚才那只${label}倒下啦。`, `瞧，那只${label}已经倒下了。`],
  social: Object.freeze({
    declineStranger: '不好意思，物资和操作只能听主人或白名单好友的安排，闲聊随时欢迎。',
    friendlyStranger: (sender: string) => `嗨 ${sender}，我在这边忙生存呢，有空随时聊。`,
    friendCommitmentRequest: (sender: string) => `收到，${sender}，你的消息我记在对话里转告一下。`,
    friendlyWhisper: (sender: string) => `收到，${sender}，我在呢。`,
    friendlyPublic: (sender: string) => `在呢 ${sender}，有需要帮忙随时叫我。`,
    ownerCommitmentRecorded: (label: string) => `记下了，备好${label}交给你后再跟你说。`,
    fallbackSupplyLabel: '这批物资',
  }),
});

export const CHAT_TEMPLATES: Record<string, ChatLocaleBundle> = {
  'zh-CN': ZH_CN_TEMPLATES,
};

export function resolveLocale(locale?: unknown): string {
  if (typeof locale !== 'string') return DEFAULT_CHAT_LOCALE;
  const cleaned = locale.trim().replace(/_/g, '-');
  if (!cleaned) return DEFAULT_CHAT_LOCALE;
  const lower = cleaned.toLowerCase();
  const keys = Object.keys(CHAT_TEMPLATES);
  const exact = keys.find((k) => k.toLowerCase() === lower);
  if (exact) return exact;
  const lang = lower.split('-')[0];
  if (lang) {
    const langMatch = keys.find((k) => k.toLowerCase() === lang || k.toLowerCase().startsWith(`${lang}-`));
    if (langMatch) return langMatch;
  }
  return DEFAULT_CHAT_LOCALE;
}

export function getChatTemplates(locale?: unknown): ChatLocaleBundle {
  return CHAT_TEMPLATES[resolveLocale(locale)] ?? CHAT_TEMPLATES[DEFAULT_CHAT_LOCALE];
}

export function registerChatTemplates(locale: string, bundle: ChatLocaleBundle): void {
  const key = locale.trim().replace(/_/g, '-');
  if (!key) throw new TypeError('Chat locale key must be a non-empty string.');
  CHAT_TEMPLATES[key] = bundle;
}

export const WEATHER_LINES: Readonly<Record<string, readonly string[]>> = CHAT_TEMPLATES['zh-CN'].weather;
export const AMBIENT_LINES: Readonly<Record<string, readonly string[]>> = CHAT_TEMPLATES['zh-CN'].ambient;
export const BIOME_ZH: Readonly<Record<string, string>> = CHAT_TEMPLATES['zh-CN'].biomes;
export const SIGHT_LINES: Readonly<Record<string, readonly string[]>> = CHAT_TEMPLATES['zh-CN'].sight;
export const NEXT_LINES: Readonly<Record<string, readonly string[]>> = CHAT_TEMPLATES['zh-CN'].next;
export const DONE_LINES: Readonly<Record<string, readonly string[]>> = CHAT_TEMPLATES['zh-CN'].done;
export const ACTION_ZH: Readonly<Record<string, string>> = CHAT_TEMPLATES['zh-CN'].actions;
export const PLAYBOOK_ZH: Readonly<Record<string, string>> = CHAT_TEMPLATES['zh-CN'].playbooks;
export const HOSTILE_ZH: Readonly<Record<string, string>> = CHAT_TEMPLATES['zh-CN'].hostiles;
export const ISSUE_ZH_MAP: Readonly<Record<string, string>> = CHAT_TEMPLATES['zh-CN'].issues;

export const separation = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export const bareName = (name: unknown): string => (typeof name === 'string' ? name.replace(/^minecraft:/, '') : '');

export function hostileLabel(target: unknown, locale?: unknown): string | null {
  if (typeof target !== 'string') return null;
  const name = target.replace(/^minecraft:/, '');
  const hostiles = getChatTemplates(locale).hostiles;
  return Object.hasOwn(hostiles, name) ? hostiles[name] : null;
}

export function humanizeIssueReason(reason: unknown, locale?: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  const tpl = getChatTemplates(locale);
  if (Object.hasOwn(tpl.issues, trimmed)) return tpl.issues[trimmed];
  if (/[\u4e00-\u9fff]/.test(trimmed) && !/[A-Z0-9_]{3,}|[a-z]+_[a-z]+/.test(trimmed)) return trimmed;
  return tpl.fallbackIssue;
}

export function formatDimLabel(dim: unknown, locale?: unknown): string | null {
  if (typeof dim !== 'string' || !dim) return null;
  const clean = dim.replace(/^minecraft:/, '');
  const dims = getChatTemplates(locale).dimensions;
  return Object.hasOwn(dims, clean) ? dims[clean] : clean;
}

export function formatDimZh(dim: unknown): string | null {
  return formatDimLabel(dim, DEFAULT_CHAT_LOCALE);
}

export function formatCoords(pos: unknown): string | null {
  if (!isValidPoint(pos)) return null;
  return `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})`;
}

export function sanitizeChatLine(text: unknown): string | null {
  const cleaned = String(text ?? '')
    .replace(/[\r\n\u0000-\u001f\u007f§]/g, ' ')
    .trim()
    .replace(/^\/+/, '');
  return cleaned ? cleaned.slice(0, LIMITS.SAY_MAX_CHARS) : null;
}
