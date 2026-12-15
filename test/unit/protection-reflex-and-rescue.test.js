import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { AUTONOMY_TIERS as T, StopLatch } from '../../dist/body/autonomy-stack.js';
import { Locomotion, TerrainView } from '../../dist/body/navigation/index.js';
import { computeVitalExits, planDrowningEscape, proposeVitalEscape } from '../../dist/body/reflex/reflex-vital-plan.js';
import { MineflayerFallWater } from '../../dist/body/reflex/mineflayer-fall-water.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { syncWorldProtectionPolicy } from '../../dist/daemon/protection-tool-handler.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const MC_DATA = minecraftData('1.20.1');
const WORLD_KEY = 'local.seed-fedcba9876543210';

function makeTempDir(t, prefix = 'gemini-ovo-prr-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorld(blocks) {
  const map = new Map(Object.entries(blocks));
  const blockAt = (pos) => {
    const fx = Math.floor(pos.x), fy = Math.floor(pos.y), fz = Math.floor(pos.z);
    const name = map.get(`${fx},${fy},${fz}`) ?? 'air';
    const def = MC_DATA.blocksByName[name] ?? MC_DATA.blocksByName.air;
    const isAir = name === 'air';
    const isWater = name === 'water';
    return {
      name,
      position: { x: fx, y: fy, z: fz },
      stateId: def.defaultState,
      diggable: !isAir && !isWater && def.diggable !== false,
      hardness: def.hardness ?? 0,
      boundingBox: isAir || isWater ? 'empty' : 'block',
      shapes: isAir || isWater ? [] : [[0, 0, 0, 1, 1, 1]],
      properties: isWater ? { level: 0 } : {},
    };
  };
  return { terrain: new TerrainView({ blockAt }, MC_DATA), blockAt };
}

function makeConfirmedPolicy(min, max) {
  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  policy.setWorldProtectionZones([{
    id: 'home-protect',
    worldKey: WORLD_KEY,
    dimension: 'overworld',
    label: '家',
    min,
    max,
  }]);
  return policy;
}

test('Suffocation & drowning self-rescue never break walls or place doors inside confirmed protection zones, and request help when trapped', () => {
  // 1. Suffocation fully enclosed inside confirmed protection zone -> zero dig breach, emits vital_trapped
  const suffBlocks = {
    '5,63,5': 'stone',
    '5,65,5': 'dirt', // eye cell suffocating inside protected house
    '6,64,5': 'stone', '4,64,5': 'stone', '5,64,6': 'stone', '5,64,4': 'stone',
    '6,65,5': 'stone', '4,65,5': 'stone', '5,65,6': 'stone', '5,65,4': 'stone',
  };
  const { terrain: suffTerrain, blockAt: suffBlockAt } = makeWorld(suffBlocks);
  const protectedPolicy = makeConfirmedPolicy({ x: 3, y: 62, z: 3 }, { x: 8, y: 68, z: 8 });
  const trappedEvents = [];
  const botSuff = {
    entity: { position: { x: 5.5, y: 64, z: 5.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62, effects: {} },
    game: { dimension: 'overworld' },
    entities: {},
    inventory: { slots: [] },
    heldItem: null,
    quickBarSlot: 0,
  };
  const driverSuff = Object.assign(new EventEmitter(), {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: protectedPolicy,
    navigationPort: { blockPolicy: protectedPolicy, profile: 'local' },
    stopLatch: new StopLatch(),
    data: MC_DATA,
    bot: botSuff,
    session: { bot: botSuff, dimension: 'overworld' },
    ledger: { item: () => null },
    isProtectedCell: (pos, dim) => protectedPolicy.isProtected({ worldProfile: 'local', dimension: dim, pos }),
    rawBlock: suffBlockAt,
    terrain: () => suffTerrain,
    workPose: () => ({ feet: { x: 5.5, y: 64, z: 5.5 }, eye: { x: 5.5, y: 65.62, z: 5.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
  });
  driverSuff.on('vital_trapped', (ev) => trappedEvents.push(ev));

  const suffMotion = new Locomotion({ t: suffTerrain, bot: botSuff, source: driverSuff });
  assert.equal(suffMotion.hazard(), 'suffocation');
  const suffExits = computeVitalExits(driverSuff, suffMotion, 'suffocation');
  assert.equal(suffExits.length, 0, 'must NOT propose suffocation_breach dig inside confirmed protection zone');
  const suffCands = new Map();
  proposeVitalEscape(driverSuff, suffCands, suffMotion, 'suffocation');
  assert.equal(suffCands.size, 0, 'no write/dig reflex candidate may be emitted');
  assert.equal(trappedEvents.length, 1, 'must emit vital_trapped to request help');
  assert.equal(trappedEvents[0].hazard, 'suffocation');

  // 1b. Suffocation inside confirmed protection zone when a passable side exit exists -> safe zero-edit move, NO dig
  const { terrain: sideTerrain, blockAt: sideBlockAt } = makeWorld({
    '5,63,5': 'stone', '6,63,5': 'stone', '5,65,5': 'dirt',
    '4,64,5': 'stone', '5,64,6': 'stone', '5,64,4': 'stone',
  });
  const driverSide = Object.assign(new EventEmitter(), {
    ...driverSuff,
    rawBlock: sideBlockAt,
    terrain: () => sideTerrain,
  });
  const sideMotion = new Locomotion({ t: sideTerrain, bot: botSuff, source: driverSide });
  const sideCands = new Map();
  proposeVitalEscape(driverSide, sideCands, sideMotion, 'suffocation');
  const sideProposal = sideCands.get(T.VITAL_ESCAPE);
  assert.equal(sideProposal?.id, 'mc.move', 'must retreat via passable exit instead of breaking protected wall');
  assert.equal(sideProposal?.args?.route, 'safe');
  assert.equal(sideProposal?.args?.maxBreak, 0);
  assert.equal(sideProposal?.args?.maxPlace, 0);

  // 2. Drowning inside enclosed protected water box while holding BOTH iron_pickaxe AND oak_door!
  // Also verifies dual-policy enforcement when driver.blockPolicy has protection even if navigationPort.blockPolicy is separate.
  const drownBlocks = {};
  for (let x = 3; x <= 7; x++) for (let y = 62; y <= 67; y++) for (let z = 3; z <= 7; z++) {
    drownBlocks[`${x},${y},${z}`] = (x === 5 && z === 5 && (y === 64 || y === 65)) ? 'water' : 'dirt';
  }
  const { terrain: drownTerrain, blockAt: drownBlockAt } = makeWorld(drownBlocks);
  const invSlots = new Array(46).fill(null);
  invSlots[36] = { name: 'iron_pickaxe', count: 1, slot: 36 };
  invSlots[37] = { name: 'oak_door', count: 2, slot: 37 };
  const botDrown = {
    entity: { position: { x: 5.5, y: 64, z: 5.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, isInWater: true, width: 0.6, height: 1.8, eyeHeight: 1.62, effects: {} },
    game: { dimension: 'overworld' },
    entities: {},
    inventory: { slots: invSlots },
    heldItem: invSlots[36],
    quickBarSlot: 0,
    oxygenLevel: 2,
    airSupply: 30,
  };
  const separatePortPolicy = new BlockWritePolicy();
  const driverDrown = Object.assign(new EventEmitter(), {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: protectedPolicy,
    navigationPort: { blockPolicy: separatePortPolicy, profile: 'local' },
    stopLatch: new StopLatch(),
    data: MC_DATA,
    bot: botDrown,
    session: { bot: botDrown, dimension: 'overworld', airSupply: 30 },
    ledger: { item: (slot) => invSlots[slot] ?? null },
    authoritativeItems: () => [invSlots[36], invSlots[37]],
    isProtectedCell: (pos, dim) => protectedPolicy.isProtected({ worldProfile: 'local', dimension: dim, pos }),
    rawBlock: drownBlockAt,
    terrain: () => drownTerrain,
    workPose: () => ({ feet: { x: 5.5, y: 64, z: 5.5 }, eye: { x: 5.5, y: 65.62, z: 5.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
  });
  const drownTrapped = [];
  driverDrown.on('vital_trapped', (ev) => drownTrapped.push(ev));

  const drownMotion = new Locomotion({
    t: drownTerrain,
    bot: botDrown,
    source: driverDrown,
    ex: { spec: { mode: 'wilderness' } },
  });
  const breathPlan = planDrowningEscape(driverDrown, drownMotion);
  assert.equal(breathPlan.candidates.some((c) => c.requiresDig || c.requiresDoorPlace), false,
    'drowning escape must NOT propose digging ceiling/wall or placing underwater door inside protected zone');
  const drownCands = new Map();
  proposeVitalEscape(driverDrown, drownCands, drownMotion, 'drowning', breathPlan);
  assert.equal(drownCands.size, 0, 'no dig or door-place candidate allowed inside protected zone');
  assert.equal(drownTrapped.length, 1, 'enclosed drowning in protected zone must emit vital_trapped');

  // Locomotion.drowningPaths() must NEVER emit door-place or dig candidates even during wilderness navigation
  const locoPaths = drownMotion.drowningPaths();
  assert.equal(locoPaths.air.some((c) => c.requiresDig || c.requiresDoorPlace), false,
    'Locomotion.drowningPaths must never treat door placement or dig as a swim exit');

  // 3. Fall-water bucket reflex must NOT pour or scoop inside confirmed protection zone (allowed outside)
  const fallReflex = new MineflayerFallWater(driverDrown, { bot: botDrown });
  assert.equal(fallReflex.canWrite({ x: 5, y: 64, z: 5 }, 'pour'), false, 'fall-water pour denied inside confirmed protection zone');
  assert.equal(fallReflex.canWrite({ x: 5, y: 64, z: 5 }, 'scoop'), false, 'fall-water scoop denied inside confirmed protection zone');
  assert.equal(fallReflex.canWrite({ x: 20, y: 64, z: 20 }, 'pour'), true, 'fall-water pour allowed outside protection zone');
});

test('Owner stop latches cleanly without resuming foreground tasks, preserves halted safe-move bounds, and ScriptRunner cannot bypass confirmed protection', async (t) => {
  const dir = makeTempDir(t);
  const bodyPolicy = new BlockWritePolicy();
  const driverPolicy = new BlockWritePolicy();
  const navPortPolicy = new BlockWritePolicy();
  const writes = [];
  let activeTaskResumed = false;

  class GuardedBody extends BodyPort {
    constructor() {
      super({ blockPolicy: bodyPolicy });
      this.profile = 'local';
      this.dim = 'overworld';
      this.seedHex = 'fedcba9876543210';
      this.hazardNow = 'lava';
      this.driver = {
        blockPolicy: driverPolicy,
        navigationPort: { blockPolicy: navPortPolicy, profile: 'local' },
      };
    }
    async connect(profile, epoch) { this.profile = profile; this.setEpoch(epoch); }
    async waitForSpawn() {}
    async disconnect() {}
    stopControls() { return true; }
    dimension() { return this.dim; }
    getWorldFingerprint() { return this.seedHex; }
    hasActiveHazard(h) { return h === this.hazardNow; }
    snapshot() { return { pos: { x: 5, y: 64, z: 5 }, dimension: this.dim, health: 20, food: 20, inventory: { cobblestone: 16 }, entities: [] }; }
    chat() {}
    async execute(cap, args, ctx) {
      if (cap === 'mc.wait') {
        await new Promise((resolve) => {
          const onAbort = () => resolve();
          if (ctx?.signal?.aborted) return resolve();
          ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });
          setTimeout(() => { activeTaskResumed = true; resolve(); }, 400);
        });
        return { status: 'ok', effects: 'confirmed' };
      }
      if (cap === 'mc.dig' || cap === 'mc.use') {
        const pos = cap === 'mc.dig' ? args.pos : args.aim?.pos;
        const action = cap === 'mc.dig' ? 'dig' : 'place';
        const v = navPortPolicy.checkWrite({ action, worldProfile: this.profile, dimension: this.dim, pos, isTargetEmpty: action === 'place' });
        if (!v.allowed) return { status: 'blocked', dispatch: 'notSent', effects: 'confirmed', reason: 'protected_region' };
        writes.push({ cap, pos });
        return { status: 'ok', effects: 'confirmed', pos };
      }
      return { status: 'ok', effects: 'confirmed' };
    }
  }

  const body = new GuardedBody();
  const owners = new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' });
  const core = new DaemonCore({ body, owners, memoryDir: dir, ambientChat: false });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Owner confirms protection zone -> MUST sync to bodyPolicy, driverPolicy, AND driver.navigationPort.blockPolicy!
  const prop = await core.call('memory', {
    action: 'protection',
    op: 'propose',
    player: 'Alice',
    meta: { cornerA: { x: 2, y: 62, z: 2 }, cornerB: { x: 8, y: 68, z: 8 } },
  });
  assert.equal(prop.status, 'pending');
  body.emit('chat', { epoch: core.epoch, name: 'Alice', text: '确认' });

  // Verify ALL THREE policy references received the confirmed protection zone
  for (const [label, pol] of [['body', bodyPolicy], ['driver', driverPolicy], ['navigationPort', navPortPolicy]]) {
    const v = pol.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 5, y: 64, z: 5 }, isTargetEmpty: false });
    assert.equal(v.allowed, false, `${label}.blockPolicy must enforce confirmed protection zone`);
  }

  // Temporary ScriptRunner script cannot bypass protection
  const runner = new ScriptRunner();
  t.after(() => runner.close());
  const scriptJob = runner.start(`
    const d = await mc.dig({ pos: { x: 5, y: 64, z: 5 } });
    const p = await mc.use({ via: 'block', aim: { pos: { x: 5, y: 65, z: 5 } }, want: { block: 'cobblestone' } });
    return { d, p };
  `, (cap, args) => body.execute(cap, args));
  const scriptReceipt = await scriptJob.done;
  assert.equal(scriptReceipt.state, 'ok');
  assert.equal(scriptReceipt.returned.d.reason, 'protected_region');
  assert.equal(scriptReceipt.returned.p.reason, 'protected_region');
  assert.equal(writes.length, 0);

  // Owner stop during active task: latches StopLatch, cancels task, never resumes original task,
  // and halted escape ONLY permits safe/zero-edit vital movement (never dig/place/wilderness).
  const runPromise = core.call('run_script', { request_id: 'req-stop-1', code: 'await mc.wait({ ms: 5000 }); return "resumed";' });
  await new Promise((r) => setTimeout(r, 40));
  const stopRes = await core.call('stop', {});
  assert.ok(stopRes.state === 'stopped' || stopRes.state === 'stopping', `unexpected stop state=${stopRes.state}`);
  assert.equal(core.stopLatch.halted, true);
  const settled = await runPromise.catch((e) => ({ state: 'stopped', err: e }));
  assert.equal(settled.state, 'stopped');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(activeTaskResumed, false, 'original task must NOT resume after owner stop');

  // Verify halted escape arbitration strictly allows safe zero-edit fatal-hazard move and denies dig/place/wilderness
  const safeEscape = {
    tier: T.VITAL_ESCAPE, hazard: 'lava', hazardConfirmed: true, hazardActive: true,
    safeOnlyRaw: true, isTyped: true, id: 'mc.move',
    args: { to: { x: 6, y: 64, z: 5 }, route: 'safe', maxBreak: 0, maxPlace: 0 },
  };
  const digEscape = {
    tier: T.VITAL_ESCAPE, hazard: 'suffocation', hazardConfirmed: true, hazardActive: true,
    safeOnlyRaw: false, isTyped: true, id: 'mc.dig',
    args: { pos: { x: 5, y: 65, z: 5 } },
  };
  const wildEscape = {
    tier: T.VITAL_ESCAPE, hazard: 'lava', hazardConfirmed: true, hazardActive: true,
    safeOnlyRaw: true, isTyped: true, id: 'mc.move',
    args: { to: { x: 6, y: 64, z: 5 }, route: 'wilderness', maxBreak: 1, maxPlace: 1 },
  };
  assert.equal(core.reflexOrchestrator.isHaltedEscapeAllowed(safeEscape), true, 'bounded safe zero-edit fatal-hazard escape remains allowed while halted');
  assert.equal(core.reflexOrchestrator.isHaltedEscapeAllowed(digEscape), false, 'halted escape must NEVER permit digging');
  assert.equal(core.reflexOrchestrator.isHaltedEscapeAllowed(wildEscape), false, 'halted escape must NEVER permit wilderness or non-zero edit budgets');
  assert.equal(typeof syncWorldProtectionPolicy, 'function');
});
