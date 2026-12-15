import { ERROR_CODES, ContractError } from '../contracts/index.js';

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/-/g, '').toLowerCase();
  return normalized || null;
}

function normalizeName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Explicit local owner binding.
 * Never auto-promotes the first seen player in-game (unlike legacy permissions.js).
 */
export interface OwnerEntry {
  name: string | null;
  uuid: string | null;
  trustedIdentity: boolean;
}

export class OwnerRegistry {
  authMode: 'microsoft' | 'offline';
  _owners: Map<string, OwnerEntry>;
  _friends: Map<string, OwnerEntry>;

  constructor({ owners = [], friends = [], authMode = 'offline' }: { owners?: Array<string | { name?: string | null; uuid?: string | null }>; friends?: Array<string | { name?: string | null; uuid?: string | null }>; authMode?: string } = {}) {
    this.authMode = authMode === 'microsoft' ? 'microsoft' : 'offline';
    this._owners = new Map();
    this._friends = new Map();
    for (const entry of owners) {
      this.bindOwner(entry);
    }
    for (const entry of friends) {
      this.bindFriend(entry);
    }
  }

  _bindInto(map: Map<string, OwnerEntry>, entry: unknown, label: string) {
    let name: string | null;
    let uuid: string | null;
    if (typeof entry === 'string') {
      name = normalizeName(entry);
      if (!name) throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `${label} name must be non-empty.`);
      uuid = null;
    } else if (entry && typeof entry === 'object') {
      const rec = entry as { name?: unknown; uuid?: unknown };
      name = normalizeName(rec.name);
      uuid = normalizeUuid(rec.uuid);
      if (!name && !uuid) {
        throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `${label} entry requires name or uuid.`);
      }
    } else {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `${label} entry must be a string or object.`);
    }
    const key = uuid ? `uuid:${uuid}` : `name:${name!.toLowerCase()}`;
    map.set(key, {
      name,
      uuid,
      trustedIdentity: Boolean(uuid && this.authMode === 'microsoft'),
    });
  }

  _resolveKey(map: Map<string, OwnerEntry>, { name = null, uuid = null }: { name?: string | null; uuid?: string | null } = {}): string | null {
    const normUuid = normalizeUuid(uuid);
    const normName = normalizeName(name)?.toLowerCase() ?? null;
    if (this.authMode === 'microsoft') {
      if (normUuid && map.has(`uuid:${normUuid}`)) return `uuid:${normUuid}`;
      if (normName) {
        const key = `name:${normName}`;
        const entry = map.get(key);
        if (entry && !entry.uuid) return key;
      }
      return null;
    }
    if (normUuid && map.has(`uuid:${normUuid}`)) return `uuid:${normUuid}`;
    if (normName) {
      const directKey = `name:${normName}`;
      if (map.has(directKey)) return directKey;
      for (const [key, entry] of map.entries()) {
        if (entry.name && entry.name.toLowerCase() === normName) return key;
      }
    }
    return null;
  }

  _matchesMap(map: Map<string, OwnerEntry>, actor: { name?: string | null; uuid?: string | null } = {}): boolean {
    return this._resolveKey(map, actor) !== null;
  }

  resolveOwnerKey({ name = null, uuid = null }: { name?: string | null; uuid?: string | null } = {}): string | null {
    return this._resolveKey(this._owners, { name, uuid });
  }

  bindOwner(entry: unknown): void {
    this._bindInto(this._owners, entry, 'Owner');
  }

  bindFriend(entry: unknown): void {
    this._bindInto(this._friends, entry, 'Friend');
  }

  isOwner({ name = null, uuid = null }: { name?: string | null; uuid?: string | null } = {}): boolean {
    return this._matchesMap(this._owners, { name, uuid });
  }

  isFriend({ name = null, uuid = null }: { name?: string | null; uuid?: string | null } = {}): boolean {
    return !this.isOwner({ name, uuid }) && this._matchesMap(this._friends, { name, uuid });
  }

  getRole({ name = null, uuid = null }: { name?: string | null; uuid?: string | null } = {}): 'owner' | 'friend' | 'stranger' {
    if (this.isOwner({ name, uuid })) return 'owner';
    if (this._matchesMap(this._friends, { name, uuid })) return 'friend';
    return 'stranger';
  }

  listOwners() {
    return Array.from(this._owners.values()).map((o) => ({ ...o }));
  }

  listFriends() {
    return Array.from(this._friends.values()).map((f) => ({ ...f }));
  }
}
