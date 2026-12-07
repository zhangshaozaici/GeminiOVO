import { SURVIVAL_RULES_1201 } from '../../contracts/index.js';
import { pickaxeTier } from '../../contracts/item-catalog.js';
import { freeStorageFor, STORAGE_SLOTS_END, STORAGE_SLOTS_START } from '../inventory/capacity.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { WorldGeometry } from '../navigation/work-geometry.js';
import type { TerrainCellDesc, TerrainViewLike } from '../navigation/types.js';
import { cachedScanColumns } from '../scan-around.js';
import type { ItemLike, McDataLike, QueryCoverage, ThreatSample, Vec3Like } from '../world-query/types.js';
import { isEyeSubmerged } from './work-quote.js';
import type {
  HomeHintInput,
  JourneyHintsResult,
  TacticalFrame,
  TacticalFrictionEntry,
  TacticalObservedTarget,
  TacticalTargetRecord,
  TacticalVisibleBoss,
  TacticalVisibleCreeper,
} from './types.js';

const SIDES: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const RADIUS = 4;
const isTarget = (name: string | null | undefined): boolean => Boolean(name && (name.endsWith('_ore') || name === 'ancient_debris'));
const isFire = (b: { name?: string }): boolean =>
  Boolean(b.name && ['fire', 'soul_fire', 'campfire', 'soul_campfire', 'magma_block'].includes(b.name));
const open = (b: TerrainCellDesc): boolean => b.loaded && !b.fenced && !b.isWater && !b.isHazard && !b.shapes.length;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export function journeyHints(
  lastDeathHint: unknown,
  home: HomeHintInput | null | undefined,
): JourneyHintsResult {
  return {
    ...(lastDeathHint ? { lastDeathHint } : {}),
    ...(home && {
      homeHint: {
        pos: { x: home.x, y: home.y, z: home.z },
        dimension: home.dimension ?? 'overworld',
        source: 'profile' as const,
        hintOnly: true as const,
      },
    }),
  };
}

export interface TacticalLedgerLike {
  slots: ReadonlyMap<number, ItemLike>;
  item?: (slot: number) => ItemLike | null | undefined;
  armorSlots?: ReadonlyMap<number, ItemLike>;
}

export interface TacticalDropLike {
  item: string;
  count?: number;
  nbt?: unknown;
  [key: string]: unknown;
}

function inventorySummary(
  ledger: TacticalLedgerLike,
  data: McDataLike | null | undefined,
  drops: ReadonlyArray<TacticalDropLike>,
): { tools: TacticalFrame['tools']; capacity: TacticalFrame['capacity'] } {
  const totalFreeFor: Record<string, number> = Object.create(null);
  const stacks = ledger.slots;
  let emptySlots = 0;
  let best: { name: string; tier: number; remaining: number | null } | null = null;
  for (let i = STORAGE_SLOTS_START; i <= STORAGE_SLOTS_END; i++) {
    const item = stacks.get(i);
    if (!item) emptySlots++;
  }
  for (const item of stacks.values()) {
    const name = item.name;
    if (!name) continue;
    const tier = pickaxeTier(name);
    if (!tier) continue;
    const max = data?.itemsByName?.[name]?.maxDurability;
    const used = typeof item.damage === 'number'
      ? item.damage
      : (typeof item.durabilityUsed === 'number' ? item.durabilityUsed : 0);
    const remaining: number | null = max == null ? null : Math.max(0, max - used);
    if (
      remaining === 0 ||
      (best && (
        tier < best.tier ||
        (tier === best.tier && (remaining ?? Infinity) <= (best.remaining ?? Infinity))
      ))
    ) {
      continue;
    }
    best = { name, tier, remaining };
  }
  for (const drop of drops.slice(0, 8)) {
    const room = Reflect.apply(freeStorageFor, undefined, [ledger, { ...drop, name: drop.item }, data ?? null]) as number;
    totalFreeFor[drop.item] = Math.min(totalFreeFor[drop.item] ?? room, room);
  }
  return {
    tools: {
      bestPickaxe: best?.name ?? null,
      bestTier: best?.tier ?? 0,
      remainingUses: best?.remaining ?? null,
      lowDurability: best?.remaining != null && best.remaining <= 8,
    },
    capacity: { emptySlots, totalFreeFor, full: emptySlots === 0 },
  };
}

export interface TacticalMatchInput {
  block?: string;
  pos?: Vec3Like;
  samplePos?: Vec3Like;
}

export type TacticalMatchesList = ReadonlyArray<TacticalMatchInput> & {
  coverage?: QueryCoverage;
};

export interface TacticalSampleEntityLike {
  position: Vec3Like;
  yaw?: number;
  pitch?: number;
  width?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  isInWater?: boolean;
}

export interface TacticalSampleOptions {
  epoch: number;
  dimension: string;
  now: number;
  entity: TacticalSampleEntityLike;
  terrain: TerrainViewLike;
  world: unknown;
  query: unknown;
  ledger: TacticalLedgerLike;
  data: McDataLike | null | undefined;
  drops?: ReadonlyArray<TacticalDropLike>;
  threatSample?: ThreatSample | { threats?: ReadonlyArray<Record<string, unknown>>; damageWindow?: { events?: ReadonlyArray<{ sourceId?: unknown; at?: number }> } } | null;
  revision: unknown;
  lastDeathHint?: unknown;
  home?: HomeHintInput | null;
  ultrawarm?: boolean;
}

export class TacticalContext {
  declare rev: number;
  declare dirty: boolean;
  declare friction: TacticalFrictionEntry[];
  declare targets: TacticalTargetRecord[];
  declare oreTargets: TacticalTargetRecord[];
  declare targetCoverage: QueryCoverage | undefined;
  declare revision: unknown;
  declare frame: TacticalFrame | null;
  private _cachedSnapshotRev = -1;
  private _cachedSnapshot: TacticalFrame | null = null;

  constructor() {
    this.rev = 0;
    this.dirty = true;
    this.friction = [];
    this.targets = [];
    this.oreTargets = [];
    this.frame = null;
  }

  due(now: number, revision: unknown, interval: number): boolean {
    return this.dirty || !this.frame || revision !== this.revision || now < this.frame.sampledAt || now - this.frame.sampledAt >= interval;
  }

  read(epoch: number, dimension: string): TacticalFrame | null {
    if (this.dirty || !this.frame || this.frame.epoch !== epoch || this.frame.dimension !== dimension) return null;
    if (this._cachedSnapshotRev !== this.frame.rev || this._cachedSnapshot === null) {
      this._cachedSnapshot = deepFreeze(structuredClone(this.frame));
      this._cachedSnapshotRev = this.frame.rev;
    }
    return this._cachedSnapshot;
  }

  rememberTargets(matches: TacticalMatchesList | null | undefined, feet: Vec3Like | null | undefined): void {
    if (!feet || !matches?.length) return;
    const mapped: TacticalTargetRecord[] = [];
    for (const m of matches) {
      const pos = m.pos ?? m.samplePos;
      if (m.block && pos && distance(pos, feet) <= 10) {
        mapped.push({ block: m.block, pos });
        if (mapped.length >= 16) break;
      }
    }
    if (!mapped.length) return;
    const ores = mapped.filter((m) => isTarget(m.block));
    if (ores.length) {
      const merged = new Map<string, TacticalTargetRecord>(
        this.oreTargets.filter((m) => distance(m.pos, feet) <= 12).map((m) => [key(m.pos), m]),
      );
      for (const o of ores) merged.set(key(o.pos), o);
      this.oreTargets = [...merged.values()].slice(0, 16);
    }
    const general = mapped.filter((m) => !isTarget(m.block));
    if (general.length) {
      this.targets = general;
    } else if (!this.targets.length) {
      this.targets = ores;
    }
    // Array metadata on WorldQuery results is deliberately non-enumerable.
    this.targetCoverage = matches.coverage ? { ...matches.coverage } : undefined;
    this.dirty = true;
  }

  invalidate(pos: { x: number; y?: number; z: number } | null | undefined, column = false): void {
    const frame = this.frame;
    if (!frame || !pos) { this.dirty = true; return; }
    const from = cell(frame.pose);
    const py = pos.y ?? 0;
    const inRoom = column
      ? Math.abs(Math.floor(pos.x / 16) - Math.floor(from.x / 16)) <= 1 && Math.abs(Math.floor(pos.z / 16) - Math.floor(from.z / 16)) <= 1
      : Math.abs(pos.x - from.x) <= RADIUS && Math.abs(pos.z - from.z) <= RADIUS && py >= from.y - 6 && py <= from.y + 4;
    if (inRoom || this.targets.some(({ pos: to }) => (['x', 'y', 'z'] as const).every((axis) => {
      if (column && axis === 'y') return true;
      const pv = axis === 'y' ? py : pos[axis];
      const low = Math.min(from[axis], to[axis]) - 1;
      const high = Math.max(from[axis], to[axis]) + 2;
      return column
        ? Math.floor(pv / 16) >= Math.floor(low / 16) && Math.floor(pv / 16) <= Math.floor(high / 16)
        : pv >= low && pv <= high;
    }))) this.dirty = true;
  }

  record(cap: string, reason: unknown, pos: Vec3Like | null | undefined, at: number): void {
    if (!reason) return;
    const entry: TacticalFrictionEntry = { cap, reason: String(reason).slice(0, 80), posKey: pos ? key(cell(pos)) : null, at };
    this.friction = this.friction.filter((f) => f.cap !== entry.cap || f.reason !== entry.reason || f.posKey !== entry.posKey);
    this.friction.push(entry);
    if (this.friction.length > 24) this.friction.shift();
    this.dirty = true;
  }

  sample({
    epoch,
    dimension,
    now,
    entity,
    terrain: t,
    world,
    query,
    ledger,
    data,
    drops = [],
    threatSample,
    revision,
    lastDeathHint,
    home,
    ultrawarm = false,
  }: TacticalSampleOptions): void {
    const readXYZ = typeof t.atXYZ === 'function'
      ? (x: number, y: number, z: number) => t.atXYZ!(x, y, z)
      : (x: number, y: number, z: number) => t.at({ x, y, z });
    const { feet, eyeHeight } = WorldGeometry.pose(entity);
    const here = cell(feet);
    const hx = here.x;
    const hy = here.y;
    const hz = here.z;
    const foot = readXYZ(hx, hy, hz);
    const eye = offset(feet, 0, eyeHeight, 0);
    const below = readXYZ(hx, hy - 1, hz);
    const contact = foot.isHazard
      ? (foot.name ?? null)
      : (feet.y - here.y < 0.05 && below.isHazard && below.maxY === 1 ? (below.name ?? null) : null);
    const yaw = typeof entity.yaw === 'number' && Number.isFinite(entity.yaw) ? entity.yaw : 0;
    const pitch = typeof entity.pitch === 'number' && Number.isFinite(entity.pitch) ? entity.pitch : 0;
    const inWater = Boolean(entity.isInWater || foot.isWaterVolume);
    const known = new Map<string, TacticalTargetRecord>([...this.targets, ...this.oreTargets].map((hit) => [key(hit.pos), hit]));
    const add = (block: string, pos: Vec3Like) => known.set(key(pos), { block, pos });
    const loaded = new Set<string>();
    const chunks = new Set<string>();
    let loadedCells = 0;
    let cells = 0;
    let nearbyLava = false;
    let nearbyWater = false;
    let nearFire = false;
    for (let dx = -RADIUS; dx <= RADIUS; dx++) {
      const wx = hx + dx;
      const cx = wx >> 4;
      for (let dz = -RADIUS; dz <= RADIUS; dz++) {
        const wz = hz + dz;
        const chunk = `${cx},${wz >> 4}`;
        chunks.add(chunk);
        for (let dy = -2; dy <= 3; dy++) {
          const wy = hy + dy;
          const b = readXYZ(wx, wy, wz);
          cells++;
          if (!b.loaded || b.fenced) continue;
          loaded.add(chunk);
          loadedCells++;
          nearbyLava ||= b.isLava;
          nearbyWater ||= b.isWater;
          nearFire ||= isFire(b);
          if (b.name && isTarget(b.name)) add(b.name, { x: wx, y: wy, z: wz });
        }
      }
    }
    for (const c of cachedScanColumns(world, query, here, RADIUS)) {
      nearbyLava ||= c.hazard === 'lava';
      nearFire ||= c.hazard === 'fire';
      nearbyWater ||= c.water;
      if (c.block && readXYZ(c.pos.x, c.pos.y, c.pos.z).name === c.block) add(c.block, c.pos);
    }
    const loadedRatio = loadedCells / cells;
    let headroom = 0;
    for (let y = 1; y <= 4 && open(readXYZ(hx, hy + y, hz)); y++) headroom++;
    const openNeighbors = SIDES.filter(([x, z]) => open(readXYZ(hx + x, hy, hz + z)) && open(readXYZ(hx + x, hy + 1, hz + z))).length;
    const fluidAhead = [1, 2]
      .map((n) => readXYZ(feet.x - n * Math.sin(yaw), feet.y, feet.z - n * Math.cos(yaw)))
      .find((b) => b.isWater || b.isLava);
    const geometry = new WorldGeometry(t);
    const pose = { feet, eyeHeight, width: entity.width, height: entity.height };
    const targets: TacticalObservedTarget[] = [...known.values()]
      .map((m) => ({ ...m, dist: distance(feet, offset(m.pos, 0.5, 0.5, 0.5)) }))
      .filter((m) => {
        if (m.dist > 10) return false;
        const b = readXYZ(m.pos.x, m.pos.y, m.pos.z);
        return b.name === m.block && !b.fenced;
      })
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 8)
      .map((m): TacticalObservedTarget => {
        const dirs: Array<readonly [number, number, number]> = [
          ...SIDES.map(([x, z]): readonly [number, number, number] => [x, 0, z]),
          [0, 1, 0],
          [0, -1, 0],
        ];
        const exposed = dirs.some((d) => open(readXYZ(m.pos.x + d[0], m.pos.y + d[1], m.pos.z + d[2])));
        return {
          ...m,
          dist: Number(m.dist.toFixed(2)),
          state: geometry.hit('dig', pose, m.pos) ? 'visible' : exposed ? 'exposed' : 'indexed',
        };
      });
    const threats = (threatSample?.threats ?? []) as ReadonlyArray<{
      id?: number | null;
      uuid?: string | null;
      spawnKey?: string | null;
      name?: unknown;
      pos?: Vec3Like | null;
      height?: number | null;
      fusing?: boolean;
    }>;
    let nearest: { name?: unknown } | null = null;
    let nearestDist = Infinity;
    let visibleFusingCreeper: TacticalVisibleCreeper | null = null;
    let fuseDist = Infinity;
    let visibleBoss: TacticalVisibleBoss | null = null;
    let bossDist = Infinity;
    const bossNames = new Set(['ender_dragon', 'wither', 'warden', 'elder_guardian']);
    for (const e of threats) {
      if (!e.pos) continue;
      const d = distance(feet, e.pos);
      if (d < nearestDist) { nearest = e; nearestDist = d; }
      const cleanName = typeof e.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
      if (bossNames.has(cleanName)) {
        const fromEye = distance(eye, e.pos);
        if (fromEye <= 48 && fromEye < bossDist && t.clearRay(eye, offset(e.pos, 0, (e.height ?? 2) * 0.5, 0))) {
          bossDist = fromEye;
          const { id, uuid, spawnKey, pos } = e;
          visibleBoss = {
            id,
            ...(uuid && { uuid }),
            ...(spawnKey && { spawnKey }),
            name: cleanName,
            pos,
            dist: Number(d.toFixed(2)),
            state: 'visible',
          };
        }
      }
      if (cleanName !== 'creeper' || e.fusing !== true) continue;
      const fromEye = distance(eye, e.pos);
      if (fromEye > 12 || fromEye >= fuseDist || !t.clearRay(eye, offset(e.pos, 0, (e.height ?? 1) * 0.6, 0))) continue;
      fuseDist = fromEye;
      const { id, uuid, spawnKey, pos } = e;
      visibleFusingCreeper = {
        id,
        ...(uuid && { uuid }),
        ...(spawnKey && { spawnKey }),
        pos,
        dist: Number(d.toFixed(2)),
        fusing: true,
        state: 'visible',
      };
    }
    const underAttack = Boolean(
      threatSample?.damageWindow?.events?.some((e) => e.sourceId != null && typeof e.at === 'number' && now - e.at <= 4000),
    );
    const goldPrefix = SURVIVAL_RULES_1201.NETHER_PEACE_ARMOR_PREFIX;
    let hasGoldArmor = false;
    for (let slot = 5; slot <= 8; slot++) {
      const armor = ledger?.item?.(slot) ?? ledger?.armorSlots?.get(slot) ?? ledger?.slots?.get(slot);
      if (armor?.name && String(armor.name).replace(/^minecraft:/, '').startsWith(goldPrefix)) {
        hasGoldArmor = true;
        break;
      }
    }
    const shieldDisableSet = SURVIVAL_RULES_1201.SHIELD_DISABLE_MOBS;
    const shieldBreakThreat = threats.some((e) => shieldDisableSet.includes(String(e?.name ?? '').replace(/^minecraft:/, '')));
    const isUltrawarm = Boolean(ultrawarm || dimension === 'the_nether');
    const coverage = this.targetCoverage;
    this.revision = revision;
    this.dirty = false;
    this.frame = {
      epoch,
      dimension,
      rev: ++this.rev,
      sampledAt: now,
      ultrawarm: isUltrawarm,
      hasGoldArmor,
      shieldBreakThreat,
      pose: { ...feet, yaw, pitch, onGround: entity.onGround === true, inWater, submerged: isEyeSubmerged(t, eye) },
      terrain: {
        mode: loadedRatio < 1 ? 'insufficient_coverage' : headroom >= 3 && openNeighbors >= 3 ? 'open' : 'enclosed',
        openNeighbors,
        headroom,
        loadedRatio: Number(loadedRatio.toFixed(3)),
      },
      hazards: {
        nearbyLava,
        nearbyWater,
        nearFire,
        feetHazard: contact,
        fluidAhead: fluidAhead?.isLava ? 'lava' : fluidAhead?.isWater ? 'water' : null,
      },
      targets,
      threats: {
        count: threats.length,
        nearestDist: nearest ? Number(nearestDist.toFixed(2)) : null,
        nearestName: typeof nearest?.name === 'string' ? nearest.name : null,
        underAttack,
        visibleFusingCreeper,
        visibleBoss,
      },
      ...inventorySummary(ledger, data, drops),
      ...journeyHints(lastDeathHint, home),
      friction: this.friction.slice(),
      coverage: {
        loadedChunks: loaded.size,
        complete: loaded.size === chunks.size && loadedRatio === 1 &&
          (!coverage || (coverage.sectionsUnloaded === 0 && coverage.uncertainSkipped === 0)),
      },
    };
  }
}
