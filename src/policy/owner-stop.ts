const CN_NEGATED_STOP_RE =
  /(?:别|不要|不用|不必|先别|千万别|可别|别先|切莫|莫)\s*(?:再\s*)?(?:停下?来?|停一下|停一会|停会儿|停手|停止|停住|暂停|取消|住手|算了)/;

const EN_NEGATED_STOP_RE =
  /\b(?:don['’]?t|do\s+not|never|not|shouldn['’]?t|won['’]?t|can['’]?t|cannot)\s+(?:you\s+)?(?:ever\s+)?(?:stop|halt|freeze|pause|cancel|wait|hold\s+on)\b/i;

const NON_BOT_STOP_NOUN_RE =
  /(?:停雨|雨停|停风|风停|停雪|雪停|停水|停电|停火|停课|停工|停业|停产|停摆|停滞|停顿|停泊|停留|停靠|停放|停车|停机|停飞|停航|停运|停播|停刊|停战|停薪|停职|停学|停药|停用|停牌|停售|停办|停表|停尸|消停|调停|居停|不停|停不下来|暂停键|停止键|停止按钮|急停开关|马不停蹄|适可而止|望梅止渴)/;

const EN_NON_BOT_STOP_NOUN_RE =
  /\b(?:bus\s+stop|pit\s+stop|truck\s+stop|stop\s+sign|stop\s+button|stop\s+light|pause\s+button|freeze\s+frame|stop\s+motion|wait\s+time|wait\s+list)\b/i;

const BARE_QUESTION_STOP_RE =
  /^(?:stop|halt|freeze|pause|cancel|wait|hold\s+on|停|停下|停一下|停手|停止|暂停|取消|别动|住手|等一下|等下|等等)[？?]+$/i;

const CN_PAST_OR_QUESTION_RE =
  /(?:为什么|为啥|怎么|咋|干嘛|干什么|为何|是不是|难道)[^，,！!。;；]*?(?:停|不动|暂停|住手)|(?:停了|停下了|停下来了|停止了|停手了|停住了|不动了|暂停了)\s*(?:吗|没|么|呢|呀|嘛|吧)?[？?。!！\s]*$|(?:停下?来?|停一下|停手|停止|停住|暂停)(?:了)?\s*(?:吗|没|么)[？?！!。.\s]*$/;

const EN_PAST_OR_QUESTION_RE =
  /\b(?:why\s+(?:did|do|have|are|were|would)|did\s+you|have\s+you|are\s+you|were\s+you|when\s+did|has\s+it|did\s+it)\s+(?:you\s+)?(?:stop(?:ped)?|halt(?:ed)?|freeze|froze|pause(?:d)?|wait(?:ed)?|hold\s+on)\b|\bwhy\b[^,;!]*\b(?:stop|halt|freeze|pause|wait)\b|\b(?:stopped|halted|paused|frozen)\s*\?/i;

const CN_LEAD_PREFIX_RE =
  /^(?:(?:你|嘿|喂|哎|唉|麻烦|请|拜托)\s*)*(?:(?:先|快|快点|赶紧|赶快|马上|立刻|现在|给我|帮我|就)\s*)*/;

const CN_STRONG_STOP_RE =
  /^(?:停下来|停一下|停一会|停会儿|停止|停手|停住|停下|住手)(?:$|[\s,，!！.。~～;；:：\u4e00-\u9fffA-Za-z0-9])/;

const CN_DONT_MOVE_RE =
  /^(?:别|不要|先别|别再|不要再)\s*动(?:$|了|[\s,，!！.。~～;；:：]|(?:先|快|马上|给我|站着|待着|等|看|听|过来|回来|别))/;

const CN_DONT_ACT_RE =
  /^(?:别|不要|先别|别再|不要再)\s*(?:挖|砍|打|攻击|杀|射|拆|建|造|盖|放|倒|走|跑|追|干|弄|做|采|烧|炼|捡|扔|丢|继续)(?:[^\s,，!！.。~～;；:：？?]{0,6}了(?:$|[\s,，!！.。~～;；:：\u4e00-\u9fff])|(?:$|[\s,，!！.。~～;；:：]|(?:先|快|过来|回来|停|等)))/;

const CN_SOFT_DISMISS_RE = /^(?:算了|没事(?:了)?|没关系|不用了|好吧)(?:[吧呀啊嘛]?)$/;
const CONTINUE_OVERRIDE_RE = /(?:继续|接着|照常|照旧|不用停|别停|接着干|没事了|\b(?:keep\s+going|carry\s+on|continue|never\s*mind)\b)/i;

const CN_STRICT_STOP_RE =
  /^(?:停停|停|暂停(?:一下|一会)?|取消|算了)(?:[吧呀啊嘛]?)(?:$|[\s,，!！.。~～;；:：])/;

const CN_STRICT_WAIT_RE =
  /^(?:等一下|等下|等等|等一等|等会|等一会|等会儿)(?:[吧呀啊]?)(?:$|[\s,，!！.。~～;；:：]+$|[,，!！.。~～;；:：])/;

const EN_LEAD_PREFIX_RE =
  /^(?:(?:hey|hi|yo|bot|ok|okay|please|pls|just|first)\b[\s,!]*)+/i;

const EN_STRONG_STOP_STANDALONE_RE =
  /^(?:stop|halt|freeze|cancel|pause)\b(?:\s*[,!;:.，！。~～]+.*|\s*)$/i;

const EN_STRONG_STOP_COMPOUND_RE =
  /^(?:stop|halt|freeze|cancel|pause)\s+(?:(?:and|then)\b|right\s+(?:there|now)|now\b|here\b|immediately\b|all\b|everything\b|it\b|that\b|this\b|doing\b|working\b|the\s+(?:task|job|script|mining|digging|attack)\b|[a-z]+ing\b)/i;

const EN_DONT_MOVE_RE =
  /^(?:don['’]?t|do\s+not)\s+(?:move|attack|hit|dig|mine|chop|place|go|run|follow)\b(?:\s*[,!;:.，！。~～].*|\s+(?:and|then|come|back|now|please)\b.*|\s*)$/i;

const EN_STRICT_WAIT_STANDALONE_RE =
  /^(?:wait(?:\s+(?:up|a\s+(?:sec|second|moment|minute)|there))?|hold\s+on(?:\s+a\s+(?:sec|second|moment|minute))?)\s*[!.~～]*$/i;

const EN_STRICT_WAIT_PUNCT_RE =
  /^(?:wait|hold\s+on)\s*[,!;:.，！。]\s*\S+/i;

const EN_STRICT_WAIT_IMPERATIVE_RE =
  /^(?:wait|hold\s+on)\s+(?:and\s+)?(?:come\s+here|come\s+back|come\b|look\b|stop\b|stay\b|listen\b|back\b|follow\b)/i;

const CLAUSE_SPLIT_RE = /[，,。！!；;\n]+/;

function isStopClause(clause: string): boolean {
  if (
    CN_NEGATED_STOP_RE.test(clause) ||
    EN_NEGATED_STOP_RE.test(clause) ||
    NON_BOT_STOP_NOUN_RE.test(clause) ||
    EN_NON_BOT_STOP_NOUN_RE.test(clause) ||
    BARE_QUESTION_STOP_RE.test(clause) ||
    CN_PAST_OR_QUESTION_RE.test(clause) ||
    EN_PAST_OR_QUESTION_RE.test(clause)
  ) {
    return false;
  }

  const cnRest = clause.replace(CN_LEAD_PREFIX_RE, '').trim();
  if (
    cnRest &&
    (CN_STRONG_STOP_RE.test(cnRest) ||
      CN_DONT_MOVE_RE.test(cnRest) ||
      CN_DONT_ACT_RE.test(cnRest) ||
      CN_STRICT_STOP_RE.test(cnRest) ||
      CN_STRICT_WAIT_RE.test(cnRest))
  ) {
    return true;
  }

  const enRest = clause.replace(EN_LEAD_PREFIX_RE, '').trim();
  if (
    enRest &&
    (EN_STRONG_STOP_STANDALONE_RE.test(enRest) ||
      EN_STRONG_STOP_COMPOUND_RE.test(enRest) ||
      EN_DONT_MOVE_RE.test(enRest) ||
      EN_STRICT_WAIT_STANDALONE_RE.test(enRest) ||
      EN_STRICT_WAIT_PUNCT_RE.test(enRest) ||
      EN_STRICT_WAIT_IMPERATIVE_RE.test(enRest))
  ) {
    return true;
  }

  return false;
}

/**
 * Classifies whether an owner chat message is an emergency/stop imperative.
 */
export function isOwnerStopPhrase(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const clauses = trimmed
    .split(CLAUSE_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;

  // #115: "算了，你继续挖吧" — a soft dismissal followed by an explicit continuation does not trigger emergency stop.
  for (let i = 0; i < clauses.length; i++) {
    if (!isStopClause(clauses[i])) continue;
    const cnRest = clauses[i].replace(CN_LEAD_PREFIX_RE, '').trim();
    if (CN_SOFT_DISMISS_RE.test(cnRest) && clauses.slice(i + 1).some((next) => CONTINUE_OVERRIDE_RE.test(next))) {
      continue;
    }
    return true;
  }
  return false;
}
