const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SEED_HEX_RE = /^[0-9a-f]{16}$/i;

export interface ResolveWorldKeyInput {
  profile?: string | null;
  host?: string | null;
  port?: string | number | null;
  worldKey?: string | null;
  worldSeedHex?: string | null;
}

export interface WorldScopeResolution {
  worldKey: string;
  verified: boolean;
  reason: 'explicit' | 'remote' | 'seed' | 'unverified_loopback';
  ambiguous?: boolean;
}

/**
 * Resolves both the persistence key and whether world attribution is verifiable.
 * Loopback sessions without an explicit worldKey or valid hashed world seed are unverified
 * and must not inherit world-scoped grants or protection permissions from another save.
 */
export function resolveWorldScope({
  profile = 'local',
  host = '127.0.0.1',
  port = 'auto-lan',
  worldKey = null,
  worldSeedHex = null,
}: ResolveWorldKeyInput = {}): WorldScopeResolution {
  if (typeof worldKey === 'string' && worldKey.trim()) {
    return { worldKey: worldKey.trim(), verified: true, reason: 'explicit' };
  }
  const cleanProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : 'local';
  const cleanHost = typeof host === 'string' && host.trim() ? host.trim().toLowerCase() : '127.0.0.1';
  if (LOOPBACK_HOSTS.has(cleanHost)) {
    const cleanSeed = typeof worldSeedHex === 'string' ? worldSeedHex.trim().toLowerCase() : '';
    if (SEED_HEX_RE.test(cleanSeed) && !/^0+$/.test(cleanSeed)) {
      return { worldKey: `${cleanProfile}.seed-${cleanSeed}`, verified: true, reason: 'seed' };
    }
    return { worldKey: cleanProfile, verified: false, reason: 'unverified_loopback' };
  }
  const portPart = port !== undefined && port !== null && String(port).trim() ? String(port).trim() : '25565';
  return { worldKey: `${cleanProfile}@${cleanHost}:${portPart}`, verified: true, reason: 'remote' };
}

/**
 * Resolves the persistence world key for memory and blueprint stores.
 * Explicit `worldKey` always wins; loopback profiles isolate worlds via `local.seed-<16hex>`.
 */
export function resolveWorldKey(input: ResolveWorldKeyInput = {}): string {
  return resolveWorldScope(input).worldKey;
}
