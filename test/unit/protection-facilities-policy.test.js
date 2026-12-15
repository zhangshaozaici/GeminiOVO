import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { ERROR_CODES as E } from '../../dist/contracts/index.js';

const WORLD_A = 'local.seed-0123456789abcdef';
const WORLD_B = 'local.seed-fedcba9876543210';

function makeTempDir(t, prefix = 'gemini-ovo-p41-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeDaemonBody({ policy, containerMemory, worldSeedHex = '0123456789abcdef' }) {
  const body = new EventEmitter();
  const closedWindows = [];
  const fakeWindow = { id: 7, type: 'minecraft:generic_9x6', title: 'Large Chest', slots: [] };
  const bot = {
    game: { dimension: 'overworld' },
    entity: { position: { x: 5.5, y: 64, z: 5.5 } },
    currentWindow: fakeWindow,
  };
  body.epoch = 0;
  body.profile = 'local';
  body.blockPolicy = policy;
  body.containerMemory = containerMemory;
  body.closedWindows = closedWindows;
  body.driver = {
    epoch: 0,
    blockPolicy: policy,
    navigationPort: { blockPolicy: new BlockWritePolicy(), profile: 'local' },
    containerMemory,
    session: {
      bot,
      lastOpenedContainer: {
        epoch: 1,
        dimension: 'overworld',
        pos: { x: 4, y: 64, z: 4 },
        partnerPos: { x: 5, y: 64, z: 4 },
        block: 'chest',
        windowId: 7,
        generation: 1,
      },
    },
    closeWindowSafely(_s, b, win) {
      closedWindows.push(win?.id ?? null);
      if (b.currentWindow === win) b.currentWindow = null;
      return true;
    },
  };
  body.connect = async (profile, epoch) => {
    body.profile = profile;
    body.epoch = epoch;
    body.driver.epoch = epoch;
    body.driver.session.lastOpenedContainer.epoch = epoch;
  };
  body.waitForSpawn = async () => {};
  body.disconnect = async () => {};
  body.setEpoch = (ep) => { body.epoch = ep; body.driver.epoch = ep; };
  body.stopControls = () => true;
  body.dimension = () => 'overworld';
  body.getWorldFingerprint = () => worldSeedHex;
  body.snapshot = () => ({ pos: { x: 5.5, y: 64, z: 5.5 }, dimension: 'overworld', health: 20, food: 20, inventory: {}, entities: [] });
  body.queryContainerMemory = (opts) => containerMemory.query(opts);
  return body;
}

test('Confirmed zone allows doors and exact public facilities by position & purpose, denies unlisted chests/mechanisms/writes', () => {
  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_A, verified: true });
  policy.setWorldProtectionZones([
    {
      id: 'home-zone',
      worldKey: WORLD_A,
      dimension: 'overworld',
      label: '家',
      min: { x: 0, y: 62, z: 0 },
      max: { x: 12, y: 70, z: 12 },
    },
  ]);
  policy.setPublicFacilities([
    {
      id: 'pub-furnace',
      worldKey: WORLD_A,
      dimension: 'overworld',
      label: '公用熔炉',
      pos: { x: 4, y: 64, z: 4 },
      purpose: 'furnace',
    },
    {
      id: 'pub-dropoff',
      worldKey: WORLD_A,
      dimension: 'overworld',
      label: '收货箱',
      pos: { x: 6, y: 64, z: 4 },
      purpose: 'dropoff',
    },
    {
      id: 'pub-table',
      worldKey: WORLD_A,
      dimension: 'overworld',
      label: '公用工作台',
      pos: { x: 8, y: 64, z: 4 },
      purpose: 'craft',
    },
  ]);

  // Wooden door allowed inside zone
  assert.equal(
    policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 2, y: 64, z: 2 }, bufferRadius: 0, blockName: 'oak_door' }).allowed,
    true,
  );

  // Named public furnace, dropoff chest, and crafting table allowed with matching block/purpose
  assert.equal(
    policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 4, y: 64, z: 4 }, bufferRadius: 0, actionKind: 'container', blockName: 'furnace' }).allowed,
    true,
  );
  assert.equal(
    policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 6, y: 64, z: 4 }, bufferRadius: 0, actionKind: 'container', blockName: 'chest' }).allowed,
    true,
  );
  assert.equal(
    policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 8, y: 64, z: 4 }, bufferRadius: 0, actionKind: 'facility', blockName: 'crafting_table' }).allowed,
    true,
  );

  // Wrong purpose / block mismatch at public facility pos is denied
  const wrongBlock = policy.checkUse({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    bufferRadius: 0,
    actionKind: 'container',
    blockName: 'chest',
  });
  assert.equal(wrongBlock.allowed, false);
  assert.equal(wrongBlock.code, E.PROTECTED_REGION);

  const wrongMech = policy.checkUse({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    bufferRadius: 0,
    actionKind: 'mechanism',
    blockName: 'lever',
  });
  assert.equal(wrongMech.allowed, false);
  assert.equal(wrongMech.code, E.PROTECTED_REGION);

  // Unlisted chest and unlisted mechanism inside zone remain blocked
  const unlistedChest = policy.checkUse({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 7, y: 64, z: 4 },
    bufferRadius: 0,
    actionKind: 'container',
    blockName: 'chest',
  });
  assert.equal(unlistedChest.allowed, false);
  assert.equal(unlistedChest.code, E.PROTECTED_REGION);

  const unlistedLever = policy.checkUse({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 5, y: 64, z: 5 },
    bufferRadius: 0,
    actionKind: 'mechanism',
    blockName: 'lever',
  });
  assert.equal(unlistedLever.allowed, false);

  // Dig/replace on a public facility inside zone is STILL blocked (public use != demolition)
  const digFacility = policy.checkWrite({
    action: 'dig',
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 6, y: 64, z: 4 },
  });
  assert.equal(digFacility.allowed, false);
  assert.equal(digFacility.code, E.PROTECTED_REGION);

  // Public facility grants do NOT leak to another world or unverified world
  policy.setWorldScope({ worldKey: WORLD_B, verified: true });
  policy.setWorldProtectionZones([
    {
      id: 'home-b',
      worldKey: WORLD_B,
      dimension: 'overworld',
      label: '家B',
      min: { x: 0, y: 62, z: 0 },
      max: { x: 12, y: 70, z: 12 },
    },
  ]);
  assert.equal(
    policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 6, y: 64, z: 4 }, bufferRadius: 0, actionKind: 'container', blockName: 'chest' }).allowed,
    false,
  );
});

test('Private chests block both halves of a double chest while adjacent public chest works; precedence local > private > public > zone', () => {
  const policy = new BlockWritePolicy();
  policy.addProtectedRegion({
    id: 'local-hard-ban',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 1, y: 63, z: 1 },
    max: { x: 2, y: 65, z: 2 },
  });
  policy.setWorldScope({ worldKey: WORLD_A, verified: true });
  policy.setWorldProtectionZones([
    {
      id: 'home-zone',
      worldKey: WORLD_A,
      dimension: 'overworld',
      label: '家',
      min: { x: 0, y: 62, z: 0 },
      max: { x: 12, y: 70, z: 12 },
    },
  ]);
  policy.setPublicFacilities([
    // Overlapping with local hard ban: local ban MUST win
    { id: 'pub-in-local-ban', worldKey: WORLD_A, dimension: 'overworld', label: '禁区箱', pos: { x: 1, y: 64, z: 1 }, purpose: 'storage' },
    // Overlapping with private chest: private MUST win
    { id: 'pub-overlap', worldKey: WORLD_A, dimension: 'overworld', label: '重叠箱', pos: { x: 4, y: 64, z: 4 }, purpose: 'storage' },
    // Adjacent separate public chest right next to private double chest (4,64,4)-(5,64,4)
    { id: 'pub-adjacent', worldKey: WORLD_A, dimension: 'overworld', label: '相邻公用箱', pos: { x: 6, y: 64, z: 4 }, purpose: 'storage' },
  ]);
  policy.setPrivateChests([
    // Only half A (4,64,4) designated; half B (5,64,4) is its double-chest partner
    { id: 'priv-double', worldKey: WORLD_A, dimension: 'overworld', label: '主人私箱', pos: { x: 4, y: 64, z: 4 } },
    // Standalone private chest outside the home zone
    { id: 'priv-outside', worldKey: WORLD_A, dimension: 'overworld', label: '野外私箱', pos: { x: 20, y: 64, z: 20 }, partnerPos: { x: 21, y: 64, z: 20 } },
  ]);

  // 1. Local profiles.json ban > public facility
  const localBanned = policy.checkContainerAccess({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 1, y: 64, z: 1 },
    blockName: 'chest',
  });
  assert.equal(localBanned.allowed, false);
  assert.equal(localBanned.code, E.PROTECTED_REGION);

  // 2. Private chest > public facility (both halves of double chest blocked!)
  const halfA = policy.checkContainerAccess({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    partnerPos: { x: 5, y: 64, z: 4 },
    blockName: 'chest',
  });
  assert.equal(halfA.allowed, false);
  assert.equal(halfA.reasonCode, 'private_container');

  const halfB = policy.checkContainerAccess({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 5, y: 64, z: 4 },
    partnerPos: { x: 4, y: 64, z: 4 },
    blockName: 'chest',
  });
  assert.equal(halfB.allowed, false);
  assert.equal(halfB.reasonCode, 'private_container');

  // 3. Immediately adjacent separate public chest (6,64,4) works!
  const adjPublic = policy.checkContainerAccess({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 6, y: 64, z: 4 },
    partnerPos: null,
    blockName: 'chest',
  });
  assert.equal(adjPublic.allowed, true);

  // 4. Standalone private chest outside any zone blocks both halves for open AND dig
  const outsideHalfB = policy.checkContainerAccess({
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 21, y: 64, z: 20 },
    blockName: 'chest',
  });
  assert.equal(outsideHalfB.allowed, false);
  assert.equal(outsideHalfB.reasonCode, 'private_container');

  const digPrivate = policy.checkWrite({
    action: 'dig',
    worldProfile: 'local',
    dimension: 'overworld',
    pos: { x: 21, y: 64, z: 20 },
  });
  assert.equal(digPrivate.allowed, false);
  assert.equal(digPrivate.reasonCode, 'private_container');
});

test('DaemonCore confirms public facilities & private chests, persists them, closes revoked window, and purges stale cache from world_get/recall', async (t) => {
  const dir = makeTempDir(t);
  const policy = new BlockWritePolicy();
  const containerMemory = new ContainerMemory();
  const body = makeFakeDaemonBody({ policy, containerMemory });
  const owners = new OwnerRegistry({ owners: [{ name: 'Alice', uuid: '11111111-1111-1111-1111-111111111111' }], authMode: 'microsoft' });
  const daemon = new DaemonCore({ body, owners, memoryDir: dir, ambientChat: false });
  t.after(async () => { await daemon.close(); });
  await daemon.call('connect', { profile: 'local' });

  // Pre-seed cached container contents for BOTH (4,64,4)-(5,64,4) (secret diamonds) and adjacent (6,64,4) (iron_ingot)
  containerMemory.recordSnapshot({
    epoch: daemon.epoch,
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    partnerPos: { x: 5, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'diamond', count: 64 }],
  });
  containerMemory.recordSnapshot({
    epoch: daemon.epoch,
    dimension: 'overworld',
    pos: { x: 6, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'iron_ingot', count: 32 }],
  });
  await daemon.memoryStore.loadWorld(WORLD_A);
  daemon.memoryStore.syncContainerSnapshot({
    worldKey: WORLD_A,
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    partnerPos: { x: 5, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'diamond', count: 64 }],
  });
  daemon.memoryStore.syncContainerSnapshot({
    worldKey: WORLD_A,
    dimension: 'overworld',
    pos: { x: 6, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'iron_ingot', count: 32 }],
  });

  // 1. Propose home zone with structured public facilities (dropoff chest at 6,64,4; overlapping chest at 4,64,4; furnace at 8,64,4)
  const zoneProp = await daemon.call('memory', {
    action: 'protection',
    op: 'propose',
    label: '主基地',
    pos: { x: 5, y: 64, z: 5 },
    meta: {
      radius: 6,
      down: 2,
      up: 6,
      facilities: [
        { id: 'pub-dropoff', label: '收货箱', pos: { x: 6, y: 64, z: 4 }, purpose: 'dropoff' },
        { id: 'pub-overlap', label: '共享箱', pos: { x: 4, y: 64, z: 4 }, purpose: 'storage' },
        { id: 'pub-furnace', label: '公用熔炉', pos: { x: 8, y: 64, z: 4 }, purpose: 'furnace' },
      ],
    },
  });
  assert.equal(zoneProp.status, 'pending');
  // Stranger cannot confirm
  body.emit('chat', { epoch: daemon.epoch, name: 'Stranger', text: '确认' });
  assert.equal(policy.getWorldProtectionZones().length, 0);
  // Owner confirms -> zone + facilities active on both body.blockPolicy and navigationPort.blockPolicy
  body.emit('chat', { epoch: daemon.epoch, name: 'Alice', uuid: '11111111-1111-1111-1111-111111111111', text: '确认' });
  assert.equal(policy.getWorldProtectionZones().length, 1);
  assert.equal(policy.getPublicFacilities().length, 3);
  assert.equal(body.driver.navigationPort.blockPolicy.getPublicFacilities().length, 3);
  assert.equal(
    policy.checkContainerAccess({ worldProfile: 'local', dimension: 'overworld', pos: { x: 6, y: 64, z: 4 }, blockName: 'chest' }).allowed,
    true,
  );
  assert.equal(
    policy.checkContainerAccess({ worldProfile: 'local', dimension: 'overworld', pos: { x: 8, y: 64, z: 4 }, blockName: 'furnace' }).allowed,
    true,
  );

  // 2. Propose & confirm standalone private chest (overlapping 4,64,4 while window 7 is open!)
  const privProp = await daemon.call('memory', {
    action: 'protection',
    op: 'propose_private_chest',
    label: '私人钻石箱',
    pos: { x: 4, y: 64, z: 4 },
    meta: { partnerPos: { x: 5, y: 64, z: 4 } },
  });
  assert.equal(privProp.status, 'pending');
  assert.equal(policy.getPrivateChests().length, 0);

  // Owner confirms private chest -> overrides public grant, closes open window 7, purges containerMemory + MemoryStore
  body.emit('chat', { epoch: daemon.epoch, name: 'Alice', uuid: '11111111-1111-1111-1111-111111111111', text: '确认' });
  assert.equal(policy.getPrivateChests().length, 1);
  assert.equal(body.driver.navigationPort.blockPolicy.getPrivateChests().length, 1);
  assert.deepEqual(body.closedWindows, [7]);
  assert.equal(
    policy.checkContainerAccess({ worldProfile: 'local', dimension: 'overworld', pos: { x: 4, y: 64, z: 4 }, partnerPos: { x: 5, y: 64, z: 4 }, blockName: 'chest' }).reasonCode,
    'private_container',
  );
  assert.equal(
    policy.checkContainerAccess({ worldProfile: 'local', dimension: 'overworld', pos: { x: 5, y: 64, z: 4 }, blockName: 'chest' }).reasonCode,
    'private_container',
  );
  // ContainerMemory purged for both halves, adjacent public chest kept
  assert.equal(containerMemory.get({ epoch: daemon.epoch, dimension: 'overworld', pos: { x: 4, y: 64, z: 4 } }), null);
  assert.equal(containerMemory.get({ epoch: daemon.epoch, dimension: 'overworld', pos: { x: 5, y: 64, z: 4 } }), null);
  assert.ok(containerMemory.get({ epoch: daemon.epoch, dimension: 'overworld', pos: { x: 6, y: 64, z: 4 } }));

  // world_get and recall MUST NOT leak private chest diamonds, while adjacent public chest iron_ingot stays visible
  const wg = await daemon.call('memory', { action: 'world_get' });
  assert.equal(wg.containers.some((c) => c.items?.some((it) => it.name === 'diamond')), false);
  assert.equal(wg.containers.some((c) => c.items?.some((it) => it.name === 'iron_ingot')), true);
  const rc = await daemon.call('memory', { action: 'recall', query: 'diamond' });
  assert.equal(rc.world?.containers?.length ?? 0, 0);

  // Late container_observed for the private chest MUST NOT repopulate cache
  body.emit('container_observed', {
    epoch: daemon.epoch,
    dimension: 'overworld',
    pos: { x: 5, y: 64, z: 4 },
    partnerPos: { x: 4, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'diamond', count: 64 }],
  });
  await new Promise((r) => setTimeout(r, 20));
  const wgAfter = await daemon.call('memory', { action: 'world_get' });
  assert.equal(wgAfter.containers.some((c) => c.items?.some((it) => it.name === 'diamond')), false);

  // Protection list exposes zones, facilities, and privateChests
  const listed = await daemon.call('memory', { action: 'protection', op: 'list' });
  assert.equal(listed.zones.length, 1);
  assert.equal(listed.facilities.length, 3);
  assert.equal(listed.privateChests.length, 1);
});
