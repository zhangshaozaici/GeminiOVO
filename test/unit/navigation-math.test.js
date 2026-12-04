import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import pathfinder from 'mineflayer-pathfinder';
import { EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { chooseMiningTool } from '../../dist/body/policies.js';
import { moveExecutorMethods } from '../../dist/body/v5/move-executor.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import {
  EntityIndex, Executor, Goals, GoalSet, JourneyOrchestrator, Locomotion, NavigationEngine, NavigationMovements,
  StanceGraph, StallDetector, StuckWatchdog, TerrainView, TripMemory, WorldGeometry, createGuardedPhysicsPlugin, routeSpec,
} from '../../dist/body/navigation/index.js';
import { AStar, IndexedMinHeap, searchPath } from '../../dist/body/navigation/search.js';
import { budgetRank, canEnterStanceBucket, localEditSignature, pruneStanceBucket, routeDominates, stanceBucket, stanceKey } from '../../dist/body/navigation/stance-graph.js';
import { RegionGraph } from '../../dist/body/navigation/region-graph.js';
import { cell, offset } from '../../dist/body/navigation/terrain.js';
import { eligibleContinuousDry, footprintSupports, groundCorridor, jumpCorridor, verifyNavigationStep } from '../../dist/body/navigation/corridor.js';
import { hasExposedSurface, intersectRayBox, placementCells, raycastFirstHit } from '../../dist/body/navigation/work-geometry.js';
import { navigationGoal, preScreenWorkStances } from '../../dist/body/navigation/goals.js';
import { MiningCache, checkAdjacentDigSafety } from '../../dist/body/navigation/mining-cache.js';
import { admitDigExpansion, admitDigFast, admitDigWithQuote, breakable } from '../../dist/body/navigation/dig-admission.js';
import { collectBridgeClearanceCells, evaluateSafeDownwardDig } from '../../dist/body/navigation/edit-macros.js';
import { naturalScaffolds, naturalWaterLanding, safeClearance, startMove, toolAdmits } from '../../dist/body/navigation/movements.js';
import { checkBridge, edgeBrake, scaffoldSupply } from '../../dist/body/navigation/bridging.js';
import { forecastParkour } from '../../dist/body/navigation/parkour.js';
import { BARITONE_COEFFICIENTS, TripPlanner } from '../../dist/body/navigation/planner.js';
import { BoundedFrontierTracker, evaluatePrefixSegment, isAllowedPrefixEditWitness } from '../../dist/body/navigation/prefix-policy.js';
import { GlobalOscillationWatchdog, JourneyExits } from '../../dist/body/navigation/stuck-watchdog.js';
import { MOVE_TIMEOUT_CONFIRM_GRACE_MS, resolvePendingWriteGraceMs } from '../../dist/body/navigation/step-actions.js';
import { estimateJourneyTimeoutMs, shouldOrchestrateJourney } from '../../dist/body/navigation/journey-orchestrator.js';
import { installDismountFix } from '../../dist/body/navigation/dismount-physics.js';
import { classifyUnderwaterBreathBlock, countInventoryBoats, executeBoatCrossing, findInventoryBoat, isBoatEntity, isBoatItem, isMagmaColumnHazard, isUnderwaterAirPocketBlock, planBoatCrossing, planUnderwaterStagedRoute } from '../../dist/body/navigation/water-and-boat.js';
import { isStableWaterExit } from '../../dist/body/navigation/locomotion.js';
import { doorUseCells } from '../../dist/body/navigation/executor.js';

const require = createRequire(import.meta.url);
const data = minecraftData('1.20.1');
const Block = require('prismarine-block')('1.20.1');
const { Physics, PlayerState } = require('prismarine-physics');
const ChunkColumn = require('prismarine-chunk')('1.20.1');
const World = require('prismarine-world')('1.20.1');
const pfProto = Object.getOwnPropertyDescriptors(pathfinder.Movements.prototype);
const v = (x, y = 64, z = 0) => new Vec3(x, y, z);
const p3 = (x, y = 64, z = 0) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const xyz = (p) => ({ x: p.x, y: p.y, z: p.z });
const timing = () => ({ cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 });
const safe = { mode: 'safe' }, wild = { mode: 'wilderness' };
const reached = (r) => assert.equal(r.reached, true, JSON.stringify(r));
const immediate = () => new Promise((r) => setImmediate(r));
const mkT = (rawBlock) => new TerrainView({ rawBlock }).cached();
const mkMv = (terrain, spec, extra = {}) => new NavigationMovements({
  terrain, spec: routeSpec(spec), blockPolicy: new BlockWritePolicy(), worldProfile: 'local', dimension: 'overworld', ...extra,
});
const mkPlan = (spec, clock) => {
  const pl = new TripPlanner({ spec: routeSpec(spec), timing: timing(), now: clock, guard() {} });
  pl.clock = clock; return pl;
};

function course(defaultBlock = () => 'air') {
  const states = new Map();
  const getBlock = (pos) => {
    const at = cell(pos), k = key(at);
    const id = states.has(k) ? states.get(k) : data.blocksByName[defaultBlock(at)].defaultState;
    if (id === null) return null;
    const b = Block.fromStateId(id, 0); b.position = new Vec3(at.x, at.y, at.z); return b;
  };
  const put = (at, name, props = {}) => {
    if (name === null) { states.set(key(at), null); return; }
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0);
    states.set(key(at), Block.fromProperties(name, { ...b.getProperties(), ...props }, 0).stateId);
  };
  return { terrain: new TerrainView({ blockAt: getBlock }, data), getBlock, put };
}

function bindEntity(entity, start, vel, check) {
  for (const [f, init] of [['position', start], ['velocity', vel]]) {
    let val = Object.freeze(init);
    Object.defineProperty(entity, f, { get: () => val, set: (n) => { assert.ok(check(), f); val = Object.freeze(n); } });
  }
}
const mkControls = () => Object.fromEntries(['forward', 'back', 'left', 'right', 'sneak', 'jump', 'sprint'].map((k) => [k, false]));

class NavWorld extends EventEmitter {
  constructor({ length = 6, width = 1, ceiling = 72, start = v(0.5, 64, 0.5), material = 0 } = {}) {
    super();
    Object.assign(this, { length, width, ceiling, material, epoch: 1, ms: 0, seq: 0, cells: new Map(), writes: [], poses: [], inputs: [], gotos: 0 });
    const bot = this.bot = new EventEmitter();
    const entity = { yaw: 0, pitch: 0, height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: true, effects: {} };
    bindEntity(entity, start, v(0, 0, 0), () => this.inPhysics);
    this.controls = mkControls();
    Object.assign(bot, {
      entity, entities: {}, version: '1.20.1', registry: data, inventory: { slots: Array(46).fill(null) }, quickBarSlot: 0,
      jumpTicks: 0, jumpQueued: false, food: 20, game: { dimension: 'overworld' },
      blockAt: (p) => this.raw(p), pathfinder: { goto: () => { this.gotos++; assert.fail('goto'); } },
      getControlState: (k) => this.controls[k], setControlState: (k, b) => { this.inputs.push([this.ms, k, b]); this.controls[k] = b; },
      clearControlStates: () => { for (const k in this.controls) this.controls[k] = false; },
      lookAt: (pt) => { const at = entity.position; entity.yaw = Math.atan2(at.x - pt.x, at.z - pt.z); },
      setQuickBarSlot: (n) => { bot.quickBarSlot = n; },
    });
    this.physics = bot.physics = Physics(data, { getBlock: (p) => this.raw(p) });
    this.terrain = new TerrainView(bot, data); this.policy = new BlockWritePolicy();
    this.verifier = new PlacementVerifier(this, { timeoutMs: 12, digConfirmTimeoutMs: 12 });
    this.host = {
      bot, body: this, terrain: this.terrain, blockPolicy: this.policy, worldProfile: 'local', verifier: this.verifier,
      dimension: () => 'overworld', rawBlock: (p) => this.raw(p), sendDig: (b) => this.dig(b), useDoor: (p) => this.use(p),
      now: () => this.ms, sleep: (ms) => this.sleep(ms),
    };
    this.engine = new NavigationEngine(this.host); this.ctx = { epoch: 1, guard() {} };
  }
  raw(p) {
    const pos = v(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), k = key(pos);
    const id = this.cells.has(k) ? this.cells.get(k)
      : data.blocksByName[(pos.x < 0 || pos.x >= this.length || pos.z < 0 || pos.z >= this.width || pos.y >= this.ceiling || pos.y < 64) ? 'bedrock' : 'air'].defaultState;
    if (id === null) return null;
    const b = Block.fromStateId(id, 0); b.position = pos; return b;
  }
  put(p, name, props = {}) {
    if (name === null) { this.cells.set(key(p), null); return; }
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0);
    this.cells.set(key(p), Block.fromProperties(name, { ...b.getProperties(), ...props }, 0).stateId);
  }
  receipt(p) { const b = this.raw(p); this.emit('serverBlock', { epoch: 1, pos: xyz(p), state: b.name, stateId: b.stateId, properties: b.getProperties() }); }
  dig(b) { this.writes.push(['dig', key(b.position)]); this.put(b.position, 'air'); if (!this.predictionOnly) this.receipt(b.position); }
  use(p) {
    const b = this.raw(p); this.writes.push(['use', key(p)]); this.put(p, b.name, { ...b.getProperties(), open: true }); this.receipt(p);
    if (b.name.endsWith('_door')) { const q = v(p.x, p.y + (b.getProperties().half === 'upper' ? -1 : 1), p.z); this.put(q, b.name, { ...this.raw(q).getProperties(), open: true }); this.receipt(q); }
  }
  authoritativeCount(n) { return n === 'dirt' ? this.material : (this.stock?.[n] ?? 0); }
  authoritativeInventorySeq() { return this.seq; }
  async preparePlacement(packet, ctx) { ctx.guard(); this.bot.setControlState('jump', true); for (let i = 0; i < 10 && this.bot.entity.position.y < packet.pos.y + 1; i++) await this.sleep(50); return () => this.bot.setControlState('jump', false); }
  sendPlacement(packet, ctx) { ctx.guard(); this.writes.push(['place', key(packet.pos)]); this.put(packet.pos, packet.block); this.receipt(packet.pos); if (!this.noDebit) { this.material--; this.emit('serverInventory', { epoch: 1, seq: ++this.seq }); } }
  async sleep(ms) {
    for (let n = 0; n < ms; n += 50) {
      this.ms += 50; this.onTick?.();
      if (!this.freeze) { this.inPhysics = true; try { this.physics.simulatePlayer(new PlayerState(this.bot, this.controls), { getBlock: (p) => this.raw(p) }).apply(this.bot); } finally { this.inPhysics = false; } }
      this.poses.push(this.bot.entity.position.clone()); this.bot.emit('physicsTick');
    }
  }
  edges(from = v(0), spec = safe, goal = Goals.stand(v(4))) {
    const mv = mkMv(this.terrain.cached(), spec, { blockPolicy: this.policy, goal, scaffold: this.material ? 'dirt' : null, scaffoldCount: this.material, memory: this.engine.memory, entities: new EntityIndex(), hasTool: (b) => toolAdmits(this.host, b) });
    return [...mv.neighbors(mv.graph.identify(from))].filter(Boolean);
  }
  go(p, spec = safe) { return this.engine.run(Goals.stand(p), spec, this.ctx); }
  protect(min, max = min) { this.policy.addProtectedRegion({ id: 'home', worldProfile: 'local', dimension: 'overworld', min, max }); }
}

function parkourArena({ gap = 1, dy = 0, diagonal = false, creek = false, hurdle = false, depth = 2, narrow = false, start } = {}) {
  const bank = v(7, 64, narrow ? 0 : 6), dz = Number(diagonal), far = v(bank.x + gap + 1, 64 + dy, bank.z + dz * (gap + 1)), land = hurdle ? far.offset(1, 0, 0) : far;
  const w = new NavWorld({ length: 20, width: narrow ? 1 : 18, start: start ?? v(bank.x - 3 + 0.5, 64, bank.z - 3 * dz + 0.5) });
  for (let x = 0; x < w.length; x++) for (let z = 0; z < w.width; z++) {
    const near = diagonal && gap ? x + z <= bank.x + bank.z : x <= bank.x;
    const isFar = diagonal ? (gap ? x + z >= far.x + far.z : x >= far.x && z >= far.z) : x >= far.x;
    if (isFar) { for (let y = Math.min(64, land.y); y < Math.max(64, land.y); y++) w.put(v(x, y, z), dy > 0 ? 'stone' : 'air'); }
    else if (!near && gap) { if (hurdle) w.put(v(x, 64, z), 'oak_log'); else for (let y = 64 - depth; y < 64; y++) w.put(v(x, y, z), creek ? 'water' : 'air'); }
  }
  return { w, bank, land, dz };
}
function parkourEdges({ w, bank, land, dz }, spec = {}) {
  const out = [];
  for (let n = 0; n <= Math.min(bank.x, dz ? bank.z : Infinity); n++) for (const e of w.edges(v(bank.x - n, 64, bank.z - n * dz), spec, Goals.stand(land))) if (e.primitive === 'parkour' && key(e.parkour.takeoff) === key(bank) && key(e) === key(land)) out.push(e);
  return out;
}

function makeBridgeWorld({ gap = 3, dir = [1, 0], stairs = false, stock = [[40, 'dirt', 4]], runway = 0, start = 0 } = {}) {
  const body = createMineflayerDriver({ name: 'local' }); body.setEpoch(1);
  const p = (u, y) => v(dir[0] * u, y, dir[1] * u), server = new Map(), cache = new Map(), sends = [], confirmed = [];
  let ms = 0, inPhysics = false, pending = null, delivering = null;
  const bot = new EventEmitter(), entity = { yaw: 0, pitch: 0, eyeHeight: 1.62, width: 0.6, height: 1.8, onGround: true, effects: {} };
  bindEntity(entity, p(start, 64).offset(0.5, 0, 0.5), v(0, -0.0784, 0), () => inPhysics);
  const controls = mkControls();
  const raw = (q, ov) => {
    const c = q.floored(), id = key(c), u = c.x * dir[0] + c.z * dir[1], side = -c.x * dir[1] + c.z * dir[0];
    const bank = side === 0 && (u >= -runway && u <= 0 || !stairs && u >= gap + 1 && u <= gap + 3);
    const name = ov.has(id) ? ov.get(id) : c.y >= 80 || c.y < 48 || u < -runway - 2 || u > gap + 5 || Math.abs(side) > 2 ? null : c.y <= 61 || bank && c.y < 64 ? 'bedrock' : 'air';
    if (name === null) return null;
    const b = Block.fromStateId(data.blocksByName[name].defaultState, 0); b.position = c; return b;
  };
  const set = (q, name) => { cache.set(key(q), name); server.set(key(q), name); };
  const slot = (s, name, count, scope = {}) => {
    const item = count ? { name, count, slot: s, type: data.itemsByName[name].id } : null; bot.inventory.slots[s] = item;
    body.ledger.apply(bot, { windowId: 0, slot: s, item: item ? { present: true, itemId: item.type, itemCount: count } : { present: false } }, false);
    body.emit('serverInventory', { epoch: body.epoch, seq: body.ledger.seq, ...scope });
  };
  const physicalWorld = { getBlock: (q) => raw(q, server) };
  const tick = () => { ms += 50; inPhysics = true; try { bot.physics.simulatePlayer(new PlayerState(bot, controls), physicalWorld).apply(bot); } finally { inPhysics = false; } bot.emit('physicsTick'); };
  const w = { body, bot, controls, p, set, slot, sends, confirmed, tick, inject: null, afterConfirm: null };
  const pair = (r) => { if (r.block && r.debit && pending === r) { confirmed.push(key(r.p)); pending = null; w.afterConfirm?.(r); } };
  const block = (r, ov = {}) => { const pkt = { epoch: 1, dimension: 'overworld', pos: r.p, state: r.material, ...ov }; if (pkt.epoch === 1 && pkt.dimension === 'overworld' && key(r.p) === key(pkt.pos) && r.material === pkt.state) { set(r.p, r.material); r.block = true; } body.emit('serverBlock', pkt); pair(r); };
  const debit = (r, n = 1) => { slot(r.slot, r.material, body.ledger.item(r.slot).count - n); r.debit = n === 1; pair(r); };
  Object.assign(w, { block, debit });
  Object.assign(bot, {
    entity, registry: data, entities: {}, version: '1.20.1', inventory: { slots: Array(46).fill(null) }, food: 20, game: { dimension: 'overworld' }, quickBarSlot: 0, jumpTicks: 0, jumpQueued: false,
    blockAt: (q) => raw(q, cache), getControlState: (k) => controls[k], setControlState: (k, b) => { controls[k] = b; }, clearControlStates: () => { for (const k in controls) controls[k] = false; },
    lookAt: async (pt) => { const pos = entity.position; entity.yaw = Math.atan2(pos.x - pt.x, pos.z - pt.z); entity.pitch = Math.atan2(pt.y - pos.y - entity.eyeHeight, Math.hypot(pt.x - pos.x, pt.z - pos.z)); },
    setQuickBarSlot: (n) => { bot.quickBarSlot = n; },
    equip: async (item) => { if (item.slot >= 36 && item.slot <= 44) bot.setQuickBarSlot(item.slot - 36); else { const dst = 36 + bot.quickBarSlot, old = bot.inventory.slots[dst]; slot(item.slot, old?.name, old?.count ?? 0); slot(dst, item.name, item.count); } },
    _genericPlace: (sup, norm, opts) => {
      const r = { p: sup.position.plus(norm), material: bot.heldItem?.name, slot: 36 + bot.quickBarSlot, support: sup.position.clone(), normal: norm.clone(), delta: opts.delta.clone() };
      sends.push(r); pending = r; cache.set(key(r.p), r.material);
      delivering = immediate().then(async () => { tick(); if (w.inject) await w.inject(r); else { block(r); await immediate(); tick(); debit(r); } });
      return Promise.resolve();
    },
  });
  Object.defineProperty(bot, 'heldItem', { get: () => bot.inventory.slots[36 + bot.quickBarSlot] });
  bot.physics = Physics(data, physicalWorld);
  body.session = { bot, writeGeneration: 0, projectedDigs: new Set(), foregroundAnchors: [], navigationMemory: new TripMemory() };
  body.verifier = new PlacementVerifier(body, { timeoutMs: 150 });
  for (const [s, n, c] of stock) slot(s, n, c);
  const ctx = { bot, epoch: 1, stopGeneration: body.stopGeneration, signal: new AbortController().signal, guard() {}, wait: async (x) => x };
  const host = { ...body._navigationHost(ctx), now: () => ms, sleep: async (d) => { for (let i = 0; i < d; i += 50) tick(); } };
  const goal = Goals.stand(p(stairs ? 1 : gap + 1, stairs ? 65 : 64)), engine = new NavigationEngine(host);
  const bwSpec = { mode: 'wilderness', allowParkour: false, allowPillar: false, maxDropDown: 0, maxBreak: 0 };
  return Object.assign(w, {
    host, goal, engine, ctx,
    candidates: (tail = 350) => [...mkMv(body.terrain().cached(), bwSpec, { blockPolicy: body.blockPolicy, goal, bridgeSupply: scaffoldSupply(host, naturalScaffolds), placeConfirmTailMs: tail }).neighbors(startMove(p(0, 64), 0, routeSpec(bwSpec).maxPlace))].filter((e) => e?.primitive === 'BridgeAcross' || e?.primitive === 'StairBridge'),
    run: async (spec = bwSpec) => { const res = await engine.run(goal, spec, ctx); await delivering; return res; },
  });
}

// 1. A* search, heap, Pareto dominance, stance & region graphs
test('A* search, IndexedMinHeap, Pareto dominance, maxBucket=4, StanceGraph and RegionGraph', () => {
  const heap = new IndexedMinHeap();
  [1, 3, 2, 4].forEach((priority) => heap.set({ key: priority, priority }));
  assert.deepEqual(Array.from({ length: 4 }, () => heap.pop().priority), [1, 2, 3, 4]);
  let cmp = 0; const big = new IndexedMinHeap((a, b) => { cmp++; return a.priority - b.priority; });
  for (let i = 0; i < 4096; i++) big.set({ key: i, priority: i });
  cmp = 0; big.set({ key: 4095, priority: -1 });
  assert.ok(cmp <= 1 + Math.log2(4096) && big.pop().key === 4095);
  const solve = (g, from, to, est) => {
    const s = new AStar({ start: { hash: from }, heuristic: (n) => est(n.hash), neighbors: (p) => g[p.hash].map(([hash, cost]) => ({ hash, cost })) });
    for (;;) { const q = s.next(); if (q.status === 'exhausted') return { cost: Infinity, path: [], s }; if (q.node?.key === to) return { cost: q.node.g, path: searchPath(q.node).map((p) => p.hash), s }; }
  };
  const inc = solve({ s: [['a', 3], ['b', 1]], a: [['g', 3]], b: [['a', 1]], g: [] }, 's', 'g', (k) => (k === 'b' ? 4 : 0));
  assert.deepEqual([inc.cost, inc.path, inc.s.reopened], [5, ['b', 'a', 'g'], 1]);
  const dijkstra = (g, from, to) => {
    const rem = new Set(g.keys()), d = g.map(() => Infinity); d[from] = 0;
    while (rem.size) { let u; for (const n of rem) if (u === undefined || d[n] < d[u]) u = n; if (u === to || d[u] === Infinity) return d[to]; rem.delete(u); for (const [w, c] of g[u]) d[w] = Math.min(d[w], d[u] + c); }
  };
  let seed = 7963, unreach = 0; const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  for (let i = 0; i < 60; i++) {
    const g = Array.from({ length: 14 }, (_, u) => Array.from({ length: 14 }, (_, w) => w).filter((w) => w !== u && rand() < 0.14).map((w) => [w, Math.floor(rand() * 12)]));
    const exact = g.map((_, n) => dijkstra(g, n, 13)), rel = exact.map((n) => (Number.isFinite(n) ? Math.floor(rand() * (n + 1)) : 0));
    const r = solve(g, 0, 13, (w) => rel[w]); assert.equal(r.cost, exact[0]); if (r.cost === Infinity) unreach++;
  }
  assert.ok(unreach > 0);
  const st = { x: 2, y: 64, z: 3, medium: 'ground' };
  assert.equal(stanceKey({ ...st, velocity: p3(0, 0, 0) }), stanceKey({ ...st, velocity: p3(0.2, 0.1, 0) }));
  assert.notEqual(stanceKey(st), stanceKey({ ...st, medium: 'water' }));
  const base = { y: 64, z: 0, medium: 'ground', remainingBlocks: 1, remainingDoors: 1 }, air = { name: 'air', stateId: 0 };
  const undug = { ...base, x: 1, remainingBreak: 2 }, dugAdj = { ...base, x: 1, remainingBreak: 1, changes: new Map([['2,64,0', air]]) }, dugFar = { ...base, x: 1, remainingBreak: 1, changes: new Map([['10,64,0', air]]) };
  assert.deepEqual([localEditSignature(undug), localEditSignature(dugAdj), localEditSignature(dugFar), routeDominates(undug, dugAdj), routeDominates(undug, dugFar)], ['', '1,0,0:0;', '', false, true]);
  for (const k of ['scaffoldRemaining', 'remainingTools']) {
    assert.deepEqual([routeDominates({ ...base, [k]: new Map([[1, 2]]) }, { ...base, [k]: new Map([[1, 1]]) }), routeDominates({ ...base, [k]: new Map([[1, 1]]) }, { ...base, [k]: new Map([[1, 2]]) })], [true, false]);
  }
  const tracker = new BoundedFrontierTracker(4), evicted = [];
  for (const [k, g, o] of [['a', 100, 1], ['b', 50, 2], ['a', 20, 3]]) tracker.offer({ key: k, h: 5, g, order: o, prefixable: true, parent: { key: 'root', parent: null } });
  assert.deepEqual([tracker.items.length, tracker.items[0].key, tracker.items[0].g], [2, 'a', 20]);
  const astar = new AStar({ start: { x: 0, y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 4, remainingDoors: 2 }, key: stanceBucket, dominates: routeDominates, onEvict: (k) => { evicted.push(k); tracker.remove(k); }, *neighbors() {} });
  assert.equal(astar.maxBucket, 4);
  const worse = astar.offer({ x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 2, remainingBlocks: 4, remainingDoors: 2, localEditSig: '' }, 50, { key: 'root' });
  worse.prefixable = true; tracker.offer(worse);
  astar.offer({ x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 4, remainingBlocks: 4, remainingDoors: 2, localEditSig: '' }, 20, { key: 'root' });
  assert.ok(evicted.includes(worse.key) && !tracker.keys.has(worse.key));
  const bKey = stanceBucket({ x: 3, y: 64, z: 0, medium: 'ground' });
  const lbls = [0, 1, 2, 3].map((i) => { const l = astar.offer({ x: 3, y: 64, z: 0, medium: 'ground', remainingBreak: 3, remainingBlocks: 4, remainingDoors: 2, localEditSig: `s${i}` }, (i + 1) * 10, { key: 'root' }); l.prefixable = true; tracker.offer(l); return l; });
  assert.equal(astar.buckets.get(bKey).size, 4);
  assert.ok(astar.offer({ x: 3, y: 64, z: 0, medium: 'ground', remainingBreak: 3, remainingBlocks: 4, remainingDoors: 2, localEditSig: 's4' }, 15, { key: 'root' }));
  assert.ok(evicted.includes(lbls[3].key) && !tracker.keys.has(lbls[3].key));
  const bSet = new Set([10, 20, 30, 40].map((g, i) => ({ g, order: i + 1, data: { x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: i === 1 ? 5 : 1, remainingBlocks: 0, remainingDoors: 0, localEditSig: `k${i}` } })));
  assert.deepEqual([canEnterStanceBucket(bSet, { x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 1, remainingBlocks: 0, remainingDoors: 0, localEditSig: 'new' }, 25, routeDominates), canEnterStanceBucket(bSet, { x: 2, y: 64, z: 0, medium: 'ground', remainingBreak: 1, remainingBlocks: 0, remainingDoors: 0, localEditSig: 'slow' }, 50, routeDominates, 4)], [true, false]);
  const b2 = new AStar({ start: { x: 0, y: 64, z: 0, medium: 'ground', remainingBreak: 3, remainingBlocks: 3, remainingDoors: 2 }, key: stanceBucket, dominates: routeDominates, *neighbors() {} });
  const k5 = stanceBucket({ x: 5, y: 64, z: 0, medium: 'ground' });
  for (const [g, brk, blk] of [[10, 1, 2], [20, 2, 1], [30, 3, 3], [40, 0, 3]]) { const o = b2.offer({ x: 5, y: 64, z: 0, medium: 'ground', remainingBreak: brk, remainingBlocks: blk, remainingDoors: 2 }, g, null); if (o) pruneStanceBucket(b2, k5, o, 2); }
  assert.deepEqual([b2.buckets.get(k5).size, Math.max(...[...b2.buckets.get(k5)].map((l) => budgetRank(l.data)))], [2, 6.5]);
  const w = new NavWorld(); w.put(v(1, 69), 'stone'); w.put(v(1, 66), 'water'); w.put(v(2, 69), 'stone');
  assert.ok(w.terrain.at(v(1, 69)) === w.terrain.at(v(2, 69)) && Object.isFrozen(w.terrain.at(v(1, 69)).properties));
  assert.deepEqual(new StanceGraph(w.terrain.cached()).column(1, 0, 64, 71).map((n) => [n.y, n.medium]), [[70, 'ground'], [66, 'water'], [64, 'ground']]);
  const regions = new RegionGraph(), rA = { x: 15, y: 63, z: 15, medium: 'ground' }, rB = { x: 16, y: 64, z: 15, medium: 'ground' };
  regions.observe(rA, rB); assert.deepEqual(regions.hint(rA, rB, () => 0, 1), { from: rA, to: rB, kind: 'ramp' });
  regions.invalidate({ x: 16, y: 63, z: 16 }); assert.equal(regions.hint(rA, rB, () => 0, 1), null);
});

// 2. Route policy, TerrainView, corridor/clearance and WorldGeometry pure math
test('routeSpec, safeClearance, TerrainView descriptors/fences/skyCache, corridor/step math and WorldGeometry', async () => {
  const sSpec = routeSpec('safe'), wSpec = routeSpec('wilderness');
  assert.ok(Object.isFrozen(sSpec));
  assert.deepEqual([sSpec.allowParkour, sSpec.allowLongParkour, sSpec.allowBridge, sSpec.allowPillar], [true, true, false, false]);
  assert.deepEqual([wSpec.allowBridge, wSpec.allowPillar, wSpec.maxBreak, wSpec.maxPlace, wSpec.firstSegmentMs], [true, true, 16, 16, 65]);
  assert.deepEqual([routeSpec({ mode: 'wilderness', maxBreak: 99, maxPlace: 99 }).maxBreak, routeSpec({ mode: 'safe', maxBreak: 5 }).maxBreak, routeSpec({ allowLongParkour: false }).allowLongParkour], [32, 2, false]);
  const captured = [];
  const fakeDriver = {
    session: { combat: false, shieldRaised: false, ended: false, gate: { done: true } }, ledger: { item: () => null }, epoch: 1, profile: { name: 't' }, _activeHold: null, _releaseActiveHold() {},
    terrain: () => new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }),
    operation: (_c, fn) => fn({ bot: { entity: { position: p3(0.5, 64, 0.5), onGround: true }, inventory: { slots: [] }, game: { dimension: 'overworld' } }, guard() {}, signal: new AbortController().signal, isReflex: false }),
    runNavigation: async (_g, spec) => { captured.push(spec); return { reached: true, pos: p3(5.5, 64, 0.5), edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' }; },
  };
  await moveExecutorMethods.v5Move.call(fakeDriver, { to: p3(5), route: 'safe' });
  await moveExecutorMethods.v5Move.call(fakeDriver, { to: p3(5), route: 'safe', maxBreak: 1, maxPlace: 1 });
  assert.deepEqual([captured[0].maxBreak, captured[0].maxPlace, captured[1].maxBreak, captured[1].maxPlace], [0, 0, 1, 1]);
  const c = course(({ y }) => (y < 64 ? 'stone' : 'air'));
  for (const n of ['sand', 'gravel', 'mud', 'deepslate', 'tuff']) assert.deepEqual([safeClearance(c.terrain.describe(n), { bank: true }), safeClearance(c.terrain.describe(n))], [true, false]);
  for (const n of ['stone_bricks', 'chest', 'farmland', 'oak_door']) assert.equal(safeClearance(c.terrain.describe(n), { bank: true }), false);
  assert.equal(safeClearance(c.terrain.describe({ name: 'oak_leaves', properties: { persistent: true } })), false);
  const w = new NavWorld();
  for (let layers = 1; layers <= 8; layers++) {
    w.put(v(1), 'snow', { layers }); const b = w.terrain.at(v(1)), e = w.edges().find((m) => m.x === 1 && m.y === 64 + b.maxY);
    assert.deepEqual([b.maxY, e?.kind, w.terrain.canStepBetween(v(0), e, { jump: false })], [(layers - 1) / 8, b.maxY > 0.6 ? 'jump' : 'walk', b.maxY <= 0.6]);
  }
  w.put(v(1), 'air');
  for (const [n, pr] of [['stone_slab', { type: 'top' }], ['oak_stairs', { half: 'top' }], ['oak_trapdoor', { half: 'bottom', open: false }]]) { w.put(v(1, 65), n, pr); assert.equal(w.terrain.hasBodyClearance(v(1)), false); }
  w.put(v(1, 65), 'air');
  for (const [type, h] of [['bottom', 0.5], ['top', 1], ['double', 1]]) { w.put(v(1), 'stone_slab', { type, waterlogged: false }); assert.ok(w.terrain.at(v(1)).maxY === h && w.terrain.hasBodyClearance(v(1), 64 + h)); }
  for (const n of ['oak_fence', 'cobblestone_wall']) { w.put(v(1), n); assert.equal(w.terrain.at(v(1)).isSolidFloor, false); }
  assert.deepEqual([w.terrain.describe('powder_snow').isHazard, w.terrain.describe('packed_ice').isIce, w.terrain.describe({ name: 'pointed_dripstone', properties: { vertical_direction: 'up', thickness: 'tip' } }).isSolidFloor], [true, true, false]);
  for (const cl of ['ladder', 'vine', 'scaffolding', 'twisting_vines', 'weeping_vines', 'cave_vines']) assert.equal(w.terrain.describe(cl).isClimbable, true);
  c.put(p3(1), 'water'); c.put(p3(2), 'kelp'); c.put(p3(3), 'oak_slab', { type: 'bottom', waterlogged: true }); c.put(p3(4), 'oak_slab', { type: 'top', waterlogged: true }); c.put(p3(5), 'stone');
  const split = new TerrainView({ blockAt: c.getBlock }, data, { isNavBlocked: (k) => k === '5,64,0', isWriteFenced: (k) => k === '1,64,0' });
  assert.deepEqual([split.isNavBlocked(p3(5)), split.isWriteFenced(p3(5)), split.isNavBlocked(p3(1)), split.isWriteFenced(p3(1)), split.at(p3(1)).fenced, split.at(p3(5)).fenced, split.at(p3(1)).isWaterVolume, split.at(p3(2)).isWaterVolume, split.at(p3(3)).isWaterVolume], [true, false, false, true, false, true, true, true, false]);
  assert.deepEqual([split.hasCollisionOcclusion(p3(3, 63), p3(0, 1, 0)), split.hasCollisionOcclusion(p3(4, 63), p3(0, 1, 0)), split.hasCollisionOcclusion(p3(0), p3(1, 0, 0)), split.breathable(p3(0, 65)), split.breathable(p3(1)), split.breathable(offset(p3(4), 0.5, 0.75, 0.5))], [true, false, false, true, false, false]);
  const roof = { block: 'stone', unloaded: false, fenced: false };
  const skyT = new TerrainView({ rawBlock: ({ x, y, z }) => (y <= 63 ? 'stone' : x === 0 && z === 0 && y === 68 ? (roof.unloaded ? null : roof.block) : 'air'), isNavBlocked: (k) => roof.fenced && k === '0,68,0' });
  const sGoal = Goals.surface({ minY: 64 }), feet = { x: 0, y: 64, z: 0, medium: 'ground' }, snap1 = skyT.cached();
  assert.deepEqual([sGoal.isEnd(feet, snap1), sGoal.isEnd(feet, snap1.withChanges(new Map([['0,68,0', skyT.describe('air')]])))], [false, true]);
  roof.block = 'air'; assert.equal(sGoal.isEnd(feet, skyT.cached()), true);
  roof.unloaded = true; assert.equal(Goals.surface({ minY: 64 }).isEnd(feet, skyT), false);
  roof.unloaded = false; roof.fenced = true; assert.equal(Goals.surface({ minY: 64 }).isEnd(feet, skyT), false);
  roof.fenced = false; assert.equal(Goals.surface({ minY: 64 }).isEnd(feet, skyT), true);
  const ledge = course(({ x, y, z }) => (x === 0 && y === 63 && z >= 0 && z <= 3 ? 'stone' : 'air'));
  for (const ov of [0.01, 0.15, 0.29, 0.30, 0.31]) assert.equal(Boolean(footprintSupports(ledge.terrain, p3(1 + ov, 64, 0.5)).length), ov < 0.3);
  ledge.put(p3(1, 65), 'bedrock'); assert.equal(footprintSupports(ledge.terrain, p3(1.15, 64, 0.5)).length, 0);
  const stairs = (h) => course(({ x, y, z }) => (x < 0 || x > 3 || z !== 0 || y < 64 + x || y >= 64 + x + h ? 'bedrock' : 'air'));
  const roomy = stairs(3), low = stairs(2);
  for (let x = 0; x < 3; x++) { const pr = jumpCorridor(roomy.terrain, p3(x, 64 + x), p3(x + 1, 65 + x)); assert.ok(pr && pr.crest >= 65 + x && pr.crest < 65 + x + 0.252 && !jumpCorridor(low.terrain, p3(x, 64 + x), p3(x + 1, 65 + x))); }
  const stC = course(({ y }) => (y < 64 ? 'stone' : 'air')), from = p3(0.42, 64, 0.53), to = p3(1.47, 64, 0.56);
  const step = (ov) => verifyNavigationStep({ from, to, terrain: stC.terrain, ...ov });
  assert.deepEqual(step(), { pos: to, jump: false }); assert.equal(step({ inside: (q) => q.x <= to.x }), null);
  stC.put(p3(1), 'stone_slab', { type: 'bottom' }); assert.deepEqual(step(), { pos: { ...to, y: 64.5 }, jump: false });
  stC.put(p3(1), 'stone'); assert.deepEqual(step(), { pos: { ...to, y: 65 }, jump: true });
  stC.put(p3(0, 67), 'stone'); assert.deepEqual([step(), step({ to: from, kind: 'hold' }).jumpClear], [null, false]);
  stC.put(p3(1), 'water'); assert.equal(step(), null);
  stC.put(p3(1), 'air'); stC.put(p3(1, 63), 'air'); assert.deepEqual([step({ maxDropDown: 0 }), step()], [null, { pos: { ...to, y: 63 }, jump: false }]);
  const lip = course(({ x, y }) => (x <= 0 && y < 64 ? 'stone' : 'air'));
  assert.deepEqual(verifyNavigationStep({ from: p3(0.8, 64, 0.5), to: p3(1.04, 64, 0.5), terrain: lip.terrain, maxDropDown: 0, velocity: p3(0.01, 0, 0) }), { pos: p3(1.04, 64, 0.5), jump: false });
  for (const ov of [{ velocity: p3(0.2, 0, 0) }, { kind: 'knockback' }, { kind: 'sprint' }, { to: p3(1.3, 64, 0.5) }]) assert.equal(verifyNavigationStep({ from: p3(0.8, 64, 0.5), to: p3(1.04, 64, 0.5), terrain: lip.terrain, maxDropDown: 0, ...ov }), null);
  assert.ok(groundCorridor(stC.terrain, p3(0), p3(1)));
  const wgW = new NavWorld({ length: 9 }); wgW.put(v(0), 'snow', { layers: 8 }); wgW.put(v(5, 66), 'stone');
  const g = new WorldGeometry(wgW.terrain), pose = WorldGeometry.pose({ position: v(0.5, 64.875, 0.5) });
  assert.ok(g.hit('dig', pose, v(5, 66)) && !g.hit('dig', { ...pose, feet: v(0.32, 64.875, 0.5) }, v(5, 66)) && Goals.reachFace([v(5, 66)], 'dig', wgW.terrain).coverage(v(0, 64.875)) === 0 && g.plan('dig', v(1), v(5, 66)));
  const snW = new NavWorld({ length: 5, ceiling: 68 }); snW.put(v(1, 65), 'stone_slab', { type: 'top' }); snW.put(v(3, 65), 'stone');
  const sg = new WorldGeometry(snW.terrain), sOpts = { jump: false, allowSupport: (_, s) => s.x === 3 };
  assert.ok(!sg.plan('place', v(0), v(2, 65), sOpts) && sg.plan('place', v(0), v(2, 65), { ...sOpts, sneak: true }) && !sg.ready('place', { feet: v(0.5, 64, 0.5) }, v(2, 65), sOpts) && sg.ready('place', { feet: v(0.5, 64, 0.5), eyeHeight: 1.62 }, v(2, 65), { ...sOpts, sneak: true }));
  assert.ok(intersectRayBox({ x: 0, y: 0.5, z: 0.5 }, { x: 1, y: 0, z: 0 }, 5, [2, 0, 0, 3, 1, 1]) && !intersectRayBox({ x: 0, y: 0.5, z: 0.5 }, { x: 0, y: 1, z: 0 }, 5, [2, 0, 0, 3, 1, 1]));
  assert.deepEqual(raycastFirstHit(split, p3(0.5, 64.5, 0.5), p3(2.5, 64.5, 0.5), { stopAtFluid: true })?.pos, p3(1));
  assert.deepEqual([hasExposedSurface(split, p3(5), { openFace: true }), placementCells(p3(1), { footprint: [p3(1), p3(1, 65)] }), placementCells(p3(1), { anchor: p3(2) })], [true, [p3(1), p3(1, 65)], null]);
  assert.deepEqual([sg.diagnoseHit('dig', { feet: v(0.5, 64, 0.5), width: 0.6, height: 1.8, eyeHeight: 1.62 }, v(3, 65)).reason, sg.diagnoseHit('dig', { feet: v(0.5, 64, 0.5), width: 0.6, height: 1.8, eyeHeight: 1.62 }, v(9, 65)).reason], ['occluded', 'out_of_reach']);
});

// 3. Goals: unified contract, reachFace, preScreen, Goals.work, pickup, within, retreatFrom, journey goals
test('Goals unified contract, reachFace gradient/preScreen, Goals.work, pickup, within, retreatFrom and journey goals', async () => {
  const t = mkT(({ x, y, z }) => (y <= 63 ? 'bedrock' : x === 10 && y === 64 && z === 0 ? 'chest' : x === 10 && y === 70 && z === 0 ? 'iron_ore' : x === 5 && (z === 1 || z === 2) && (y === 64 || y === 65) ? 'stone' : 'air'));
  const threat = { position: p3(0.5, 64, 0.5), eyeHeight: 1.62 };
  for (const g of [
    Goals.stand(p3(3)), Goals.within(p3(3.5, 64, 0.5), 1.5), Goals.reachFace([p3(10)], 'use', t, { reach: 3 }),
    Goals.pickup(() => ({ position: p3(4.5, 64, 0.5), isValid: true })), Goals.entityBand(() => ({ position: p3(4.5, 64, 0.5), width: 0.6, height: 1.8, isValid: true }), t, { min: 1, max: 3 }),
    Goals.retreatFrom(() => threat, 7, { rangedOrigins: [threat], terrain: t }), Goals.withLeash(Goals.within(p3(3.5, 64, 0.5), 1.5), { pos: p3(0), radius: 12 }),
    navigationGoal(new GoalSet({ kind: 'point', targets: [{ id: 'a', ref: p3(3) }] }), t),
  ]) for (const fn of ['lowerBound', 'anchors', 'matches', 'editExcluded']) assert.equal(typeof g[fn], 'function');
  assert.ok(Goals.away(v(0), 3).isEnd(v(4)));
  const oreT = mkT(({ x, y, z }) => (y <= 63 ? 'stone' : x === 10 && y === 64 && z === 0 ? 'iron_ore' : 'air'));
  const digG = Goals.reachFace([p3(10)], 'dig', oreT); let prev = Infinity;
  for (let x = 2; x <= 5; x++) { const h = digG.lowerBound(p3(x)); assert.ok(h > 0 && h < prev); prev = h; }
  assert.deepEqual([digG.lowerBound(p3(6)), digG.isEnd(p3(6)), Goals.reachFace([p3(10, 70)], 'place', oreT).lowerBound(p3(10))], [0, true, 0]);
  const fT = mkT(({ x, y, z }) => (x === 0 && y === 64 && z === 0 ? 'oak_fence' : x === 0 && y === 68 && z === 0 ? 'water' : 'air'));
  const sT = mkT(({ x, y, z }) => (x === 0 && y === 63 && z === 0 ? { name: 'stone_slab', properties: { type: 'bottom', waterlogged: false } } : x === 0 && y === 65 && z === 0 ? 'water' : 'air'));
  assert.deepEqual([Goals.reachFace([p3(0)], 'dig', fT).isEnd({ x: 0, y: 68, z: 0, medium: 'water' }), Goals.reachFace([p3(0)], 'dig', fT).lowerBound({ x: 0, y: 68, z: 0, medium: 'water' }), Goals.reachFace([p3(0)], 'place', sT, { jump: false }).isEnd({ x: 0, y: 65, z: 0, medium: 'water' }), Goals.reachFace([p3(0)], 'place', sT, { jump: false }).lowerBound({ x: 0, y: 65, z: 0, medium: 'water' })], [true, 0, true, 0]);
  const psT = new TerrainView({ rawBlock: ({ x, y, z }) => (y <= 63 ? 'stone' : (x === 0 || x === 1) && y === 64 && z === 0 ? 'iron_ore' : x === -1 && y === 64 && z === 0 ? 'water' : 'air') });
  const stances = preScreenWorkStances([p3(0), p3(1)], 'dig', psT.cached(), { reach: 3 });
  assert.ok(stances.size > 0 && !stances.has('-1,64,0') && stances.has('0,64,1'));
  const rfG = Goals.reachFace([p3(0), p3(1)], 'dig', psT, { reach: 3 }), psC = psT.cached();
  assert.deepEqual([[...rfG.matchSteps(p3(20), psC)].length, [...rfG.matchSteps(p3(20), psC.withChanges(new Map([['20,64,0', psT.describe('air')]])))].length], [0, 2]);
  const cMv = mkMv(t, { mode: 'wilderness', maxBreak: 8, maxPlace: 8 }, { goal: Goals.reachFace([p3(10)], 'use', t, { reach: 3 }), bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 8, held: true }], scaffold: 'cobblestone', scaffoldCount: 8 });
  assert.equal([...cMv.neighbors(startMove(p3(4), 8, 8))].filter(Boolean).some((e) => e.primitive === 'PillarUp'), false);
  [...cMv.neighbors(startMove(p3(9), 8, 8))]; assert.equal(cMv.denials.has('zone_denied'), false);
  const hMv = mkMv(t, { mode: 'wilderness', maxBreak: 8, maxPlace: 8 }, { goal: Goals.reachFace([p3(10, 70)], 'dig', t), bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 8, held: true }], scaffold: 'cobblestone', scaffoldCount: 8 });
  assert.equal([...hMv.neighbors(startMove(p3(9), 8, 8))].filter(Boolean).some((e) => e.primitive === 'PillarUp'), true);
  const retG = navigationGoal(Goals.retreatFrom(() => threat, 7, { rangedOrigins: [threat], terrain: t }), t);
  const rPlan = await mkPlan('safe', () => performance.now()).plan(startMove(p3(4), 0, 0), mkMv(t, 'safe', { goal: retG, startPos: p3(4), sprintAvailable: true }), retG, { prefix: false });
  assert.ok(rPlan.kind === 'goal' && !t.clearRay(p3(0.5, 65.62, 0.5), p3(rPlan.path.at(-1).x + 0.5, rPlan.path.at(-1).y + 1.62, rPlan.path.at(-1).z + 0.5)));
  const rockT = mkT(({ x, y, z }) => (y <= 63 ? (x === 2 && y === 60 && z === 0 ? 'iron_ore' : 'stone') : 'air'));
  const wg = navigationGoal(Goals.work({ op: 'dig', targets: [p3(2, 60), p3(3, 60)], reach: 4.5 }, 'wilderness'), rockT);
  assert.deepEqual([wg.wantLowerFor(p3(2), rockT), wg.wantLowerFor(p3(2, 59), rockT), wg.lowerBound(p3(2, 63)) > 0, wg.lowerBound({ x: 2, y: 63, z: 0, changes: new Map([['2,62,0', rockT.describe('air')]]) })], [true, false, true, 0]);
  const flatT = mkT(({ y }) => (y <= 63 ? 'bedrock' : 'air')), obsT = mkT(({ x, y, z }) => (y <= 63 ? 'bedrock' : x === 0 && y === 64 && z === 0 ? { name: 'oak_trapdoor', properties: { facing: 'west', open: true, half: 'bottom' } } : 'air'));
  assert.deepEqual([Goals.pickup(() => ({ position: p3(1.95, 64, 0.5), isValid: true })).isEnd(p3(0), flatT), Goals.pickup(() => ({ position: p3(2.08, 64, 0.5), isValid: true })).isEnd(p3(0), flatT), Goals.pickup(() => ({ position: p3(1.95, 64, 0.5), isValid: true })).isEnd(p3(0), obsT)], [true, false, false]);
  const wallT = mkT(({ x, y, z }) => (y <= 63 || (x === 3 && (y === 64 || y === 65) && z === 0) ? 'bedrock' : 'air'));
  assert.deepEqual([Goals.within(p3(2.5, 64.5, 0.5), 0.25).isEnd(p3(2), wallT), Goals.within(p3(2.95, 64, 0.5), 0.1).isEnd(p3(2), wallT), Goals.within(p3(2.1, 64, 0.5), 0.25).isEnd(p3(2), wallT)], [false, false, true]);
  const jW = (blk) => new TerrainView({ rawBlock: ({ x, y }) => (y === 48 || (x === 0 && y === 52) ? 'stone' : blk && x === 0 && y === 90 ? null : 'air') });
  assert.deepEqual([Goals.surface().isEnd(p3(0, 49), jW(false)), Goals.surface().isEnd(p3(0, 53), jW(false)), Goals.surface({ minY: 56 }).isEnd(p3(0, 53), jW(false)), Goals.surface().isEnd(p3(0, 53), jW(true)), Goals.level({ y: 49, near: { x: 0.5, z: 0.5 }, range: 0.1 }).isEnd(p3(0, 49), jW(false)), Goals.overland({ x: 0.5, z: 0.5 }).isEnd(p3(0, 53), jW(false))], [false, true, false, false, true, true]);
});

// 4. MiningCache, dig-admission, edit-macros, edit-moves, avoidDrops, diagonal, shoreFoothold & naturalWaterLanding
test('MiningCache, dig-admission, edit-macros, edit-moves, avoidDrops, diagonal, ShoreFoothold and naturalWaterLanding', async () => {
  const cache = new MiningCache({ maxEntries: 64 }); let n = 0;
  assert.equal(cache.getOrCompute('stone#1', 'pick:1', () => ({ price: ++n * 10 })), cache.getOrCompute('stone#1', 'pick:1', () => ({ price: ++n * 10 })));
  assert.deepEqual([n, cache.hits, cache.misses], [1, 1, 1]);
  for (let i = 0; i < 80; i++) cache.getOrCompute(`b#${i}`, 'hand', () => ({ price: i }));
  assert.ok(cache.size <= 64);
  const lavaT = mkT(({ x, y, z }) => (x === 0 && y === 64 && z === 0 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'lava' : 'air'));
  const gravT = mkT(({ x, y, z }) => (x === 0 && y === 64 && z === 0 ? 'stone' : x === 0 && y === 65 && z === 0 ? 'gravel' : 'air'));
  const watT = mkT(({ x, y, z }) => (x === 0 && y === 64 && z === 0 ? 'stone' : x === 0 && y === 65 && z === 0 ? 'water' : 'air'));
  assert.deepEqual([checkAdjacentDigSafety(lavaT, p3(0)), checkAdjacentDigSafety(gravT, p3(0)), checkAdjacentDigSafety(watT, p3(0), { allowWater: false }).ok, checkAdjacentDigSafety(watT, p3(0), { allowWater: true }).ok, admitDigFast(lavaT, { feet: p3(-1) }, p3(0)).ok, breakable(lavaT.at(p3(0)))], [{ ok: false, reason: 'lava_hazard' }, { ok: false, reason: 'falling_hazard' }, false, true, false, true]);
  const pose = { feet: p3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 };
  for (const [fn, ok] of [
    [({ x, y, z }) => (x === 0 && y === 63 && z === 0 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'stone' : x === 1 && y === 63 && z === 0 ? 'lava' : 'air'), false],
    [({ x, y, z }) => (y <= 63 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'stone' : x === 1 && y === 65 && z === 0 ? 'pointed_dripstone' : 'air'), false],
    [({ x, y, z }) => (y <= 63 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'stone' : x === 1 && y === 65 && z === 0 ? 'water' : 'air'), false],
    [({ x, y, z }) => (y <= 63 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'stone' : 'air'), true],
  ]) { const t = mkT(fn); assert.equal(admitDigExpansion({ terrain: t, pose, targetPos: p3(1), block: t.at(p3(1)), allowWater: true, costMs: 300 }).ok, ok); }
  const natT = mkT(({ x, y, z }) => (y <= 63 ? 'bedrock' : x === 1 && z === 0 && (y === 64 || y === 65) ? 'sand' : x === 0 && z === 0 && y === 66 ? 'stone' : x === 0 && z === 0 && y === 67 ? 'sand' : x === 2 && z === 0 && y === 64 ? 'stone' : x === 2 && z === 1 && y === 64 ? 'water' : 'air'));
  assert.deepEqual([admitDigWithQuote({ terrain: natT, pose: { ...pose, width: 0.6, height: 1.8 }, targetPos: p3(1), mockedCostMs: 200 }).ok, admitDigWithQuote({ terrain: natT, pose: { ...pose, width: 0.6, height: 1.8 }, targetPos: p3(0, 66), mockedCostMs: 200 }).reason], [true, 'unsafe_edit']);
  const natMv = mkMv(natT, wild, { goal: Goals.stand(v(4)), hasTool: () => true, miningCost: () => 200, oxygenLevel: 12 });
  assert.equal([...natMv.neighbors(startMove(v(0), 16, 0))].find((e) => e?.x === 1 && e.y === 64)?.toBreak.length, 2);
  const s0 = startMove(p3(0), 4, 4);
  natMv.digPrice(natT, s0, p3(1), natT.at(p3(1)), s0.remainingTools, s0.hand);
  natMv.digPrice(natT, s0, p3(1, 65), natT.at(p3(1)), s0.remainingTools, s0.hand);
  assert.ok(natMv.miningCache.hits >= 1);
  assert.deepEqual([
    evaluateSafeDownwardDig(mkT(({ y }) => (y <= 61 ? 'stone' : y === 63 ? 'dirt' : 'air')), p3(0), { maxDropDown: 3 }).landing.y,
    evaluateSafeDownwardDig(mkT(({ x, y, z }) => (y === 63 ? 'dirt' : x === 0 && y === 61 && z === 0 ? 'lava' : y <= 60 ? 'stone' : 'air')), p3(0), { maxDropDown: 3 }).reason,
    evaluateSafeDownwardDig(mkT(({ y }) => (y === 63 ? 'dirt' : y <= 50 ? 'stone' : 'air')), p3(0), { maxDropDown: 3 }).reason,
  ], [62, 'lava_hazard', 'drop_hazard']);
  assert.deepEqual(collectBridgeClearanceCells(mkT(({ x, y, z }) => (y <= 63 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'grass' : x === 1 && y === 65 && z === 0 ? 'stone' : 'air')), p3(0), p3(1)), [p3(1)]);
  for (const [floor, outlet, maxDrop, ok] of [['bedrock', true, 1, true], ['air', true, 3, false], [null, true, 3, false], ['lava', true, 3, false], ['bedrock', false, 3, false], ['bedrock', true, 0, false]]) {
    const c = course(() => 'bedrock'); c.put(p3(0), 'air'); c.put(p3(0, 65), 'air'); c.put(p3(0, 63), 'dirt'); c.put(p3(0, 62), floor);
    if (outlet) { c.put(p3(1, 63), 'air'); c.put(p3(1, 64), 'air'); }
    const e = [...mkMv(c.terrain, { mode: 'wilderness', maxBreak: 2, maxPlace: 0, maxDropDown: maxDrop }, { goal: Goals.level({ y: 63 }), miningCost: () => 300, hasTool: () => true, blockPolicy: { canEditForNavigation: () => ({ allowed: true }) } }).neighbors(startMove({ ...p3(0), medium: 'ground' }, 2, 0))].find((x) => x?.primitive === 'LowerShaft');
    assert.equal(Boolean(e), ok);
    if (e) assert.deepEqual([e.toBreak, e.cutWitness, e.outlet], [[p3(0, 63)], p3(0, 62), p3(1, 63)]);
  }
  const adMv = mkMv(mkT(({ x, y, z }) => (x < 0 || x > 4 || z < 0 || z > 2 || y <= 63 || y >= 67 ? 'bedrock' : 'air')), safe, { goal: Goals.stand(v(4)), avoidDrops: [p3(2.5, 64, 0.5)] });
  assert.ok(adMv.edge(startMove(v(1), 0, 0), { x: 2, y: 64, z: 0, medium: 'ground' }, 'walk', 'walk', 235).cost >= 6000 && adMv.edge(startMove(v(1), 0, 0), { x: 1, y: 64, z: 1, medium: 'ground' }, 'walk', 'walk', 235).cost < 500);
  const diagW = new NavWorld({ length: 5, width: 5, start: v(1.5, 64, 1.5) });
  assert.ok(diagW.edges(v(1, 64, 1)).some((e) => e.primitive === 'diagonal' && e.x === 2 && e.z === 2));
  diagW.put(v(2, 65, 1), 'bedrock'); assert.ok(!diagW.edges(v(1, 64, 1)).some((e) => e.primitive === 'diagonal' && e.x === 2 && e.z === 2));
  const pickW = new NavWorld({ ceiling: 66 }); pickW.put(v(1), 'stone');
  assert.ok(chooseMiningTool({ block: pickW.raw(v(1)), items: [{ type: data.itemsByName.iron_pickaxe.id, name: 'iron_pickaxe', slot: 36, enchants: [] }] }).costMs < chooseMiningTool({ block: pickW.raw(v(1)), items: [] }).costMs);
  assert.equal(toolAdmits({ bot: { heldItem: { name: 'stick', slot: 36 } }, toolSnapshot: () => ({ heldSlot: 36, usableTools: [] }) }, pickW.terrain.describe('dirt'), { held: true, liveCheck: true }), true);
  // ShoreFoothold + naturalWaterLanding + underwater dig oxygen admission
  const shW = new NavWorld({ length: 4, material: 1 }); shW.put(v(0), 'water'); shW.put(v(1, 63), 'air');
  for (const x of [2, 3]) for (const y of [64, 65]) shW.put(v(x, y), 'stone');
  shW.preparePlacement = async () => {};
  const shR = await shW.engine.shortStep(Goals.dryShore(v(1, 65)), { maxPlace: 1, maxDropDown: 0 }, shW.ctx);
  assert.deepEqual([shR.reached, shR.edits.placed, shW.raw(v(0)).name], [true, 1, 'water']);
  const well = () => { const c = course(({ y }) => (y < 64 ? 'bedrock' : 'air')); c.put(p3(0, 67), 'stone'); c.put(p3(1), 'water', { level: 0 }); c.put(p3(1, 63), 'water', { level: 0 }); return c; };
  assert.deepEqual([naturalWaterLanding(well().terrain, p3(0, 68), p3(1), { waterDrop: 6, oxygenLevel: 20 })?.outlet.medium, naturalWaterLanding(well().terrain, p3(0, 68), p3(1), { waterDrop: 3, oxygenLevel: 20 }), naturalWaterLanding(well().terrain, p3(0, 68), p3(1), { waterDrop: 6, oxygenLevel: 0 })], ['ground', null, null]);
  for (const [at, blk, pr] of [[p3(1, 63), 'stone_slab', { type: 'bottom', waterlogged: true }], [p3(1, 63), 'stone', {}], [p3(2), 'water', { level: 2 }], [p3(1, 66), 'stone', {}], [p3(1, 66), null, {}]]) {
    const c = well(); c.put(at, blk, pr); assert.equal(naturalWaterLanding(c.terrain, p3(0, 68), p3(1), { waterDrop: 6, oxygenLevel: 20 }), null);
  }
  const uwT = mkT(({ x, y, z }) => (y <= 62 ? 'bedrock' : y >= 67 ? 'air' : x === 1 && y === 63 && z === 0 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'dirt' : 'water'));
  assert.ok([...mkMv(uwT, { mode: 'wilderness', maxBreak: 4, allowWater: true }, { goal: navigationGoal(Goals.stand(p3(2)), uwT), hasTool: () => true, miningCost: () => 200, oxygenLevel: 20 }).neighbors(startMove({ ...p3(0), medium: 'water' }, 4, 0))].find((e) => e?.x === 1 && e.y === 64)?.toBreak.length === 1);
  assert.equal([...mkMv(uwT, { mode: 'wilderness', maxBreak: 4, allowWater: true }, { goal: navigationGoal(Goals.stand(p3(2)), uwT), hasTool: () => true, miningCost: () => 200, oxygenLevel: 1 }).neighbors(startMove({ ...p3(0), medium: 'water' }, 4, 0))].find((e) => e?.x === 1 && e.y === 64), undefined);
});

// 5. Bridging & Parkour pure planning + forecast isolation + vault execution
test('bridging supply/pricing/edgeBrake/ravine composition and parkour policies/vault/forecastParkour isolation', async () => {
  const slots = Array(46).fill(null); slots[40] = { name: 'dirt', count: 6, slot: 40 };
  const mkS = (ov = {}) => ({ bot: { quickBarSlot: 4, heldItem: slots[40], currentWindow: null, inventory: { slots, selectedItem: null }, ...ov }, body: { authoritativeCount: (n) => (n === 'dirt' ? 6 : 0), ledger: { inventoryStateStale: true, item: (s) => (s === 40 ? slots[40] : null) } } });
  assert.deepEqual([scaffoldSupply(mkS(), naturalScaffolds)[0].count, scaffoldSupply(mkS({ currentWindow: { id: 1 } }), naturalScaffolds), scaffoldSupply(mkS({ inventory: { slots, selectedItem: { name: 'dirt', count: 1 } } }), naturalScaffolds)], [6, [], []]);
  const bw = makeBridgeWorld(), findB = (ms) => bw.candidates(ms).find((e) => e.primitive === 'BridgeAcross' && key(e.outlet) === key(bw.p(4, 64)));
  const fast = findB(100), slow = findB(1100);
  assert.ok(fast && slow && Math.abs(slow.cost - fast.cost - 3000) < 1e-6 && !eligibleContinuousDry(fast, 3));
  assert.deepEqual([fast.sequence.map((e) => e.toPlace.length), makeBridgeWorld({ stairs: true }).candidates().find((e) => e.primitive === 'StairBridge').sequence.map((e) => e.toPlace.length)], [[1, 1, 1, 0], [1, 1]]);
  for (const risk of ['lava', 'void']) {
    const rbw = makeBridgeWorld(); if (risk === 'lava') rbw.set(rbw.p(2, 62), 'lava'); else for (let y = 24; y < 63; y++) rbw.set(rbw.p(2, y), 'air');
    assert.ok(rbw.candidates().find((e) => e.primitive === 'BridgeAcross').cost > fast.cost);
  }
  for (const [m, pt] of [['unloaded', [2, 62]], ['water', [2, 63]], ['grass', [2, 63]], ['lava', [2, 63]]]) { const vbw = makeBridgeWorld(); vbw.set(vbw.p(pt[0], pt[1]), m === 'unloaded' ? null : m); assert.deepEqual(vbw.candidates().filter((e) => e.primitive === 'BridgeAcross'), [], m); }
  const ebW = makeBridgeWorld({ gap: 1 }), bm = ebW.candidates().find((e) => e.primitive === 'BridgeAcross').bridge;
  const ent = (x, z, vx, vz, yaw = Math.PI / 2, vy = -0.0784) => ({ ...ebW.bot.entity, position: v(x, 64, z), velocity: v(vx, vy, vz), yaw, onGround: true });
  assert.deepEqual([edgeBrake(ebW.body.terrain(), bm, ent(0.9, 0.5, 0, 0)).visible, edgeBrake(ebW.body.terrain(), bm, ent(1.04, 0.5, 0, 0)).ready, edgeBrake(ebW.body.terrain(), bm, ent(0.99, 0.5, 0.09, 0)).safe, edgeBrake(ebW.body.terrain(), bm, ent(1.04, 0.99, 0, 0.09)).safe, edgeBrake(ebW.body.terrain(), bm, ent(1.04, 0.5, 0, 0, 0), { nextBack: true }).safe, edgeBrake(ebW.body.terrain(), bm, ent(0.91, 0.5, 0.08, 0, Math.PI / 2, 0.42)).safe], [false, true, false, false, false, false]);
  ebW.set(ebW.p(1, 63), 'grass');
  assert.equal(checkBridge(mkMv(ebW.body.terrain().cached(), wild, { blockPolicy: ebW.body.blockPolicy, goal: ebW.goal, bridgeSupply: [{ material: 'dirt', slot: 36, count: 4, held: true }] }), { primitive: 'BridgeAcross', from: ebW.p(0, 64), dx: 1, dz: 0, support: ebW.p(0, 63), cells: [ebW.p(1, 63)], top: ebW.p(1, 64), outlet: ebW.p(2, 64), stage: 'side' }, 4), null);
  const rav = makeBridgeWorld({ gap: 10, runway: 4, start: -3, stock: [[36, 'dirt', 9]] });
  for (const u of [3, 4]) rav.set(rav.p(u, 63), 'stone'); for (let y = 62; y <= 65; y++) rav.set(rav.p(12, y), 'stone'); rav.set(rav.p(13, 65), 'stone');
  const ravT = rav.body.terrain().cached(), ravG = navigationGoal(Goals.stand(rav.p(13, 66)), ravT), ravS = { mode: 'wilderness', maxBreak: 0, maxPlace: 9, maxDropDown: 0 };
  const ravP = await mkPlan(ravS, () => performance.now()).plan(startMove({ x: -3, y: 64, z: 0, medium: 'ground' }, 0, 9), mkMv(ravT, ravS, { goal: ravG, blockPolicy: rav.body.blockPolicy, bridgeSupply: scaffoldSupply(rav.host, naturalScaffolds), sprintAvailable: true }), ravG);
  const prims = ravP.path.map((e) => e.primitive);
  assert.ok(ravP.kind === 'goal' && prims.indexOf('parkour') >= 0 && prims.indexOf('BridgeAcross') > prims.indexOf('parkour') && prims.indexOf('PillarUp') > prims.indexOf('BridgeAcross'));
  const pBase = parkourEdges(parkourArena(), { allowLongParkour: true })[0]; assert.ok(pBase);
  for (const chg of [({ w, bank }) => w.put(bank.offset(1, -2, 0), 'lava'), ({ w, bank }) => { for (let y = 60; y <= 63; y++) w.put(v(bank.x + 1, y, bank.z), 'air'); }]) { const a = parkourArena(); chg(a); assert.ok(parkourEdges(a, { allowLongParkour: true })[0].cost > pBase.cost); }
  for (const chg of [({ w, bank }) => w.put(bank.offset(1, 0, 0), 'lava'), ({ w, bank }) => w.put(bank.offset(1, -3, 0), null), ({ w, bank }) => w.put(bank.offset(1, 2, 0), 'stone'), ({ w, bank }) => w.put(bank.offset(0, -1, 0), 'blue_ice'), ({ w, land }) => w.put(land.offset(0, -1, 0), 'packed_ice'), ({ w, bank }) => w.put(bank.offset(1, 0, 0), 'oak_fence')]) { const a = parkourArena(); chg(a); assert.equal(parkourEdges(a, { allowLongParkour: true }).length, 0); }
  for (const cfg of [{ gap: 3 }, { gap: 1, dy: 1 }, { gap: 1, dy: -1 }, { gap: 1, diagonal: true }]) { const a = parkourArena(cfg); assert.ok(parkourEdges(a).length > 0 && parkourEdges(a, { allowLongParkour: false }).length === 0 && parkourEdges(a, { allowParkour: false }).length === 0); }
  const roofT = mkT(({ x, y, z }) => (x === 0 && y === 66 && z === 0 ? 'stone' : y <= 63 && (x <= 2 || x >= 6) ? 'stone' : 'air'));
  assert.ok([...mkMv(roofT, 'safe', { goal: navigationGoal(Goals.stand(p3(6)), roofT), hasTool: () => true, startPos: p3(0), sprintAvailable: true }).neighbors(startMove(p3(0), 0, 0))].some((e) => e?.motion === 'parkour' && e.x === 6));
  // Vault (solid log hurdle) + forecastParkour attribute isolation & arc-entity fail-closed
  const vH = parkourArena({ gap: 1, hurdle: true, narrow: true }), vHE = parkourEdges(vH, { allowLongParkour: false }).at(-1);
  const vHW = parkourArena({ gap: 1, hurdle: true, narrow: true, start: v(vHE.from.x + 0.5, vHE.from.y, vHE.from.z + 0.5) }).w;
  const vHEx = new Executor({ ...vHW.host, memory: vHW.engine.memory }, routeSpec(safe), { ...vHW.ctx, dimension: 'overworld' }, {});
  await vHEx.step(vHE, vHEx.stance()); assert.equal(key(vHEx.stance()), key(vH.land));
  const pkE = parkourEdges(parkourArena({ gap: 2, creek: true })).at(-1);
  const pkW = parkourArena({ gap: 2, creek: true, start: v(pkE.from.x + 0.5, pkE.from.y, pkE.from.z + 0.5) }).w;
  pkW.bot.entity.attributes = { [pkW.physics.movementSpeedAttribute]: { value: 0.1, modifiers: [{ uuid: 't-spd', amount: 0, operation: 0 }] } };
  const pkEx = new Executor({ ...pkW.host, memory: pkW.engine.memory }, routeSpec(safe), { ...pkW.ctx, dimension: 'overworld' }, {});
  let checkedFc = false;
  pkW.onTick = () => {
    if (checkedFc || !pkW.controls.jump || !pkW.bot.entity.onGround) return;
    checkedFc = true; const beforeAttr = structuredClone(pkW.bot.entity.attributes);
    const opts = { bot: pkW.bot, terrain: pkW.terrain, macro: pkE.parkour, entities: pkEx.entities(), verifier: pkW.verifier, memory: pkW.engine.memory };
    const proof = forecastParkour(opts); assert.ok(proof); assert.deepEqual(pkW.bot.entity.attributes, beforeAttr);
    const apex = proof.frames.reduce((hi, f) => (hi.position.y > f.position.y ? hi : f)).position;
    assert.equal(forecastParkour({ ...opts, entities: new EntityIndex({ mob: { type: 'mob', position: v(apex.x, apex.y + 1.45, apex.z), height: 0.3, width: 0.45 } }, pkW.bot.entity) }), null);
  };
  await pkEx.step(pkE, pkEx.stance()); assert.equal(checkedFc, true);
});

// 6. TripPlanner & prefix-policy: Baritone multi-coeff, dry/water/cut prefixes, U-wall, stairs, buried rock, max_coverage & subCauses
test('TripPlanner and prefix-policy cover Baritone prefixes, witnessed edits, detours, stairs, buried rock, coverage and subCauses', async () => {
  assert.deepEqual([...BARITONE_COEFFICIENTS], [1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 10.0]);
  let ms = 0;
  const bpRes = await mkPlan({ mode: 'wilderness', firstSegmentMs: 5, searchTimeoutMs: 20 }, () => ms).plan(
    { x: 0, y: 64, z: 0, medium: 'ground', hash: '0', toBreak: [], toPlace: [], toUse: [] },
    { brakingSafe: () => true, landingSafe: () => true, *neighbors(f) { if (f.x >= 4) ms += 25; if (f.x < 10) yield { from: f, x: f.x + 1, y: 64, z: 0, hash: String(f.x + 1), cost: 200, medium: 'ground', motion: 'walk', bridge: true, primitive: 'BridgeAcross', toBreak: [], toPlace: [p3(f.x + 1, 63)], toUse: [] }; } },
    navigationGoal(Goals.within(p3(20.5, 64, 0.5), 0.5), {}), { prefix: true },
  );
  assert.deepEqual([bpRes.kind, bpRes.safePlacePrefix, bpRes.progressWitness?.kind], ['prefix', true, 'witnessed_place']);
  ms = 0;
  const dpRes = await mkPlan({ mode: 'wilderness', firstSegmentMs: 5, searchTimeoutMs: 25 }, () => ms).plan(
    { x: 0, y: 64, z: 0, medium: 'ground', hash: '0,64,0', toBreak: [], toPlace: [], toUse: [] },
    { brakingSafe: () => true, landingSafe: () => true, *neighbors(f) { if (f.y >= 65) ms += 30; if (f.y < 70) yield { from: f, x: 0, y: f.y + 1, z: 0, hash: `0,${f.y + 1},0`, cost: 500, medium: 'ground', motion: 'settle', primitive: 'DigAndPillar', toBreak: [p3(0, f.y + 2)], toPlace: [p3(0, f.y)], toUse: [], cutWitness: p3(0, f.y) }; } },
    navigationGoal(Goals.within(p3(0.5, 80, 0.5), 0.5), {}), { prefix: true },
  );
  assert.deepEqual([dpRes.kind, dpRes.path.length, dpRes.path[0].primitive], ['prefix', 1, 'DigAndPillar']);
  const wT = mkT(({ x, y, z }) => (y <= 63 ? 'stone' : x === 1 && y === 64 && z === 0 ? 'water' : 'air'));
  const anc = { x: 0, y: 64, z: 0, medium: 'ground' }, root = { key: '0', data: anc, parent: null, g: 0, h: 10, prefixable: true };
  const wNode = { key: '1', parent: root, g: 340, h: 9, prefixable: true, data: { from: anc, x: 1, y: 64, z: 0, medium: 'water', motion: 'swim_horiz', cost: 340, toBreak: [], toPlace: [], toUse: [] } };
  const cNode = { key: '2', parent: wNode, g: 700, h: 7, prefixable: true, data: { from: wNode.data, x: 2, y: 64, z: 0, medium: 'ground', motion: 'walk', cost: 360, cutWitness: true, toBreak: [p3(2)], toPlace: [], toUse: [] } };
  const pNode = { key: '3', parent: wNode, g: 700, h: 7, prefixable: true, data: { from: wNode.data, x: 2, y: 65, z: 0, medium: 'ground', motion: 'jump', primitive: 'PillarUp', cost: 360, toBreak: [], toPlace: [p3(2)], toUse: [] } };
  const evOpts = { anchored: anc, spec: { maxDropDown: 3 }, moves: { terrain: wT, oxygenLevel: 20, brakingSafe: () => true, landingSafe: () => true }, h: (p) => Math.max(0, 10 - p.x), startH: 10, searchPath };
  const cutSeg = evaluatePrefixSegment(cNode, { kind: 'loaded_entrance' }, { ...evOpts, allowClosedCut: true });
  const plcSeg = evaluatePrefixSegment(pNode, { kind: 'loaded_entrance' }, { ...evOpts, allowSafePlace: true });
  assert.deepEqual([cutSeg.witness.kind, plcSeg.witness.kind, evaluatePrefixSegment(wNode, { kind: 'loaded_entrance' }, evOpts).witness.kind], ['witnessed_cut', 'witnessed_place', 'water_oxygen']);
  assert.ok(cutSeg.witness.airMarginMs > 0 && isAllowedPrefixEditWitness({ progressWitness: cutSeg.witness, safePlacePrefix: cutSeg.safePlacePrefix }));
  const runDry = async (firstEdge = {}, prefix = true) => {
    let t = 0; return mkPlan({ firstSegmentMs: 2 }, () => t).plan({ x: 0, y: 64, z: 0, medium: 'ground', hash: '0' }, {
      *neighbors(f) { if (f.x === 3) t += 4; if (f.x < 9) yield { from: f, x: f.x + 1, y: f.x + 1 === 2 ? 65 : 64, z: 0, hash: String(f.x + 1), cost: 10, medium: 'ground', motion: f.x + 1 === 2 ? 'jump' : f.x + 1 === 3 ? 'drop' : 'walk', ...(f.x === 0 && firstEdge) }; },
    }, { kind: 'face', selection: 'work_local', lowerBound: (p) => Math.max(0, 7 - p.x), heuristic: (p) => Math.max(0, 7 - p.x), upperBound: () => 1, match: (p) => ({ ids: p.x === 8 ? ['w'] : [], count: p.x === 8 ? 1 : 0 }) }, { prefix });
  };
  const dryPref = await runDry(); assert.deepEqual([dryPref.kind, dryPref.path.slice(0, 3).map((e) => e.motion), (await runDry({}, false)).kind], ['prefix', ['walk', 'jump', 'drop'], 'goal']);
  for (const bad of [{ occupied: true }, { ice: true }, { toBreak: [p3(0)] }, { medium: 'water' }, { motion: 'drop', y: 60 }]) assert.equal((await runDry(bad)).kind, 'goal');
  const runLand = async ({ wall = 7, bridge = false, tool = true, scaffold = 2, prot = false, mode = 'wilderness', maxPlace = 4 } = {}) => {
    const t = mkT(({ x, y, z }) => (x < 0 || x > 4 || z < 0 || z > 8 || y <= 62 || y >= 66 ? 'bedrock' : y === 63 ? (bridge && z < wall && (x === 2 || x === 3) ? 'air' : 'bedrock') : y === 64 && z < wall && (x === 1 || (!bridge && x === 2)) ? 'stone' : 'air'));
    const spec = routeSpec({ mode, maxPlace, maxDropDown: 0, allowParkour: false, allowWater: false }), bp = new BlockWritePolicy();
    if (prot) bp.addProtectedRegion({ id: 'w', worldProfile: 'local', dimension: 'overworld', min: p3(1), max: p3(1, 64, wall - 1) });
    const g = navigationGoal(Goals.stand(p3(4)), t), pick = t.data.itemsByName.iron_pickaxe;
    return mkPlan(spec, () => performance.now()).plan(startMove(p3(0), spec.maxBreak, spec.maxPlace), mkMv(t, spec, { blockPolicy: bp, goal: g, toolBudget: { items: new Map(tool ? [[36, { name: pick.name, itemId: pick.id, slot: 36, remaining: 250 }]] : []), heldSlot: 36 }, hasTool: () => tool, bridgeSupply: scaffold ? [{ material: 'dirt', slot: 37, count: scaffold, held: false }] : [], placeConfirmTailMs: 100 }), g);
  };
  const [lShort, lLong, lNoTool, lProt, lSafe, lComb, lDet] = await Promise.all([runLand({ wall: 1, maxPlace: 0 }), runLand({ maxPlace: 0 }), runLand({ tool: false, maxPlace: 0 }), runLand({ prot: true, maxPlace: 0 }), runLand({ mode: 'safe' }), runLand({ bridge: true }), runLand({ bridge: true, scaffold: 1 })]);
  assert.equal(lLong.path.flatMap((e) => e.toBreak).length, 2);
  for (const alt of [lShort, lNoTool, lProt, lSafe]) assert.equal(alt.path.flatMap((e) => e.toBreak).length, 0);
  assert.deepEqual(lComb.path.filter((e) => e.toBreak.length || e.toPlace.length).map((e) => e.primitive), ['ClearAndWalk', 'BridgeAcross', 'BridgeAcross']);
  assert.ok(lComb.cost < lDet.cost && lDet.path.flatMap((e) => e.toPlace).length === 0);
  const bpOk = { canEditForNavigation: () => ({ allowed: true }), checkUse: () => ({ allowed: true }) };
  const stT = new TerrainView({ rawBlock: ({ x, y, z }) => (z === 0 && x >= -10 && x <= 0 && y >= 60 - x && y <= 62 - x ? 'air' : 'stone') }), stS = { mode: 'wilderness', maxBreak: 32, maxPlace: 16 };
  for (const dest of [p3(8, 52), p3(8, 60)]) {
    const g = navigationGoal(Goals.within(dest, 2.5), stT);
    const p = await mkPlan(stS, () => performance.now()).plan(startMove(p3(0, 60), 32, 16), mkMv(stT.cached(), stS, { blockPolicy: bpOk, goal: g, miningCost: () => 300, hasTool: () => true, scaffold: 'cobblestone', scaffoldCount: 64, bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 64, held: false }], startPos: p3(0, 60), sprintAvailable: true }), g, { prefix: true });
    assert.ok(['goal', 'prefix'].includes(p.kind) && p.path[0].x > 0 && p.hasEdits);
  }
  const distT = mkT(({ x, y, z }) => (x === 0 && z === 0 && (y === 60 || y === 61) ? 'air' : 'stone')), dS = { mode: 'wilderness', maxBreak: 32, maxPlace: 0, firstSegmentMs: 15 }, dG = navigationGoal(Goals.stand(p3(114, 60)), distT);
  const dLeg = await mkPlan(dS, () => performance.now()).plan(startMove(p3(0, 60), 32, 0), mkMv(distT, dS, { goal: dG, miningCost: () => 300, hasTool: () => true, blockPolicy: bpOk }), dG, { prefix: true });
  assert.deepEqual([dLeg.kind, dLeg.progressWitness.kind, dLeg.edits.placed], ['prefix', 'witnessed_cut', 0]);
  const uT = mkT(({ x, y, z }) => (y <= 63 || y >= 67 || x < 0 || x > 24 || z < 0 || z > 2 || (z === 0 && x >= 19) || (z === 1 && x >= 1) ? 'bedrock' : x === 18 && z === 2 && y === 64 ? 'dirt' : 'air')), uS = { mode: 'wilderness', maxBreak: 16, maxPlace: 8 }, uG = navigationGoal(Goals.stand(p3(20, 64, 2)), uT);
  const uLeg = await mkPlan(uS, () => performance.now()).plan(startMove(p3(18), 16, 8), mkMv(uT, uS, { blockPolicy: bpOk, goal: uG, miningCost: () => 200, hasTool: () => true, startPos: p3(18), sprintAvailable: true }), uG, { prefix: true });
  assert.deepEqual([uLeg.kind, uLeg.localHorizon, uLeg.progressWitness.kind], ['prefix', true, 'proven_route']);
  const caveT = mkT(({ x, y, z }) => ((y === 60 || y === 61) && ((x === 0 && z >= 0 && z <= 4) || (z === 0 && x >= 1 && x <= 3) || (z === 4 && x >= 0 && x <= 10) || (x === 10 && z === 3)) ? 'air' : 'stone')), cG = navigationGoal(Goals.within(p3(10, 60), 0.5), caveT);
  const cP = await mkPlan(stS, () => performance.now()).plan(startMove(p3(0, 60), 32, 16), mkMv(caveT, stS, { blockPolicy: bpOk, goal: cG, miningCost: () => 300, hasTool: () => true, startPos: p3(0, 60), sprintAvailable: true }), cG, { prefix: false });
  assert.ok(cP.kind === 'goal' && cP.path.some((e) => e.z === 4));
  const ovT = mkT(({ x, y, z }) => (x >= 4 ? null : x < 0 || (z !== 0 && y < 70) || y < 64 ? 'bedrock' : 'air')), ovG = navigationGoal(Goals.overland({ x: 18.5, z: 0.5, range: 0.2 }), ovT), ovS = { mode: 'safe', allowParkour: false };
  const ovP = await mkPlan(ovS, () => performance.now()).plan(startMove(p3(0), 0, 0), mkMv(ovT, ovS, { goal: ovG }), ovG, { prefix: true });
  assert.deepEqual([ovP.kind, ovP.reason, ovP.progressWitness.kind, ovP.path.map((e) => e.x)], ['failure', 'unloaded', 'load_boundary', [1, 2, 3]]);
  let cms = 0; const covG = navigationGoal({ kind: 'face', selection: 'max_coverage', maxCoverage: 2, lowerBound: () => 0, heuristic: () => 0, anchors: () => [], upperBound: () => 2, isEnd: (p) => p.x === 1 || p.x === -1, coverage: (p) => (p.x === -1 ? 2 : p.x === 1 ? 1 : 0), goalIds: (p) => (p.x === -1 ? ['a', 'b'] : p.x === 1 ? ['a'] : []) }, {});
  const covRes = await mkPlan({ mode: 'wilderness', maxBreak: 2, firstSegmentMs: 50, searchTimeoutMs: 400 }, () => cms).plan(startMove(p3(0), 2, 0), { brakingSafe: () => true, *neighbors(f) { if (f.x === 0) { yield { from: f, x: 1, y: 64, z: 0, hash: '1', cost: 100, medium: 'ground', motion: 'walk' }; if (!this.noEdits) yield { from: f, x: -1, y: 64, z: 0, hash: '-1', cost: 400, medium: 'ground', motion: 'walk', toBreak: [p3(-1)], broken: 1 }; } } }, covG, { prefix: false });
  assert.deepEqual([covRes.kind, covRes.match.count, covRes.exact], ['goal', 2, true]);
  cms = 0;
  const covFB = await mkPlan({ mode: 'wilderness', maxBreak: 2, firstSegmentMs: 50, searchTimeoutMs: 400 }, () => cms).plan(startMove(p3(0), 2, 0), { brakingSafe: () => true, *neighbors(f) { if (f.x === 0) { yield { from: f, x: 1, y: 64, z: 0, hash: '1', cost: 100, medium: 'ground', motion: 'walk' }; if (!this.noEdits) yield { from: f, x: 2, y: 64, z: 0, hash: '2', cost: 150, medium: 'ground', motion: 'walk', toBreak: [p3(2)], broken: 1 }; } else if (!this.noEdits && f.x === 2) { cms += 500; yield { from: f, x: -1, y: 64, z: 0, hash: '-1', cost: 250, medium: 'ground', motion: 'walk' }; } } }, covG, { prefix: false });
  assert.deepEqual([covFB.match.count, covFB.exact], [1, false]);
  let wms = 0;
  const pw = await mkPlan({ mode: 'safe', firstSegmentMs: 200, searchTimeoutMs: 5 }, () => wms).plan(startMove({ ...p3(0), medium: 'water' }, 0, 0), { brakingSafe: () => false, oxygenLevel: 20, *neighbors(f) { if (f.x === 2) wms += 6; if (f.x < 10) yield { from: f, x: f.x + 1, y: 64, z: 0, hash: String(f.x + 1), cost: 340, medium: 'water', motion: 'swim_horiz' }; } }, navigationGoal(Goals.within(p3(10.5, 64, 0.5), 0.5), wT), { prefix: true });
  assert.deepEqual([pw.reason, pw.subCause, pw.leg.progressWitness.kind], ['search_budget', 'plan_wall', 'water_oxygen']);
  let fcpu = 0; const pwPl = new TripPlanner({ spec: routeSpec({ mode: 'safe', searchTimeoutMs: 3 }), timing: timing(), now: () => 0, guard() {} }); pwPl.clock = () => (fcpu += 2);
  assert.equal((await pwPl.plan(startMove(p3(0), 0, 0), { brakingSafe: () => true, *neighbors(f) { yield { from: f, x: f.x + 1, y: 64, z: 0, hash: String(f.x + 1), cost: 100, medium: 'ground', motion: 'walk' }; } }, navigationGoal(Goals.stand(p3(1000)), {}), { prefix: false })).subCause, 'plan_work');
  assert.equal((await mkPlan({ mode: 'safe', searchTimeoutMs: 5000 }, () => 0).plan(startMove(p3(0), 0, 0), { brakingSafe: () => true, *neighbors(f) { for (const [dx, dz] of [[1, 0], [0, 1], [0, -1], [-1, 0]]) yield { from: f, x: f.x + dx, y: 64, z: f.z + dz, hash: `${f.x + dx},${f.z + dz}`, cost: 100, medium: 'ground', motion: 'walk' }; } }, navigationGoal(Goals.stand(p3(30000)), {}), { prefix: false })).subCause, 'label_limit');
});

// 7. Watchdogs, TripMemory, JourneyExits, step-actions grace & JourneyOrchestrator
test('watchdogs, TripMemory, JourneyExits, write grace and JourneyOrchestrator vertical/level/overland/timeout/oscillation', async () => {
  let ms = 0, pending = false; const sw = new StuckWatchdog({ now: () => ms, pendingWrite: () => pending });
  assert.equal(sw.sample(v(0), true, v(1)), false); ms = 1500; assert.equal(sw.sample(v(0), true, v(1)), true);
  pending = true; sw.pullback(); ms = 5000; assert.equal(sw.sample(v(0), true, v(1)), false);
  let fired = null, dNow = 0; const det = new StallDetector({ now: () => dNow, onStall: (t) => { fired = t; } });
  assert.equal(det.sample(p3(0.5, 64, 0.5), true, p3(5.5, 64, 0.5)), false); dNow = 440;
  assert.ok(det.sample(p3(0.5, 64, 0.5), true, p3(5.5, 64, 0.5)) && fired <= 500);
  const gow = new GlobalOscillationWatchdog({ maxStagnantRounds: 4 }), ga = { x: 0, y: 64, z: 0, medium: 'ground' }, gb = { x: 1, y: 64, z: 0, medium: 'ground' };
  gow.record(ga, 10, 0); gow.record(gb, 10.5, 0); gow.record(ga, 10, 0);
  assert.deepEqual([gow.record(gb, 10.5, 0).oscillating, gow.record(ga, 10, 1).oscillating], [true, false]);
  gow.reset(); assert.equal(gow.record({ x: 2, y: 64, z: 0, medium: 'ground' }, 8.5, 1).oscillating, false);
  const mem = new TripMemory(); mem.scope(1, 'overworld');
  for (let i = 0; i < 257; i++) mem.remember(v(0), v(i), 's', undefined, 'hill');
  assert.deepEqual([mem.edges.size, mem.has(v(0), v(0), 's', 'hill'), mem.has(v(0), v(1), 's', 'hill'), mem.has(v(0), v(1), 's', 'other')], [256, false, true, false]);
  mem.scope(1, 'nether'); assert.equal(mem.edges.size, 0);
  const tried = new JourneyExits(() => false), [ja, jb, jc] = [[0, 64], [1, 63], [0, 62]].map(([x, y]) => ({ x, y, z: 0, medium: 'ground' }));
  tried.remember(ja, jb, 'depth', 0, [-1, 62, -1, 2, 67, 1]);
  assert.deepEqual([tried.has(jb, ja, 'depth'), tried.has(jb, jc, 'depth')], [true, false]);
  tried.edited(p3(20)); assert.equal(tried.has(jb, ja, 'depth'), true);
  tried.edited(p3(0, 63)); assert.equal(tried.has(jb, ja, 'depth'), false);
  assert.deepEqual([MOVE_TIMEOUT_CONFIRM_GRACE_MS, resolvePendingWriteGraceMs({ pendingWrite: null, ctx: { deadlineMs: 1000 } }, 1000), resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig' }, ctx: { deadlineMs: 1000 } }, 1250), resolvePendingWriteGraceMs({ pendingWrite: { action: 'dig', submerged: true }, ctx: { deadlineMs: 1000 } }, 1000) >= 900], [400, 0, 150, true]);
  assert.deepEqual([estimateJourneyTimeoutMs(0, 12), estimateJourneyTimeoutMs(0, 0, 5000), shouldOrchestrateJourney({ to: p3(0, 80) }, p3(0)), shouldOrchestrateJourney({ level: { y: 40 } }, p3(0)), shouldOrchestrateJourney({ overland: { x: 50, z: 0 } }, p3(0)), shouldOrchestrateJourney({ surface: true }, p3(0, 40)), shouldOrchestrateJourney({ to: p3(5) }, p3(0)), shouldOrchestrateJourney({ to: p3(5) }, null)], [25_200, 5000, true, true, true, true, false, false]);
  let cur = p3(0.5, 18, 0.5); const legs = [];
  const orch = new JourneyOrchestrator({ getPos: () => ({ ...cur }), getEpoch: () => 1, runLeg: async (g) => { legs.push(g); if (g.to) cur = { ...g.to }; else if (g.level) cur = { x: g.level.near?.x ?? cur.x, y: g.level.y, z: g.level.near?.z ?? cur.z }; else if (g.overland) cur = { x: g.overland.x, y: cur.y, z: g.overland.z }; return { reached: true, pos: { ...cur }, edits: { broken: 1, placed: 1 }, effects: 'confirmed' }; } });
  const vRes = await orch.execute({ to: p3(0.5, 64, 0.5), range: 1.5, route: 'wilderness', timeoutMs: 60_000 }, { epoch: 1, signal: new AbortController().signal });
  assert.ok(vRes.reached && legs.length >= 3 && Math.round(cur.y) === 64);
  const lvRes = await orch.execute({ level: { y: 30, near: p3(45, 30) }, route: 'wilderness' }, { epoch: 1 });
  assert.ok(lvRes.reached && Math.round(cur.y) === 30);
  const ovRes = await orch.execute({ overland: { x: 120, z: 0 }, route: 'safe' }, { epoch: 1 });
  assert.ok(ovRes.reached && Math.round(cur.x) === 120);
  let oscCalls = 0;
  assert.equal((await new JourneyOrchestrator({ getPos: () => p3(0), runLeg: async () => { oscCalls++; return { reached: false, reason: 'search_budget', diagnosis: { code: 'oscillation_loop' }, pos: p3(2), edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' }; } }).execute({ to: p3(50) })).reached, false);
  assert.equal(oscCalls, 1);
  let oNow = 0; const lT = [];
  const clR = await new JourneyOrchestrator({ now: () => oNow, getPos: () => p3(0, 40), runLeg: async (_a, c) => { lT.push(c.timeoutMs); oNow += 13_000; return { reached: false, reason: 'search_budget', pos: p3(0, 40), edits: { broken: 0, placed: 0, opened: 1 }, effects: 'partial' }; } }).execute({ surface: true, timeoutMs: 15_000 });
  assert.ok(lT.length === 2 && lT[1] <= 2000 && clR.edits.opened === 2);
  let sfT = 0; await new JourneyOrchestrator({ now: () => 0, getPos: () => p3(0, 44), runLeg: async (_a, c) => { sfT = c.timeoutMs; return { reached: true, pos: p3(0, 56), edits: { broken: 0, placed: 0, opened: 0 }, effects: 'confirmed' }; } }).execute({ surface: true });
  assert.equal(sfT, 25_200);
  const ab = new AbortController(); ab.abort();
  assert.equal((await orch.execute({ to: p3(50) }, { epoch: 1, signal: ab.signal })).reason, 'interrupted');
});

// 8. Dismount physics & water-and-boat pure algorithms
test('dismount physics guard/set_passengers/entityGone and water-and-boat breath/staged/boat lifecycle', async (t) => {
  let tickFn, now = 0;
  t.mock.method(global, 'setInterval', (fn) => { tickFn = fn; return 123; });
  t.mock.method(performance, 'now', () => now);
  const w = new NavWorld(), bot = new EventEmitter(), client = Object.assign(new EventEmitter(), { state: 'play', write() {} });
  const boat = { id: 42, passengers: [] }, raft = { id: 43, passengers: [] }, ent = { id: 1, position: v(0.5, 64, 0.5), velocity: v(0, 0, 0), effects: {}, yaw: 0, pitch: 0, vehicle: null };
  Object.assign(bot, { _client: client, registry: data, version: '1.20.1', inventory: { slots: [] }, blockAt: (p) => w.raw(p), supportFeature: data.supportFeature, entity: ent, entities: { 1: ent, 42: boat, 43: raft }, isAlive: true, vehicle: null });
  createGuardedPhysicsPlugin()(bot, { physicsEnabled: true }); assert.equal(installDismountFix(bot), bot);
  let ticks = 0; const dismounts = []; bot.on('physicsTick', () => ticks++); bot.on('dismount', (veh) => dismounts.push(veh));
  const pump = () => { const b = ticks; now += 55; tickFn(); return ticks - b; };
  bot.emit('login'); client.emit('position', { ...xyz(v(0.5, 64, 0.5)), flags: 0, yaw: 0, pitch: 0, teleportId: 1 }); assert.ok(pump() > 0);
  boat.passengers.push(ent); ent.vehicle = boat; bot.vehicle = boat; bot.emit('mount');
  client.emit('set_passengers', { entityId: 42, passengers: [1] }); assert.equal(pump(), 0);
  client.emit('set_passengers', { entityId: 42, passengers: [] }); assert.deepEqual([bot.vehicle, ent.vehicle, dismounts.length], [null, null, 1]);
  bot.setControlState('forward', true); assert.ok(pump() > 0);
  boat.passengers.push(ent); ent.vehicle = boat; client.emit('set_passengers', { entityId: 42, passengers: [1] });
  bot.vehicle = raft; ent.vehicle = raft; raft.passengers = [ent]; bot.emit('mount');
  client.emit('set_passengers', { entityId: 42, passengers: [] }); assert.equal(bot.vehicle, raft);
  bot.emit('entityGone', raft); assert.deepEqual([bot.vehicle, dismounts.length], [null, 2]);
  for (const ev of ['death', 'respawn', 'start_configuration']) { bot.vehicle = {}; bot.emit('mount'); (ev === 'start_configuration' ? client : bot).emit(ev); bot.vehicle = null; bot.emit('dismount'); assert.equal(pump(), 0, ev); }
  bot.emit('end');
  assert.deepEqual([
    classifyUnderwaterBreathBlock({ name: 'oak_door', loaded: true, properties: {} }), classifyUnderwaterBreathBlock({ name: 'oak_door', loaded: true, properties: { waterlogged: true } }),
    classifyUnderwaterBreathBlock({ name: 'bubble_column', loaded: true, properties: { drag: true } }), classifyUnderwaterBreathBlock({ name: 'sugar_cane', loaded: true, properties: {} }),
    isUnderwaterAirPocketBlock({ name: 'stone', loaded: true }), isBoatItem('oak_boat'), isBoatItem('bamboo_chest_raft'), isBoatItem('stick'), isBoatEntity({ name: 'boat' }),
    findInventoryBoat({ oak_boat: 1, spruce_boat: 2 }), countInventoryBoats({ oak_boat: 1, bamboo_raft: 2, stick: 5 }),
  ], [
    { kind: 'underwater_door', dragDown: false, requiresSneak: false }, null, { kind: 'bubble_column', dragDown: true, requiresSneak: true }, { kind: 'underwater_pocket', dragDown: false, requiresSneak: false },
    false, true, true, false, true, 'oak_boat', 3,
  ]);
  const ocean = mkT(({ x, y, z }) => (y <= 59 ? 'stone' : x === 3 && y === 60 && z === 0 ? { name: 'bubble_column', properties: { drag: true } } : y <= 63 ? 'water' : 'air'));
  assert.deepEqual([isMagmaColumnHazard(ocean, p3(3, 60)), isMagmaColumnHazard(ocean, p3(0, 60)), planUnderwaterStagedRoute(ocean, null, p3(5)).ok], [true, false, false]);
  const staged = planUnderwaterStagedRoute(ocean, p3(0, 60), p3(32, 60), { airSupply: 240 });
  assert.ok(staged.ok && staged.stages[0].phase === 'ascend_to_surface' && staged.stages.at(-1).phase === 'dive');
  assert.deepEqual([planBoatCrossing(ocean, p3(0, 63), p3(20, 63), { inventory: { oak_boat: 1 } }).recommended, planBoatCrossing(ocean, p3(0, 63), p3(20, 63), { inventory: {} }).recommended], [true, false]);
  let bPos = p3(0, 63), boats = 1, spawned = false, inVeh = false; const acts = [];
  const mc = {
    observe: async () => ({ pos: { ...bPos }, health: 20, food: 20, emptySlots: 20, inVehicle: inVeh, vehicle: inVeh ? { id: 99, name: 'boat' } : null, inventory: boats > 0 ? { oak_boat: boats } : {}, equipment: {} }),
    find: async ({ kind }) => (kind === 'entities' && spawned ? [{ id: 99, name: 'boat', pos: { ...bPos } }] : []),
    equip: async ({ item }) => { acts.push(`equip:${item}`); return { status: 'ok', item, equipped: true, effects: FX.CONFIRMED }; },
    use: async ({ via }) => { acts.push(`use:${via}`); if (via === 'block') { boats--; spawned = true; } if (via === 'entity') inVeh = true; return { status: 'ok', effects: FX.CONFIRMED }; },
    look: async () => ({ status: 'ok', effects: FX.CONFIRMED }),
    control: async ({ action }) => { acts.push(`control:${action}`); if (action === 'forward') bPos.x += 5; if (action === 'dismount') inVeh = false; return { status: 'ok', effects: FX.CONFIRMED }; },
    attack: async ({ entityId }) => { acts.push(`attack:${entityId}`); spawned = false; boats++; return { status: 'ok', hits: 1, confirmedHits: 1, killed: true, effects: FX.CONFIRMED }; },
    wait: async () => ({ status: 'ok', effects: FX.CONFIRMED }),
  };
  const bRes = await executeBoatCrossing(mc, { to: p3(15, 63), range: 3, recoverBoat: true });
  assert.deepEqual([bRes.status, bRes.reached, bRes.boatRecovered, bRes.effects, boats], ['ok', true, true, FX.CONFIRMED, 1]);
  assert.ok(['equip:oak_boat', 'use:block', 'use:entity', 'control:dismount', 'attack:99'].every((a) => acts.includes(a)));
});

// 9. Locomotion & water-locomotion: ground/sprint/turn/stairs/ice/climb, water/swim/treadSurface/drowning/hazard/followWater
test('Locomotion ground/sprint/stairs/ice/climb and water-locomotion swimming, treadSurface, drowningPaths, hazard and followWater', async () => {
  const spW = new NavWorld({ length: 16, width: 3, start: v(1.5, 64, 1.5) });
  const spdAttr = Object.freeze({ value: 0.1, modifiers: Object.freeze([]) });
  spW.bot.entity.attributes = Object.freeze({ [spW.physics.movementSpeedAttribute]: spdAttr });
  const spEx = new Executor(spW.host, routeSpec(safe), spW.ctx, { broken: 0, placed: 0, opened: 0 });
  assert.ok(spEx.motion.sprintJump(v(10.5, 64, 1.5), 64, { width: 0.6, height: 1.8 }) && spW.bot.entity.attributes[spW.physics.movementSpeedAttribute] === spdAttr);
  delete spW.bot.entity.attributes; reached(await spW.go(v(13, 64, 1))); assert.ok(spW.inputs.some(([, k, on]) => k === 'sprint' && on));
  const tunW = new NavWorld({ length: 12, ceiling: 66 }); reached(await tunW.go(v(9))); assert.ok(!tunW.inputs.some(([, k, on]) => k === 'jump' && on));
  const iceW = new NavWorld({ length: 6 }); for (let x = 1; x <= 4; x++) iceW.put(v(x, 63), 'ice');
  reached(await iceW.go(v(5), wild)); assert.ok(!iceW.inputs.some(([, k, on]) => k === 'sprint' && on));
  const turnW = new NavWorld({ length: 12, width: 6, start: v(1.5, 64, 1.5) }), tEx = new Executor(turnW.host, routeSpec(safe), turnW.ctx, {});
  assert.deepEqual(await tEx.motion.followGround([...Array.from({ length: 6 }, (_, i) => v(i + 2, 64, 1)), v(8, 64, 2), v(9, 64, 3)], tEx.stance()), { reached: true });
  const stW = new NavWorld({ length: 5, ceiling: 72 });
  for (const pt of [v(1), v(2), v(2, 65), v(3), v(3, 65), v(3, 66)]) stW.put(pt, 'stone');
  reached(await stW.go(v(3, 67))); assert.ok(!stW.inputs.some(([, k, b]) => k === 'back' && b));
  const clW = new NavWorld({ length: 2, ceiling: 70, start: v(0.5, 65, 0.5) });
  clW.put(v(0), 'scaffolding'); clW.put(v(0, 65), 'scaffolding'); clW.put(v(1, 65), 'bedrock');
  const origSl = clW.sleep.bind(clW);
  clW.host.sleep = async (d) => { await origSl(d); clW.inPhysics = true; if (clW.controls.sneak && clW.bot.entity.position.y > 64) clW.bot.entity.position = v(0.5, Math.max(64, clW.bot.entity.position.y - 0.5), 0.5); if (clW.bot.entity.position.y <= 64.01) clW.bot.entity.onGround = true; clW.inPhysics = false; };
  reached(await clW.go(v(0), safe)); assert.ok(clW.inputs.some(([, k, b]) => k === 'sneak' && b));
  const ladW = new NavWorld({ length: 3, ceiling: 70, start: v(1.5, 64.02, 0.5) });
  ladW.put(v(1), 'ladder'); ladW.put(v(1, 65), 'ladder'); ladW.bot.entity.onGround = false;
  const lEx = new Executor(ladW.host, routeSpec(safe), ladW.ctx, {}); assert.equal(lEx.stance().medium, 'ground');
  ladW.inPhysics = true; ladW.bot.entity.position = v(1.5, 65, 0.5); ladW.inPhysics = false; assert.equal(lEx.stance().medium, 'climb');
  const lake = new NavWorld({ length: 8 });
  for (let x = 1; x <= 5; x++) for (let y = 61; y <= 64; y++) lake.put(v(x, y), 'water');
  reached(await lake.go(v(2, 62))); assert.ok(lake.inputs.some(([, k, b]) => k === 'sneak' && b));
  reached(await lake.go(v(4, 64))); reached(await lake.go(v(6)));
  const fwW = new NavWorld({ length: 5, width: 3 });
  for (let x = 0; x <= 4; x++) { fwW.put(v(x, 63), 'stone'); fwW.put(v(x, 64), 'water'); }
  fwW.bot.entities[99] = { id: 99, type: 'mob', name: 'zombie', position: v(3.5, 64, 0.5), width: 0.6, height: 1.8, isValid: true };
  const fwRes = await new Executor({ ...fwW.host, memory: fwW.engine.memory }, routeSpec(safe), { ...fwW.ctx, dimension: 'overworld' }, {}).followWater([1, 2, 3].map((x) => ({ x, y: 64, z: 0, medium: 'water', motion: 'swim_horiz' })), v(0));
  assert.deepEqual([fwRes.reason, fwRes.index], ['blocked_entity', 2]);
  // treadSurface recovery on open water & dry shore exit + drowningPaths + isStableWaterExit + ice vent & lava/fire/suffocation escape
  const trW = new NavWorld({ length: 3, width: 3, start: v(1.5, 61.5, 1.5) });
  for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) for (let y = 55; y <= 64; y++) trW.put(v(x, y, z), 'water');
  trW.bot.oxygenLevel = 6;
  trW.onTick = () => { if (trW.terrain.breathable(trW.bot.entity.position.offset(0, 1.62, 0))) trW.bot.oxygenLevel = Math.min(20, trW.bot.oxygenLevel + 1); };
  assert.deepEqual(await new Executor(trW.host, routeSpec(safe), trW.ctx, {}).motion.treadSurface(trW.ms + 6000), { recovered: true, escapedDry: false });
  const shTr = new NavWorld({ length: 5, width: 1, start: v(2.5, 61.5, 0.5) });
  for (let x = 0; x <= 2; x++) for (let y = 55; y <= 64; y++) shTr.put(v(x, y), 'water');
  shTr.put(v(3), 'stone'); shTr.bot.oxygenLevel = 8;
  assert.deepEqual(await new Executor(shTr.host, routeSpec(safe), shTr.ctx, {}).motion.treadSurface(shTr.ms + 6000), { recovered: true, escapedDry: true });
  const pool = course(({ x, y, z }) => (y <= 62 ? 'stone' : x === 0 && (y === 63 || y === 64) && z === 0 ? 'water' : x === -1 && (y === 63 || y === 64) && z === 0 ? 'stone' : 'air'));
  pool.put(p3(-1, 65), 'stone_slab', { type: 'bottom' });
  const pLoc = new Locomotion({ bot: { entity: { position: v(0.5, 64, 0.5), eyeHeight: 1.62, onGround: false, velocity: v(0, 0, 0) }, oxygenLevel: 10 }, t: pool.terrain });
  assert.deepEqual([pLoc.drowningPaths().air[0].route.at(-1).motion, isStableWaterExit(pool.terrain, { position: v(1.5, 63, 0.5), onGround: true, eyeHeight: 1.62 }, pLoc), isStableWaterExit(pool.terrain, { position: v(0.5, 64, 0.5), onGround: false, eyeHeight: 1.62 }, pLoc)], ['escape', true, false]);
  const deep = new NavWorld({ length: 2, start: v(0.5, 52, 0.5) });
  for (let y = 51; y <= 64; y++) deep.put(v(0, y), 'water');
  deep.ownOxygenLevel = () => 2; deep.bot.oxygenLevel = 20;
  reached(await deep.engine.run(Goals.escape('drowning'), safe, deep.ctx));
  assert.equal(deep.terrain.breathable(deep.bot.entity.position.offset(0, 1.62, 0)), true);
  const iceVent = new NavWorld({ length: 6, start: v(1.5, 62, 0.5) });
  for (let x = 1; x <= 4; x++) for (let y = 60; y <= 64; y++) iceVent.put(v(x, y), 'water');
  for (let x = 1; x <= 3; x++) iceVent.put(v(x, 65), 'ice');
  iceVent.bot.oxygenLevel = 2; reached(await iceVent.engine.run(Goals.escape('drowning'), wild, iceVent.ctx));
  assert.ok(iceVent.bot.entity.position.x > 3.7 && iceVent.writes.length === 0);
  for (const haz of ['lava', 'fire', 'suffocation']) {
    const hw = new NavWorld({ length: 4 }); hw.put(v(0, haz === 'suffocation' ? 65 : 64), haz === 'suffocation' ? 'stone' : haz);
    reached(await hw.engine.run(Goals.escape(haz), wild, hw.ctx)); assert.ok(hw.bot.entity.position.x > 1 && hw.writes.length === 0);
  }
});

// 10. Executor: doors/gates/trapdoors, dig receipts, pillar/DigAndPillar/PillarExit, bridge & StairBridge dual receipts
test('Executor doors, dig receipts, pillar/DigAndPillar/PillarExit and BridgeAcross/StairBridge receipt fences', async () => {
  for (const name of ['oak_door', 'oak_fence_gate', 'oak_trapdoor']) {
    const w = new NavWorld({ ceiling: 66 });
    if (name.endsWith('_door')) { w.put(v(1, 64), name, { facing: 'east', half: 'lower', open: false }); w.put(v(1, 65), name, { facing: 'east', half: 'upper', open: false }); assert.equal(doorUseCells(w.terrain, v(1)).length, 2); }
    else if (name.endsWith('trapdoor')) w.put(v(1, 65), name, { half: 'bottom', facing: 'north', open: false });
    else w.put(v(1), name, { facing: 'east', open: false });
    reached(await w.go(v(3), wild)); assert.equal(w.writes[0][0], 'use');
  }
  const ironW = new NavWorld({ ceiling: 66 }); ironW.put(v(1, 64), 'iron_door', { facing: 'east', half: 'lower', open: false }); ironW.put(v(1, 65), 'iron_door', { facing: 'east', half: 'upper', open: false });
  assert.equal((await ironW.go(v(3), wild)).reached, false);
  const protD = new NavWorld({ ceiling: 66 }); protD.put(v(1, 64), 'oak_door', { facing: 'east', half: 'lower', open: false }); protD.put(v(1, 65), 'oak_door', { facing: 'east', half: 'upper', open: false });
  protD.protect(v(1, 65)); assert.equal((await protD.go(v(3), wild)).reason, 'zone_denied');
  const flW = new NavWorld(); flW.put(v(0, 63), 'oak_trapdoor', { half: 'top', open: false });
  await assert.rejects(new Executor(flW.host, routeSpec(wild), { ...flW.ctx, dimension: 'overworld' }, { opened: 0 }).open(v(0, 63)), { reason: 'changed' });
  const digW = new NavWorld({ length: 6, ceiling: 66 }); digW.put(v(1), 'oak_leaves'); digW.put(v(3, 65), 'oak_leaves');
  const order = []; digW.host.prepareDig = async (b) => order.push(['prep', b.name]);
  const origDig = digW.dig.bind(digW); digW.host.sendDig = (b) => { order.push(['send', b.name]); return origDig(b); };
  const digR = await digW.go(v(5), wild); reached(digR); assert.deepEqual([digR.timing.searches, order.slice(0, 2)], [1, [['prep', 'oak_leaves'], ['send', 'oak_leaves']]]);
  const uncW = new NavWorld({ ceiling: 66 }); uncW.put(v(1), 'oak_leaves'); uncW.put(v(1, 65), 'oak_leaves'); uncW.predictionOnly = true;
  const uncR = await uncW.go(v(3), wild); assert.deepEqual([uncR.reason, uncR.effects, uncW.writes.length], ['unconfirmed_edit', 'unknown', 1]);
  const toolW = new NavWorld({ length: 4, ceiling: 66 }); toolW.put(v(1), 'stone'); toolW.host.miningCost = () => Infinity;
  assert.equal((await toolW.go(v(3), wild)).reason, 'needs_tool');
  const pilW = new NavWorld({ length: 1, width: 2, material: 2 }); assert.equal((await pilW.go(v(0, 66), wild)).edits.placed, 2);
  const dapW = new NavWorld({ length: 2, ceiling: 67, material: 1 }); dapW.put(v(0, 66), 'stone'); dapW.put(v(1, 64), 'bedrock'); dapW.put(v(1, 65), 'bedrock');
  dapW.stock = { iron_pickaxe: 1 }; dapW.host.miningCost = () => 120;
  reached(await dapW.go(v(0, 65), { ...wild, maxBreak: 1, maxPlace: 1 })); assert.deepEqual(dapW.writes, [['dig', '0,66,0'], ['place', '0,64,0']]);
  const pExit = new NavWorld({ length: 4, material: 2 }); pExit.put(v(1, 64), 'bedrock'); pExit.put(v(1, 65), 'bedrock');
  pExit.onTick = () => { if (pExit.ms === 50) for (const y of [66, 67]) { pExit.put(v(1, y), 'bedrock'); pExit.receipt(v(1, y)); } };
  assert.deepEqual([(await pExit.go(v(3), wild)).reached, pExit.writes.length], [false, 0]);
  const cAsc = new NavWorld({ length: 3, ceiling: 71 }); cAsc.put(v(0, 66), 'dripstone_block'); cAsc.put(v(1), 'bedrock'); cAsc.stock = { wooden_pickaxe: 1 };
  reached(await cAsc.go(v(1, 65), wild)); assert.deepEqual(cAsc.writes, [['dig', '0,66,0']]);
  const cDesc = new NavWorld({ length: 3, ceiling: 66 }); cDesc.put(v(1, 63), 'stone'); cDesc.stock = { wooden_pickaxe: 1 };
  reached(await cDesc.go(v(1, 63), wild)); assert.deepEqual(cDesc.writes, [['dig', '1,63,0']]);
  const br = makeBridgeWorld({ gap: 2 }), brR = await br.run(); assert.deepEqual([brR.reached, brR.edits.placed, br.confirmed.length], [true, 2, 2]);
  const sb = makeBridgeWorld({ stairs: true }), sbR = await sb.run(); assert.deepEqual([sbR.reached, sbR.edits.placed], [true, 2]);
  assert.equal((await makeBridgeWorld().run({ mode: 'safe', maxPlace: 4 })).reached, false);
  const amb = makeBridgeWorld({ gap: 2 }); amb.inject = async (r) => { if (amb.sends.length === 1) { amb.block(r); amb.debit(r); return; } amb.block(r); for (let i = 0; i < 35; i++) amb.tick(); };
  const ambR = await amb.run(); assert.deepEqual([ambR.reason, ambR.effects, ambR.edits.placed, amb.controls.sneak], ['unconfirmed_edit', 'unknown', 1, true]);
  const rem = makeBridgeWorld({ gap: 2 }); rem.afterConfirm = () => { for (let x = 3; x <= 5; x++) { const q = rem.p(x, 63); rem.set(q, null); rem.body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: q, state: 'air' }); } };
  const remR = await rem.run(); assert.deepEqual([remR.reached, remR.edits.placed, rem.sends.length], [false, 1, 1]);
});

// 11. NavigationEngine lifecycle: probe, directAim, forcedMove, interruption, timeout, prefix splice, oscillation, onlySatisfyingCell, entities
test('NavigationEngine probe, directAim, forcedMove, interruption, prefix continuation, oscillation, onlySatisfyingCell and entity avoidance', async (t) => {
  assert.deepEqual(Object.getOwnPropertyDescriptors(pathfinder.Movements.prototype), pfProto);
  const pw = new NavWorld({ length: 14, width: 2, ceiling: 66 }); pw.put(v(5, 64, 1), 'oak_log'); pw.put(v(9, 64, 1), 'oak_log');
  const gs = new GoalSet({ kind: 'face', targets: [{ id: 'a', ref: v(5, 64, 1) }, { id: 'b', ref: v(9, 64, 1) }], route: 'safe', selection: 'work_local', constraints: { mode: 'dig' } });
  const pr = await pw.engine.probe(gs, {}, pw.ctx);
  assert.deepEqual([pr.diagnosis.code, pr.dispatched, pw.inputs.length, pw.writes.length], ['route_available', false, 0, 0]);
  reached(await pw.engine.run(gs, {}, pw.ctx));
  const dirW = new NavWorld({ width: 3 });
  const dirR = await dirW.engine.run(new GoalSet({ kind: 'pickup', targets: [{ id: 7, ref: v(2.7, 64, 0.5), geometry: { radius: 0.55 } }] }), safe, dirW.ctx);
  assert.deepEqual([dirR.reached, dirR.timing.searches, dirR.dispatched], [true, 0, true]);
  let mob = { position: v(4.3, 64, 0.5), width: 0.6, height: 1.8 };
  const tgW = new NavWorld({ length: 8 }); tgW.onTick = () => { mob = null; };
  assert.equal((await tgW.engine.run(Goals.entityBand(() => mob, tgW.terrain, { min: 1, max: 2.5 }), safe, tgW.ctx)).reason, 'target_gone');
  const fmW = new NavWorld({ length: 7, width: 3 }); let corr = false;
  fmW.onTick = () => { if (!corr && fmW.ms >= 100) { corr = true; fmW.inPhysics = true; fmW.bot.entity.position = v(0.5, 64, 2.5); fmW.bot.entity.velocity = v(0, 0, 0); fmW.inPhysics = false; fmW.bot.emit('forcedMove'); } };
  reached(await fmW.go(v(5, 64, 0))); assert.equal(corr, true);
  const abW = new NavWorld({ length: 10 }), ac = new AbortController(); let tk = 0; abW.onTick = () => { if (++tk === 3) ac.abort(); };
  const abR = await abW.engine.run(Goals.stand(v(8)), safe, { ...abW.ctx, signal: ac.signal });
  assert.deepEqual([abR.reason, abR.effects, abR.dispatched, abW.listenerCount('serverBlock')], ['interrupted', 'confirmed', true, 0]);
  const toW = new NavWorld({ length: 10 }); assert.equal((await toW.engine.run(Goals.stand(v(8)), safe, { ...toW.ctx, timeoutMs: 50 })).reason, 'move_timeout');
  const ac2 = new AbortController(), ex2 = new Executor({ ...toW.host, sleep: undefined }, routeSpec(safe), { signal: ac2.signal, guard: () => ac2.signal.throwIfAborted() }, {});
  const wt = ex2.tick(); assert.deepEqual([toW.bot.listenerCount('physicsTick'), getEventListeners(ac2.signal, 'abort').length], [1, 1]);
  toW.bot.emit('physicsTick'); await wt; assert.equal(toW.bot.listenerCount('physicsTick'), 0);
  const encW = new NavWorld({ ceiling: 66 }); encW.put(v(3, 64), 'bedrock'); encW.put(v(3, 65), 'bedrock');
  const encR = await encW.go(v(4)); assert.deepEqual([encR.reason, encR.partial, encR.basis], ['no_path', true, 'observed_pose']);
  const unlW = new NavWorld(); unlW.put(v(1), null); assert.equal((await unlW.go(v(3))).reason, 'unloaded');
  const entDet = new NavWorld({ width: 3 }); entDet.bot.entities.m = { position: v(1.5, 64, 0.5), width: 0.8, height: 1.9, type: 'mob' };
  reached(await entDet.go(v(3))); assert.ok(entDet.poses.some((p) => p.z > 1));
  const entBlk = new NavWorld(); entBlk.bot.entities.m = { position: v(1.5, 64, 0.5), width: 0.8, height: 1.9, type: 'mob' };
  assert.equal((await entBlk.go(v(3))).reason, 'blocked_entity');
  const longW = new NavWorld({ length: 28 }), origRaw = longW.raw.bind(longW), statuses = []; let sClk = 0;
  t.mock.method(performance, 'now', () => sClk); longW.raw = (p) => { sClk += 0.025; return origRaw(p); };
  longW.ctx.onSearch = (e) => statuses.push(e.status);
  const origSlp = longW.host.sleep; longW.host.sleep = async (d) => { await origSlp(d); await immediate(); };
  const contR = await longW.go(v(25), { firstSegmentMs: 2 });
  assert.ok(contR.reached && statuses.includes('prefix') && statuses.includes('goal') && contR.timing.prefixes > 0);
  t.mock.restoreAll();
  const slW = new NavWorld({ length: 5, width: 1, ceiling: 70, start: v(-2.5, 64.5, 0.5) });
  for (let x = -3; x <= 3; x++) { slW.put(v(x, 64), 'stone_slab', { type: 'bottom' }); slW.put(v(x, 65), 'air'); slW.put(v(x, 66), 'air'); }
  const bW = Goals.within(v(0.5, 64.5, 0.5), 3), isE = (p, tr) => bW.isEnd(p, tr) && (p.x === -3 || p.x === 3);
  reached(await slW.engine.run({ ...bW, isEnd: isE, discreteTest: isE, atPose: (e, p, tr) => e.position.x >= 3 && bW.atPose(e, p, tr) }, safe, slW.ctx));
  assert.ok(slW.bot.entity.position.x >= 3);
  const lockW = new NavWorld({ length: 5, ceiling: 66 }), lh = lockW.verifier.reserveExternalWrite({ epoch: 1, pos: v(1), keys: ['1,64,0'] });
  reached(await lockW.go(v(3), safe)); lockW.verifier.releaseExternalWrite(lh);
  const mkEng = ({ rawBlock, advanceVoxel, refreshScaffolds, toolSnapshot }) => {
    const pos = p3(0.5, 64, 0.5), bot = Object.assign(new EventEmitter(), { entity: { position: pos, velocity: p3(0, 0, 0), onGround: true, width: 0.6, height: 1.8 }, entities: {}, inventory: { slots: [] }, heldItem: null, game: { dimension: 'overworld', minY: -64, height: 384 }, setControlState() {}, clearControlStates() {}, look: async () => {}, lookAt: async () => {} });
    const body = Object.assign(new EventEmitter(), { epoch: 1, authoritativeCount: () => 0, authoritativeItems: () => [] });
    return new NavigationEngine({ bot, body, terrain: new TerrainView({ rawBlock }), blockPolicy: { canEditForNavigation: () => ({ allowed: true }), checkUse: () => ({ allowed: true }) }, dimension: () => 'overworld', advanceVoxel: (e) => advanceVoxel(e, { pos, body }), refreshScaffolds, toolSnapshot: toolSnapshot ? () => toolSnapshot({ pos, body }) : undefined, sleep: async () => {} });
  };
  let inv = 0, ref = 0;
  const nsR = await mkEng({
    rawBlock: ({ x, y, z }) => (y <= 63 ? 'stone' : z !== 0 || x < 0 || x > 3 ? (y <= 68 ? 'obsidian' : 'air') : x >= 1 && y <= 65 ? 'obsidian' : 'air'),
    advanceVoxel: (e, { pos }) => { pos.x = e.x + 0.5; pos.y = e.y; pos.z = e.z + 0.5; },
    toolSnapshot: ({ body }) => { if (inv < 5) { inv++; body.emit('serverBlock', { epoch: 1, pos: null }); } return null; },
    refreshScaffolds: async () => { ref++; return true; },
  }).run(Goals.within(p3(2.5, 66, 0.5), 0.5), { mode: 'wilderness', maxBreak: 0, maxPlace: 2, allowParkour: false, allowLongParkour: false, searchTimeoutMs: 200 });
  assert.deepEqual([inv, ref, nsR.reason], [5, 1, 'missing_scaffold']);
  const ppR = await mkEng({
    rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air'),
    advanceVoxel: (e, { pos, body }) => { if (Math.floor(pos.x) === 0 && e.x === 1 && e.z === 0) { pos.x = 1.5; body.emit('serverBlock', { epoch: 1, pos: null }); } else pos.x = 0.5; },
  }).run(Goals.within(p3(10.5, 64, 0.5), 0.5), { mode: 'safe', maxBreak: 0, maxPlace: 0, allowParkour: false, allowLongParkour: false, searchTimeoutMs: 200 });
  assert.deepEqual([ppR.reason, ppR.diagnosis?.code, ppR.retryOn], ['oscillation_loop', 'oscillation_loop', null]);
});

// 12. Wave 1 navigation optimization regressions
test('Wave 1 navigation optimizations: dual-bucket tracker, seekContinuation batching, lazy edge/cache, and ChunkColumn surface skipping', async () => {
  // 12a. BoundedFrontierTracker dual-bucket isolation
  const tracker = new BoundedFrontierTracker(4);
  const dryNode = { key: 'dry-1', h: 100, g: 10, order: 1, prefixable: true, unwritten: true, parent: { key: 'root', parent: null, unwritten: true } };
  tracker.offer(dryNode);
  for (let i = 0; i < 20; i++) {
    tracker.offer({ key: `edit-${i}`, h: i + 1, g: 10, order: i + 2, prefixable: true, unwritten: false, parent: { key: 'e-root', parent: null, unwritten: false } });
  }
  assert.equal(tracker.keys.has('dry-1'), true);
  assert.equal(tracker.dryItems.length, 1);
  assert.equal(tracker.editItems.length, 4);
  assert.deepEqual(tracker.candidates(() => true, null, { dryOnly: true }).map((n) => n.key), ['dry-1']);
  assert.equal(tracker.candidates(() => true, null, { dryOnly: false }).length, 5);

  // 12b. seekContinuation between firstSegmentMs and primaryTimeoutMs does not thrash 1 node/slice on edit nodes
  {
    let fakeMs = 0;
    const rawT = new TerrainView({
      rawBlock: ({ x, y, z }) => {
        fakeMs += 0.05;
        if (y <= 63) return 'stone';
        if (y >= 66) return 'stone';
        if (x === 0 && z === 0 && (y === 64 || y === 65)) return 'air';
        if (x >= 1 && x <= 12 && Math.abs(z) <= 2 && (y === 64 || y === 65)) return 'stone';
        return 'stone';
      },
    });
    const t = rawT.cached();
    const spec = routeSpec({ mode: 'wilderness', maxBreak: 12, maxPlace: 0, firstSegmentMs: 5, searchTimeoutMs: 400 });
    const goal = navigationGoal(Goals.stand(p3(20, 64, 0)), t);
    const mv = mkMv(t, spec, { goal, hasTool: () => true, miningCost: () => 200 });
    const tInfo = timing();
    const pl = mkPlan(spec, () => fakeMs);
    pl.timing = tInfo;
    const res = await pl.plan(startMove(p3(0, 64, 0), 12, 0), mv, goal, { prefix: true });
    assert.ok(['prefix', 'failure', 'goal'].includes(res.kind));
    assert.ok(tInfo.expanded >= 20, `expected >= 20 expanded nodes, got ${tInfo.expanded}`);
    assert.ok(tInfo.slices < tInfo.expanded / 2, `expected batched slices (${tInfo.slices}) << expanded (${tInfo.expanded})`);
  }

  // 12c. Lazy edge.boxes & edge.signature + TripMemory.miningCache reuse & invalidation
  {
    const mem = new TripMemory();
    mem.scope(1, 'overworld');
    const t = mkT(({ x, y }) => (y <= 63 ? 'stone' : x === 1 && y === 64 ? 'stone' : 'air'));
    const mv1 = mkMv(t, wild, { memory: mem, goal: Goals.stand(p3(4)), hasTool: () => true, miningCost: () => 200 });
    const from = startMove(p3(0), 4, 0);
    const to = { x: 1, y: 64, z: 0, medium: 'ground' };
    const lazyEdge = mv1.edge(from, to, 'walk', 'walk', 235, { lazyBoxes: true });
    const proto = Object.getPrototypeOf(lazyEdge);
    assert.equal(typeof Object.getOwnPropertyDescriptor(proto, 'boxes')?.get, 'function');
    assert.equal(typeof Object.getOwnPropertyDescriptor(proto, 'signature')?.get, 'function');
    assert.equal(lazyEdge._boxes, null);
    assert.equal(lazyEdge._signature, undefined);
    let tbCalls = 0;
    const origTb = t.transitionBoxes.bind(t);
    t.transitionBoxes = (...args) => { tbCalls++; return origTb(...args); };
    const expectedBoxes = origTb(from, to);
    assert.equal(tbCalls, 0);
    assert.deepEqual(lazyEdge.boxes, expectedBoxes);
    assert.equal(tbCalls, 1);
    assert.deepEqual(lazyEdge.boxes, expectedBoxes);
    assert.equal(tbCalls, 1);
    t.transitionBoxes = origTb;

    const memNonEmpty = new TripMemory();
    memNonEmpty.scope(1, 'overworld');
    memNonEmpty.remember(p3(9), p3(10), 'other-sig');
    const mvEager = mkMv(t, wild, { memory: memNonEmpty, goal: Goals.stand(p3(4)), hasTool: () => true, miningCost: () => 200 });
    const eagerEdge = mvEager.edge(from, to, 'walk', 'walk', 235);
    assert.equal(typeof eagerEdge._signature, 'string');
    assert.equal(lazyEdge.signature, eagerEdge.signature);
    assert.equal(typeof lazyEdge._signature, 'string');

    mv1.digPrice(t, from, p3(1), t.at(p3(1)), from.remainingTools, from.hand);
    assert.equal(mem.miningCache.misses, 1);
    const mv2 = mkMv(t, wild, { memory: mem, goal: Goals.stand(p3(4)), hasTool: () => true, miningCost: () => 200 });
    assert.equal(mv2.miningCache, mem.miningCache);
    mv2.digPrice(t, from, p3(1), t.at(p3(1)), from.remainingTools, from.hand);
    assert.equal(mem.miningCache.hits, 1);
    mem.invalidateMiningCache();
    assert.equal(mem.miningCache.size, 0);
    mv2.digPrice(t, from, p3(1), t.at(p3(1)), from.remainingTools, from.hand);
    assert.equal(mem.miningCache.size, 1);
    mem.scope(2, 'overworld');
    assert.equal(mem.miningCache.size, 0);
  }

  // 12d. columnTopSolidY / Goals.surface with real ChunkColumn empty upper sections + write-fence safety
  {
    const minY = -64, worldHeight = 384;
    const asyncWorld = new World(() => null, null, 0);
    const worldSync = asyncWorld.sync;
    const col = new ChunkColumn({ minY, worldHeight });
    const stoneId = data.blocksByName.stone.defaultState;
    for (let lx = 0; lx < 16; lx++) for (let lz = 0; lz < 16; lz++) {
      for (let y = 0; y <= 58; y++) col.setBlockStateId(new Vec3(lx, y, lz), stoneId);
    }
    worldSync.setColumn(0, 0, col, false);
    const chunkView = new TerrainView({ world: worldSync, game: { minY, height: worldHeight } }, data).cached();
    const rawView = new TerrainView({
      rawBlock: ({ x, y, z }) => (x >= 0 && x < 16 && z >= 0 && z < 16 ? (y >= 0 && y <= 58 ? 'stone' : 'air') : null),
    }, data).cached();
    const sGoal = Goals.surface({ minY: 59 });
    const feetPass = { x: 4, y: 59, z: 4, medium: 'ground' };
    const feetLow = { x: 4, y: 55, z: 4, medium: 'ground' };
    assert.equal(sGoal.isEnd(feetPass, chunkView), true);
    assert.equal(sGoal.isEnd(feetPass, rawView), true);
    assert.equal(sGoal.isEnd(feetLow, chunkView), false);
    assert.equal(sGoal.guideY(feetLow, chunkView), sGoal.guideY(feetLow, rawView));

    const fencedView = new TerrainView(
      { world: worldSync, game: { minY, height: worldHeight } },
      data,
      { isNavBlocked: (k) => k === '4,120,4' }
    ).cached();
    assert.equal(sGoal.isEnd(feetPass, fencedView), false);
  }
});
