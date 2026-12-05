import {
  LIMITS,
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  formatItemZh,
  isHighValueDrop,
  isValidPoint,
  toCellKey,
} from '../contracts/index.js';
import { isHostileEntity, isOwnerStopPhrase } from '../policy/index.js';
import { AUTONOMY_TIERS } from '../body/autonomy-stack.js';
import { raycastFirstHit } from '../body/navigation/work-geometry.js';
import {
  HOME_CHECK_RE,
  classifyOwnerOrder,
  classifyTier1Query,
  isOwnerDirectiveOrCorrection,
} from './chat/intent-classifier.js';
import {
  mentionsItemOrResource,
  summarizeContainers,
  summarizeGear,
  summarizeInventory,
} from './chat/inventory-responder.js';

export { classifyOwnerOrder, isOwnerDirectiveOrCorrection };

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

const ISSUE_ZH_MAP: Record<string, string> = Object.freeze({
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

function humanizeIssueReason(reason: any): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(ISSUE_ZH_MAP, trimmed)) return ISSUE_ZH_MAP[trimmed];
  if (/[\u4e00-\u9fff]/.test(trimmed) && !/[A-Z0-9_]{3,}|[a-z]+_[a-z]+/.test(trimmed)) return trimmed;
  return '刚才遇到点小状况卡了一下';
}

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
    return mentionsItemOrResource(q);
  }

  classifyTier1(queryText: any, { skipStopCheck = false }: { skipStopCheck?: boolean } = {}): string | null {
    return classifyTier1Query(queryText, {
      skipStopCheck,
      mentionsItemOrResource: (q) => this._mentionsItemOrResource(q),
      getActiveMissionProgress: this.getActiveMissionProgress,
    });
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
      for (let slot = 5; slot <= 45; slot++) {
        const stack = slots[slot];
        if (!stack?.name) {
          if (slot >= 9 && slot <= 44) emptySlots++;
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
      if (snap.equipment && typeof snap.equipment === 'object') {
        for (const armorKey of ['head', 'torso', 'legs', 'feet']) {
          const worn = snap.equipment[armorKey];
          if (typeof worn === 'string' && worn) {
            const cleanWorn = worn.replace(/^minecraft:/, '');
            counts.set(cleanWorn, (counts.get(cleanWorn) ?? 0) + 1);
          }
        }
      }
      return { counts, emptySlots: Number.isFinite(snap.emptySlots) ? snap.emptySlots : null, stale: Boolean(snap.stale) };
    }
    return null;
  }

  _summarizeInventory(queryText: any): string | null {
    const inv = this._readInventoryCounts();
    if (!inv) return null;
    return summarizeInventory({
      counts: inv.counts,
      emptySlots: inv.emptySlots,
      stale: inv.stale,
      queryText,
      pickLine: (...lines) => this._pickLine(...lines),
    });
  }

  _summarizeGear(ctx: any, queryText: any): string | null {
    return summarizeGear({
      snap: ctx.snap,
      queryText,
      pickLine: (...lines) => this._pickLine(...lines),
    });
  }

  _summarizeContainers(queryText: any): string | null {
    let records;
    try { records = this.getBody?.()?.knownContainers?.(32); } catch {}
    if (!Array.isArray(records)) return null;
    return summarizeContainers({
      records,
      queryText,
      pickLine: (...lines) => this._pickLine(...lines),
      formatCoords,
      bareName,
    });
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
      const targetSeq = getSeq();
      if (this.isClosed() || (epoch != null && this.getEpoch?.() !== epoch)) {
        if (!this.isClosed() && targetSeq != null) this._clearEventLocalAcked(targetSeq);
        return;
      }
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
  } = {}): {
    accepted: boolean;
    reason?: string;
    deduplicated?: boolean;
    role?: string;
    channel?: string;
    onlinePlayers?: number | null;
    decision?: string;
    commitment?: any;
    commitmentRequest?: {
      player: string;
      role: string;
      kind: string;
      item: string | null;
      count: number;
      note: string;
    };
    replyText?: string | null;
    sent?: boolean;
    bufferSize?: number;
  } {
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
    let commitmentRequest = null;
    let replyText = null;

    if (role === 'stranger') {
      if (req || isOrder) {
        decision = 'decline_stranger';
        replyText = '不好意思，物资和操作只能听主人或白名单好友的安排，闲聊随时欢迎。';
      } else if (resolvedChannel === 'whisper' || addressed) {
        decision = 'friendly_chat';
        replyText = `嗨 ${sender}，我在这边忙生存呢，有空随时聊。`;
      }
    } else if (role === 'friend') {
      if (req) {
        commitmentRequest = {
          player: sender,
          role,
          kind: req.kind,
          item: req.item,
          count: req.count,
          note: req.note,
        };
        decision = 'commitment_requested';
        if (resolvedChannel === 'whisper' || players! <= 2 || addressed) {
          replyText = `收到，${sender}，你的消息我记在对话里转告一下。`;
        }
      } else if (resolvedChannel === 'whisper' || players! <= 2 || addressed) {
        decision = 'friendly_chat';
        replyText = resolvedChannel === 'whisper'
          ? `收到，${sender}，我在呢。`
          : `在呢 ${sender}，有需要帮忙随时叫我。`;
      }
    } else if (role === 'owner') {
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
      ...(commitmentRequest ? { commitmentRequest } : {}),
      replyText,
      sent,
      bufferSize: this._socialBuffer.length,
    };
  }

  getSocialBuffer() {
    return this._socialBuffer.map(({ name, role, text, channel, at }) => ({ name, role, text, channel, at }));
  }

  verifyCommitmentsFromDropReceipt({
    toPlayer = null,
    item = null,
    count = 0,
    status = null,
    effects = null,
  }: {
    toPlayer?: string | null;
    item?: string | null;
    count?: number;
    status?: string | null;
    effects?: string | null;
  } = {}, now = this.clock()): any[] {
    const store = this.getMemoryStore?.();
    const cleanPlayer = typeof toPlayer === 'string' ? toPlayer.trim() : '';
    const cleanItem = typeof item === 'string' ? item.trim() : '';
    if (!store || status !== 'ok' || effects !== FX.CONFIRMED || !cleanPlayer || !cleanItem || !Number.isFinite(count) || count < 1) {
      return [];
    }
    const wKey = this.getWorldKey?.() ?? 'local';
    const targetLower = cleanPlayer.toLowerCase();
    const pending = store.listCommitments(wKey, { status: 'open' });
    const fulfilled = [];
    let remaining = count;
    for (const c of pending) {
      if (!c.item || c.item !== cleanItem) continue;
      if (String(c.player ?? '').trim().toLowerCase() !== targetLower) continue;
      const need = c.count ?? 1;
      if (remaining >= need) {
        remaining -= need;
        const done = store.fulfillCommitment(wKey, c.id, {
          verified: true,
          via: 'mc.drop',
          toPlayer: cleanPlayer,
          inventory_delta: { [c.item]: -need },
          item: c.item,
          delta: -need,
          observedAt: now,
        });
        fulfilled.push(done);
        const safe = sanitizeChatLine(`${c.player}，${need}个${formatItemZh(c.item)}已经交给你核对完了。`);
        if (safe && !this.getActiveJob?.()) this._sendBestEffort(safe, { lane: 'ambient', now });
      }
    }
    return fulfilled;
  }

  verifyCommitmentsFromContainerReceipt({
    containerKey = null,
    pos = null,
    dimension = null,
    items = null,
    deltaByItem = null,
    confirmedWrite = false,
  }: {
    containerKey?: string | null;
    pos?: any;
    dimension?: string | null;
    items?: any[] | null;
    deltaByItem?: Record<string, number> | Map<string, number> | null;
    confirmedWrite?: boolean;
  } = {}, now = this.clock()): any[] {
    const store = this.getMemoryStore?.();
    if (!confirmedWrite || !store) return [];

    let resolvedDim = typeof dimension === 'string' && dimension.trim() ? dimension.trim() : null;
    let resolvedPos = isValidPoint(pos)
      ? { x: Math.floor(Number(pos.x)), y: Math.floor(Number(pos.y)), z: Math.floor(Number(pos.z)) }
      : null;
    let resolvedKey = typeof containerKey === 'string' && containerKey.trim() ? containerKey.trim() : null;

    if (resolvedKey && (!resolvedPos || !resolvedDim)) {
      const pipe = resolvedKey.indexOf('|');
      if (pipe > 0) {
        const dimPart = resolvedKey.slice(0, pipe).trim();
        const coords = resolvedKey.slice(pipe + 1).split(',').map(Number);
        if (!resolvedDim && dimPart) resolvedDim = dimPart;
        if (!resolvedPos && coords.length === 3 && coords.every(Number.isFinite)) {
          resolvedPos = { x: Math.floor(coords[0]), y: Math.floor(coords[1]), z: Math.floor(coords[2]) };
        }
      }
    }
    if (!resolvedKey && resolvedPos) {
      resolvedKey = `${resolvedDim ?? 'overworld'}|${resolvedPos.x},${resolvedPos.y},${resolvedPos.z}`;
    }
    if (!resolvedKey) return [];

    const gains = new Map<string, number>();
    if (deltaByItem instanceof Map) {
      for (const [k, v] of deltaByItem.entries()) {
        if (typeof k === 'string' && k.trim() && Number.isFinite(v) && v > 0) gains.set(k.trim(), v);
      }
    } else if (deltaByItem && typeof deltaByItem === 'object') {
      for (const [k, v] of Object.entries(deltaByItem)) {
        if (k.trim() && Number.isFinite(v) && v > 0) gains.set(k.trim(), v);
      }
    } else if (Array.isArray(items)) {
      const nextCounts = new Map<string, number>();
      for (const it of items) {
        if (it?.name && Number.isFinite(it.count) && it.count > 0) {
          nextCounts.set(it.name, (nextCounts.get(it.name) ?? 0) + it.count);
        }
      }
      const prevCounts = this._containerTotals.get(resolvedKey) ?? null;
      this._rememberContainerTotals(resolvedKey, nextCounts);
      if (!prevCounts) return [];
      for (const [name, cnt] of nextCounts.entries()) {
        const diff = cnt - (prevCounts.get(name) ?? 0);
        if (diff > 0) gains.set(name, diff);
      }
    }
    if (gains.size === 0) return [];

    const wKey = this.getWorldKey?.() ?? 'local';
    const pending = store.listCommitments(wKey, { status: 'open' });
    const fulfilled = [];
    for (const c of pending) {
      if (!c.item) continue;
      // Only fulfill commitments explicitly targeting this designated container.
      const hasDesignatedPos = isValidPoint(c.targetPos);
      const hasDesignatedKey = typeof c.containerKey === 'string' && c.containerKey.trim().length > 0;
      if (!hasDesignatedPos && !hasDesignatedKey) continue;
      let targetMatches = false;
      if (hasDesignatedKey) {
        targetMatches = c.containerKey.trim() === resolvedKey;
      } else if (hasDesignatedPos && resolvedPos) {
        const samePos =
          Math.floor(Number(c.targetPos.x)) === resolvedPos.x &&
          Math.floor(Number(c.targetPos.y)) === resolvedPos.y &&
          Math.floor(Number(c.targetPos.z)) === resolvedPos.z;
        const sameDim = !c.dimension || !resolvedDim || c.dimension === resolvedDim;
        targetMatches = samePos && sameDim;
      }
      if (!targetMatches) continue;

      const gain = gains.get(c.item) ?? 0;
      const need = c.count ?? 1;
      if (gain >= need) {
        gains.set(c.item, gain - need);
        const done = store.fulfillCommitment(wKey, c.id, {
          verified: true,
          via: 'container_write',
          container_delta: { [c.item]: need },
          containerKey: resolvedKey,
          item: c.item,
          delta: need,
          observedAt: now,
        });
        fulfilled.push(done);
        const safe = sanitizeChatLine(`${c.player}，${need}个${formatItemZh(c.item)}已经放进指定箱子核对好了。`);
        if (safe && !this.getActiveJob?.()) this._sendBestEffort(safe, { lane: 'ambient', now });
      }
    }
    return fulfilled;
  }

  verifyCommitmentsFromContainerSnapshot({
    containerKey,
    items = [],
    confirmedWrite = false,
    pos = null,
    dimension = null,
  }: {
    containerKey?: string;
    items?: any[];
    confirmedWrite?: boolean;
    pos?: any;
    dimension?: string | null;
  } = {}, now = this.clock()): any[] {
    if (!containerKey) return [];
    if (confirmedWrite) {
      return this.verifyCommitmentsFromContainerReceipt({
        containerKey,
        pos,
        dimension,
        items,
        confirmedWrite: true,
      }, now);
    }
    const nextCounts = new Map<string, number>();
    for (const it of Array.isArray(items) ? items : []) {
      if (it?.name && Number.isFinite(it.count) && it.count > 0) {
        nextCounts.set(it.name, (nextCounts.get(it.name) ?? 0) + it.count);
      }
    }
    this._rememberContainerTotals(containerKey, nextCounts);
    return [];
  }

  _rememberContainerTotals(containerKey: string, counts: Map<string, number>): void {
    if (this._containerTotals.has(containerKey)) this._containerTotals.delete(containerKey);
    this._containerTotals.set(containerKey, counts);
    while (this._containerTotals.size > 128) {
      const oldest = this._containerTotals.keys().next().value;
      if (oldest === undefined) break;
      this._containerTotals.delete(oldest);
    }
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
    this._containerTotals.clear();
    this._weather=null; this._biome=null; this._night=false;
    this._offer=null; this._inventory=null; this._gain=null; this._candidate=null;
  }

  resetForEpoch() {
    this.clearDeferredSpawnAcks();
    this.getEvents?.()?.clearPendingLocalAnswers?.();
    this.resetFacts();
  }
}
