const SIGNED_DEC_RE = /^-?\d+$/;
const HEX_RE = /^0x[0-9a-f]+$/i;

function unwrapI64(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if ('value' in rec && rec.value !== undefined) return rec.value;
  return raw;
}

/**
 * Normalizes Minecraft 1.20.1 `login` / `respawn` `hashedSeed` (i64) into a 16-char
 * lowercase hex digest. Returns `null` for missing, unparseable, or all-zero seeds.
 */
export function extractHashedSeedHex(raw: unknown): string | null {
  const v = unwrapI64(raw);
  if (v == null) return null;

  let u64: bigint | null = null;
  if (typeof v === 'bigint') {
    u64 = BigInt.asUintN(64, v);
  } else if (typeof v === 'number') {
    if (!Number.isFinite(v) || v === 0) return null;
    u64 = BigInt.asUintN(64, BigInt(Math.trunc(v)));
  } else if (typeof v === 'string') {
    const s = v.trim();
    if (!SIGNED_DEC_RE.test(s) && !HEX_RE.test(s)) return null;
    u64 = BigInt.asUintN(64, BigInt(s));
  } else if (Array.isArray(v) && v.length === 2) {
    const hi = Number(v[0]), lo = Number(v[1]);
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
    u64 = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
  } else if (typeof v === 'object') {
    const rec = v as Record<string, unknown>;
    if (rec.high !== undefined && rec.low !== undefined) {
      const hi = Number(rec.high), lo = Number(rec.low);
      if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
      u64 = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
    }
  }

  if (u64 === null || u64 === 0n) return null;
  return u64.toString(16).padStart(16, '0');
}
