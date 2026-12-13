import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BLUEPRINT_LIMITS,
  ContractError,
  ERROR_CODES as E,
  compileBlueprintSpec,
  isAirBlockName,
  isFluidBlockName,
  isReplaceableBlockName,
  isValidPoint,
  normalizeBlueprintId,
  normalizeRegistryName,
  type BlueprintCell,
  type BlueprintScaffoldStep,
  type CompiledBlueprint,
} from '../contracts/index.js';
import { asRecord, asString, isRecord, type DaemonBodyPortLike, type Point3, type SnapshotLike, type UnknownRecord } from './types.js';
import { selectNextBlueprintPhase, type BlueprintHardConflict, type BlueprintPhaseName } from './blueprint-phase-planner.js';

const BLUEPRINT_SCHEMA_VERSION = 1;
const OBSERVE_BATCH_SIZE = 128;
const OBSERVE_MAX_DISTANCE = 47;
const DEFAULT_SCAFFOLD_CANDIDATES = ['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'sand', 'stone'] as const;

export interface StoredBlueprintRecord {
  id: string;
  worldKey: string;
  createdAt: number;
  updatedAt: number;
  scaffoldBlock: string | null;
  activeScaffolds: Array<{ pos: Point3; block: string }>;
  spec: CompiledBlueprint;
}

interface BlueprintStoreFile {
  version: number;
  worldKey: string;
  blueprints: Record<string, StoredBlueprintRecord>;
}

export interface BlueprintProgressSummary {
  id: string;
  name: string;
  totalBlocks: number;
  doneBlocks: number;
  remainingBlocks: number;
  unloadedBlocks: number;
  outOfRangeBlocks: number;
  mismatchedBlocks: number;
  activeScaffoldsCount: number;
  materialsTotal: Record<string, number>;
  materialsRemaining: Record<string, number>;
  missingMaterials: Record<string, number>;
  siteCheck: {
    checked: boolean;
    needsLevel: boolean;
    obstructedCells: number;
    voidSupportCells: number;
    levelBox: { min: Point3; max: Point3 };
    targetY: number;
  };
  hardConflictCount?: number;
  hardConflicts?: BlueprintHardConflict[];
  nextPhase: BlueprintPhaseName;
}

export interface BlueprintSlicePlan {
  phase: BlueprintPhaseName;
  blueprintId: string;
  params?: Record<string, unknown>;
  sliceCells?: Array<{ pos: Point3; block?: string; item?: string; want?: Record<string, unknown> }>;
  scaffoldMaterial?: string;
  doneBlocks: number;
  totalBlocks: number;
  remainingBlocks: number;
  sliceRemaining?: number;
  blueprintRemaining?: number;
  hardConflictCount?: number;
  hardConflicts?: BlueprintHardConflict[];
  scaffoldsRemaining: number;
  missingMaterials: Record<string, number>;
  reason?: string;
}

export interface BlueprintManagerOptions {
  baseDir?: string | null;
  clock?: () => number;
}

function posKey(pos: Point3): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function dist3(a: Point3, b: Point3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function hashWorldKey(worldKey: string): string {
  return createHash('sha256').update(worldKey || 'local').digest('hex').slice(0, 16);
}

function matchesBlockName(wantBlock: string, actualBlock: string | null | undefined): boolean {
  if (!wantBlock || !actualBlock) return false;
  if (wantBlock === actualBlock) return true;
  if (actualBlock === `wall_${wantBlock}`) return true;
  const wm = actualBlock.match(/^(.+)_wall_(torch|sign|hanging_sign|banner|head|skull|fan)$/);
  return Boolean(wm && `${wm[1]}_${wm[2]}` === wantBlock);
}

function propsMatch(
  wantProps: Record<string, string | number | boolean> | undefined,
  liveProps: Record<string, unknown> | undefined
): boolean {
  if (!wantProps) return true;
  for (const [k, v] of Object.entries(wantProps)) {
    if (liveProps?.[k] !== v) return false;
  }
  return true;
}

function readInventoryCounts(body: DaemonBodyPortLike | null | undefined, snapshot: SnapshotLike | null | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (rawName: unknown, rawCount: unknown) => {
    if (typeof rawName !== 'string' || !rawName) return;
    const count = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    if (count <= 0) return;
    const name = rawName.replace(/^minecraft:/, '');
    counts.set(name, (counts.get(name) ?? 0) + count);
  };

  if (body?.slotSnapshot) {
    try {
      const snapSlots = asRecord(body.slotSnapshot());
      const items = Array.isArray(snapSlots?.slots)
        ? snapSlots.slots
        : (Array.isArray(snapSlots?.items) ? snapSlots.items : []);
      for (const entry of items) {
        const rec = asRecord(entry);
        add(rec?.name ?? rec?.item, rec?.count);
      }
      if (counts.size > 0) return counts;
    } catch { /* ignore: slotSnapshot unavailable; fall back to snapshot inventory */ }
  }

  const snapInv = snapshot?.inventory;
  if (Array.isArray(snapInv)) {
    for (const entry of snapInv) {
      const rec = asRecord(entry);
      add(rec?.name ?? rec?.item, rec?.count);
    }
  } else if (isRecord(snapInv)) {
    for (const [k, v] of Object.entries(snapInv)) add(k, v);
  }
  return counts;
}

function lookupOwnedCount(
  item: string,
  counts: ReadonlyMap<string, number>,
  body: DaemonBodyPortLike | null | undefined
): number {
  if (counts.has(item)) return counts.get(item) ?? 0;
  if (body?.authoritativeCount) {
    try {
      const n = body.authoritativeCount(item);
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return Math.floor(n);
    } catch { /* ignore: authoritativeCount unavailable on disconnected body */ }
  }
  return 0;
}

interface ObservedBlockCell {
  state: 'known' | 'unloaded' | 'uncertain' | 'out_of_range';
  block?: string;
  properties?: Record<string, unknown>;
}

function observeCellsBatched(
  body: DaemonBodyPortLike | null | undefined,
  playerPos: Point3 | null,
  positions: Point3[]
): Map<string, ObservedBlockCell> {
  const out = new Map<string, ObservedBlockCell>();
  if (!body?.observeBlocks || !playerPos || positions.length === 0) {
    for (const p of positions) out.set(posKey(p), { state: 'out_of_range' });
    return out;
  }

  const inRange: Point3[] = [];
  const seen = new Set<string>();
  for (const p of positions) {
    const k = posKey(p);
    if (seen.has(k)) continue;
    seen.add(k);
    if (dist3(playerPos, p) > OBSERVE_MAX_DISTANCE) {
      out.set(k, { state: 'out_of_range' });
    } else {
      inRange.push(p);
    }
  }

  for (let i = 0; i < inRange.length; i += OBSERVE_BATCH_SIZE) {
    const batch = inRange.slice(i, i + OBSERVE_BATCH_SIZE);
    try {
      const res = body.observeBlocks({ positions: batch, includeProps: true });
      const blocks = Array.isArray(res?.blocks) ? res.blocks : [];
      for (const b of blocks) {
        const rec = asRecord(b);
        const bp = rec?.pos;
        if (!isValidPoint(bp)) continue;
        const k = posKey(bp);
        const st = asString(rec?.state);
        if (st === 'known') {
          const propsRec = asRecord(rec?.properties ?? rec?.props);
          out.set(k, {
            state: 'known',
            block: asString(rec?.block),
            ...(propsRec ? { properties: propsRec } : {}),
          });
        } else if (st === 'uncertain') {
          out.set(k, { state: 'uncertain' });
        } else {
          out.set(k, { state: 'unloaded' });
        }
      }
    } catch {
      for (const p of batch) {
        const k = posKey(p);
        if (!out.has(k)) out.set(k, { state: 'out_of_range' });
      }
    }
  }
  return out;
}

function isCellSatisfied(cell: BlueprintCell, live: ObservedBlockCell | undefined): boolean {
  if (!live || live.state !== 'known') return false;
  return matchesBlockName(cell.block, live.block) && propsMatch(cell.props, live.properties);
}

function pickScaffoldMaterial(
  preferred: string | null | undefined,
  counts: ReadonlyMap<string, number>,
  body: DaemonBodyPortLike | null | undefined,
  materialsRemaining: Record<string, number>,
  neededCount: number
): string | null {
  const candidates: string[] = [];
  if (preferred) candidates.push(preferred.replace(/^minecraft:/, ''));
  for (const c of DEFAULT_SCAFFOLD_CANDIDATES) {
    if (!candidates.includes(c)) candidates.push(c);
  }
  // Prefer a candidate that has enough surplus after blueprint requirements.
  let bestSpare: { item: string; spare: number } | null = null;
  for (const item of candidates) {
    const owned = lookupOwnedCount(item, counts, body);
    const reserved = materialsRemaining[item] ?? 0;
    const spare = Math.max(0, owned - reserved);
    if (preferred && item === preferred && owned >= Math.min(neededCount, 4)) return item;
    if (spare >= Math.min(neededCount, 4)) {
      if (!bestSpare || spare > bestSpare.spare) bestSpare = { item, spare };
    }
  }
  if (bestSpare) return bestSpare.item;
  // Fallback: any candidate currently in inventory (will be dug back & returned).
  for (const item of candidates) {
    if (lookupOwnedCount(item, counts, body) > 0) return item;
  }
  return null;
}

let tmpWriteSeq = 0;

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now().toString(36)}.${++tmpWriteSeq}.tmp`;
  const text = JSON.stringify(data, null, 2);
  await writeFile(tmp, text, 'utf8');
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < 4) {
          await delay(15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function emptyBlueprintMap(): Record<string, StoredBlueprintRecord> {
  return Object.create(null) as Record<string, StoredBlueprintRecord>;
}

function isStoredBlueprintRecord(v: unknown): v is StoredBlueprintRecord {
  if (!isRecord(v)) return false;
  return (
    typeof v.id === 'string' &&
    typeof v.worldKey === 'string' &&
    Array.isArray(v.activeScaffolds) &&
    isRecord(v.spec) &&
    Array.isArray(v.spec.cells)
  );
}

function toSafeBlueprintMap(raw: unknown): Record<string, StoredBlueprintRecord> {
  const map = emptyBlueprintMap();
  if (!isRecord(raw)) return map;
  for (const [k, v] of Object.entries(raw)) {
    if (!Object.hasOwn(raw, k)) continue;
    try {
      const clean = normalizeBlueprintId(k, 'id');
      if (isStoredBlueprintRecord(v)) map[clean] = v;
    } catch { /* ignore: skip malformed blueprint entry from persisted store */ }
  }
  return map;
}

export class BlueprintManager {
  #baseDir: string | null;
  #clock: () => number;
  #cache: Map<string, BlueprintStoreFile> = new Map();
  #loading: Map<string, Promise<BlueprintStoreFile>> = new Map();
  #writeQueues: Map<string, Promise<void>> = new Map();

  constructor({ baseDir = null, clock = Date.now }: BlueprintManagerOptions = {}) {
    this.#baseDir = typeof baseDir === 'string' && baseDir.trim() ? baseDir.trim() : null;
    this.#clock = clock;
  }

  _filePath(worldKey: string): string | null {
    return this.#baseDir ? join(this.#baseDir, 'blueprints', `${hashWorldKey(worldKey)}.json`) : null;
  }

  async _loadStore(worldKey: string): Promise<BlueprintStoreFile> {
    const key = worldKey || 'local';
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const inflight = this.#loading.get(key);
    if (inflight) return inflight;

    const loader = (async (): Promise<BlueprintStoreFile> => {
      const fp = this._filePath(key);
      if (fp) {
        try {
          const text = await readFile(fp, 'utf8');
          const parsed = JSON.parse(text) as unknown;
          if (!isRecord(parsed) || !isRecord(parsed.blueprints)) {
            throw new ContractError(E.INTERNAL_ERROR, `Blueprint store file "${fp}" is corrupted.`);
          }
          const store: BlueprintStoreFile = {
            version: BLUEPRINT_SCHEMA_VERSION,
            worldKey: key,
            blueprints: toSafeBlueprintMap(parsed.blueprints),
          };
          this.#cache.set(key, store);
          return store;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
          if (code !== 'ENOENT') throw err;
        }
      }
      const fresh: BlueprintStoreFile = { version: BLUEPRINT_SCHEMA_VERSION, worldKey: key, blueprints: emptyBlueprintMap() };
      this.#cache.set(key, fresh);
      return fresh;
    })();

    this.#loading.set(key, loader);
    try {
      return await loader;
    } finally {
      if (this.#loading.get(key) === loader) this.#loading.delete(key);
    }
  }

  async _saveStore(store: BlueprintStoreFile): Promise<void> {
    this.#cache.set(store.worldKey, store);
    const fp = this._filePath(store.worldKey);
    if (!fp) return;
    const snapshot = structuredClone(store);
    const prev = this.#writeQueues.get(store.worldKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => atomicWriteJson(fp, snapshot));
    this.#writeQueues.set(store.worldKey, next);
    try {
      await next;
    } finally {
      if (this.#writeQueues.get(store.worldKey) === next) this.#writeQueues.delete(store.worldKey);
    }
  }

  _nextId(store: BlueprintStoreFile, requested?: string): string {
    if (requested !== undefined) return normalizeBlueprintId(requested, 'id');
    let idx = Object.keys(store.blueprints).length + 1;
    while (Object.hasOwn(store.blueprints, `bp_${idx}`)) idx++;
    return `bp_${idx}`;
  }

  async create(
    worldKey: string,
    rawArgs: Record<string, unknown>,
    ctx: { body?: DaemonBodyPortLike | null; snapshot?: SnapshotLike | null } = {}
  ): Promise<{ blueprint: BlueprintProgressSummary; id: string; bounds: CompiledBlueprint['bounds']; scaffoldCellsPlanned: number }> {
    const store = await this._loadStore(worldKey);
    const spec = compileBlueprintSpec(rawArgs);
    const id = this._nextId(store, rawArgs.id !== undefined ? asString(rawArgs.id) ?? '' : undefined);
    const scaffoldBlock = rawArgs.scaffoldBlock !== undefined
      ? normalizeRegistryName(rawArgs.scaffoldBlock, 'scaffoldBlock')
      : null;
    const now = this.#clock();
    const existing = Object.hasOwn(store.blueprints, id) ? store.blueprints[id] : undefined;
    const record: StoredBlueprintRecord = {
      id,
      worldKey: store.worldKey,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      scaffoldBlock,
      activeScaffolds: existing?.activeScaffolds ?? [],
      spec,
    };
    store.blueprints[id] = record;
    await this._saveStore(store);
    const summary = this._evaluateRecord(record, ctx.body, ctx.snapshot);
    return {
      id,
      bounds: spec.bounds,
      scaffoldCellsPlanned: spec.scaffoldPlan.length,
      blueprint: summary,
    };
  }

  async list(worldKey: string): Promise<{ worldKey: string; count: number; blueprints: Array<Record<string, unknown>> }> {
    const store = await this._loadStore(worldKey);
    const list = Object.values(store.blueprints)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((bp) => ({
        id: bp.id,
        name: bp.spec.name,
        kind: bp.spec.kind,
        ...(bp.spec.template ? { template: bp.spec.template } : {}),
        origin: bp.spec.origin,
        bounds: bp.spec.bounds,
        totalBlocks: bp.spec.cells.length,
        activeScaffolds: bp.activeScaffolds.length,
        updatedAt: bp.updatedAt,
      }));
    return { worldKey: store.worldKey, count: list.length, blueprints: list };
  }

  async getRecord(worldKey: string, id: string): Promise<StoredBlueprintRecord> {
    const cleanId = normalizeBlueprintId(id, 'id');
    const store = await this._loadStore(worldKey);
    if (!Object.hasOwn(store.blueprints, cleanId)) {
      throw new ContractError(E.BAD_ARGUMENT, `Unknown blueprint "${cleanId}".`);
    }
    return store.blueprints[cleanId];
  }

  async inspect(
    worldKey: string,
    id: string,
    ctx: { body?: DaemonBodyPortLike | null; snapshot?: SnapshotLike | null } = {}
  ): Promise<BlueprintProgressSummary & { origin: Point3; bounds: CompiledBlueprint['bounds']; activeScaffolds: Array<{ pos: Point3; block: string }> }> {
    const bp = await this.getRecord(worldKey, id);
    const summary = this._evaluateRecord(bp, ctx.body, ctx.snapshot);
    return {
      ...summary,
      origin: bp.spec.origin,
      bounds: bp.spec.bounds,
      activeScaffolds: bp.activeScaffolds.map((s) => ({ pos: { ...s.pos }, block: s.block })),
    };
  }

  async materials(
    worldKey: string,
    id: string,
    ctx: { body?: DaemonBodyPortLike | null; snapshot?: SnapshotLike | null } = {}
  ): Promise<{
    id: string;
    name: string;
    totalBlocks: number;
    doneBlocks: number;
    remainingBlocks: number;
    materialsTotal: Record<string, number>;
    materialsRemaining: Record<string, number>;
    missingMaterials: Record<string, number>;
    scaffoldBlocksNeeded: number;
  }> {
    const bp = await this.getRecord(worldKey, id);
    const summary = this._evaluateRecord(bp, ctx.body, ctx.snapshot);
    return {
      id: bp.id,
      name: bp.spec.name,
      totalBlocks: summary.totalBlocks,
      doneBlocks: summary.doneBlocks,
      remainingBlocks: summary.remainingBlocks,
      materialsTotal: summary.materialsTotal,
      materialsRemaining: summary.materialsRemaining,
      missingMaterials: summary.missingMaterials,
      scaffoldBlocksNeeded: Math.max(0, bp.spec.scaffoldPlan.length - bp.activeScaffolds.length),
    };
  }

  async cleanupInfo(
    worldKey: string,
    id: string,
    ctx: { body?: DaemonBodyPortLike | null; snapshot?: SnapshotLike | null } = {}
  ): Promise<{
    id: string;
    activeScaffoldsCount: number;
    scaffolds: Array<{ pos: Point3; block: string }>;
    actionHint: string;
  }> {
    const cleanId = normalizeBlueprintId(id, 'id');
    const store = await this._loadStore(worldKey);
    if (!Object.hasOwn(store.blueprints, cleanId)) {
      throw new ContractError(E.BAD_ARGUMENT, `Unknown blueprint "${cleanId}".`);
    }
    const bp = store.blueprints[cleanId];
    const playerPos = isValidPoint(ctx.snapshot?.pos) ? ctx.snapshot.pos : null;
    if (bp.activeScaffolds.length > 0 && ctx.body && playerPos) {
      const obs = observeCellsBatched(ctx.body, playerPos, bp.activeScaffolds.map((s) => s.pos));
      const stillPresent = bp.activeScaffolds.filter((s) => {
        const live = obs.get(posKey(s.pos));
        if (!live || live.state !== 'known') return true;
        return !isAirBlockName(live.block);
      });
      if (stillPresent.length !== bp.activeScaffolds.length) {
        bp.activeScaffolds = stillPresent;
        bp.updatedAt = this.#clock();
        await this._saveStore(store);
      }
    }
    return {
      id: bp.id,
      activeScaffoldsCount: bp.activeScaffolds.length,
      scaffolds: bp.activeScaffolds.map((s) => ({ pos: { ...s.pos }, block: s.block })),
      actionHint: bp.activeScaffolds.length > 0
        ? `Run place({ blueprintId: "${bp.id}", mode: "clear" }) to dig and recover remaining temporary scaffolds.`
        : 'No active temporary scaffolds remain.',
    };
  }

  async delete(worldKey: string, id: string): Promise<{ id: string; deleted: boolean; remainingScaffolds: number }> {
    const cleanId = normalizeBlueprintId(id, 'id');
    const store = await this._loadStore(worldKey);
    if (!Object.hasOwn(store.blueprints, cleanId)) {
      throw new ContractError(E.BAD_ARGUMENT, `Unknown blueprint "${cleanId}".`);
    }
    const existing = store.blueprints[cleanId];
    const remainingScaffolds = existing.activeScaffolds.length;
    delete store.blueprints[cleanId];
    await this._saveStore(store);
    return { id: cleanId, deleted: true, remainingScaffolds };
  }

  _evaluateRecord(
    bp: StoredBlueprintRecord,
    body?: DaemonBodyPortLike | null,
    snapshot?: SnapshotLike | null
  ): BlueprintProgressSummary {
    const playerPos = isValidPoint(snapshot?.pos) ? snapshot.pos : null;
    const invCounts = readInventoryCounts(body, snapshot);
    const allPositions = bp.spec.cells.map((c) => c.pos);
    const foundationSupportPositions: Point3[] = [];
    for (let x = bp.spec.bounds.min.x; x <= bp.spec.bounds.max.x; x++) {
      for (let z = bp.spec.bounds.min.z; z <= bp.spec.bounds.max.z; z++) {
        foundationSupportPositions.push({ x, y: bp.spec.bounds.min.y - 1, z });
      }
    }
    const obs = observeCellsBatched(body, playerPos, [...allPositions, ...foundationSupportPositions]);

    let doneBlocks = 0;
    let unloadedBlocks = 0;
    let outOfRangeBlocks = 0;
    let mismatchedBlocks = 0;
    const materialsRemaining: Record<string, number> = {};

    const unfinished: BlueprintCell[] = [];
    for (const c of bp.spec.cells) {
      const live = obs.get(posKey(c.pos));
      if (isCellSatisfied(c, live)) { doneBlocks++; continue; }
      unfinished.push(c);
      materialsRemaining[c.item] = (materialsRemaining[c.item] ?? 0) + 1;
      if (!live || live.state === 'out_of_range') outOfRangeBlocks++;
      else if (live.state === 'unloaded' || live.state === 'uncertain') unloadedBlocks++;
      else if (live.block && !isAirBlockName(live.block) && !isReplaceableBlockName(live.block) && !isFluidBlockName(live.block)) {
        mismatchedBlocks++;
      }
    }
    const missingMaterials: Record<string, number> = {};
    for (const [item, need] of Object.entries(materialsRemaining)) {
      const owned = lookupOwnedCount(item, invCounts, body);
      if (owned < need) missingMaterials[item] = need - owned;
    }
    let checked = false, obstructedCells = 0, voidSupportCells = 0;
    if (playerPos && dist3(playerPos, bp.spec.origin) <= OBSERVE_MAX_DISTANCE) {
      checked = true;
      for (const p of foundationSupportPositions) {
        const live = obs.get(posKey(p));
        if (live?.state === 'known' && (isAirBlockName(live.block) || isFluidBlockName(live.block))) voidSupportCells++;
      }
      obstructedCells = mismatchedBlocks;
    }
    const remainingBlocks = bp.spec.cells.length - doneBlocks;
    const activeScaffoldsCount = bp.activeScaffolds.length;
    const planDecision = selectNextBlueprintPhase({
      spec: bp.spec, activeScaffolds: bp.activeScaffolds, obs, unfinished, outOfRangeBlocks, materialsRemaining,
      lookupOwned: (item) => lookupOwnedCount(item, invCounts, body),
      allowScaffold: true, replaceMismatched: false, hasBody: Boolean(body),
    });
    const levelBox = {
      min: { x: bp.spec.bounds.min.x, y: bp.spec.bounds.min.y, z: bp.spec.bounds.min.z },
      max: { x: bp.spec.bounds.max.x, y: Math.max(bp.spec.bounds.min.y + 2, bp.spec.bounds.max.y), z: bp.spec.bounds.max.z },
    };
    return {
      id: bp.id, name: bp.spec.name, totalBlocks: bp.spec.cells.length, doneBlocks, remainingBlocks,
      unloadedBlocks, outOfRangeBlocks, mismatchedBlocks, activeScaffoldsCount,
      materialsTotal: { ...bp.spec.materials }, materialsRemaining, missingMaterials,
      siteCheck: { checked, needsLevel: checked && (voidSupportCells > 0 || obstructedCells > 4), obstructedCells, voidSupportCells, levelBox, targetY: bp.spec.bounds.min.y },
      hardConflictCount: planDecision.hardConflictCount,
      hardConflicts: planDecision.hardConflicts,
      nextPhase: planDecision.phase,
    };
  }

  async exportRemainingDiff(
    worldKey: string,
    id: string,
    opts: { body?: DaemonBodyPortLike | null; snapshot?: SnapshotLike | null; yMin?: number; yMax?: number } = {},
  ): Promise<{ id: string; totalRemaining: number; cells: Array<{ pos: Point3; block: string; item: string; props?: Record<string, string | number | boolean> }> }> {
    const cleanId = normalizeBlueprintId(id, 'id');
    const store = await this._loadStore(worldKey);
    if (!Object.hasOwn(store.blueprints, cleanId)) throw new ContractError(E.BAD_ARGUMENT, `Unknown blueprint "${cleanId}".`);
    const bp = store.blueprints[cleanId];
    const playerPos = isValidPoint(opts.snapshot?.pos) ? opts.snapshot.pos : null;
    const obs = observeCellsBatched(opts.body, playerPos, bp.spec.cells.map((c) => c.pos));
    const cells = bp.spec.cells
      .filter((c) => !isCellSatisfied(c, obs.get(posKey(c.pos))))
      .filter((c) => (opts.yMin == null || c.pos.y >= opts.yMin) && (opts.yMax == null || c.pos.y <= opts.yMax))
      .map((c) => ({ pos: { ...c.pos }, block: c.block, item: c.item, ...(c.props ? { props: { ...c.props } } : {}) }));
    return { id: bp.id, totalRemaining: cells.length, cells };
  }

  /**
   * Plans the next concrete `place` slice at execution time based on live world & inventory state.
   */
  async planNextSlice(
    worldKey: string,
    opts: {
      blueprintId: string;
      mode?: string;
      scaffold?: boolean;
      scaffoldBlock?: string;
      maxCells?: number;
      replaceMismatched?: boolean;
      body?: DaemonBodyPortLike | null;
      snapshot?: SnapshotLike | null;
    }
  ): Promise<BlueprintSlicePlan> {
    const cleanBpId = normalizeBlueprintId(opts.blueprintId, 'blueprintId');
    const store = await this._loadStore(worldKey);
    if (!Object.hasOwn(store.blueprints, cleanBpId)) {
      throw new ContractError(E.BAD_ARGUMENT, `Unknown blueprint "${cleanBpId}".`);
    }
    const bp = store.blueprints[cleanBpId];

    const playerPos = isValidPoint(opts.snapshot?.pos) ? opts.snapshot.pos : null;
    const invCounts = readInventoryCounts(opts.body, opts.snapshot);
    const maxCells = Math.max(1, Math.min(BLUEPRINT_LIMITS.MAX_SLICE_CELLS, opts.maxCells ?? BLUEPRINT_LIMITS.DEFAULT_SLICE_CELLS));
    const allowScaffold = opts.scaffold !== false;

    // Sync active scaffolds against live world first so already-removed blocks drop cleanly.
    if (bp.activeScaffolds.length > 0 && opts.body && playerPos) {
      const scObs = observeCellsBatched(opts.body, playerPos, bp.activeScaffolds.map((s) => s.pos));
      const kept = bp.activeScaffolds.filter((s) => {
        const live = scObs.get(posKey(s.pos));
        if (!live || live.state !== 'known') return true;
        return !isAirBlockName(live.block);
      });
      if (kept.length !== bp.activeScaffolds.length) {
        bp.activeScaffolds = kept;
        bp.updatedAt = this.#clock();
        await this._saveStore(store);
      }
    }

    // Explicit clear mode removes all active temporary scaffolds top-down and collects them.
    if (opts.mode === 'clear') {
      if (bp.activeScaffolds.length === 0) {
        return {
          phase: 'done',
          blueprintId: bp.id,
          doneBlocks: bp.spec.cells.length,
          totalBlocks: bp.spec.cells.length,
          remainingBlocks: 0,
          scaffoldsRemaining: 0,
          missingMaterials: {},
        };
      }
      const ordered = [...bp.activeScaffolds]
        .sort((a, b) => b.pos.y - a.pos.y || a.pos.x - b.pos.x || a.pos.z - b.pos.z)
        .slice(0, maxCells)
        .map((s) => ({ pos: { ...s.pos }, block: s.block }));
      return {
        phase: 'scaffold_clear',
        blueprintId: bp.id,
        params: { mode: 'clear', cells: ordered, collect: true, autoApproach: true },
        sliceCells: ordered,
        doneBlocks: bp.spec.cells.length,
        totalBlocks: bp.spec.cells.length,
        remainingBlocks: 0,
        scaffoldsRemaining: bp.activeScaffolds.length,
        missingMaterials: {},
      };
    }

    // Observe all blueprint cells live.
    const obs = observeCellsBatched(opts.body, playerPos, bp.spec.cells.map((c) => c.pos));
    const unfinished: BlueprintCell[] = [];
    let doneBlocks = 0;
    const materialsRemaining: Record<string, number> = {};

    for (const c of bp.spec.cells) {
      const live = obs.get(posKey(c.pos));
      if (isCellSatisfied(c, live)) {
        doneBlocks++;
        continue;
      }
      unfinished.push(c);
      materialsRemaining[c.item] = (materialsRemaining[c.item] ?? 0) + 1;
    }

    const missingMaterials: Record<string, number> = {};
    for (const [item, need] of Object.entries(materialsRemaining)) {
      const owned = lookupOwnedCount(item, invCounts, opts.body);
      if (owned < need) missingMaterials[item] = need - owned;
    }

    // 1. All structure blocks placed -> clean up any temporary scaffolds top-down, else done!
    if (unfinished.length === 0) {
      if (bp.activeScaffolds.length > 0) {
        const ordered = [...bp.activeScaffolds]
          .sort((a, b) => b.pos.y - a.pos.y || a.pos.x - b.pos.x || a.pos.z - b.pos.z)
          .slice(0, maxCells)
          .map((s) => ({ pos: { ...s.pos }, block: s.block }));
        return {
          phase: 'scaffold_clear',
          blueprintId: bp.id,
          params: { mode: 'clear', cells: ordered, collect: true, autoApproach: true },
          sliceCells: ordered,
          doneBlocks,
          totalBlocks: bp.spec.cells.length,
          remainingBlocks: 0,
          scaffoldsRemaining: bp.activeScaffolds.length,
          missingMaterials: {},
        };
      }
      return {
        phase: 'done',
        blueprintId: bp.id,
        doneBlocks,
        totalBlocks: bp.spec.cells.length,
        remainingBlocks: 0,
        scaffoldsRemaining: 0,
        missingMaterials: {},
      };
    }

    // 2. Unified phase decision (shared with inspect) + strict foundation gate.
    const replaceMismatched = opts.replaceMismatched === true;
    const outOfRangeBlocks = unfinished.filter((c) => {
      const live = obs.get(posKey(c.pos));
      return !live || live.state === 'out_of_range';
    }).length;
    const phasePlan = selectNextBlueprintPhase({
      spec: bp.spec, activeScaffolds: bp.activeScaffolds, obs, unfinished, outOfRangeBlocks, materialsRemaining,
      lookupOwned: (item) => lookupOwnedCount(item, invCounts, opts.body),
      allowScaffold, replaceMismatched, hasBody: Boolean(opts.body),
    });
    const { minUnfinishedY, currentMaxStandY, reachableBuildY, hardConflictCount, hardConflicts } = phasePlan;
    if (phasePlan.phase === 'scaffold_place') {
      const targetStandY = Math.max(bp.spec.origin.y + 1, minUnfinishedY - 1);
      const neededSteps: BlueprintScaffoldStep[] = bp.spec.scaffoldPlan.filter((s) => s.standY <= targetStandY + 2);
      const scObs = observeCellsBatched(opts.body, playerPos, neededSteps.map((s) => s.pos));
      const activeSet = new Set(bp.activeScaffolds.map((s) => posKey(s.pos)));
      const missingSteps = neededSteps.filter((s) => {
        if (activeSet.has(posKey(s.pos))) return false;
        const live = scObs.get(posKey(s.pos));
        return !live || live.state !== 'known' || isAirBlockName(live.block) || isReplaceableBlockName(live.block);
      });
      if (missingSteps.length > 0) {
        const scMat = pickScaffoldMaterial(opts.scaffoldBlock ?? bp.scaffoldBlock, invCounts, opts.body, materialsRemaining, missingSteps.length);
        if (scMat) {
          const scOwned = lookupOwnedCount(scMat, invCounts, opts.body);
          const scSlice = missingSteps.slice(0, Math.min(maxCells, scOwned)).map((s) => ({
            pos: { ...s.pos }, block: scMat, item: scMat, want: { block: scMat },
          }));
          if (scSlice.length > 0) {
            return {
              phase: 'scaffold_place', blueprintId: bp.id, scaffoldMaterial: scMat,
              params: { mode: 'build', cells: scSlice, autoApproach: true, clearBeforePlace: true },
              sliceCells: scSlice, doneBlocks, totalBlocks: bp.spec.cells.length,
              remainingBlocks: unfinished.length, sliceRemaining: scSlice.length, blueprintRemaining: unfinished.length,
              hardConflictCount, hardConflicts, scaffoldsRemaining: bp.activeScaffolds.length, missingMaterials,
            };
          }
        }
      }
    }

    // 3. Select the next build slice from the phase-gated candidate pool (never capping walls over unfinished foundation).
    const virtualStock = new Map<string, number>();
    for (const item of Object.keys(materialsRemaining)) virtualStock.set(item, lookupOwnedCount(item, invCounts, opts.body));
    const maxPlanStandY = bp.spec.scaffoldPlan.reduce((hi, s) => Math.max(hi, s.standY), bp.spec.origin.y + 1);
    const hasMoreScaffolds = allowScaffold && currentMaxStandY < maxPlanStandY;
    const slice: Array<{ pos: Point3; block: string; item: string; want: Record<string, unknown> }> = [];
    for (const c of phasePlan.candidatePool) {
      if (slice.length >= maxCells) break;
      if (slice.length > 0 && c.pos.y < minUnfinishedY) break;
      if (hasMoreScaffolds && slice.length > 0 && c.pos.y > reachableBuildY) break;
      const avail = virtualStock.get(c.item) ?? 0;
      if (opts.body && avail <= 0) {
        if (slice.length === 0) continue;
        break;
      }
      if (opts.body) virtualStock.set(c.item, avail - 1);
      slice.push({ pos: { ...c.pos }, block: c.block, item: c.item, want: { block: c.block, ...(c.props ? { props: { ...c.props } } : {}) } });
    }
    if (slice.length === 0) {
      return {
        phase: 'missing_material', blueprintId: bp.id, doneBlocks, totalBlocks: bp.spec.cells.length,
        remainingBlocks: unfinished.length, sliceRemaining: 0, blueprintRemaining: unfinished.length,
        hardConflictCount, hardConflicts, scaffoldsRemaining: bp.activeScaffolds.length, missingMaterials, reason: 'missing_material',
      };
    }
    return {
      phase: 'build', blueprintId: bp.id,
      params: { mode: 'build', cells: slice, autoApproach: true, clearBeforePlace: true, ...(replaceMismatched ? { replaceMismatched: true } : {}) },
      sliceCells: slice, doneBlocks, totalBlocks: bp.spec.cells.length,
      remainingBlocks: unfinished.length, sliceRemaining: slice.length, blueprintRemaining: unfinished.length,
      hardConflictCount, hardConflicts, scaffoldsRemaining: bp.activeScaffolds.length, missingMaterials,
    };
  }

  /**
   * Reconciles persisted temporary scaffolds with live world blocks immediately after a slice finishes.
   */
  async syncAfterSlice(
    worldKey: string,
    slice: BlueprintSlicePlan,
    ctx: {
      body?: DaemonBodyPortLike | null;
      snapshot?: SnapshotLike | null;
      dynamicScaffolds?: ReadonlyArray<{ pos: Point3; block?: string }>;
    } = {}
  ): Promise<{ doneBlocks: number; totalBlocks: number; remainingBlocks: number; scaffoldsRemaining: number; missingMaterials: Record<string, number> }> {
    const store = await this._loadStore(worldKey);
    const bp = Object.hasOwn(store.blueprints, slice.blueprintId) ? store.blueprints[slice.blueprintId] : undefined;
    if (!bp) {
      return {
        doneBlocks: slice.doneBlocks,
        totalBlocks: slice.totalBlocks,
        remainingBlocks: slice.remainingBlocks,
        scaffoldsRemaining: slice.scaffoldsRemaining,
        missingMaterials: slice.missingMaterials,
      };
    }

    const playerPos = isValidPoint(ctx.snapshot?.pos) ? ctx.snapshot.pos : null;
    let mutated = false;
    const blueprintCellKeys = new Set(bp.spec.cells.map((c) => posKey(c.pos)));

    if (slice.phase === 'scaffold_place' && Array.isArray(slice.sliceCells) && slice.sliceCells.length > 0) {
      const obs = observeCellsBatched(ctx.body, playerPos, slice.sliceCells.map((c) => c.pos));
      const existing = new Set(bp.activeScaffolds.map((s) => posKey(s.pos)));
      for (const c of slice.sliceCells) {
        const k = posKey(c.pos);
        if (existing.has(k)) continue;
        const live = obs.get(k);
        const expectedBlock = c.block ?? slice.scaffoldMaterial ?? '';
        // Only record cells whose live block matches the placed scaffold block so pre-existing terrain/structures are never misrecorded.
        if (live?.state === 'known' && live.block && expectedBlock && matchesBlockName(expectedBlock, live.block)) {
          bp.activeScaffolds.push({ pos: { ...c.pos }, block: live.block });
          existing.add(k);
          mutated = true;
        }
      }
    } else if (slice.phase === 'scaffold_clear' && bp.activeScaffolds.length > 0) {
      const obs = observeCellsBatched(ctx.body, playerPos, bp.activeScaffolds.map((s) => s.pos));
      const remainingScaffolds = bp.activeScaffolds.filter((s) => {
        const live = obs.get(posKey(s.pos));
        if (!live || live.state !== 'known') return true;
        return !isAirBlockName(live.block);
      });
      if (remainingScaffolds.length !== bp.activeScaffolds.length) {
        bp.activeScaffolds = remainingScaffolds;
        mutated = true;
      }
    }

    // Reconcile any ad-hoc dynamic scaffolds placed by place.js during build slices via live server observation.
    if (Array.isArray(ctx.dynamicScaffolds) && ctx.dynamicScaffolds.length > 0) {
      const validDyn = ctx.dynamicScaffolds.filter((s) => isValidPoint(s?.pos) && !blueprintCellKeys.has(posKey(s.pos)));
      if (validDyn.length > 0) {
        const dynObs = observeCellsBatched(ctx.body, playerPos, validDyn.map((s) => s.pos));
        const existing = new Set(bp.activeScaffolds.map((s) => posKey(s.pos)));
        for (const s of validDyn) {
          const k = posKey(s.pos);
          if (existing.has(k)) continue;
          const live = dynObs.get(k);
          if (live?.state === 'known' && live.block && !isAirBlockName(live.block) &&
              (!s.block || matchesBlockName(s.block, live.block))) {
            bp.activeScaffolds.push({ pos: { x: Math.floor(s.pos.x), y: Math.floor(s.pos.y), z: Math.floor(s.pos.z) }, block: live.block });
            existing.add(k);
            mutated = true;
          }
        }
      }
    }

    if (mutated) {
      bp.updatedAt = this.#clock();
      await this._saveStore(store);
    }

    const summary = this._evaluateRecord(bp, ctx.body, ctx.snapshot);
    return {
      doneBlocks: summary.doneBlocks,
      totalBlocks: summary.totalBlocks,
      remainingBlocks: summary.remainingBlocks,
      scaffoldsRemaining: summary.activeScaffoldsCount,
      missingMaterials: summary.missingMaterials,
    };
  }
}

export interface BlueprintToolContext {
  blueprintManager: BlueprintManager;
  getBody: () => DaemonBodyPortLike | null;
  getWorldKey: () => string;
}

export async function handleBlueprintCall(ctx: BlueprintToolContext, rawArgs: UnknownRecord): Promise<unknown> {
  const action = asString(rawArgs.action);
  const worldKey = asString(rawArgs.world_key)?.trim() || ctx.getWorldKey() || 'local';
  const body = ctx.getBody();
  let snapshot: SnapshotLike | null = null;
  try {
    snapshot = body?.snapshot?.() ?? null;
  } catch { /* ignore: body snapshot unavailable while handling blueprint call */ }

  switch (action) {
    case 'create':
      return ctx.blueprintManager.create(worldKey, rawArgs, { body, snapshot });
    case 'list':
      return ctx.blueprintManager.list(worldKey);
    case 'inspect': {
      const id = asString(rawArgs.id);
      if (!id) throw new ContractError(E.BAD_ARGUMENT, 'Blueprint "inspect" requires "id".');
      return ctx.blueprintManager.inspect(worldKey, id, { body, snapshot });
    }
    case 'materials': {
      const id = asString(rawArgs.id);
      if (!id) throw new ContractError(E.BAD_ARGUMENT, 'Blueprint "materials" requires "id".');
      return ctx.blueprintManager.materials(worldKey, id, { body, snapshot });
    }
    case 'cleanup': {
      const id = asString(rawArgs.id);
      if (!id) throw new ContractError(E.BAD_ARGUMENT, 'Blueprint "cleanup" requires "id".');
      return ctx.blueprintManager.cleanupInfo(worldKey, id, { body, snapshot });
    }
    case 'delete': {
      const id = asString(rawArgs.id);
      if (!id) throw new ContractError(E.BAD_ARGUMENT, 'Blueprint "delete" requires "id".');
      return ctx.blueprintManager.delete(worldKey, id);
    }
    default:
      throw new ContractError(E.BAD_ARGUMENT, `Unknown blueprint action: ${String(action)}`);
  }
}
