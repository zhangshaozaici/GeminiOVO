import {
  MINERAL_CATEGORY_ITEMS,
  formatItemZh,
  isFurnaceItem,
  isSafeFood,
  isToolItem,
  isWeaponItem,
  matchResourceCategory,
  matchResourceCategoryLabel,
} from '../../contracts/index.js';
import {
  CONTAINER_ITEM_LOCATION_RE,
  CONTAINER_OVERVIEW_RE,
  CONTAINER_POSITION_RE,
  CONTAINER_QUERY_RE,
} from './intent-classifier.js';
import {
  asNumber,
  asRecord,
  asString,
  type SnapshotLike,
  type UnknownRecord,
} from '../types.js';

const ALL_MINERAL_ITEMS = new Set([
  ...Object.values(MINERAL_CATEGORY_ITEMS).flat(),
  'charcoal',
  'quartz',
  'ancient_debris',
  'netherite_scrap',
  'netherite_ingot',
]);

export const SPECIFIC_ITEM_EXTRACT_RE = /(?:下界合金|钻石|深板岩|黄金|去皮)?(?:木|石|铁|金|钻石|下界合金|皮革|锁链)?(?:镐|剑|斧|锹|铲|锄|头盔|胸甲|护腿|靴子)|水桶|岩浆桶|铁桶|火把|盾牌|打火石|面包|牛排|熟猪排|附魔金苹果|金苹果|苹果|金胡萝卜|胡萝卜|烤马铃薯|马铃薯|土豆|甜菜根|小麦种子|甜菜种子|小麦|甘蔗|西瓜|南瓜|弓|弩|箭|床|工作台|高炉|烟熏炉|木炭|煤炭|铁矿石?|粗铁|铁锭|金矿石?|粗金|金锭|钻石矿?|绿宝石|青金石|红石|黑曜石|圆石|石头|原木|木板|木头|木棍|纸|书|皮革|羽毛|线|骨头|火药/;

export const GENERIC_CLASS_RULES = Object.freeze([
  { re: /工具/, match: (n: string) => isToolItem(n), label: '工具' },
  { re: /武器/, match: (n: string) => isWeaponItem(n), label: '武器' },
  { re: /熔炉|炉子/, match: (n: string) => isFurnaceItem(n), label: '熔炉' },
  { re: /(?<![木石铁金钻合])镐/, match: (n: string) => n.endsWith('_pickaxe'), label: '镐' },
  { re: /(?<![木石铁金钻合])剑/, match: (n: string) => n.endsWith('_sword'), label: '剑' },
  { re: /(?<![木石铁金钻合])斧/, match: (n: string) => n.endsWith('_axe'), label: '斧' },
  { re: /(?<![木石铁金钻合])(?:锹|铲)/, match: (n: string) => n.endsWith('_shovel'), label: '锹' },
  { re: /(?<![木石铁金钻合])锄/, match: (n: string) => n.endsWith('_hoe'), label: '锄' },
  { re: /(?<![小甜南西]瓜?|麦|菜)种子/, match: (n: string) => n.endsWith('_seeds'), label: '种子' },
  { re: /食物|吃的|口粮/, match: (n: string) => isSafeFood(n), label: '食物' },
  { re: /床/, match: (n: string) => n.endsWith('_bed'), label: '床' },
  { re: /矿石?|矿产/, match: (n: string) => ALL_MINERAL_ITEMS.has(n) || n.endsWith('_ore') || n.startsWith('raw_'), label: '矿石' },
]);

const GENERAL_INVENTORY_OVERVIEW_RE = /(?:(?:包里|背包|身上|库存)(?:里)?(?:都有|有|还剩|装了|带了)?(?:什么|啥|哪些|多少东西|东西|情况|怎么样|咋样|空吗|满了吗|满没|还有几格|还有多少格|空几格)|(?:看看|查一下|列一下|报一下|清点一下)(?:你的?)?(?:背包|包里|库存)|^(?:你)?(?:背包|包里|库存)[？?。！!]*$|\binventory\b)/i;

export function mentionsItemOrResource(q: string): boolean {
  return Boolean(
    matchResourceCategoryLabel(q) ||
    SPECIFIC_ITEM_EXTRACT_RE.test(q) ||
    GENERIC_CLASS_RULES.some((r) => r.re.test(q))
  );
}

export function summarizeInventory({
  counts,
  emptySlots,
  stale,
  queryText,
  pickLine,
}: {
  counts: Map<string, number>;
  emptySlots: number | null;
  stale: boolean;
  queryText: unknown;
  pickLine: (...lines: string[]) => string;
}): string | null {
  const q = String(queryText ?? '');
  const space = emptySlots !== null ? `，还空着 ${emptySlots} 格` : '';
  const age = stale ? '（背包数据可能滞后）' : '';
  const present = (detail: string): string => pickLine(
    `我包里有${detail}${space}。${age}`, `数了下背包，有${detail}${space}。${age}`,
  );
  const absent = (label: string): string => pickLine(
    `我包里暂时没有${label}${space}。${age}`, `翻了眼背包，还没有${label}${space}。${age}`,
  );

  // 1. Exact resource category match via contracts matchResourceCategory (ignores tools/armor!).
  const catLabel = matchResourceCategoryLabel(q);
  if (catLabel) {
    let total = 0;
    const parts: string[] = [];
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

  // 2. Specific Chinese item name match (tools, buckets, food, etc.) via formatItemZh (exact-match-first!).
  const explicitMention = SPECIFIC_ITEM_EXTRACT_RE.exec(q)?.[0] ?? null;
  const matchedSpecific: Array<[string, number]> = [];
  for (const [name, cnt] of counts.entries()) {
    const zh = formatItemZh(name);
    if ((zh && zh.length >= 2 && q.includes(zh)) || q.toLowerCase().includes(name.toLowerCase())) {
      matchedSpecific.push([zh || name, cnt]);
    }
  }
  // #116: Drop shorter substring false positives (e.g. "苹果" when query asks for "金苹果").
  const exactFiltered = matchedSpecific.filter(([zh]) => {
    if (explicitMention && zh !== explicitMention && explicitMention.includes(zh)) return false;
    return !matchedSpecific.some(([otherZh]) => otherZh.length > zh.length && otherZh.includes(zh));
  });
  if (exactFiltered.length > 0) {
    const total = exactFiltered.reduce((s, [, c]) => s + c, 0);
    const parts = exactFiltered.slice(0, 3).map(([zh, c]) => `${zh} ${c}个`).join('、');
    return present(`${parts}（共 ${total} 个）`);
  }

  // 3. Explicit item or aggregate/generic class (including 工具/武器/熔炉).
  if (explicitMention) return absent(explicitMention);

  for (const rule of GENERIC_CLASS_RULES) {
    if (!rule.re.test(q)) continue;
    const hits: Array<[string, number]> = [];
    for (const [name, cnt] of counts.entries()) {
      if (rule.match(name)) hits.push([formatItemZh(name), cnt]);
    }
    if (hits.length > 0) {
      const parts = hits.slice(0, 3).map(([zh, c]) => `${zh} ${c}个`).join('、');
      return present(parts);
    }
    return absent(rule.label);
  }

  // 4. Only answer with general 4-item overview when the query actually asks for general inventory overview!
  // Unrecognized specific-item questions must return null so they aren't swallowed as local_answered: true.
  if (!GENERAL_INVENTORY_OVERVIEW_RE.test(q)) {
    return null;
  }

  if (counts.size === 0) {
    return pickLine(`背包空空的${space}。${age}`, `这会儿背包是空的${space}。${age}`);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([name, cnt]) => `${formatItemZh(name)} ${cnt}个`);
  return pickLine(
    `包里主要有 ${top.join('、')}${space}。${age}`,
    `翻了翻，包里大头是 ${top.join('、')}${space}。${age}`,
  );
}

export function summarizeGear({
  snap,
  queryText,
  pickLine,
}: {
  snap: SnapshotLike | null | undefined;
  queryText: unknown;
  pickLine: (...lines: string[]) => string;
}): string | null {
  const q = String(queryText ?? '');
  const eq = asRecord(snap?.equipment);
  if (!eq) return null;
  const armorSlots = ['head', 'torso', 'legs', 'feet'] as const;
  const armorKnown = armorSlots.every((slot) => slot in eq);
  if (
    (/副手/.test(q) && !('offhand' in eq)) ||
    (/手里|手上|拿着什么|拿的什么|\bholding\b/i.test(q) && !('hand' in eq)) ||
    (/穿|护甲|盔甲|防具|\barmou?r\b/i.test(q) && !armorKnown)
  ) {
    return null;
  }
  const armor = armorSlots.map((slot) => eq[slot]).filter(Boolean).map((item) => formatItemZh(item));
  const parts: string[] = [];
  if ('hand' in eq) parts.push(eq.hand ? `主手拿着${formatItemZh(eq.hand)}` : '主手空着');
  if ('offhand' in eq) parts.push(eq.offhand ? `副手拿着${formatItemZh(eq.offhand)}` : '副手空着');
  if (armor.length) parts.push(`身上穿着${armor.join('、')}`);
  else if (armorKnown) parts.push('身上没穿护甲');
  return parts.length ? pickLine(`我${parts.join('，')}。`, `嗯，${parts.join('，')}。`) : null;
}

export function summarizeContainers({
  records,
  queryText,
  pickLine,
  formatCoords,
  bareName,
}: {
  records: readonly unknown[];
  queryText: unknown;
  pickLine: (...lines: string[]) => string;
  formatCoords: (pos: unknown) => string | null;
  bareName: (name: unknown) => string;
}): string | null {
  if (!Array.isArray(records)) return null;
  const q = String(queryText ?? '');
  const noun = CONTAINER_QUERY_RE.exec(q)?.[0] ?? '';
  const [label, type] = /^(?:箱子|储物箱|chests?)$/i.test(noun) ? ['箱子', /^(?:trapped_)?chest$/]
    : /^(?:木桶|barrels?)$/i.test(noun) ? ['木桶', /^barrel$/]
      : /^(?:熔炉|furnaces?)$/i.test(noun) ? ['熔炉', /^(?:blast_)?furnace$/]
        : noun === '末影箱' ? ['末影箱', /^ender_chest$/] : ['容器', null];
  const containers: Array<{ pos: unknown; items: UnknownRecord[] }> = [];
  for (const raw of records) {
    const rec = asRecord(raw);
    if (!rec || !Array.isArray(rec.items)) continue;
    if (type && rec.containerType && !type.test(bareName(rec.containerType))) continue;
    const items: UnknownRecord[] = [];
    for (const entry of rec.items) {
      const itemRec = asRecord(entry);
      if (itemRec) items.push(itemRec);
    }
    containers.push({ pos: rec.pos, items });
  }
  if (!containers.length) return null;

  if (CONTAINER_POSITION_RE.test(q)) {
    const places = containers.map((c) => formatCoords(c.pos)).filter(Boolean).slice(0, 3).join('、');
    return places ? pickLine(`我记的${label}在 ${places}。`, `上次在 ${places} 看过${label}。`) : null;
  }

  const where = CONTAINER_ITEM_LOCATION_RE.test(q);
  const explicitMention = SPECIFIC_ITEM_EXTRACT_RE.exec(q)?.[0] ?? null;
  const namedMineral = /^(?:粗[铁金]|[铁金]锭|(?:铁|金|钻石)矿石?)$/.test(explicitMention ?? '');
  const matchedCatLabel = namedMineral ? null : matchResourceCategoryLabel(q);
  const genericRule = !matchedCatLabel && !explicitMention
    ? (GENERIC_CLASS_RULES.find((r) => r.re.test(q)) ?? null)
    : null;

  const itemMatchesQuery = (itemName: unknown): boolean => {
    const clean = String(itemName ?? '').replace(/^minecraft:/, '');
    if (!clean) return false;
    if (matchedCatLabel) return matchResourceCategory(q, clean);
    const zh = formatItemZh(clean);
    if (explicitMention) {
      return zh.includes(explicitMention);
    }
    if (genericRule) return genericRule.match(clean);
    return Boolean((zh && zh.length >= 2 && q.includes(zh)) || q.toLowerCase().includes(clean.toLowerCase()));
  };

  const isTargeted = Boolean(
    matchedCatLabel ||
    explicitMention ||
    genericRule ||
    containers.some((c) => c.items.some((it) => itemMatchesQuery(it.name))),
  );
  if (isTargeted) {
    const hits: string[] = [];
    let total = 0;
    for (const c of containers) {
      const posStr = formatCoords(c.pos);
      if (where && !posStr) continue;
      const chestCounts = new Map<string, number>();
      for (const it of c.items) {
        const itemName = asString(it.name);
        if (!itemName || !itemMatchesQuery(itemName)) continue;
        const clean = bareName(itemName);
        const cnt = asNumber(it.count) ?? 1;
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
      return pickLine(
        `上次开箱看到 ${detail}。我翻过的加起来是 ${total} 个。`,
        `我记得上次 ${detail}。记过的合起来是 ${total} 个。`,
      );
    }
    if (where) return null;
    const wanted = matchedCatLabel ?? explicitMention ?? genericRule?.label;
    return pickLine(
      `我上次翻的 ${containers.length} 处${label}里没见到${wanted}。`,
      `上次那 ${containers.length} 处${label}我看过，里面没找到${wanted}。`,
    );
  }

  if (where || !CONTAINER_OVERVIEW_RE.test(q)) return null;
  const totals = new Map<string, number>();
  for (const c of containers) {
    for (const it of c.items) {
      const itemName = asString(it.name);
      if (!itemName) continue;
      const clean = itemName.replace(/^minecraft:/, '');
      totals.set(clean, (totals.get(clean) ?? 0) + (asNumber(it.count) ?? 1));
    }
  }
  if (totals.size === 0) {
    return pickLine(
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
  return pickLine(
    `上次看的 ${containers.length} 处${label}${count}主要有 ${top}。`,
    `我记得上回开的 ${containers.length} 处${label}${count}大头是 ${top}。`,
  );
}
