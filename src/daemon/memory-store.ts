import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, isValidPoint } from '../contracts/index.js';

export const MEMORY_SCHEMA_VERSION = 1;
export const ENDER_CHEST_GLOBAL_KEY = 'global:ender_chest';
export type SchemaMigrator = (doc: Record<string, unknown>) => Record<string, unknown>;

function isEnderChestContainerType(t: any): boolean {
  return typeof t === 'string' && t.replace(/^minecraft:/, '').toLowerCase() === 'ender_chest';
}

function compareContainerPos(a: any, b: any): number {
  if (a.y !== b.y) return a.y - b.y;
  if (a.x !== b.x) return a.x - b.x;
  return a.z - b.z;
}

/**
 * Idempotent consolidation: merges duplicate ender_chest entries into a single
 * global singleton (preventing item double-counting) and removes ghost single-half
 * entries shadowed by merged double chests.
 */
export function consolidateWorldContainers(containers: Record<string, any>): Record<string, any> {
  if (!isPlainObject(containers)) return {};
  const out: Record<string, any> = {};
  let bestEnder: any = null;
  const enderPositions = new Map<string, { dimension: string; pos: { x: number; y: number; z: number } }>();
  const partnerKeysToDrop = new Set<string>();

  for (const [k, raw] of Object.entries(containers)) {
    if (!isPlainObject(raw) || !isValidPoint(raw.pos)) continue;
    if (k === ENDER_CHEST_GLOBAL_KEY || isEnderChestContainerType(raw.containerType)) {
      const dim = typeof raw.dimension === 'string' && raw.dimension.trim() ? raw.dimension.trim() : 'overworld';
      const p = normalizePos(raw.pos)!;
      enderPositions.set(`${dim}|${p.x},${p.y},${p.z}`, { dimension: dim, pos: p });
      if (Array.isArray(raw.positions)) {
        for (const ep of raw.positions) {
          if (isPlainObject(ep) && isValidPoint(ep.pos)) {
            const ed = typeof ep.dimension === 'string' && ep.dimension.trim() ? ep.dimension.trim() : dim;
            const np = normalizePos(ep.pos)!;
            enderPositions.set(`${ed}|${np.x},${np.y},${np.z}`, { dimension: ed, pos: np });
          }
        }
      }
      if (!bestEnder || (Number(raw.last_seen ?? 0) >= Number(bestEnder.last_seen ?? 0))) {
        bestEnder = raw;
      }
      continue;
    }
    out[k] = raw;
    if (isValidPoint(raw.partnerPos)) {
      const dim = typeof raw.dimension === 'string' && raw.dimension.trim() ? raw.dimension.trim() : 'overworld';
      const partnerK = containerKey(dim, normalizePos(raw.partnerPos)!);
      if (partnerK !== k) partnerKeysToDrop.add(partnerK);
    }
  }
  for (const ghostK of partnerKeysToDrop) {
    delete out[ghostK];
  }
  if (bestEnder) {
    const sortedPositions = [...enderPositions.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => v);
    out[ENDER_CHEST_GLOBAL_KEY] = {
      ...bestEnder,
      key: ENDER_CHEST_GLOBAL_KEY,
      containerType: 'ender_chest',
      partnerPos: null,
      positions: sortedPositions,
    };
  }
  return out;
}

export const WORLD_SCHEMA_MIGRATIONS: Record<number, SchemaMigrator> = {
  1: (doc) => ({
    ...doc,
    ...(isPlainObject(doc.containers) ? { containers: consolidateWorldContainers(doc.containers as Record<string, any>) } : {}),
    schemaVersion: 2,
  }),
};
export const CHARACTER_SCHEMA_MIGRATIONS: Record<number, SchemaMigrator> = {};
const MAX_NOTES = 200;
const MAX_LESSONS = 200;
const MAX_CONTAINERS = 128;
const MAX_STALLS = 128;
const MAX_COMMITMENTS = 100;
const MAX_FORGOTTEN = 512;
export const MAX_HABITS = 64;
const HABIT_FLUSH_INTERVAL_MS = 10_000;
const DEFAULT_WRITE_DEBOUNCE_MS = 500;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeFileSlug(raw: any): string {
  const str = String(raw ?? 'default').trim() || 'default';
  const safe = str.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  if (safe === str && safe !== '.' && safe !== '..') return safe;
  const hash = createHash('sha256').update(str).digest('hex').slice(0, 8);
  return `${safe.replace(/^\.+/, '_') || 'item'}_${hash}`;
}

export function resolveWorldKey({ profile = 'local', host = '127.0.0.1', port = 'auto-lan', worldKey = null }: { profile?: string | null; host?: string | null; port?: string | number | null; worldKey?: string | null } = {}): string {
  if (typeof worldKey === 'string' && worldKey.trim()) return worldKey.trim();
  const cleanProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : 'local';
  const cleanHost = typeof host === 'string' && host.trim() ? host.trim().toLowerCase() : '127.0.0.1';
  if (LOOPBACK_HOSTS.has(cleanHost)) return cleanProfile;
  const portPart = port !== undefined && port !== null && String(port).trim() ? String(port).trim() : '25565';
  return `${cleanProfile}@${cleanHost}:${portPart}`;
}

function emptyWorldState(worldKey: string, schemaVersion = MEMORY_SCHEMA_VERSION): Record<string, any> {
  return {
    schemaVersion,
    worldKey,
    updatedAt: 0,
    home: null,
    landmarks: {} as Record<string, any>,
    containers: {} as Record<string, any>,
    notes: [] as any[],
    project: null,
    stalls: {} as Record<string, any>,
    commitments: [] as any[],
    forgottenIds: [] as string[],
  };
}

function emptyCharacterState(profile: string, schemaVersion = MEMORY_SCHEMA_VERSION): Record<string, any> {
  return {
    schemaVersion,
    profile,
    updatedAt: 0,
    lessons: [] as any[],
    habits: {} as Record<string, any>,
    forgottenIds: [] as string[],
  };
}

function normalizePos(pos: any): { x: number; y: number; z: number } | null {
  if (!isValidPoint(pos)) return null;
  return { x: Math.floor(Number(pos.x)), y: Math.floor(Number(pos.y)), z: Math.floor(Number(pos.z)) };
}

function summarizeSlots(slots: any): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const s of Array.isArray(slots) ? slots : []) {
    if (!s || typeof s !== 'object') continue;
    const name = typeof s.name === 'string' ? s.name.trim() : (typeof s.item === 'string' ? s.item.trim() : '');
    const count = Number.isFinite(s.count) && s.count > 0 ? Math.floor(s.count) : 0;
    if (!name || count <= 0) continue;
    counts.set(name, (counts.get(name) ?? 0) + count);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
}

function containerKey(dimension: string | null | undefined, pos: { x: number; y: number; z: number }): string {
  return `${dimension ?? 'overworld'}|${pos.x},${pos.y},${pos.z}`;
}

function stallKey(targetKey: any, inventorySig: any, worldRevBucket: any): string {
  return createHash('sha256')
    .update(JSON.stringify([String(targetKey ?? ''), String(inventorySig ?? ''), Number(worldRevBucket ?? 0)]))
    .digest('hex')
    .slice(0, 20);
}

export function migrateSchemaDocument(
  parsed: unknown,
  { targetVersion = MEMORY_SCHEMA_VERSION, migrations = {} }: { targetVersion?: number; migrations?: Record<number, SchemaMigrator> } = {},
): { doc: Record<string, unknown>; migrated: boolean } | null {
  if (!isPlainObject(parsed)) return null;
  const originalVersion = parsed.schemaVersion;
  if (!Number.isSafeInteger(originalVersion) || originalVersion < 1 || originalVersion > targetVersion) {
    return null;
  }
  let doc = structuredClone(parsed) as Record<string, unknown>;
  let v = originalVersion as number;
  while (v < targetVersion) {
    const migrator = migrations[v];
    if (typeof migrator !== 'function') return null;
    try {
      const next = migrator(doc);
      if (!isPlainObject(next)) return null;
      doc = next;
      v += 1;
      doc.schemaVersion = v;
    } catch {
      return null;
    }
  }
  return { doc, migrated: v !== originalVersion };
}

function validateLoadedWorld(parsed: unknown, worldKey: string, expectedVersion = MEMORY_SCHEMA_VERSION): Record<string, any> | null {
  if (!isPlainObject(parsed) || parsed.schemaVersion !== expectedVersion) return null;
  const base = emptyWorldState(worldKey, expectedVersion);
  base.updatedAt = Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
  if (parsed.home && isPlainObject(parsed.home) && isValidPoint(parsed.home)) {
    base.home = {
      x: Math.floor(parsed.home.x),
      y: Math.floor(parsed.home.y),
      z: Math.floor(parsed.home.z),
      dimension: typeof parsed.home.dimension === 'string' && parsed.home.dimension.trim() ? parsed.home.dimension.trim() : 'overworld',
      updatedAt: Number.isFinite(parsed.home.updatedAt) ? parsed.home.updatedAt : 0,
      source: typeof parsed.home.source === 'string' ? parsed.home.source : 'memory',
    };
  }
  if (isPlainObject(parsed.landmarks)) {
    for (const [k, v] of Object.entries(parsed.landmarks)) {
      if (isPlainObject(v) && isValidPoint(v.pos)) {
        base.landmarks[k] = {
          id: typeof v.id === 'string' && v.id.trim() ? v.id.trim() : k,
          label: typeof v.label === 'string' ? v.label : k,
          kind: typeof v.kind === 'string' ? v.kind : 'landmark',
          pos: normalizePos(v.pos),
          dimension: typeof v.dimension === 'string' && v.dimension.trim() ? v.dimension.trim() : 'overworld',
          ...(isPlainObject(v.meta) ? { meta: structuredClone(v.meta) } : {}),
          updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
        };
      }
    }
  }
  if (isPlainObject(parsed.containers)) {
    for (const [k, v] of Object.entries(parsed.containers)) {
      if (isPlainObject(v) && isValidPoint(v.pos)) {
        base.containers[k] = {
          key: k,
          dimension: typeof v.dimension === 'string' && v.dimension.trim() ? v.dimension.trim() : 'overworld',
          pos: normalizePos(v.pos),
          partnerPos: isValidPoint(v.partnerPos) ? normalizePos(v.partnerPos) : null,
          title: typeof v.title === 'string' ? v.title : null,
          containerType: typeof v.containerType === 'string' ? v.containerType : null,
          items: Array.isArray(v.items) ? v.items.filter((it) => isPlainObject(it) && typeof it.name === 'string' && Number.isFinite(it.count)).map((it) => ({ name: it.name, count: it.count })) : [],
          last_seen: Number.isFinite(v.last_seen) ? v.last_seen : 0,
          // Persisted container memory is always marked stale until re-verified by opening the window.
          stale: true,
          ...(Array.isArray(v.positions) ? { positions: v.positions.filter((ep: any) => isPlainObject(ep) && isValidPoint(ep.pos)).map((ep: any) => ({ dimension: typeof ep.dimension === 'string' ? ep.dimension : 'overworld', pos: normalizePos(ep.pos) })) } : {}),
        };
      }
    }
    base.containers = consolidateWorldContainers(base.containers);
  }
  if (Array.isArray(parsed.notes)) {
    base.notes = parsed.notes.filter((n) => isPlainObject(n) && typeof n.id === 'string' && typeof n.text === 'string').slice(-MAX_NOTES);
  }
  if (isPlainObject(parsed.project)) {
    base.project = structuredClone(parsed.project);
  }
  if (isPlainObject(parsed.stalls)) {
    base.stalls = structuredClone(parsed.stalls);
  }
  if (Array.isArray(parsed.commitments)) {
    base.commitments = parsed.commitments.filter((c) => isPlainObject(c) && typeof c.id === 'string').slice(-MAX_COMMITMENTS);
  }
  if (Array.isArray(parsed.forgottenIds)) {
    base.forgottenIds = [...new Set(parsed.forgottenIds.filter((id) => typeof id === 'string' && id.trim()))].slice(-MAX_FORGOTTEN);
  }
  return base;
}

function validateLoadedCharacter(parsed: unknown, profile: string, expectedVersion = MEMORY_SCHEMA_VERSION): Record<string, any> | null {
  if (!isPlainObject(parsed) || parsed.schemaVersion !== expectedVersion) return null;
  const base = emptyCharacterState(profile, expectedVersion);
  base.updatedAt = Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
  if (Array.isArray(parsed.lessons)) {
    base.lessons = parsed.lessons.filter((l) => isPlainObject(l) && typeof l.id === 'string' && typeof l.text === 'string').slice(-MAX_LESSONS);
  }
  if (isPlainObject(parsed.habits)) {
    base.habits = structuredClone(parsed.habits);
  }
  if (Array.isArray(parsed.forgottenIds)) {
    base.forgottenIds = [...new Set(parsed.forgottenIds.filter((id) => typeof id === 'string' && id.trim()))].slice(-MAX_FORGOTTEN);
  }
  return base;
}

function addForgotten(state: any, id: string): void {
  if (!state.forgottenIds.includes(id)) {
    state.forgottenIds.push(id);
    if (state.forgottenIds.length > MAX_FORGOTTEN) {
      state.forgottenIds = state.forgottenIds.slice(-MAX_FORGOTTEN);
    }
  }
}

const DEFAULT_STALL_THRESHOLD = 3;
const DEFAULT_STALL_DEFER_MS = 5 * 60_000;

function mergeWorldStates(
  diskState: Record<string, any>,
  memState: Record<string, any>,
  { projectCleared = false }: { projectCleared?: boolean } = {},
): Record<string, any> {
  const merged = structuredClone(diskState);
  const diskForgotten = Array.isArray(diskState.forgottenIds) ? diskState.forgottenIds : [];
  const memForgotten = Array.isArray(memState.forgottenIds) ? memState.forgottenIds : [];
  const allForgottenSet = new Set<string>([...diskForgotten, ...memForgotten]);
  merged.forgottenIds = [...allForgottenSet].slice(-MAX_FORGOTTEN);
  merged.updatedAt = Math.max(Number(diskState.updatedAt ?? 0), Number(memState.updatedAt ?? 0));

  if (allForgottenSet.has('home')) {
    merged.home = null;
  } else if (memState.home) {
    merged.home = structuredClone(memState.home);
  }

  merged.landmarks = { ...(diskState.landmarks ?? {}), ...(memState.landmarks ?? {}) };
  for (const id of allForgottenSet) delete merged.landmarks[id];

  merged.containers = { ...(diskState.containers ?? {}), ...(memState.containers ?? {}) };
  for (const k of Object.keys(merged.containers)) {
    if (allForgottenSet.has(k) || allForgottenSet.has(`container:${k}`)) delete merged.containers[k];
  }
  const cKeys = Object.keys(merged.containers);
  if (cKeys.length > MAX_CONTAINERS) {
    cKeys.sort((a, b) => (merged.containers[a]?.last_seen ?? 0) - (merged.containers[b]?.last_seen ?? 0));
    while (cKeys.length > MAX_CONTAINERS) delete merged.containers[cKeys.shift()!];
  }

  const notesById = new Map<string, any>();
  for (const n of Array.isArray(diskState.notes) ? diskState.notes : []) {
    if (n?.id && !allForgottenSet.has(n.id)) notesById.set(n.id, structuredClone(n));
  }
  for (const n of Array.isArray(memState.notes) ? memState.notes : []) {
    if (n?.id && !allForgottenSet.has(n.id)) notesById.set(n.id, structuredClone(n));
  }
  merged.notes = [...notesById.values()].slice(-MAX_NOTES);

  if (projectCleared) {
    merged.project = null;
  } else if (memState.project !== null && memState.project !== undefined) {
    merged.project = structuredClone(memState.project);
  }

  const mergedStalls: Record<string, any> = {};
  for (const [k, v] of Object.entries(diskState.stalls ?? {})) {
    mergedStalls[k] = structuredClone(v);
  }
  for (const [k, v] of Object.entries(memState.stalls ?? {}) as Array<[string, any]>) {
    const prev = mergedStalls[k];
    if (prev && v && typeof v === 'object') {
      const mergedCount = (Number(prev.count) || 0) + (Number(v.count) || 0);
      const mergedUpdatedAt = Math.max(Number(prev.updatedAt) || 0, Number(v.updatedAt) || 0);
      const mergedStalled = Boolean(prev.stalled || v.stalled || mergedCount >= DEFAULT_STALL_THRESHOLD);
      let mergedDeferredUntil = Math.max(Number(prev.deferredUntil) || 0, Number(v.deferredUntil) || 0);
      const memUpdatedAt = Number(v.updatedAt) || 0;
      if (mergedStalled && (Number(v.count) || 0) > 0 && memUpdatedAt > 0 && mergedDeferredUntil <= memUpdatedAt) {
        mergedDeferredUntil = memUpdatedAt + DEFAULT_STALL_DEFER_MS;
      } else if (mergedStalled && mergedDeferredUntil <= 0 && mergedUpdatedAt > 0) {
        mergedDeferredUntil = mergedUpdatedAt + DEFAULT_STALL_DEFER_MS;
      }
      mergedStalls[k] = {
        ...prev,
        ...structuredClone(v),
        count: mergedCount,
        stalled: mergedStalled,
        deferredUntil: mergedDeferredUntil,
        updatedAt: mergedUpdatedAt,
      };
    } else {
      mergedStalls[k] = structuredClone(v);
    }
  }
  merged.stalls = mergedStalls;
  const sKeys = Object.keys(merged.stalls);
  if (sKeys.length > MAX_STALLS) {
    sKeys.sort((a, b) => (merged.stalls[a]?.updatedAt ?? 0) - (merged.stalls[b]?.updatedAt ?? 0));
    while (sKeys.length > MAX_STALLS) delete merged.stalls[sKeys.shift()!];
  }

  const commitsById = new Map<string, any>();
  for (const cm of Array.isArray(diskState.commitments) ? diskState.commitments : []) {
    if (cm?.id && !allForgottenSet.has(cm.id)) commitsById.set(cm.id, structuredClone(cm));
  }
  for (const cm of Array.isArray(memState.commitments) ? memState.commitments : []) {
    if (cm?.id && !allForgottenSet.has(cm.id)) commitsById.set(cm.id, structuredClone(cm));
  }
  merged.commitments = [...commitsById.values()].slice(-MAX_COMMITMENTS);

  return merged;
}

function mergeCharacterStates(diskState: Record<string, any>, memState: Record<string, any>): Record<string, any> {
  const merged = structuredClone(diskState);
  const diskForgotten = Array.isArray(diskState.forgottenIds) ? diskState.forgottenIds : [];
  const memForgotten = Array.isArray(memState.forgottenIds) ? memState.forgottenIds : [];
  const allForgottenSet = new Set<string>([...diskForgotten, ...memForgotten]);
  merged.forgottenIds = [...allForgottenSet].slice(-MAX_FORGOTTEN);
  merged.updatedAt = Math.max(Number(diskState.updatedAt ?? 0), Number(memState.updatedAt ?? 0));

  const lessonsById = new Map<string, any>();
  for (const l of Array.isArray(diskState.lessons) ? diskState.lessons : []) {
    if (l?.id && !allForgottenSet.has(l.id)) lessonsById.set(l.id, structuredClone(l));
  }
  for (const l of Array.isArray(memState.lessons) ? memState.lessons : []) {
    if (l?.id && !allForgottenSet.has(l.id)) lessonsById.set(l.id, structuredClone(l));
  }
  merged.lessons = [...lessonsById.values()].slice(-MAX_LESSONS);

  const habits: Record<string, any> = isPlainObject(diskState.habits) ? structuredClone(diskState.habits) : {};
  for (const [k, v] of Object.entries(isPlainObject(memState.habits) ? memState.habits : {})) {
    if (allForgottenSet.has(k) || !isPlainObject(v)) continue;
    const prev = isPlainObject(habits[k]) ? habits[k] : null;
    habits[k] = prev
      ? {
          shown: (Number.isFinite(prev.shown) ? prev.shown : 0) + (Number.isFinite(v.shown) ? v.shown : 0),
          failures: (Number.isFinite(prev.failures) ? prev.failures : 0) + (Number.isFinite(v.failures) ? v.failures : 0),
          lastAt: Math.max(Number(prev.lastAt ?? 0), Number(v.lastAt ?? 0)),
          lastDim: v.lastDim ?? prev.lastDim ?? null,
        }
      : structuredClone(v);
  }
  for (const id of allForgottenSet) delete habits[id];
  const hKeys = Object.keys(habits);
  if (hKeys.length > MAX_HABITS) {
    hKeys.sort((a, b) => (habits[a]?.lastAt ?? 0) - (habits[b]?.lastAt ?? 0));
    while (hKeys.length > MAX_HABITS) delete habits[hKeys.shift()!];
  }
  merged.habits = habits;

  return merged;
}

export class MemoryStore {
  #dir: string | null;
  #clock: () => number;
  #onWarning: ((entry: any) => void) | null;
  #schemaVersion: number;
  #worldMigrations: Record<number, SchemaMigrator>;
  #characterMigrations: Record<number, SchemaMigrator>;
  #worlds: Map<string, any> = new Map();
  #characters: Map<string, any> = new Map();
  #loadedWorlds: Set<string> = new Set();
  #loadingWorlds: Map<string, Promise<any>> = new Map();
  #dirtyWorlds: Set<string> = new Set();
  #clearedProjects: Set<string> = new Set();
  #loadedCharacters: Set<string> = new Set();
  #loadingCharacters: Map<string, Promise<any>> = new Map();
  #dirtyCharacters: Set<string> = new Set();
  #writeQueues: Map<string, Promise<any>> = new Map();
  #corruptFiles: Set<string> = new Set();
  #transientReadFailures: Set<string> = new Set();
  #lastHabitFlushAt: Map<string, number> = new Map();
  #dirtyHabitProfiles: Set<string> = new Set();
  #habitFlushTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  #writeDebounceMs: number;
  #dirtyWriteWorlds: Set<string> = new Set();
  #worldFlushTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  #dirtyWriteCharacters: Set<string> = new Set();
  #characterFlushTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  #seq = 0;
  warnings: any[];

  constructor({
    dir = null,
    clock = Date.now,
    onWarning = null,
    schemaVersion = MEMORY_SCHEMA_VERSION,
    worldMigrations = WORLD_SCHEMA_MIGRATIONS,
    characterMigrations = CHARACTER_SCHEMA_MIGRATIONS,
    writeDebounceMs = DEFAULT_WRITE_DEBOUNCE_MS,
  }: {
    dir?: string | null;
    clock?: () => number;
    onWarning?: ((entry: any) => void) | null;
    schemaVersion?: number;
    worldMigrations?: Record<number, SchemaMigrator>;
    characterMigrations?: Record<number, SchemaMigrator>;
    writeDebounceMs?: number;
  } = {}) {
    this.#dir = typeof dir === 'string' && dir.trim() ? dir.trim() : null;
    this.#clock = clock;
    this.#onWarning = typeof onWarning === 'function' ? onWarning : null;
    this.#schemaVersion = Number.isSafeInteger(schemaVersion) && schemaVersion >= 1 ? schemaVersion : MEMORY_SCHEMA_VERSION;
    this.#worldMigrations = worldMigrations ?? WORLD_SCHEMA_MIGRATIONS;
    this.#characterMigrations = characterMigrations ?? CHARACTER_SCHEMA_MIGRATIONS;
    this.#writeDebounceMs = Number.isFinite(writeDebounceMs) && writeDebounceMs >= 0 ? writeDebounceMs : DEFAULT_WRITE_DEBOUNCE_MS;
    this.warnings = [];
  }

  get dir() {
    return this.#dir;
  }

  get writeQueueSize(): number {
    return this.#writeQueues.size;
  }

  _worldFilePath(worldKey: string): string | null {
    if (!this.#dir) return null;
    return join(this.#dir, 'worlds', `${sanitizeFileSlug(worldKey)}.json`);
  }

  _characterFilePath(profile: string): string | null {
    if (!this.#dir) return null;
    return join(this.#dir, 'character', `${sanitizeFileSlug(profile)}.json`);
  }

  _warn(code: string, message: string, meta: Record<string, any> = {}): Record<string, any> {
    const entry = { code, message, at: this.#clock(), ...meta };
    this.warnings.push(entry);
    if (this.warnings.length > 64) this.warnings.shift();
    this.#onWarning?.(entry);
    return entry;
  }

  async _readJsonFile<T = any>(filePath: string | null, validator: (parsed: unknown) => T | null, label: string): Promise<T | null> {
    if (!filePath) return null;
    this.#transientReadFailures.delete(filePath);
    let raw: string | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        raw = await readFile(filePath, 'utf8');
        break;
      } catch (err: any) {
        if (err?.code === 'ENOENT') return null;
        if (['EBUSY', 'EPERM', 'EACCES', 'EAGAIN'].includes(err?.code) && attempt < 3) {
          await delay(15 * (attempt + 1));
          continue;
        }
        this._warn('memory_read_error', `Failed to read ${label}: ${err.message}`, { filePath, errorCode: err?.code });
        this.#transientReadFailures.add(filePath);
        return null;
      }
    }
    if (raw === undefined) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err: any) {
      this._warn('memory_corrupt_json', `Corrupt JSON in ${label}; degrading to empty memory without overwriting file.`, { filePath, error: err.message });
      this.#corruptFiles.add(filePath);
      return null;
    }
    const valid = validator(parsed);
    if (!valid) {
      this._warn('memory_invalid_schema', `Invalid schema in ${label}; degrading to empty memory without overwriting file.`, { filePath });
      this.#corruptFiles.add(filePath);
      return null;
    }
    return valid;
  }

  _enqueueWrite(filePath: string | null, payloadObj: any): Promise<any> {
    if (!filePath) return Promise.resolve({ persisted: false, reason: 'in_memory' });
    if (this.#corruptFiles.has(filePath)) {
      return Promise.resolve({ persisted: false, reason: 'corrupt_file_preserved', filePath });
    }
    const serialized = JSON.stringify(payloadObj, null, 2) + '\n';
    const prev = this.#writeQueues.get(filePath) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        const tmpPath = `${filePath}.${process.pid}.${++this.#seq}.tmp`;
        try {
          await writeFile(tmpPath, serialized, { mode: 0o600, flag: 'wx' });
          let lastErr = null;
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              await rename(tmpPath, filePath);
              lastErr = null;
              break;
            } catch (err: any) {
              lastErr = err;
              if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || attempt === 3) throw err;
              await delay(15 * (attempt + 1));
            }
          }
          if (lastErr) throw lastErr;
          return { persisted: true, filePath };
        } catch (err: any) {
          await unlink(tmpPath).catch(() => {});
          this._warn('memory_write_error', `Failed to persist ${filePath}: ${err.message}`, { filePath });
          return { persisted: false, reason: 'write_error', error: err.message };
        }
      });
    const tracked = next.finally(() => {
      if (this.#writeQueues.get(filePath) === tracked) {
        this.#writeQueues.delete(filePath);
      }
    });
    this.#writeQueues.set(filePath, tracked);
    return tracked;
  }

  _scheduleWorldPersist(worldKey: string): void {
    const key = String(worldKey ?? 'local').trim() || 'local';
    if (!this.#dir || this.#writeDebounceMs <= 0) {
      void this._persistWorld(key);
      return;
    }
    this.#dirtyWriteWorlds.add(key);
    const existing = this.#worldFlushTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#worldFlushTimers.delete(key);
      if (this.#dirtyWriteWorlds.delete(key)) {
        void this._persistWorld(key);
      }
    }, this.#writeDebounceMs);
    timer.unref?.();
    this.#worldFlushTimers.set(key, timer);
  }

  _scheduleCharacterPersist(profile: string): void {
    const key = String(profile ?? 'local').trim() || 'local';
    if (!this.#dir || this.#writeDebounceMs <= 0) {
      void this._persistCharacter(key);
      return;
    }
    this.#dirtyWriteCharacters.add(key);
    const existing = this.#characterFlushTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#characterFlushTimers.delete(key);
      if (this.#dirtyWriteCharacters.delete(key)) {
        void this._persistCharacter(key);
      }
    }, this.#writeDebounceMs);
    timer.unref?.();
    this.#characterFlushTimers.set(key, timer);
  }

  async flush() {
    for (const [key, timer] of this.#worldFlushTimers) {
      clearTimeout(timer);
      this.#worldFlushTimers.delete(key);
    }
    for (const key of [...this.#dirtyWriteWorlds]) {
      this.#dirtyWriteWorlds.delete(key);
      void this._persistWorld(key);
    }
    for (const [prof, timer] of this.#characterFlushTimers) {
      clearTimeout(timer);
      this.#characterFlushTimers.delete(prof);
    }
    for (const prof of [...this.#dirtyWriteCharacters]) {
      this.#dirtyWriteCharacters.delete(prof);
      void this._persistCharacter(prof);
    }
    for (const [prof, timer] of this.#habitFlushTimers) {
      clearTimeout(timer);
      this.#habitFlushTimers.delete(prof);
    }
    for (const prof of [...this.#dirtyHabitProfiles]) {
      this.#dirtyHabitProfiles.delete(prof);
      this.#lastHabitFlushAt.set(prof, this.#clock());
      void this._persistCharacter(prof);
    }
    while (this.#loadingWorlds.size > 0 || this.#loadingCharacters.size > 0) {
      await Promise.allSettled([...this.#loadingWorlds.values(), ...this.#loadingCharacters.values()]);
    }
    while (this.#writeQueues.size > 0) {
      await Promise.allSettled([...this.#writeQueues.values()]);
    }
    if (this.#transientReadFailures.size > 0) {
      this._warn(
        'memory_flush_transient_read_failures',
        `Flush finished with ${this.#transientReadFailures.size} unresolved transient read failure(s).`,
        { files: [...this.#transientReadFailures] },
      );
    }
  }

  async loadWorld(worldKey: any): Promise<any> {
    const key = String(worldKey ?? 'local').trim() || 'local';
    if (this.#loadedWorlds.has(key)) return this.#worlds.get(key);
    const inflight = this.#loadingWorlds.get(key);
    if (inflight) return inflight;
    const promise = (async () => {
      const filePath = this._worldFilePath(key);
      let wasMigrated = false;
      const loaded = await this._readJsonFile(filePath, (p) => {
        const res = migrateSchemaDocument(p, { targetVersion: this.#schemaVersion, migrations: this.#worldMigrations });
        if (!res) return null;
        const valid = validateLoadedWorld(res.doc, key, this.#schemaVersion);
        if (valid && res.migrated) wasMigrated = true;
        return valid;
      }, `world:${key}`);
      if (filePath && this.#transientReadFailures.has(filePath)) {
        const pendingMem = this.#worlds.get(key);
        const existing = pendingMem ?? emptyWorldState(key, this.#schemaVersion);
        if (!pendingMem) this.#worlds.set(key, existing);
        return existing;
      }
      const diskState = loaded ?? emptyWorldState(key, this.#schemaVersion);
      const pendingMem = this.#worlds.get(key);
      const projectCleared = this.#clearedProjects.delete(key);
      const merged = pendingMem ? mergeWorldStates(diskState, pendingMem, { projectCleared }) : diskState;
      this.#worlds.set(key, merged);
      this.#loadedWorlds.add(key);
      if (wasMigrated) this.#dirtyWorlds.add(key);
      if (this.#dirtyWorlds.delete(key)) {
        await this._persistWorld(key);
      }
      return merged;
    })().finally(() => {
      this.#loadingWorlds.delete(key);
    });
    this.#loadingWorlds.set(key, promise);
    return promise;
  }

  async loadCharacter(profile: any): Promise<any> {
    const key = String(profile ?? 'local').trim() || 'local';
    if (this.#loadedCharacters.has(key)) return this.#characters.get(key);
    const inflight = this.#loadingCharacters.get(key);
    if (inflight) return inflight;
    const promise = (async () => {
      const filePath = this._characterFilePath(key);
      let wasMigrated = false;
      const loaded = await this._readJsonFile(filePath, (p) => {
        const res = migrateSchemaDocument(p, { targetVersion: this.#schemaVersion, migrations: this.#characterMigrations });
        if (!res) return null;
        const valid = validateLoadedCharacter(res.doc, key, this.#schemaVersion);
        if (valid && res.migrated) wasMigrated = true;
        return valid;
      }, `character:${key}`);
      if (filePath && this.#transientReadFailures.has(filePath)) {
        const pendingMem = this.#characters.get(key);
        const existing = pendingMem ?? emptyCharacterState(key, this.#schemaVersion);
        if (!pendingMem) this.#characters.set(key, existing);
        return existing;
      }
      const diskState = loaded ?? emptyCharacterState(key, this.#schemaVersion);
      const pendingMem = this.#characters.get(key);
      const merged = pendingMem ? mergeCharacterStates(diskState, pendingMem) : diskState;
      this.#characters.set(key, merged);
      this.#loadedCharacters.add(key);
      if (wasMigrated) this.#dirtyCharacters.add(key);
      if (this.#dirtyCharacters.delete(key)) {
        await this._persistCharacter(key);
      }
      return merged;
    })().finally(() => {
      this.#loadingCharacters.delete(key);
    });
    this.#loadingCharacters.set(key, promise);
    return promise;
  }

  async load({ worldKey = 'local', profile = 'local' }: { worldKey?: string; profile?: string } = {}): Promise<{ world: any; character: any }> {
    const [world, character] = await Promise.all([this.loadWorld(worldKey), this.loadCharacter(profile)]);
    return { world, character };
  }

  _ensureWorldForWrite(worldKey: any): any {
    const key = String(worldKey ?? 'local').trim() || 'local';
    let state = this.#worlds.get(key);
    if (!state) {
      state = emptyWorldState(key, this.#schemaVersion);
      this.#worlds.set(key, state);
    }
    return state;
  }

  _ensureCharacterForWrite(profile: any): any {
    const key = String(profile ?? 'local').trim() || 'local';
    let state = this.#characters.get(key);
    if (!state) {
      state = emptyCharacterState(key, this.#schemaVersion);
      this.#characters.set(key, state);
    }
    return state;
  }

  getWorldSync(worldKey: any): any {
    const key = String(worldKey ?? 'local').trim() || 'local';
    return this.#worlds.get(key) ?? emptyWorldState(key, this.#schemaVersion);
  }

  getCharacterSync(profile: any): any {
    const key = String(profile ?? 'local').trim() || 'local';
    return this.#characters.get(key) ?? emptyCharacterState(key, this.#schemaVersion);
  }

  _persistWorld(worldKey: string): Promise<any> {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const state = this._ensureWorldForWrite(key);
    state.updatedAt = this.#clock();
    if (this.#dir && !this.#loadedWorlds.has(key)) {
      this.#dirtyWorlds.add(key);
      return this.loadWorld(key).then(() => {
        const filePath = this._worldFilePath(key);
        if (filePath && this.#corruptFiles.has(filePath)) {
          return { persisted: false, reason: 'corrupt_file_preserved', filePath };
        }
        if (filePath && this.#transientReadFailures.has(filePath)) {
          return { persisted: false, reason: 'transient_read_error', filePath };
        }
        return this.#writeQueues.get(filePath!) ?? { persisted: true, deferredMerge: true };
      });
    }
    return this._enqueueWrite(this._worldFilePath(key), state);
  }

  _persistCharacter(profile: string): Promise<any> {
    const key = String(profile ?? 'local').trim() || 'local';
    const state = this._ensureCharacterForWrite(key);
    state.updatedAt = this.#clock();
    if (this.#dir && !this.#loadedCharacters.has(key)) {
      this.#dirtyCharacters.add(key);
      return this.loadCharacter(key).then(() => {
        const filePath = this._characterFilePath(key);
        if (filePath && this.#corruptFiles.has(filePath)) {
          return { persisted: false, reason: 'corrupt_file_preserved', filePath };
        }
        if (filePath && this.#transientReadFailures.has(filePath)) {
          return { persisted: false, reason: 'transient_read_error', filePath };
        }
        return this.#writeQueues.get(filePath!) ?? { persisted: true, deferredMerge: true };
      });
    }
    return this._enqueueWrite(this._characterFilePath(key), state);
  }

  isForgotten({ worldKey, profile, id }: { worldKey?: string | null; profile?: string | null; id?: string | null }): boolean {
    if (typeof id !== 'string' || !id.trim()) return false;
    const cleanId = id.trim();
    const wKey = worldKey ? (String(worldKey).trim() || 'local') : null;
    const pKey = profile ? (String(profile).trim() || 'local') : null;
    const w = wKey ? this.#worlds.get(wKey) : null;
    const c = pKey ? this.#characters.get(pKey) : null;
    return Boolean(w?.forgottenIds?.includes(cleanId) || c?.forgottenIds?.includes(cleanId));
  }

  getHome(worldKey: string, { dimension = null }: { dimension?: string | null } = {}): any {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const w = this.#worlds.get(key);
    if (!w?.home) return null;
    if (dimension && w.home.dimension && w.home.dimension !== dimension) return null;
    return { ...w.home };
  }

  worldGet({ worldKey = 'local', dimension = null }: { worldKey?: string; dimension?: string | null } = {}): Record<string, any> {
    const w = this.getWorldSync(worldKey);
    const dim = typeof dimension === 'string' && dimension.trim() ? dimension.trim() : null;
    const landmarks = Object.values(w.landmarks)
      .filter((lm: any) => !dim || lm.dimension === dim)
      .map((lm) => structuredClone(lm));
    const containers = Object.values(w.containers)
      .filter((c: any) => !dim || c.dimension === dim)
      .map((c) => structuredClone(c));
    const notes = w.notes
      .filter((n: any) => !dim || !n.dimension || n.dimension === dim)
      .map((n: any) => structuredClone(n));
    const home = w.home && (!dim || w.home.dimension === dim) ? { ...w.home } : null;
    return {
      worldKey: w.worldKey,
      dimension: dim,
      home,
      landmarks,
      containers,
      notes,
      project: w.project ? structuredClone(w.project) : null,
      stalls: structuredClone(w.stalls),
      commitments: w.commitments.map((c: any) => structuredClone(c)),
      updatedAt: w.updatedAt,
    };
  }

  markLandmark({ worldKey = 'local', id, label, kind = 'landmark', pos, dimension = 'overworld', meta = null, source = 'manual' }: { worldKey?: string; id?: string; label?: string; kind?: string; pos?: any; dimension?: string; meta?: any; source?: string } = {}): Record<string, any> {
    const cleanPos = normalizePos(pos);
    if (!cleanPos) throw new ContractError(E.BAD_ARGUMENT, 'mark_landmark requires valid pos { x, y, z }.');
    const cleanDim = typeof dimension === 'string' && dimension.trim() ? dimension.trim() : 'overworld';
    const cleanKind = typeof kind === 'string' && kind.trim() ? kind.trim() : 'landmark';
    const cleanLabel = typeof label === 'string' && label.trim() ? label.trim() : (typeof id === 'string' && id.trim() ? id.trim() : cleanKind);
    const cleanId = typeof id === 'string' && id.trim()
      ? id.trim()
      : `${cleanKind}:${cleanDim}:${cleanPos.x},${cleanPos.y},${cleanPos.z}`;
    const w = this._ensureWorldForWrite(worldKey);
    if (source === 'sync' && w.forgottenIds.includes(cleanId)) {
      return { skipped: true, reason: 'tombstoned', id: cleanId };
    }
    const now = this.#clock();
    const record = {
      id: cleanId,
      label: cleanLabel,
      kind: cleanKind,
      pos: cleanPos,
      dimension: cleanDim,
      ...(isPlainObject(meta) ? { meta: structuredClone(meta) } : {}),
      updatedAt: now,
    };
    w.landmarks[cleanId] = record;
    if (cleanKind === 'home' || cleanId === 'home') {
      w.home = { ...cleanPos, dimension: cleanDim, updatedAt: now, source };
    }
    this._scheduleWorldPersist(worldKey);
    return { saved: true, landmark: structuredClone(record), home: w.home ? { ...w.home } : null };
  }

  syncContainerSnapshot({ worldKey = 'local', dimension = 'overworld', pos, partnerPos = null, title = null, containerType = null, slots = [], updatedAt = this.#clock(), stale = false }: { worldKey?: string; dimension?: string; pos?: any; partnerPos?: any; title?: string | null; containerType?: string | null; slots?: any[]; updatedAt?: number; stale?: boolean } = {}): any {
    const cleanPos = normalizePos(pos);
    if (!cleanPos) return null;
    const cleanDim = typeof dimension === 'string' && dimension.trim() ? dimension.trim() : 'overworld';
    const isEnder = isEnderChestContainerType(containerType);
    const cleanPartner = !isEnder && isValidPoint(partnerPos) ? normalizePos(partnerPos) : null;
    const canonicalPos = cleanPartner && compareContainerPos(cleanPartner, cleanPos) < 0 ? cleanPartner : cleanPos;
    const otherPos = cleanPartner ? (canonicalPos === cleanPos ? cleanPartner : cleanPos) : null;
    const key = isEnder ? ENDER_CHEST_GLOBAL_KEY : containerKey(cleanDim, canonicalPos);
    const w = this._ensureWorldForWrite(worldKey);
    if (w.forgottenIds.includes(key) || w.forgottenIds.includes(`container:${key}`)) {
      return { skipped: true, reason: 'tombstoned', key };
    }
    if (isEnder) {
      // Consolidate all ender chests into a single shared entry; preserve physical coordinates list.
      const prev = w.containers[ENDER_CHEST_GLOBAL_KEY];
      const posMap = new Map<string, { dimension: string; pos: { x: number; y: number; z: number } }>();
      for (const existing of prev?.positions ?? []) {
        if (existing?.pos) posMap.set(`${existing.dimension ?? 'overworld'}|${existing.pos.x},${existing.pos.y},${existing.pos.z}`, existing);
      }
      posMap.set(`${cleanDim}|${cleanPos.x},${cleanPos.y},${cleanPos.z}`, { dimension: cleanDim, pos: cleanPos });
      for (const [ck, cv] of Object.entries(w.containers) as Array<[string, any]>) {
        if (ck !== ENDER_CHEST_GLOBAL_KEY && isEnderChestContainerType(cv?.containerType)) {
          if (cv?.pos) posMap.set(`${cv.dimension ?? 'overworld'}|${cv.pos.x},${cv.pos.y},${cv.pos.z}`, { dimension: cv.dimension ?? 'overworld', pos: cv.pos });
          delete w.containers[ck];
        }
      }
      const record = {
        key: ENDER_CHEST_GLOBAL_KEY,
        dimension: cleanDim,
        pos: cleanPos,
        partnerPos: null,
        positions: [...posMap.values()],
        title: typeof title === 'string' ? title : null,
        containerType: 'ender_chest',
        items: summarizeSlots(slots),
        last_seen: Number.isFinite(updatedAt) ? updatedAt : this.#clock(),
        stale: Boolean(stale),
      };
      w.containers[ENDER_CHEST_GLOBAL_KEY] = record;
      this._scheduleWorldPersist(worldKey);
      return structuredClone(record);
    }
    // Remove ghost single-half entries when two chests merge into a double chest.
    if (otherPos) {
      const otherKey = containerKey(cleanDim, otherPos);
      if (otherKey !== key) delete w.containers[otherKey];
    }
    const keys = Object.keys(w.containers);
    if (!Object.hasOwn(w.containers, key) && keys.length >= MAX_CONTAINERS) {
      keys.sort((a, b) => (w.containers[a]?.last_seen ?? 0) - (w.containers[b]?.last_seen ?? 0));
      delete w.containers[keys[0]];
    }
    const record = {
      key,
      dimension: cleanDim,
      pos: canonicalPos,
      partnerPos: otherPos,
      title: typeof title === 'string' ? title : null,
      containerType: typeof containerType === 'string' ? containerType : null,
      items: summarizeSlots(slots),
      last_seen: Number.isFinite(updatedAt) ? updatedAt : this.#clock(),
      stale: Boolean(stale),
    };
    w.containers[key] = record;
    this._scheduleWorldPersist(worldKey);
    return structuredClone(record);
  }

  remember({ worldKey = 'local', profile = 'local', scope = 'character', id = null, kind = 'note', text, tags = [], dimension = null, pos = null, meta = null, source = 'manual' }: { worldKey?: string; profile?: string; scope?: string; id?: string | null; kind?: string; text?: string; tags?: any[]; dimension?: string | null; pos?: any; meta?: any; source?: string } = {}): Record<string, any> {
    if (typeof text !== 'string' || !text.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'remember requires non-empty text.');
    }
    const cleanText = text.trim().slice(0, 600);
    const cleanKind = typeof kind === 'string' && kind.trim() ? kind.trim() : 'note';
    const cleanTags = Array.isArray(tags) ? [...new Set(tags.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 16) : [];
    const now = this.#clock();
    const cleanId = typeof id === 'string' && id.trim()
      ? id.trim()
      : `${scope === 'world' ? 'wn' : 'cl'}_${now.toString(36)}_${(++this.#seq).toString(36)}`;

    if (scope === 'world') {
      const w = this._ensureWorldForWrite(worldKey);
      if (w.forgottenIds.includes(cleanId)) {
        return { skipped: true, reason: 'tombstoned', id: cleanId, scope: 'world' };
      }
      const entry = {
        id: cleanId,
        kind: cleanKind,
        text: cleanText,
        tags: cleanTags,
        ...(typeof dimension === 'string' && dimension.trim() ? { dimension: dimension.trim() } : {}),
        ...(isValidPoint(pos) ? { pos: normalizePos(pos) } : {}),
        ...(isPlainObject(meta) ? { meta: structuredClone(meta) } : {}),
        updatedAt: now,
      };
      const idx = w.notes.findIndex((n: any) => n.id === cleanId);
      if (idx >= 0) w.notes[idx] = entry;
      else w.notes.push(entry);
      if (w.notes.length > MAX_NOTES) w.notes = w.notes.slice(-MAX_NOTES);
      this._scheduleWorldPersist(worldKey);
      return { saved: true, scope: 'world', entry: structuredClone(entry) };
    }

    const normWorldKey = String(worldKey ?? 'local').trim() || 'local';
    if (source === 'sync' && wHasForgotten(this.#worlds.get(normWorldKey), cleanId)) {
      return { skipped: true, reason: 'tombstoned', id: cleanId, scope: 'character' };
    }
    const c = this._ensureCharacterForWrite(profile);
    if (c.forgottenIds.includes(cleanId)) {
      return { skipped: true, reason: 'tombstoned', id: cleanId, scope: 'character' };
    }
    const entry = {
      id: cleanId,
      kind: cleanKind,
      text: cleanText,
      tags: cleanTags,
      ...(isPlainObject(meta) ? { meta: structuredClone(meta) } : {}),
      updatedAt: now,
    };
    const idx = c.lessons.findIndex((l: any) => l.id === cleanId);
    if (idx >= 0) c.lessons[idx] = entry;
    else c.lessons.push(entry);
    if (c.lessons.length > MAX_LESSONS) c.lessons = c.lessons.slice(-MAX_LESSONS);
    this._scheduleCharacterPersist(profile);
    return { saved: true, scope: 'character', entry: structuredClone(entry) };
  }

  forget({ worldKey = 'local', profile = 'local', id, scope = 'all' }: { worldKey?: string; profile?: string; id?: string; scope?: string } = {}): Record<string, any> {
    if (typeof id !== 'string' || !id.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'forget requires non-empty id.');
    }
    const cleanId = id.trim();
    let removedWorld = 0;
    let removedCharacter = 0;

    if (scope === 'world' || scope === 'all') {
      const w = this._ensureWorldForWrite(worldKey);
      addForgotten(w, cleanId);
      if (Object.hasOwn(w.landmarks, cleanId)) {
        delete w.landmarks[cleanId];
        removedWorld++;
      }
      if (cleanId === 'home' && w.home) {
        w.home = null;
        removedWorld++;
      }
      if (Object.hasOwn(w.containers, cleanId)) {
        delete w.containers[cleanId];
        removedWorld++;
      }
      const prevNotes = w.notes.length;
      w.notes = w.notes.filter((n: any) => n.id !== cleanId);
      removedWorld += prevNotes - w.notes.length;
      const prevCommits = w.commitments.length;
      w.commitments = w.commitments.filter((cm: any) => cm.id !== cleanId);
      removedWorld += prevCommits - w.commitments.length;
      this._scheduleWorldPersist(worldKey);
    }

    if (scope === 'character' || scope === 'all') {
      const c = this._ensureCharacterForWrite(profile);
      addForgotten(c, cleanId);
      const prevLessons = c.lessons.length;
      c.lessons = c.lessons.filter((l: any) => l.id !== cleanId);
      removedCharacter += prevLessons - c.lessons.length;
      if (Object.hasOwn(c.habits, cleanId)) {
        delete c.habits[cleanId];
        removedCharacter++;
      }
      this._scheduleCharacterPersist(profile);
    }

    return {
      forgotten: true,
      id: cleanId,
      tombstoned: true,
      removed: { world: removedWorld, character: removedCharacter },
    };
  }

  recall({ worldKey = 'local', profile = 'local', scope = 'all', query = '', kind = null, dimension = null, limit = 20 }: { worldKey?: string; profile?: string; scope?: string; query?: string; kind?: string | null; dimension?: string | null; limit?: number } = {}): Record<string, any> {
    const maxItems = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 20));
    const q = String(query ?? '').trim().toLowerCase();
    const k = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
    const dim = typeof dimension === 'string' && dimension.trim() ? dimension.trim() : null;

    const matchesQuery = (...fields: any[]): boolean => {
      if (!q) return true;
      return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(q));
    };

    const result: Record<string, any> = { worldKey, profile, scope };

    if (scope === 'world' || scope === 'all') {
      const w = this.getWorldSync(worldKey);
      const forgotten = new Set(w.forgottenIds);
      const landmarks = (Object.values(w.landmarks) as any[])
        .filter((lm) => !forgotten.has(lm.id))
        .filter((lm) => !dim || lm.dimension === dim)
        .filter((lm) => !k || lm.kind.toLowerCase() === k)
        .filter((lm) => matchesQuery(lm.id, lm.label, lm.kind))
        .slice(0, maxItems)
        .map((lm) => structuredClone(lm));
      const containers = (Object.values(w.containers) as any[])
        .filter((c) => !forgotten.has(c.key))
        .filter((c) => !dim || c.dimension === dim)
        .filter((c) => matchesQuery(c.title, c.containerType, ...c.items.map((it: any) => it.name)))
        .slice(0, maxItems)
        .map((c) => ({ ...structuredClone(c), evidence_note: 'last_seen' }));
      const notes = w.notes
        .filter((n: any) => !forgotten.has(n.id))
        .filter((n: any) => !dim || !n.dimension || n.dimension === dim)
        .filter((n: any) => !k || n.kind.toLowerCase() === k)
        .filter((n: any) => matchesQuery(n.id, n.kind, n.text, ...(n.tags ?? [])))
        .slice(-maxItems)
        .map((n: any) => structuredClone(n));
      const commitments = w.commitments
        .filter((cm: any) => !forgotten.has(cm.id))
        .filter((cm: any) => matchesQuery(cm.player, cm.item, cm.note, cm.status))
        .slice(-maxItems)
        .map((cm: any) => structuredClone(cm));
      result.world = {
        home: w.home && (!dim || w.home.dimension === dim) ? { ...w.home } : null,
        landmarks,
        containers,
        notes,
        project: w.project ? structuredClone(w.project) : null,
        commitments,
      };
    }

    if (scope === 'character' || scope === 'all') {
      const c = this.getCharacterSync(profile);
      const forgotten = new Set(c.forgottenIds);
      const lessons = c.lessons
        .filter((l: any) => !forgotten.has(l.id))
        .filter((l: any) => !k || l.kind.toLowerCase() === k)
        .filter((l: any) => matchesQuery(l.id, l.kind, l.text, ...(l.tags ?? [])))
        .slice(-maxItems)
        .map((l: any) => structuredClone(l));
      result.character = {
        lessons,
        habits: structuredClone(c.habits),
      };
    }

    return result;
  }

  getProject(worldKey = 'local'): any {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const w = this.#worlds.get(key);
    return w?.project ? structuredClone(w.project) : null;
  }

  setProject(worldKey = 'local', project?: any): any {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const w = this._ensureWorldForWrite(key);
    w.project = project ? structuredClone(project) : null;
    if (!this.#loadedWorlds.has(key)) {
      if (w.project === null) this.#clearedProjects.add(key);
      else this.#clearedProjects.delete(key);
    }
    this._scheduleWorldPersist(key);
    return w.project ? structuredClone(w.project) : null;
  }

  recordStall({ worldKey = 'local', targetKey, inventorySig = '', worldRevBucket = 0, reason = 'blocked', threshold = DEFAULT_STALL_THRESHOLD, deferMs = DEFAULT_STALL_DEFER_MS, now = this.#clock() }: { worldKey?: string; targetKey?: any; inventorySig?: string; worldRevBucket?: number; reason?: string; threshold?: number; deferMs?: number; now?: number } = {}): Record<string, any> {
    const w = this._ensureWorldForWrite(worldKey);
    const fp = stallKey(targetKey, inventorySig, worldRevBucket);
    const prev = w.stalls[fp];
    const count = (prev?.count ?? 0) + 1;
    const stalled = count >= threshold;
    const deferredUntil = stalled ? now + deferMs : (prev?.deferredUntil ?? 0);
    const entry = {
      fingerprint: fp,
      targetKey: String(targetKey ?? ''),
      inventorySig: String(inventorySig ?? ''),
      worldRevBucket: Number(worldRevBucket ?? 0),
      count,
      reason: String(reason ?? 'blocked'),
      stalled,
      deferredUntil,
      updatedAt: now,
    };
    const keys = Object.keys(w.stalls);
    if (!Object.hasOwn(w.stalls, fp) && keys.length >= MAX_STALLS) {
      keys.sort((a, b) => (w.stalls[a]?.updatedAt ?? 0) - (w.stalls[b]?.updatedAt ?? 0));
      delete w.stalls[keys[0]];
    }
    w.stalls[fp] = entry;
    this._scheduleWorldPersist(worldKey);
    return structuredClone(entry);
  }

  isStallDeferred({ worldKey = 'local', targetKey, inventorySig = '', worldRevBucket = 0, now = this.#clock() }: { worldKey?: string; targetKey?: any; inventorySig?: string; worldRevBucket?: number; now?: number } = {}): Record<string, any> | null {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const w = this.#worlds.get(key);
    if (!w) return null;
    const fp = stallKey(targetKey, inventorySig, worldRevBucket);
    const entry = w.stalls[fp];
    if (!entry || !entry.stalled) return null;
    if (entry.deferredUntil > now) return structuredClone(entry);
    return null;
  }

  clearStall({ worldKey = 'local', targetKey }: { worldKey?: string; targetKey?: any } = {}): number {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const w = this.#worlds.get(key);
    if (!w) return 0;
    let cleared = 0;
    for (const [fp, entry] of Object.entries(w.stalls) as [string, any][]) {
      if (!targetKey || entry.targetKey === String(targetKey)) {
        delete w.stalls[fp];
        cleared++;
      }
    }
    if (cleared > 0) this._scheduleWorldPersist(worldKey);
    return cleared;
  }

  listCommitments(worldKey = 'local', { player = null, status = null }: { player?: string | null; status?: string | null } = {}): any[] {
    const key = String(worldKey ?? 'local').trim() || 'local';
    const w = this.#worlds.get(key);
    if (!w) return [];
    const pLower = typeof player === 'string' && player.trim() ? player.trim().toLowerCase() : null;
    return w.commitments
      .filter((c: any) => !pLower || String(c.player ?? '').toLowerCase() === pLower)
      .filter((c: any) => !status || c.status === status)
      .map((c: any) => structuredClone(c));
  }

  addCommitment(worldKey = 'local', { id = null, player, role = 'owner', kind = 'deliver', item = null, count = 1, note = '', targetPos = null, dimension = null, containerKey = null }: { id?: string | null; player?: string; role?: string; kind?: string; item?: string | null; count?: number; note?: string; targetPos?: any; dimension?: string | null; containerKey?: string | null } = {}): Record<string, any> {
    if (typeof player !== 'string' || !player.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'Commitment requires non-empty player.');
    }
    if (role !== 'owner' && role !== 'friend') {
      throw new ContractError(E.POLICY_DENIED, 'Commitments are only allowed for owner or friend players.');
    }
    const w = this._ensureWorldForWrite(worldKey);
    const now = this.#clock();
    const cleanId = typeof id === 'string' && id.trim() ? id.trim() : `cm_${now.toString(36)}_${(++this.#seq).toString(36)}`;
    if (w.forgottenIds.includes(cleanId)) {
      return { skipped: true, reason: 'tombstoned', id: cleanId };
    }
    const cleanDim = typeof dimension === 'string' && dimension.trim() ? dimension.trim() : null;
    const cleanContainerKey = typeof containerKey === 'string' && containerKey.trim() ? containerKey.trim() : null;
    const entry = {
      id: cleanId,
      player: player.trim(),
      role,
      kind: typeof kind === 'string' && kind.trim() ? kind.trim() : 'deliver',
      ...(typeof item === 'string' && item.trim() ? { item: item.trim() } : {}),
      ...(Number.isSafeInteger(count) && count >= 1 ? { count } : {}),
      note: typeof note === 'string' ? note.trim().slice(0, 300) : '',
      ...(isValidPoint(targetPos) ? { targetPos: normalizePos(targetPos) } : {}),
      ...(cleanDim ? { dimension: cleanDim } : {}),
      ...(cleanContainerKey ? { containerKey: cleanContainerKey } : {}),
      status: 'open',
      evidence: null,
      createdAt: now,
      updatedAt: now,
    };
    w.commitments.push(entry);
    if (w.commitments.length > MAX_COMMITMENTS) w.commitments = w.commitments.slice(-MAX_COMMITMENTS);
    this._scheduleWorldPersist(worldKey);
    return structuredClone(entry);
  }

  fulfillCommitment(worldKey = 'local', id?: string, evidence: any = null): Record<string, any> {
    if (typeof id !== 'string' || !id.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'fulfillCommitment requires commitment id.');
    }
    if (!isPlainObject(evidence) || (!evidence.inventory_delta && !evidence.container_delta && !evidence.verified)) {
      throw new ContractError(E.BAD_ARGUMENT, 'Fulfilling a commitment requires verified inventory_delta or container_delta evidence.');
    }
    const w = this._ensureWorldForWrite(worldKey);
    const entry = w.commitments.find((c: any) => c.id === id.trim());
    if (!entry) throw new ContractError(E.BAD_ARGUMENT, `Unknown commitment id: ${id}`);
    entry.status = 'fulfilled';
    entry.evidence = structuredClone(evidence);
    entry.updatedAt = this.#clock();
    this._scheduleWorldPersist(worldKey);
    return structuredClone(entry);
  }

  cancelCommitment(worldKey = 'local', id?: string, reason = 'cancelled'): Record<string, any> {
    if (typeof id !== 'string' || !id.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'cancelCommitment requires commitment id.');
    }
    const w = this._ensureWorldForWrite(worldKey);
    const entry = w.commitments.find((c: any) => c.id === id.trim());
    if (!entry) throw new ContractError(E.BAD_ARGUMENT, `Unknown commitment id: ${id}`);
    entry.status = 'cancelled';
    entry.cancelReason = typeof reason === 'string' ? reason : 'cancelled';
    entry.updatedAt = this.#clock();
    this._scheduleWorldPersist(worldKey);
    return structuredClone(entry);
  }

  _flushDirtyHabit(prof: string): Promise<unknown> | void {
    const timer = this.#habitFlushTimers.get(prof);
    if (timer) {
      clearTimeout(timer);
      this.#habitFlushTimers.delete(prof);
    }
    if (!this.#dirtyHabitProfiles.delete(prof)) return;
    this.#lastHabitFlushAt.set(prof, this.#clock());
    return this._persistCharacter(prof);
  }

  recordHabitHit(profile = 'local', cardId?: string, { isFailure = false, dimension = null, now = this.#clock(), forceFlush = false }: { isFailure?: boolean; dimension?: string | null; now?: number; forceFlush?: boolean } = {}): Record<string, any> | null {
    if (typeof cardId !== 'string' || !cardId.trim()) return null;
    const cleanId = cardId.trim();
    const prof = String(profile ?? 'local').trim() || 'local';
    const c = this._ensureCharacterForWrite(prof);
    if (c.forgottenIds.includes(cleanId)) return null;
    if (!isPlainObject(c.habits)) c.habits = {};
    const prev = isPlainObject(c.habits[cleanId]) ? c.habits[cleanId] : null;
    const entry = {
      shown: (Number.isFinite(prev?.shown) ? prev!.shown : 0) + 1,
      failures: (Number.isFinite(prev?.failures) ? prev!.failures : 0) + (isFailure ? 1 : 0),
      lastAt: now,
      lastDim: typeof dimension === 'string' && dimension.trim() ? dimension.trim() : (prev?.lastDim ?? null),
    };
    c.habits[cleanId] = entry;
    const keys = Object.keys(c.habits);
    if (keys.length > MAX_HABITS) {
      keys.sort((a, b) => (c.habits[a]?.lastAt ?? 0) - (c.habits[b]?.lastAt ?? 0));
      while (keys.length > MAX_HABITS) {
        const dropKey = keys.shift();
        if (dropKey && dropKey !== cleanId) delete c.habits[dropKey];
      }
    }
    const lastFlush = this.#lastHabitFlushAt.get(prof) ?? 0;
    if (forceFlush || !lastFlush || now - lastFlush >= HABIT_FLUSH_INTERVAL_MS) {
      const pendingTimer = this.#habitFlushTimers.get(prof);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.#habitFlushTimers.delete(prof);
      }
      this.#dirtyHabitProfiles.delete(prof);
      this.#lastHabitFlushAt.set(prof, now);
      this._persistCharacter(prof);
    } else {
      this.#dirtyHabitProfiles.add(prof);
      if (!this.#habitFlushTimers.has(prof)) {
        const waitMs = Math.max(25, HABIT_FLUSH_INTERVAL_MS - (now - lastFlush));
        const timer = setTimeout(() => {
          this.#habitFlushTimers.delete(prof);
          void this._flushDirtyHabit(prof);
        }, waitMs);
        timer.unref?.();
        this.#habitFlushTimers.set(prof, timer);
      }
    }
    return structuredClone(entry);
  }
}

function wHasForgotten(worldState: any, id: string): boolean {
  return Boolean(worldState?.forgottenIds?.includes(id));
}
