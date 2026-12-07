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
const CN_CHAT_EXCLAMATION_END = /(?:啦|咯|喽|哇|哦|噢|哈|哈哈|嘿嘿|嘻嘻|呢|吗|么|嘛|没有|没|什么|啥|怎么样|咋样)$/;
const CN_ORDER = new RegExp(
  `^(?:回(?:家|基地|营地|来|去)(?![了啦咯过的真好太挺很就没不])|过来(?![了啦咯过的真好太挺很就没不])|跟(?:着我|我来)(?:[吧呀啊]|$)|出发(?![了啦咯过的真好太挺很就没不])|走吧|前往.+|换个地方|` +
  `(?:去)?(?:${AVOIDANCE_VERBS_ZH}|挖|砍|采|捡|找|拿|放|带|建|造|盖|做|烧|炼|合成|睡|吃|打|杀|清|种|整理|清理|修|补|扔|丢|换上|穿上|脱下|切(?:换)?(?:到|成|为)?|换(?:成|为)|装上|举(?:起)?)\\s*(?!着|了|啦|咯|过|的|得|完|好|饱|醒|到|死|不|没|真|太|挺|很|超|多|少|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\\s]|` +
  `把.+(?:放|存|扔|丢|给|拿|带|交|递|送|搬|取|补|修)|` +
  `(?:副手|主手|左手|右手)(?:里|上)?(?:放|拿|切(?:换)?|换(?:成|上|为)?|装(?:上)?|举(?:起)?|配)\\s*(?!着|了|的|什么|啥|哪)[^了吗么呢啊呀吧嘛？?\\s]|` +
  `(?:(?:如果|要是|一旦|等会儿?)?(?:有怪|遇怪|遇敌|遇到怪|见到怪|看到怪|看见怪|被打|挨打|遇险|(?:遇到|碰到|见到|看到|看见)${NAMED_HOSTILE_ZH})).*(?:切|换|举|拿|用|防|挡|打|砍|杀|撤|跑|退|躲|反击|迎战))`
);
const EN_ORDER = /^(?:(?:please|first|then|instead|now|go(?:\s+and)?)\s+)*(?:come (?:here|back)|go (?:home|back|to\s+\S+)|return (?:home|to\s+\S+)|follow me|avoid\s+\S+|(?:mine|dig|collect|pick up|gather|find|craft|build|place|bring|drop|equip|attack|fight|kill)\s+\S+)/i;
const CANCEL_CURRENT_TASK = /^(?:(?:先)?(?:别|不要)(?:再)?\s*(?:挖|砍|打|攻击|追|采|建|捡|走|干|做|继续)了|don['’]t (?:dig|mine|chop|attack|follow|continue))$/i;

export function isOrderClause(clause: string): boolean {
  if (RHETORICAL_TACTICAL_CORRECTION_RE.test(clause)) return true;
  if (/[？?]$/.test(clause) || CN_CHAT_EXCLAMATION_END.test(clause)) return false;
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

export interface MissionProgressLike {
  playbook?: string | null;
  item?: string | null;
  target?: number;
  confirmed?: number;
  remaining?: number;
}
