import { EFFECT_CERTAINTY as FX, formatItemZh, isValidPoint } from '../../contracts/index.js';
import { sanitizeChatLine } from './templates.js';

const COMMITMENT_ITEM_PATTERNS: ReadonlyArray<[RegExp, string]> = [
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

export function detectCommitmentRequest(
  text: unknown,
): { kind: string; item: string | null; count: number; note: string } | null {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const isReq = /(给我|带点|带些|拿点|送我|借我|分我|放箱子|帮忙拿|give\s+me|bring\s+me|drop\s+me|spare\s+some)/i.test(raw);
  if (!isReq) return null;
  const qtyMatch = raw.match(/(\d{1,2})\s*(?:个|块|根|组|颗)?/);
  const count = qtyMatch ? Math.max(1, Math.min(64, Number(qtyMatch[1]))) : 1;
  let item: string | null = null;
  for (const [re, id] of COMMITMENT_ITEM_PATTERNS) {
    if (re.test(raw)) {
      item = id;
      break;
    }
  }
  return { kind: 'deliver', item, count, note: raw.slice(0, 120) };
}

export interface CommitmentVerifierHost {
  getMemoryStore: () => any;
  getWorldKey: () => string;
  getActiveJob: () => any;
  sendAmbient: (safeText: string, now: number) => void;
}

export class CommitmentVerifier {
  readonly containerTotals = new Map<string, Map<string, number>>();
  private readonly host: CommitmentVerifierHost;

  constructor(host: CommitmentVerifierHost) {
    this.host = host;
  }

  clear(): void {
    this.containerTotals.clear();
  }

  rememberContainerTotals(containerKey: string, counts: Map<string, number>): void {
    if (this.containerTotals.has(containerKey)) this.containerTotals.delete(containerKey);
    this.containerTotals.set(containerKey, counts);
    while (this.containerTotals.size > 128) {
      const oldest = this.containerTotals.keys().next().value;
      if (oldest === undefined) break;
      this.containerTotals.delete(oldest);
    }
  }

  verifyFromDropReceipt(
    {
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
    } = {},
    now: number,
  ): any[] {
    const store = this.host.getMemoryStore();
    const cleanPlayer = typeof toPlayer === 'string' ? toPlayer.trim() : '';
    const cleanItem = typeof item === 'string' ? item.trim() : '';
    if (!store || status !== 'ok' || effects !== FX.CONFIRMED || !cleanPlayer || !cleanItem || !Number.isFinite(count) || count < 1) {
      return [];
    }
    const wKey = this.host.getWorldKey() ?? 'local';
    const targetLower = cleanPlayer.toLowerCase();
    const pending = store.listCommitments(wKey, { status: 'open' });
    const fulfilled: any[] = [];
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
        if (safe && !this.host.getActiveJob()) this.host.sendAmbient(safe, now);
      }
    }
    return fulfilled;
  }

  verifyFromContainerReceipt(
    {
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
    } = {},
    now: number,
  ): any[] {
    const store = this.host.getMemoryStore();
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
      const prevCounts = this.containerTotals.get(resolvedKey) ?? null;
      this.rememberContainerTotals(resolvedKey, nextCounts);
      if (!prevCounts) return [];
      for (const [name, cnt] of nextCounts.entries()) {
        const diff = cnt - (prevCounts.get(name) ?? 0);
        if (diff > 0) gains.set(name, diff);
      }
    }
    if (gains.size === 0) return [];

    const wKey = this.host.getWorldKey() ?? 'local';
    const pending = store.listCommitments(wKey, { status: 'open' });
    const fulfilled: any[] = [];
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
        if (safe && !this.host.getActiveJob()) this.host.sendAmbient(safe, now);
      }
    }
    return fulfilled;
  }

  verifyFromContainerSnapshot(
    {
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
    } = {},
    now: number,
  ): any[] {
    if (!containerKey) return [];
    if (confirmedWrite) {
      return this.verifyFromContainerReceipt(
        { containerKey, pos, dimension, items, confirmedWrite: true },
        now,
      );
    }
    const nextCounts = new Map<string, number>();
    for (const it of Array.isArray(items) ? items : []) {
      if (it?.name && Number.isFinite(it.count) && it.count > 0) {
        nextCounts.set(it.name, (nextCounts.get(it.name) ?? 0) + it.count);
      }
    }
    this.rememberContainerTotals(containerKey, nextCounts);
    return [];
  }
}
