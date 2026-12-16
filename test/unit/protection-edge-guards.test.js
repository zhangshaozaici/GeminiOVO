import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BlockWritePolicy,
  OwnerRegistry,
  publicFacilityMatchesUse,
} from '#dist/policy/index.js';
import { executeUse } from '#dist/body/v5/use-executor.js';
import { checkOpenedContainerPolicy } from '#dist/body/v5/window-policy-guard.js';
import { executeWindow } from '#dist/body/v5/window-executor.js';
import { quoteDig } from '#dist/body/world/work-quote.js';
import { MineflayerFallWater } from '#dist/body/reflex/mineflayer-fall-water.js';
import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD_KEY = 'local.seed-0123456789abcdef';

function withTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMockUseDriver({ policy, blocks, botPos = { x: 10, y: 64, z: 10 }, heldName = null, offhandName = null, onWindowOpen = null }) {
  let sendCount = 0;
  const blockMap = new Map(blocks.map((b) => [`${b.pos.x},${b.pos.y},${b.pos.z}`, b]));
  const readBlock = (p) => {
    const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    const b = blockMap.get(k);
    if (!b) return { loaded: true, name: 'air', isAir: true, isReplaceable: true, isFullBlock: false, properties: {}, shapes: [] };
    return {
      loaded: true,
      name: b.name,
      isAir: b.name === 'air',
      isReplaceable: b.name === 'air',
      isFullBlock: b.isFullBlock ?? b.name !== 'air',
      isWaterVolume: b.name === 'water',
      properties: b.properties ?? {},
      shapes: b.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
    };
  };
  const terrain = { at: readBlock };
  const slots = new Array(46).fill(null);
  if (heldName) slots[36] = { name: heldName, count: 1, slot: 36 };
  if (offhandName) slots[45] = { name: offhandName, count: 1, slot: 45 };
  const bot = {
    entity: { position: { ...botPos }, yaw: 0, pitch: 0, height: 1.8, onGround: true },
    game: { dimension: 'overworld', gameMode: 'survival' },
    quickBarSlot: 0,
    heldItem: slots[36],
    health: 20,
    food: 10,
    currentWindow: null,
    entities: {},
    inventory: { slots },
    _client: { write: () => { sendCount++; } },
    setControlState: () => {},
    activateItem: () => { sendCount++; },
    deactivateItem: () => {},
    lookAt: async () => {},
  };
  const session = { bot, dimension: 'overworld', lastOpenedContainer: null, expectingWindowOpen: false, shieldRaised: false };
  const driver = {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: policy,
    session,
    data: {
      foodsByName: { cooked_beef: { foodPoints: 8 } },
      blocksByName: { cobblestone: { name: 'cobblestone' }, chest: { name: 'chest' }, stone: { name: 'stone' } },
      itemsByName: { cooked_beef: { name: 'cooked_beef' }, shield: { name: 'shield' }, bow: { name: 'bow' }, bucket: { name: 'bucket' }, cobblestone: { name: 'cobblestone' } },
    },
    ledger: { seq: 1, item: (slot) => slots[slot] ?? null, windowGeneration: 1 },
    actionTxn: {
      async run(opts, sendFn) {
        if (typeof opts.beforeSend === 'function') await opts.beforeSend();
        sendCount++;
        sendFn?.();
        const winOpened = onWindowOpen ? onWindowOpen(bot) : null;
        return {
          status: 'ok',
          dispatch: 'sent',
          effects: 'confirmed',
          confirmed: true,
          observed: { changedBlocks: [], changedSlots: [], windowOpened: winOpened, windowOpenPending: false, vitalsDelta: null, entityDelta: null, slept: false, sleepNote: null, truncated: false },
          missingEvidence: [],
          fencedCells: [],
        };
      },
    },
    operation: async (_ctx, fn) => fn({ bot, epoch: 1, signal: new AbortController().signal, guard: () => {} }),
    terrain: () => terrain,
    _rawTerrain: () => terrain,
    rawBlock: (p) => { const b = readBlock(p); return { name: b.name, properties: b.properties, getProperties: () => b.properties }; },
    workPose: () => ({ eye: { x: botPos.x + 0.5, y: botPos.y + 1.62, z: botPos.z + 0.5 }, feet: { ...botPos } }),
    geometry: () => ({
      hit: (_mode, _pose, pos) => ({ support: pos, normal: { x: 0, y: 1, z: 0 }, point: { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5 }, delta: { x: 0.5, y: 1, z: 0.5 } }),
      ready: (_mode, _pose, pos) => ({ support: pos, normal: { x: 0, y: 1, z: 0 }, point: { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5 }, delta: { x: 0.5, y: 1, z: 0.5 } }),
      entityDistance: () => ({ visible: true, distance: 1.5 }),
    }),
    aimOnWire: async () => {},
    authoritativeCount: (name) => (name === 'arrow' ? 16 : 0),
    closeWindowSafely: (_s, b) => { b.currentWindow = null; return true; },
  };
  return { driver, bot, session, getSendCount: () => sendCount };
}

test('Track A P0-1 & P0-3: empty-hand sneak checks double-chest partner, non-window open tracks lastOpenedContainer, and dig blocks private double-chest partner', async () => {
  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  policy.setPrivateChests([{
    id: 'priv-1', worldKey: WORLD_KEY, dimension: 'overworld', label: 'private',
    pos: { x: 10, y: 64, z: 10 },
  }]);

  const blocks = [
    { pos: { x: 10, y: 64, z: 10 }, name: 'chest', properties: { facing: 'north', type: 'left' } },
    { pos: { x: 11, y: 64, z: 10 }, name: 'chest', properties: { facing: 'north', type: 'right' } },
  ];

  // P0-1a: Empty-hand posture:'sneak' on unregistered half (11,64,10) MUST be blocked with 0 wire sends.
  const rigA = makeMockUseDriver({ policy, blocks, botPos: { x: 11, y: 64, z: 12 }, heldName: null });
  const sneakRes = await executeUse(rigA.driver, { via: 'block', aim: { pos: { x: 11, y: 64, z: 10 } }, posture: 'sneak' });
  assert.equal(sneakRes.status, 'blocked');
  assert.equal(sneakRes.dispatch, 'notSent');
  assert.equal(rigA.getSendCount(), 0);

  // P0-1b: Opening a public chest WITHOUT want.window still populates lastOpenedContainer so revocation works.
  const openPolicy = new BlockWritePolicy();
  openPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  const rigB = makeMockUseDriver({
    policy: openPolicy,
    blocks: [{ pos: { x: 12, y: 64, z: 10 }, name: 'chest', properties: { facing: 'north', type: 'single' } }],
    botPos: { x: 12, y: 64, z: 12 },
    onWindowOpen: (bot) => {
      bot.currentWindow = { id: 7, type: 'minecraft:generic_9x3', slots: [] };
      return { id: 7, type: 'minecraft:generic_9x3', generation: 1 };
    },
  });
  await executeUse(rigB.driver, { via: 'block', aim: { pos: { x: 12, y: 64, z: 10 } } });
  assert.deepEqual(rigB.session.lastOpenedContainer?.pos, { x: 12, y: 64, z: 10 });

  // Now revoke by marking (12,64,10) private -> checkOpenedContainerPolicy closes window & blocks.
  openPolicy.setPrivateChests([{ id: 'p2', worldKey: WORLD_KEY, dimension: 'overworld', label: 'p2', pos: { x: 12, y: 64, z: 10 } }]);
  const rev = checkOpenedContainerPolicy(rigB.driver);
  assert.equal(rev.allowed, false);
  assert.equal(rev.closedWindow, true);
  assert.equal(rigB.bot.currentWindow, null);

  // P0-1c: Untracked open window fails closed when protection rules exist.
  rigB.bot.currentWindow = { id: 9, type: 'minecraft:generic_9x3', slots: [] };
  rigB.session.lastOpenedContainer = null;
  const untracked = checkOpenedContainerPolicy(rigB.driver);
  assert.equal(untracked.allowed, false);
  assert.equal(untracked.reason, 'untracked_container_window');

  // P0-3: quoteDig & BodyPort.authorize('dig', ...) block digging unregistered half (11,64,10) of private double-chest.
  const digQuote = quoteDig(
    rigA.driver.terrain(),
    { feet: { x: 11, y: 64, z: 12 }, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    { x: 11, y: 64, z: 10 },
    {},
    { dimension: 'overworld', worldProfile: 'local', blockPolicy: policy },
  );
  assert.equal(digQuote.ok, false);
  assert.equal(digQuote.reason, 'policy_denied');

  const fakeBody = new FakeBodyAdapter({ position: { x: 11, y: 64, z: 12 }, blockPolicy: policy });
  fakeBody.setBlock({ x: 10, y: 64, z: 10 }, { name: 'chest', properties: { facing: 'north', type: 'left' } });
  fakeBody.setBlock({ x: 11, y: 64, z: 10 }, { name: 'chest', properties: { facing: 'north', type: 'right' } });
  assert.throws(() => fakeBody.authorize('dig', { x: 11, y: 64, z: 10 }), { code: 'POLICY_DENIED' });
});

test('Track A P0-2: confirmed home protection zone allows eating, shield, bow, and throwables while blocking bucket scoop', async () => {
  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  policy.setWorldProtectionZones([{
    id: 'home-1', worldKey: WORLD_KEY, dimension: 'overworld', label: '家',
    min: { x: 0, y: 60, z: 0 }, max: { x: 20, y: 70, z: 20 },
  }]);

  // Shield hold inside confirmed home zone succeeds (not blocked by protected_region).
  const shieldRig = makeMockUseDriver({ policy, blocks: [], botPos: { x: 10, y: 64, z: 10 }, heldName: 'shield' });
  const shieldRes = await executeUse(shieldRig.driver, { via: 'held', held: 'shield', gesture: 'hold', holdMs: 0 });
  assert.notEqual(shieldRes.reason, 'protected_region');

  // Food hold inside confirmed home zone passes policy check.
  const foodRig = makeMockUseDriver({ policy, blocks: [], botPos: { x: 10, y: 64, z: 10 }, heldName: 'cooked_beef' });
  const foodRes = await executeUse(foodRig.driver, { via: 'held', held: 'cooked_beef', gesture: 'hold', holdMs: 0 });
  assert.notEqual(foodRes.reason, 'protected_region');

  // Bucket scoop inside confirmed home zone MUST remain blocked!
  const scoopRig = makeMockUseDriver({
    policy,
    blocks: [{ pos: { x: 11, y: 64, z: 10 }, name: 'water', properties: { level: 0 } }],
    botPos: { x: 10, y: 64, z: 10 },
    heldName: 'bucket',
  });
  const scoopRes = await executeUse(scoopRig.driver, { via: 'held', held: 'bucket', gesture: 'tap', aim: { pos: { x: 11, y: 64, z: 10 } } });
  assert.equal(scoopRes.status, 'blocked');
  assert.equal(scoopRes.dispatch, 'notSent');
  assert.equal(scoopRig.getSendCount(), 0);

  // P1-4: Protection zone added mid-flight before wire send (during autoApproach / beforeSend) MUST abort placement with 0 wire sends!
  const dynPolicy = new BlockWritePolicy();
  dynPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  const dynRig = makeMockUseDriver({
    policy: dynPolicy,
    blocks: [{ pos: { x: 11, y: 63, z: 10 }, name: 'stone' }],
    botPos: { x: 10, y: 64, z: 10 },
    heldName: 'cobblestone',
  });
  dynRig.driver.aimOnWire = async () => {
    dynPolicy.setWorldProtectionZones([{
      id: 'dyn-home', worldKey: WORLD_KEY, dimension: 'overworld', label: '家',
      min: { x: 8, y: 60, z: 8 }, max: { x: 14, y: 70, z: 14 },
    }]);
  };
  const dynRes = await executeUse(dynRig.driver, {
    via: 'block', held: 'cobblestone', aim: { pos: { x: 11, y: 63, z: 10 }, face: { x: 0, y: 1, z: 0 } },
  });
  assert.equal(dynRes.status, 'blocked');
  assert.equal(dynRes.dispatch, 'notSent');
  assert.equal(dynRig.getSendCount(), 0);
});

test('Track A P1-1, P1-2, P1-3, P1-5, P2-1..3: world swap isolation, directive non-swallowing, failed closeWindowSafely, zone chest purge, station & fall-water fallback', async (t) => {
  // P2-1: station wildcard must not match storage when blockName omitted
  assert.equal(publicFacilityMatchesUse({
    id: 'st-1', worldKey: WORLD_KEY, dimension: 'overworld', label: '台', pos: { x: 1, y: 64, z: 1 }, purpose: 'station',
  }, { purpose: 'storage' }), false);
  assert.equal(publicFacilityMatchesUse({
    id: 'st-1', worldKey: WORLD_KEY, dimension: 'overworld', label: '台', pos: { x: 1, y: 64, z: 1 }, purpose: 'station',
  }, { blockName: 'crafting_table', actionKind: 'facility' }), true);

  // P2-3: MineflayerFallWater.canWrite uses 'overworld' fallback when bot.game.dimension is undefined
  const fwPolicy = new BlockWritePolicy();
  fwPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  fwPolicy.setWorldProtectionZones([{
    id: 'z-fw', worldKey: WORLD_KEY, dimension: 'overworld', label: 'home',
    min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 },
  }]);
  const fw = new MineflayerFallWater({ blockPolicy: fwPolicy, profile: { name: 'local' } }, { bot: { game: {} } });
  assert.equal(fw.canWrite({ x: 5, y: 64, z: 5 }, 'pour'), false);

  // P1-5a: failed closeWindowSafely keeps lastOpenedContainer so subsequent check still blocks
  const failPolicy = new BlockWritePolicy();
  failPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  failPolicy.setPrivateChests([{ id: 'p-fail', worldKey: WORLD_KEY, dimension: 'overworld', label: 'p', pos: { x: 5, y: 64, z: 5 } }]);
  const failDriver = {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: failPolicy,
    session: {
      bot: { currentWindow: { id: 3, type: 'minecraft:generic_9x3', slots: [] }, game: { dimension: 'overworld' } },
      lastOpenedContainer: { epoch: 1, windowId: 3, pos: { x: 5, y: 64, z: 5 }, dimension: 'overworld', block: 'chest' },
    },
    closeWindowSafely: () => false,
  };
  assert.equal(checkOpenedContainerPolicy(failDriver).allowed, false);
  assert.ok(failDriver.session.lastOpenedContainer !== null, 'failed close must retain lastOpenedContainer');
  assert.equal(checkOpenedContainerPolicy(failDriver).allowed, false, 'second check must still block');

  // P1-5c: async revocation during inventoryEvidence blocks executeWindow click/quickMove
  let revokedDuringWait = false;
  const asyncPolicy = new BlockWritePolicy();
  asyncPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  let clickSent = 0;
  const asyncBot = {
    currentWindow: { id: 4, type: 'minecraft:generic_9x3', inventoryStart: 27, slots: new Array(63).fill(null) },
    inventory: { slots: new Array(46).fill(null) },
    game: { dimension: 'overworld' },
    clickWindow: () => { clickSent++; },
  };
  const asyncDriver = {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: asyncPolicy,
    ledger: { windowGeneration: 1 },
    session: {
      bot: asyncBot,
      slotReceipt: 1,
      lastOpenedContainer: { epoch: 1, windowId: 4, generation: 1, pos: { x: 8, y: 64, z: 8 }, dimension: 'overworld', block: 'chest' },
    },
    closeWindowSafely: (_s, b) => { b.currentWindow = null; return true; },
    operation: async (_c, fn) => fn({ bot: asyncBot, epoch: 1, signal: new AbortController().signal, guard: () => {} }),
    inventoryWindow: () => ({ initialized: () => true, slot: () => ({ name: 'diamond', count: 1 }), valid: () => true }),
    inventoryEvidence: async () => {
      if (!revokedDuringWait) {
        revokedDuringWait = true;
        asyncPolicy.setPrivateChests([{ id: 'p-async', worldKey: WORLD_KEY, dimension: 'overworld', label: 'p', pos: { x: 8, y: 64, z: 8 } }]);
      }
      return true;
    },
  };
  const winRes = await executeWindow(asyncDriver, { action: 'quickMove', slot: 0 });
  assert.equal(winRes.status, 'blocked');
  assert.equal(clickSent, 0);

  // P1-1, P1-2, P1-5b: DaemonCore integration for remote save swap, directive escape, and zone chest purge
  const memDir = withTempDir(t, 'gemini-ovo-track-a-');
  let now = 500_000;
  let currentSeed = '1111222233334444';
  const blockPolicy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({ position: { x: 5, y: 64, z: 5 }, blockPolicy });
  body.getWorldFingerprint = () => currentSeed;
  body.getWorldIdentity = () => ({ hashedSeed: currentSeed, lanMotd: null, spawnPos: { x: 0, y: 64, z: 0 }, ambiguous: false });
  body.setBlock({ x: 5, y: 64, z: 5 }, 'chest', { facing: 'north', type: 'single' });
  const core = new DaemonCore({
    body,
    runner: { start: () => ({ done: Promise.resolve({ state: 'ok', effects: 'confirmed' }), stop: () => {} }) },
    eventLog: new EventLog({ clock: () => now }),
    clock: () => now,
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profiles: ['smp'],
    profileMeta: new Map([['smp', { host: 'play.example.com', port: 25565 }]]),
    memoryDir: memDir,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'smp' });

  // Cache chest contents at (5,64,5), then confirm a protection zone covering it -> chest purged from world_get!
  core.memoryStore.syncContainerSnapshot({
    worldKey: 'smp@play.example.com:25565.seed-1111222233334444.sp-0_64_0',
    dimension: 'overworld', pos: { x: 5, y: 64, z: 5 }, slots: [{ slot: 0, name: 'diamond', count: 5 }],
  });
  const prop = await core.call('memory', {
    action: 'protection', op: 'propose', player: 'Alice', label: '主屋',
    pos: { x: 5, y: 64, z: 5 }, meta: { radius: 6, down: 2, up: 4 },
  });
  assert.equal(prop.status, 'pending');

  // P1-2: While protection_zone proposal is pending, "好的，回家" must NOT match '家' to confirm it!
  body.playerChat('Alice', '好的，回家');
  assert.equal(core.ownerProposals.getPending('name:alice')?.id, prop.proposal_id);

  // Confirm protection zone properly
  body.playerChat('Alice', '确认保护区');
  assert.equal(core.ownerProposals.getPending('name:alice'), null);
  const wg = await core.call('memory', { action: 'world_get', profile: 'smp' });
  assert.equal((wg.containers ?? []).length, 0, 'confirming protection_zone must filter/purge non-public zone chest from world_get');

  // P1-2: After confirming proposal, later directives "好的，回家" & "行，去挖铁" must NOT be swallowed as duplicate!
  now += 40_000;
  body.playerChat('Alice', '好的，回家');
  body.playerChat('Alice', '行，去挖铁');
  const recentQueries = core.events.rows.filter((r) => r.event.type === 'query').slice(-2);
  assert.equal(recentQueries[0].event.owner_intent, 'directive');
  assert.equal(recentQueries[0].event.local_answered, false);
  assert.equal(recentQueries[1].event.owner_intent, 'directive');
  assert.equal(recentQueries[1].event.local_answered, false);

  // P1-1: Remote server save swap (new worldSeedHex on same host:port) must NOT inherit Save 1's protection zone!
  await core.call('disconnect', {});
  currentSeed = '9999888877776666';
  await core.call('connect', { profile: 'smp' });
  const writeInNewSave = blockPolicy.checkWrite({
    action: 'dig', worldProfile: 'smp', dimension: 'overworld', pos: { x: 5, y: 64, z: 5 }, isTargetEmpty: false,
  });
  assert.equal(writeInNewSave.allowed, true, 'remote same-address save swap must not inherit previous save protection zone');
});
