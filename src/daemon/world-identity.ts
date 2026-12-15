import { createHash } from 'node:crypto';
import { resolveWorldKey } from './world-key.js';
import type { Point3 } from './types.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SEED_HEX_RE = /^[0-9a-f]{16}$/i;

export type WorldIdentityConfidence = 'explicit' | 'verified' | 'ambiguous' | 'unknown';

export interface WorldIdentitySignals {
  profile: string;
  host: string;
  port: string;
  explicitWorldKey: string | null;
  worldSeedHex: string | null;
  lanMotd: string | null;
  spawnPos: Point3 | null;
  levelId: string | null;
}

export interface KnownWorldSignature {
  scopeKey: string;
  seedHex: string | null;
  host: string;
  port: string;
  lanMotd: string | null;
  spawnPos: Point3 | null;
  explicitWorldKey: string | null;
}

export interface ResolveWorldIdentityInput {
  profile?: string | null;
  host?: string | null;
  port?: string | number | null;
  explicitWorldKey?: string | null;
  worldKey?: string | null;
  worldSeedHex?: string | null;
  lanMotd?: string | null;
  spawnPos?: Point3 | null;
  levelId?: string | null;
  ambiguous?: boolean;
  knownWorlds?: ReadonlyArray<KnownWorldSignature>;
}

export interface ResolvedWorldIdentity {
  confidence: WorldIdentityConfidence;
  scopeKey: string | null;
  legacyWorldKey: string;
  reason: string | null;
  message: string | null;
  signals: WorldIdentitySignals;
}

function normalizeMotd(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/\s+/g, ' ').toLowerCase();
  return clean || null;
}

function normalizeSpawnPos(raw: unknown): Point3 | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as { x?: unknown; y?: unknown; z?: unknown };
  if (typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return null;
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

function normalizeSeedHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!SEED_HEX_RE.test(clean) || /^0+$/.test(clean)) return null;
  return clean;
}

function sameSpawnPos(a: Point3 | null, b: Point3 | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function hashShort(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 10);
}

/**
 * Resolves a structured world identity suitable for strict owner+world shared memory partitioning.
 * Preserves `legacyWorldKey` via `resolveWorldKey()` for backward compatibility while refusing
 * unverified fallbacks (`unknown`) or colliding same-seed world copies (`ambiguous`).
 */
export function resolveWorldIdentity(input: ResolveWorldIdentityInput = {}): ResolvedWorldIdentity {
  const cleanProfile = typeof input.profile === 'string' && input.profile.trim() ? input.profile.trim() : 'local';
  const cleanHost = typeof input.host === 'string' && input.host.trim() ? input.host.trim().toLowerCase() : '127.0.0.1';
  const isLoopback = LOOPBACK_HOSTS.has(cleanHost);
  const cleanPort =
    input.port !== undefined && input.port !== null && String(input.port).trim()
      ? String(input.port).trim()
      : isLoopback
        ? 'auto-lan'
        : '25565';
  const explicitRaw = input.explicitWorldKey ?? input.worldKey ?? null;
  const cleanExplicit = typeof explicitRaw === 'string' && explicitRaw.trim() ? explicitRaw.trim() : null;
  const cleanSeed = normalizeSeedHex(input.worldSeedHex);
  const cleanMotd = normalizeMotd(input.lanMotd);
  const cleanSpawn = normalizeSpawnPos(input.spawnPos);
  const cleanLevelId = typeof input.levelId === 'string' && input.levelId.trim() ? input.levelId.trim() : null;

  const legacyWorldKey = resolveWorldKey({
    profile: cleanProfile,
    host: cleanHost,
    port: cleanPort,
    worldKey: cleanExplicit,
    worldSeedHex: cleanSeed,
  });

  const signals: WorldIdentitySignals = {
    profile: cleanProfile,
    host: cleanHost,
    port: cleanPort,
    explicitWorldKey: cleanExplicit,
    worldSeedHex: cleanSeed,
    lanMotd: cleanMotd,
    spawnPos: cleanSpawn,
    levelId: cleanLevelId,
  };

  if (cleanExplicit) {
    return {
      confidence: 'explicit',
      scopeKey: `explicit:${cleanExplicit}`,
      legacyWorldKey,
      reason: null,
      message: null,
      signals,
    };
  }

  if (input.ambiguous === true) {
    return {
      confidence: 'ambiguous',
      scopeKey: null,
      legacyWorldKey,
      reason: 'same_seed_copy_ambiguous',
      message: '当前存档存在相同种子副本且缺少明确 world_key，为避免串档已暂停读写共同记忆。',
      signals,
    };
  }

  if (!cleanSeed) {
    return {
      confidence: 'unknown',
      scopeKey: null,
      legacyWorldKey,
      reason: 'missing_world_seed',
      message: '当前尚未确认存档身份（缺少世界种子指纹或显式 world_key），无法安全归属共同记忆。',
      signals,
    };
  }

  const base = isLoopback
    ? `${cleanProfile}.seed-${cleanSeed}`
    : `${cleanProfile}@${cleanHost}:${cleanPort}.seed-${cleanSeed}`;
  const parts = [base];
  if (cleanMotd) parts.push(`m-${hashShort(cleanMotd)}`);
  if (cleanSpawn) parts.push(`sp-${cleanSpawn.x}_${cleanSpawn.y}_${cleanSpawn.z}`);
  const candidateScopeKey = parts.join('.');

  const knownSameSeed = Array.isArray(input.knownWorlds)
    ? input.knownWorlds.filter((w) => {
        if (!w || w.seedHex !== cleanSeed) return false;
        const wLoopback = LOOPBACK_HOSTS.has((w.host || '127.0.0.1').toLowerCase());
        if (isLoopback && wLoopback) return true;
        return (w.host || '').toLowerCase() === cleanHost && String(w.port || '') === cleanPort;
      })
    : [];

  if (knownSameSeed.length > 0) {
    const exactMatch = knownSameSeed.find(
      (w) =>
        w.scopeKey === candidateScopeKey &&
        normalizeMotd(w.lanMotd) === cleanMotd &&
        sameSpawnPos(normalizeSpawnPos(w.spawnPos), cleanSpawn),
    );
    if (!exactMatch) {
      const conflictWithOther = knownSameSeed.some((w) => {
        const wMotd = normalizeMotd(w.lanMotd);
        const wSpawn = normalizeSpawnPos(w.spawnPos);
        // Unkeyed connection cannot prove identity against an explicitly keyed same-seed world.
        if (w.explicitWorldKey) return true;
        // One side relied on MOTD while the other lacks it -> cannot prove same or different copy.
        if (Boolean(cleanMotd) !== Boolean(wMotd)) return true;
        // One side relied on spawnPos while the other lacks it -> cannot prove same or different copy.
        if (Boolean(cleanSpawn) !== Boolean(wSpawn)) return true;
        // Require a genuine differing secondary discriminator when both sides supply signals.
        const motdDiffers = Boolean(cleanMotd && wMotd && cleanMotd !== wMotd);
        const spawnDiffers = Boolean(cleanSpawn && wSpawn && !sameSpawnPos(wSpawn, cleanSpawn));
        return !motdDiffers && !spawnDiffers;
      });
      if (conflictWithOther) {
        return {
          confidence: 'ambiguous',
          scopeKey: null,
          legacyWorldKey,
          reason: 'same_seed_copy_ambiguous',
          message: '检测到相同种子的存档记录且缺少一致的区分信息，请提供显式 world_key 以避免不同副本串档。',
          signals,
        };
      }
    }
  }

  return {
    confidence: 'verified',
    scopeKey: candidateScopeKey,
    legacyWorldKey,
    reason: null,
    message: null,
    signals,
  };
}
