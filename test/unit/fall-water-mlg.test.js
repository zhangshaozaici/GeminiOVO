import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import { AUTONOMY_TIERS as T, CONNECTION_STATES as C, ERROR_CODES as E } from '../../dist/contracts/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { FallWaterReflex } from '../../dist/body/reflex/fall-water.js';
import { MineflayerFallWater } from '../../dist/body/reflex/mineflayer-fall-water.js';

const mcData = minecraftData('1.20.1');
const DRAG = Math.fround(0.98);
const pt = (x, y, z) => ({ x, y, z });
const v3 = (x, y, z) => new Vec3(x, y, z);
const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const absent = { present: false };
const itemId = (name) => mcData.itemsByName[name].id;
const stack = (name, count = 1) => ({ present: true, itemId: itemId(name), itemCount: count });
const FULL_SHAPE = [[0, 0, 0, 1, 1, 1]];

const fullTiming = (now, epoch = 1, { ping_ms = 0, phaseMs = 50, jitterMs = 0 } = {}) => ({
  epoch,
  sampleAt: now,
  server_tps: 20,
  clientTickP95Ms: 50,
  ping_ms,
  phaseMs,
  jitterMs,
});

function createWorldSim({
  epoch = 1,
  dimension = 'the_end',
  blockAt,
  canWrite = () => true,
  initialPos,
  initialVel,
  heldSlot = 36,
  heldName = 'stone',
  bucketSlot = 36,
  swapDelayTicks = 1,
  timingOpts = { ping_ms: 0, phaseMs: 50, jitterMs: 0 },
}) {
  const worldOverrides = new Map();
  const fw = new FallWaterReflex();
  let pos = { ...initialPos };
  let vel = { ...initialVel };
  let onGround = false;
  let currentHeldSlot = heldSlot;
  let currentHeldName = heldName;
  let pendingPrepare = null;
  let pendingPour = null;
  let pendingScoop = null;
  let waterCell = null;
  const actions = [];
  const prepares = [];
  const aims = [];

  const getBlock = (p) => {
    const k = key(p);
    if (worldOverrides.has(k)) return worldOverrides.get(k);
    return blockAt(p);
  };

  const io = {
    blockAt: getBlock,
    canWrite,
    prepare: (req) => {
      prepares.push(req);
      const targetHotbar = req.slot >= 36 && req.slot <= 44 ? req.slot : currentHeldSlot;
      pendingPrepare = { deliverAtTick: tickCount + swapDelayTicks, slot: targetHotbar };
      return 'sent';
    },
    use: (req) => {
      assert.equal(req.recheck(), true, `recheck failed for ${req.kind}`);
      aims.push({ kind: req.kind, aim: { ...req.aim }, cell: { ...req.cell } });
      if (req.kind === 'pour') {
        pendingPour = { deliverAtTick: tickCount + 1, cell: { ...req.cell }, slot: req.slot };
      } else {
        pendingScoop = { deliverAtTick: tickCount + 1, cell: { ...req.cell }, slot: req.slot };
      }
      return 'sent';
    },
  };

  let tickCount = 0;
  let lastReport = null;
  let fallTicks = 0;

  while (tickCount < 200) {
    const now = tickCount * 50;
    if (pendingPrepare && tickCount >= pendingPrepare.deliverAtTick) {
      currentHeldSlot = pendingPrepare.slot;
      currentHeldName = 'water_bucket';
      pendingPrepare = null;
    }
    if (pendingPour && tickCount >= pendingPour.deliverAtTick) {
      const c = pendingPour.cell;
      waterCell = c;
      worldOverrides.set(key(c), { name: 'water', shapes: [], properties: { level: 0 } });
      currentHeldName = 'bucket';
      fw.serverBlock({ ...c, epoch, dimension, name: 'water', level: 0 });
      fw.serverSlot({ epoch, slot: pendingPour.slot, name: 'bucket', count: 1 });
      pendingPour = null;
    }
    if (pendingScoop && tickCount >= pendingScoop.deliverAtTick) {
      const c = pendingScoop.cell;
      worldOverrides.set(key(c), { name: 'air', shapes: [], properties: {} });
      currentHeldName = 'water_bucket';
      fw.serverBlock({ ...c, epoch, dimension, name: 'air' });
      fw.serverSlot({ epoch, slot: pendingScoop.slot, name: 'water_bucket', count: 1 });
      waterCell = null;
      pendingScoop = null;
    }

    const report = fw.tick({
      now,
      epoch,
      dimension,
      ultrawarm: false,
      position: v3(pos.x, pos.y, pos.z),
      velocity: v3(vel.x, vel.y, vel.z),
      onGround,
      eyeHeight: 1.62,
      health: 20,
      enabled: true,
      allowed: true,
      owner: 'owner-1',
      heldSlot: currentHeldSlot,
      bucketSlot,
      heldName: currentHeldName,
      timing: fullTiming(now, epoch, timingOpts),
    }, io);

    actions.push({ tick: tickCount, phase: fw.phase, action: report.action, reason: report.reason ?? null, pos: { ...pos } });
    lastReport = report;
    if (report.action === 'complete') break;

    tickCount++;
    if (pendingPour && tickCount >= pendingPour.deliverAtTick) {
      const c = pendingPour.cell;
      waterCell = c;
      worldOverrides.set(key(c), { name: 'water', shapes: [], properties: { level: 0 } });
      currentHeldName = 'bucket';
      fw.serverBlock({ ...c, epoch, dimension, name: 'water', level: 0 });
      fw.serverSlot({ epoch, slot: pendingPour.slot, name: 'bucket', count: 1 });
      pendingPour = null;
    }

    // Advance one vanilla client physics tick (with simple X/Z solid clamping & landing)
    if (!onGround) {
      const trim = (v) => (Math.abs(v) < 0.003 ? 0 : v);
      let vx = trim(vel.x);
      let vy = trim(vel.y);
      let vz = trim(vel.z);

      // Horizontal X clamp against solid pillars above pos.y
      let nx = pos.x + vx;
      const yMin = Math.floor(pos.y + 1e-7);
      const yMax = Math.floor(pos.y + 1.8 - 1e-7);
      for (let y = yMin; y <= yMax; y++) {
        for (let x = Math.floor(Math.min(pos.x, nx) - 0.3 + 1e-7); x <= Math.floor(Math.max(pos.x, nx) + 0.3 - 1e-7); x++) {
          for (let z = Math.floor(pos.z - 0.3 + 1e-7); z <= Math.floor(pos.z + 0.3 - 1e-7); z++) {
            const b = getBlock({ x, y, z });
            if (b?.shapes?.length > 0) {
              if (vx > 0 && x >= pos.x + 0.3 - 1e-5) { nx = Math.max(pos.x, x - 0.3 - 1e-7); vx = 0; }
              else if (vx < 0 && x + 1 <= pos.x - 0.3 + 1e-5) { nx = Math.min(pos.x, x + 1 + 0.3 + 1e-7); vx = 0; }
            }
          }
        }
      }

      let nz = pos.z + vz;
      for (let y = yMin; y <= yMax; y++) {
        for (let x = Math.floor(nx - 0.3 + 1e-7); x <= Math.floor(nx + 0.3 - 1e-7); x++) {
          for (let z = Math.floor(Math.min(pos.z, nz) - 0.3 + 1e-7); z <= Math.floor(Math.max(pos.z, nz) + 0.3 - 1e-7); z++) {
            const b = getBlock({ x, y, z });
            if (b?.shapes?.length > 0) {
              if (vz > 0 && z >= pos.z + 0.3 - 1e-5) { nz = Math.max(pos.z, z - 0.3 - 1e-7); vz = 0; }
              else if (vz < 0 && z + 1 <= pos.z - 0.3 + 1e-5) { nz = Math.min(pos.z, z + 1 + 0.3 + 1e-7); vz = 0; }
            }
          }
        }
      }

      const ny = pos.y + vy;
      let hitY = null;
      for (let y = Math.floor(pos.y - 1e-7); y >= Math.floor(ny - 1e-7); y--) {
        for (let x = Math.floor(nx - 0.3 + 1e-7); x <= Math.floor(nx + 0.3 - 1e-7); x++) {
          for (let z = Math.floor(nz - 0.3 + 1e-7); z <= Math.floor(nz + 0.3 - 1e-7); z++) {
            const b = getBlock({ x, y, z });
            if (b?.shapes?.length > 0 && pos.y >= y + 1 - 1e-7) {
              hitY = y + 1;
            }
          }
        }
        if (hitY !== null) break;
      }

      if (hitY !== null) {
        pos = { x: nx, y: hitY, z: nz };
        vel = { x: 0, y: 0, z: 0 };
        onGround = true;
        // Landing in poured water source negates fall damage
        const inWater = waterCell && Math.floor(pos.y) === waterCell.y &&
          Math.abs(pos.x - (waterCell.x + 0.5)) < 1.2 && Math.abs(pos.z - (waterCell.z + 0.5)) < 1.2;
        if (!inWater && fallTicks > 4) {
          throw new Error(`Landed dry without water at ${JSON.stringify(pos)}!`);
        }
      } else {
        pos = { x: nx, y: ny, z: nz };
        vel = { x: vx * 0.91, y: (vy - 0.08) * DRAG, z: vz * 0.91 };
        if (vel.y < 0) fallTicks++;
      }
    }
  }

  return { fw, report: lastReport, actions, prepares, aims, pos };
}

test('MLG (a): Open unwalled 40x40 End stone island + sloped step + replaceable grass pours, survives, and scoops with openSpill', () => {
  // 40x40 flat end_stone at y=63 (landing cell y=64), sloped step at x=2 (y=64), short_grass at (0,64,0)
  const islandBlockAt = (p) => {
    if (p.x >= -20 && p.x < 20 && p.z >= -20 && p.z < 20) {
      if (p.y <= 63) return { name: 'end_stone', shapes: FULL_SHAPE, properties: {} };
      if (p.x >= 2 && p.y === 64) return { name: 'end_stone', shapes: FULL_SHAPE, properties: {} };
      if (p.x === 0 && p.z === 0 && p.y === 64) return { name: 'short_grass', shapes: [], properties: {} };
    }
    return { name: 'air', shapes: [], properties: {} };
  };

  const sim = createWorldSim({
    dimension: 'the_end',
    blockAt: islandBlockAt,
    initialPos: { x: 0.5, y: 100, z: 0.5 },
    initialVel: { x: 0, y: -0.6, z: 0 },
    heldSlot: 36,
    heldName: 'stone',
    bucketSlot: 38,
    // Realistic LAN fallback envelope (install = 150ms = 3 ticks) on a 36-block high-speed drop
    timingOpts: { ping_ms: 50, phaseMs: 50, jitterMs: 25 },
  });

  assert.equal(sim.report.action, 'complete');
  assert.equal(sim.report.pourConfirmed, true);
  assert.equal(sim.report.cleanupConfirmed, true);
  assert.equal(sim.report.survived, true);
  assert.equal(sim.report.effects, 'confirmed');
  assert.equal(sim.report.leftoverCell, null);
  assert.equal(sim.fw.openSpill, true);
  assert.equal(sim.prepares.length, 1);
  assert.equal(sim.aims.some(a => a.kind === 'pour' && a.cell.y === 64), true);
  assert.equal(sim.aims.some(a => a.kind === 'scoop' && a.cell.y === 64), true);
  // Early high-altitude observe ticks must never lock phase = 'done' mid-air
  assert.equal(sim.actions.some(a => a.pos.y > 75 && a.action === 'prepare'), true);
  assert.equal(sim.actions.some(a => a.pos.y > 70 && a.phase === 'done'), false);

  // Edge-straddling on sloped step cliff: center (0.08, y, 0.5) over air while x=-1 has solid end_stone at y=63
  const cliffBlockAt = (p) => {
    if (p.x === -1 && p.z === 0 && p.y <= 63) return { name: 'end_stone', shapes: FULL_SHAPE, properties: {} };
    if (p.x <= -2 && p.z >= -1 && p.z <= 1 && p.y <= 64) return { name: 'end_stone', shapes: FULL_SHAPE, properties: {} };
    return { name: 'air', shapes: [], properties: {} };
  };
  const cliffSim = createWorldSim({
    dimension: 'the_end',
    blockAt: cliffBlockAt,
    initialPos: { x: 0.08, y: 76, z: 0.5 },
    initialVel: { x: 0, y: -0.5, z: 0 },
    heldSlot: 36,
    heldName: 'water_bucket',
    bucketSlot: 36,
  });
  assert.equal(cliffSim.report.action, 'complete');
  assert.equal(cliffSim.report.cleanupConfirmed, true);
  assert.equal(cliffSim.report.survived, true);
  assert.equal(cliffSim.aims.find(a => a.kind === 'pour')?.cell.x, -1);
});

test('MLG (b): Ender Dragon knockback arc (vy=+0.9, vx=0.85, vz=-0.45) across block borders & obsidian pillar equips proactively and pours on actual landing cell', () => {
  // Obsidian pillar at x=4, z=-2 from y=64..95; wide end_stone island at y<=63
  const dragonWorldAt = (p) => {
    if (p.x === 4 && p.z === -2 && p.y >= 64 && p.y <= 95) {
      return { name: 'obsidian', shapes: FULL_SHAPE, properties: {} };
    }
    if (p.x >= -15 && p.x <= 25 && p.z >= -20 && p.z <= 15 && p.y <= 63) {
      return { name: 'end_stone', shapes: FULL_SHAPE, properties: {} };
    }
    return { name: 'air', shapes: [], properties: {} };
  };

  for (const [label, bucketSlot, swapDelayTicks] of [['hotbar', 39, 1], ['main-inventory', 12, 3]]) {
    const sim = createWorldSim({
      dimension: 'the_end',
      blockAt: dragonWorldAt,
      initialPos: { x: 0.4, y: 74, z: 0.5 },
      initialVel: { x: 0.85, y: 0.9, z: -0.45 },
      heldSlot: 36,
      heldName: 'diamond_sword',
      bucketSlot,
      swapDelayTicks,
      timingOpts: { ping_ms: 50, phaseMs: 50, jitterMs: 25 },
    });

    assert.equal(sim.report.action, 'complete', `${label}: expected complete`);
    assert.equal(sim.report.pourConfirmed, true, `${label}: expected pourConfirmed`);
    assert.equal(sim.report.cleanupConfirmed, true, `${label}: expected cleanupConfirmed`);
    assert.equal(sim.report.survived, true, `${label}: expected survived`);
    assert.equal(sim.prepares.length, 1, `${label}: expected single proactive prepare`);
    assert.equal(sim.prepares[0].slot, bucketSlot, `${label}: expected bucketSlot prepare`);

    const pourAim = sim.aims.find(a => a.kind === 'pour');
    assert.ok(pourAim, `${label}: expected pour aim`);
    assert.equal(pourAim.cell.y, 64);
    // Horizontal aim must stay clamped inside [cell + 0.15, cell + 0.85]
    assert.ok(pourAim.aim.x >= pourAim.cell.x + 0.15 - 1e-9 && pourAim.aim.x <= pourAim.cell.x + 0.85 + 1e-9);
    assert.ok(pourAim.aim.z >= pourAim.cell.z + 0.15 - 1e-9 && pourAim.aim.z <= pourAim.cell.z + 0.85 + 1e-9);
    // Landed on the actual drifted cell where the player stopped (not initial x=0, z=0)
    assert.equal(Math.floor(sim.pos.x), pourAim.cell.x);
    assert.equal(Math.floor(sim.pos.z), pourAim.cell.z);
    assert.ok(pourAim.cell.x > 0, `${label}: expected horizontal drift into x > 0`);
    assert.equal(sim.actions.some(a => a.action === 'abstain' && a.reason === 'drift_changed'), false);
  }
});

test('MLG (c): Real-wrapper DaemonCore + MineflayerAdapter + MineflayerDriver preempts foreground controls without killing FallWaterReflex, acquires lease, and pours', async (t) => {
  const writes = [];
  const keys = new Set(['forward']);
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot._client.write = (type, data) => {
    writes.push({ type, data });
    return true;
  };
  const endStoneBlock = { name: 'end_stone', type: 121, stateId: 1, shapes: FULL_SHAPE, properties: {}, getProperties: () => ({}) };
  const airBlock = { name: 'air', type: 0, stateId: 0, shapes: [], properties: {}, getProperties: () => ({}) };
  const worldOverrides = new Map();

  Object.assign(bot, {
    registry: mcData,
    username: 'GeminiOVO',
    players: { Alex: { uuid: 'alex-uuid' } },
    player: { uuid: 'bot-uuid', ping: 20 },
    game: { dimension: 'the_end', gameMode: 'survival' },
    entity: {
      id: 1,
      position: v3(0.5, 84, 0.5),
      velocity: v3(0, -0.0784, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      eyeHeight: 1.62,
      onGround: false,
      isInWater: false,
      isInLava: false,
      isInWeb: false,
      elytraFlying: false,
      effects: {},
    },
    entities: {},
    food: 20,
    health: 20,
    quickBarSlot: 0,
    heldItem: null,
    currentWindow: null,
    usingHeldItem: false,
    controlState: { forward: true },
    jumpQueued: false,
    inventory: { id: 0, slots: Array(46).fill(null), selectedItem: null, inventoryStart: 9, inventoryEnd: 45 },
    blockAt(p) {
      const k = key(p);
      if (worldOverrides.has(k)) return worldOverrides.get(k);
      return Math.floor(p.y) <= 63 ? { ...endStoneBlock, position: v3(p.x, p.y, p.z) } : { ...airBlock, position: v3(p.x, p.y, p.z) };
    },
    getControlState: (k) => keys.has(k),
    setControlState: (k, v) => { if (v) keys.add(k); else keys.delete(k); bot.controlState[k] = v; },
    clearControlStates: () => { keys.clear(); bot.controlState.forward = false; },
    setQuickBarSlot: (s) => {
      bot.quickBarSlot = s;
      bot.heldItem = bot.inventory.slots[36 + s] ?? null;
      bot._client.write('held_item_slot', { slotId: s });
    },
    activateItem: () => {
      bot._client.write('use_item', { hand: 0, sequence: 1 });
    },
    look: async (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; },
    stopDigging: () => {},
    end: () => { bot.ended = true; },
  });

  const driver = createMineflayerDriver(
    { name: 'local', host: '127.0.0.1', port: 25565, version: '1.20.1', auth: 'offline', owners: ['Alex'] },
    { resolveEndpoint: async () => ({ host: '127.0.0.1', port: 25565 }), createBotImpl: () => bot, loadPathfinder() {} },
  );
  const body = new MineflayerAdapter({ createDriver: () => driver });
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    profiles: new Map([['local', { name: 'local', owners: ['Alex'] }]]),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  t.after(async () => {
    await core.close();
  });

  const connPromise = core.call('connect', { profile: 'local' });
  // Wait one macrotask for driver.connect() to bind bot & armSpawn
  await new Promise((r) => setTimeout(r, 10));

  // Complete spawn gate + inventory sync (water_bucket in hotbar slot 38, sword in slot 36)
  const items = Array.from({ length: 46 }, () => absent);
  items[36] = stack('diamond_sword', 1);
  items[38] = stack('water_bucket', 1);
  bot._client.emit('window_items', { windowId: 0, items, carriedItem: absent });
  bot.inventory.slots[36] = { name: 'diamond_sword', count: 1, slot: 36 };
  bot.inventory.slots[38] = { name: 'water_bucket', count: 1, slot: 38 };
  bot.heldItem = bot.inventory.slots[36];
  // Set dimensionType directly on driver session (as login/respawn codec provides)
  driver.session.dimensionType = 'the_end';
  driver.session.ultrawarm = false;
  bot.emit('spawn');
  await connPromise;

  // Default profile omits fallWaterReflex -> ReflexOrchestrator must default it to true
  assert.equal(body.fallWaterReflex, true);
  assert.equal(driver.autonomy.fallWaterReflex, true);

  // Bypass chunk column check for rawBlock/worldSnapshot in this unit test using observed world cells
  driver.worldSnapshot = () => ({
    readCell: (p) => ({ state: 'known', pos: p, block: bot.blockAt(p) }),
  });
  driver.rawBlock = (p) => bot.blockAt(p);

  // Acquire a foreground script job holding controls
  let fgAborted = false;
  const fgLease = core.arbiter.acquire('fg-job', core.epoch, T.COGNITIVE_TASK, { action: 'script' });
  fgLease.signal.addEventListener('abort', () => { fgAborted = true; }, { once: true });
  core.execState.active = { id: 'fg-job', lease: fgLease, stopping: false, done: Promise.resolve({}), cancel: () => core.arbiter.revoke(fgLease, { reason: 'preempted' }) };

  // Start falling with forward control still held; verify mid-air forcedMove without lease preserves ping/tpsAt telemetry
  const t0 = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const fw = driver.session.fallWater;
    fw.pings = [{ at: t0, ms: 15 }];
    fw.tpsAt = t0;
    bot.emit('forcedMove');
    assert.equal(fw.pings.length, 1, 'forcedMove without lease must not wipe pings');
    assert.equal(fw.tpsAt, t0, 'forcedMove without lease must not wipe tpsAt');
    fw.tick(Date.now());
    bot.entity.position = v3(0.5, 72, 0.5);
    bot.entity.velocity = v3(0, -0.7, 0);

    // First falling tick requests preempt on DaemonCore (which calls stopControls())
    t.mock.timers.setTime(t0 + 50);
    fw.tick(Date.now());
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fgAborted, true, 'foreground job must be preempted');
    assert.equal(keys.size, 0, 'stopControls must clear held control keys');
    assert.notEqual(fw.controller.phase, 'done', 'stopControls must NOT kill armed FallWaterReflex');

    // Next falling tick acquires real FallWaterLease and proactively equips water_bucket from slot 38
    t.mock.timers.setTime(t0 + 100);
    const prepReport = fw.tick(Date.now());
    assert.equal(prepReport.action, 'prepare');
    assert.ok(fw.lease, 'FallWaterReflex must acquire real FallWaterLease');
    assert.equal(bot.quickBarSlot, 2);
    assert.ok(writes.some(w => w.type === 'held_item_slot' && w.data.slotId === 2));

    // Fall into 4m reach above y=64 -> pours water via real use_item packet
    bot.entity.position = v3(0.5, 65.8, 0.5);
    bot.entity.velocity = v3(0, -0.7, 0);
    t.mock.timers.setTime(t0 + 150);
    const pourReport = fw.tick(Date.now());
    assert.equal(pourReport.action, 'pour');
    assert.ok(writes.some(w => w.type === 'use_item'));
  } finally {
    t.mock.timers.reset();
  }
});

test('MLG (d): LAN missing player_info fallback timing, dropped fallWaterLevel mismatch, and mid-air forcedMove recovery', () => {
  const sess = {
    ended: false,
    dimensionType: 'the_end',
    fallWaterLevel: 'overworld', // deliberately mismatched; must not block idle()
    ultrawarm: false,
    gate: { done: true },
    bot: {
      quickBarSlot: 0,
      heldItem: { name: 'water_bucket', count: 1, slot: 36 },
      player: { ping: undefined }, // LAN world without periodic latency packet
      game: { dimension: 'the_end', gameMode: 'survival' },
      health: 20,
      registry: mcData,
      inventory: {
        slots: Object.assign(Array(46).fill(null), { 36: { name: 'water_bucket', count: 1, slot: 36 } }),
        selectedItem: null,
      },
      entity: {
        position: v3(0.5, 70, 0.5),
        velocity: v3(0, -0.65, 0),
        isInWater: false,
        isInLava: false,
        isInWeb: false,
        onGround: false,
        eyeHeight: 1.62,
        elytraFlying: false,
        effects: {},
      },
      getControlState: () => false,
      clearControlStates: () => {},
    },
  };
  const drv = {
    epoch: 1,
    halted: false,
    autonomy: { fallWaterReflex: true },
    stopLatch: { halted: false },
    controls: { signal: { aborted: false } },
    pending: new Set(),
    ledger: {
      seq: 1,
      inventoryStateStale: false,
      slots: new Map([[36, { name: 'water_bucket', count: 1, slot: 36, seq: 1 }]]),
      item: (s) => (s === 36 ? { name: 'water_bucket', count: 1, slot: 36, seq: 1 } : null),
    },
    telemetryData: { serverTpsSamples: [], tickDeltas: [] },
    isUltrawarm: () => false,
    worldSnapshot: () => ({ readCell: () => ({ state: 'unknown' }) }),
    session: sess,
  };

  const fw = new MineflayerFallWater(drv, sess);
  // Missing player_info / TPS samples still yields valid LAN fallback timing
  const tFallback = fw.timing(5000);
  assert.ok(tFallback);
  assert.deepEqual([tFallback.server_tps, tFallback.ping_ms, tFallback.clientTickP95Ms, tFallback.jitterMs, tFallback.phaseMs], [20, 50, 50, 25, 50]);
  assert.equal(fw.idle(), true);

  // Actively stalled tickDeltas (<20ms or >120ms) still vetoes timing
  drv.telemetryData.tickDeltas = [10, 50, 50, 50, 50];
  assert.equal(fw.timing(5050), null);
  drv.telemetryData.tickDeltas = [50, 50, 50, 50, 50];
  sess.bot.player.ping = 12;
  const tPing = fw.timing(5100);
  assert.equal(tPing.ping_ms, 12);
  assert.equal(tPing.jitterMs, 25);

  // Mid-air recovery after peak reset via vy < -0.55
  const r = new FallWaterReflex();
  const openIo = {
    blockAt: (p) => (p.y <= 63 ? { name: 'end_stone', shapes: FULL_SHAPE, properties: {} } : { name: 'air', shapes: [], properties: {} }),
    canWrite: () => true,
    prepare: () => 'sent',
    use: () => 'sent',
  };
  // Fresh FallWaterReflex (peak === null, no prior grounded tick) falling fast vy = -0.65 -> arms & pours!
  const recovered = r.tick({
    now: 100,
    epoch: 1,
    dimension: 'the_end',
    ultrawarm: false,
    position: v3(0.5, 65.8, 0.5),
    velocity: v3(0, -0.65, 0),
    onGround: false,
    health: 20,
    enabled: true,
    allowed: true,
    owner: 'owner-1',
    heldSlot: 36,
    bucketSlot: 36,
    heldName: 'water_bucket',
    timing: fullTiming(100, 1),
  }, openIo);
  assert.equal(recovered.armed, true);
  assert.equal(recovered.action, 'pour');
});

test('MLG (e): Preserved safety vetoes (Nether ultrawarm, protected region, missing bucket, policy disabled, levitation/slow_falling, existing water)', () => {
  const policy = new BlockWritePolicy();
  policy.addProtectedRegion({ worldProfile: 'local', dimension: 'overworld', id: 'spawn', min: pt(-5, 60, -5), max: pt(5, 70, 5) });

  const dryWorld = (p) => (p.y <= 63 ? { name: 'stone', shapes: FULL_SHAPE, properties: {} } : { name: 'air', shapes: [], properties: {} });
  const shallowWaterWorld = (p) => (p.y === 63 ? { name: 'water', shapes: [], properties: { level: 0 } } : p.y <= 62 ? { name: 'stone', shapes: FULL_SHAPE, properties: {} } : { name: 'air', shapes: [], properties: {} });
  const deepWaterWorld = (p) => (p.y === 63 || p.y === 62 ? { name: 'water', shapes: [], properties: { level: 0 } } : p.y <= 61 ? { name: 'stone', shapes: FULL_SHAPE, properties: {} } : { name: 'air', shapes: [], properties: {} });

  const baseFrame = {
    now: 0,
    epoch: 1,
    dimension: 'overworld',
    ultrawarm: false,
    position: v3(0.5, 65.8, 0.5),
    velocity: v3(0, -0.7, 0),
    onGround: false,
    health: 20,
    enabled: true,
    allowed: true,
    owner: 'owner-1',
    heldSlot: 36,
    bucketSlot: 36,
    heldName: 'water_bucket',
    timing: fullTiming(0, 1),
  };

  // 1. Nether ultrawarm
  const rNether = new FallWaterReflex();
  assert.equal(rNether.tick({ ...baseFrame, dimension: 'the_nether', ultrawarm: true }, { blockAt: dryWorld, canWrite: () => true, use: () => 'sent' }).action, 'abstain');

  // 2. Protected region canWrite === false
  const rProtected = new FallWaterReflex();
  const protRes = rProtected.tick(baseFrame, {
    blockAt: dryWorld,
    canWrite: (p, kind) => policy.checkWrite({ worldProfile: 'local', dimension: 'overworld', pos: p, action: kind === 'pour' ? 'place' : 'dig', isTargetEmpty: kind === 'pour' }).allowed,
    use: () => 'sent',
  });
  assert.notEqual(protRes.action, 'pour');
  assert.equal(protRes.reason, 'unsafe_basin');

  // 3. No water bucket
  const rNoBucket = new FallWaterReflex();
  const noBucketRes = rNoBucket.tick({ ...baseFrame, heldName: 'stone', bucketSlot: null }, { blockAt: dryWorld, canWrite: () => true, use: () => 'sent' });
  assert.equal(noBucketRes.action, 'abstain');
  assert.equal(noBucketRes.reason, 'missing_bucket');

  // 4. fallWaterReflex: false
  const rDisabled = new FallWaterReflex();
  assert.equal(rDisabled.tick({ ...baseFrame, enabled: false }, { blockAt: dryWorld, canWrite: () => true, use: () => 'sent' }).action, 'abstain');

  // 5. Existing shallow & deep water -> does not pour onto water
  for (const [label, world] of [['shallow', shallowWaterWorld], ['deep', deepWaterWorld]]) {
    const rWater = new FallWaterReflex();
    const res = rWater.tick(baseFrame, { blockAt: world, canWrite: () => true, use: () => 'sent' });
    assert.notEqual(res.action, 'pour', `${label} water must not pour`);
  }

  // 6. Levitation & slow_falling suppress MineflayerFallWater idle() and preempt
  for (const [id, name] of [[25, 'levitation'], [28, 'slow_falling']]) {
    let preempts = 0;
    const drv = {
      epoch: 1,
      halted: false,
      autonomy: { fallWaterReflex: true },
      stopLatch: { halted: false },
      controls: { signal: { aborted: false } },
      pending: new Set(),
      ledger: { inventoryStateStale: false, slots: new Map([[36, { name: 'water_bucket', count: 1 }]]), item: (s) => (s === 36 ? { name: 'water_bucket', count: 1 } : null) },
      telemetryData: { serverTpsSamples: [20], tickDeltas: [50, 50, 50, 50, 50] },
      isUltrawarm: () => false,
      worldSnapshot: () => ({ readCell: () => ({ state: 'unknown' }) }),
      navigationPort: { requestFallWaterPreempt: () => { preempts++; } },
      session: {
        ended: false,
        dimensionType: 'overworld',
        ultrawarm: false,
        gate: { done: true },
        bot: {
          quickBarSlot: 0,
          heldItem: { name: 'water_bucket', count: 1 },
          game: { dimension: 'overworld', gameMode: 'survival' },
          health: 20,
          registry: mcData,
          inventory: { slots: Object.assign(Array(46).fill(null), { 36: { name: 'water_bucket', count: 1 } }), selectedItem: null },
          entity: { position: v3(0.5, 70, 0.5), velocity: v3(0, -0.65, 0), isInWater: false, isInLava: false, isInWeb: false, onGround: false, eyeHeight: 1.62, elytraFlying: false, effects: { [id]: { id, name } } },
          getControlState: () => false,
        },
      },
    };
    const fw = new MineflayerFallWater(drv, drv.session);
    assert.equal(fw.idle(), false, `${name} must disable idle()`);
    const rep = fw.tick(1000);
    assert.equal(preempts, 0, `${name} must not preempt`);
    assert.notEqual(rep.action, 'pour', `${name} must not pour`);
  }

  // 7. Splashing into natural water while in 'prepared' releases lease cleanly instead of deadlocking
  let leaseReleased = false;
  const splashDrv = {
    epoch: 1,
    halted: false,
    autonomy: { fallWaterReflex: true },
    stopLatch: { halted: false },
    controls: { signal: { aborted: false } },
    pending: new Set(),
    ledger: {
      seq: 1,
      inventoryStateStale: false,
      slots: new Map([[36, { name: 'stone', count: 1 }], [38, { name: 'water_bucket', count: 1 }]]),
      item: (s) => (s === 38 ? { name: 'water_bucket', count: 1 } : s === 36 ? { name: 'stone', count: 1 } : null),
    },
    telemetryData: { serverTpsSamples: [20], tickDeltas: [50, 50, 50, 50, 50] },
    isUltrawarm: () => false,
    worldSnapshot: () => ({ readCell: () => ({ state: 'unknown' }) }),
    tryAcquireFallWaterLease: () => {
      const ac = new AbortController();
      return { signal: ac.signal, guard: () => true, release: () => { leaseReleased = true; } };
    },
    session: {
      ended: false,
      dimensionType: 'overworld',
      ultrawarm: false,
      gate: { done: true },
      bot: {
        quickBarSlot: 0,
        heldItem: { name: 'stone', count: 1 },
        game: { dimension: 'overworld', gameMode: 'survival' },
        health: 20,
        registry: mcData,
        inventory: { slots: Object.assign(Array(46).fill(null), { 36: { name: 'stone', count: 1 }, 38: { name: 'water_bucket', count: 1 } }), selectedItem: null },
        entity: { position: v3(0.5, 72, 0.5), velocity: v3(0, -0.7, 0), isInWater: false, isInLava: false, isInWeb: false, onGround: false, eyeHeight: 1.62, elytraFlying: false, effects: {} },
        getControlState: () => false,
        setQuickBarSlot: () => { splashDrv.session.bot._client.write('held_item_slot', { slotId: 2 }); },
        _client: { write: () => true },
      },
    },
  };
  const splashFw = new MineflayerFallWater(splashDrv, splashDrv.session);
  const rawW = splashDrv.session.bot._client.write;
  splashDrv.session.bot._client.write = (type, data, ...rest) => (splashFw.sending ? splashFw.write(rawW, type, data, rest) : rawW(type, data, ...rest));
  const prepRep = splashFw.tick(1000);
  assert.equal(prepRep.action, 'prepare');
  assert.ok(splashFw.lease);
  // Bot splashes into lake before pouring -> idle() returns false in 'prepared' -> lease released
  splashDrv.session.bot.entity.isInWater = true;
  splashDrv.session.bot.entity.velocity = v3(0, -0.05, 0);
  const splashRep = splashFw.tick(1050);
  assert.equal(splashRep.pending, false);
  assert.equal(leaseReleased, true);
  assert.equal(splashFw.lease, null);
});
