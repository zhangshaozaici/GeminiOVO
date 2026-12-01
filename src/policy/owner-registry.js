import { ERROR_CODES, ContractError } from '../contracts/index.js';

function normalizeUuid(raw) {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/-/g, '').toLowerCase();
  return normalized || null;
}

function normalizeName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Explicit local owner binding.
 * Never auto-promotes the first seen player in-game (unlike legacy permissions.js).
 */
export class OwnerRegistry {
  constructor({ owners = [], authMode = 'offline' } = {}) {
    this.authMode = authMode === 'microsoft' ? 'microsoft' : 'offline';
    this._owners = new Map();
    for (const entry of owners) {
      this.bindOwner(entry);
    }
  }

  bindOwner(entry) {
    if (typeof entry === 'string') {
      const name = normalizeName(entry);
      if (!name) throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Owner name must be non-empty.');
      this._owners.set(`name:${name.toLowerCase()}`, { name, uuid: null, trustedIdentity: this.authMode === 'microsoft' });
      return;
    }
    if (!entry || typeof entry !== 'object') {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Owner entry must be a string or object.');
    }
    const name = normalizeName(entry.name);
    const uuid = normalizeUuid(entry.uuid);
    if (!name && !uuid) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Owner entry requires name or uuid.');
    }
    const key = uuid ? `uuid:${uuid}` : `name:${name.toLowerCase()}`;
    this._owners.set(key, {
      name,
      uuid,
      trustedIdentity: Boolean(uuid && this.authMode === 'microsoft'),
    });
  }

  isOwner({ name = null, uuid = null } = {}) {
    const normUuid = normalizeUuid(uuid);
    const normName = normalizeName(name)?.toLowerCase() ?? null;
    if (this.authMode === 'microsoft') {
      if (normUuid && this._owners.has(`uuid:${normUuid}`)) {
        return true;
      }
      if (normName) {
        const entry = this._owners.get(`name:${normName}`);
        if (entry && !entry.uuid) return true;
      }
      return false;
    }
    // Offline servers cannot cryptographically verify player identity; match configured local owner
    // for chat routing only, while keeping host/config actions strictly forbidden from in-game chat.
    if (normUuid && this._owners.has(`uuid:${normUuid}`)) return true;
    if (normName) {
      if (this._owners.has(`name:${normName}`)) return true;
      for (const entry of this._owners.values()) {
        if (entry.name && entry.name.toLowerCase() === normName) return true;
      }
    }
    return false;
  }

  canMutateHostConfigFromChat() {
    return false;
  }

  listOwners() {
    return Array.from(this._owners.values()).map((o) => ({ ...o }));
  }
}
