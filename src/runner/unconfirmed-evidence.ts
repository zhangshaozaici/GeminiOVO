export const UNCONFIRMED_SAMPLE_LIMIT = 8;
export const UNCONFIRMED_INTERNAL_EXACT_LIMIT = 4096;

const INTERNAL_UNCONFIRMED_EVIDENCE = Symbol.for('gemini-ovo.unconfirmedEvidence');

export interface InternalUnconfirmedSnapshot {
  items: unknown[];
  count: number;
  exact: boolean;
}

export interface UnconfirmedProjection {
  unconfirmed?: unknown[];
  unconfirmed_count?: number;
  unconfirmed_min_count?: number;
  unconfirmed_count_exact?: boolean;
}

interface NormalizedUnconfirmedSource {
  items: unknown[];
  reportedCount: number;
  exact: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const asNonNegativeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const asPositiveInt = (value: unknown): number | undefined => {
  const n = asNonNegativeInt(value);
  return n !== undefined && n > 0 ? n : undefined;
};

function isBoundedUnconfirmedSummary(value: unknown): value is Record<string, unknown> {
  const rec = asRecord(value);
  if (!rec) return false;
  if (Array.isArray(rec.sample)) return true;
  const hasCoordKeys = Object.hasOwn(rec, 'x') || Object.hasOwn(rec, 'y') || Object.hasOwn(rec, 'z');
  return !hasCoordKeys && (asNonNegativeInt(rec.count) !== undefined || asNonNegativeInt(rec.min_count) !== undefined);
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeValue(item, seen));
    }
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeValue(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function canonicalUnconfirmedKey(item: unknown): string {
  try {
    const serialized = JSON.stringify(canonicalizeValue(item, new WeakSet()));
    return serialized ?? String(item);
  } catch {
    return String(item);
  }
}

export function attachInternalUnconfirmedEvidence(target: object, snapshot: InternalUnconfirmedSnapshot): void {
  Object.defineProperty(target, INTERNAL_UNCONFIRMED_EVIDENCE, {
    value: snapshot,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

export function readInternalUnconfirmedEvidence(source: unknown): InternalUnconfirmedSnapshot | null {
  if (!source || typeof source !== 'object') return null;
  const raw = (source as Record<PropertyKey, unknown>)[INTERNAL_UNCONFIRMED_EVIDENCE];
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.items)) return null;
  const count = asNonNegativeInt(rec.count);
  if (count === undefined || typeof rec.exact !== 'boolean') return null;
  return { items: rec.items, count, exact: rec.exact };
}

function normalizeSourceFromValue(
  rawUnconfirmed: unknown,
  siblingCount?: number,
  siblingMinCount?: number,
  siblingExact?: boolean,
): NormalizedUnconfirmedSource | null {
  const hasExplicitMin = siblingMinCount !== undefined || siblingExact === false;

  if (rawUnconfirmed === undefined || rawUnconfirmed === null) {
    const count = Math.max(siblingCount ?? 0, siblingMinCount ?? 0);
    if (count <= 0) return null;
    return { items: [], reportedCount: count, exact: !hasExplicitMin };
  }

  if (Array.isArray(rawUnconfirmed)) {
    const items = rawUnconfirmed.filter((entry) => entry !== undefined && entry !== null);
    const count = Math.max(items.length > 0 ? 1 : 0, siblingCount ?? 0, siblingMinCount ?? 0);
    if (items.length === 0 && count === 0) return null;
    return {
      items,
      reportedCount: Math.max(siblingCount ?? 0, siblingMinCount ?? 0),
      exact: !hasExplicitMin,
    };
  }

  if (isBoundedUnconfirmedSummary(rawUnconfirmed)) {
    const items = Array.isArray(rawUnconfirmed.sample)
      ? rawUnconfirmed.sample.filter((entry) => entry !== undefined && entry !== null)
      : [];
    const innerCount = asPositiveInt(rawUnconfirmed.count);
    const innerMin = asPositiveInt(rawUnconfirmed.min_count);
    const innerUncertain = rawUnconfirmed.exact === false || innerMin !== undefined;
    const reportedCount = Math.max(innerCount ?? 0, innerMin ?? 0, siblingCount ?? 0, siblingMinCount ?? 0);
    if (items.length === 0 && reportedCount === 0) return null;
    return {
      items,
      reportedCount,
      exact: !hasExplicitMin && !innerUncertain,
    };
  }

  return {
    items: [rawUnconfirmed],
    reportedCount: Math.max(1, siblingCount ?? 0, siblingMinCount ?? 0),
    exact: !hasExplicitMin,
  };
}

export class UnconfirmedEvidenceCollector {
  private readonly visibleByKey = new Map<string, unknown>();
  private readonly sample: unknown[] = [];
  private maxSourceCount = 0;
  private partialExactCount: number | null = null;
  private partialExactVisibleKeys: Set<string> | null = null;
  private uncertain = false;
  private overflowed = false;

  get isEmpty(): boolean {
    return this.count === 0;
  }

  get count(): number {
    return Math.max(this.visibleByKey.size, this.maxSourceCount);
  }

  get exact(): boolean {
    return !this.uncertain && !this.overflowed;
  }

  sampleItems(limit = UNCONFIRMED_SAMPLE_LIMIT): unknown[] {
    return this.sample.slice(0, limit);
  }

  add(rawUnconfirmed: unknown): void {
    const normalized = normalizeSourceFromValue(rawUnconfirmed);
    if (normalized) this.mergeNormalized(normalized);
  }

  addFromContainer(container: unknown): void {
    const rec = asRecord(container);
    if (!rec) return;
    const internal = readInternalUnconfirmedEvidence(rec);
    if (internal) {
      this.mergeNormalized({
        items: internal.items,
        reportedCount: internal.count,
        exact: internal.exact,
      });
      return;
    }
    const siblingCount = asPositiveInt(rec.unconfirmed_count);
    const siblingMin = asPositiveInt(rec.unconfirmed_min_count);
    const siblingExact = typeof rec.unconfirmed_count_exact === 'boolean' ? rec.unconfirmed_count_exact : undefined;
    const normalized = normalizeSourceFromValue(rec.unconfirmed, siblingCount, siblingMin, siblingExact);
    if (normalized) this.mergeNormalized(normalized);
  }

  private mergeNormalized(source: NormalizedUnconfirmedSource): void {
    const sourceByKey = new Map<string, unknown>();
    let sourceOverflow = false;
    for (const item of source.items) {
      if (item === undefined || item === null) continue;
      const key = canonicalUnconfirmedKey(item);
      if (!sourceByKey.has(key)) {
        if (sourceByKey.size < UNCONFIRMED_INTERNAL_EXACT_LIMIT) {
          sourceByKey.set(key, item);
        } else {
          sourceOverflow = true;
        }
      }
    }
    const uniqueCount = sourceByKey.size;
    const effectiveCount = Math.max(uniqueCount, source.reportedCount);
    if (uniqueCount === 0 && effectiveCount === 0) return;

    const sourceExact = source.exact && !sourceOverflow;
    const sourceIsPartial = effectiveCount > uniqueCount;
    this.maxSourceCount = Math.max(this.maxSourceCount, effectiveCount);

    if (!sourceExact) {
      this.uncertain = true;
    } else if (sourceIsPartial) {
      if (this.partialExactCount !== null) {
        this.uncertain = true;
      } else {
        for (const existingKey of this.visibleByKey.keys()) {
          if (!sourceByKey.has(existingKey)) {
            this.uncertain = true;
            break;
          }
        }
        if (!this.uncertain) {
          this.partialExactCount = effectiveCount;
          this.partialExactVisibleKeys = new Set(sourceByKey.keys());
        }
      }
    } else if (this.partialExactVisibleKeys !== null && !this.uncertain) {
      for (const key of sourceByKey.keys()) {
        if (!this.partialExactVisibleKeys.has(key)) {
          this.uncertain = true;
          break;
        }
      }
    }

    for (const [key, item] of sourceByKey) {
      if (this.visibleByKey.has(key)) continue;
      if (this.visibleByKey.size < UNCONFIRMED_INTERNAL_EXACT_LIMIT) {
        this.visibleByKey.set(key, item);
        if (this.sample.length < UNCONFIRMED_SAMPLE_LIMIT) {
          this.sample.push(item);
        }
      } else {
        this.overflowed = true;
        this.uncertain = true;
      }
    }
    if (sourceOverflow) {
      this.overflowed = true;
      this.uncertain = true;
    }
  }

  internalSnapshot(): InternalUnconfirmedSnapshot {
    return {
      items: [...this.visibleByKey.values()],
      count: this.count,
      exact: this.exact,
    };
  }

  project(sampleLimit = UNCONFIRMED_SAMPLE_LIMIT): UnconfirmedProjection {
    const total = this.count;
    if (total <= 0) return {};
    const sample = this.sampleItems(sampleLimit);
    if (this.exact) {
      return {
        unconfirmed: sample,
        unconfirmed_count: total,
        unconfirmed_count_exact: true,
      };
    }
    return {
      unconfirmed: sample,
      unconfirmed_min_count: total,
      unconfirmed_count_exact: false,
    };
  }
}

export function readUnconfirmedCount(container: unknown): number {
  const rec = asRecord(container);
  if (!rec) return 0;
  const exactCount = asPositiveInt(rec.unconfirmed_count);
  if (exactCount !== undefined) return exactCount;
  const minCount = asPositiveInt(rec.unconfirmed_min_count);
  if (minCount !== undefined) return minCount;
  const raw = rec.unconfirmed;
  if (raw === undefined || raw === null) return 0;
  if (Array.isArray(raw)) return raw.filter((entry) => entry !== undefined && entry !== null).length;
  if (isBoundedUnconfirmedSummary(raw)) {
    const c = asPositiveInt(raw.count) ?? asPositiveInt(raw.min_count);
    if (c !== undefined) return c;
    return Array.isArray(raw.sample) ? raw.sample.filter((entry) => entry !== undefined && entry !== null).length : 0;
  }
  return 1;
}

export function hasUnconfirmedEvidence(container: unknown): boolean {
  return readUnconfirmedCount(container) > 0;
}
