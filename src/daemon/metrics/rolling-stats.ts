const round2 = (n: number): number => Number(n.toFixed(2));

export interface RollingStatsSummary {
  calls: number;
  errors: number;
  avg_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

export function estimateTokens(text: unknown): number {
  const str = String(text ?? '');
  if (!str.length) return 0;
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) nonAscii++;
  }
  const ascii = str.length - nonAscii;
  return Math.ceil(nonAscii + ascii * 0.25);
}

/**
 * Estimates tokens in O(1) from UTF-16 char length and UTF-8 byte length without
 * re-stringifying or scanning payloads already serialized by the HTTP layer.
 */
export function estimateTokensFromSizes(charLen: number, byteLen: number = charLen): number {
  const safeChars = Number.isFinite(charLen) && charLen > 0 ? charLen : 0;
  if (safeChars === 0) return 0;
  const safeBytes = Number.isFinite(byteLen) && byteLen >= safeChars ? byteLen : safeChars;
  if (safeBytes === safeChars) return Math.ceil(safeChars * 0.25);
  const extraBytes = safeBytes - safeChars;
  const estNonAscii = Math.min(safeChars, Math.ceil(extraBytes / 2));
  const estAscii = safeChars - estNonAscii;
  return Math.ceil(estNonAscii + estAscii * 0.25);
}

export class RollingStats {
  capacity: number;
  samples: number[];
  calls: number;
  errors: number;

  constructor(capacity = 100) {
    this.capacity = capacity;
    this.samples = [];
    this.calls = 0;
    this.errors = 0;
  }

  record(ms: unknown, isError = false): void {
    this.calls++;
    if (isError) this.errors++;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
      this.samples.push(ms);
      if (this.samples.length > this.capacity) this.samples.shift();
    }
  }

  summary(): RollingStatsSummary {
    const n = this.samples.length;
    if (n === 0) {
      return { calls: this.calls, errors: this.errors, avg_ms: 0, p50_ms: 0, p95_ms: 0, max_ms: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    return {
      calls: this.calls,
      errors: this.errors,
      avg_ms: round2(sum / n),
      p50_ms: round2(sorted[Math.floor((n - 1) * 0.5)]),
      p95_ms: round2(sorted[Math.max(0, Math.ceil(n * 0.95) - 1)]),
      max_ms: round2(sorted[n - 1]),
    };
  }
}

export function incrementBoundedCounter(
  obj: Record<string, number>,
  key: string | null | undefined,
  cap: number,
  delta = 1,
): void {
  if (!key || !Number.isFinite(delta) || delta <= 0) return;
  if (Object.hasOwn(obj, key)) {
    obj[key] += delta;
  } else if (Object.keys(obj).length < cap - 1) {
    obj[key] = delta;
  } else {
    obj.__other__ = (obj.__other__ ?? 0) + delta;
  }
}
