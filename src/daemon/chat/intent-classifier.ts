import { isOwnerStopPhrase } from '../../policy/index.js';

export const IMPERATIVE_PREFIX_RE = /(?:帮我(?!看|查)|去帮|顺便|待会|等会儿?|快去|快回|快过来|给我(?!看)|麻烦你?去|请去|准备去)/;
const NAMED_HOSTILE_ZH = '(?:僵尸村民|僵尸|尸壳|溺尸|凋灵骷髅|骷髅|小白|苦力怕|爬行者|洞穴蜘蛛|蜘蛛|末影人|女巫|史莱姆|岩浆怪|幻翼|掠夺者|卫道士|唤魔者|劫掠兽|烈焰人|恶魂|猪灵蛮兵|疣猪兽|蠹虫|守卫者|监守者|敌怪|怪物|怪)';
const AVOIDANCE_VERBS_ZH = '(?:避开|绕开|绕过|躲开|远离)';

export const RHETORICAL_TACTICAL_CORRECTION_RE = new RegExp(
  `(?:遇到|碰到|见到|看到|看见|面对)?.*${NAMED_HOSTILE_ZH}.*(?:跑什么|干嘛跑|为啥跑|为什么跑|怎么不.*(?:打|砍|杀|反击|迎战)|为什么不.*(?:打|砍|杀|反击|迎战)|直接(?:打|砍|杀|上)|别跑|反击|迎战)`
);

export const IMPERATIVE_DIRECTIVE_RE = new RegExp(
  `(?:过来|跟着我|跟我来|回家吧|回来吧|走吧|出发|${AVOIDANCE_VERBS_ZH}[^了吗么呢啊呀吧嘛？?\\s]|去挖|去砍|去打|去杀|去找|去采|去拿|去放|去建|去造|去盖|去做|去烧|去炼|去合成|去睡|去吃|做把|做个|造个|盖个|建个|烧一|炼一|合成一|挖点|砍点|采点|找点|拿点|拿把|拿个|放个|给我拿|给我做|帮我挖|帮我砍|帮我打|帮我造|帮我做|帮我烧|帮我拿|帮我找|把.+(?:放|存|扔|丢|给|拿|带|交|递|送|搬|取)|(?:副手|主手|左手|右手)(?:里|上)?(?:放|拿|切(?:换)?|换(?:成|上|为)?|装(?:上)?|举(?:起)?|配)(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\\s]|(?:有怪|遇怪|遇敌|遇到怪|见到怪|看到怪|看见怪|被打|挨打|(?:遇到|碰到|见到|看到|看见)${NAMED_HOSTILE_ZH}).*(?:切|换|举|拿|用|挡|防|打|砍|杀|跑|撤|退|躲|反击|迎战))`
);

const ORDER_CLAUSES = /[，,。！!；;\n]+/;
const CN_ORDER_LEAD = /^(?:(?:请|麻烦|拜托|你|先|现在|接着|然后|改(?:成|为)?|转去|立刻|马上|赶快|赶紧|快点|快速|快|帮我|给我|去(?=帮我))\s*)+/;
const CN_ORDER = new RegExp(
  `^(?:回(?:家|基地|营地|来|去)|过来|跟(?:着我|我来)(?:[吧呀啊]|$)|出发|走吧|前往.+|换个地方|` +
  `(?:去)?(?:${AVOIDANCE_VERBS_ZH}|挖|砍|采|捡|找|拿|放|带|建|造|盖|做|烧|炼|合成|睡|吃|打|杀|清|种|整理|清理|修|补|扔|丢|换上|穿上|脱下|切(?:换)?(?:到|成|为)?|换(?:成|为)|装上|举(?:起)?)\\s*(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\\s]|` +
  `把.+(?:放|存|扔|丢|给|拿|带|交|递|送|搬|取|补|修)|` +
  `(?:副手|主手|左手|右手)(?:里|上)?(?:放|拿|切(?:换)?|换(?:成|上|为)?|装(?:上)?|举(?:起)?|配)\\s*(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\\s]|` +
  `(?:(?:如果|要是|一旦|等会儿?)?(?:有怪|遇怪|遇敌|遇到怪|见到怪|看到怪|看见怪|被打|挨打|遇险|(?:遇到|碰到|见到|看到|看见)${NAMED_HOSTILE_ZH})).*(?:切|换|举|拿|用|防|挡|打|砍|杀|撤|跑|退|躲|反击|迎战))`
);
const EN_ORDER = /^(?:(?:please|first|then|instead|now|go(?:\s+and)?)\s+)*(?:come (?:here|back)|go (?:home|back|to\s+\S+)|return (?:home|to\s+\S+)|follow me|avoid\s+\S+|(?:mine|dig|collect|pick up|gather|find|craft|build|place|bring|drop|equip|attack|fight|kill)\s+\S+)/i;
const CANCEL_CURRENT_TASK = /^(?:(?:先)?(?:别|不要)(?:再)?\s*(?:挖|砍|打|攻击|追|采|建|捡|走|干|做|继续)了|don['’]t (?:dig|mine|chop|attack|follow|continue))$/i;

export function isOrderClause(clause: string): boolean {
  if (RHETORICAL_TACTICAL_CORRECTION_RE.test(clause)) return true;
  if (/[？?]$|(?:没有|没|吗|么|呢|什么|啥|怎么样|咋样)$/.test(clause)) return false;
  const rest = clause.replace(CN_ORDER_LEAD, '').trim();
  return CN_ORDER.test(rest) || EN_ORDER.test(clause);
}

export function classifyOwnerOrder(text: unknown): 'stop' | 'directive' | null {
  const full = String(text ?? '').trim();
  if (!full) return null;
  const clauses = full.split(ORDER_CLAUSES).map((clause) => clause.trim()).filter(Boolean);
  let replacement = clauses.findIndex(isOrderClause);
  if (replacement < 0 && RHETORICAL_TACTICAL_CORRECTION_RE.test(full)) {
    replacement = 0;
  }
  // “别挖了，先回家” replaces a task. An explicit “停手” still wins in any clause.
  if (clauses.some((clause, i) => !(i < replacement && CANCEL_CURRENT_TASK.test(clause)) && isOwnerStopPhrase(clause))) {
    return 'stop';
  }
  return replacement < 0 ? null : 'directive';
}

export function isOwnerDirectiveOrCorrection(text: unknown): boolean {
  return classifyOwnerOrder(text) === 'directive';
}

export const NONFACTUAL_QUERY_RE = /^(?:你)?(?:不是|不对|别|不要|该|应该|穿上|脱下|卸下|换上)|为什么|为何|为啥|怎么(?!样)|如何|(?<!在)做(?:啥|什么)|\b(?:why|how (?:to|do|should|come))\b/i;
const BOX_ZH = '(?:储物箱|末影箱|箱子|木桶|熔炉|容器)';
const BOX_EN = '(?:chests?|barrels?|furnaces?|containers?)';
const BOX_SUBJECT = `(?:附近的?|[这那]个)?${BOX_ZH}`;
const BOX_INSIDE = '(?:里(?:面)?|内|中)';
const CLAUSE_CHAR = '[^，。！？,.?!；;]';
const QUESTION_END = '[？?。！!.]*$';

export const CONTAINER_QUERY_RE = new RegExp(`${BOX_ZH}|\\b${BOX_EN}\\b`, 'i');
export const CONTAINER_CONTENTS_RE = new RegExp(
  `^(?:请问|(?:帮我|给我)?(?:看|查)(?:一下)?)?${BOX_SUBJECT}${BOX_INSIDE}?(?:现在|目前)?(?:还|都)?` +
  `(?:(?:有(?:啥|什么|多少|几|没有|没)|剩(?:多少|几)|(?:装|放|存)(?:了|着)?(?:啥|什么|多少|几))${CLAUSE_CHAR}*` +
  `|有${CLAUSE_CHAR}+(?:吗|没有|没))${QUESTION_END}`,
);
export const CONTAINER_POSITION_RE = new RegExp(
  `^(?:${BOX_SUBJECT}在?哪(?:里|儿|边)?|哪(?:里|儿)?(?:有|[放存]着)${BOX_ZH}` +
  `|where (?:is|are) (?:the )?${BOX_EN})${QUESTION_END}`, 'i',
);
export const CONTAINER_ITEM_LOCATION_RE = new RegExp(
  `^(?:(?:${BOX_ZH}${BOX_INSIDE})?哪(?:里|儿)?[放存]着${CLAUSE_CHAR}+` +
  `|${CLAUSE_CHAR}+?在哪(?:个|口)${BOX_ZH}${BOX_INSIDE}?` +
  `|哪(?:个|口)${BOX_ZH}${BOX_INSIDE}?(?:有|放着|存着)${CLAUSE_CHAR}+` +
  `|which ${BOX_EN} (?:has|holds|contains) ${CLAUSE_CHAR}+)${QUESTION_END}`, 'i',
);
export const ENGLISH_CONTAINER_CONTENTS_RE = new RegExp(
  `^(?:(?:what(?:'s| is| are)|(?:how (?:much|many)|is there|are there) ${CLAUSE_CHAR}+) in (?:the |this |that )?${BOX_EN}` +
  `|does (?:the|this|that) ${BOX_EN} have ${CLAUSE_CHAR}+)${QUESTION_END}`, 'i',
);
export const CONTAINER_OVERVIEW_RE = /(?:有|装|放|存)(?:了|着)?(?:什么|啥)|(?:有没有|有)(?:东西|物品)|多少(?:东西|物品)|^what(?:'s| is| are) in/i;
export const GEAR_QUERY_RE = /(?:穿(?:着|的)?(?:什么|啥)|身上穿(?:着|了)?(?:什么|啥)?|(?:副手|主手|手里|手上)(?:里|上)?(?:(?:拿|握|装|放|带)(?:着|了|的)?|是|有)(?:什么|啥|哪个|啥东西|吗|没)|(?:装备|护甲|盔甲|防具)(?:怎么样|咋样|如何|还有|有(?:什么|啥|多少|没|吗)|是(?:什么|啥)|满了吗|够吗|坏了吗|耐久|情况|状态|呢|[？?])|(?:什么|啥|哪[套个件把])(?:装备|护甲|盔甲|防具)|(?:看看|查一下|说一下)(?:你的?)?(?:装备|护甲|副手|手里)|拿着(?:什么|啥)|拿的(?:什么|啥)|\b(?:what\s+(?:gear|armor|armour|equipment|are you (?:wearing|holding))|(?:gear|armor|armour|equipment)\s*(?:status|check|\?)|holding\?)\b)/i;
export const VITALS_QUERY_RE = /(?:血量|多少血|还有.*血|掉血|残血|生命值?|饥饿|饱食|饿吗|饿不|饿了|健康|受伤|\b(?:vitals|hp|health|food|hunger)\b)/i;
export const INVENTORY_QUERY_RE = /(?:包里|背包|身上有|库存|带了多少|带了几个|挖了多少|采了多少|砍了多少|有多少|还有多少|还有几|几个|几块|几颗|几组|够了没|够不够|够了吗|\binventory\b)/i;
export const MISSION_QUOTA_QUERY_RE = /(?:(?:到底|一共|总共|还要|准备|打算|计划|需要|还得)?(?:弄|收|收集|挖|采|砍|打|攒|种|造|做|烧|抓|凑|集齐)(?:多少|几[个组颗根块把张件份])|(?:目标|配额|数量)(?:是|有)?(?:多少|几)|还差(?:多少|几))/;
export const RESOURCE_PROGRESS_QUERY_RE = /(?:(?:挖|采|砍|打|拿|弄|收集|捡|找)到|有没有|有没|还有|有).*(?:了吗|了没|吗|没|\?|？)/;
export const HOME_CHECK_RE = /(?:回来了吗|回来没|到家了吗|到家没|回家了吗|回到家了吗|在家吗|离家多远)/;
export const LOCATION_QUERY_RE = /(?:在哪|哪儿|哪里|到哪了|去哪了|位置|坐标|什么地方|没看到你|看不到你|找不到你|回来了吗|回来没|到家了吗|到家没|回家了吗|回到家了吗|在家吗|离家多远|\bwhere\b)/i;
export const ACTIVITY_QUERY_RE = /^(?:你)?干(?:嘛|啥|什么)(?:呢)?[？?。！!]*$|(?:在干(?:嘛|啥|什么)|在做(?:啥|什么)|在忙什么|在忙啥|忙啥呢|忙什么|弄啥呢|进度|找到没|找到了吗|找着没|挖到没|挖到了吗|采到没|采到了吗|砍到没|砍到了吗|挖完没|挖完了吗|弄好没|弄好了吗|好了吗|搞定没|做完没|做完了吗|怎么样了|咋样了|\b(?:doing|progress|status)\b)/i;
export const GREETING_QUERY_RE = /^(?:你?在吗|在不在|在么|还在吗|你好|您好|哈喽|嗨|早安|早上好|晚上好|hi|hello|hey|yo)(?:[\s？?。!！~～,，]*)$/i;

export interface MissionProgressLike {
  playbook?: string | null;
  item?: string | null;
  target?: number;
  confirmed?: number;
  remaining?: number;
}

export function classifyTier1Query(
  queryText: unknown,
  {
    skipStopCheck = false,
    mentionsItemOrResource,
    getActiveMissionProgress,
  }: {
    skipStopCheck?: boolean;
    mentionsItemOrResource: (q: string) => boolean;
    getActiveMissionProgress?: () => MissionProgressLike | null | undefined;
  }
): string | null {
  const q = String(queryText ?? '').trim();
  if (!q || (!skipStopCheck && isOwnerStopPhrase(q))) return null;
  if (GREETING_QUERY_RE.test(q)) return 'greeting';
  if (
    NONFACTUAL_QUERY_RE.test(q) ||
    IMPERATIVE_PREFIX_RE.test(q) ||
    IMPERATIVE_DIRECTIVE_RE.test(q) ||
    classifyOwnerOrder(q) === 'directive'
  ) {
    return null;
  }
  if (CONTAINER_POSITION_RE.test(q) || CONTAINER_ITEM_LOCATION_RE.test(q)) return 'containers';
  if (CONTAINER_QUERY_RE.test(q)) {
    // Allow inventory queries about carrying a furnace ("包里有熔炉吗") to go to inventory rather than container memory.
    if (/^(?:你)?(?:包里|背包|身上)/.test(q) && /熔炉|炉子/.test(q) && !CONTAINER_CONTENTS_RE.test(q)) {
      return 'inventory';
    }
    return CONTAINER_CONTENTS_RE.test(q) || ENGLISH_CONTAINER_CONTENTS_RE.test(q) ? 'containers' : null;
  }
  if (GEAR_QUERY_RE.test(q)) return 'gear';
  if (VITALS_QUERY_RE.test(q)) return 'vitals';
  if (MISSION_QUOTA_QUERY_RE.test(q)) {
    const mp = getActiveMissionProgress?.();
    return mp && typeof mp.target === 'number' && Number.isFinite(mp.target) && mp.target > 0 ? 'mission_quota' : null;
  }
  if (INVENTORY_QUERY_RE.test(q) || (RESOURCE_PROGRESS_QUERY_RE.test(q) && mentionsItemOrResource(q))) return 'inventory';
  if (LOCATION_QUERY_RE.test(q)) return 'location';
  if (ACTIVITY_QUERY_RE.test(q)) return 'activity';
  return null;
}
