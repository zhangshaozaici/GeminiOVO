import { safeBodyDimension } from './body-accessors.js';
import type { SharedMemoryStore } from './shared-memory-store.js';
import {
  resolveWorldIdentity,
  type KnownWorldSignature,
  type ResolvedWorldIdentity,
} from './world-identity.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type OwnerRegistryLike,
  type Point3,
  type ProfileMetaLike,
  type UnknownRecord,
} from './types.js';

export interface SharedMemoryToolContext {
  getBody?: () => DaemonBodyPortLike | null | undefined;
  getOwners?: () => OwnerRegistryLike | null | undefined;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  sharedMemoryStore?: SharedMemoryStore;
}

export interface ResolvedScopedOwner {
  ownerKey: string;
  name: string | null;
  uuid: string | null;
  trustedIdentity: boolean;
}

export type ScopedOwnerResult =
  | { ok: true; owner: ResolvedScopedOwner }
  | { ok: false; reason: string; message: string };

function normalizeOwnerEntry(raw: unknown): ResolvedScopedOwner | null {
  if (typeof raw === 'string' && raw.trim()) {
    const clean = raw.trim();
    return { ownerKey: `name:${clean.toLowerCase()}`, name: clean, uuid: null, trustedIdentity: false };
  }
  const rec = asRecord(raw);
  if (!rec) return null;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null;
  const rawUuid = typeof rec.uuid === 'string' ? rec.uuid.trim().replace(/-/g, '').toLowerCase() : '';
  const uuid = rawUuid || null;
  if (!name && !uuid) return null;
  const ownerKey =
    typeof rec.ownerKey === 'string' && rec.ownerKey.trim()
      ? rec.ownerKey.trim()
      : uuid
        ? `uuid:${uuid}`
        : `name:${name!.toLowerCase()}`;
  return { ownerKey, name, uuid, trustedIdentity: rec.trustedIdentity === true };
}

function listBoundOwners(owners: OwnerRegistryLike | null | undefined): ResolvedScopedOwner[] {
  if (!owners) return [];
  const rawList =
    typeof owners.listOwners === 'function'
      ? owners.listOwners()
      : owners.owners && typeof owners.owners[Symbol.iterator] === 'function'
        ? [...owners.owners]
        : [];
  const out: ResolvedScopedOwner[] = [];
  for (const item of rawList) {
    const parsed = normalizeOwnerEntry(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function resolveScopedOwner(
  owners: OwnerRegistryLike | null | undefined,
  { player = null, uuid = null }: { player?: string | null; uuid?: string | null } = {},
): ScopedOwnerResult {
  const bound = listBoundOwners(owners);
  if (bound.length === 0) {
    return {
      ok: false,
      reason: 'no_bound_owner',
      message: '尚未在本机绑定主人身份，无法归属或读取共同记忆。',
    };
  }
  const cleanPlayer = typeof player === 'string' && player.trim() ? player.trim() : null;
  const cleanUuid = typeof uuid === 'string' && uuid.trim() ? uuid.trim() : null;
  if (!cleanPlayer && !cleanUuid) {
    if (bound.length === 1) return { ok: true, owner: bound[0] };
    return {
      ok: false,
      reason: 'ambiguous_owner',
      message: '当前绑定了多位主人且未指定具体主人，为避免串人请明确提供 player。',
    };
  }
  if (typeof owners?.resolveOwnerIdentity === 'function') {
    const res = owners.resolveOwnerIdentity({ name: cleanPlayer, uuid: cleanUuid });
    if (res.status === 'resolved' && res.owner) {
      return { ok: true, owner: res.owner };
    }
    if (res.status === 'ambiguous') {
      return {
        ok: false,
        reason: 'ambiguous_owner',
        message: '匹配到多位同名主人且缺少 UUID 区分，为避免串人已拒绝操作。',
      };
    }
    return {
      ok: false,
      reason: 'untrusted_owner',
      message: '指定的玩家不是本机已绑定的主人，无法读写共同记忆。',
    };
  }
  if (typeof owners?.isOwner === 'function' && owners.isOwner({ name: cleanPlayer, uuid: cleanUuid })) {
    const normUuid = cleanUuid ? cleanUuid.replace(/-/g, '').toLowerCase() : null;
    const normName = cleanPlayer ? cleanPlayer.toLowerCase() : null;
    const matched = bound.filter(
      (b) => (normUuid && b.uuid === normUuid) || (normName && b.name?.toLowerCase() === normName),
    );
    if (matched.length === 1) return { ok: true, owner: matched[0] };
    if (matched.length > 1) {
      return {
        ok: false,
        reason: 'ambiguous_owner',
        message: '匹配到多位主人且无法唯一确认身份，为避免串人已拒绝操作。',
      };
    }
    return {
      ok: true,
      owner: {
        ownerKey: normUuid ? `uuid:${normUuid}` : `name:${normName!}`,
        name: cleanPlayer,
        uuid: normUuid,
        trustedIdentity: false,
      },
    };
  }
  return {
    ok: false,
    reason: 'untrusted_owner',
    message: '指定的玩家不是本机已绑定的主人，无法读写共同记忆。',
  };
}

function asPoint3(raw: unknown): Point3 | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const x = asNumber(rec.x);
  const y = asNumber(rec.y);
  const z = asNumber(rec.z);
  if (x === undefined || y === undefined || z === undefined) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

export function resolveScopedWorld(
  ctx: SharedMemoryToolContext,
  {
    profile = null,
    explicitWorldKey = null,
    meta = null,
    knownWorlds = [],
  }: {
    profile?: string | null;
    explicitWorldKey?: string | null;
    meta?: UnknownRecord | null;
    knownWorlds?: ReadonlyArray<KnownWorldSignature>;
  } = {},
): ResolvedWorldIdentity {
  const currentProfile = ctx.getProfile();
  const prof = typeof profile === 'string' && profile.trim() ? profile.trim() : (currentProfile ?? 'local');
  const profileMeta = ctx.getProfileMeta(prof);
  const useLiveBody = !profile || prof === (currentProfile ?? 'local');
  const body = useLiveBody ? ctx.getBody?.() : null;
  const liveIdentity = body?.getWorldIdentity?.() ?? null;
  const worldSeedHex = liveIdentity?.hashedSeed ?? body?.getWorldFingerprint?.() ?? null;
  const lanMotd = liveIdentity?.lanMotd ?? asString(meta?.lan_motd) ?? null;
  const spawnPos = asPoint3(liveIdentity?.spawnPos ?? meta?.spawn_pos);
  const levelId = liveIdentity?.levelId ?? null;
  const ambiguous = liveIdentity?.ambiguous === true || meta?.ambiguous_world === true;

  return resolveWorldIdentity({
    profile: prof,
    host: profileMeta?.host ?? '127.0.0.1',
    port: profileMeta?.port ?? 'auto-lan',
    explicitWorldKey: explicitWorldKey ?? profileMeta?.worldKey ?? null,
    worldSeedHex,
    lanMotd,
    spawnPos,
    levelId,
    ambiguous,
    knownWorlds,
  });
}

export function worldSignatureFromIdentity(world: ResolvedWorldIdentity): KnownWorldSignature | null {
  if (!world.scopeKey) return null;
  return {
    scopeKey: world.scopeKey,
    seedHex: world.signals.worldSeedHex,
    host: world.signals.host,
    port: world.signals.port,
    lanMotd: world.signals.lanMotd,
    spawnPos: world.signals.spawnPos ? { ...world.signals.spawnPos } : null,
    explicitWorldKey: world.signals.explicitWorldKey,
  };
}

function refusedPayload(
  reason: string,
  message: string,
  world: ResolvedWorldIdentity,
  extra: UnknownRecord = {},
): UnknownRecord {
  return {
    ok: false,
    status: 'refused',
    reason,
    message,
    world_identity: {
      confidence: world.confidence,
      scope_key: world.scopeKey,
      reason: world.reason,
    },
    ...extra,
  };
}

export async function handleSharedMemoryCall(
  ctx: SharedMemoryToolContext,
  action: 'remember' | 'recall' | 'forget',
  args: UnknownRecord,
  profile: string,
): Promise<UnknownRecord> {
  const store = ctx.sharedMemoryStore;
  if (!store) {
    return {
      ok: false,
      status: 'refused',
      reason: 'shared_memory_unavailable',
      message: '当前实例未启用共同记忆存储。',
      ...(action === 'recall' ? { results: [] } : {}),
    };
  }
  const knownWorlds = await store.loadIndex();
  const meta = asRecord(args.meta);
  const world = resolveScopedWorld(ctx, {
    profile,
    explicitWorldKey: asString(args.world_key) ?? null,
    meta,
    knownWorlds,
  });
  if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || !world.scopeKey) {
    return refusedPayload(
      world.reason ?? 'unknown_world_identity',
      world.message ?? '无法确认当前存档归属，已暂停共同记忆读写。',
      world,
      action === 'recall' ? { results: [] } : {},
    );
  }
  const ownerRes = resolveScopedOwner(ctx.getOwners?.(), {
    player: asString(args.player) ?? null,
    uuid: asString(meta?.owner_uuid) ?? asString(meta?.uuid) ?? null,
  });
  if (!ownerRes.ok) {
    return refusedPayload(
      ownerRes.reason,
      ownerRes.message,
      world,
      action === 'recall' ? { results: [] } : {},
    );
  }

  const liveDim = safeBodyDimension(ctx.getBody?.());
  if (action === 'remember') {
    const rawText = asString(args.text) ?? '';
    const rawTags = Array.isArray(args.tags) ? args.tags.map(String) : [];
    const saved = await store.saveManual({
      worldScopeKey: world.scopeKey,
      ownerKey: ownerRes.owner.ownerKey,
      ownerName: ownerRes.owner.name,
      id: asString(args.id) ?? asString(args.key) ?? null,
      kind: asString(args.kind) ?? 'manual_note',
      text: rawText,
      tags: rawTags,
      dimension: asString(args.dimension) ?? liveDim,
      pos: args.pos ?? null,
      evidence: args.evidence ?? null,
      verifyExternalEvidence: args.evidence != null,
      meta,
    });
    if (!saved.ok) {
      return {
        ok: false,
        status: 'skipped',
        skipped: true,
        reason: saved.reason,
        scope: 'shared',
        world_scope_key: world.scopeKey,
        world_confidence: world.confidence,
        owner_key: ownerRes.owner.ownerKey,
        id: saved.id,
        message: '该记录已被遗忘并写入墓碑，不会自动补回。',
      };
    }
    const sig = worldSignatureFromIdentity(world);
    if (sig) store.recordWorldSignatureSync(sig);
    return {
      ok: true,
      scope: 'shared',
      world_scope_key: world.scopeKey,
      world_confidence: world.confidence,
      owner_key: ownerRes.owner.ownerKey,
      provenance_reason: saved.provenanceReason,
      entry: saved.entry,
      snippet: saved.snippet,
    };
  }

  if (action === 'forget') {
    const forgot = await store.forgetScoped({
      worldScopeKey: world.scopeKey,
      ownerKey: ownerRes.owner.ownerKey,
      id: asString(args.id) ?? asString(args.key) ?? null,
      query: asString(args.query) ?? asString(args.text) ?? null,
      tags: Array.isArray(args.tags) ? args.tags.map(String) : null,
      lane: meta?.lane === 'manual' || meta?.lane === 'curated' ? meta.lane : 'all',
    });
    return {
      ...forgot,
      scope: 'shared',
      world_scope_key: world.scopeKey,
      world_confidence: world.confidence,
      owner_key: ownerRes.owner.ownerKey,
    };
  }

  const recalled = await store.recallScoped({
    worldScopeKey: world.scopeKey,
    ownerKey: ownerRes.owner.ownerKey,
    query: asString(args.query) ?? '',
    tags: Array.isArray(args.tags) ? args.tags.map(String) : null,
    pos: args.pos ?? null,
    dimension: asString(args.dimension) ?? (args.pos ? liveDim : null),
    radius: asNumber(meta?.radius) ?? null,
    limit: asNumber(args.limit) ?? 5,
    lane: meta?.lane === 'manual' || meta?.lane === 'curated' ? meta.lane : 'all',
  });
  return {
    ok: true,
    scope: 'shared',
    world_scope_key: world.scopeKey,
    world_confidence: world.confidence,
    owner_key: ownerRes.owner.ownerKey,
    matched: recalled.matched,
    manual_count: recalled.manualCount,
    curated_count: recalled.curatedCount,
    results: recalled.results,
  };
}
