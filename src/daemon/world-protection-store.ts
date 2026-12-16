import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ContractError, ERROR_CODES as E } from '../contracts/index.js';
import {
  normalizePrivateChestRule,
  normalizePublicFacilityPurpose,
  normalizePublicFacilityRule,
  normalizeWorldProtectionZone,
  type IntPoint3,
  type PrivateChestRule,
  type PrivateChestRuleInput,
  type PublicFacilityPurpose,
  type PublicFacilityRule,
  type PublicFacilityRuleInput,
  type WorldProtectionZone,
  type WorldProtectionZoneInput,
} from '../policy/index.js';
import { asNumber, asRecord, asString, type UnknownRecord } from './types.js';

const WORLD_PROTECTION_SCHEMA_VERSION = 1;
const MAX_ZONE_RADIUS = 128;
const MAX_ZONE_SPAN = 257;
let protectionTmpWriteSeq = 0;

export interface ProtectionZoneDraft {
  id: string;
  label: string;
  dimension: string;
  mode: 'corners' | 'center';
  min: IntPoint3;
  max: IntPoint3;
  center: IntPoint3;
  radiusX: number;
  radiusZ: number;
  down: number;
  up: number;
  facilities: string[];
  facilityRules: PublicFacilityRuleInput[];
}

export interface BuildProtectionDraftInput {
  id?: unknown;
  label?: unknown;
  dimension?: unknown;
  center?: unknown;
  pos?: unknown;
  cornerA?: unknown;
  cornerB?: unknown;
  min?: unknown;
  max?: unknown;
  radius?: unknown;
  horizontalRadius?: unknown;
  radiusX?: unknown;
  radiusZ?: unknown;
  down?: unknown;
  up?: unknown;
  minY?: unknown;
  maxY?: unknown;
  facilities?: unknown;
  ambiguousTarget?: unknown;
}

export type BuildProtectionDraftResult =
  | { ok: true; draft: ProtectionZoneDraft }
  | { ok: false; needsClarification: true; reason: string; missing: string[]; message: string };

interface WorldProtectionFileDoc {
  schemaVersion: number;
  worldKey: string;
  updatedAt: number;
  zones: WorldProtectionZone[];
  facilities: PublicFacilityRule[];
  privateChests: PrivateChestRule[];
}

function toIntPoint(raw: unknown): IntPoint3 | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const x = asNumber(rec.x);
  const y = asNumber(rec.y);
  const z = asNumber(rec.z);
  if (x === undefined || y === undefined || z === undefined) return null;
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(z)) return null;
  return { x, y, z };
}

function hasPartialCoordWithoutY(raw: unknown): boolean {
  const rec = asRecord(raw);
  if (!rec) return false;
  return Number.isSafeInteger(rec.x) && Number.isSafeInteger(rec.z) && !Number.isSafeInteger(rec.y);
}

function nonNegInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_ZONE_RADIUS ? raw : null;
}

function normalizeFacilities(raw: unknown, dimension: string): { labels: string[]; rules: PublicFacilityRuleInput[] } {
  if (!Array.isArray(raw)) return { labels: [], rules: [] };
  const labels: string[] = [];
  const rules: PublicFacilityRuleInput[] = [];
  for (const entry of raw.slice(0, 16)) {
    if (typeof entry === 'string') {
      const clean = entry.trim();
      if (clean) labels.push(clean);
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    const pos = toIntPoint(rec.pos);
    const purpose = normalizePublicFacilityPurpose(rec.purpose ?? rec.kind);
    const label = asString(rec.label)?.trim() || (purpose ?? '公用设施');
    if (label) labels.push(label);
    if (pos && purpose) {
      const partnerPos = toIntPoint(rec.partnerPos);
      rules.push({
        id: asString(rec.id)?.trim() || `fac_${dimension}_${pos.x}_${pos.y}_${pos.z}`,
        dimension: asString(rec.dimension)?.trim() || dimension,
        label,
        pos,
        ...(partnerPos ? { partnerPos } : {}),
        purpose,
        ...(asString(rec.blockName)?.trim() ? { blockName: asString(rec.blockName)!.trim() } : {}),
      });
    }
  }
  return { labels: labels.slice(0, 12), rules };
}

function safeFileName(worldKey: string): string {
  const clean = worldKey.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48);
  const hash = createHash('sha256').update(worldKey).digest('hex').slice(0, 12);
  return `${clean || 'world'}-${hash}.json`;
}

function defaultProtectionDir(): string {
  const base = process.env.GEMINI_OVO_MEMORY_DIR || join(homedir(), '.gemini-ovo', 'memory');
  return join(base, 'protections');
}

export function buildProtectionZoneDraft(input: BuildProtectionDraftInput = {}): BuildProtectionDraftResult {
  if (input.ambiguousTarget === true) {
    return {
      ok: false,
      needsClarification: true,
      reason: 'ambiguous_target',
      missing: ['target'],
      message: '指代不明确，请说明要保护哪一处家址或给出清晰边界。',
    };
  }
  const dimension = asString(input.dimension)?.trim() || 'overworld';
  const label = asString(input.label)?.trim() || '家';
  const { labels: facilities, rules: facilityRules } = normalizeFacilities(input.facilities, dimension);

  const rawA = input.cornerA ?? input.min;
  const rawB = input.cornerB ?? input.max;
  if (rawA !== undefined || rawB !== undefined) {
    if (hasPartialCoordWithoutY(rawA) || hasPartialCoordWithoutY(rawB)) {
      return {
        ok: false,
        needsClarification: true,
        reason: 'missing_height',
        missing: ['height'],
        message: '对角坐标缺少高度（Y），请补齐高度范围后再确认。',
      };
    }
    const ptA = toIntPoint(rawA);
    const ptB = toIntPoint(rawB);
    if (!ptA || !ptB) {
      return {
        ok: false,
        needsClarification: true,
        reason: 'unclear_bounds',
        missing: ['corners'],
        message: '两对角边界不完整，请提供两个完整的三维整数坐标。',
      };
    }
    const min: IntPoint3 = {
      x: Math.min(ptA.x, ptB.x),
      y: Math.min(ptA.y, ptB.y),
      z: Math.min(ptA.z, ptB.z),
    };
    const max: IntPoint3 = {
      x: Math.max(ptA.x, ptB.x),
      y: Math.max(ptA.y, ptB.y),
      z: Math.max(ptA.z, ptB.z),
    };
    if (max.x - min.x + 1 > MAX_ZONE_SPAN || max.z - min.z + 1 > MAX_ZONE_SPAN || max.y - min.y + 1 > 384) {
      return {
        ok: false,
        needsClarification: true,
        reason: 'bounds_too_large',
        missing: ['bounds'],
        message: '保护区范围过大，请缩小水平或高度边界。',
      };
    }
    const center: IntPoint3 = {
      x: Math.floor((min.x + max.x) / 2),
      y: Math.floor((min.y + max.y) / 2),
      z: Math.floor((min.z + max.z) / 2),
    };
    const id = asString(input.id)?.trim() || `zone_${dimension}_${Date.now().toString(36)}`;
    return {
      ok: true,
      draft: {
        id,
        label,
        dimension,
        mode: 'corners',
        min,
        max,
        center,
        radiusX: Math.max(center.x - min.x, max.x - center.x),
        radiusZ: Math.max(center.z - min.z, max.z - center.z),
        down: center.y - min.y,
        up: max.y - center.y,
        facilities,
        facilityRules,
      },
    };
  }

  const center = toIntPoint(input.center ?? input.pos);
  if (!center) {
    return {
      ok: false,
      needsClarification: true,
      reason: 'ambiguous_target',
      missing: ['center'],
      message: '未明确保护区中心位置，请先指明家址中心或给出两个对角。',
    };
  }

  const baseRadius = nonNegInt(input.radius ?? input.horizontalRadius);
  const rx = nonNegInt(input.radiusX) ?? baseRadius;
  const rz = nonNegInt(input.radiusZ) ?? baseRadius;
  if (rx === null || rz === null) {
    return {
      ok: false,
      needsClarification: true,
      reason: 'unclear_bounds',
      missing: ['horizontal_bounds'],
      message: '边界不清，请说明以家为中心的水平半径（例如半径 8 格）和高度范围。',
    };
  }

  const down = nonNegInt(input.down);
  const up = nonNegInt(input.up);
  const minY = typeof input.minY === 'number' && Number.isSafeInteger(input.minY) ? input.minY : null;
  const maxY = typeof input.maxY === 'number' && Number.isSafeInteger(input.maxY) ? input.maxY : null;

  let resolvedMinY: number;
  let resolvedMaxY: number;
  let relDown: number;
  let relUp: number;
  if (down !== null && up !== null) {
    resolvedMinY = center.y - down;
    resolvedMaxY = center.y + up;
    relDown = down;
    relUp = up;
  } else if (minY !== null && maxY !== null && minY <= maxY) {
    resolvedMinY = minY;
    resolvedMaxY = maxY;
    relDown = Math.max(0, center.y - minY);
    relUp = Math.max(0, maxY - center.y);
  } else {
    return {
      ok: false,
      needsClarification: true,
      reason: 'missing_height',
      missing: ['height'],
      message: '缺少高度范围，请补充向下和向上各保护多少格（或最低/最高高度）。',
    };
  }

  const id = asString(input.id)?.trim() || `zone_${dimension}_${Date.now().toString(36)}`;
  return {
    ok: true,
    draft: {
      id,
      label,
      dimension,
      mode: 'center',
      min: { x: center.x - rx, y: resolvedMinY, z: center.z - rz },
      max: { x: center.x + rx, y: resolvedMaxY, z: center.z + rz },
      center,
      radiusX: rx,
      radiusZ: rz,
      down: relDown,
      up: relUp,
      facilities,
      facilityRules,
    },
  };
}

/**
 * Formats a public-chat-safe protection proposal recap using strictly relative bounds.
 * Never embeds raw world X/Y/Z coordinates so home locations are not leaked in public chat.
 */
export function formatRelativeProtectionRecap(draft: ProtectionZoneDraft): string {
  const sizeX = draft.max.x - draft.min.x + 1;
  const sizeZ = draft.max.z - draft.min.z + 1;
  const sizeY = draft.max.y - draft.min.y + 1;
  const facilitiesText = draft.facilities.length > 0
    ? `允许通行、开门及公用设施（${draft.facilities.join('、')}），禁止擅自挖放或改机关`
    : '默认允许通行和开门，禁止擅自挖放、改机关或动未点名容器';
  if (draft.mode === 'center' && draft.radiusX === draft.radiusZ) {
    return `保护区提议（${draft.label}）：以家为中心水平半径 ${draft.radiusX} 格（共 ${sizeX}×${sizeZ} 格），向下 ${draft.down} 格、向上 ${draft.up} 格（高 ${sizeY} 格）；${facilitiesText}。确认前既有规则不变，请主人回复确认或取消。`;
  }
  return `保护区提议（${draft.label}）：相对范围东西 ${sizeX} 格、南北 ${sizeZ} 格、向下 ${draft.down} 格、向上 ${draft.up} 格（共高 ${sizeY} 格）；${facilitiesText}。确认前既有规则不变，请主人回复确认或取消。`;
}

/**
 * Parses an owner's in-game chat message asking to mark home or propose a protection zone.
 * Returns null if the chat message is not a home/protection request.
 */
export function parseInGameHomeOrProtectionRequest(
  text: string,
  { fallbackCenter, dimension }: { fallbackCenter: IntPoint3 | null; dimension: string },
): BuildProtectionDraftInput | null {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  const isHomeOrProtection = /(?:设为家|设家|记(?:一下|录)?家址?|这里是家|把这里(?:设为|当成)家|圈(?:定)?保护区|设(?:为|置)保护区|划(?:定)?保护区|保护(?:一下)?(?:这里|家|房子))/.test(clean);
  if (!isHomeOrProtection) return null;

  const coordMatches = [...clean.matchAll(/\(\s*(-?\d+)\s*[,，\s]\s*(-?\d+)\s*[,，\s]\s*(-?\d+)\s*\)/g)];
  if (coordMatches.length >= 2) {
    return {
      cornerA: { x: Number(coordMatches[0][1]), y: Number(coordMatches[0][2]), z: Number(coordMatches[0][3]) },
      cornerB: { x: Number(coordMatches[1][1]), y: Number(coordMatches[1][2]), z: Number(coordMatches[1][3]) },
      dimension,
      label: '家',
    };
  }
  const radiusMatch = /(?:半径|水平(?:范围|半径)?)\s*(\d+)\s*格?/.exec(clean);
  const upMatch = /(?:向上|往上|楼上|高)\s*(\d+)\s*格?/.exec(clean);
  const downMatch = /(?:向下|往下|地下)\s*(\d+)\s*格?/.exec(clean);
  return {
    center: fallbackCenter,
    ...(radiusMatch ? { radius: Number(radiusMatch[1]) } : {}),
    ...(upMatch ? { up: Number(upMatch[1]) } : {}),
    ...(downMatch ? { down: Number(downMatch[1]) } : {}),
    dimension,
    label: '家',
  };
}

export function formatFacilityProposalRecap(label: string, purpose: PublicFacilityPurpose): string {
  const purposeLabel =
    purpose === 'furnace' || purpose === 'smelt'
      ? '熔炼'
      : purpose === 'storage' || purpose === 'dropoff'
        ? '公用存取/收货'
        : purpose === 'craft' || purpose === 'crafting_table'
          ? '合成'
          : purpose;
  return `公用设施提议（${label}）：按指定位置放行${purposeLabel}用途，不改变本机禁令或区内其他容器限制。请主人回复确认或取消。`;
}

export function formatPrivateChestProposalRecap(label: string, hasPartner: boolean): string {
  const scopeLabel = hasPartner ? '该双箱（两侧视为同一容器）' : '该箱子';
  return `私人箱子提议（${label}）：将${scopeLabel}设为私人箱子，禁止打开、查看、取放和快速转移，优先于公用许可。请主人回复确认或取消。`;
}

/**
 * Persists owner-confirmed world protection zones, public facilities, and private chests per `(worldKey, dimension)`.
 * Strictly isolated from local `~/.gemini-ovo/profiles.json`.
 */
export interface WorldProtectionLoadStatus {
  status: 'unloaded' | 'loading' | 'loaded' | 'error';
  reason: string | null;
}

export interface WorldProtectionFsOps {
  mkdir: typeof mkdir;
  readFile: typeof readFile;
  rename: typeof rename;
  unlink: typeof unlink;
  writeFile: typeof writeFile;
}

export interface WorldProtectionFlushResult {
  ok: boolean;
  errors: Array<{ worldKey: string; reason: string }>;
}

function parseWorldProtectionFileDoc(raw: string, expectedWorldKey: string): WorldProtectionFileDoc {
  const parsedRaw: unknown = JSON.parse(raw);
  const parsed = asRecord(parsedRaw);
  if (!parsed || Array.isArray(parsedRaw)) {
    throw new Error('World protection file root must be a JSON object.');
  }
  if (parsed.schemaVersion !== undefined) {
    if (
      typeof parsed.schemaVersion !== 'number' ||
      !Number.isSafeInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 1 ||
      parsed.schemaVersion > WORLD_PROTECTION_SCHEMA_VERSION
    ) {
      throw new Error(`Unsupported world protection schemaVersion: ${String(parsed.schemaVersion)}`);
    }
  }
  if (parsed.worldKey !== undefined) {
    if (typeof parsed.worldKey !== 'string' || parsed.worldKey.trim() !== expectedWorldKey) {
      throw new Error(`World protection worldKey mismatch: expected "${expectedWorldKey}".`);
    }
  }
  if (parsed.updatedAt !== undefined) {
    if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) {
      throw new Error('World protection updatedAt must be a finite number.');
    }
  }
  if (parsed.zones !== undefined && !Array.isArray(parsed.zones)) {
    throw new Error('World protection "zones" must be an array.');
  }
  if (parsed.facilities !== undefined && !Array.isArray(parsed.facilities)) {
    throw new Error('World protection "facilities" must be an array.');
  }
  if (parsed.privateChests !== undefined && !Array.isArray(parsed.privateChests)) {
    throw new Error('World protection "privateChests" must be an array.');
  }

  const zones: WorldProtectionZone[] = [];
  for (const item of parsed.zones ?? []) {
    const rec = asRecord(item);
    if (!rec || Array.isArray(item)) {
      throw new Error('World protection zone entry must be an object.');
    }
    if (rec.worldKey !== expectedWorldKey) {
      throw new Error('World protection zone entry worldKey mismatch.');
    }
    if (rec.center !== undefined && rec.center !== null && !toIntPoint(rec.center)) {
      throw new Error('World protection zone center must be an integer coordinate.');
    }
    if (rec.label !== undefined && typeof rec.label !== 'string') {
      throw new Error('World protection zone label must be a string.');
    }
    zones.push(normalizeWorldProtectionZone(rec as WorldProtectionZoneInput));
  }

  const facilities: PublicFacilityRule[] = [];
  for (const item of parsed.facilities ?? []) {
    const rec = asRecord(item);
    if (!rec || Array.isArray(item)) {
      throw new Error('World protection facility entry must be an object.');
    }
    if (rec.worldKey !== expectedWorldKey) {
      throw new Error('World protection facility entry worldKey mismatch.');
    }
    if (rec.partnerPos !== undefined && rec.partnerPos !== null && !toIntPoint(rec.partnerPos)) {
      throw new Error('World protection facility partnerPos must be an integer coordinate.');
    }
    if (rec.label !== undefined && typeof rec.label !== 'string') {
      throw new Error('World protection facility label must be a string.');
    }
    facilities.push(normalizePublicFacilityRule(rec as PublicFacilityRuleInput));
  }

  const privateChests: PrivateChestRule[] = [];
  for (const item of parsed.privateChests ?? []) {
    const rec = asRecord(item);
    if (!rec || Array.isArray(item)) {
      throw new Error('World protection privateChest entry must be an object.');
    }
    if (rec.worldKey !== expectedWorldKey) {
      throw new Error('World protection privateChest entry worldKey mismatch.');
    }
    if (rec.partnerPos !== undefined && rec.partnerPos !== null && !toIntPoint(rec.partnerPos)) {
      throw new Error('World protection privateChest partnerPos must be an integer coordinate.');
    }
    if (rec.label !== undefined && typeof rec.label !== 'string') {
      throw new Error('World protection privateChest label must be a string.');
    }
    privateChests.push(normalizePrivateChestRule(rec as PrivateChestRuleInput));
  }

  return {
    schemaVersion: WORLD_PROTECTION_SCHEMA_VERSION,
    worldKey: expectedWorldKey,
    updatedAt: parsed.updatedAt ?? Date.now(),
    zones,
    facilities,
    privateChests,
  };
}

function upsertFacilityInList(list: PublicFacilityRule[], facility: PublicFacilityRule): void {
  const idx = list.findIndex((f) => f.id === facility.id);
  if (idx >= 0) list[idx] = facility;
  else list.push(facility);
}

export class WorldProtectionStore {
  readonly dir: string | null;
  private readonly fsOps: WorldProtectionFsOps;
  private readonly docs = new Map<string, WorldProtectionFileDoc>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private readonly loadStates = new Map<string, WorldProtectionLoadStatus>();
  private readonly loadingPromises = new Map<string, Promise<WorldProtectionZone[]>>();
  private readonly pendingFlushErrors: Array<{ worldKey: string; reason: string }> = [];
  private facilityMutationSeq = 0;
  private readonly latestFacilitySeq = new Map<string, number>();

  constructor({ dir, fsOps }: { dir?: string | null; fsOps?: Partial<WorldProtectionFsOps> } = {}) {
    this.dir = dir === null
      ? null
      : (typeof dir === 'string' && dir.trim() ? join(dir.trim(), 'protections') : defaultProtectionDir());
    this.fsOps = {
      mkdir: fsOps?.mkdir ?? mkdir,
      readFile: fsOps?.readFile ?? readFile,
      rename: fsOps?.rename ?? rename,
      unlink: fsOps?.unlink ?? unlink,
      writeFile: fsOps?.writeFile ?? writeFile,
    };
  }

  private filePath(worldKey: string): string | null {
    return this.dir ? join(this.dir, safeFileName(worldKey)) : null;
  }

  isDiskBacked(worldKey: string): boolean {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    return Boolean(clean && this.filePath(clean) !== null);
  }

  private assertWritable(clean: string): void {
    if (!clean) {
      throw new ContractError(E.BAD_ARGUMENT, 'World protection operations require a non-empty worldKey.');
    }
    if (this.filePath(clean) !== null && this.loadStates.get(clean)?.status !== 'loaded') {
      const current = this.getWorldLoadStatus(clean);
      throw new ContractError(
        E.POLICY_DENIED,
        `Cannot mutate world protection rules for "${clean}" while status is "${current.status}"${current.reason ? ` (${current.reason})` : ''}.`,
      );
    }
  }

  private ensureDoc(worldKey: string): WorldProtectionFileDoc {
    let doc = this.docs.get(worldKey);
    if (!doc) {
      doc = {
        schemaVersion: WORLD_PROTECTION_SCHEMA_VERSION,
        worldKey,
        updatedAt: Date.now(),
        zones: [],
        facilities: [],
        privateChests: [],
      };
      this.docs.set(worldKey, doc);
    }
    return doc;
  }

  getWorldLoadStatus(worldKey: string): WorldProtectionLoadStatus {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    if (!clean || !this.dir) return { status: 'loaded', reason: null };
    if (this.loadingPromises.has(clean)) return { status: 'loading', reason: 'loading' };
    const recorded = this.loadStates.get(clean);
    if (recorded) return { ...recorded };
    if (this.docs.has(clean)) return { status: 'loaded', reason: null };
    return { status: 'unloaded', reason: 'not_loaded' };
  }

  async loadWorld(worldKey: string): Promise<WorldProtectionZone[]> {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    if (!clean) return [];
    const existing = this.docs.get(clean);
    if (existing && this.loadStates.get(clean)?.status !== 'error') {
      this.loadStates.set(clean, { status: 'loaded', reason: null });
      return this.listZones(clean);
    }
    const inFlight = this.loadingPromises.get(clean);
    if (inFlight) return inFlight;
    const p = this.filePath(clean);
    if (!p) {
      this.ensureDoc(clean);
      this.loadStates.set(clean, { status: 'loaded', reason: null });
      return this.listZones(clean);
    }
    this.loadStates.set(clean, { status: 'loading', reason: 'loading' });
    const promise = (async () => {
      try {
        const raw = await this.fsOps.readFile(p, 'utf8');
        const validated = parseWorldProtectionFileDoc(raw, clean);
        this.docs.set(clean, validated);
        this.loadStates.set(clean, { status: 'loaded', reason: null });
      } catch (err: unknown) {
        const code = asRecord(err)?.code;
        if (code === 'ENOENT') {
          this.ensureDoc(clean);
          this.loadStates.set(clean, { status: 'loaded', reason: null });
        } else {
          this.docs.delete(clean);
          const msg = err instanceof Error ? err.message : String(err);
          this.loadStates.set(clean, { status: 'error', reason: msg || 'protection_read_error' });
        }
      }
      return this.listZones(clean);
    })();
    this.loadingPromises.set(clean, promise);
    try {
      return await promise;
    } finally {
      if (this.loadingPromises.get(clean) === promise) this.loadingPromises.delete(clean);
    }
  }

  listZones(worldKey: string, { dimension = null }: { dimension?: string | null } = {}): WorldProtectionZone[] {
    const doc = this.docs.get(worldKey);
    if (!doc) return [];
    return doc.zones
      .filter((z) => z.worldKey === worldKey && (!dimension || z.dimension === dimension))
      .map((z) => ({
        ...z,
        min: { ...z.min },
        max: { ...z.max },
        ...(z.center ? { center: { ...z.center } } : {}),
      }));
  }

  listFacilities(worldKey: string, { dimension = null }: { dimension?: string | null } = {}): PublicFacilityRule[] {
    const doc = this.docs.get(worldKey);
    if (!doc) return [];
    return doc.facilities
      .filter((f) => f.worldKey === worldKey && (!dimension || f.dimension === dimension))
      .map((f) => ({
        ...f,
        pos: { ...f.pos },
        ...(f.partnerPos ? { partnerPos: { ...f.partnerPos } } : {}),
      }));
  }

  listPrivateChests(worldKey: string, { dimension = null }: { dimension?: string | null } = {}): PrivateChestRule[] {
    const doc = this.docs.get(worldKey);
    if (!doc) return [];
    return doc.privateChests
      .filter((c) => c.worldKey === worldKey && (!dimension || c.dimension === dimension))
      .map((c) => ({
        ...c,
        pos: { ...c.pos },
        ...(c.partnerPos ? { partnerPos: { ...c.partnerPos } } : {}),
      }));
  }

  upsertZoneSync(worldKey: string, zoneInput: WorldProtectionZoneInput): { zone: WorldProtectionZone; persist: Promise<void> } {
    return this.upsertZoneWithFacilitiesSync(worldKey, zoneInput, []);
  }

  upsertZoneWithFacilitiesSync(
    worldKey: string,
    zoneInput: WorldProtectionZoneInput,
    facilityInputs: readonly PublicFacilityRuleInput[] = [],
  ): { zone: WorldProtectionZone; facilities: PublicFacilityRule[]; persist: Promise<void> } {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    this.assertWritable(clean);
    const zone = normalizeWorldProtectionZone({ ...zoneInput, worldKey: clean });
    const facilities = facilityInputs.map((f) => normalizePublicFacilityRule({ ...f, worldKey: clean, zoneId: zone.id }));
    const doc = this.ensureDoc(clean);
    if (this.filePath(clean) === null) {
      this.loadStates.set(clean, { status: 'loaded', reason: null });
    }
    const idx = doc.zones.findIndex((z) => z.id === zone.id);
    if (idx >= 0) doc.zones[idx] = zone;
    else doc.zones.push(zone);
    doc.updatedAt = Date.now();
    const rollbackEntries = facilities.map((fac) => {
      const seq = ++this.facilityMutationSeq;
      this.latestFacilitySeq.set(`${clean}::${fac.id}`, seq);
      const prev = doc.facilities.find((f) => f.id === fac.id);
      const prevCopy = prev
        ? { ...prev, pos: { ...prev.pos }, ...(prev.partnerPos ? { partnerPos: { ...prev.partnerPos } } : {}) }
        : null;
      upsertFacilityInList(doc.facilities, fac);
      return { id: fac.id, seq, prev: prevCopy };
    });
    if (this.filePath(clean) === null) {
      this.loadStates.set(clean, { status: 'loaded', reason: null });
    }
    const persist = this.persistDoc(clean, doc, rollbackEntries);
    return {
      zone: {
        ...zone,
        min: { ...zone.min },
        max: { ...zone.max },
        ...(zone.center ? { center: { ...zone.center } } : {}),
      },
      facilities: facilities.map((f) => ({
        ...f,
        pos: { ...f.pos },
        ...(f.partnerPos ? { partnerPos: { ...f.partnerPos } } : {}),
      })),
      persist,
    };
  }

  async upsertZone(worldKey: string, zoneInput: WorldProtectionZoneInput): Promise<WorldProtectionZone> {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    await this.loadWorld(clean);
    const { zone, persist } = this.upsertZoneSync(clean, zoneInput);
    await persist;
    return zone;
  }

  upsertFacilitySync(worldKey: string, facilityInput: PublicFacilityRuleInput): { facility: PublicFacilityRule; persist: Promise<void> } {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    this.assertWritable(clean);
    const facility = normalizePublicFacilityRule({ ...facilityInput, worldKey: clean });
    const doc = this.ensureDoc(clean);
    const seq = ++this.facilityMutationSeq;
    this.latestFacilitySeq.set(`${clean}::${facility.id}`, seq);
    const prev = doc.facilities.find((f) => f.id === facility.id);
    const prevCopy = prev
      ? { ...prev, pos: { ...prev.pos }, ...(prev.partnerPos ? { partnerPos: { ...prev.partnerPos } } : {}) }
      : null;
    upsertFacilityInList(doc.facilities, facility);
    if (this.filePath(clean) === null) {
      this.loadStates.set(clean, { status: 'loaded', reason: null });
    }
    doc.updatedAt = Date.now();
    const persist = this.persistDoc(clean, doc, [{ id: facility.id, seq, prev: prevCopy }]);
    return {
      facility: {
        ...facility,
        pos: { ...facility.pos },
        ...(facility.partnerPos ? { partnerPos: { ...facility.partnerPos } } : {}),
      },
      persist,
    };
  }

  upsertPrivateChestSync(worldKey: string, chestInput: PrivateChestRuleInput): { chest: PrivateChestRule; persist: Promise<void> } {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : '';
    this.assertWritable(clean);
    const chest = normalizePrivateChestRule({ ...chestInput, worldKey: clean });
    const doc = this.ensureDoc(clean);
    if (this.filePath(clean) === null) {
      this.loadStates.set(clean, { status: 'loaded', reason: null });
    }
    const idx = doc.privateChests.findIndex((c) => c.id === chest.id);
    if (idx >= 0) doc.privateChests[idx] = chest;
    else doc.privateChests.push(chest);
    doc.updatedAt = Date.now();
    const persist = this.persistDoc(clean, doc);
    return {
      chest: {
        ...chest,
        pos: { ...chest.pos },
        ...(chest.partnerPos ? { partnerPos: { ...chest.partnerPos } } : {}),
      },
      persist,
    };
  }

  private persistDoc(
    worldKey: string,
    doc: WorldProtectionFileDoc,
    facilityRollbacks: ReadonlyArray<{ id: string; seq: number; prev: PublicFacilityRule | null }> = [],
  ): Promise<void> {
    const filePath = this.filePath(worldKey);
    if (!filePath) return Promise.resolve();
    const prev = this.writeChains.get(worldKey) ?? Promise.resolve();
    const next = prev
      .catch(() => { /* continue persistence chain after prior write failure */ })
      .then(async () => {
        const payload: UnknownRecord = {
          schemaVersion: WORLD_PROTECTION_SCHEMA_VERSION,
          worldKey: doc.worldKey,
          updatedAt: doc.updatedAt,
          zones: doc.zones.map((z) => ({
            ...z,
            min: { ...z.min },
            max: { ...z.max },
            ...(z.center ? { center: { ...z.center } } : {}),
          })),
          facilities: doc.facilities.map((f) => ({
            ...f,
            pos: { ...f.pos },
            ...(f.partnerPos ? { partnerPos: { ...f.partnerPos } } : {}),
          })),
          privateChests: doc.privateChests.map((c) => ({
            ...c,
            pos: { ...c.pos },
            ...(c.partnerPos ? { partnerPos: { ...c.partnerPos } } : {}),
          })),
        };
        try {
          await this.fsOps.mkdir(dirname(filePath), { recursive: true });
          const tmp = `${filePath}.${process.pid}.${Date.now()}.${++protectionTmpWriteSeq}.tmp`;
          await this.fsOps.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
          try {
            await this.fsOps.rename(tmp, filePath);
          } catch (err) {
            await this.fsOps.unlink(tmp).catch(() => { /* ignore cleanup error after failed atomic rename */ });
            throw err;
          }
        } catch (err: unknown) {
          for (const rb of facilityRollbacks) {
            if (this.latestFacilitySeq.get(`${worldKey}::${rb.id}`) !== rb.seq) continue;
            const idx = doc.facilities.findIndex((f) => f.id === rb.id);
            if (rb.prev) {
              if (idx >= 0) doc.facilities[idx] = rb.prev;
              else doc.facilities.push(rb.prev);
            } else if (idx >= 0) {
              doc.facilities.splice(idx, 1);
            }
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.pendingFlushErrors.push({ worldKey, reason: msg || 'protection_write_error' });
          throw err;
        }
      });
    this.writeChains.set(worldKey, next);
    return next;
  }

  async flush(): Promise<WorldProtectionFlushResult> {
    await Promise.allSettled([...this.writeChains.values()]);
    const errors = this.pendingFlushErrors.splice(0, this.pendingFlushErrors.length);
    return { ok: errors.length === 0, errors };
  }
}
