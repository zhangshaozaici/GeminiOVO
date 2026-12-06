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

// Conservative swept box (includes the width of the body). Reject a side
// collision, a straddled lip or unknown chunk instead of forecasting through it.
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
    const q: Vec3Like = { x: p.x + vx, y: p.y + vy, z: p.z + vz };
    if (!(vy < 0)) return { reason: 'not_free_fall' };
    const xmin = Math.floor(Math.min(p.x, q.x) - .3 + EPS), xmax = Math.floor(Math.max(p.x, q.x) + .3 - EPS);
    const zmin = Math.floor(Math.min(p.z, q.z) - .3 + EPS), zmax = Math.floor(Math.max(p.z, q.z) + .3 - EPS);
    if (xmax - xmin > 3 || zmax - zmin > 3 || vy < -5) return { reason: 'unsupported_motion' };
    for (let y = Math.floor(p.y + 1.8 - EPS); y >= Math.floor(q.y - EPS); y--) {
      for (let x = xmin; x <= xmax; x++) for (let z = zmin; z <= zmax; z++) {
        const base: Vec3Like = { x, y, z }, b = io.blockAt(base);
        if (air(b)) continue;
        if (!b) return { reason: 'unloaded' };
        if (x !== xmin || x !== xmax || z !== zmin || z !== zmax || y + 1 > p.y + EPS)
          return { reason: 'obstructed_drift' };
        if (water(b) && source(b) && source(io.blockAt({ x, y: y - 1, z })))
          return { reason: 'existing_deep_water' };
        if (!solid(b)) return { reason: 'unsafe_surface' };
        return { poses, ticks: n, support: base, cell: { x, y: y + 1, z, epoch: f.epoch, dimension: f.dimension } };
      }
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
  const inside = (v: number, i: number): number => Math.max(i + .01, Math.min(i + .99, v));
  const aim: Vec3Like = { x: inside(p.x, cell.x), y: cell.y + (scoop ? 8 / 9 : 0), z: inside(p.z, cell.z) };
  const d: Vec3Like = { x: aim.x - eye.x, y: aim.y - eye.y, z: aim.z - eye.z };
  if (!(d.y < 0) || Math.hypot(d.x, d.y, d.z) > 4) return null;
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
  for (let i = 0; i < 16; i++) {
    const b = io.blockAt(v);
    if (!air(b) && !(scoop && same(v, cell) && source(b))) return null;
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
      if (this.phase !== kind + '_ack' || !same(origin, f.position) ||
          !(scoop ? source : air)(io.blockAt(activeCell))) return false;
      const area = basin(activeCell, io, scoop ? this.footprint : null);
      if (!area || area.size !== this.footprint.size || [...area.keys()].some(k => !this.footprint.has(k)) ||
          !same(aim, ray(f.position, eye, activeCell, io, scoop))) return false;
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
      this.out.effects = 'confirmed'; this.out.leftoverCell = null;
      return this.finish('pour_not_sent');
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
      if (this.phase !== 'uncertain') { this.phase = 'idle'; this.out = initial(); this.cell = null; }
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
      if (!this.cell || !source(io.blockAt(this.cell)) || !basin(this.cell, io, this.footprint) ||
          f.heldName !== 'bucket' || f.heldSlot !== this.slot) return this.finish('cleanup_veto', true);
      const aim = ray(p, eye, this.cell, io, true);
      return aim ? this.dispatch('scoop', aim, framePos, io) : this.finish('source_not_visible', true);
    }
    if (ground) {
      this.supportY = this.peak = p.y;
      if (this.phase === 'prepared') return this.finish('dry_landing');
      return this.report();
    }
    if (wasGround && this.phase === 'done') { this.out = initial(); this.phase = 'idle'; this.cell = null; }
    if (this.phase === 'done') return this.report();
    if (this.peak !== null || (oldY !== null && p.y > oldY)) this.peak = Math.max(this.peak ?? p.y, p.y);
    if (this.peak === null || !xyz(f.velocity) || f.velocity.y >= 0 ||
        this.peak - p.y <= 4 || (this.supportY != null && p.y >= this.supportY - 3) ||
        (typeof f.plannedMinY === 'number' && Number.isFinite(f.plannedMinY) && p.y >= f.plannedMinY))
      return this.report();
    this.out.armed = true;
    if (f.enabled !== true || f.owner == null || f.ultrawarm !== false ||
        !alive || typeof io.canWrite !== 'function' || typeof io.use !== 'function')
      return this.finish('policy_or_dimension');
    if (f.allowed !== true) return this.report();
    const time = budget(f);
    if (!time) return this.finish('stale_or_missing_timing');
    const path = forecast({ ...framePos, velocity: f.velocity }, io);
    if ('reason' in path) return this.finish(path.reason);
    const footprint = basin(path.cell, io);
    if (!footprint) return this.finish('unsafe_basin');
    if (this.phase === 'prepared' && !same(path.cell, this.cell)) return this.finish('drift_changed');
    const held = f.heldName === 'water_bucket' && typeof f.heldSlot === 'number' && Number.isInteger(f.heldSlot) && f.heldSlot >= 36 && f.heldSlot <= 44;
    const slot = held ? f.heldSlot : (this.phase === 'prepared' ? this.preparingSlot : f.bucketSlot);
    if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 9 || slot > 44) return this.finish('missing_bucket');
    const setup = held ? 0 : this.phase === 'prepared' ? time.fastTick : (slot >= 36 ? CLIENT_TICK : time.swap);
    // Find one outbound pose that works for the ENTIRE latency/phase envelope,
    // not different best-case poses at its two ends. Recompute from the live
    // eye, support, slot and basin on the actual dispatch tick.
    let window: { i: number; aim: Vec3Like } | undefined;
    for (let i = 0; i < path.poses.length; i++) {
      if (i * time.fastTick < setup || (path.ticks - i) * time.fastTick + EPS < time.install) continue;
      const aim = ray(path.poses[i], eye, path.cell, io);
      if (aim) { window = { i, aim }; break; }
    }
    if (!window) return this.finish('no_common_dispatch_tick');
    this.cell = path.cell; this.owner = f.owner; this.footprint = footprint;
    if (!held && this.phase !== 'prepared') {
      this.phase = 'prepared';
      this.preparingSlot = slot;
      this.out.pending = true; this.out.action = 'prepare';
      try {
        if (typeof io.prepare !== 'function' || io.prepare({ slot, cell: { ...this.cell } }) === 'notSent')
          return this.finish('prepare_not_sent');
      } catch { return this.finish('prepare_failed'); }
      return this.report();
    }
    if (window.i > 0) { this.out.action = 'observe'; return this.report(); }
    this.pourTiming = time;
    return this.dispatch('pour', window.aim, framePos, io, f.now + path.ticks * time.fastTick - time.install);
  }
}
