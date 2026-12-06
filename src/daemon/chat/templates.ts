import { LIMITS, isValidPoint } from '../../contracts/index.js';

export const WEATHER_LINES: Record<string, string[]> = {
  clear: ['雨停啦，云终于肯让路了。', '放晴了，伞的事先不用想啦。'],
  rain: ['外头下雨啦，矿镐可没带伞。', '外面落雨了，今天的背景音换成滴滴答答。'],
  thunder: ['打雷了！耳朵比矿镐先吓一跳。', '轰一声，打雷啦。咱留个神。'],
};

export const AMBIENT_LINES: Record<string, string[]> = {
  dusk: ['太阳快收工啦。', '哎，天快黑了。'],
  night: ['入夜啦，暗处多看一眼。', '天黑了，留神脚边。'],
  ownerNear: ['哎，你回来啦。', '又见到你啦，单刷先告一段落。'],
  drowning: ['呼，喘上气了。', '能喘气了！这口气可算续上了。'],
  escape: ['呼，刚才那阵危险过去了。', '脱险啦，我先缓口气。'],
};

export const BIOME_ZH: Record<string, string> = {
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
};

export const SIGHT_LINES: Record<string, string[]> = {
  diamond_ore: ['看见钻石矿啦！到手再报数。', '噢，蓝点点！这边有钻石矿。'],
  ancient_debris: ['远古残骸！这趟眼睛挺争气。', '看见远古残骸啦，先认准这块。'],
  creeper: ['苦力怕在冒火花，先让它一让。', '苦力怕的引信亮了，离它远点！'],
};

export const NEXT_LINES: Record<string, string[]> = {
  survey: ['我先摸摸这片的底。', '先让我四下瞧一圈。'],
  gather: ['该找材料啦，到手再报数。', '我去找这趟要的材料，眼睛睁大点。'],
  travel: ['下一站，走着！', '腿脚准备好啦，这就出发。'],
  transfer: ['轮到我理物资啦。', '我来挪挪这些东西，数清再报。'],
  sustain: ['先顾补给，把小命养好。', '我先补一补，活儿不急这一下。'],
  produce: ['轮到手艺活儿啦。', '好，我来做这批东西。'],
  place: ['来，一块一块搭。', '我来放这几块，放稳再说。'],
  tend: ['我去照看一下农场。', '轮到田里的活儿啦。'],
};

export const DONE_LINES: Record<string, string[]> = {
  survey: ['这片看过啦，心里有数了。', '好，这一带我瞧过一圈啦。'],
  gather: ['齐啦！这趟要的数够了。', '到数啦，这趟材料收齐了。'],
  travel: ['到啦，脚能歇歇了。', '嘿，地方走对了，已经到了。'],
  transfer: ['物资这份理妥啦。', '这批东西都过完手啦。'],
  sustain: ['补给妥啦，缓过来了。', '好，补给这关过啦。'],
  produce: ['做齐啦！这份可以收工了。', '成啦，要做的这一批够数了。'],
  place: ['这批放稳了，我对过方块啦。', '好，这一步的方块都对上了。'],
  tend: ['这份农活妥了。', '好，农场这一步照看完啦。'],
};

export const ACTION_ZH: Record<string, string> = Object.freeze({
  'mc.dig': '正在挖方块',
  'mc.move': '正在赶路',
  'mc.use': '正忙手上这一下',
  'mc.attack': '正应付旁边的敌怪',
  'mc.window': '正忙着眼前的格子',
  'mc.equip': '正换装备',
  'mc.drop': '正腾手里的东西',
});

export const PLAYBOOK_ZH: Record<string, string> = Object.freeze({
  survey: '正在探查周边',
  gather: '正在采集资源',
  travel: '正在赶路',
  transfer: '正在整理物资',
  sustain: '正在补给休整',
  produce: '正在制作冶炼',
  place: '正在放置建造',
  tend: '正在照料农牧',
});

export const HOSTILE_ZH: Record<string, string> = Object.freeze({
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

export const ISSUE_ZH_MAP: Record<string, string> = Object.freeze({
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
});

export const separation = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export const bareName = (name: unknown): string => (typeof name === 'string' ? name.replace(/^minecraft:/, '') : '');

export function hostileLabel(target: unknown): string | null {
  if (typeof target !== 'string') return null;
  const name = target.replace(/^minecraft:/, '');
  return Object.hasOwn(HOSTILE_ZH, name) ? HOSTILE_ZH[name] : null;
}

export function humanizeIssueReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(ISSUE_ZH_MAP, trimmed)) return ISSUE_ZH_MAP[trimmed];
  if (/[\u4e00-\u9fff]/.test(trimmed) && !/[A-Z0-9_]{3,}|[a-z]+_[a-z]+/.test(trimmed)) return trimmed;
  return '刚才遇到点小状况卡了一下';
}

export function formatDimZh(dim: unknown): string | null {
  if (typeof dim !== 'string' || !dim) return null;
  const clean = dim.replace(/^minecraft:/, '');
  if (clean === 'the_nether') return '下界';
  if (clean === 'the_end') return '末地';
  if (clean === 'overworld') return '主世界';
  return clean;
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
