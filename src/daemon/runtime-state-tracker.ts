import { isHighValueDrop } from '../contracts/index.js';
import { asRecord, isRecord, type UnknownRecord } from './types.js';

export interface NearbyDistanceMemory {
  dir: string;
  dist: number;
  dy: number;
}

export interface ExtractedPose {
  dimension: string | null;
  x: number;
  y: number;
  z: number;
  floorY: number | null;
  yaw: number | null;
  pitch: number | null;
}

export interface RuntimeRenderMeta {
  epoch: number;
  rev: number;
  baseRev: number | null;
  anchorRev: number;
  isDelta: boolean;
  fullReason: string | null;
  keepalive?: boolean;
}

export interface RuntimeRenderStats {
  rawChars: number;
  projectedChars: number;
  fullChars: number;
  emittedChars: number;
  savedChars: number;
  fullReason: string | null;
  keepalive?: boolean;
}

const fields = ['position', 'vitals', 'equipment', 'inventory', 'effects', 'env', 'nearby', 'active_job', 'turn'] as const;
const LEGACY_TAGS: Record<string, string> = { position: 'position', vitals: 'vitals', equipment: 'equipment', inventory: 'inventory', effects: 'effects', env: 'env', nearby: 'nearby', active_job: 'active_job', turn: 'turn' };
const COMPACT_KEYS: Record<string, string> = { position: 'p', vitals: 'v', equipment: 'eq', inventory: 'i', effects: 'e', env: 'w', nearby: 'n', active_job: 'j', turn: 't' };
const EQUIP_SLOTS: ReadonlyArray<readonly [string, string]> = [['hand', 'h'], ['offhand', 'o'], ['head', 'hd'], ['torso', 't'], ['legs', 'l'], ['feet', 'f']];
const r1 = (n: number): number => (Number.isFinite(n) ? Number(n.toFixed(1)) : n);
function stable(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const xml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const tag = (field: string, json: string): string => '<' + field + '>' + xml(json) + '</' + field + '>';
const hostile = new Set(('blaze cave_spider creeper drowned elder_guardian ender_dragon enderman endermite evoker ghast guardian ' +
  'hoglin husk magma_cube phantom piglin_brute pillager ravager shulker silverfish skeleton slime spider stray ' +
  'vex vindicator warden witch wither wither_skeleton zoglin zombie zombie_villager').split(' '));
const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function isAdjacentDir(a: string, b: string): boolean {
  if (a === b) return true;
  const ia = dirs.indexOf(a);
  const ib = dirs.indexOf(b);
  if (ia < 0 || ib < 0) return false;
  const diff = Math.abs(ia - ib);
  return diff <= 1 || diff === dirs.length - 1;
}
function stabilizeNearbyPose(
  entryRank: number,
  distance: number,
  dir: string,
  dy: number,
  last: NearbyDistanceMemory | undefined,
): NearbyDistanceMemory {
  if (distance > 2 && last) {
    const isHostileLike = entryRank <= 1;
    const distTol = isHostileLike ? (distance > 6 ? 2.0 : 1.5) : (distance > 6 ? 3.0 : 2.0);
    const dyOk = isHostileLike
      ? (distance > 6 ? Math.abs(dy - last.dy) <= 1 : dy === last.dy)
      : (distance > 4 ? Math.abs(dy - last.dy) <= 1 : dy === last.dy);
    const dirOk = !isHostileLike && distance > 6 ? isAdjacentDir(dir, last.dir) : dir === last.dir;
    if (dirOk && dyOk && Math.abs(distance - last.dist) < distTol) {
      return { dir: last.dir, dist: last.dist, dy: last.dy };
    }
  }
  return { dir, dist: Math.round(distance), dy };
}
const cleanDropItem = (e: UnknownRecord): string | null =>
  typeof e.item === 'string' && e.item.length > 0 ? e.item.replace(/^minecraft:/, '') : null;
const rank = (e: UnknownRecord, dropItem: string | null): number =>
  e.related === true
    ? 0
    : e.type === 'hostile' || (typeof e.name === 'string' && hostile.has(e.name))
      ? 1
      : e.type === 'player'
        ? 2
        : dropItem && isHighValueDrop(dropItem)
          ? 3
          : 4;

interface FocusNearbyItem {
  e: UnknownRecord;
  dropItem: string | null;
  dropCount: number;
  rank: number;
  distance: number;
  x: number;
  y: number;
  z: number;
}

interface CompactShownEntry {
  rank: number;
  n: string;
  d: number;
  dir: string;
  tuple: Array<string | number>;
}

interface LegacyShownEntry {
  rank: number;
  name: string;
  type: unknown;
  dir: string;
  dist: number;
  dy?: number;
  related?: true;
}

function nearbyProjection(
  entries: unknown,
  pos: unknown,
  previous: Map<string, NearbyDistanceMemory>,
  compact = false,
): { value: unknown; memory: Map<string, NearbyDistanceMemory> } {
  if (!Array.isArray(entries)) return { value: entries, memory: new Map<string, NearbyDistanceMemory>() };
  const posRec = asRecord(pos);
  const px = typeof posRec?.x === 'number' ? posRec.x : Number.NaN;
  const py = typeof posRec?.y === 'number' ? posRec.y : Number.NaN;
  const pz = typeof posRec?.z === 'number' ? posRec.z : Number.NaN;
  const literals: unknown[] = [];
  const focus: FocusNearbyItem[] = [];
  const counts = new Map<string, number>();
  const memory = new Map<string, NearbyDistanceMemory>();
  const instances = new Map<string, number>();
  for (const e of entries) {
    if (!isRecord(e)) {
      literals.push(e);
      continue;
    }
    const ePos = asRecord(e.pos);
    const x = (typeof ePos?.x === 'number' ? ePos.x : Number.NaN) - px;
    const y = (typeof ePos?.y === 'number' ? ePos.y : Number.NaN) - py;
    const z = (typeof ePos?.z === 'number' ? ePos.z : Number.NaN) - pz;
    const distance = Math.hypot(x, y, z);
    const dropItem = cleanDropItem(e);
    const dropCount = dropItem && typeof e.count === 'number' && Number.isFinite(e.count) && e.count > 0 ? Math.round(e.count) : 1;
    const fallbackDist = typeof e.distance === 'number' ? e.distance : 0;
    focus.push({ e, dropItem, dropCount, rank: rank(e, dropItem), distance: Number.isFinite(distance) ? distance : fallbackDist, x, y, z });
  }
  focus.sort((a, b) => a.rank - b.rank || a.distance - b.distance);
  const shownCompact: CompactShownEntry[] = [];
  const shownLegacy: LegacyShownEntry[] = [];
  let promotedDrops = 0;
  for (const { e, dropItem, dropCount, rank: entryRank, distance, x, y, z } of focus) {
    const shownLen = compact ? shownCompact.length : shownLegacy.length;
    if (entryRank === 3 && dropItem) {
      if (promotedDrops >= 3 || shownLen >= 8) {
        counts.set(dropItem, (counts.get(dropItem) ?? 0) + dropCount);
        continue;
      }
      promotedDrops++;
      const label = dropCount > 1 ? `drop:${dropItem}×${dropCount}` : `drop:${dropItem}`;
      const rawDir = dirs[(Math.round(Math.atan2(x, -z) * 4 / Math.PI) + 8) % 8];
      const rawDy = Math.round(y) || 0;
      const ordinal = instances.get(label) ?? 0;
      instances.set(label, ordinal + 1);
      const key = JSON.stringify(e.id !== undefined ? [e.id] : [label, 'drop', ordinal]);
      const stabilized = stabilizeNearbyPose(entryRank, distance, rawDir, rawDy, previous.get(key));
      const { dir, dist, dy } = stabilized;
      memory.set(key, stabilized);
      if (compact) {
        const tuple: Array<string | number> = [label, dir, dist];
        if (dy) tuple.push('dy:' + dy);
        shownCompact.push({ rank: entryRank, n: label, d: dist, dir, tuple });
      } else {
        shownLegacy.push({ rank: entryRank, name: label, type: 'drop', dir, dist, ...(dy ? { dy } : {}) });
      }
      continue;
    }
    const name = typeof e.name === 'string' ? e.name : (typeof e.type === 'string' ? e.type : 'other');
    if (entryRank === 4 || shownLen === 8) {
      if (dropItem) {
        counts.set(dropItem, (counts.get(dropItem) ?? 0) + dropCount);
      } else {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      continue;
    }
    const rawDir = dirs[(Math.round(Math.atan2(x, -z) * 4 / Math.PI) + 8) % 8];
    const rawDy = Math.round(y) || 0;
    const ordinal = instances.get(name) ?? 0;
    instances.set(name, ordinal + 1);
    const key = JSON.stringify(e.id !== undefined ? [e.id] : [name, e.type, ordinal]);
    const stabilized = stabilizeNearbyPose(entryRank, distance, rawDir, rawDy, previous.get(key));
    const { dir, dist, dy } = stabilized;
    memory.set(key, stabilized);
    if (compact) {
      const tuple: Array<string | number> = [name, dir, dist];
      if (typeof e.type === 'string' && e.type && e.type !== 'mob') tuple.push(e.type);
      if (dy) tuple.push('dy:' + dy);
      if (e.related === true) tuple.push('rel');
      shownCompact.push({ rank: entryRank, n: name, d: dist, dir, tuple });
    } else {
      shownLegacy.push({ rank: entryRank, name, type: e.type, dir, dist, ...(dy ? { dy } : {}), ...(e.related === true ? { related: true as const } : {}) });
    }
  }
  if (compact) {
    shownCompact.sort((a, b) => a.rank - b.rank || a.d - b.d || a.n.localeCompare(b.n) || String(a.dir).localeCompare(String(b.dir)));
    const value: unknown[] = [...literals, ...shownCompact.map((s) => s.tuple)];
    if (counts.size) value.push({ sum: [...counts.keys()].sort().map((k) => k + '×' + counts.get(k)).join(',') });
    return { value, memory };
  }
  shownLegacy.sort((a, b) => a.rank - b.rank || a.dist - b.dist || a.name.localeCompare(b.name) || String(a.dir).localeCompare(String(b.dir)));
  const value: unknown[] = [...literals, ...shownLegacy.map(({ rank: _rank, ...rest }) => rest)];
  if (counts.size) value.push({ summary: [...counts.keys()].sort().map((k) => k + '×' + counts.get(k)).join(',') });
  return { value, memory };
}

function effectsProjection(value: unknown): unknown {
  const bucket = (e: unknown): unknown => {
    if (!isRecord(e)) return e;
    return typeof e.duration === 'number' && e.duration > 100
      ? { ...e, duration: Math.ceil(e.duration / 100) * 100 }
      : e;
  };
  if (Array.isArray(value)) {
    return value.map(bucket).sort((a, b) => {
      const aid = isRecord(a) ? a.id : undefined;
      const bid = isRecord(b) ? b.id : undefined;
      return String(aid).localeCompare(String(bid));
    });
  }
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, e]) => [k, bucket(e)]));
  return value;
}

function compactPositionProjection(position: unknown): unknown {
  if (position === null || position === undefined) return null;
  if (!isRecord(position)) return position;
  const coords = isRecord(position.pos) ? position.pos : position;
  const x = typeof coords.x === 'number' ? coords.x : 0;
  const z = typeof coords.z === 'number' ? coords.z : 0;
  const arr: Array<string | number> = typeof coords.y === 'number' && Number.isFinite(coords.y)
    ? [r1(x), r1(coords.y), r1(z)]
    : [r1(x), r1(z)];
  if (typeof position.dimension === 'string' && position.dimension) arr.unshift(position.dimension);
  return arr;
}

function compactVitalsProjection(vitals: unknown): unknown {
  if (vitals === null || vitals === undefined) return null;
  if (!isRecord(vitals)) return vitals;
  const out: UnknownRecord = {};
  if (vitals.health !== undefined) out.hp = typeof vitals.health === 'number' ? r1(vitals.health) : vitals.health;
  if (vitals.food !== undefined) out.food = typeof vitals.food === 'number' ? r1(vitals.food) : vitals.food;
  for (const [k, v] of Object.entries(vitals)) {
    if (k !== 'health' && k !== 'food') out[k] = v;
  }
  return out;
}

function compactEquipmentProjection(equipment: unknown): UnknownRecord {
  if (!isRecord(equipment)) return {};
  const out: UnknownRecord = {};
  for (const [src, dst] of EQUIP_SLOTS) {
    const v = equipment[src] ?? equipment[dst] ?? null;
    if (v != null && v !== '') out[dst] = v;
  }
  return out;
}

function compactTurnProjection(turn: unknown): UnknownRecord | null {
  if (!isRecord(turn)) return null;
  const out: UnknownRecord = {};
  if (turn.phase) out.ph = turn.phase;
  if (turn.intent) out.in = turn.intent;
  if (turn.reason) out.rs = turn.reason;
  if (typeof turn.queue_len === 'number' && Number.isSafeInteger(turn.queue_len) && turn.queue_len > 0) out.q = turn.queue_len;
  if (turn.queue_paused) out.qp = true;
  if (turn.trigger) out.tr = turn.trigger;
  return Object.keys(out).length ? out : null;
}

function objectSlotDelta(from: string, to: string): unknown {
  const prev: unknown = JSON.parse(from);
  const next: unknown = JSON.parse(to);
  if (!isRecord(prev) || !isRecord(next)) {
    return next;
  }
  const diff: UnknownRecord = Object.create(null);
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (stable(prev[k]) === stable(next[k])) continue;
    diff[k] = next[k] ?? null;
  }
  return diff;
}

function extractProjectedDimension(posJson: string, compact: boolean): string | null {
  const p: unknown = JSON.parse(posJson);
  if (!p) return null;
  if (compact) return Array.isArray(p) && typeof p[0] === 'string' ? p[0] : null;
  return isRecord(p) && typeof p.dimension === 'string' ? p.dimension : null;
}

function hostileSignature(nearbyVal: unknown): string {
  if (!Array.isArray(nearbyVal)) return '[]';
  const hostiles = nearbyVal.filter((entry: unknown) => {
    if (Array.isArray(entry)) {
      const name = entry[0];
      return (typeof name === 'string' && hostile.has(name)) || entry.includes('hostile');
    }
    if (isRecord(entry) && !('sum' in entry) && !('summary' in entry)) {
      return entry.type === 'hostile' || (typeof entry.name === 'string' && hostile.has(entry.name));
    }
    return false;
  });
  return stable(hostiles);
}

function hasCriticalChange(baseline: Record<string, string>, snapshot: Record<string, string>, projected: UnknownRecord, compact: boolean): boolean {
  if (snapshot.vitals !== baseline.vitals) return true;
  if (snapshot.effects !== baseline.effects) return true;
  if (snapshot.equipment !== baseline.equipment) return true;
  if (snapshot.active_job !== baseline.active_job) return true;
  if (snapshot.turn !== baseline.turn) return true;
  if (extractProjectedDimension(baseline.position, compact) !== extractProjectedDimension(snapshot.position, compact)) {
    return true;
  }
  if (hostileSignature(JSON.parse(baseline.nearby)) !== hostileSignature(projected.nearby)) {
    return true;
  }
  return false;
}

function isEmptyCompactValue(field: string, value: unknown): boolean {
  if (field === 'position' || field === 'vitals' || field === 'env' || field === 'active_job' || field === 'turn') return value === null || value === undefined;
  if (field === 'inventory' || field === 'equipment') return !value || (isRecord(value) && Object.keys(value).length === 0);
  if (field === 'effects') return !value || (Array.isArray(value) ? value.length === 0 : isRecord(value) && Object.keys(value).length === 0);
  if (field === 'nearby') return !value || (Array.isArray(value) && value.length === 0);
  return false;
}

function itemDelta(field: string, from: string, to: string, unwrap = false): string {
  const prevRaw: unknown = JSON.parse(from);
  const nextRaw: unknown = JSON.parse(to);
  if (!prevRaw || !nextRaw || typeof prevRaw !== 'object' || typeof nextRaw !== 'object') return to;
  let prevRec: UnknownRecord;
  let nextRec: UnknownRecord;
  if (field === 'effects' && Array.isArray(prevRaw) && Array.isArray(nextRaw)) {
    if ([...prevRaw, ...nextRaw].some((e) => !isRecord(e) || e.id == null)) return to;
    const byId = (a: unknown[]): UnknownRecord =>
      Object.fromEntries(a.map((e) => [String((e as UnknownRecord).id), e]));
    prevRec = byId(prevRaw);
    nextRec = byId(nextRaw);
  } else if (isRecord(prevRaw) && isRecord(nextRaw)) {
    prevRec = prevRaw;
    nextRec = nextRaw;
  } else {
    return to;
  }
  const diff: UnknownRecord = Object.create(null);
  for (const k of new Set([...Object.keys(prevRec), ...Object.keys(nextRec)])) {
    if (stable(prevRec[k]) === stable(nextRec[k])) continue;
    if (field === 'inventory') {
      const n = typeof nextRec[k] === 'number' ? nextRec[k] : 0;
      const p = typeof prevRec[k] === 'number' ? prevRec[k] : 0;
      const delta = n - p;
      diff[k] = (delta >= 0 ? '+' : '') + delta + '(' + n + ')';
    } else {
      diff[k] = nextRec[k] ?? null;
    }
  }
  const json = stable(unwrap ? diff : { $d: diff });
  return json.length < to.length ? json : to;
}

const POSE_DEADBAND_BLOCKS = 0.6;
const POSE_DEADBAND_RAD = (15 * Math.PI) / 180;

function extractPose(position: unknown): ExtractedPose | null {
  if (!isRecord(position)) return null;
  const coords = isRecord(position.pos) ? position.pos : position;
  const x = typeof coords.x === 'number' && Number.isFinite(coords.x) ? coords.x : null;
  const y = typeof coords.y === 'number' && Number.isFinite(coords.y) ? coords.y : null;
  const z = typeof coords.z === 'number' && Number.isFinite(coords.z) ? coords.z : null;
  if (
    x === null &&
    y === null &&
    z === null &&
    position.dimension === undefined &&
    position.yaw === undefined &&
    position.pitch === undefined
  ) {
    return null;
  }
  return {
    dimension: typeof position.dimension === 'string' ? position.dimension : null,
    x: x ?? 0,
    y: y ?? 0,
    z: z ?? 0,
    floorY: y === null ? null : Math.floor(y),
    yaw: typeof position.yaw === 'number' && Number.isFinite(position.yaw) ? position.yaw : null,
    pitch: typeof position.pitch === 'number' && Number.isFinite(position.pitch) ? position.pitch : null,
  };
}

function yawDiff(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null || b === null) return Infinity;
  let d = Math.abs(a - b) % (2 * Math.PI);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d;
}

function pitchDiff(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null || b === null) return Infinity;
  return Math.abs(a - b);
}

function withinPoseDeadband(prev: ExtractedPose | null, next: ExtractedPose | null, ignoreAngles = false): boolean {
  if (!prev || !next) return false;
  if (prev.dimension !== next.dimension) return false;
  if (prev.floorY !== next.floorY) return false;
  if (Math.hypot(next.x - prev.x, next.z - prev.z) >= POSE_DEADBAND_BLOCKS) return false;
  if (!ignoreAngles) {
    if (yawDiff(next.yaw, prev.yaw) >= POSE_DEADBAND_RAD) return false;
    if (pitchDiff(next.pitch, prev.pitch) >= POSE_DEADBAND_RAD) return false;
  }
  return true;
}

export class RuntimeStateTracker {
  compact: boolean;
  autoAnchor: boolean;
  anchorInterval: number;
  rev: number;
  anchorRev: number;
  autoDeltaCount: number;
  history: Map<number, Record<string, string>>;
  projectedHistory: Map<number, Record<string, unknown>>;
  private _revCharStats: Map<number, { rawChars: number; fullChars: number }>;
  distances: Map<string, NearbyDistanceMemory>;
  publishedPose: ExtractedPose | null;
  publishedPosition: unknown;
  _lastCompact: boolean | undefined;
  lastRenderMeta: RuntimeRenderMeta | null;
  lastRenderStats?: RuntimeRenderStats;
  epoch?: number;
  offline?: boolean;

  constructor({ compact = false, autoAnchor = false, desktopCompact = false, anchorInterval = 24 }: { compact?: boolean; autoAnchor?: boolean; desktopCompact?: boolean; anchorInterval?: number } = {}) {
    this.compact = Boolean(compact || desktopCompact);
    this.autoAnchor = Boolean(autoAnchor || desktopCompact);
    this.anchorInterval = Number.isSafeInteger(anchorInterval) && anchorInterval >= 1 ? anchorInterval : 24;
    this.rev = 0;
    this.anchorRev = 0;
    this.autoDeltaCount = 0;
    this.history = new Map();
    this.projectedHistory = new Map();
    this._revCharStats = new Map();
    this.distances = new Map();
    this.publishedPose = null;
    this.publishedPosition = null;
    this._lastCompact = undefined;
    this.lastRenderMeta = null;
  }
  render(state: UnknownRecord, { epoch = 0, offline = false, stale = offline, forceFull = false, baseRev, gap = false,
    compact = this.compact, autoAnchor = this.autoAnchor, desktopCompact, explicitBaseRev = false, isAutoBase = false, keepalive = false }: {
    epoch?: number; offline?: boolean; stale?: boolean; forceFull?: boolean; baseRev?: number; gap?: boolean;
    compact?: boolean; autoAnchor?: boolean; desktopCompact?: boolean; explicitBaseRev?: boolean; isAutoBase?: boolean; keepalive?: boolean;
  } = {}): string {
    const useCompact = Boolean(desktopCompact ?? compact);
    const useAutoAnchor = Boolean(desktopCompact ?? autoAnchor);
    const modeChanged = this._lastCompact !== undefined && this._lastCompact !== useCompact;
    const reset = !this.rev ? 'initial' : epoch !== this.epoch ? 'epoch' : offline !== this.offline ? 'offline_change' : modeChanged ? 'mode_change' : null;
    this._lastCompact = useCompact;
    if (reset) {
      this.history.clear();
      this.projectedHistory.clear();
      this._revCharStats.clear();
      this.distances.clear();
      this.publishedPose = null;
      this.publishedPosition = null;
      this.anchorRev = 0;
      this.autoDeltaCount = 0;
    }
    const validBaseRev = typeof baseRev === 'number' && Number.isSafeInteger(baseRev) && baseRev >= 1 ? baseRev : null;
    const hasBaseRev = validBaseRev !== null;
    const baseline = !reset && !gap && !forceFull && validBaseRev !== null ? this.history.get(validBaseRev) : undefined;
    const baselineProjected = baseline && validBaseRev !== null ? this.projectedHistory.get(validBaseRev) : undefined;
    const last = this.history.get(this.rev);

    const nextPose = extractPose(state.position);
    let effectivePosition: unknown = state.position;
    let shouldUpdatePose = true;
    if (!reset && this.publishedPose && nextPose && withinPoseDeadband(this.publishedPose, nextPose, useCompact)) {
      effectivePosition = this.publishedPosition;
      shouldUpdatePose = false;
    }

    const effPosRec = asRecord(effectivePosition);
    const statePosRec = asRecord(state.position);
    const nearby = nearbyProjection(state.nearby, effPosRec?.pos ?? statePosRec?.pos, this.distances, useCompact);
    const projected: UnknownRecord = useCompact ? {
      position: compactPositionProjection(effectivePosition),
      vitals: compactVitalsProjection(state.vitals),
      equipment: compactEquipmentProjection(state.equipment),
      inventory: state.inventory ?? {},
      effects: effectsProjection(state.effects) ?? [],
      env: state.env ?? null,
      nearby: nearby.value ?? [],
      active_job: state.active_job ?? null,
      turn: compactTurnProjection(state.turn),
    } : { ...state, position: effectivePosition, equipment: state.equipment ?? null, env: state.env ?? null, nearby: nearby.value, effects: effectsProjection(state.effects), turn: state.turn ?? null };
    const snapshot = Object.fromEntries(fields.map((f) => [f, stable(projected[f])]));

    const isSlimKeepaliveCandidate = Boolean(
      useCompact &&
      keepalive === true &&
      !reset &&
      !gap &&
      !forceFull &&
      validBaseRev !== null &&
      baseline &&
      (explicitBaseRev || (isAutoBase && !(useAutoAnchor && this.anchorRev > 0 && validBaseRev < this.anchorRev)))
    );

    if (isSlimKeepaliveCandidate && validBaseRev !== null && baseline && !hasCriticalChange(baseline, snapshot, projected, useCompact)) {
      const emitted = '<runtime_state epoch="' + epoch + '" offline="' + !!offline + '" stale="' + !!stale + '" rev="' + validBaseRev + '" base_rev="' + validBaseRev + '"/>';
      const cached = this._revCharStats.get(validBaseRev);
      let fullChars = cached?.fullChars ?? 0;
      let rawChars = cached?.rawChars ?? 0;
      if (!cached) {
        const keepaliveFullHeader = '<runtime_state epoch="' + epoch + '" offline="' + !!offline + '" stale="' + !!stale + '" rev="' + validBaseRev + '"';
        const end = '</runtime_state>';
        let bodyChars = 2;
        let nonEmpty = 0;
        let rawBodyChars = 0;
        for (const f of fields) {
          const valJson = baseline[f];
          rawBodyChars += f.length * 2 + 5 + valJson.length;
          if (valJson !== 'null' && valJson !== '{}' && valJson !== '[]') {
            nonEmpty++;
            bodyChars += COMPACT_KEYS[f].length + 3 + valJson.length + (nonEmpty > 1 ? 1 : 0);
          }
        }
        fullChars = nonEmpty === 0 ? keepaliveFullHeader.length + 2 : keepaliveFullHeader.length + 1 + bodyChars + end.length;
        rawChars = keepaliveFullHeader.length + 1 + rawBodyChars + end.length;
      }
      this.epoch = epoch; this.offline = offline;
      this.lastRenderMeta = {
        epoch,
        rev: validBaseRev,
        baseRev: validBaseRev,
        anchorRev: useAutoAnchor && this.anchorRev >= 1 ? this.anchorRev : validBaseRev,
        isDelta: true,
        fullReason: null,
        keepalive: true,
      };
      this.lastRenderStats = {
        rawChars,
        projectedChars: fullChars,
        fullChars,
        emittedChars: emitted.length,
        savedChars: Math.max(0, fullChars - emitted.length),
        fullReason: null,
        keepalive: true,
      };
      return emitted;
    }

    if (shouldUpdatePose) {
      this.publishedPose = nextPose;
      this.publishedPosition = state.position === undefined ? undefined : structuredClone(state.position);
    }
    this.distances = nearby.memory;
    if (!last || fields.some((f) => snapshot[f] !== last[f])) {
      this.history.set(++this.rev, snapshot);
      this.projectedHistory.set(this.rev, projected);
      if (this.history.size > 16) {
        for (const k of this.history.keys()) {
          if (k !== this.anchorRev) {
            this.history.delete(k);
            this.projectedHistory.delete(k);
            this._revCharStats.delete(k);
            if (this.history.size <= 16) break;
          }
        }
      }
    }
    this.epoch = epoch; this.offline = offline;
    const isCriticalKeepalive = Boolean(isSlimKeepaliveCandidate);
    const fullReason =
      reset ||
      (gap
        ? 'gap'
        : forceFull
          ? 'force_full'
          : !hasBaseRev
            ? 'unconfirmed_baseline'
            : !baseline
              ? 'unknown_baseline'
              : useAutoAnchor && !explicitBaseRev && this.anchorRev > 0 && validBaseRev < this.anchorRev
                ? 'anchor_mismatch'
                : useAutoAnchor && !explicitBaseRev && !isCriticalKeepalive && this.autoDeltaCount >= this.anchorInterval
                  ? 'periodic_anchor'
                  : null);
    const header = '<runtime_state epoch="' + epoch + '" offline="' + !!offline + '" stale="' + !!stale + '" rev="' + this.rev + '"';
    const end = '</runtime_state>';
    const legacyFields = fields.filter((f) => f !== 'turn' || projected.turn != null);
    let rawChars = header.length + 1 + end.length;
    for (const f of legacyFields) {
      rawChars += f.length * 2 + 5 + stable(state[f]).length;
    }
    let fullChars: number;
    let emitted: string;
    if (useCompact) {
      if (!fullReason && baseline) {
        let fullBodyChars = 2;
        let nonEmpty = 0;
        const diffObj: Record<string, unknown> = {};
        for (const f of fields) {
          if (!isEmptyCompactValue(f, projected[f])) {
            nonEmpty++;
            fullBodyChars += COMPACT_KEYS[f].length + 3 + snapshot[f].length + (nonEmpty > 1 ? 1 : 0);
          }
          if (snapshot[f] !== baseline[f]) {
            if (f === 'position') {
              const basePos: unknown = baselineProjected ? baselineProjected[f] : JSON.parse(baseline[f]);
              const nextPos = projected[f];
              if (Array.isArray(basePos) && Array.isArray(nextPos) &&
                  typeof basePos[0] === 'string' && basePos[0] === nextPos[0]) {
                diffObj[COMPACT_KEYS[f]] = nextPos.slice(1);
              } else {
                diffObj[COMPACT_KEYS[f]] = nextPos;
              }
            } else if (f === 'equipment' || f === 'vitals') {
              diffObj[COMPACT_KEYS[f]] = objectSlotDelta(baseline[f], snapshot[f]);
            } else if (f === 'inventory' || f === 'effects') {
              diffObj[COMPACT_KEYS[f]] = JSON.parse(itemDelta(f, baseline[f], snapshot[f], f === 'inventory'));
            } else {
              diffObj[COMPACT_KEYS[f]] = projected[f];
            }
          }
        }
        fullChars = nonEmpty === 0 ? header.length + 2 : header.length + 1 + fullBodyChars + end.length;
        emitted = Object.keys(diffObj).length
          ? header + ' base_rev="' + validBaseRev + '">' + xml(JSON.stringify(diffObj)) + end
          : header + ' base_rev="' + validBaseRev + '"/>';
      } else {
        const fullObj: Record<string, unknown> = {};
        for (const f of fields) {
          if (!isEmptyCompactValue(f, projected[f])) fullObj[COMPACT_KEYS[f]] = projected[f];
        }
        const fullJson = JSON.stringify(fullObj);
        emitted = Object.keys(fullObj).length === 0 ? header + '/>' : header + '>' + xml(fullJson) + end;
        fullChars = emitted.length;
      }
    } else {
      const full = header + '>' + legacyFields.map((f) => tag(LEGACY_TAGS[f], snapshot[f])).join('') + end;
      fullChars = full.length;
      emitted = full;
      if (!fullReason && baseline) {
        const changed: string[] = [];
        for (const f of fields) {
          if (snapshot[f] !== baseline[f]) {
            changed.push(tag(LEGACY_TAGS[f], f === 'inventory' || f === 'effects' ? itemDelta(f, baseline[f], snapshot[f]) : snapshot[f]));
          }
        }
        emitted = changed.length
          ? header + ' base_rev="' + validBaseRev + '">' + changed.join('') + end
          : header + ' base_rev="' + validBaseRev + '"/>';
      }
    }
    this._revCharStats.set(this.rev, { rawChars, fullChars });
    if (useAutoAnchor) {
      if (fullReason) {
        this.anchorRev = this.rev;
        this.autoDeltaCount = 0;
      } else if (!explicitBaseRev && !isCriticalKeepalive) {
        this.autoDeltaCount += 1;
      }
    }
    this.lastRenderMeta = {
      epoch,
      rev: this.rev,
      baseRev: fullReason ? null : validBaseRev,
      anchorRev: useAutoAnchor ? this.anchorRev : (fullReason ? this.rev : (validBaseRev ?? this.rev)),
      isDelta: !fullReason,
      fullReason,
      ...(isCriticalKeepalive ? { keepalive: true } : {}),
    };
    this.lastRenderStats = {
      rawChars,
      projectedChars: fullChars,
      fullChars,
      emittedChars: emitted.length,
      savedChars: Math.max(0, fullChars - emitted.length),
      fullReason,
      ...(isCriticalKeepalive ? { keepalive: true } : {}),
    };
    return emitted;
  }
}
