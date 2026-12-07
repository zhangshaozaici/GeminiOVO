import {
  isRecord,
  type FallWaterBlock,
  type FallWaterBudget,
  type FallWaterFrame,
  type FallWaterIo,
  type FallWaterReport,
  type FallWaterServerBlockEvent,
  type FallWaterServerSlotEvent,
  type ScopedCell,
  type UnknownRecord,
  type Vec3Like,
} from './types.js';

export type {
  FallWaterBlock,
  FallWaterBudget,
  FallWaterFrame,
  FallWaterIo,
  FallWaterReport,
  FallWaterServerBlockEvent,
  FallWaterServerSlotEvent,
  ScopedCell,
};

export type FallWaterPhase = 'idle' | 'prepared' | 'pour_ack' | 'landing' | 'scoop_ack' | 'done' | 'uncertain';

type ForecastResult =
  | { reason: string }
  | { poses: Vec3Like[]; ticks: number; support: Vec3Like; cell: ScopedCell };

// An unsteered, dry survival fall on Java 1.20.1. Distances are blocks,
// velocities blocks/client physics tick; all wall-clock budgets are milliseconds.
const CLIENT_TICK = 50;
const DRAG = Math.fround(0.98);
const EPS = 1e-7;
const RECEIPT_MS = 1500;
const FLOW_TICKS = 5;
const DIRS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const xyz = (p: unknown): p is Vec3Like =>
  isRecord(p) && typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number' &&
  Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
const key = (p: Vec3Like): string => `${p.x},${p.y},${p.z}`;
const same = (a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): boolean =>
  Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
const air = (b: { name?: string } | null | undefined): boolean =>
  typeof b?.name === 'string' && (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air');
const props = (b: FallWaterBlock | null | undefined): UnknownRecord | undefined => b?.getProperties?.() ?? b?.properties;
const water = (b: { name?: string } | null | undefined): boolean => b?.name === 'water';
const levelZero = (level: unknown): boolean => level === 0 || level === '0';
const source = (b: FallWaterBlock | null | undefined): boolean => water(b) && levelZero(props(b)?.level);
const NON_PASSTHROUGH_HAZARD_RE = /lava|fire|cobweb|powder_snow|sweet_berry_bush|bubble_column|flowing_water/;
const WATER_REPLACEABLE_RE = /^(?:short_grass|grass|tall_grass|fern|large_fern|dead_bush|crimson_roots|warped_roots|nether_sprouts)$/;
const passThrough = (b: FallWaterBlock | null | undefined): boolean => {
  if (air(b)) return true;
  if (!b || water(b) || props(b)?.waterlogged || NON_PASSTHROUGH_HAZARD_RE.test(b.name ?? '')) return false;
  if (!Array.isArray(b.shapes) || b.shapes.length !== 0) return false;
  const name = b.name ?? '';
  if (WATER_REPLACEABLE_RE.test(name)) return true;
  if (name === 'snow') {
    const layers = Number(props(b)?.layers ?? 1);
    return Number.isFinite(layers) && layers <= 1;
  }
  return false;
};
const hasCollisionShape = (b: FallWaterBlock | null | undefined): boolean =>
  Boolean(b) &&
  !air(b) &&
  !water(b) &&
  !NON_PASSTHROUGH_HAZARD_RE.test(b!.name ?? '') &&
  (!Array.isArray(b!.shapes) || b!.shapes.length > 0);

const UNSAFE_SURFACE_RE = /^(?:air|cave_air|void_air|flowing_water|flowing_lava|fire|soul_fire|cobweb|powder_snow|pointed_dripstone|barrier|structure_void)$|(?:leaves|slab|stairs|kelp|lava|water|ice|sand|gravel|powder|anvil|coral|scaffolding|magma(?:_block)?|cactus|sponge|piston|slime(?:_block)?|honey_block|dripleaf|farmland|dirt_path|campfire|tnt|dragon_egg|carpet|snow)$/;
function solid(b: FallWaterBlock | null | undefined): boolean {
  if (!b || !Array.isArray(b.shapes) || b.shapes.length !== 1 ||
      ![0, 0, 0, 1, 1, 1].every((v, i) => b.shapes![0][i] === v)) return false;
  return !props(b)?.waterlogged && typeof b.name === 'string' && !UNSAFE_SURFACE_RE.test(b.name);
}

function supportAt(p: Vec3Like, io: FallWaterIo): boolean {
  // The *origin* may be a slab/step. Its collision surface can anchor an
  // observed descent, even though that shape can never host a rescue pour.
  for (let y = Math.floor(p.y - EPS); y >= Math.floor(p.y - 1.5); y--)
    for (let x = Math.floor(p.x - .3 + EPS); x <= Math.floor(p.x + .3 - EPS); x++)
      for (let z = Math.floor(p.z - .3 + EPS); z <= Math.floor(p.z + .3 - EPS); z++)
        if (io.blockAt({ x, y, z })?.shapes?.some(([x0, , z0, x1, y1, z1]) =>
          Math.abs(y + y1 - p.y) < EPS && x + x1 > p.x - .3 + EPS && x + x0 < p.x + .3 - EPS &&
          z + z1 > p.z - .3 + EPS && z + z0 < p.z + .3 - EPS)) return true;
  return false;
}

// Swept airborne trajectory (includes horizontal drift, side-wall clamping,
// +-0.3 block-edge straddling, and pass-through non-hazard blocks).
function forecast(
  f: FallWaterFrame & { position: Vec3Like; velocity: Vec3Like; dimension: string },
  io: FallWaterIo,
): ForecastResult {
  const poses: Vec3Like[] = [f.position];
  let { x: vx, y: vy, z: vz } = f.velocity;
  for (let n = 1; n <= 96; n++) {
    const p = poses[n - 1];
    const trim = (v: number): number => (Math.abs(v) < 0.003 ? 0 : v);
    vx = trim(vx); vy = trim(vy); vz = trim(vz);
    if (!(vy < 0)) return { reason: 'not_free_fall' };
    if (Math.abs(vx) > 3 || Math.abs(vz) > 3 || vy < -5) return { reason: 'unsupported_motion' };

    const yWallMin = Math.floor(p.y + EPS);
    const yWallMax = Math.floor(p.y + 1.8 - EPS);

    let nx = p.x + vx;
    const zCurMin = Math.floor(p.z - 0.3 + EPS);
    const zCurMax = Math.floor(p.z + 0.3 - EPS);
    const xSweepMin = Math.floor(Math.min(p.x, nx) - 0.3 + EPS);
    const xSweepMax = Math.floor(Math.max(p.x, nx) + 0.3 - EPS);
    if (xSweepMax - xSweepMin > 4) return { reason: 'unsupported_motion' };
    for (let y = yWallMin; y <= yWallMax; y++) {
      for (let x = xSweepMin; x <= xSweepMax; x++) {
        for (let z = zCurMin; z <= zCurMax; z++) {
          const b = io.blockAt({ x, y, z });
          if (!b) return { reason: 'unloaded' };
          if (!hasCollisionShape(b)) continue;
          if (vx > 0 && x >= p.x + 0.3 - 1e-5 && nx + 0.3 - EPS > x) {
            nx = Math.max(p.x, x - 0.3 - EPS);
            vx = 0;
          } else if (vx < 0 && x + 1 <= p.x - 0.3 + 1e-5 && nx - 0.3 + EPS < x + 1) {
            nx = Math.min(p.x, x + 1 + 0.3 + EPS);
            vx = 0;
          }
        }
      }
    }

    let nz = p.z + vz;
    const xAfterMin = Math.floor(nx - 0.3 + EPS);
    const xAfterMax = Math.floor(nx + 0.3 - EPS);
    const zSweepMin = Math.floor(Math.min(p.z, nz) - 0.3 + EPS);
    const zSweepMax = Math.floor(Math.max(p.z, nz) + 0.3 - EPS);
    if (zSweepMax - zSweepMin > 4) return { reason: 'unsupported_motion' };
    for (let y = yWallMin; y <= yWallMax; y++) {
      for (let x = xAfterMin; x <= xAfterMax; x++) {
        for (let z = zSweepMin; z <= zSweepMax; z++) {
          const b = io.blockAt({ x, y, z });
          if (!b) return { reason: 'unloaded' };
          if (!hasCollisionShape(b)) continue;
          if (vz > 0 && z >= p.z + 0.3 - 1e-5 && nz + 0.3 - EPS > z) {
            nz = Math.max(p.z, z - 0.3 - EPS);
            vz = 0;
          } else if (vz < 0 && z + 1 <= p.z - 0.3 + 1e-5 && nz - 0.3 + EPS < z + 1) {
            nz = Math.min(p.z, z + 1 + 0.3 + EPS);
            vz = 0;
          }
        }
      }
    }

    const q: Vec3Like = { x: nx, y: p.y + vy, z: nz };

    for (let y = Math.floor(p.y - EPS); y >= Math.floor(q.y - EPS); y--) {
      if (p.y >= y + 1 - EPS && q.y < y + 1) {
        const tCross = (p.y - q.y) > EPS ? Math.max(0, Math.min(1, (p.y - (y + 1)) / (p.y - q.y))) : 0;
        const xCross = p.x + tCross * (q.x - p.x);
        const zCross = p.z + tCross * (q.z - p.z);
        const scanXMin = Math.floor(q.x - 0.3 + EPS);
        const scanXMax = Math.floor(q.x + 0.3 - EPS);
        const scanZMin = Math.floor(q.z - 0.3 + EPS);
        const scanZMax = Math.floor(q.z + 0.3 - EPS);
        for (let x = scanXMin; x <= scanXMax; x++) {
          for (let z = scanZMin; z <= scanZMax; z++) {
            const b = io.blockAt({ x, y, z });
            if (!b) return { reason: 'unloaded' };
            if (!hasCollisionShape(b)) continue;
            const xOverCross = xCross + 0.3 - EPS > x && xCross - 0.3 + EPS < x + 1;
            const zOverCross = zCross + 0.3 - EPS > z && zCross - 0.3 + EPS < z + 1;
            if (xOverCross && zOverCross) continue;
            if (!xOverCross) {
              if (q.x > p.x && x >= xCross + 0.3 - 1e-5) {
                q.x = Math.min(q.x, Math.max(p.x, x - 0.3 - EPS));
                vx = 0;
              } else if (q.x < p.x && x + 1 <= xCross - 0.3 + 1e-5) {
                q.x = Math.max(q.x, Math.min(p.x, x + 1 + 0.3 + EPS));
                vx = 0;
              }
            }
            if (!zOverCross) {
              if (q.z > p.z && z >= zCross + 0.3 - 1e-5) {
                q.z = Math.min(q.z, Math.max(p.z, z - 0.3 - EPS));
                vz = 0;
              } else if (q.z < p.z && z + 1 <= zCross - 0.3 + 1e-5) {
                q.z = Math.max(q.z, Math.min(p.z, z + 1 + 0.3 + EPS));
                vz = 0;
              }
            }
          }
        }
      }

      const qxmin = Math.floor(q.x - 0.3 + EPS);
      const qxmax = Math.floor(q.x + 0.3 - EPS);
      const qzmin = Math.floor(q.z - 0.3 + EPS);
      const qzmax = Math.floor(q.z + 0.3 - EPS);
      const cx = Math.floor(q.x);
      const cz = Math.floor(q.z);
      const cols: Array<{ x: number; z: number; b: FallWaterBlock; isCenter: boolean }> = [];
      let allPassThrough = true;
      for (let x = qxmin; x <= qxmax; x++) {
        for (let z = qzmin; z <= qzmax; z++) {
          const b = io.blockAt({ x, y, z });
          if (!b) return { reason: 'unloaded' };
          const isCenter = x === cx && z === cz;
          cols.push({ x, z, b, isCenter });
          if (!passThrough(b)) allPassThrough = false;
        }
      }
      if (allPassThrough) continue;

      const center = cols.find(c => c.isCenter);
      if (center && solid(center.b) && passThrough(io.blockAt({ x: center.x, y: y + 1, z: center.z }))) {
        const support: Vec3Like = { x: center.x, y, z: center.z };
        return { poses, ticks: n, support, cell: { ...support, y: y + 1, epoch: f.epoch, dimension: f.dimension } };
      }

      let bestCol: { x: number; z: number; dist: number } | null = null;
      for (const c of cols) {
        if (!solid(c.b)) continue;
        if (!passThrough(io.blockAt({ x: c.x, y: y + 1, z: c.z }))) continue;
        const dist = Math.hypot(c.x + 0.5 - q.x, c.z + 0.5 - q.z);
        if (!bestCol || dist < bestCol.dist) bestCol = { x: c.x, z: c.z, dist };
      }
      if (bestCol) {
        const support: Vec3Like = { x: bestCol.x, y, z: bestCol.z };
        return { poses, ticks: n, support, cell: { ...support, y: y + 1, epoch: f.epoch, dimension: f.dimension } };
      }

      if (center && water(center.b)) {
        if (source(center.b) && source(io.blockAt({ x: center.x, y: y - 1, z: center.z }))) {
          return { reason: 'existing_deep_water' };
        }
        return { reason: 'existing_water' };
      }
      let hasWater = false;
      for (const c of cols) {
        if (!water(c.b)) continue;
        hasWater = true;
        if (source(c.b) && source(io.blockAt({ x: c.x, y: y - 1, z: c.z }))) {
          return { reason: 'existing_deep_water' };
        }
      }
      if (hasWater) return { reason: 'existing_water' };
      return { reason: 'unsafe_surface' };
    }
    poses.push(q);
    vx *= .91; vz *= .91; vy = (vy - .08) * DRAG;
  }
  return { reason: 'no_loaded_landing' };
}

// Discover the entire level spill region. No outlets, drops, absorbers or
// pre-existing water. Enclosed basins larger than this bounded scan abstain.
function basin(cell: ScopedCell, io: FallWaterIo, known?: Map<string, ScopedCell> | null): Map<string, ScopedCell> | null {
  const cells = new Map<string, ScopedCell>([[key(cell), cell]]);
  for (const p of cells.values()) {
    const b = io.blockAt(p);
    if ((!air(b) && !(known?.has(key(p)) && water(b))) ||
        !solid(io.blockAt({ ...p, y: p.y - 1 })) ||
        (!known && io.canWrite?.(p, 'pour') !== true) || io.canWrite?.(p, 'scoop') !== true) return null;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        const neighbor = io.blockAt({ x: p.x + dx, y: p.y + dy, z: p.z + dz });
        if (!neighbor || neighbor.name === 'lava' || neighbor.name === 'bubble_column' ||
            (dy === 1 && (water(neighbor) || props(neighbor)?.waterlogged))) return null;
      }
    }
    for (const [dx, dz] of DIRS) {
      const q: ScopedCell = { ...cell, x: p.x + dx, z: p.z + dz }, k = key(q);
      if (cells.has(k) || solid(io.blockAt(q))) continue;
      if (cells.size >= 25 || Math.abs(q.x - cell.x) + Math.abs(q.z - cell.z) > 7 ||
          (known && !known.has(k))) return null;
      cells.set(k, q);
    }
  }
  return known && known.size !== cells.size ? null : cells;
}

// Voxel traversal to just above the requested top face. Treat every non-air
// voxel (even a partial shape) as occluding. The scoop ray enters only the
// *recorded source*; flowing water is never a valid substitute.
function ray(p: Vec3Like, eyeHeight: number, cell: Vec3Like, io: FallWaterIo, scoop = false): Vec3Like | null {
  const eye: Vec3Like = { x: p.x, y: p.y + eyeHeight, z: p.z };
  const inside = (v: number, i: number): number => Math.max(i + .15, Math.min(i + .85, v));
  const aim: Vec3Like = { x: inside(p.x, cell.x), y: cell.y + (scoop ? 8 / 9 : 0), z: inside(p.z, cell.z) };
  const d: Vec3Like = { x: aim.x - eye.x, y: aim.y - eye.y, z: aim.z - eye.z };
  if (!(d.y < 0) || Math.hypot(d.x, d.y, d.z) > 4.85) return null;
  const v: Vec3Like = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
  const axes = ['x', 'y', 'z'] as const;
  const step: Record<'x' | 'y' | 'z', number> = { x: 0, y: 0, z: 0 };
  const t: Record<'x' | 'y' | 'z', number> = { x: 0, y: 0, z: 0 };
  const dt: Record<'x' | 'y' | 'z', number> = { x: 0, y: 0, z: 0 };
  for (const a of axes) {
    step[a] = Math.sign(d[a]);
    dt[a] = step[a] === 0 ? Infinity : 1 / Math.abs(d[a]);
    t[a] = step[a] === 0 ? Infinity : ((step[a] > 0 ? v[a] + 1 : v[a]) - eye[a]) / d[a];
  }
  for (let i = 0; i < 20; i++) {
    const b = io.blockAt(v);
    if (!passThrough(b) && !(scoop && same(v, cell) && source(b))) return null;
    const next = Math.min(t.x, t.y, t.z);
    if (next >= 1 - EPS) return aim;
    for (const a of axes) if (t[a] === next) { v[a] += step[a]; t[a] += dt[a]; }
  }
  return null;
}

function budget(f: FallWaterFrame): FallWaterBudget | null {
  const t = f.timing;
  if (!t || t.epoch !== f.epoch || !Number.isFinite(t.sampleAt) ||
      t.sampleAt > f.now || f.now - t.sampleAt > 2000 ||
      ![t.server_tps, t.clientTickP95Ms, t.ping_ms, t.phaseMs, t.jitterMs].every(Number.isFinite) ||
      t.server_tps <= 0 || t.server_tps > 20 || t.clientTickP95Ms <= 0 ||
      Math.min(t.ping_ms, t.phaseMs, t.jitterMs) < 0) return null;
  const serverTick = 1000 / t.server_tps;
  const uplink = t.ping_ms / 2 + t.jitterMs;
  // Use the fastest credible dry timeline, never the slower p95 clock.
  const fastTick = Math.min(CLIENT_TICK, t.clientTickP95Ms);
  const processMs = uplink + t.phaseMs + Math.max(0, t.clientTickP95Ms - CLIENT_TICK);
  return {
    fastTick,
    install: processMs + serverTick,
    processMs,
    serverTick,
    roundTrip: 2 * uplink + t.phaseMs,
    swap: Math.max(CLIENT_TICK, 2 * uplink + t.phaseMs + serverTick),
  };
}

const initial = (): FallWaterReport => ({
  action: 'observe',
  armed: false,
  pending: false,
  survived: null,
  pourConfirmed: false,
  cleanupConfirmed: false,
  leftoverCell: null,
  effects: 'confirmed',
});

export class FallWaterReflex {
  out: FallWaterReport;
  phase: FallWaterPhase;
  peak: number | null;
  lastY: number | null;
  lastX: number;
  lastZ: number;
  stable: number;
  supportY: number | null;
  grounded: boolean;
  cell: ScopedCell | null;
  epoch: number | string | undefined;
  dimension: string | undefined;
  owner: unknown;
  footprint: Map<string, ScopedCell>;
  wetCells: Set<string>;
  drained: Map<string, boolean>;
  worldAck: boolean;
  itemAck: boolean;
  slot: number | null;
  preparingSlot: number | null;
  deadline: number;
  pourDispatchedAt: number;
  pourTiming: FallWaterBudget | null;
  firstSpreadAt: number;
  spreadPossible: boolean;
  drainAfter: number;
  drainDeadline: number;
  openSpill: boolean;

  constructor() {
    this.out = initial();
    this.phase = 'idle';
    this.peak = null;
    this.lastY = null;
    this.lastX = 0;
    this.lastZ = 0;
    this.stable = 0;
    this.supportY = null;
    this.grounded = false;
    this.cell = null;
    this.epoch = undefined;
    this.dimension = undefined;
    this.owner = null;
    this.footprint = new Map();
    this.wetCells = new Set();
    this.drained = new Map();
    this.worldAck = false;
    this.itemAck = false;
    this.slot = null;
    this.preparingSlot = null;
    this.deadline = 0;
    this.pourDispatchedAt = 0;
    this.pourTiming = null;
    this.firstSpreadAt = 0;
    this.spreadPossible = false;
    this.drainAfter = 0;
    this.drainDeadline = 0;
    this.openSpill = false;
  }

  private transientVeto(reason: string): FallWaterReport {
    this.out.action = 'observe';
    this.out.reason = reason;
    return this.report();
  }

  report(): FallWaterReport {
    return { ...this.out, leftoverCell: this.out.leftoverCell && { ...this.out.leftoverCell } };
  }

  finish(reason: string | null, uncertain = false): FallWaterReport {
    this.phase = uncertain ? 'uncertain' : 'done';
    Object.assign(this.out, { action: uncertain ? 'incomplete' : reason ? 'abstain' : 'complete', reason, pending: false });
    if (uncertain && this.cell) {
      this.out.leftoverCell = { ...this.cell };
      this.out.effects = 'unknown';
    } else if (uncertain) {
      this.out.effects = 'unknown';
    }
    return this.report();
  }

  interrupt(reason = 'interrupted'): FallWaterReport {
    if (reason === 'death' && this.out.armed) this.out.survived = false;
    this.peak = null;
    this.supportY = null;
    this.lastY = null;
    if (!this.out.leftoverCell && (this.phase === 'prepared' || this.phase === 'idle') &&
        reason !== 'death' && reason !== 'policy_disabled') {
      this.phase = 'idle';
      this.preparingSlot = null;
      this.slot = null;
      this.cell = null;
      this.openSpill = false;
      this.deadline = 0;
      Object.assign(this.out, { action: 'observe', reason, pending: false });
      return this.report();
    }
    if (this.out.pending || this.phase === 'idle') return this.finish(reason, Boolean(this.out.leftoverCell));
    return this.report();
  }

  // These entry points accept *inbound server* observations only. Before
  // invoking use, dispatch opens a fresh evidence window for this exact cell
  // and held slot; neither a cached block nor a local equip satisfies it.
  serverBlock(event: FallWaterServerBlockEvent | null | undefined): void {
    if (!event || !this.out.pending || !this.cell || event.epoch !== this.cell.epoch ||
        event.dimension !== this.cell.dimension) return;
    const k = key(event);
    if (this.phase === 'prepared' || !this.footprint.has(k)) return;
    if (!air(event)) this.wetCells.add(k);
    const atSource = same(event, this.cell);
    const freshSource = event.name === 'water' && levelZero(event.level);
    if (atSource && (this.phase === 'pour_ack' || this.phase === 'landing')) {
      if (!freshSource && this.worldAck) this.finish('source_replaced', true);
      else this.worldAck = freshSource;
    }
    if (this.phase === 'scoop_ack') {
      if (!air(event)) this.drained.delete(k);
      else if (this.wetCells.has(k)) this.drained.set(k, false);
      if (atSource) this.worldAck = air(event);
    }
  }

  observeFootprint(io: FallWaterIo): boolean {
    let allAir = true;
    for (const [k, cell] of this.footprint) {
      const b = io.blockAt(cell);
      if (air(b)) {
        if (this.phase === 'scoop_ack' && this.drained.has(k)) this.drained.set(k, true);
      } else {
        allAir = false; // Includes unloaded cells. Still sample the rest.
        if (water(b)) {
          this.wetCells.add(k);
          // The cache can lag an air packet. Once it has caught up, another
          // wet observation is new and needs a new inbound air receipt.
          if (this.phase === 'scoop_ack' && this.drained.get(k)) this.drained.delete(k);
        }
      }
    }
    return allAir;
  }

  serverSlot(event: FallWaterServerSlotEvent | null | undefined): void {
    if (!event || !this.out.pending || !this.cell || event.epoch !== this.cell.epoch || event.slot !== this.slot) return;
    if (this.phase !== 'pour_ack' && this.phase !== 'landing' && this.phase !== 'scoop_ack') return;
    const expected = this.phase === 'scoop_ack' ? 'water_bucket' : 'bucket';
    const matched = event.name === expected && event.count === 1;
    if (this.itemAck && !matched) this.finish('held_slot_replaced', true);
    else this.itemAck = matched;
  }

  dispatch(
    kind: 'pour' | 'scoop',
    aim: Vec3Like,
    f: FallWaterFrame & { position: Vec3Like },
    io: FallWaterIo,
    latest = Infinity,
  ): FallWaterReport {
    const activeCell = this.cell;
    const heldSlot = f.heldSlot;
    if (!activeCell || typeof heldSlot !== 'number') {
      return this.finish(kind + '_unconfirmed', true);
    }
    const origin: Vec3Like = { ...f.position };
    const scoop = kind === 'scoop';
    const eye = f.eyeHeight ?? 1.62;
    let dispatchAt = f.now;
    const recheck = (clock: number | (() => number) = f.now): boolean => {
      if (this.phase !== kind + '_ack' || !same(origin, f.position)) return false;
      const cellBlock = io.blockAt(activeCell);
      if (scoop ? !source(cellBlock) : !passThrough(cellBlock)) return false;
      if (this.openSpill) {
        if (scoop) {
          if (io.canWrite?.(activeCell, 'scoop') !== true) return false;
        } else {
          if (!solid(io.blockAt({ ...activeCell, y: activeCell.y - 1 })) || io.canWrite?.(activeCell, 'pour') !== true) {
            return false;
          }
        }
      } else {
        const area = basin(activeCell, io, scoop ? this.footprint : null);
        if (!area || area.size !== this.footprint.size || [...area.keys()].some(k => !this.footprint.has(k))) {
          return false;
        }
      }
      if (!same(aim, ray(f.position, eye, activeCell, io, scoop))) return false;
      const now = typeof clock === 'function' ? clock() : clock;
      if (!Number.isFinite(now) || now < f.now || now > latest + EPS) return false;
      dispatchAt = now;
      return true;
    };
    this.slot = heldSlot;
    this.phase = scoop ? 'scoop_ack' : 'pour_ack';
    this.deadline = f.now + RECEIPT_MS;
    this.worldAck = this.itemAck = false;
    if (scoop) this.drained = new Map(); // Post-scoop air receipt -> also observed dry in cache.
    else {
      this.pourDispatchedAt = f.now; // earliest possible server installation
      this.wetCells = new Set([key(activeCell)]);
    }
    this.out.pending = true;
    this.out.leftoverCell = { ...activeCell };
    this.out.effects = 'unknown';
    this.out.action = kind;
    let sent: string;
    try {
      sent = typeof io.use === 'function'
        ? io.use({ kind, aim, recheck, slot: heldSlot, cell: { ...activeCell }, support: { ...activeCell, y: activeCell.y - 1 } })
        : 'unknown';
    } catch { sent = 'unknown'; }
    if (sent === 'notSent' && kind === 'pour') {
      // Reset to idle (not done) so subsequent mid-air ticks can re-arm and pour before landing.
      this.phase = 'idle';
      this.cell = null;
      this.openSpill = false;
      this.preparingSlot = null;
      this.slot = null;
      this.deadline = 0;
      Object.assign(this.out, { action: 'abstain', reason: 'pour_not_sent', pending: false, effects: 'confirmed', leftoverCell: null });
      return this.report();
    }
    if (sent !== 'sent') return this.finish(kind + '_unconfirmed', true);
    if (scoop) {
      const t = budget(f);
      const pour = this.pourTiming ?? {
        fastTick: CLIENT_TICK,
        install: 0,
        processMs: 0,
        serverTick: CLIENT_TICK,
        roundTrip: 0,
        swap: CLIENT_TICK,
      };
      const span = Math.min(7, this.footprint.size - 1);
      // Bound the source's lifetime on the server, not just the gap between
      // client ticks. Equality leaves the first fluid tick's ordering unknown.
      this.firstSpreadAt = this.pourDispatchedAt + FLOW_TICKS * Math.min(pour.serverTick, t?.serverTick ?? CLIENT_TICK);
      this.spreadPossible = !t || dispatchAt + t.processMs >= this.firstSpreadAt;
      const flowMs = FLOW_TICKS * Math.max(pour.serverTick, t?.serverTick ?? 0);
      this.drainAfter = dispatchAt + (span ? span * flowMs + Math.max(pour.roundTrip, t?.roundTrip ?? 0) : 0);
      this.drainDeadline = this.drainAfter + RECEIPT_MS;
    }
    return this.report();
  }

  tick(f: FallWaterFrame | null | undefined, io: FallWaterIo | null | undefined): FallWaterReport {
    if (!f || !xyz(f.position) || !Number.isFinite(f.now) || f.epoch == null || !f.dimension ||
        typeof io?.blockAt !== 'function') return this.interrupt('missing_frame');
    const p = f.position;
    const dim = f.dimension;
    const framePos = { ...f, position: p, dimension: dim };
    if (this.epoch !== f.epoch || this.dimension !== dim) {
      this.interrupt('scope_changed');
      this.epoch = f.epoch; this.dimension = dim;
      this.stable = 0; this.grounded = false;
      if (this.phase !== 'uncertain') {
        this.phase = 'idle';
        this.out = initial();
        this.cell = null;
        this.openSpill = false;
        this.preparingSlot = null;
        this.slot = null;
      }
    }
    const alive = typeof f.health === 'number' && f.health > 0;
    const ground = f.onGround === true && supportAt(p, io);
    this.stable = ground && alive
      ? (this.grounded && this.lastY != null && Math.abs(this.lastY - p.y) < EPS && Math.hypot(this.lastX - p.x, this.lastZ - p.z) < .05 ? this.stable + 1 : 1)
      : 0;
    const wasGround = this.grounded, oldY = this.lastY;
    this.grounded = ground; this.lastY = p.y; this.lastX = p.x; this.lastZ = p.z;
    if (this.out.armed && (!this.cell || (this.cell.epoch === f.epoch && this.cell.dimension === dim))) {
      if (typeof f.health === 'number' && Number.isFinite(f.health) && f.health <= 0) this.out.survived = false;
      else if (this.stable >= 2 && this.out.survived !== false) this.out.survived = true;
    }
    if (this.phase === 'uncertain') return this.report();
    if (this.out.pending && (!f.enabled || f.allowed !== true || f.owner !== this.owner ||
        f.ultrawarm !== false || !alive)) return this.interrupt('authority_or_life_changed');
    const eye = f.eyeHeight ?? 1.62;
    if (!Number.isFinite(eye) || eye <= 0 || eye > 1.8) return this.interrupt('unsupported_pose');

    // A cached water observation adds a receipt obligation; cached air never
    // discharges one. Sample even while waiting for the source or slot packet.
    const tracking = this.phase === 'pour_ack' || this.phase === 'landing' || this.phase === 'scoop_ack';
    const allAir = tracking && this.observeFootprint(io);
    if (this.phase === 'pour_ack' || this.phase === 'scoop_ack') {
      this.out.action = 'observe';
      if (this.phase === 'scoop_ack' && this.worldAck && f.now < this.firstSpreadAt) this.spreadPossible = false;
      if (!this.worldAck || !this.itemAck) {
        if (f.now > this.deadline) return this.finish(this.phase + '_timeout', true);
        return this.report();
      }
      if (this.phase === 'scoop_ack') {
        if (this.openSpill) {
          this.out.cleanupConfirmed = true; this.out.leftoverCell = null; this.out.effects = 'confirmed';
          return this.finish(null);
        }
        if (f.now > this.drainDeadline) return this.finish('drainage_unverified', true);
        if (((this.spreadPossible || this.wetCells.size > 1) && f.now < this.drainAfter) ||
            this.drained.size !== this.wetCells.size || !allAir) return this.report();
        this.out.cleanupConfirmed = true; this.out.leftoverCell = null; this.out.effects = 'confirmed';
        return this.finish(null);
      }
      this.out.pourConfirmed = true;
      this.phase = 'landing';
      this.deadline = f.now + 3000;
    }
    if (this.phase === 'landing') {
      this.out.action = 'observe';
      if (f.now > this.deadline) return this.finish('landing_timeout', true);
      if (this.stable < 2) return this.report();
      const canScoop = this.openSpill
        ? Boolean(this.cell && source(io.blockAt(this.cell)) && io.canWrite?.(this.cell, 'scoop') === true)
        : Boolean(this.cell && source(io.blockAt(this.cell)) && basin(this.cell, io, this.footprint));
      if (!canScoop || f.heldName !== 'bucket' || f.heldSlot !== this.slot) return this.finish('cleanup_veto', true);
      const aim = ray(p, eye, this.cell!, io, true);
      return aim ? this.dispatch('scoop', aim, framePos, io) : this.finish('source_not_visible', true);
    }
    if (ground) {
      this.supportY = this.peak = p.y;
      if (this.phase === 'prepared') return this.finish('dry_landing');
      return this.report();
    }
    if (this.phase === 'prepared' && this.deadline > 0 && f.now > this.deadline) {
      // Reset to idle (not done) so prolonged falls / multi-knockback airtime can still re-arm and pour.
      this.phase = 'idle';
      this.preparingSlot = null;
      this.slot = null;
      this.cell = null;
      this.openSpill = false;
      this.deadline = 0;
      Object.assign(this.out, { action: 'abstain', reason: 'prepare_timeout', pending: false });
      return this.report();
    }
    if (wasGround && (this.phase === 'done' || this.phase === 'idle')) {
      this.out = initial();
      this.phase = 'idle';
      this.cell = null;
      this.openSpill = false;
      this.preparingSlot = null;
      this.slot = null;
    }
    if (this.phase === 'done') return this.report();
    if (!xyz(f.velocity)) {
      if (this.phase === 'prepared') return this.transientVeto('not_free_fall');
      return this.report();
    }
    if (this.peak !== null || (oldY !== null && p.y > oldY) || f.velocity.y < -0.55) {
      this.peak = Math.max(this.peak ?? p.y, oldY ?? p.y, p.y);
    }
    const fastDrop = f.velocity.y < -0.55;
    const peakFall = this.peak !== null && this.peak - p.y > 4 && f.velocity.y < 0;
    if (!fastDrop && !peakFall) {
      if (this.phase === 'prepared') { this.out.action = 'observe'; }
      return this.report();
    }
    if (!fastDrop && (
      (this.supportY != null && p.y >= this.supportY - 3) ||
      (typeof f.plannedMinY === 'number' && Number.isFinite(f.plannedMinY) && p.y >= f.plannedMinY)
    )) {
      if (this.phase === 'prepared') { this.out.action = 'observe'; }
      return this.report();
    }
    this.out.armed = true;
    if (f.enabled !== true || f.owner == null || f.ultrawarm !== false ||
        !alive || typeof io.canWrite !== 'function' || typeof io.use !== 'function')
      return this.finish('policy_or_dimension');
    if (f.allowed !== true) return this.transientVeto('awaiting_authority');
    const held = f.heldName === 'water_bucket' && typeof f.heldSlot === 'number' && Number.isInteger(f.heldSlot) && f.heldSlot >= 36 && f.heldSlot <= 44;
    const slot = held ? f.heldSlot : (this.phase === 'prepared' ? this.preparingSlot : f.bucketSlot);
    if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 9 || slot > 44) return this.finish('missing_bucket');

    const time = budget(f);
    const path = time ? forecast({ ...framePos, velocity: f.velocity }, io) : null;
    let footprint: Map<string, ScopedCell> | null = null;
    let openSpill = false;
    if (path && !('reason' in path)) {
      const enclosed = basin(path.cell, io);
      if (enclosed) {
        footprint = enclosed;
        openSpill = false;
      } else {
        const cellBlock = io.blockAt(path.cell);
        const supportBlock = io.blockAt({ x: path.cell.x, y: path.cell.y - 1, z: path.cell.z });
        if (passThrough(cellBlock) && solid(supportBlock) &&
            io.canWrite?.(path.cell, 'pour') === true && io.canWrite?.(path.cell, 'scoop') === true) {
          footprint = new Map([[key(path.cell), path.cell]]);
          openSpill = true;
        }
      }
      if (footprint) {
        this.cell = path.cell;
        this.footprint = footprint;
        this.openSpill = openSpill;
      }
    }

    const enterPrepared = (): FallWaterReport => {
      this.phase = 'prepared';
      this.preparingSlot = slot;
      this.deadline = f.now + 6000;
      this.owner = f.owner;
      this.out.pending = true;
      this.out.action = 'prepare';
      this.out.reason = null;
      try {
        if (typeof io.prepare !== 'function' || io.prepare({ slot, cell: this.cell ? { ...this.cell } : null }) === 'notSent') {
          this.phase = 'idle';
          this.preparingSlot = null;
          this.out.pending = false;
          return this.transientVeto('prepare_not_sent');
        }
      } catch {
        this.phase = 'idle';
        this.preparingSlot = null;
        this.out.pending = false;
        return this.transientVeto('prepare_failed');
      }
      return this.report();
    };

    if (!held && this.phase !== 'prepared') {
      return enterPrepared();
    }

    const computeWindow = (): { i: number; aim: Vec3Like; fastFallback: boolean } | undefined => {
      if (!time || !path || 'reason' in path || !footprint) return undefined;
      for (let i = 0; i < path.poses.length; i++) {
        if ((path.ticks - i) * time.fastTick + EPS < time.install) continue;
        const aim = ray(path.poses[i], eye, path.cell, io);
        if (aim) return { i, aim, fastFallback: false };
      }
      if (path.ticks >= 1) {
        const immediateAim = ray(path.poses[0], eye, path.cell, io);
        if (immediateAim) return { i: 0, aim: immediateAim, fastFallback: true };
      }
      return undefined;
    };

    const window = held ? computeWindow() : undefined;
    if (held && this.phase !== 'prepared' && (!window || window.i > 0) && typeof io.prepare === 'function') {
      return enterPrepared();
    }

    if (!time) return this.transientVeto('stale_or_missing_timing');
    if (!path) return this.transientVeto('no_loaded_landing');
    if ('reason' in path) return this.transientVeto(path.reason);
    if (!footprint) return this.transientVeto('unsafe_basin');
    if (!held) return this.transientVeto('waiting_bucket_equip');
    if (!window) return this.transientVeto('no_common_dispatch_tick');
    this.owner = f.owner;
    if (window.i > 0) { this.out.action = 'observe'; this.out.reason = null; return this.report(); }
    this.pourTiming = time;
    const latest = window.fastFallback
      ? f.now + Math.max(CLIENT_TICK, path.ticks * time.fastTick)
      : f.now + path.ticks * time.fastTick - time.install;
    return this.dispatch('pour', window.aim, framePos, io, latest);
  }
}
