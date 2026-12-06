import { matchKnowledgeTriggers } from '../contracts/index.js';

export const DEFAULT_ADVISORY_MAX_BYTES = 180;
export const DEFAULT_ADVISORY_MAX_ITEMS = 2;
const DEFAULT_LESSON_COOLDOWN_MS = 180_000;
const DEFAULT_MAX_PER_SESSION = 3;
const DEFAULT_MAX_SEEN_ENTRIES = 512;

function utf8Bytes(str: string): number {
  return Buffer.byteLength(str, 'utf8');
}

function clipToUtf8Bytes(str: string, maxBytes: number): string {
  if (typeof str !== 'string' || maxBytes <= 0) return '';
  if (utf8Bytes(str) <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Bytes(str.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo).trimEnd();
}

function extractArmorNames(snapshot: any): string[] {
  const names: string[] = [];
  const eq = snapshot?.equipment;
  if (eq && typeof eq === 'object') {
    for (const slot of ['head', 'torso', 'legs', 'feet']) {
      const val = eq[slot];
      const name = typeof val === 'string' ? val : (val?.name ?? null);
      if (name) names.push(name);
    }
  }
  return names;
}

function extractInventoryStats(snapshot: any): { noTorchesWithLogs: boolean } {
  let hasLogs = false;
  let hasTorchOrCoal = false;
  const inv = snapshot?.inventory;
  const check = (name: any, count: any) => {
    if (!name || !(count > 0)) return;
    const clean = String(name).replace(/^minecraft:/, '');
    if (clean.endsWith('_log') || clean.endsWith('_stem')) hasLogs = true;
    if (clean === 'torch' || clean === 'soul_torch' || clean === 'coal' || clean === 'charcoal') hasTorchOrCoal = true;
  };
  if (Array.isArray(inv)) {
    for (const s of inv) check(s?.name ?? s?.item, s?.count ?? 1);
  } else if (inv && typeof inv === 'object') {
    for (const [k, v] of Object.entries(inv)) check(k, v);
  }
  return { noTorchesWithLogs: hasLogs && !hasTorchOrCoal };
}

function collectItems(params: any, result: any, stall: any): string[] {
  const items: string[] = [];
  const push = (v: any) => {
    if (typeof v === 'string' && v.trim()) items.push(v.trim());
    else if (Array.isArray(v)) {
      for (const el of v) push(el);
    } else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) items.push(k);
    }
  };
  if (params && typeof params === 'object') {
    push(params.target);
    push(params.targets);
    push(params.item);
    push(params.items);
    push(params.block);
    push(params.blocks);
    push(params.quotas);
    push(params.needs);
  }
  if (result?.returned && typeof result.returned === 'object') {
    push(result.returned.target);
    push(result.returned.item);
    push(result.returned.missing);
  }
  if (stall?.targetKey) push(stall.targetKey);
  return items;
}

function collectHazards({ eventType, tactical, result, failureReason, hazard }: { eventType?: string; tactical?: any; result?: any; failureReason?: any; hazard?: any }): string[] {
  const out: string[] = [];
  if (typeof hazard === 'string' && hazard) out.push(hazard);
  if (tactical?.hazards?.feetHazard) out.push(tactical.hazards.feetHazard);
  if (tactical?.hazards?.nearbyLava) out.push('lava');
  if (tactical?.hazards?.nearFire) out.push('fire');
  if (tactical?.pose?.submerged) out.push('drowning');
  if (typeof result?.hazard === 'string') out.push(result.hazard);
  if (typeof result?.cause === 'string') out.push(result.cause);
  if (typeof failureReason === 'string' && /drown|air|lava|fire|fall|suffoc/i.test(failureReason)) {
    if (/drown|air/i.test(failureReason)) out.push('drowning');
    if (/lava/i.test(failureReason)) out.push('lava');
    if (/fire/i.test(failureReason)) out.push('fire');
    if (/fall/i.test(failureReason)) out.push('fall');
    if (/suffoc/i.test(failureReason)) out.push('suffocation');
  }
  if (eventType === 'death' && typeof result?.deathCause === 'string') out.push(result.deathCause);
  return out;
}

function collectMobs({ snapshot, tactical, result, mob }: { snapshot?: any; tactical?: any; result?: any; mob?: any }): string[] {
  const out: string[] = [];
  if (typeof mob === 'string' && mob) out.push(mob);
  if (tactical?.threats?.nearestName) out.push(tactical.threats.nearestName);
  if (tactical?.shieldBreakThreat) out.push('vindicator');
  if (typeof result?.target === 'string') out.push(result.target);
  if (typeof result?.attacker === 'string') out.push(result.attacker);
  if (Array.isArray(snapshot?.nearby)) {
    for (const e of snapshot.nearby) {
      if (e?.name && (e.hostile || e.type === 'mob' || e.category === 'hostile')) out.push(e.name);
    }
  }
  return out;
}

function scoreLessonMatch(lesson: any, ctxTokens: Set<string>, { dimension, eventType, failureReason }: { dimension: string; eventType: string; failureReason: string | null }): number {
  if (!lesson || typeof lesson.text !== 'string' || !lesson.text.trim()) return 0;
  const textLower = lesson.text.toLowerCase();
  const tagsLower = Array.isArray(lesson.tags) ? lesson.tags.map((t: any) => String(t).toLowerCase()) : [];
  const kindLower = typeof lesson.kind === 'string' ? lesson.kind.toLowerCase() : '';
  let score = 0;

  if (dimension && (tagsLower.includes(dimension) || textLower.includes(dimension))) score += 12;
  if (eventType && (tagsLower.includes(eventType) || kindLower === eventType)) score += 10;
  if (failureReason && (tagsLower.includes(failureReason) || textLower.includes(failureReason))) score += 14;

  for (const tok of ctxTokens) {
    if (tok.length < 2) continue;
    if (tagsLower.some((t: any) => t === tok)) score += 10;
    else if (tagsLower.some((t: any) => t.includes(tok))) score += 5;
    if (textLower.includes(tok)) score += 6;
  }
  return score;
}

/**
 * Synchronous zero-I/O contextual knowledge advisor for edge attention events.
 */
export class KnowledgeAdvisor {
  #clock: () => number;
  #maxBytes: number;
  #maxItems: number;
  #maxPerSession: number;
  #maxSeen: number;
  #lastEpoch: number | null = null;
  #seen: Map<string, { lastAt: number; count: number; epoch: number }> = new Map(); // `${id}|${dim}|${epoch}` -> { lastAt, count, epoch }

  constructor({
    clock = Date.now,
    maxBytes = DEFAULT_ADVISORY_MAX_BYTES,
    maxItems = DEFAULT_ADVISORY_MAX_ITEMS,
    maxPerSession = DEFAULT_MAX_PER_SESSION,
    maxSeen = DEFAULT_MAX_SEEN_ENTRIES,
  }: {
    clock?: () => number;
    maxBytes?: number;
    maxItems?: number;
    maxPerSession?: number;
    maxSeen?: number;
  } = {}) {
    this.#clock = clock;
    this.#maxBytes = maxBytes;
    this.#maxItems = maxItems;
    this.#maxPerSession = maxPerSession;
    this.#maxSeen = Number.isSafeInteger(maxSeen) && maxSeen >= 1 ? maxSeen : DEFAULT_MAX_SEEN_ENTRIES;
  }

  get seenSize(): number {
    return this.#seen.size;
  }

  reset() {
    this.#seen.clear();
    this.#lastEpoch = null;
  }

  clear() {
    this.#seen.clear();
    this.#lastEpoch = null;
  }

  _pruneStaleEpochs(epoch: number): void {
    if (this.#lastEpoch !== null && epoch > this.#lastEpoch) {
      for (const [key, entry] of this.#seen) {
        if (entry.epoch < epoch) this.#seen.delete(key);
      }
    }
    if (this.#lastEpoch === null || epoch > this.#lastEpoch) {
      this.#lastEpoch = epoch;
    }
  }

  _isAllowedByHistory(id: string, dim: string | null | undefined, epoch: number | null | undefined, cooldownMs: number, now: number, habit: any): boolean {
    const key = `${id}|${dim ?? 'overworld'}|${epoch ?? 0}`;
    const entry = this.#seen.get(key);
    const failures = Number.isFinite(habit?.failures) ? habit.failures : 0;
    const shown = Number.isFinite(habit?.shown) ? habit.shown : 0;
    // Suppress mastered cards that have been shown repeatedly with zero failures
    if (shown >= 4 && failures === 0) return false;
    const effCap = failures >= 2 ? this.#maxPerSession + 2 : this.#maxPerSession;
    if (entry) {
      if (entry.count >= effCap) return false;
      if (Number.isFinite(cooldownMs) && now - entry.lastAt < cooldownMs) return false;
    }
    return true;
  }

  _markShown(id: string, dim: string | null | undefined, epoch: number | null | undefined, now: number): void {
    const effEpoch = typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : 0;
    this._pruneStaleEpochs(effEpoch);
    const key = `${id}|${dim ?? 'overworld'}|${effEpoch}`;
    const prev = this.#seen.get(key);
    this.#seen.delete(key);
    this.#seen.set(key, { lastAt: now, count: (prev?.count ?? 0) + 1, epoch: effEpoch });
    while (this.#seen.size > this.#maxSeen) {
      const oldest = this.#seen.keys().next().value;
      if (oldest === undefined) break;
      this.#seen.delete(oldest);
    }
  }

  _packBounded(candidates: Array<{ id: string; tip: string; source: 'lesson' | 'card'; score: number }>): Array<{ id: string; tip: string; src?: string }> {
    const picked: Array<{ id: string; tip: string; src?: string }> = [];
    for (const cand of candidates) {
      if (picked.length >= this.#maxItems) break;
      const baseEntry = cand.source === 'lesson'
        ? { id: cand.id, tip: cand.tip, src: 'lesson' }
        : { id: cand.id, tip: cand.tip };
      const testList = [...picked, baseEntry];
      if (utf8Bytes(JSON.stringify(testList)) <= this.#maxBytes) {
        picked.push(baseEntry);
        continue;
      }
      // If nothing picked yet (or room remains), clip tip to fit within remaining byte budget
      const emptyEntry = cand.source === 'lesson'
        ? { id: cand.id, tip: '', src: 'lesson' }
        : { id: cand.id, tip: '' };
      const overhead = utf8Bytes(JSON.stringify([...picked, emptyEntry]));
      const budget = this.#maxBytes - overhead;
      if (budget >= 24) {
        const clipped = clipToUtf8Bytes(cand.tip, budget);
        if (clipped) {
          const entry = cand.source === 'lesson'
            ? { id: cand.id, tip: clipped, src: 'lesson' }
            : { id: cand.id, tip: clipped };
          if (utf8Bytes(JSON.stringify([...picked, entry])) <= this.#maxBytes) {
            picked.push(entry);
          }
        }
      }
    }
    return picked;
  }

  advise({
    eventType,
    snapshot = null,
    tactical = null,
    result = null,
    stall = null,
    failureReason = null,
    playbook = null,
    params = null,
    hazard = null,
    mob = null,
    characterMemory = null,
    epoch = 0,
    now = this.#clock(),
    onHit = null,
  }: {
    eventType?: string;
    snapshot?: any;
    tactical?: any;
    result?: any;
    stall?: any;
    failureReason?: any;
    playbook?: any;
    params?: any;
    hazard?: any;
    mob?: any;
    characterMemory?: any;
    epoch?: number;
    now?: number;
    onHit?: ((ids: string[], meta: { eventType: string; dimension: string; isFailure: boolean; now: number }) => void) | null;
  } = {}): Array<{ id: string; tip: string; src?: string }> | undefined {
    if (!eventType || typeof eventType !== 'string') return undefined;
    if (typeof epoch === 'number' && Number.isFinite(epoch)) {
      this._pruneStaleEpochs(epoch);
    }

    const dimension = String(
      snapshot?.dimension ?? tactical?.dimension ?? 'overworld'
    ).replace(/^minecraft:/, '').toLowerCase();
    const pos = snapshot?.pos ?? tactical?.pose ?? null;
    const y = Number.isFinite(pos?.y) ? Math.floor(pos.y) : null;
    const hp = Number.isFinite(snapshot?.health) ? snapshot.health : null;
    const food = Number.isFinite(snapshot?.food) ? snapshot.food : null;
    const effFailure =
      failureReason ??
      stall?.reason ??
      result?.returned?.reason ??
      result?.error?.code ??
      null;
    const effPlaybook = playbook ?? result?.returned?.playbook ?? null;
    const items = collectItems(params, result, stall);
    const hazards = collectHazards({ eventType, tactical, result, failureReason: effFailure, hazard });
    const mobs = collectMobs({ snapshot, tactical, result, mob });
    const armorNames = extractArmorNames(snapshot);
    const hasGoldArmor = typeof tactical?.hasGoldArmor === 'boolean'
      ? tactical.hasGoldArmor
      : armorNames.some((n) => n.replace(/^minecraft:/, '').startsWith('golden_'));
    const { noTorchesWithLogs } = extractInventoryStats(snapshot);

    const forgotten = new Set<string>(Array.isArray(characterMemory?.forgottenIds) ? characterMemory.forgottenIds : []);
    const habits = characterMemory?.habits && typeof characterMemory.habits === 'object' ? characterMemory.habits : {};

    const candidates: Array<{ id: string; tip: string; source: 'lesson' | 'card'; score: number }> = [];

    // 1. Dynamic character.lessons (ranked strictly above generic static cards)
    const lessons = Array.isArray(characterMemory?.lessons) ? characterMemory.lessons : [];
    if (lessons.length > 0) {
      const ctxTokens = new Set([
        ...items.map((s) => s.toLowerCase()),
        ...hazards.map((s) => s.toLowerCase()),
        ...mobs.map((s) => s.toLowerCase()),
        ...(effPlaybook ? [String(effPlaybook).toLowerCase()] : []),
      ]);
      for (const lesson of lessons) {
        if (!lesson?.id || forgotten.has(lesson.id)) continue;
        const score = scoreLessonMatch(lesson, ctxTokens, {
          dimension,
          eventType,
          failureReason: effFailure ? String(effFailure).toLowerCase() : null,
        });
        if (score <= 0) continue;
        const habit = habits[lesson.id];
        if (!this._isAllowedByHistory(lesson.id, dimension, epoch, DEFAULT_LESSON_COOLDOWN_MS, now, habit)) continue;
        const failBoost = (habit?.failures ?? 0) >= 2 ? 10 : 0;
        candidates.push({
          id: lesson.id,
          tip: lesson.text.trim(),
          source: 'lesson',
          score: 1000 + score + failBoost,
        });
      }
    }

    // 2. Static 20 MC 1.20.1 survival knowledge cards
    const staticMatches = matchKnowledgeTriggers(
      {
        eventType,
        dimension,
        y,
        hp,
        food,
        playbook: effPlaybook,
        failureReason: effFailure,
        hazards,
        mobs,
        items,
        armorNames,
        hasGoldArmor,
        noTorchesWithLogs,
      },
      { forgottenIds: forgotten }
    );
    for (const m of staticMatches) {
      const habit = habits[m.id];
      if (!this._isAllowedByHistory(m.id, dimension, epoch, m.cooldownMs, now, habit)) continue;
      const failBoost = (habit?.failures ?? 0) >= 2 ? 15 : 0;
      candidates.push({
        id: m.id,
        tip: m.tip,
        source: 'card',
        score: m.score + failBoost,
      });
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

    const packed = this._packBounded(candidates);
    if (packed.length === 0) return undefined;

    const isFailure = Boolean(
      eventType === 'death' ||
      eventType === 'vital_emergency' ||
      eventType === 'queue_paused' ||
      stall ||
      effFailure
    );
    const ids = packed.map((p) => p.id);
    for (const id of ids) {
      this._markShown(id, dimension, epoch, now);
    }
    onHit?.(ids, { eventType, dimension, isFailure, now });
    return packed;
  }
}
